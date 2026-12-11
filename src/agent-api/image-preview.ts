// 微信图片的识别、预览和确认校验。实际写入由日历执行器统一处理。
import type { CalendarAction, EventDraft } from '../contract/index.js';
import type { ImagePreviewConfirmation, ImagePreviewSelection } from '../contract/image-confirmation.js';
import { calendarEventInterval } from '../calendar/time-interval.js';
import { normalizeExplicitWeekdayCreateDates } from '../calendar/weekday-guard.js';
import { runDecisionLoop } from '../loop/index.js';
import { formatCalendarEventLine } from '../reply/event-format.js';
import { confirmationContext } from '../state/confirmation-context.js';
import { activeImagePreview, normalizePendingImagePreview } from '../state/image-preview.js';
import { createShortTermStateStore, type ShortTermState } from '../state/index.js';
import { hasStartTimeEvidence } from '../tool-contract/time-evidence.js';
import type { CalendarAgentRequest, CalendarAgentResponse } from './types.js';

type CreateFromImage = Extract<CalendarAction, { type: 'create_event' | 'create_events' }>;

// 图片内容只用来提取结构化草案，不沿用旧确认、待办或可写操作。
export async function prepareWechatImagePreview(
  input: CalendarAgentRequest, requestId: string, message: { id: string; text: string },
): Promise<CalendarAgentResponse> {
  input.state.clearPendingImageDraft();
  const draft = await runDecisionLoop({
    message, inputOrigin: 'image_text', state: createShortTermStateStore(),
    decisionClient: input.decisionClient, now: input.now, timezone: input.timezone,
  });
  if (!draft.ok || !isCreateFromImage(draft.action)) {
    const question = draft.ok && draft.action.type === 'clarify' && draft.action.missing.length === 1 &&
      ['title', 'date', 'startTime'].includes(draft.action.missing[0]) ? draft.action.question : undefined;
    return unavailable(requestId, question
      ? `${question}\n也可以把完整的日程发成文字。`
      : '我没能从图里读出完整的日程。可以发一张更清楚的图，或把事项、日期和时间发过来。');
  }
  const checked = normalizeExplicitWeekdayCreateDates({ action: draft.action, text: message.text, now: input.now, timezone: input.timezone });
  if (!checked.ok || !isCreateFromImage(checked.action)) {
    return unavailable(requestId, '图里的日期和星期对不上。可以把正确的日期和时间发过来。');
  }
  const items = checked.action.type === 'create_event' ? [checked.action.event] : checked.action.events;
  const draftGroup = normalizePendingImagePreview({ previewId: requestId, previewedAt: input.now || new Date().toISOString(), items });
  if (!draftGroup) return unavailable(requestId, '图里的时间或场次还需要核对。可以发一张更清楚的图。');
  input.state.update({ pending_image_draft: draftGroup });
  const lines = draftGroup.items.map((event, index) => formatCalendarEventLine({
    id: requestId + ':' + index, title: event.title, location: event.location,
    start: `${event.date} ${event.startTime}`,
    ...(event.endTime ? { end: `${event.endDate || event.date} ${event.endTime}` } : {}),
  }, index + 1, { natural: true, now: input.now, timezone: input.timezone }));
  return { ok: true, calendarChanged: false, actionType: 'image_preview', requestId,
    reply: ['我从图里读到这些安排。', ...lines, lines.length === 1
      ? '对的话，回“确认图片日程”或“加进去”。'
      : '你可以回“都加进去”，也可以说只加第几场。'].join('\n') };
}

// 在核对当前草案、所选编号和时间证据后才交还可执行的日程。
export function resolveImageConfirmation(
  input: CalendarAgentRequest, source: string, confirmation?: ImagePreviewConfirmation,
): { action: CreateFromImage } | { reply: string; actionType: string; ok: boolean } {
  const state = input.state.snapshot();
  const preview = activeImagePreview(state, input.now);
  const ref = confirmationContext(state, input.now).find(item => item.kind === 'image')?.ref;
  if (!preview || !ref) {
    input.state.clearPendingImageDraft();
    return { ok: false, actionType: 'image_preview_expired', reply: '图片草案已经过期。重发截图，我再给你看一次。' };
  }
  if (confirmation && confirmation.confirmationRef !== ref) {
    return { ok: false, actionType: 'image_selection_invalid', reply: '截图草案已经更新了。你想加最新这张图里的哪几场？' };
  }
  if (confirmation?.confirmed === false) {
    input.state.clearPendingImageDraft();
    return { ok: true, actionType: 'image_preview_dismissed', reply: '好，这张图里的日程先不加。' };
  }
  const selections: ImagePreviewSelection[] = confirmation?.items || preview.items.map((_event, index) => ({ number: index + 1 }));
  const events: EventDraft[] = [];
  for (const selection of selections) {
    const original = preview.items[selection.number - 1];
    if (!original) return { ok: false, actionType: 'image_selection_invalid', reply: `这张图里有 ${preview.items.length} 场。你想加哪几场？` };
    if (selection.startTime === undefined) {
      events.push(original);
      continue;
    }
    if (!hasStartTimeEvidence(selection, source)) {
      return { ok: false, actionType: 'image_selection_invalid', reply: `第 ${selection.number} 场要改到几点？` };
    }
    events.push(changeStart(original, selection.startTime));
  }
  if (input.selectImageDraftCalendar?.() === false) {
    return { ok: false, actionType: 'image_preview_expired', reply: '我没能核对这份草案原来的日历。重发一下截图，我再给你看一次。' };
  }
  input.state.clearPendingImageDraft();
  return { action: events.length === 1 ? { type: 'create_event', event: events[0] } : { type: 'create_events', events } };
}

// 普通新建工具不能替代图片确认，否则会绕过所选编号和原日历限制。
export function reusesImagePreviewWithoutConfirmation(action: CalendarAction, state: ShortTermState): boolean {
  const preview = state.pending_image_draft;
  if (!preview) return false;
  const items = 'items' in preview ? preview.items : [preview];
  if (action.type === 'compose_turn') return action.actions.some(step => reusesImagePreviewWithoutConfirmation(step, state));
  const events = 'events' in action ? action.events : 'event' in action ? [action.event] : [];
  // 比较已提取的业务字段，不猜用户的确认意图。
  const titleKey = (title: string) => title.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
  return events.some(event => items.some(candidate => titleKey(event.title) === titleKey(candidate.title)));
}

// 起点挪动时沿用图上可核对的时长。缺结束时仍交给普通日历流程。
function changeStart(event: EventDraft, startTime: string): EventDraft {
  if (!event.endTime) return { ...event, startTime };
  const interval = calendarEventInterval({ start: `${event.date} ${event.startTime}`, end: `${event.endDate || event.date} ${event.endTime}` });
  const revised = calendarEventInterval({ start: `${event.date} ${startTime}` });
  if (!interval || !revised) return event;
  const end = new Date((revised.startMinute + interval.endMinute - interval.startMinute) * 60_000).toISOString();
  const { endDate: _previous, ...rest } = event;
  return { ...rest, startTime, endTime: end.slice(11, 16), ...(end.slice(0, 10) !== event.date ? { endDate: end.slice(0, 10) } : {}) };
}

// 识图不接受删除、查询和其他会话动作作为草案。
function isCreateFromImage(action: CalendarAction): action is CreateFromImage {
  return action.type === 'create_event' || action.type === 'create_events';
}

// 留下可继续处理的方式，无需让用户自行推断识图错误。
function unavailable(requestId: string, reply: string): CalendarAgentResponse {
  return { ok: false, actionType: 'image_preview_unavailable', requestId, reply };
}
