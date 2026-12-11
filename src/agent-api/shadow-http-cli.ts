// 本机 shadow HTTP 入口：组装服务端依赖后，只给本机 OpenClaw 调用最小 payload。

import "dotenv/config";
import {resolve} from "node:path";
import {createFileConfirmedMemoryStore} from "../confirmed-memory/index.js";
import {createFileSecretaryProfileSource} from "../secretary-memory/file-source.js";
import { createLiveFeishuCalendarAdapter } from "../calendar/feishu/live-adapter.js";
import { createClarifyEventDraftRepairer, createClarifyRepairRequestOptions } from "../clarify-repair/index.js";
import { loadConfig } from "../config/index.js";
import {
  createCalendarToolCallRequestOptions,
  createModelDecisionClient,
  createOpenAICompatibleTransport,
} from "../decision/model/index.js";
import { createImageDraftParserFromEnv, createImageDraftRequestOptions } from "../image-capture/index.js";
import { evaluateLiveConfigGate, formatLiveConfigGateReport } from "../live/config-gate.js";
import { createFileMemoryDreamStore } from "../memory-dream/index.js";
import { createLocalAddressFetch } from "../net/local-address-fetch.js";
import { createFileSeedLiteStore } from "../seed-lite/index.js";
import {createFileBusinessVocabularySource} from "../secretary-memory/business-vocabulary.js";
import { loadAppSettings } from "../settings/index.js";
import { createFileInteractionState } from "../state/file-store.js";
import { createFileWechatReminderStore, DEFAULT_WECHAT_REMINDER_LEAD_MINUTES } from "../wechat-reminder/index.js";
import { resolveShadowCalendarTarget } from "./shadow-calendar-target.js";
import { createControlledShadowRoute } from "./controlled-shadow-route.js";
import { startShadowHttpServer } from "./shadow-http-server.js";

const config = loadConfig();
const appSettings = loadAppSettings();
const gate = evaluateLiveConfigGate(config);
if (!gate.ok) {
  console.log(formatLiveConfigGateReport(gate));
  process.exitCode = 1;
} else {
  await startServerWithLiveDependencies();
}

// 组装真实微信入口依赖；写入目标必须通过主日历 gate。
async function startServerWithLiveDependencies() {
  const target = resolveShadowCalendarTarget(config);
  if (!target.ok) {
    console.log("Shadow HTTP server: failed");
    console.log(target.message);
    process.exitCode = 1;
    return;
  }

  const feishuFetch = createLocalAddressFetch(process.env.NAVI_OUTBOUND_LOCAL_ADDRESS, process.env.NAVI_FEISHU_RESOLVE_IP);
  const modelFetch = createLocalAddressFetch(process.env.NAVI_OUTBOUND_LOCAL_ADDRESS, process.env.NAVI_MODEL_RESOLVE_IP);
  // 三个模型入口使用相同切换边界；备用模型只接收未成功的模型请求。
  function createServerModelTransport(input: { requestOptions: Record<string, unknown> }) {
    return createOpenAICompatibleTransport({
      baseUrl: config.modelBaseUrl || "",
      apiKey: config.modelApiKey || "",
      fetch: modelFetch,
      requestOptions: input.requestOptions,
      fallbackModel: process.env.MODEL_FALLBACK_NAME,
      onFallback: record => console.warn(JSON.stringify(record)),
    });
  }

  const calendar = await createLiveFeishuCalendarAdapter({
    config: {
      appId: config.feishuAppId,
      appSecret: config.feishuAppSecret,
      calendarId: target.calendarId,
      timezone: config.timezone,
      defaultAttendeeOpenId: config.feishuDefaultAttendeeOpenId,
    },
    fetch: feishuFetch,
  });

  if (!calendar.ok) {
    console.log("Shadow HTTP server: failed");
    console.log(calendar.message);
    process.exitCode = 1;
  } else {
    const interaction = await createFileInteractionState(process.env.NAVI_SHORT_TERM_STATE_FILE || appSettings.stateFiles.interaction);
    const route = createControlledShadowRoute({
      expectedSecret: config.wechatEntrySecret || "",
      state: interaction.state,
      saveInteractionState: interaction.save,
      logRequest: (record) => console.info(JSON.stringify(record)),
      seenMessageIds: new Set<string>(),
      decisionClient: createModelDecisionClient({
        model: config.modelName || "",
        analysisTransport: createServerModelTransport({ requestOptions: {} }),
        transport: createServerModelTransport({
          requestOptions: createCalendarToolCallRequestOptions(),
        }),
      }),
      calendar: calendar.data,
      now: readShadowRouteNow,
      timezone: config.timezone,
      seedStore: createFileSeedLiteStore(process.env.SEED_LITE_STATE_FILE || appSettings.stateFiles.seedLite),
      confirmedMemoryStore:appSettings.features.memoryDream?createFileConfirmedMemoryStore({path:resolve(process.env.NAVI_CONFIRMED_MEMORY_FILE||appSettings.stateFiles.confirmedMemory)}):undefined,
      businessVocabularySource:appSettings.features.memoryDream?createFileBusinessVocabularySource({path:resolve(process.env.NAVI_BUSINESS_VOCABULARY_FILE||appSettings.stateFiles.businessVocabulary)}):undefined,
      secretaryProfileSource:appSettings.features.memoryDream?createFileSecretaryProfileSource({path:process.env.NAVI_SECRETARY_HISTORY_FILE||appSettings.stateFiles.secretaryHistory,calendar:calendar.data,timezone:config.timezone}):undefined,
      memoryDreamStore: createFileMemoryDreamStore(process.env.MEMORY_DREAM_STATE_FILE || appSettings.stateFiles.memoryDream),
      wechatReminderStore: createFileWechatReminderStore(process.env.WECHAT_REMINDER_STATE_FILE || appSettings.stateFiles.wechatReminder),
      defaultWechatReminderLeadMinutes: readLeadMinutes(process.env.WECHAT_REMINDER_LEAD_MINUTES, appSettings.reminders.wechatLeadMinutes),
      imageDraftParser: createImageDraftParserFromEnv(process.env, {
        model: config.modelName || "",
        transport: createServerModelTransport({
          requestOptions: createImageDraftRequestOptions(),
        }),
      }), // 只有 IMAGE_CAPTURE_ENABLE_DRAFT=1 时才启用图片草稿解析。
      clarifyEventDraftRepairer: createClarifyEventDraftRepairer({
        model: config.modelName || "",
        transport: createServerModelTransport({
          requestOptions: createClarifyRepairRequestOptions(),
        }),
      }),
    });

    const host = "127.0.0.1";
    const port = Number(process.env.SHADOW_ROUTE_PORT || "37891");
    await startShadowHttpServer({ route, host, port });
    console.log(`Shadow HTTP server: listening on http://${host}:${port}/calendar-agent/shadow`);
  }
}

function readLeadMinutes(value: string | undefined, fallback: number[] = DEFAULT_WECHAT_REMINDER_LEAD_MINUTES): number[] {
  const raw = value || fallback.join(",");
  const minutes = raw
    .split(",")
    .map((item) => Number(item.trim()))
    .filter((item) => Number.isInteger(item) && item > 0);
  return minutes.length > 0 ? minutes : fallback;
}

// 真实长驻服务每次请求都取当前时间；SHADOW_ROUTE_NOW 只用于测试时显式冻结时间。
function readShadowRouteNow(): string {
  return process.env.SHADOW_ROUTE_NOW || new Date().toISOString();
}
