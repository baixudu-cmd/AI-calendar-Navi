// 决策模块出口：保留本地决策接口，并导出注入式模型适配器。

import type {SecretaryContext} from '../secretary-memory/index.js';
import type {DialogueReplyInput,DialogueReplyResult} from "../dialogue/reply.js";
import type { ScheduleAnalysisRequest, ScheduleAnalysisResult } from "./model/schedule-analysis.js";
import { type ShortTermState } from "../state/index.js";

export type CalendarDecisionInspection = {
  query: import("../contract/index.js").EventQuery;
  events: import("../calendar/feishu/types.js").FeishuCalendarEvent[];
  complete: true;
  readAt: string;
  scope: "current_turn";
  authorityForWrites: false;
};

export type DecisionRequest = {
  inputOrigin?: "image_text";
  calendarInspection?: CalendarDecisionInspection;
  text: string;
  state: ShortTermState;
  secretaryContext?:SecretaryContext;
  now?: string;
  timezone?: string;
};

export type DecisionClient = {
  decide(request: DecisionRequest): Promise<unknown>;
  replyToTurn?(request:DialogueReplyInput):Promise<DialogueReplyResult>;
  analyzeSchedule?(request: ScheduleAnalysisRequest): Promise<ScheduleAnalysisResult>;
};

// 调用注入的决策客户端，确保语义判断只有这一个入口。
export async function decideNextAction(client: DecisionClient, request: DecisionRequest): Promise<unknown> {
  return client.decide(request);
}

export * from "./model/index.js";
