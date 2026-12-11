// 对话回复只接收业务事实；调用方持有日历和模型权限，本层不能执行任何工具。
import type { ConfirmedUpdateFields } from '../agent-api/conversation-calendar.js';
import type { EventQuery } from '../contract/index.js';
import type { FeishuCalendarEvent } from '../calendar/feishu/types.js';
import type { SeedLiteItem, SeedPlanningFields } from '../seed-lite/index.js';
import type { ShortTermState } from '../state/index.js';

export type DialogueReplyInput = {
  request: string;
  secretaryContext?:import("../secretary-memory/index.js").SecretaryContext;
  now?: string;
  timezone: string;
  actionTypes: string[];
  operations: Array<{ id: string; type: string; ok: boolean; calendarChanged: boolean; reply: string; warnings?: string[] }>;
  events: FeishuCalendarEvent[];
  writes: Array<{ kind: 'create' | 'update' | 'delete'; ok: boolean; event?: FeishuCalendarEvent; eventId?: string; defaultDuration?: boolean; changedFields?: ConfirmedUpdateFields }>;
  queries: Array<{ query: EventQuery; ok: boolean; complete: boolean; readAt: string; eventIds: string[]; beforeWrite?: boolean; purpose: 'answer' | 'validation' | 'support' }>;
  todos: SeedLiteItem[];
  todoCoverage?: 'complete' | 'unavailable';
  factsPartial?: boolean;
  state: ShortTermState;
  fallbackReply: string;
};
export type OutcomeState = { operationId: string; state: 'succeeded' | 'failed' | 'uncertain' };
export type DialogueReplyResult = { ok: true; reply: string; readRequest?: EventQuery } | { ok: false };
export type ReplyFact = { ref: string; title: string; start?: string; end?: string; location?: string; notes?:string; busy?: boolean; durationMinutes?: number };
export type HistoricalReplyFact=ReplyFact&{historical:true;currentOccupancy:'unverified';authorityForWrites:false};
export type ReplyChange={kind:'create'|'update'|'delete';historical:true;before?:HistoricalReplyFact;after?:HistoricalReplyFact};
export type ReplyQuery = { ref: string; query: EventQuery; ok: boolean; complete: boolean; readAt: string; eventRefs: string[]; eventCount: number; eventRefsComplete: boolean; beforeWrite?: boolean; purpose: 'answer' | 'validation' | 'support' };
export type ReplyPending = { ref: string; status: 'unconfirmed' | 'uncertain' | 'expired'; occupied: false | 'unknown'; title?: string; date?: string; startTime?: string; endTime?: string; endDate?: string; location?: string; durationMinutes?: number; missing?: string[] };
export type ReplyProjection = {
  request: string;
  now?: string;
  timezone: string;
  operations: Array<{ ref: string; type: string } & OutcomeState>;
  events: ReplyFact[];
  writes: Array<{ ref: string; kind: 'create' | 'update' | 'delete'; ok: boolean; eventRef?: string; changedFields?: ConfirmedUpdateFields }>;
  queries: ReplyQuery[];
   todos: Array<{ ref: string; title: string; notes?: string; targetDate?: string; reminderAt?: string; carriedOver?: boolean; occupied: false } & SeedPlanningFields>;
  pending: ReplyPending[];
  proposals: Array<ReplyFact & { status: 'unconfirmed'; occupied: false; optionNumber: number }>;
  memoryPreview?:{ref:string;operation:'save'|'revoke';description?:string;memory?:import('../confirmed-memory/contracts.js').ConfirmedBusinessMemory;status:'unconfirmed'|'expired';saved:false;contentAvailable:boolean};
  plan?: { ref: string; status: 'draft' | 'executing' | 'uncertain'; expired: boolean; occupied: false | 'unknown'; items: ReplyFact[]; unscheduled: Array<{ title: string; reason: string }> };
  history: Array<{ ref:string; text: string; historical: true; currentOccupancy:'unverified'; authorityForWrites:false; facts?:HistoricalReplyFact[]; changes?:ReplyChange[]; assistantText?: string; queries?: Array<{ query: EventQuery; ok: boolean; complete: boolean; readAt: string; eventCount: number; beforeWrite?: boolean; purpose: 'answer' | 'validation' | 'support'; historical: true }> }>;
  discussion?: { historical: true; range?: { startDate: string; endDate: string }; activeEventIds: string[]; queryOk?: boolean; complete?: boolean; readAt?: string };
  secretaryContext?:import("../secretary-memory/index.js").SecretaryContext;
  contextPartial: boolean;
  todoCoverage: 'complete' | 'unavailable';
};
