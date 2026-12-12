// 工具 Schema 注册表：只暴露模型可见的工具名和参数形状，不包含执行结果。

import { RECURRENCE_FREQUENCIES, RECURRENCE_WEEKDAYS } from "../contract/recurrence.js";
import {eventTargetParameters} from '../contract/event-target.js';
import {TODO_NOTES_MAX_LENGTH} from '../contract/todo-notes.js';
import {clarifyDraftParameters} from "../contract/clarify-draft.js";
import { EVENT_PROPERTIES, EVENT_REQUIRED, eventParameters } from "../contract/event-parameters.js";

import { BUSINESS_MISSING_FIELDS, BUSINESS_SETTINGS_TOPICS } from "../business-scope/index.js";

const EXCLUDED_WINDOW_PROPERTIES = {"excludedWindows":{"type":"array","maxItems":8,"description":"每天不能安排的时段；空数组明确解除。","items":{"type":"object","additionalProperties":false,"required":["startTime","endTime"],"properties":{"startTime":{"type":"string","pattern":"^(?:[01]\\d|2[0-3]):[0-5]\\d$"},"endTime":{"type":"string","pattern":"^(?:[01]\\d|2[0-3]):[0-5]\\d$"}}}},"excludedWindowsEstimated":{"type":"boolean","description":"仅本方案暂拟禁排窗口时为true；用户明确时刻时为false，不改变长期习惯。"}};

// 组合步骤使用原工具名称，与参数校验共用同一份白名单。
export const COMPOSABLE_TOOL_NAMES = [
  'calendar.create_event', 'calendar.create_recurring_event', 'calendar.create_reminder',
  'calendar.create_events', 'calendar.update_event', 'assistant.remember_todo',
  'assistant.remind_todo', 'calendar.list_events', 'assistant.review_agenda', 'assistant.clarify',
];

export const TOOL_NAMES = [
  'assistant.manage_memory','assistant.confirm_memory',
  "assistant.review_agenda",
  "assistant.reply",
  "assistant.compose_turn",
  "calendar.create_event",
  "calendar.create_recurring_event",
  "calendar.create_reminder",
  "calendar.create_events",
  "calendar.create_and_propose_schedule",
  "calendar.create_and_clarify",
  "calendar.list_events",
  "calendar.draft_availability_message",
  "calendar.analyze_schedule",
  "calendar.update_event",
  "calendar.update_and_create_events",
  "calendar.propose_schedule",
  "calendar.plan_range",
  "calendar.confirm_plan",
  "calendar.confirm_schedule",
  "assistant.remember_todo",
  "assistant.remind_todo",
  "assistant.manage_todos",
  "calendar.delete_event",
  "calendar.delete_events",
  "calendar.confirm_delete",
  "calendar.confirm_create",
  "calendar.confirm_image_preview",
  "calendar.daily_briefing",
  "assistant.scope_decline",
  "assistant.settings_summary",
  "assistant.status_overview",
  "assistant.dismiss_context",
  "assistant.clarify",
] as const;

export type CalendarToolName = (typeof TOOL_NAMES)[number];
export type ToolName = CalendarToolName;

export type ToolParameterSchema = {
  type: "object";
  additionalProperties?: boolean;
  required: string[];
  oneOf?: Array<Record<string, unknown>>;
  properties: Record<string, unknown>;
};
export type JsonSchemaLike = ToolParameterSchema;

export type ToolSchema = {
  toolName: CalendarToolName;
  description: string;
  parameters: ToolParameterSchema;
};

// 修改参数的备注追加保持独立，服务端根据实际旧备注生成最终文本。
const UPDATE_PATCH = { type: "object", properties: { ...EVENT_PROPERTIES, appendNotes: { type: "string", minLength: 1, maxLength: TODO_NOTES_MAX_LENGTH, description: "只追加这些新文字，执行器读取原备注后合并，不能与 notes 同时填写。" } } };
const UPDATE_ADJUSTMENT = { type: "object", additionalProperties: false, required: ["kind", "minutes"], properties: { kind: { type: "string", enum: ["shift", "extend"] }, minutes: { type: "integer", minimum: -1440, maximum: 1440 } } };

// 创建和待办沿用同一个周期形状，日期与次数的互斥由业务校验再次核对。
const RECURRENCE_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  required: ["frequency"],
  properties: {
    frequency: { type: "string", enum: RECURRENCE_FREQUENCIES, description: "月度重复使用首场的几号；年度重复沿用首场的月日。日期不存在则跳过。" },
    interval: { type: "integer", minimum: 1 },
    byWeekday: { type: "array", minItems: 1, maxItems: 7, items: { type: "string", enum: RECURRENCE_WEEKDAYS }, description: "仅 weekly 填写，必须包含首场所在的星期。" },
    count: { type: "integer", minimum: 1, description: "实际发生次数，包含第一场；和 until 二选一。" },
    until: { type: "string", format: "date", description: "用户明确的最后日期，YYYY-MM-DD，含当天；和 count 二选一。" },
  },
};

export const TOOL_SCHEMAS: Record<CalendarToolName, ToolSchema> = {
 'assistant.manage_memory':{"toolName":"assistant.manage_memory","description":"列出、提出新增或修改、预览撤回长期业务记忆；必须确认才保存。","parameters":{"type":"object","additionalProperties":false,"required":["operation"],"properties":{"operation":{"type":"string","enum":["list","propose","revoke"]},"entryId":{"type":"string"},"memory":{"oneOf":[{"type":"object","additionalProperties":false,"required":["kind","entityKind","alias","canonical"],"properties":{"kind":{"const":"alias"},"entityKind":{"type":"string","enum":["organization","person","project"]},"alias":{"type":"string","minLength":2,"maxLength":60},"canonical":{"type":"string","minLength":2,"maxLength":60}}},{"type":"object","additionalProperties":false,"required":["kind","scope","window","mode"],"properties":{"kind":{"const":"time_window"},"scope":{"type":"string","enum":["meetings","planning"]},"subject":{"type":"string","minLength":2,"maxLength":60,"description":"仅此业务名称适用；不创建别名。"},"window":{"type":"string","enum":["morning","afternoon","evening"]},"mode":{"type":"string","enum":["prefer","avoid"]}}},{"type":"object","additionalProperties":false,"required":["kind","scope"],"anyOf":[{"required":["earliestStart"]},{"required":["latestEnd"]}],"properties":{"kind":{"const":"time_boundary"},"scope":{"type":"string","enum":["meetings","planning"]},"subject":{"type":"string","minLength":2,"maxLength":60,"description":"仅此业务名称适用；不创建别名。"},"earliestStart":{"type":"string","pattern":"^(?:[01]\\d|2[0-3]):[0-5]\\d$","description":"今后挑时间时尽量不早于此时开始，具体本轮时间优先。"},"latestEnd":{"type":"string","pattern":"^(?:[01]\\d|2[0-3]):[0-5]\\d$","description":"今后挑时间时尽量不晚于此时结束，具体本轮时间优先。"}}}]}}}},
 'assistant.confirm_memory':{toolName:'assistant.confirm_memory',description:'用当前记忆预览的confirmationRef明确确认或取消，不接受其他对象的确认。',parameters:{type:'object',additionalProperties:false,required:['confirmationRef','confirmed'],properties:{confirmationRef:{type:'string'},confirmed:{type:'boolean'}}}},
"assistant.review_agenda":{"toolName":"assistant.review_agenda","description":"综合查看实际日历、未排待办与待确认方案，只读。","parameters":{"type":"object","additionalProperties":false,"required":[],"properties":{"date":{"type":"string","format":"date"},"range":{"type":"object","required":["startDate","endDate"],"properties":{"startDate":{"type":"string","format":"date"},"endDate":{"type":"string","format":"date"}}}}}},
"assistant.reply":{"toolName":"assistant.reply","description":"在日程业务内讨论或简短回应；discuss可用query指定本轮需要核对的日期，最多31天。acknowledge不读取。","parameters":{"type":"object","additionalProperties":false,"required":["kind"],"properties":{"kind":{"type":"string","enum":["acknowledge","discuss"]},"query":{"type":"object","additionalProperties":false,"oneOf":[{"required":["date"]},{"required":["range"]}],"properties":{"date":{"type":"string","format":"date"},"range":{"type":"object","additionalProperties":false,"required":["startDate","endDate"],"properties":{"startDate":{"type":"string","format":"date"},"endDate":{"type":"string","format":"date"}}}}}}}},
  "assistant.compose_turn": {
    toolName: "assistant.compose_turn",
    description: "最多四步，不含确认或删除。可用 calendar.update_event 单场改期作第一步（target 与 patch，patch 只填 date、startTime 及原话 startTimeEvidence），后接独立待办和提醒。追问放末尾。",
    parameters: {
      type: "object", additionalProperties: false, required: ["steps"],
      properties: {
        steps: {
          type: "array", minItems: 1, maxItems: 4,
          items: {
            type: "object", required: ["toolName", "arguments"],
            properties: {
              toolName: { type: "string", enum: COMPOSABLE_TOOL_NAMES },
              arguments: { type: "object" },
            },
          },
        },
      },
    },
  },
  "calendar.create_event": {
    toolName: "calendar.create_event",
    description: "创建一个明确日期和开始时间的日程。",
    parameters: eventParameters(),
  },
  "calendar.create_recurring_event": {
    toolName: "calendar.create_recurring_event",
    description: "创建每天、每周、每月固定几号或每年固定月日的重复日程。其他周期先说明，不能替换成不同的日期；只接受结构化 recurrence。",
    parameters: {
      type: "object",
      required: [...EVENT_REQUIRED, "recurrence"],
      properties: {
        ...EVENT_PROPERTIES,
        recurrence: RECURRENCE_PARAMETERS,
      },
    },
  },
  "calendar.create_reminder": {
    toolName: "calendar.create_reminder",
    description: "创建一个到点微信提醒；用于用户明确说某天某时提醒自己做某事。",
    parameters: eventParameters(),
  },
  "calendar.create_events": {
    toolName: "calendar.create_events",
    description: "一次创建 2 到 5 个已经排好日期和时间的日程。",
    parameters: {
      type: "object",
      required: ["events"],
      properties: {
        events: {
          type: "array",
          minItems: 2,
          maxItems: 5,
          items: eventParameters(),
        },
      },
    },
  },
  "calendar.create_and_propose_schedule": {
    toolName: "calendar.create_and_propose_schedule",
    description: "仅在用户明确请求推荐时间或找空档时，先创建明确日程，再为同条消息里的未定事项推荐空档；未授权推荐时用 calendar.create_and_clarify。",
    parameters: {
      type: "object",
      required: ["events", "items"],
      properties: {
        events: {
          type: "array",
          minItems: 1,
          maxItems: 5,
          items: eventParameters(),
        },
        date: { type: "string", format: "date" },
        preferredStartTime: { type: "string", format: "time", description:"当天开始下界；用户指定11到14点之间时配合preferredEndTime。" },
        preferredEndTime: { anyOf:[{type:"string",format:"time"},{type:"null"}],description:"整项必须在此时刻前结束；null明确解除原上限，省略沿用。" },
        preferredWindow: { type: "string", enum: ["morning", "afternoon", "evening", "later"] },
        optionCount: { type: "number", minimum: 1, maximum: 5 },
        items: {
          type: "array",
          minItems: 1,
          maxItems: 5,
          items: {
            type: "object",
            required: [],
            properties: {
              title: { type: "string" },
              target: {
                type: "object",
                required: [],
                properties: {
                  seedId: { type: "string" },
                  itemNumber: { type: "number" },
                  itemNumbers: { type: "array", items: { type: "number" } },
                  title: { type: "string" },
                  group: { type: "string", enum: ["pending_schedule", "pending_reminder", "pending_todo", "all"] },
                },
              },
              sourceIds: { type: "array", items: { type: "string" } },
              durationMinutes: { type: "number" },
              durationEstimated: { type: "boolean", description: "用时由助手估计时必须为true；估计只用于候选，确认前不写日历。" },
              ...EXCLUDED_WINDOW_PROPERTIES,
              preferredStartTime:{type:"string",format:"time"},preferredEndTime:{anyOf:[{type:"string",format:"time"},{type:"null"}]},
              location: { type: "string" },
              reminderMinutes: { anyOf: [{ type: "number" }, { type: "array", items: { type: "number" }, maxItems: 3 }] },
              notes: { type: "string" },
            },
          },
        },
      },
    },
  },
  "calendar.create_and_clarify": {
    toolName: "calendar.create_and_clarify",
    description: "创建同条消息里日期和开始时间明确的日程，再保存一个缺日期或开始时间的草稿并追问；不推荐时间、不找空档。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["events", "clarification"],
      properties: {
        events: { type: "array", minItems: 1, maxItems: 5, items: { ...eventParameters(), additionalProperties: false } },
        clarification: {
          type: "object",
          additionalProperties: false,
          required: ["question", "missing", "createDraft"],
          properties: {
            question: { type: "string" },
            missing: { type: "array", minItems: 1, maxItems: 2, uniqueItems: true, items: { type: "string", enum: ["date", "startTime"] } },
            createDraft: clarifyDraftParameters(["title"]),
          },
        },
      },
    },
  },
  "calendar.list_events": {
    toolName: "calendar.list_events",
    description: "查询某一天或某个日期范围内的日程；forDecision用于本轮先核对真实事项后继续决策，最多一次且最多31天。",
    parameters: {
      type: "object",
      required: [],
      properties: {
        forDecision: { type: "boolean" },
        date: { type: "string", format: "date" },
        range: {
          type: "object",
          required: ["startDate", "endDate"],
          properties: {
            startDate: { type: "string", format: "date" },
            endDate: { type: "string", format: "date" },
          },
        },
      },
    },
  },
  "calendar.draft_availability_message": {
    toolName: "calendar.draft_availability_message",
    description: "用户想把可用时间复制、转发给别人时使用。只读取真实空档，生成一句可复制的话，不帮用户发消息或约会。只填用户指定的日期、时段与用时，不能填写猜测的空闲结果。",
    parameters: {
      type: 'object', additionalProperties: false, required: ['dates'],
      properties: {
        dates: { type: 'array', minItems: 1, maxItems: 7, items: { type: 'string', format: 'date' }, description: '列出用户指定的自然日。选择不连续的日期时不要补中间日期。' },
        preferredWindow: { type: 'string', enum: ['morning', 'afternoon', 'evening'] },
        startTime: { type: 'string', pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$', description: '用户明确给的最早时刻' },
        endTime: { type: 'string', pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$', description: '用户明确给的最晚时刻' },
        durationMinutes: { type: 'integer', minimum: 1, maximum: 720, description: '用户明确给的最短连续空档或会面用时，不确定则不填' },
      },
    },
  },
  "calendar.analyze_schedule": { toolName: "calendar.analyze_schedule", description: "只读分析指定日期或日期范围的真实安排、间隔、负荷与未确认推荐，不写入。", parameters: { type: "object", required: [], properties: { date: { type: "string", format: "date" }, range: { type: "object", properties: { startDate: { type: "string", format: "date" }, endDate: { type: "string", format: "date" } }, required: ["startDate", "endDate"] } } } },
  "calendar.update_event": {
    toolName: "calendar.update_event",
    description: "修改本地状态引用到的日程，或按结构化日期、时间段、标题查询后修改唯一匹配的日程。",
    parameters: {
      type: "object",
      required: ["target"],
      properties: {
        target: eventTargetParameters(),
        patch: UPDATE_PATCH,
        adjustment: UPDATE_ADJUSTMENT,
      },
    },
  },
  "calendar.update_and_create_events": {
    toolName: "calendar.update_and_create_events",
    description: "同一条消息里既要修改已有日程、又要创建明确时间的新日程时使用；执行顺序是先修改，再创建。",
    parameters: {
      type: "object",
      required: ["updates", "events"],
      properties: {
        updates: {
          type: "array",
          minItems: 1,
          maxItems: 5,
          items: {
            type: "object",
            required: ["target", "patch"],
            properties: {
              target: eventTargetParameters(false),
              patch: UPDATE_PATCH,
            },
          },
        },
        events: {
          type: "array",
          minItems: 1,
          maxItems: 5,
          items: eventParameters(),
        },
      },
    },
  },
  "calendar.propose_schedule": {
    toolName: "calendar.propose_schedule",
    description: "为一个或多个待安排事项推荐当天空档；items 可用 title 或 target 引用待推进收件箱；已有推荐时可省略 items 重新推荐；推荐确认后才写日历，autoCreate 仅兼容旧参数，不自动写入。",
    parameters: {
      type: "object",
      required: [],
      properties: {
        date: { type: "string", format: "date" },
        autoCreate: { type: "boolean" },
        preferredStartTime: { type: "string", format: "time", description:"当天开始下界；用户指定11到14点之间时配合preferredEndTime。" },
        preferredEndTime: { anyOf:[{type:"string",format:"time"},{type:"null"}],description:"整项必须在此时刻前结束；null明确解除原上限，省略沿用。" },
        preferredWindow: { type: "string", enum: ["morning", "afternoon", "evening", "later"] },
        optionCount: { type: "number", minimum: 1, maximum: 5 },
        contextRef: { type: "string", enum: ["pending_schedule"] },
        items: {
          type: "array",
          minItems: 0,
          maxItems: 5,
          items: {
            type: "object",
            required: [],
            properties: {
              title: { type: "string" },
              target: {
                type: "object",
                required: [],
                properties: {
                  seedId: { type: "string" },
                  itemNumber: { type: "number" },
                  itemNumbers: { type: "array", items: { type: "number" } },
                  title: { type: "string" },
                  group: { type: "string", enum: ["pending_schedule", "pending_reminder", "pending_todo", "all"] },
                },
              },
              sourceIds: { type: "array", items: { type: "string" } },
              durationMinutes: { type: "number" },
              durationEstimated: { type: "boolean", description: "用时由助手估计时必须为true；估计只用于候选，确认前不写日历。" },
              ...EXCLUDED_WINDOW_PROPERTIES,
              preferredStartTime:{type:"string",format:"time"},preferredEndTime:{anyOf:[{type:"string",format:"time"},{type:"null"}]},
              location: { type: "string" },
              reminderMinutes: { anyOf: [{ type: "number" }, { type: "array", items: { type: "number" }, maxItems: 3 }] },
              notes: { type: "string" },
            },
          },
        },
      },
    },
  },
  "calendar.plan_range": {"toolName":"calendar.plan_range","description":"按真实日历规划一天或最多一周，保留限制和未排入事项；只生成方案，确认前不写入。","parameters":{"type":"object","required":["startDate","endDate"],"properties":{"startDate":{"type":"string","format":"date"},"endDate":{"type":"string","format":"date"},"tasks":{"type":"array","maxItems":20,"items":{"type":"object","required":["title","durationMinutes"],"properties":{"id":{"type":"string"},"title":{"type":"string"},"location":{"type":"string"},"notes":{"type":"string","maxLength":TODO_NOTES_MAX_LENGTH},"durationMinutes":{"type":"integer","minimum":1},"minBlockMinutes":{"type":"integer","minimum":1},"durationEstimated":{"type":"boolean"},"splitAllowed":{"type":"boolean"},"reminderAtStart":{"type":"boolean"},"deadline":{"type":"string","format":"date"},"preferredDate":{"type":"string","format":"date"},"beforeEvent":{"type":"object","additionalProperties":false,"required":["title"],"description":"本任务必须在某现有会面开始前完成；服务端会真实回读、唯一匹配并在确认时再次核对。","properties":{"title":{"type":"string","maxLength":500},"date":{"type":"string","format":"date"},"location":{"type":"string","maxLength":2000}}},"priority":{"type":"integer","enum":[1,2,3]},"preferredWindow":{"type":"string","enum":["morning","afternoon","evening"]},"sourceIds":{"type":"array","items":{"type":"string"}},"reminderMinutes":{"anyOf":[{"type":"number"},{"type":"array","items":{"type":"number"}}]},"startTime":{"type":"string","format":"time","description":"用户明确指定的精确时刻，不是可向后滑动的下界。"},"startTimeEvidence":{"type":"string"},"preferredStartTime":{"type":"string","format":"time"},"preferredEndTime":{"type":"string","format":"time","description":"每日最晚结束的硬上限。"},"excludedWindows":{"type":"array","maxItems":8,"description":"每一天都不能安排的时段；空数组明确解除。用户未给出具体饭点等时刻时，本方案可暂拟并将excludedWindowsEstimated设为true。","items":{"type":"object","additionalProperties":false,"required":["startTime","endTime"],"properties":{"startTime":{"type":"string","pattern":"^(?:[01]\\d|2[0-3]):[0-5]\\d$"},"endTime":{"type":"string","pattern":"^(?:[01]\\d|2[0-3]):[0-5]\\d$"}}}},"excludedWindowsEstimated":{"type":"boolean","description":"仅为本方案暂拟的禁排窗口时为true；用户明确给出时刻时为false，不改变长期偏好。"}}}},"contextRef":{"type":"string","enum":["pending_plan"]},"taskChanges":{"type":"array","maxItems":20,"items":{"type":"object","required":["id"],"additionalProperties":false,"properties":{"id":{"type":"string"},"title":{"type":"string"},"location":{"type":"string"},"notes":{"type":"string","maxLength":TODO_NOTES_MAX_LENGTH},"durationMinutes":{"type":"integer","minimum":1},"minBlockMinutes":{"type":"integer","minimum":1},"durationEstimated":{"type":"boolean"},"splitAllowed":{"type":"boolean"},"reminderAtStart":{"type":"boolean"},"deadline":{"anyOf":[{"type":"string","format":"date"},{"type":"null"}]},"preferredDate":{"anyOf":[{"type":"string","format":"date"},{"type":"null"}]},"beforeEvent":{"type":"object","additionalProperties":false,"required":["title"],"description":"本任务必须在某现有会面开始前完成；服务端会真实回读、唯一匹配并在确认时再次核对。","properties":{"title":{"type":"string","maxLength":500},"date":{"type":"string","format":"date"},"location":{"type":"string","maxLength":2000}}},"priority":{"type":"integer","enum":[1,2,3]},"preferredWindow":{"anyOf":[{"type":"string","enum":["morning","afternoon","evening"]},{"type":"null"}]},"reminderMinutes":{"anyOf":[{"type":"number"},{"type":"array","items":{"type":"number"}}]},"startTime":{"anyOf":[{"type":"string","format":"time"},{"type":"null"}]},"startTimeEvidence":{"type":"string"},"preferredStartTime":{"type":"string","format":"time"},"preferredEndTime":{"anyOf":[{"type":"string","format":"time"},{"type":"null"}],"description":"每日最晚结束时刻；续改null解除，省略沿用。"},"excludedWindows":{"type":"array","maxItems":8,"description":"每一天都不能安排的时段；空数组明确解除。用户未给出具体饭点等时刻时，本方案可暂拟并将excludedWindowsEstimated设为true。","items":{"type":"object","additionalProperties":false,"required":["startTime","endTime"],"properties":{"startTime":{"type":"string","pattern":"^(?:[01]\\d|2[0-3]):[0-5]\\d$"},"endTime":{"type":"string","pattern":"^(?:[01]\\d|2[0-3]):[0-5]\\d$"}}}},"excludedWindowsEstimated":{"type":"boolean","description":"仅为本方案暂拟的禁排窗口时为true；用户明确给出时刻时为false，不改变长期偏好。"}}}},"settings":{"type":"object","properties":{"workStart":{"type":"string"},"workEnd":{"type":"string"},"bufferMinutes":{"type":"integer","minimum":0},"weekdays":{"type":"array","items":{"type":"integer","minimum":0,"maximum":6}}}}}}},
  "calendar.confirm_plan": {toolName:"calendar.confirm_plan",description:"确认或取消当前多日方案，只接受其真实编号；已过期、替换或结果未知时不能重复执行。",parameters:{type:"object",required:["planId","confirmed"],additionalProperties:false,properties:{planId:{type:"string"},confirmed:{type:"boolean"},taskChanges:{type:'array',maxItems:20,items:{type:'object',additionalProperties:false,required:['id','startTime','startTimeEvidence'],properties:{id:{type:'string'},startTime:{type:'string',format:'time'},startTimeEvidence:{type:'string',maxLength:300},preferredDate:{type:'string',format:'date'}}}}}}},
  "calendar.confirm_schedule": {
    toolName: "calendar.confirm_schedule",
    description: "确认、取消或修改当前本地排程推荐；不能指定事件 ID。",
    parameters: {
      type: "object",
      required: ["confirmed"],
      properties: {
        confirmationRef:{type:"string",description:"多种确认并存时从confirmationCandidates选择当前对象的ref；不能沿用已变化的旧引用。"},
        confirmed: { type: "boolean" },
        optionNumber: { type: "number" },
        itemChanges: {type:'array',items:{type:'object',properties:{itemNumber:{type:'number'},date:{type:'string',format:'date'},startTime:{type:'string',format:'time'},title:{type:'string'},location:{type:'string'},notes:{type:'string'},reminderMinutes:{anyOf:[{type:'number'},{type:'array',items:{type:'number'}}]},...EXCLUDED_WINDOW_PROPERTIES,preferredStartTime:{type:'string',format:'time'},preferredEndTime:{anyOf:[{type:'string',format:'time'},{type:'null'}]}}}},
      },
    },
  },
  "assistant.remember_todo": {
    toolName: "assistant.remember_todo",
    description: "记下一件要做的事。用户明确要在某一时刻收到通知时填 reminderAt，这不会创建日历事件。autoSchedule 为 true 时只展示排期建议。",
    parameters: {
      type: "object",
      required: ["title"],
      properties: {
        notes: { type: "string", maxLength: TODO_NOTES_MAX_LENGTH },
"durationMinutes":{"type":"integer","minimum":1,"maximum":10080},
"durationEstimated":{"type":"boolean"},
"priority":{"type":"integer","enum":[1,2,3]},
"deadline":{"type":"string","format":"date"},
"splitAllowed":{"type":"boolean"},
"minBlockMinutes":{"type":"integer","minimum":1,"maximum":10080},
        title: { type: "string" },
        autoSchedule: { type: "boolean" },
        date: { type: "string", format: "date" },
        preferredWindow: { type: "string", enum: ["morning", "afternoon", "evening", "later"] },
        startTime: { type: "string", format: "time" },
        reminderAt: { type: "string", description: "一次性通知的本地日期和钟点，格式 YYYY-MM-DD HH:mm。" },
        startTimeEvidence: { type: "string", description: "设置通知时照抄用户原话里的钟点，包含上午、下午等时段。" },
        recurrence: RECURRENCE_PARAMETERS,
        reminderAtStart: { type: "boolean" },
      },
    },
  },
  "assistant.remind_todo": {
    toolName: "assistant.remind_todo",
    description: "在明确日期和钟点提醒用户做一件独立的事。将该事项记为待办并预约一次微信提醒，无需创建日历事件。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["title", "reminderAt", "startTimeEvidence"],
      properties: {
        title: { type: "string" },
        reminderAt: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2} (?:[01]\\d|2[0-3]):[0-5]\\d$", description: "用户明确指定的本地 YYYY-MM-DD HH:mm 投递时间。" },
        startTimeEvidence: { type: "string", maxLength: 300, description: "用户原话中的钟点，包含上午、下午等时段。" },
        notes: { type: "string", maxLength: TODO_NOTES_MAX_LENGTH },
      },
    },
  },
  "assistant.manage_todos": {
    toolName: "assistant.manage_todos",
    description: "查看、完成、取消或修改当前待推进收件箱；不能写日历。",
    parameters: {
      type: "object",
      required: ["operation"],
      properties: {
        operation: { type: "string", enum: ["list", "list_shelved", "complete", "delete", "shelve", "restore", "update"] },
        limit: { type: "number" },
        target: {
          type: "object",
          required: [],
          properties: {
            seedId: { type: "string" },
            itemNumber: { type: "number" },
            itemNumbers: { type: "array", items: { type: "number" } },
            title: { type: "string" },
            group: { type: "string", enum: ["pending_schedule", "pending_reminder", "pending_todo", "all"] },
          },
        },
        patch: {
          type: "object",
          required: [],
          properties: {
            notes: { type: "string", maxLength: TODO_NOTES_MAX_LENGTH },
"durationMinutes":{"type":"integer","minimum":1,"maximum":10080},
"durationEstimated":{"type":"boolean"},
"priority":{"type":"integer","enum":[1,2,3]},
"deadline":{"anyOf":[{"type":"string","format":"date"},{"type":"null"}]},
"splitAllowed":{"type":"boolean"},
"minBlockMinutes":{"type":"integer","minimum":1,"maximum":10080},
preferredWindow:{anyOf:[{type:"string",enum:["morning","afternoon","evening"]},{type:"null"}]},
            title: { type: "string" },
            targetDate: { type: "string", format: "date" },
            reminderAt: { type: "string" },
            clearReminder: { type: "boolean" },
          },
        },
      },
    },
  },
  "calendar.delete_event": {
    toolName: "calendar.delete_event",
    description: "删除单个日程；用户本轮明确要求删除时可传confirmed:true，仅完整读取后唯一普通单项可直接执行。多候选、重复系列仍先核对；未传confirmed沿用待确认。",
    parameters: {
      type: "object",
      required: ["target"],
      properties: {
        target: eventTargetParameters(false),
        confirmed: { type: "boolean", description: "用户本轮明确要求删除这一个目标时为true；不表示允许批量或重复系列删除。" },
      },
    },
  },
  "calendar.delete_events": {
    toolName: "calendar.delete_events",
    description: "按明确日期或日期范围请求批量删除，执行前必须先锁定查询结果并等待用户确认。",
    parameters: {
      type: "object",
      required: ["query"],
      properties: {
        query: {
          type: "object",
          required: [],
          properties: {
            date: { type: "string", format: "date" },
            range: {
              type: "object",
              required: ["startDate", "endDate"],
              properties: {
                startDate: { type: "string", format: "date" },
                endDate: { type: "string", format: "date" },
              },
            },
          },
        },
      },
    },
  },
  "calendar.confirm_delete": {
    toolName: "calendar.confirm_delete",
    description: "确认或取消当前本地待删除日程；可选择当前待删除列表里的序号；不能指定新的事件。",
    parameters: {
      type: "object",
      required: ["confirmed"],
      properties: {
        confirmationRef:{type:"string",description:"多种确认并存时从confirmationCandidates选择当前对象的ref；不能沿用已变化的旧引用。"},
        confirmed: { type: "boolean" },
        itemNumbers: { type: "array", items: { type: "number" } },
      },
    },
  },
  "calendar.confirm_create": {
    toolName: "calendar.confirm_create",
    description: "确认或放弃刚展示的冲突日程。选备选按用户明确提到的序号或钟点填 optionNumber；确认照原时间则不填。不能传新日程和未展示的时间。",
    parameters: {
      type: "object", additionalProperties: false,
      required: ["confirmed"],
      properties: {
        confirmationRef:{type:"string",description:"从 confirmationCandidates 复制 kind=conflict 的当前引用。确认带备选的冲突预览时必填。"},
        confirmed: { type: "boolean" },
        optionNumber: { type: "integer", enum: [1, 2], description: "所选已展示空档的序号，仅在用户明确选中时给出。" },
      },
    },
  },
  "calendar.confirm_image_preview": {
    toolName: "calendar.confirm_image_preview",
    description: "明确确认加入或放弃当前微信截图草案。只能选择草案里的编号，可用用户原话修改单项的开始时间。",
    parameters: {
      type: "object", additionalProperties: false, required: ["confirmed", "confirmationRef"],
      properties: {
        confirmed: { type: "boolean" },
        confirmationRef: { type: "string", description: "从 confirmationCandidates 读取 kind 为 image 的当前引用。" },
        items: {
          type: "array", minItems: 1, maxItems: 5, description: "省略表示整组。单独选几场或微调开始时间时按原序号选。",
          items: { type: "object", additionalProperties: false, required: ["number"], properties: {
            number: { type: "integer", minimum: 1, maximum: 5 },
            startTime: { type: "string", description: "只用于用户明确补充的开始时间，格式 HH:MM。" },
            startTimeEvidence: { type: "string", description: "新时间的当前用户原话，保留昼夜和分钟信息。" },
          } },
        },
      },
    },
  },
  "calendar.daily_briefing": {
    toolName: "calendar.daily_briefing",
    description: "生成早报或晚报。",
    parameters: {
      type: "object",
      required: ["briefingType"],
      properties: {
        briefingType: { enum: ["morning", "evening"] },
        date: { type: "string", format: "date" },
      },
    },
  },
  "assistant.scope_decline": {
    toolName: "assistant.scope_decline",
    description: "拒绝日程、待办、提醒、一天规划及相关业务偏好以外的请求；服务端固定回复，不执行或改变任何业务状态。",
    parameters: { type: "object", required: [], additionalProperties: false, properties: {} },
  },
  "assistant.settings_summary": {
    toolName: "assistant.settings_summary",
    description: "只说明提醒、日历和待办的业务用法；禁止返回模型、服务器、密钥或内部配置。",
    parameters: {
      type: "object",
      required: ["topic"],
      additionalProperties: false,
      properties: {
        topic: { type: "string", enum: [...BUSINESS_SETTINGS_TOPICS] },
      },
    },
  },
  "assistant.status_overview": {
    toolName: "assistant.status_overview",
    description: "只读总结当前还挂着的待处理上下文，按待补信息、待确认、待安排、待提醒、待推进分组。",
    parameters: {
      type: "object",
      required: [],
      properties: {},
    },
  },
  "assistant.dismiss_context": {
    toolName: "assistant.dismiss_context",
    description: "放弃当前挂起的短期上下文，例如待补时间、待确认推荐、待确认删除、冲突确认或图片草稿；不写日历、不删除待推进收件箱。",
    parameters: {
      type: "object",
      required: [],
      properties: {},
    },
  },
  "assistant.clarify": {
    toolName: "assistant.clarify",
    description: "向用户追问缺失信息；如果是创建日程缺字段，可以附带已知创建草稿。",
    parameters: {
      type: "object",
      required: ["missing"],
      additionalProperties: false,
      properties: {
        question: { type: "string", description: "兼容旧模型，服务端忽略此正文并按业务字段生成问句。" },
        missing: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", enum: [...BUSINESS_MISSING_FIELDS] } },
        responseMode:{type:"string",enum:["ask","hold","review"],description:"ask主动询问必要缺项；hold尊重用户稍后补充，不立即追问；review仅展示当前草案，均不授权创建。"},
        createDraft: clarifyDraftParameters(),
        resolution: {type:"object",additionalProperties:false,required:["kind","candidateRefs"],properties:{kind:{type:"string",enum:["target","time_adjustment"]},candidateRefs:{type:"array",minItems:1,maxItems:8,items:{type:"string"}},minutes:{type:"integer",minimum:1,maximum:1440},reason:{type:"string",enum:["multiple","name_mismatch"]}}},
      },
    },
  },
};

// 微信处理跨轮回执恢复，早期独立入口仍保留其单轮可见参数。
const combinedSchema = TOOL_SCHEMAS["calendar.update_and_create_events"];
export const WECHAT_TOOL_SCHEMAS: Record<CalendarToolName, ToolSchema> = {
  ...TOOL_SCHEMAS,
  "calendar.delete_event": {
    toolName: "calendar.delete_event",
    description: "请求查看单个日程的删除预览，等用户下一条微信明确同意后，才可调用 calendar.confirm_delete。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["target"],
      properties: { target: eventTargetParameters(false) },
    },
  },
  "calendar.update_and_create_events": {
    ...combinedSchema,
    description: "先修改已有日程，再创建新安排。旧组合待续时只传 recoveryId，可加 target 消歧，不会重做已完成部分。",
    parameters: {
      ...combinedSchema.parameters,
      additionalProperties: false,
      required: [],
      oneOf: [
        { required: ["updates", "events"], not: { anyOf: [{ required: ["recoveryId"] }, { required: ["target"] }] } },
        { required: ["recoveryId"], not: { anyOf: [{ required: ["updates"] }, { required: ["events"] }] } },
      ],
      properties: {
        ...combinedSchema.parameters.properties,
        updates: {
          type: "array", minItems: 1, maxItems: 5,
          items: {
            type: "object", required: ["target"],
            properties: { target: eventTargetParameters(), patch: UPDATE_PATCH, adjustment: UPDATE_ADJUSTMENT },
          },
        },
        recoveryId: { type: "string", pattern: "^update-create:[a-f0-9-]{36}$" },
        target: eventTargetParameters(),
      },
    },
  },
};

export function isCalendarToolName(value: unknown): value is CalendarToolName {
  return typeof value === "string" && TOOL_NAMES.includes(value as CalendarToolName);
}
