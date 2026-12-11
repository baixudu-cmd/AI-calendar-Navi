// 短回复直接使用真实业务结果，保留失败和提醒警告，不为普通创建额外调用模型。
import { calendarEventInterval } from '../calendar/time-interval.js';
import { SCOPE_DECLINE_REPLY, businessQuestionForMissing } from '../business-scope/index.js';
import { naturalDateLabel, formatCalendarEventDetail, formatCalendarQueryLabel } from '../reply/event-format.js';
import { projectDialogueFacts } from './reply-facts.js';
import type { DialogueReplyInput, ReplyFact, ReplyProjection } from './reply-types.js';

// 保留服务端提供的完整警告正文，不让模型省略、重写或声称提醒已送达。
export function replyWarnings(input: DialogueReplyInput): string[] {
  const defaults=input.writes.some(write=>write.ok&&write.defaultDuration)?['结束时间按日历默认时长记录，可以再调整。']:[];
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
  const ordinary = new Set(['create_event', 'create_events', 'update_event', 'list_events', 'review_agenda', 'analyze_schedule', 'clarify', 'create_and_clarify', 'conversation_reply']);
  if (input.operations.some(operation => !ordinary.has(operation.type))) return true;
  const knownReceipts = new Set(input.writes.filter(write => write.ok && write.event).map(write => `${write.kind === 'create' ? '已新增' : write.kind === 'update' ? '已修改' : '已删除'}日程：\n${formatCalendarEventDetail(write.event!)}`));
  const created = input.writes.filter(write => write.ok && write.kind === 'create' && write.event).map(write => write.event!);
  if (created.length) knownReceipts.add(`已新增 ${created.length} 个日程：\n${created.map((event, index) => `${index + 1}. ${formatCalendarEventDetail(event)}`).join('\n')}`);
  // 额外的提醒注册等回执尚无结构化字段时，保留整段，不猜测哪一句可以删。
  return input.operations.some(operation => {
    if (!['create_event', 'create_events', 'update_event'].includes(operation.type) || !operation.reply.trim()) return false;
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
  if (!onlyCurrentQuestion&&facts.todos.length) lines.push(`还有待办没排期：\n${facts.todos.map(item=>todoDetail(item,input)).join('\n')}`);
  for (const pending of facts.pending) {
    if(onlyCurrentQuestion&&currentDraft&&(pending.title!==currentDraft.title||pending.date!==currentDraft.date))continue;
    if (!pending.title) continue;
    if (pending.status === 'expired') { lines.push(`“${pending.title}”原来的确认已过期，需要重新核对后才能安排。`); continue; }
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
    if (plan.status !== 'draft') lines.push('当前规划正在执行或写入结果还需要核对，请先查询日历，不要重复确认。');
    else if (plan.expired) lines.push('原规划草案已经过期，需要重新核对，不能直接按旧方案确认。');
    else if (plan.items.length || plan.unscheduled.length) lines.push(`另有待确认的规划，尚未写入日历：\n${plan.items.map(item => detail(item, input)).join('\n')}${plan.unscheduled.length ? '\n还没有排下：' + plan.unscheduled.map(item => `${item.title}（${item.reason}）`).join('、') : ''}`);
  }
  return lines;
}
// 普通操作使用短事实回执；缺少可核对事实时回退原回复，不猜测成功或空闲。
export function renderDialogueFacts(input: DialogueReplyInput): string {
  if (input.actionTypes.includes('scope_decline')) return SCOPE_DECLINE_REPLY;
  if(input.actionTypes.length===1&&input.actionTypes[0]==='clarify')return withReplyWarnings(originalReply(input),input);
  if (input.factsPartial) return withReplyWarnings(input.fallbackReply, input);
  if (hasProtectedOutcome(input) || requiresOriginal(input)) return withReplyWarnings(originalReply(input), input);
  try {
    const facts = projectDialogueFacts(input), lines: string[] = [];
    const byRef = new Map(facts.events.map(event => [event.ref, event]));
    for (const write of facts.writes) {
      const event = write.eventRef ? byRef.get(write.eventRef) : undefined;
      if (!event) return withReplyWarnings(originalReply(input), input);
      lines.push(write.kind==='update'&&write.changedFields?formatUpdatedFields(write.changedFields,event,input):`${write.kind === 'create' ? '记下了' : write.kind === 'update' ? '已改好' : '已删除'}：${detail(event, input)}。`);
    }
    for (const query of facts.queries.filter(item => item.purpose === 'answer')) {
      const label = (query.beforeWrite ? "本轮写入前查询时，" : "") + formatCalendarQueryLabel(query.query, { natural: true, now: input.now, timezone: input.timezone });
      const events = query.eventRefs.map(ref => byRef.get(ref)!).sort((a,b)=>calendarEventInterval({start:a.start!})!.startMinute-calendarEventInterval({start:b.start!})!.startMinute);
      if (!query.ok || !query.complete) {
        lines.push(`这次没能完整读取${label}的日历，暂时不能确认这段时间的安排。`);
        if (events.length) lines.push(`目前只读到了这些日程：\n${events.map(event => detail(event, input)).join('\n')}`);
      } else if (!events.length) lines.push(`${label}暂时没有已记录的日程。`);
      else lines.push(`${label}有 ${events.length} 个已记录日程：\n${events.map((event, index) => `${index + 1}. ${detail(event, input)}`).join('\n')}`);
    }
    if (facts.queries.some(query => query.purpose === 'answer') || input.actionTypes.some(type => ['review_agenda', 'analyze_schedule', 'clarify', 'create_and_clarify', 'compose_turn', 'conversation_reply'].includes(type))) lines.push(...pendingLines(facts, input));
    const reply = withReplyWarnings(lines.join('\n\n') || input.fallbackReply, input);
    // 超出既有正文预算时不静默截掉事项或警告。
    return reply.length > 2000 ? withReplyWarnings(originalReply(input), input) : reply;
  } catch { return withReplyWarnings(originalReply(input), input); }
}

// 本轮只改备注或地点时直接交代结果；改时间时仍保留最终日期与起止。
function formatUpdatedFields(fields:NonNullable<DialogueReplyInput['writes'][number]['changedFields']>,event:ReplyFact,input:DialogueReplyInput):string{
 const changes:string[]=[];
 if(fields.title!==undefined)changes.push('标题改为“'+fields.title+'”');
 if(fields.location!==undefined)changes.push(fields.location===''?'已清除地点':'地点改为“'+fields.location+'”');
 if(fields.notes!==undefined)changes.push(fields.notes===''?'已清除备注':'备注改为：'+fields.notes);
 const timeChanged=fields.start!==undefined||fields.end!==undefined;
 if(timeChanged)return '已改好：'+detail(event,input)+'。'+(changes.length?'\n'+changes.join('；')+'。':'');
 return changes.length?(fields.title!==undefined?'':'“'+event.title+'”')+changes.join('；')+'。':'已改好：'+detail(event,input)+'。';
}
