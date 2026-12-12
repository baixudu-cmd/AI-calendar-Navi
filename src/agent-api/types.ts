// 日程入口公共类型：由业务流程与组装入口共用，不包含执行逻辑。

import type {SecretaryProfileSource} from '../secretary-memory/file-source.js';
import type {SecretaryContext} from '../secretary-memory/index.js';
import type { ScheduleAnalysis } from "../decision/model/schedule-analysis.js";
import type { CalendarAdapter } from "../calendar/action-executor.js";
import type { ClarifyEventDraftRepairer } from "../clarify-repair/index.js";
import type { EnvSource } from "../config/index.js";
import type { DecisionClient } from "../decision/index.js";
import type { ImageDraftParser } from "../image-capture/index.js";
import type { MemoryDreamCreatedEvent, MemoryDreamScheduleFeedback, MemoryDreamStore } from "../memory-dream/index.js";
import type { SeedLiteStore } from "../seed-lite/index.js";
import type { ShortTermStateStore } from "../state/index.js";
import type { WechatReminderStore } from "../wechat-reminder/index.js";

export type CalendarAgentRequest = {
  text: string;
  presentation?: "wechat" | "standalone";
  confirmedMemoryStore?:import("../confirmed-memory/index.js").ConfirmedMemoryStore;
  businessVocabularySource?:import("../secretary-memory/business-vocabulary.js").BusinessVocabularySource;
  secretaryProfileSource?:SecretaryProfileSource;
  secretaryContext?:SecretaryContext;
  saveInteractionState?: () => Promise<void>;
  snoozeReminder?: (minutes: number, evidence: string) => Promise<{ ok: boolean; reply: string }>;
  media?: CalendarAgentMedia;
  imagePreviewOnly?: boolean;
  voiceTranscript?: boolean;
  // 同条消息包含多个动作时，每条待办回执都要写明事项。
  composedStep?: boolean;
  selectImageDraftCalendar?: () => boolean;
  state: ShortTermStateStore;
  decisionClient: DecisionClient;
  calendar: CalendarAdapter;
  requestId?: string;
  messageId?: string;
  seenMessageIds?: ReadonlySet<string>;
  today?: string;
  now?: string;
  timezone?: string;
  seedStore?: SeedLiteStore;
  wechatReminderStore?: WechatReminderStore;
  defaultWechatReminderLeadMinutes?: number[];
  imageDraftParser?: ImageDraftParser;
  clarifyEventDraftRepairer?: ClarifyEventDraftRepairer;
  memoryDreamStore?: MemoryDreamStore;
  settingsEnv?: EnvSource;
};

export type CalendarAgentMedia = {
  path: string;
  type: string;
};

export type CalendarAgentResponse = {
  ok: boolean;
  reply: string;
  actionType: string;
  requestId: string;
  dialogue?: {operations:Array<{id:string;type:string;ok:boolean;calendarChanged:boolean}>;queries:import("../state/conversation.js").ConversationQueryRecord[]};
  postWriteWarning?: string;
  reminderReceipt?: string;
  analysis?: ScheduleAnalysis;
  createdEvents?: MemoryDreamCreatedEvent[];
  confirmedEvents?: import("../calendar/feishu/types.js").FeishuCalendarEvent[];
  calendarChanged?: boolean;
  scheduleFeedback?: MemoryDreamScheduleFeedback;
};
