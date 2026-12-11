// 日历动作执行器：把合同层动作分派给日历 adapter，非写入阶段动作直接跳过。

import {
  createEvent,
  type CalendarGuardFailure,
  listEvents,
  updateEvent,
  type DeterministicCalendarAdapter,
} from "../calendar-api/index.js";
import type { CalendarAction, EventDraft } from "../contract/index.js";
import type { FeishuCalendarEvent, FeishuResult } from "./feishu/types.js";

export type CalendarAdapter = DeterministicCalendarAdapter;

export type CalendarExecutionSkippedResult = {
  ok: false;
  code: "skipped";
  message: string;
};

export type CalendarBatchCreateItem = {
  itemNumber: number;
  event: EventDraft;
};

export type CalendarBatchCreateFailureResult = Extract<FeishuResult<FeishuCalendarEvent>, { ok: false }> & {
  postWriteWarning?: string;
  partialData: FeishuCalendarEvent[];
  // 返回失败的请求；网络错误时不能据此断言远端没有写入。
  failedItem: CalendarBatchCreateItem;
  unexecutedItems: CalendarBatchCreateItem[];
};

export type CalendarExecutionResult =
  | FeishuResult<FeishuCalendarEvent>
  | FeishuResult<FeishuCalendarEvent[]>
  | CalendarBatchCreateFailureResult
  | CalendarGuardFailure
  | CalendarExecutionSkippedResult;

// 执行日历动作；Phase 3 只允许 create/list/update 进入 adapter。
export async function executeCalendarAction(
  action: CalendarAction,
  adapter: CalendarAdapter,
): Promise<CalendarExecutionResult> {
  switch (action.type) {
    case "compare_availability":
    case "calendar_duration_selection":
    case "calendar_copy_event":
    case "calendar_reuse_event_slot":
    case "snooze_reminder":
    case "undo_calendar_write":
    case "confirm_image_preview":
    case "draft_availability_message":
    case "manage_memory":case "confirm_memory":case "review_agenda":case "conversation_reply":case "compose_turn":return {ok:false,code:"skipped",message:"对话编排由服务端业务入口处理。"};
    case "create_event":
      return createEvent(adapter, action.event);
    case "create_recurring_event":
      return createEvent(adapter, action.event);
    case "create_events": {
      const created: FeishuCalendarEvent[] = [];
      const warnings = new Set<string>();
      for (const [index, event] of action.events.entries()) {
        const result = await createEvent(adapter, event);
        if (!result.ok) {
          // 已成功写入的事实必须交给上层处理；失败后不回滚、不重试、不继续写入。
          return {
            ...result,
            ...(warnings.size ? { postWriteWarning: [...warnings].join("\n") } : {}),
            partialData: created,
            failedItem: { itemNumber: index + 1, event },
            unexecutedItems: action.events.slice(index + 1).map((remaining, offset) => ({
              itemNumber: index + offset + 2,
              event: remaining,
            })),
          };
        }
        created.push(result.data);
        if (result.postWriteWarning) warnings.add(result.postWriteWarning);
      }
      return { ok: true, data: created, ...(warnings.size ? { postWriteWarning: [...warnings].join("\n") } : {}) };
    }
    case "create_and_propose_schedule":
      return { ok: false, code: "skipped", message: "create_and_propose_schedule 由 API Bridge 拆成创建和排程推荐。" };
    case "create_and_clarify":
      return { ok: false, code: "skipped", message: "创建和追问由日程入口分步处理，不直接执行组合动作。" };
    case "analyze_schedule":
      return { ok: false, code: "skipped", message: "只读分析由业务入口读取真实日历后执行。" };
    case "list_events":
      return listEvents(adapter, { date: action.date, range: action.range });
    case "update_event":
      if (action.target.kind === "briefing_item") {
        return { ok: false, code: "skipped", message: "briefing_item 修改留到日报阶段处理。" };
      }
      if (action.target.kind !== "last_event") {
        return { ok: false, code: "skipped", message: "结构化查询修改由 API Bridge 先解析成事件 ID。" };
      }

      return updateEvent(adapter, { eventId: action.target.eventId, patch: action.patch });
    case "update_and_create_events":
      return { ok: false, code: "skipped", message: "update_and_create_events 由 API Bridge 按顺序拆成修改和创建。" };
    case "plan_range":
    case "confirm_plan":return {ok:false,code:"skipped",message:"多日规划由确认流程处理，不能直接写入。"};
    case "propose_schedule":
      return { ok: false, code: "skipped", message: "propose_schedule 由 API Bridge 生成排程推荐。" };
    case "confirm_schedule":
      return { ok: false, code: "skipped", message: "confirm_schedule 由 API Bridge 执行排程确认。" };
    case "remember_todo":
      return { ok: false, code: "skipped", message: "remember_todo 由 API Bridge 写入待推进事项。" };
    case "manage_todos":
      return { ok: false, code: "skipped", message: "manage_todos 由 API Bridge 管理待推进事项。" };
    case "clarify":
      return { ok: false, code: "skipped", message: "clarify 不执行日历工具。" };
    case "request_delete_event":
      return { ok: false, code: "skipped", message: "request_delete_event 由 API Bridge 写入待确认状态。" };
    case "request_delete_events":
      return { ok: false, code: "skipped", message: "request_delete_events 由 API Bridge 查询并写入待确认状态。" };
    case "confirm_delete":
      return { ok: false, code: "skipped", message: "confirm_delete 由 API Bridge 执行删除确认。" };
    case "confirm_create":
      return { ok: false, code: "skipped", message: "confirm_create 由 API Bridge 执行创建确认。" };
    case "daily_briefing":
      return { ok: false, code: "skipped", message: "daily_briefing 留到后续阶段处理。" };
    case "scope_decline":
      return { ok: false, code: "skipped", message: "范围拒绝不执行日历工具。" };
    case "settings_summary":
      return { ok: false, code: "skipped", message: "settings_summary 由 API Bridge 生成只读设置说明。" };
    case "status_overview":
      return { ok: false, code: "skipped", message: "status_overview 由 API Bridge 生成只读状态总览。" };
    case "dismiss_context":
      return { ok: false, code: "skipped", message: "dismiss_context 由 API Bridge 清理短期上下文。" };
  }
}
