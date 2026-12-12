// 会话事项、确认方案和未知回执保留原日历目标；默认值变化只影响独立新交代。
const stable = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const equal = (a, b) => stable(a) === stable(b);
// 新组合父回执必须有显式来源，不能从后来保存的默认目标猜测。
const isCombinedReceipt = item => Boolean(item?.updateAndCreateRecovery || typeof item?.id === 'string' && item.id.startsWith('update-create:'));

// 迁移后的旧单目标会话补齐出处；新组合恢复不能借用会话当前默认目标。
export function restoreBindings(session, state) {
  const bindings = { ...(session?.bindings || {}) }, target = session?.target;
  if (!target) return bindings;
  for (const name of Object.keys(state).filter(name => name.startsWith('pending_') && state[name] && name !== 'pending_image_draft')) bindings[name] ||= target;
  for (const item of state.conversation_context?.pending || []) bindings['continuation:' + item.id] ||= target;
  for (const item of state.turn_receipts || []) if (!isCombinedReceipt(item)) bindings['receipt:' + item.id] ||= target;
  return bindings;
}

// 自动只读恢复必须能指向唯一来源；跨目标或缺少出处时保留未知结果。
export function recoveryTarget(state, bindings) {
  const unresolved = (state.turn_receipts || []).filter(row => row.status !== 'complete' && (row.createRecovery || row.updateAndCreateRecovery));
  const targets = unresolved.map(row => bindings['receipt:' + row.id]);
  if (state.pending_resolution?.status === 'uncertain' && state.pending_resolution.expected) targets.push(bindings.pending_resolution);
  if (!targets.length) return { active: false };
  if (targets.some(target => !target) || targets.some(target => !equal(target, targets[0]))) return { active: true, blocked: true };
  return { active: true, target: targets[0] };
}

// 本轮明确恢复组合时只使用原父回执来源；其他动作保留旧的续接、确认与默认顺序。
export function targetForAction({ action, metadata, bindings, defaultTarget, state }) {
  // 即使默认日历刚切换，刚建那一场仍只允许从写入回执绑定的原日历回读。
  const retract = action?.type === 'request_delete_event' && action.target?.kind === 'last_event' &&
    state?.last_event?.createdByBotAt && state.last_calendar_write?.kind === 'create' &&
    state.last_calendar_write.after?.id === state.last_event.eventId;
  if (retract || action?.type === 'undo_calendar_write') {
    if (!bindings.last_calendar_write) throw Object.assign(Error('刚才那次变更缺少原日历记录。请先查一下日程。'), { code: 'UNDO_CALENDAR_REQUIRED' });
    return bindings.last_calendar_write;
  }
  if (action?.type === 'update_and_create_events' && action.recoveryId !== undefined) {
    const receipt = state?.turn_receipts?.find(item => item.id === action.recoveryId);
    const target = bindings['receipt:' + action.recoveryId];
    if (!receipt || !isCombinedReceipt(receipt) || !target) throw Object.assign(Error('这轮安排的原日历出处不完整，我没有继续提交。'), { code: 'RECOVERY_CALENDAR_REQUIRED' });
    return target;
  }
  const confirmation = { confirm_schedule: 'pending_schedule', confirm_plan: 'pending_plan', confirm_create: 'pending_conflict', confirm_delete: 'pending_delete', confirm_memory: 'pending_memory' }[action?.type];
  const contextRef = typeof action?.contextRef === 'string' && action.contextRef.startsWith('pending_') ? action.contextRef : undefined;
  return metadata?.continuationId ? bindings['continuation:' + metadata.continuationId] || bindings.pending_clarification || defaultTarget : confirmation ? bindings[confirmation] || defaultTarget : contextRef ? bindings[contextRef] || defaultTarget : defaultTarget;
}

// 保存时清理已结束绑定；已有组合缺出处时不以本轮目标补造来源。
export function updateBindings(bindings, previous, current, target) {
  if (!current.last_calendar_write) delete bindings.last_calendar_write;
  else if (!previous.last_calendar_write || !equal(previous.last_calendar_write.after, current.last_calendar_write.after))
    bindings.last_calendar_write = target;
  for (const name of Object.keys(bindings).filter(name => name.startsWith('pending_'))) if (!current[name]) delete bindings[name];
  for (const name of Object.keys(current).filter(name => name.startsWith('pending_') && current[name])) {
    const changed = !equal(previous[name], current[name]);
    // 已有图片草案缺失原日历时，读取或其他会话动作不能用当前默认日历补造出处。
    if (changed || !bindings[name] && name !== 'pending_image_draft') bindings[name] = target;
  }
  const continuations = new Set((current.conversation_context?.pending || []).map(item => 'continuation:' + item.id));
  const receipts = new Set((current.turn_receipts || []).map(item => 'receipt:' + item.id));
  for (const name of Object.keys(bindings).filter(name => name.startsWith('continuation:') || name.startsWith('receipt:'))) if (!continuations.has(name) && !receipts.has(name)) delete bindings[name];
  for (const id of continuations) bindings[id] ||= target;
  for (const item of current.turn_receipts || []) {
    const id = 'receipt:' + item.id;
    if (!bindings[id] && isCombinedReceipt(item) && (previous.turn_receipts || []).some(old => old.id === item.id)) continue;
    bindings[id] ||= target;
  }
}
