// 日程候选与封闭式歧义追问：只引用已有业务事实，真正修改仍须回读日历。
import { createHash } from 'node:crypto';
import type { ShortTermState, ShortTermStateStore } from './index.js';
import type { FeishuCalendarEvent } from '../calendar/feishu/types.js';
import { calendarDayInterval,calendarEventInterval } from '../calendar/time-interval.js';
import { formatCalendarEventDetail } from '../reply/event-format.js';
import { CONVERSATION_LIMITS } from './conversation-records.js';

export type ContextEventReference = { kind: 'context_event'; ref: string };
export type TimeAdjustment = { kind: 'shift' | 'extend'; minutes: number };
export type ContextEventCandidate = { ref: string; eventId: string; title: string; date: string; startTime: string; endTime?: string; endDate?: string; location?: string; active: boolean; displayOrder: number };
export type BusinessResolution = { kind: 'target' | 'time_adjustment'; candidateRefs: string[]; minutes?: number; reason?: 'multiple' | 'name_mismatch' };
export type ExpectedRelativeUpdate={
  eventId:string;
  patch:import("../contract/index.js").EventDraft;
  event:FeishuCalendarEvent;
  appendNotesHash?:string;
  adjustmentHash?:string;
};
export type PendingResolution = BusinessResolution & { candidates: ContextEventCandidate[]; status?:'uncertain'; expected?:ExpectedRelativeUpdate; shiftMinutes?:number; createdAt: string; expiresAt: number };
// 普通对象才可以成为业务记录。
function record(value: unknown): value is Record<string, any> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
// 候选编号只从真实事件编号生成，不把供应商编号显示给用户。
export function contextEventRef(eventId: string): string { return 'event-ref:' + createHash('sha256').update(eventId).digest('hex').slice(0, 24); }
// 时间调整只接受明确分钟数；延长必须为正，推迟或提前可以用正负数。
export function normalizeTimeAdjustment(value: unknown): TimeAdjustment | undefined {
  if (!record(value) || Object.keys(value).some(key => !['kind', 'minutes'].includes(key)) || !['shift', 'extend'].includes(value.kind) || !Number.isSafeInteger(value.minutes) || value.minutes === 0 || Math.abs(value.minutes) > 1440 || value.kind === 'extend' && value.minutes < 0) return;
  return { kind: value.kind, minutes: value.minutes };
}
// 歧义只有目标选择与推迟/延长两类，不能塞入自由管理话术或创建参数。
export function normalizeBusinessResolution(value: unknown): BusinessResolution | undefined {
  if (!record(value) || Object.keys(value).some(key => !['kind', 'candidateRefs', 'minutes', 'reason'].includes(key)) || !['target', 'time_adjustment'].includes(value.kind) || !Array.isArray(value.candidateRefs) || !value.candidateRefs.length || value.candidateRefs.length > 8 || value.candidateRefs.some((ref: unknown) => typeof ref !== 'string' || !/^event-ref:[a-f0-9]{24}$/.test(ref)) || new Set(value.candidateRefs).size !== value.candidateRefs.length) return;
  if (value.minutes !== undefined && (!Number.isSafeInteger(value.minutes) || value.minutes < 1 || value.minutes > 1440) || value.kind === 'time_adjustment' && (value.candidateRefs.length !== 1 || value.minutes === undefined) || value.reason !== undefined && !['multiple', 'name_mismatch'].includes(value.reason)) return;
  return { kind: value.kind, candidateRefs: [...value.candidateRefs], ...(value.minutes !== undefined ? { minutes: value.minutes } : {}), ...(value.reason ? { reason: value.reason } : {}) };
}
// 日期和时刻来自已有结构化事件，不从自然语言猜测。
export function contextCandidate(event: FeishuCalendarEvent, displayOrder: number, active = true): ContextEventCandidate | undefined {
  const start = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}(?::\d{2})?)$/.exec(event.start);
  if (!start || !calendarDayInterval(start[1]) || !calendarEventInterval({start:event.start}) || typeof event.id!=='string' || !event.id || event.id.length > 500 || typeof event.title!=='string' || !event.title || event.title.length > 1000) return;
  const end = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}(?::\d{2})?)$/.exec(event.end || '');
  return { ref: contextEventRef(event.id), eventId: event.id, title: event.title, date: start[1], startTime: start[2], ...(end ? { endDate: end[1], endTime: end[2] } : {}), ...(event.location ? { location: event.location } : {}), active, displayOrder };
}
// 磁盘里的候选必须重新校验，扩展字段不能获得权限。
function candidateOf(value: unknown): ContextEventCandidate | undefined {
  if (!record(value) || typeof value.eventId !== 'string' || typeof value.title !== 'string' || typeof value.date !== 'string' || typeof value.startTime !== 'string') return;
  const candidate = contextCandidate({ id: value.eventId, title: value.title, start: `${value.date} ${value.startTime}`, ...(value.endDate && value.endTime ? { end: `${value.endDate} ${value.endTime}` } : {}), ...(typeof value.location === 'string' ? { location: value.location } : {}) }, Number.isSafeInteger(value.displayOrder) ? value.displayOrder : 1, value.active === true);
  return candidate?.ref === value.ref ? candidate : undefined;
}
// 已过期的选择仍可作历史展示，执行时另外检查期限。
export function normalizePendingResolution(value: unknown): PendingResolution | undefined {
  if (!record(value) || !Array.isArray(value.candidates) || value.candidates.length > 8 || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt)) || !Number.isSafeInteger(value.expiresAt)) return;
  const resolution = normalizeBusinessResolution({ kind: value.kind, candidateRefs: value.candidateRefs, ...(value.minutes !== undefined ? { minutes: value.minutes } : {}), ...(value.reason ? { reason: value.reason } : {}) });
  const candidates = value.candidates.map(candidateOf);
  if (!resolution || candidates.some(candidate => !candidate) || resolution.candidateRefs.some(ref => !candidates.some(candidate => candidate?.ref === ref))) return;
  if(value.status!==undefined&&value.status!=='uncertain')return;
  const expected=value.expected===undefined?undefined:normalizeExpectedRelativeUpdate(value.expected);
  const shift = resolution.kind === 'target' && !value.status && normalizeTimeAdjustment({kind:'shift',minutes:value.shiftMinutes});
  return { ...resolution, candidates: candidates as ContextEventCandidate[], ...(value.status==='uncertain'?{status:'uncertain' as const}:{}),...(expected&&candidates.some(candidate=>candidate?.eventId===expected.eventId)?{expected}:{}), ...(shift && {shiftMinutes:shift.minutes}), createdAt: value.createdAt, expiresAt: value.expiresAt };
}
// 当前讨论和展示优先于旧的最后一次写入；候选仍只是回读目标，不是当前忙闲事实。
export function readContextEventCandidates(state: ShortTermState, now?: string): ContextEventCandidate[] {
  const facts = new Map<string, FeishuCalendarEvent>();
  for (const turn of state.conversation_context?.turns || []) for (const event of turn.facts) facts.set(event.id, event);
  const output = new Map<string, ContextEventCandidate>();
  const add = (event: FeishuCalendarEvent | undefined, active: boolean) => { if (!event || output.has(event.id)) return; const candidate = contextCandidate(event, output.size + 1, active); if (candidate) output.set(event.id, candidate); };
  const resolution = normalizePendingResolution(state.pending_resolution);
  if (resolution && resolution.expiresAt > Date.parse(now || new Date().toISOString())) for (const candidate of resolution.candidates) add({ id: candidate.eventId, title: candidate.title, start: `${candidate.date} ${candidate.startTime}`, ...(candidate.endTime ? { end: `${candidate.endDate || candidate.date} ${candidate.endTime}` } : {}), location: candidate.location }, true);
  for (const id of state.conversation_context?.discussion?.activeEventIds || []) add(facts.get(id), true);
  for (const item of [...(state.recent_event_items || []), ...(state.briefing_items || []), ...(state.last_event ? [state.last_event] : [])]) add(facts.get(item.eventId) || { id: item.eventId, title: item.title, start: item.date && item.startTime ? `${item.date} ${item.startTime}` : '' }, output.size === 0);
  return [...output.values()];
}
// 旧选择过期后不能仅靠“第一场/是”继续执行，用户需要重新核对候选。
export function resolveContextEvent(state: ShortTermState, ref: string, now?: string): ContextEventCandidate | undefined {
  const pending = normalizePendingResolution(state.pending_resolution);
  if(pending?.status==='uncertain'&&pending.candidateRefs.includes(ref))return;
  if (pending?.candidateRefs.includes(ref) && pending.expiresAt <= Date.parse(now || new Date().toISOString())) return;
  return readContextEventCandidates(state, now).find(candidate => candidate.ref === ref);
}
// 问句只由封闭类型和真实候选生成，不接受模型自由正文。
export function businessResolutionQuestion(resolution: BusinessResolution, candidates: ContextEventCandidate[], repeated = false): string {
  const labels = candidates.map(candidate => formatCalendarEventDetail({ id: candidate.eventId, title: candidate.title, start: `${candidate.date} ${candidate.startTime}`,...(candidate.location?{location:candidate.location}:{}) },{details:true}));
  if (resolution.kind === 'time_adjustment') return `你想把“${labels[0]}”整场推迟${resolution.minutes}分钟，还是把结束时间延长${resolution.minutes}分钟？`;
  const hours=candidates.map(candidate=>Number(candidate.startTime.slice(0,2)));
  const sharedPeriod=hours.every(hour=>hour<12)?'上午':hours.every(hour=>hour>=12&&hour<18)?'下午':hours.every(hour=>hour>=18)?'晚上':undefined;
  const prefix = resolution.reason === 'name_mismatch' ? '没有找到名称一致的日程，以下只是相近候选，尚未修改。' : repeated&&sharedPeriod?`这几场都在${sharedPeriod}，你指的是哪一场？`:repeated?'我还不能区分这几场，你指的是下面哪一场？':'你指的是哪一场？';
  return `${prefix}\n${labels.map((label, index) => `${index + 1}. ${label}`).join('\n')}`;
}
// 只有业务入口可以保存追问候选；新建草案和待选修改对象分别保存。
export function recordBusinessResolution(input: { state: ShortTermStateStore; resolution: BusinessResolution; now?: string; candidates?: ContextEventCandidate[]; shiftMinutes?:number }): { ok: boolean; reply: string } {
  const resolution = normalizeBusinessResolution(input.resolution), now = input.now || new Date().toISOString();
  const known = new Map([...readContextEventCandidates(input.state.snapshot(), now), ...(input.candidates || []).map(candidateOf).filter((candidate): candidate is ContextEventCandidate => !!candidate)].map(candidate => [candidate.ref, candidate]));
  if (!resolution || !Number.isFinite(Date.parse(now)) || resolution.candidateRefs.some(ref => !known.has(ref))) return { ok: false, reply: '这组日程选择已经失效，请重新查询要调整的安排；本次没有修改。' };
  const previous=normalizePendingResolution(input.state.snapshot().pending_resolution);
  if(previous?.status==='uncertain')return {ok:false,reply:'上次修改的结果还需要核对，请先查询实际日历，别重复提交。'};
  const candidates = resolution.candidateRefs.map(ref => known.get(ref)!);
  const shift = resolution.kind === 'target' && normalizeTimeAdjustment({kind:'shift',minutes:input.shiftMinutes});
  input.state.update({ pending_resolution: { ...resolution, candidates, ...(shift && {shiftMinutes:shift.minutes}), createdAt: now, expiresAt: Date.parse(now) + CONVERSATION_LIMITS.confirmationIdleMs } });
  input.state.clearPendingClarification();
  return { ok: true, reply: businessResolutionQuestion(resolution, candidates,previous?.kind===resolution.kind&&previous.candidateRefs.length===resolution.candidateRefs.length&&previous.candidateRefs.every(ref=>resolution.candidateRefs.includes(ref))) };
}

// 写入结果不明时保存真实对象，不能换一种指代重复叠加同一相对调整。
export function markBusinessResolutionUncertain(input:{state:ShortTermStateStore;candidate:ContextEventCandidate;expected?:ExpectedRelativeUpdate;now?:string}):void{const candidate=candidateOf(input.candidate),now=input.now||new Date().toISOString();if(!candidate||!Number.isFinite(Date.parse(now)))return;input.state.update({pending_resolution:{kind:'target',candidateRefs:[candidate.ref],candidates:[candidate],status:'uncertain',...(input.expected?{expected:input.expected}:{}),createdAt:now,expiresAt:Date.parse(now)+CONVERSATION_LIMITS.confirmationIdleMs}});}

// 旧未知记录缺少期望值时仍保留未知；非法扩展不能获得修改权限。
function normalizeExpectedRelativeUpdate(value:unknown):ExpectedRelativeUpdate|undefined{
 if(!record(value)||typeof value.eventId!=="string"||!value.eventId||value.eventId.length>500||!record(value.patch)||!record(value.event)||Buffer.byteLength(JSON.stringify(value))>8192)return;
 const patch=value.patch,event=value.event;
 if(event.id!==value.eventId||typeof event.title!=="string"||!event.title||event.title.length>1000||typeof event.start!=="string"||typeof event.end!=="string"||!calendarEventInterval({start:event.start,end:event.end})||typeof patch.title!=="string"||typeof patch.date!=="string"||typeof patch.startTime!=="string"||typeof patch.endDate!=="string"||typeof patch.endTime!=="string"||`${patch.date} ${patch.startTime}`!==event.start||`${patch.endDate} ${patch.endTime}`!==event.end)return;
 if(patch.location!==undefined&&typeof patch.location!=="string"||patch.notes!==undefined&&typeof patch.notes!=="string"||patch.reminderAtStart!==undefined&&typeof patch.reminderAtStart!=="boolean"||patch.reminderMinutes!==undefined&&!(typeof patch.reminderMinutes==="number"&&Number.isInteger(patch.reminderMinutes)&&patch.reminderMinutes>=0||Array.isArray(patch.reminderMinutes)&&patch.reminderMinutes.length<=3&&patch.reminderMinutes.every((x:unknown)=>typeof x==="number"&&Number.isInteger(x)&&x>0)))return;
 const {appendNotesHash, adjustmentHash} = value;
 if(appendNotesHash !== undefined && (typeof appendNotesHash !== 'string' || !/^[a-f0-9]{64}$/.test(appendNotesHash)))return;
 if(adjustmentHash !== undefined && (!appendNotesHash || typeof adjustmentHash !== 'string' || !/^[a-f0-9]{64}$/.test(adjustmentHash)))return;
 return {eventId:value.eventId,patch:structuredClone(patch) as import("../contract/index.js").EventDraft,event:structuredClone(event) as FeishuCalendarEvent,
   ...(appendNotesHash && {appendNotesHash}), ...(adjustmentHash && {adjustmentHash})};
}
