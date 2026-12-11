// 受控 shadow route：固定服务端依赖，只让外部调用方传文本、消息元信息和 secret。

import {createHash} from "node:crypto";
import type { CalendarAdapter } from "../calendar/action-executor.js";
import type { ClarifyEventDraftRepairer } from "../clarify-repair/index.js";
import type { DecisionClient } from "../decision/index.js";
import type { ImageDraftParser } from "../image-capture/index.js";
import type { MemoryDreamStore } from "../memory-dream/index.js";
import type { SeedLiteStore } from "../seed-lite/index.js";
import type { ShortTermStateStore } from "../state/index.js";
import type { WechatReminderStore } from "../wechat-reminder/index.js";
import { handleCalendarAgentRequest, type CalendarAgentMedia, type CalendarAgentResponse } from "./index.js";
import {canRecoverRelativeReplay,recoverRepeatedRelativeUpdate} from './update-recovery.js';

export type ControlledShadowRouteRequest = {
  text: string;
  secret: string;
  requestId?: string;
  messageId?: string;
  media?: CalendarAgentMedia;
  signal?: AbortSignal;
};

export type ControlledShadowRouteDependencies = {
  expectedSecret: string;
  confirmedMemoryStore?:import("../confirmed-memory/index.js").ConfirmedMemoryStore;
  businessVocabularySource?:import("../secretary-memory/business-vocabulary.js").BusinessVocabularySource;
  secretaryProfileSource?:import("../secretary-memory/file-source.js").SecretaryProfileSource;
  state: ShortTermStateStore;
  decisionClient: DecisionClient;
  calendar: CalendarAdapter;
  seenMessageIds?: Set<string>;
  maxSeenMessageIds?: number;
  // 包含正在执行的请求；不会超时取消已经开始的日历写入。
  maxPendingRequests?: number;
  maxQueueWaitMs?: number;
  today?: string;
  now?: string | (() => string);
  timezone?: string;
  seedStore?: SeedLiteStore;
  wechatReminderStore?: WechatReminderStore;
  defaultWechatReminderLeadMinutes?: number[];
  imageDraftParser?: ImageDraftParser;
  clarifyEventDraftRepairer?: ClarifyEventDraftRepairer;
  memoryDreamStore?: MemoryDreamStore;
  saveInteractionState?: () => Promise<void>;
  logRequest?: (record: { event: "navi_request"; queueMs: number; elapsedMs: number; actionType: string; ok: boolean; calendarChanged: boolean }) => void;
};

export type ControlledShadowRouteHandler = (request: ControlledShadowRouteRequest) => Promise<CalendarAgentResponse>;

// 固定服务端依赖后，返回只接收外部请求的 handler。
export function createControlledShadowRoute(
  dependencies: ControlledShadowRouteDependencies,
): ControlledShadowRouteHandler {
  const seenMessageIds = dependencies.seenMessageIds || new Set<string>();
  const maxSeenMessageIds = readPositiveLimit(dependencies.maxSeenMessageIds, 4096);
  const maxPendingRequests = readPositiveLimit(dependencies.maxPendingRequests, 32);
  const maxQueueWaitMs = readPositiveLimit(dependencies.maxQueueWaitMs, 30_000);
  const replayReceipts=new Map<string,{textHash:string;reply:string;ok:true;actionType:string}>();
  // 缓存仅含小回执，日历正文和查询快照继续留在各自状态中。
  const cacheReceipt=(request:ControlledShadowRouteRequest,response:CalendarAgentResponse)=>{if(!request.messageId||request.messageId.length>500||request.media||!response.ok)return;const entry={textHash:createHash('sha256').update(request.text).digest('hex'),reply:response.reply,ok:true as const,actionType:response.actionType};if(Buffer.byteLength(JSON.stringify(entry),'utf8')+Buffer.byteLength(request.messageId,'utf8')>6144)return;replayReceipts.delete(request.messageId);replayReceipts.set(request.messageId,entry);while(replayReceipts.size>128)replayReceipts.delete(replayReceipts.keys().next().value!);};
  const pendingIds = new Map<string, { count: number; handled: boolean }>();
  let pendingCount = 0;
  let pending: Promise<void> = Promise.resolve();
  trimSeenMessageIds(seenMessageIds, maxSeenMessageIds);

  return (request) => {
    const arrivedAt = Date.now();
    if (request.secret !== dependencies.expectedSecret) {
      return Promise.resolve(rejectRequest(request, "rejected", "secret 校验失败。"));
    }
    if (pendingCount >= maxPendingRequests) {
      return Promise.resolve(rejectRequest(request, "queue_full", "请求队列已满，这条消息尚未处理，请稍后再试。"));
    }
    const messageId = request.messageId;
    const tracked = messageId
      ? pendingIds.get(messageId) || { count: 0, handled: seenMessageIds.has(messageId) }
      : undefined;
    if (tracked && messageId) {
      tracked.count += 1;
      pendingIds.set(messageId, tracked);
    }
    pendingCount += 1;
    // 单用户共享短期状态：按到达顺序处理，去重检查也必须在队列内完成。
    const result = pending.then(async () => {
      const startedAt = Date.now();
      let recordedResponse: CalendarAgentResponse | undefined;
      try {
        // 排队中的重复消息独立保留完成事实，不受历史容量淘汰影响。
        const recoveryPending=!!messageId&&dependencies.state.snapshot().turn_receipts?.some(receipt=>receipt.messageId===createHash("sha256").update(messageId).digest("hex")&&receipt.status!=="complete"&&receipt.createRecovery);
        const relativeReplay=canRecoverRelativeReplay(dependencies.state.snapshot(),messageId);
        const cachedTurn=messageId?replayReceipts.get(messageId):undefined;
        const savedTurn=messageId?[...(dependencies.state.snapshot().conversation_context?.turns||[])].reverse().find(turn=>turn.id===messageId):undefined;
        if(!recoveryPending&&!relativeReplay&&(savedTurn&&(savedTurn.text!==request.text||request.media)||cachedTurn&&(cachedTurn.textHash!==createHash('sha256').update(request.text).digest('hex')||request.media))){recordedResponse=rejectRequest(request,'rejected','同一消息编号的内容与原请求不一致，本次没有执行。');return recordedResponse;}
        if(!recoveryPending&&!relativeReplay&&messageId&&!request.media){
          const hash=createHash('sha256').update(request.text).digest('hex'),cached=replayReceipts.get(messageId);
          const reply=cached?.textHash===hash?cached.reply:savedTurn?.status==='complete'&&savedTurn.text===request.text&&savedTurn.assistantText&&Buffer.byteLength(savedTurn.assistantText,'utf8')<=5800?savedTurn.assistantText:undefined;
          if(reply){recordedResponse={ok:true,reply,actionType:'replayed',requestId:request.requestId||`shadow_${Date.now()}`};return recordedResponse;}
        }
        if (tracked?.handled&&!recoveryPending&&!relativeReplay) {
          recordedResponse = rejectRequest(request, "rejected", "这条消息已经处理过。");
          return recordedResponse;
        }
        // 仅取消尚未开始的请求；已经调用日历的动作必须等待真实结果。
        if (request.signal?.aborted || startedAt - arrivedAt >= maxQueueWaitMs) {
          recordedResponse = rejectRequest(request, "queue_expired", "等待处理的时间过长或连接已中断，这条消息尚未执行，请重新发送。");
          return recordedResponse;
        }
        // 已处理的相对修改重投只读核对，不让隐藏结果变成新的空日历回复或再次调用模型。
        const recovered=relativeReplay?await recoverRepeatedRelativeUpdate({
          state:dependencies.state,calendar:dependencies.calendar,messageId,
          requestId:request.requestId||`shadow_${Date.now()}`,now:readRouteNow(dependencies.now),
          seedStore:dependencies.seedStore,wechatReminderStore:dependencies.wechatReminderStore,
          defaultWechatReminderLeadMinutes:dependencies.defaultWechatReminderLeadMinutes,
          saveInteractionState:dependencies.saveInteractionState,
        }):undefined;
        let response = recovered||await handleControlledShadowRoute(request, { ...dependencies, seenMessageIds });
        // 保存回调可能一并持久化去重集合，必须先登记已经完成或结果待核对的消息。
        if ((response.ok || response.calendarChanged) && messageId) {
          if (tracked) tracked.handled = true;
          seenMessageIds.add(messageId);
        }
        // 拒绝只记录请求结果和去重事实，不写业务会话状态。
        if (response.actionType !== "scope_decline" && dependencies.saveInteractionState) {
          try {
            await dependencies.saveInteractionState();
          } catch {
            console.warn("会话状态保存失败，本次工具执行结果已保留。");
            response = { ...response, reply: response.reply + "\n这次对话进度未保存，重启后可能需要重新说明事项；已完成的日程无需重复提交。" };
          }
        }
        cacheReceipt(request,response);
        recordedResponse = response;
        return response;
      } finally {
        pendingCount -= 1;
        if (tracked && messageId && --tracked.count === 0) pendingIds.delete(messageId);
        trimSeenMessageIds(seenMessageIds, maxSeenMessageIds);
        // 只记录耗时与动作结果，不记录原文、账号或日程详情；日志异常不影响工具事实。
        if (dependencies.logRequest) {
          try {
            dependencies.logRequest({ event: "navi_request", queueMs: startedAt - arrivedAt, elapsedMs: Date.now() - startedAt, actionType: recordedResponse?.actionType || "route_error", ok: recordedResponse?.ok || false, calendarChanged: Boolean(recordedResponse?.calendarChanged) });
          } catch {
            console.warn("请求统计记录失败。");
          }
        }
      }
    });
    // 当前请求的异常仍交给调用方，但不能使后面的请求永久失败。
    pending = result.then(() => undefined, () => undefined);
    return result;
  };
}

// 历史按插入顺序淘汰；正在处理和排队的 ID 另存于有容量限制的 pendingIds。
function trimSeenMessageIds(ids: Set<string>, limit: number): void {
  for (const id of ids) {
    if (ids.size <= limit) break;
    ids.delete(id);
  }
}

// 非法配置直接失败，避免 NaN 或 Infinity 意外关闭资源限制。
function readPositiveLimit(value: number | undefined, fallback: number): number {
  const limit = value ?? fallback;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Route resource limits must be positive integers");
  return limit;
}

// 拒绝只说明本次请求未执行，不伪造日历成功结果。
function rejectRequest(request: ControlledShadowRouteRequest, actionType: string, reply: string): CalendarAgentResponse {
  return { ok: false, actionType, reply, requestId: request.requestId || `shadow_${Date.now()}` };
}

// 内部处理函数；对外使用 createControlledShadowRoute 固定依赖后得到的单参数 handler。
export async function handleControlledShadowRoute(
  request: ControlledShadowRouteRequest,
  dependencies: ControlledShadowRouteDependencies,
): Promise<CalendarAgentResponse> {
  const requestId = request.requestId || `shadow_${Date.now()}`;
  if (request.secret !== dependencies.expectedSecret) {
    return { ok: false, reply: "secret 校验失败。", actionType: "rejected", requestId };
  }

  return handleCalendarAgentRequest({
    text: request.text,
    requestId,
    messageId: request.messageId,
    media: request.media,
    state: dependencies.state,
    saveInteractionState: dependencies.saveInteractionState,
    decisionClient: dependencies.decisionClient,
    calendar: dependencies.calendar,
    seenMessageIds: dependencies.seenMessageIds,
    today: dependencies.today,
    now: readRouteNow(dependencies.now),
    timezone: dependencies.timezone,
    seedStore: dependencies.seedStore,
    wechatReminderStore: dependencies.wechatReminderStore,
    defaultWechatReminderLeadMinutes: dependencies.defaultWechatReminderLeadMinutes,
    imageDraftParser: dependencies.imageDraftParser,
    clarifyEventDraftRepairer: dependencies.clarifyEventDraftRepairer,
    memoryDreamStore: dependencies.memoryDreamStore,
    secretaryProfileSource:dependencies.secretaryProfileSource,
    businessVocabularySource:dependencies.businessVocabularySource,
    confirmedMemoryStore:dependencies.confirmedMemoryStore,
  });
}

// 每次请求独立读取当前时间，避免长驻 shadow server 把相对日期冻结在启动日。
function readRouteNow(now: ControlledShadowRouteDependencies["now"]): string | undefined {
  return typeof now === "function" ? now() : now;
}
