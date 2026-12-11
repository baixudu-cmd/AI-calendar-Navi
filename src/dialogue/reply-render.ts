// 短回复直接使用真实业务结果，保留失败和提醒警告，不为普通创建额外调用模型。
import { calendarEventInterval } from '../calendar/time-interval.js';
import { SCOPE_DECLINE_REPLY, businessQuestionForMissing } from '../business-scope/index.js';
import { naturalDateLabel, formatCalendarEventDetail, formatCalendarQueryLabel } from '../reply/event-format.js';
import { formatCreatedEventList, formatVerifiedCalendarReceipt, WECHAT_CHECK_CALENDAR_REPLY, WECHAT_EXPIRED_PLAN_REPLY } from '../reply/index.js';
import { projectDialogueFacts } from './reply-facts.js';
import { participantLookup } from './participant-query.js';
import { formatMobileTodoList } from '../watchlist-pullback/mobile-list.js';
import type { DialogueReplyInput, ReplyFact, ReplyProjection } from './reply-types.js';

const ORDINARY_RECEIPTS = new Set(['create_event', 'create_events', 'update_event']);
const WECHAT_RECEIPTS = new Set([
  ...ORDINARY_RECEIPTS, 'update_and_create_events', 'request_delete_event', 'request_delete_events', 'confirm_delete',
]);

// 渲染与布局共用成功回执范围。
export function successReceiptActions(input: DialogueReplyInput): ReadonlySet<string> {
  return input.presentation === 'wechat' ? WECHAT_RECEIPTS : ORDINARY_RECEIPTS;
}

// 组合回执须逐项匹配本轮真实写入，异常、恢复与未完成步骤保持原文。
export function canRenderCombinationReceipt(input: DialogueReplyInput): boolean {
  const operation = input.operations[0];
  if (input.factsPartial || input.operations.length !== 1 || operation.type !== 'update_and_create_events' ||
      !operation.ok || !operation.calendarChanged || operation.warnings?.some(warning => warning.trim()) ||
      input.writes.length < 2) return false;
  let updates = 0;
  let creates = 0;
  const ids = new Set<string>();
  const receipts: string[] = [];
  const wechatReceipts: string[] = [];
  for (const write of input.writes) {
    const event = write.event;
    if (!write.ok || !event || typeof event.id !== 'string' || !event.id || ids.has(event.id) ||
        (write.eventId && write.eventId !== event.id) || !event.title || !calendarEventInterval(event)) return false;
    if (write.kind === 'update') {
      if (creates) return false;
      updates++;
    } else if (write.kind === 'create') {
      creates++;
    } else return false;
    ids.add(event.id);
    receipts.push(formatVerifiedCalendarReceipt(write.kind, event));
    wechatReceipts.push(formatVerifiedCalendarReceipt(write.kind, event, input));
  }
  const expected = [receipts.join('\n\n'), wechatReceipts.join('\n\n')];
  return updates > 0 && creates > 0 && expected.some(reply => operation.reply === reply && (!input.fallbackReply || input.fallbackReply === reply));
}

// 只借用已成功删除日程的旧快照，不能用它推断当前占用。
function deletedEvent(write: DialogueReplyInput['writes'][number]) {
  if (write.kind !== 'delete' || !write.ok) return undefined;
  const event = write.beforeEvent || write.event;
  if (!event || typeof event.id !== 'string' || !event.id || (write.eventId && write.eventId !== event.id) ||
      !event.title || !calendarEventInterval(event)) return undefined;
  return event;
}

// 保留服务端提供的完整警告正文，不让模型省略、重写或声称提醒已送达。
export function replyWarnings(input: DialogueReplyInput): string[] {
  const defaults = input.presentation !== 'wechat' && input.writes.some(write => write.ok && write.defaultDuration)
    ? ['结束时间按日历默认时长记录，可以再调整。'] : [];
  return [...new Set([...input.operations.flatMap(operation => operation.warnings || []),...defaults].filter(value => typeof value === 'string' && value.trim()))];
}
// 失败或结果未知时直接沿用业务回执，避免自然表达改变提交状态。
export function hasProtectedOutcome(input: DialogueReplyInput): boolean {
  return input.operations.some(operation => !operation.ok) || input.writes.some(write => !write.ok);
}
// 空白或重复的回执不进入微信正文，业务错误原句仍保留。
export function originalReply(input: DialogueReplyInput): string {
  const replies = [...new Set(input.operations.map(operation => operation.reply).filter(value => typeof value === 'string' && value.trim()))];
  return replies.length ? replies.join('\n\n') : input.fallbackReply;
}
// 只有单项成功且回执没有其他步骤时才可用短事实替代，复杂流程保留完整结果。
function requiresOriginal(input: DialogueReplyInput): boolean {
  const receiptActions = successReceiptActions(input);
  const combination = input.operations.some(operation => operation.type === 'update_and_create_events');
  if (combination && !canRenderCombinationReceipt(input)) return true;
  const ordinary = new Set([...receiptActions, 'list_events', 'review_agenda', 'analyze_schedule', 'clarify', 'create_and_clarify', 'conversation_reply']);
  if (input.operations.some(operation => !ordinary.has(operation.type))) return true;
  const knownReceipts = new Set(input.writes.flatMap(write => {
    const event = write.kind === 'delete' ? deletedEvent(write) : write.ok ? write.event : undefined;
    const verb = write.kind === 'create' ? '已新增' : write.kind === 'update' ? '已修改' : '已删除';
    if (!event) return [];
    const known = [`${verb}日程：\n${formatCalendarEventDetail(event)}`];
    if (write.kind === 'update' || write.kind === 'create') known.push(formatVerifiedCalendarReceipt(write.kind, event, input));
    return known;
  }));
  if (combination) knownReceipts.add(input.operations[0].reply);
  const created = input.writes.filter(write => write.ok && write.kind === 'create' && write.event).map(write => write.event!);
  if (created.length) {
    knownReceipts.add(formatCreatedEventList(created));
    knownReceipts.add(formatCreatedEventList(created, input));
  }
  const deleted = input.writes.map(deletedEvent).filter(event => event !== undefined);
  for (const event of deleted) knownReceipts.add('已删除日程：\n' + formatCalendarEventDetail(event, { details: true }));
  if (deleted.length) {
    const entries = deleted.map((event, index) => `${index + 1}. ${formatCalendarEventDetail(event, { details: true })}`);
    knownReceipts.add(`已删除 ${deleted.length} 个日程：\n${entries.join('\n')}`);
  }
  // 额外的提醒注册等回执尚无结构化字段时，保留整段，不猜测哪一句可以删。
  return input.operations.some(operation => {
    if (!receiptActions.has(operation.type) || !operation.reply.trim()) return false;
    let receipt = operation.reply;
    for (const warning of operation.warnings || []) receipt = receipt.replace(warning, '');
    return !knownReceipts.has(receipt.trim());
  });
}
// 同一条警告只附一次；如果原回执已经包含原句就直接保留。
export function withReplyWarnings(reply: string, input: DialogueReplyInput): string {
  return [reply, ...replyWarnings(input).filter(warning => !reply.includes(warning))].filter(Boolean).join('\n');
}
// 新格式中的编号只在列表里帮助阅读，不展示内部操作或引用编号。
function detail(event: ReplyFact, input: DialogueReplyInput): string {
  return formatCalendarEventDetail({ id: '', ...event }, { natural: true, details: true, now: input.now, timezone: input.timezone });
}

// 已在引号或括号内结束的句子不用重复添加标点。
function finishSentence(text: string): string {
  const sentence = text.trimEnd();
  return /[。！？.!?…][\p{Pe}\p{Pf}"']*$/u.test(sentence) ? sentence : sentence + '。';
}
// 逾期只按当前业务时区判断，不能把未来查询范围的起日当成今天。
function businessToday(input:DialogueReplyInput):string{
 const parts=new Intl.DateTimeFormat('en-CA',{timeZone:input.timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(input.now||Date.now()));
 return ['year','month','day'].map(type=>parts.find(p=>p.type===type)!.value).join('-');
}
// 总览直接保留已知用时和期限，减少用户来回追问同一项条件。
function todoDetail(item:ReplyProjection['todos'][number],input:DialogueReplyInput):string{
 const details:string[]=[],date=(value:string)=>naturalDateLabel(value,{now:input.now,timezone:input.timezone}),today=businessToday(input);
 if(item.targetDate)details.push(item.targetDate<today?'原定'+date(item.targetDate)+'，尚未处理':item.carriedOver?'原定'+date(item.targetDate):date(item.targetDate)+'处理');
 if(item.durationMinutes!==undefined)details.push((item.durationEstimated?'预计':'')+item.durationMinutes+'分钟');
 if(item.deadline)details.push((item.deadline<today?'已过截止日：':'截止')+date(item.deadline));
 if(item.priority===1)details.push('优先');
 if(item.priority===3)details.push('低优先级');
 if(item.reminderAt)details.push('提醒时间已记录：'+item.reminderAt);
 if(item.preferredWindow)details.push({morning:'上午',afternoon:'下午',evening:'晚上'}[item.preferredWindow]);
 if(item.splitAllowed===true)details.push('可拆分');
 if(item.minBlockMinutes!==undefined&&item.splitAllowed!==false)details.push('每段至少'+item.minBlockMinutes+'分钟');
 if(item.splitAllowed===false)details.push('一次做完');
 return item.title+(details.length?'（'+details.join('，')+'）':'');
}
// 未确认事项与实际日历分开说明，不把草案当作已占用的时间。
function pendingLines(facts: ReplyProjection, input: DialogueReplyInput): string[] {
  const lines: string[] = [];
  const preview=facts.memoryPreview;
  if(preview){
   if(!preview.contentAvailable)lines.push('这份记忆撤回预览还在，但没有读到对应记忆的内容，需要先核对。');
   else if(preview.status==='expired')lines.push('这条记忆'+(preview.operation==='save'?'保存':'撤回')+'预览已过期：'+preview.description+'。需要重新预览并确认，本次变更尚未执行。');
   else lines.push((preview.operation==='save'?'准备记住：':'准备撤回：')+preview.description+'。'+(preview.operation==='save'?'尚未保存':'尚未撤回')+'，等你确认。');
  }
  const onlyCurrentQuestion=input.actionTypes.every(type=>['clarify','create_and_clarify'].includes(type)),currentDraft=input.state.pending_clarification?.createDraft;
  if (!onlyCurrentQuestion) {
    if (input.presentation === 'wechat') {
      const todos = formatMobileTodoList(input.todos, input);
      if (todos) lines.push(todos);
    } else if (facts.todos.length) {
      lines.push(`还有待办没排期：\n${facts.todos.map(item => todoDetail(item, input)).join('\n')}`);
    }
  }
  for (const pending of facts.pending) {
    if(onlyCurrentQuestion&&currentDraft&&(pending.title!==currentDraft.title||pending.date!==currentDraft.date))continue;
    if (!pending.title) continue;
    if (pending.status === 'expired') {
      lines.push(input.presentation === 'wechat'
        ? `“${pending.title}”原来的确认已过期。发一下这场的新时间，我再查日历。`
        : `“${pending.title}”原来的确认已过期，需要重新核对后才能安排。`);
      continue;
    }
    if (pending.status === 'uncertain') { lines.push(`“${pending.title}”的写入结果还需要核对，不能重复提交。`); continue; }
    if (input.actionTypes.some(type => ['clarify', 'create_and_clarify'].includes(type)) && pending.missing?.length) {
      lines.push(businessQuestionForMissing(pending.missing, { ...pending, now: input.now, timezone: input.timezone }));
    } else {
      const subject=(pending.date?naturalDateLabel(pending.date,{now:input.now,timezone:input.timezone})+'的':'')+'“'+pending.title+'”'+(pending.durationMinutes!==undefined?'（'+pending.durationMinutes+'分钟）':'');
      const missing=pending.missing?.includes('confirmed')?'等你确认':pending.missing?.includes('date')&&pending.missing.includes('startTime')?'日期和开始时间还没定':pending.missing?.includes('startTime')?'开始时间还没定':pending.missing?.includes('date')?'日期还没定':'仍待补充信息';
      lines.push(subject+missing+'，尚未写入日历。');
    }
  }
  if (!onlyCurrentQuestion&&facts.proposals.length) {
    const groups = new Map<number, ReplyFact[]>();
    for (const proposal of facts.proposals) groups.set(proposal.optionNumber, [...(groups.get(proposal.optionNumber) || []), proposal]);
    lines.push(`另有${groups.size > 1 ? groups.size + '个可选' : '待确认'}方案，尚未写入日历：\n${[...groups.values()].map(items => items.map(item => detail(item, input)).join('；')).join('\n或：')}`);
  }
  if (!onlyCurrentQuestion&&facts.plan) {
    const plan = facts.plan;
    if (plan.status !== 'draft') lines.push(input.presentation === 'wechat' ? WECHAT_CHECK_CALENDAR_REPLY : '当前规划正在执行或写入结果还需要核对，请先查询日历，不要重复确认。');
    else if (plan.expired) lines.push(input.presentation === 'wechat' ? WECHAT_EXPIRED_PLAN_REPLY : '原规划草案已经过期，需要重新核对，不能直接按旧方案确认。');
    else if (plan.items.length || plan.unscheduled.length) lines.push(`另有待确认的规划，尚未写入日历：\n${plan.items.map(item => detail(item, input)).join('\n')}${plan.unscheduled.length ? '\n还没有排下：' + plan.unscheduled.map(item => `${item.title}（${item.reason}）`).join('、') : ''}`);
  }
  return lines;
}
// 普通操作使用短事实回执；缺少可核对事实时回退原回复，不猜测成功或空闲。
export function renderDialogueFacts(input: DialogueReplyInput): string {
  const lookup = participantLookup(input);
  if (!lookup) return renderCalendarFacts(input);
  if (!lookup.request) return withReplyWarnings(lookup.notice, input);
  const calendar = renderCalendarFacts({ ...input, request: lookup.request });
  return [calendar, lookup.notice].filter(Boolean).join('\n\n');
}

// 联合查询只移除没有证据的问题，其他事实照常展示。
function renderCalendarFacts(input: DialogueReplyInput): string {
  if (input.actionTypes.includes('scope_decline')) return SCOPE_DECLINE_REPLY;
  if(input.actionTypes.length===1&&input.actionTypes[0]==='clarify')return withReplyWarnings(originalReply(input),input);
  if (input.factsPartial) return withReplyWarnings(input.fallbackReply, input);
  if (hasProtectedOutcome(input) || requiresOriginal(input)) return withReplyWarnings(originalReply(input), input);
  try {
    const facts = projectDialogueFacts(input), lines: string[] = [];
    const byRef = new Map(facts.events.map(event => [event.ref, event]));
    const writeEvents = facts.writes.map((write, index): ReplyFact | undefined => {
      if (write.kind !== 'delete') return write.eventRef ? byRef.get(write.eventRef) : undefined;
      const before = deletedEvent(input.writes[index]);
      return before ? { ...before, ref: 'deleted:' + before.id } : undefined;
    });
    if (!writeEvents.every((event): event is ReplyFact => event !== undefined)) {
      return withReplyWarnings(originalReply(input), input);
    }
    const groupKind = input.presentation === 'wechat' && facts.writes.length > 1 &&
      new Set(writeEvents.map(event => event.ref)).size === facts.writes.length &&
      facts.writes.every(write => write.kind === facts.writes[0].kind) ? facts.writes[0].kind : undefined;
    if (groupKind === 'create' || groupKind === 'delete') {
      const lead = groupKind === 'create' ? '我记下了这 ' : '我取消了这 ';
      const entries = writeEvents.map((event, index) => `${index + 1}. ${detail(event, input)}`);
      lines.push(`${lead}${entries.length} 项安排：\n${entries.join('\n')}`);
    } else {
      for (const [index, write] of facts.writes.entries()) {
        const event = writeEvents[index];
        if (write.kind === 'delete') {
          const when = detail({ ...event, title: '', location: undefined }, input).trim();
          lines.push(finishSentence('我取消了' + when + '的“' + event.title + '”'));
        } else if (write.kind === 'update' && write.changedFields) {
          lines.push(formatUpdatedFields(write.changedFields, event, input, input.writes[index].beforeEvent));
        } else {
          lines.push(input.presentation === 'wechat' ? formatVerifiedCalendarReceipt(write.kind, { id: '', ...event }, input)
            : finishSentence((write.kind === 'create' ? '记下了' : '已改好') + '：' + detail(event, input)));
        }
      }
    }
    for (const query of facts.queries.filter(item => item.purpose === 'answer')) {
      const label = (query.beforeWrite ? "本轮写入前查询时，" : "") + formatCalendarQueryLabel(query.query, { natural: true, now: input.now, timezone: input.timezone }) + (query.window?.label || '');
      const events = query.eventRefs.map(ref => byRef.get(ref)!).sort((a,b)=>calendarEventInterval({start:a.start!})!.startMinute-calendarEventInterval({start:b.start!})!.startMinute);
      if (!query.ok || !query.complete) {
        lines.push(`这次没能完整读取${label}的日历，暂时不能确认这段时间的安排。`);
        if (events.length) lines.push(`目前只读到了这些日程：\n${events.map(event => detail(event, input)).join('\n')}`);
      } else if (!events.length) {
        lines.push(input.presentation !== 'wechat' ? `${label}暂时没有已记录的日程。` :
          query.window ? `${label}没有查到日程安排。` : `${label}的日历里还没有安排。`);
      } else {
        const noun = input.presentation === 'wechat' ? '安排' : '已记录日程';
        lines.push(`${label}有 ${events.length} 个${noun}：\n${events.map((event, index) => `${index + 1}. ${detail(event, input)}`).join('\n')}`);
      }
    }
    if (facts.queries.some(query => query.purpose === 'answer') || input.actionTypes.some(type => ['review_agenda', 'analyze_schedule', 'clarify', 'create_and_clarify', 'compose_turn', 'conversation_reply'].includes(type))) lines.push(...pendingLines(facts, input));
    const reply = withReplyWarnings(lines.join('\n\n') || input.fallbackReply, input);
    // 超出既有正文预算时不静默截掉事项或警告。
    return reply.length > 2000 ? withReplyWarnings(originalReply(input), input) : reply;
  } catch { return withReplyWarnings(originalReply(input), input); }
}

// 本轮只改备注或地点时直接交代结果；改时间时仍保留最终日期与起止。
function formatUpdatedFields(fields: NonNullable<DialogueReplyInput['writes'][number]['changedFields']>,
  event: ReplyFact, input: DialogueReplyInput, before?: DialogueReplyInput['writes'][number]['beforeEvent']): string {
 const changes:string[]=[];
 if(fields.title!==undefined)changes.push('标题改为“'+fields.title+'”');
 if(fields.location!==undefined)changes.push(fields.location===''?'已清除地点':'地点改为“'+fields.location+'”');
 if(fields.notes!==undefined)changes.push(fields.notes===''?'已清除备注':'备注改为：'+fields.notes);
 const timeChanged=fields.start!==undefined||fields.end!==undefined;
 if (timeChanged && input.presentation === 'wechat') {
   const current = event.start && event.end ? calendarEventInterval({ start: event.start, end: event.end }) : null;
   const previous = before?.start && before.end ? calendarEventInterval(before) : null;
   const sameDuration = current && previous && current.endMinute - current.startMinute === previous.endMinute - previous.startMinute;
   const when = detail({ ...event, title: '', location: undefined }, input).trim();
   return finishSentence('我把“' + event.title + '”' + (sameDuration ? '挪到' : '改到') + when + '了') +
     (changes.length ? '\n' + finishSentence(changes.join('；')) : '');
 }
 if(timeChanged)return '已改好：'+detail(event,input)+'。'+(changes.length?'\n'+changes.join('；')+'。':'');
 return changes.length?(fields.title!==undefined?'':'“'+event.title+'”')+changes.join('；')+'。':'已改好：'+detail(event,input)+'。';
}
