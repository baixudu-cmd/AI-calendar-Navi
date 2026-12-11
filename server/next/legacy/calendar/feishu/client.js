// 列表按官方 anchor_time 分页并查询真实实例，保留原写入和 tenant 身份。
// 官方 list：page_size 合法范围50–1000、默认500；instances 保留50，未根据非官方材料提高。
// https://open.feishu.cn/document/server-docs/calendar-v4/calendar-event/list
// https://open.feishu.cn/document/calendar-v4/calendar-event/instances
// 读取预算：每端点最多20页、整次最多100请求/2000条；任何超限或截断都明确失败。
// 飞书日历客户端。这里只通过注入式 transport 执行请求，方便 fake 测试和后续替换真实 HTTP。
import { calendarEventInterval, calendarIntervalsOverlap } from "../time-interval.js";
import { mapCreateEventPayload, mapListEventsQuery, mapUpdateEventPayload } from "./mapper.js";
const DELETE_RATE_LIMIT_RETRY_DELAY_MS = 250;
const MASTER_PAGE_SIZE = 500, INSTANCE_PAGE_SIZE = 50, MAX_READ_PAGES = 20, MAX_READ_REQUESTS = 100, MAX_READ_ITEMS = 2000;
// 创建飞书日历 client，调用方决定传 fake transport 还是真实 transport。
export function createFeishuCalendarClient(input) {
    const basePath = `/open-apis/calendar/v4/calendars/${input.config.calendarId}/events`;
    return {
        async createEvent(event) {
            const configError = validateConfig(input);
            if (configError)
                return configError;
            const created = await requestFeishu(input, {
                method: "POST",
                path: basePath,
                tenantAccessToken: input.tenantAccessToken,
                body: mapCreateEventPayload(event, input.config.timezone),
            });
            if (!created.ok)
                return created;
            const attendeeResult = await addDefaultAttendee(input, basePath, created.data.id);
            // 事件已经创建，后续同步失败不能抹掉写入事实，更不能触发第二次创建。
            if (!attendeeResult.ok)
                return { ...created, postWriteWarning: "日程已创建，但个人日历同步未完成，请先核对；不要重复创建。" };
            return created;
        },
        async listEvents(listInput) {
            const configError = validateConfig(input);
            if (configError)
                return configError;
            if (listInput.date || listInput.range)
                return requestRangeEvents(input, basePath, listInput);
            return requestFeishuList(input, {
                method: "GET",
                path: basePath,
                query: mapListEventsQuery(listInput),
                tenantAccessToken: input.tenantAccessToken,
            });
        },
        async updateEvent(updateInput) {
            const configError = validateConfig(input);
            if (configError)
                return configError;
            const path = `${basePath}/${updateInput.eventId}`;
            const { patch } = updateInput;
            const body = mapUpdateEventPayload(patch, input.config.timezone);
            // 单独调整一类提醒时，从飞书读取另一类的实际设置。
            const updateArrivalOnly = patch.reminderAtStart !== undefined && patch.reminderMinutes === undefined;
            const updateAdvanceOnly = patch.reminderAtStart === undefined && patch.reminderMinutes !== undefined && patch.reminderMinutes !== 0;
            if (updateArrivalOnly || updateAdvanceOnly) {
                const response = await send(input, { method: "GET", path, tenantAccessToken: input.tenantAccessToken });
                if (!response.ok)
                    return response;
                const error = normalizeApiError(response.data.status, response.data.body);
                if (error)
                    return error;
                const raw = readEvent(response.data.body);
                const expected = isRecord(raw) && (readString(raw.event_id) || readString(raw.id)) === updateInput.eventId && isActiveEvent(raw);
                const reminders = expected ? readEventReminderList(raw) : undefined;
                if (!reminders)
                    return { ok: false, code: "invalid_response", message: "还没读到这场日程的提醒设置，原提醒保留。" };
                const merged = updateArrivalOnly
                    ? [...reminders.filter(minutes => minutes > 0), ...(patch.reminderAtStart ? [0] : [])]
                    : [...(body.reminders || []).map(reminder => reminder.minutes), ...reminders.filter(minutes => minutes === 0)];
                body.reminders = [...new Set(merged)].map(minutes => ({ minutes }));
            }
            return requestFeishu(input, {
                method: "PATCH",
                path,
                tenantAccessToken: input.tenantAccessToken,
                body,
            });
        },
        async deleteEvent(deleteInput) {
            const configError = validateConfig(input);
            if (configError)
                return configError;
            return requestFeishuDelete(input, {
                method: "DELETE",
                path: `${basePath}/${deleteInput.eventId}`,
                tenantAccessToken: input.tenantAccessToken,
            }, deleteInput.eventId);
        },
    };
}
// 创建后把默认个人身份加入参与人，避免应用日历写入后用户手机端不可见。
async function addDefaultAttendee(input, basePath, eventId) {
    const attendeeOpenId = input.config.defaultAttendeeOpenId?.trim();
    if (!attendeeOpenId)
        return { ok: true, data: undefined };
    const response = await send(input, {
        method: "POST",
        path: `${basePath}/${eventId}/attendees`,
        query: { user_id_type: "open_id" },
        tenantAccessToken: input.tenantAccessToken,
        body: {
            attendees: [{ type: "user", user_id: attendeeOpenId, is_optional: false }],
            need_notification: false,
        },
    });
    if (!response.ok)
        return response;
    const apiError = normalizeApiError(response.data.status, response.data.body);
    if (apiError && !apiError.ok) {
        return {
            ok: false,
            code: apiError.code,
            message: `飞书日历已创建，但同步到个人日历失败：${apiError.message}`,
        };
    }
    return { ok: true, data: undefined };
}
async function requestFeishu(input, request) {
    const response = await send(input, request);
    if (!response.ok)
        return response;
    const apiError = normalizeApiError(response.data.status, response.data.body);
    if (apiError)
        return apiError;
    const event = normalizeEvent(readEvent(response.data.body));
    if (!event.id || !event.title) {
        return { ok: false, code: "invalid_response", message: "飞书日历返回结果缺少事件 ID 或标题。" };
    }
    return { ok: true, data: event };
}
// 无范围查询保留原路径；共享有界分页保护，不在本地展开重复规则。
async function requestFeishuList(input, request) {
    const result = await requestEventPages(input, request, { requests: 0, items: 0 }, false);
    if (!result.ok)
        return result;
    const page = readValidatedEvents({ code: 0, data: { items: result.data } });
    return page.ok ? { ok: true, data: page.events } : page;
}
// 官方 list 的日期区间模式不能分页；anchor_time 拉全母项，再由 instances 返回真实实例。
// https://open.feishu.cn/document/server-docs/calendar-v4/calendar-event/list
// https://open.feishu.cn/document/calendar-v4/calendar-event/instances
async function requestRangeEvents(input, basePath, listInput) {
    const range = mapListEventsQuery(listInput), start = Number(range.start_time), end = Number(range.end_time);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 730 * 86400)
        return incompleteList("飞书日历查询范围无效或超过实例查询上限，请缩小范围。");
    let window;
    try {
        window = calendarEventInterval({ start: formatTimestamp(String(start), input.config.timezone), end: formatTimestamp(String(end + 1), input.config.timezone) });
    }
    catch {
        return incompleteList();
    }
    if (!window)
        return incompleteList();
    const budget = { requests: 0, items: 0 };
    const masters = await requestEventPages(input, { method: "GET", path: basePath, query: { anchor_time: range.start_time, page_size: String(MASTER_PAGE_SIZE) }, tenantAccessToken: input.tenantAccessToken }, budget, true);
    if (!masters.ok)
        return masters;
    const cancelled = new Set(), originals = new Map(), output = new Map();
    for (const item of masters.data) {
        const id = readString(item.event_id) || readString(item.id);
        if (!id.trim())
            return incompleteList();
        if (!isActiveEvent(item))
            cancelled.add(id);
        else
            originals.set(id, item);
    }
    for (const [id, item] of originals) {
        if (cancelled.has(id))
            continue;
        let master;
        try {
            master = normalizedRangeEvent(item, input.config.timezone);
        }
        catch {
            return incompleteList();
        }
        if (!master.recurrence) {
            output.set(id, { ...output.get(id), ...item });
            continue;
        }
        const instances = await requestEventPages(input, { method: "GET", path: basePath + "/" + encodeURIComponent(id) + "/instances", query: { ...range, page_size: String(INSTANCE_PAGE_SIZE) }, tenantAccessToken: input.tenantAccessToken }, budget, true);
        if (!instances.ok)
            return instances;
        for (const instance of instances.data) {
            const instanceId = readString(instance.event_id) || readString(instance.id);
            if (!instanceId.trim())
                return incompleteList();
            if (!isActiveEvent(instance)) {
                cancelled.add(instanceId);
                continue;
            }
            // 实例时刻必须来自 instances，不能继承母项首实例的时间。
            if (!isRecord(instance.start_time) || !isRecord(instance.end_time))
                return incompleteList();
            const exception = originals.get(instanceId);
            output.set(instanceId, { ...item, ...instance, ...(exception && !readString(exception.recurrence) ? exception : {}), event_id: instanceId, recurrence: undefined });
        }
    }
    const events = [];
    for (const [id, raw] of output) {
        if (cancelled.has(id))
            continue;
        let event;
        try {
            event = normalizedRangeEvent(raw, input.config.timezone);
        }
        catch {
            return incompleteList();
        }
        const interval = calendarEventInterval(event);
        if (interval && calendarIntervalsOverlap(window, interval))
            events.push(event);
    }
    return { ok: true, data: events };
}
// 统一按工作区时区比较真实实例，输出保留可用于后续修改的实例 ID。
function normalizedRangeEvent(raw, timezone) {
    const normalized = { ...raw };
    for (const key of ["start_time", "end_time"])
        if (isRecord(raw[key]) && readString(raw[key].timestamp))
            normalized[key] = { ...raw[key], timezone };
    const event = normalizeEvent(normalized);
    if (!event.id.trim() || !event.title.trim() || !event.start || !event.end || !calendarEventInterval(event))
        throw new Error("飞书日程事实无效");
    return event;
}
// 页数、总请求数和记录数都有上限，任何截断或分页异常均返回失败而非空日历。
async function requestEventPages(input, request, budget, strict) {
    const items = [], seenTokens = new Set();
    let nextRequest = request;
    for (let page = 0; page < MAX_READ_PAGES; page++) {
        if (++budget.requests > MAX_READ_REQUESTS)
            return incompleteList("日程查询请求过多，无法确认结果完整，请缩小范围。");
        const response = await send(input, nextRequest);
        if (!response.ok)
            return response;
        const apiError = normalizeApiError(response.data.status, response.data.body);
        if (apiError)
            return apiError;
        const body = response.data.body;
        if (!isRecord(body) || readApiCode(body) !== 0 || !isRecord(body.data) || !Array.isArray(body.data.items))
            return incompleteList();
        const data = body.data, pageItems = body.data.items;
        if (strict ? typeof data.has_more !== "boolean" : data.has_more !== undefined && typeof data.has_more !== "boolean")
            return incompleteList();
        if (pageItems.length > Number(request.query?.page_size || MASTER_PAGE_SIZE) || (budget.items += pageItems.length) > MAX_READ_ITEMS)
            return incompleteList("日程查询超过容量上限，无法确认结果完整，请缩小范围。");
        for (const item of pageItems) {
            if (!isRecord(item))
                return incompleteList();
            items.push(item);
        }
        if (data.has_more !== true)
            return { ok: true, data: items };
        const token = readString(data.page_token);
        if (!token.trim() || seenTokens.has(token))
            return incompleteList("飞书日历分页令牌缺失或重复，无法确认查询结果完整。");
        seenTokens.add(token);
        nextRequest = { ...request, query: { ...request.query, page_token: token } };
    }
    return incompleteList("日程查询超过分页上限，无法确认结果完整，请缩小范围。");
}
// 固定完整性错误，调用方不能把已拿到的部分记录当作全部忙闲。
function incompleteList(message = "飞书日历列表不完整或时间无效，暂时无法确认忙闲；尚未继续写入。") {
    return { ok: false, code: "invalid_response", message };
}
// 执行删除请求；飞书删除成功不返回完整事件，所以用调用方传入的事件 ID 作为结果。
async function requestFeishuDelete(input, request, eventId) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await send(input, request);
        if (!response.ok)
            return response;
        if (isAlreadyDeletedError(response.data.body))
            return { ok: true, data: { eventId } };
        const apiError = normalizeApiError(response.data.status, response.data.body);
        if (apiError) {
            if (attempt === 0 && isRateLimitResponse(response.data.status, response.data.body)) {
                await sleep(DELETE_RATE_LIMIT_RETRY_DELAY_MS);
                continue;
            }
            return apiError;
        }
        return { ok: true, data: { eventId } };
    }
    return { ok: false, code: "api_error", message: "飞书日历 API 返回错误：current operation rate limited" };
}
// 调用注入式 transport，并把抛出的异常转成稳定错误。
async function send(input, request) {
    try {
        return { ok: true, data: await input.transport.request(request) };
    }
    catch (error) {
        return {
            ok: false,
            code: "network_error",
            message: `飞书日历请求失败：${error instanceof Error ? error.message : String(error)}`,
        };
    }
}
// 校验最小运行配置；Phase 3 不在这里获取真实 token。
function validateConfig(input) {
    if (!input.config.calendarId || !input.config.timezone || !input.tenantAccessToken) {
        return { ok: false, code: "missing_config", message: "飞书日历配置不完整。" };
    }
    return null;
}
// 把飞书 HTTP 状态和业务 code 归一成 adapter 错误。
function normalizeApiError(status, body) {
    const code = readApiCode(body);
    // 网关故障或请求超时不能证明供应商没有受理写入；调用方须保留未知结果而非自动重放。
    if (status === 408 || (status >= 500 && status < 600)) {
        return { ok: false, code: "network_error", message: `飞书日历请求结果未能确认（HTTP ${status}），请先核对实际日历。` };
    }
    if (status === 404) {
        return { ok: false, code: "not_found", message: "飞书日历事件不存在。" };
    }
    if (status < 200 || status >= 300 || (typeof code === "number" && code !== 0)) {
        return { ok: false, code: "api_error", message: readApiMessage(body) };
    }
    return null;
}
// 把飞书事件对象压成项目内部使用的最小事件对象。
function normalizeEvent(value) {
    const event = isRecord(value) ? value : {};
    const reminderMinutes = readEventReminderList(event);
    return {
        id: readString(event.event_id) || readString(event.id),
        title: readString(event.summary) || readString(event.title),
        start: readEventTime(event.start_time),
        end: readEventTime(event.end_time) || undefined,
        busy: event.free_busy_status !== "free",
        ...(isRecord(event.location) && typeof event.location.name === "string" ? { location: event.location.name } : {}),
        ...(typeof event.description === "string" ? { notes: event.description } : {}),
        ...(readString(event.recurrence) ? { recurrence: readString(event.recurrence) } : {}),
        ...(reminderMinutes ? { reminderMinutes } : {}),
    };
}
// 空数组代表来源确认没有提醒。缺少字段或不合法时保留未知。
function readEventReminderList(event) {
    if (!isRecord(event) || !Array.isArray(event.reminders))
        return;
    const minutes = event.reminders.map(value => isRecord(value) ? value.minutes : undefined);
    if (!minutes.every((value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 525600))
        return;
    return [...new Set(minutes)];
}
// 从飞书创建/修改响应中读取事件对象。
function readEvent(body) {
    if (!isRecord(body) || !isRecord(body.data))
        return {};
    return body.data.event;
}
// 非法根结构、分页标记或活跃事件必须报错，不能被当作空日历。
function readValidatedEvents(body) {
    const failure = { ok: false, code: "invalid_response", message: "飞书日历列表不完整或时间无效，暂时无法确认忙闲；尚未继续写入。" };
    if (!isRecord(body) || readApiCode(body) !== 0 || !isRecord(body.data) || !Array.isArray(body.data.items))
        return failure;
    if (body.data.has_more !== undefined && typeof body.data.has_more !== "boolean")
        return failure;
    const events = [];
    for (const item of body.data.items) {
        if (!isRecord(item))
            return failure;
        if (!isActiveEvent(item))
            continue;
        let event;
        try {
            event = normalizeEvent(item);
        }
        catch {
            return failure;
        }
        if (!event.id.trim() || !event.start || !event.end || !calendarEventInterval(event))
            return failure;
        events.push(event);
    }
    return { ok: true, events };
}
// 飞书列表里可能短暂返回已删除事件，业务层不应再把它当成可操作日程。
function isActiveEvent(value) {
    if (!isRecord(value))
        return true;
    const status = readString(value.status).toLowerCase();
    return !["deleted", "cancelled", "canceled"].includes(status);
}
// 清理流程里重复删除已删事件应视为幂等成功。
function isAlreadyDeletedError(body) {
    return readApiMessage(body).toLowerCase().includes("event is deleted");
}
// 飞书偶发操作限流是外部瞬时状态，删除请求可以短暂重试一次。
function isRateLimitResponse(status, body) {
    return status === 429 || readApiMessage(body).toLowerCase().includes("rate limited");
}
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
// 读取飞书业务 code。
function readApiCode(body) {
    if (!isRecord(body) || typeof body.code !== "number")
        return undefined;
    return body.code;
}
// 读取飞书错误信息，并保证用户侧提示稳定。
function readApiMessage(body) {
    if (isRecord(body) && typeof body.msg === "string" && body.msg.length > 0) {
        return `飞书日历 API 返回错误：${body.msg}`;
    }
    return "飞书日历 API 返回错误。";
}
// 把飞书时间字段压成可读字符串。
function readEventTime(value) {
    if (!isRecord(value))
        return "";
    const timestamp = readString(value.timestamp);
    const date = readString(value.date);
    const time = readString(value.time);
    if (timestamp)
        return formatTimestamp(timestamp, readString(value.timezone) || "Asia/Shanghai");
    if (date && time)
        return `${date} ${time}`;
    return date || time;
}
// 把秒级 timestamp 转成状态层可继续使用的日期时间。
function formatTimestamp(value, timeZone) {
    const seconds = Number(value);
    if (!Number.isFinite(seconds))
        return value;
    const date = new Date(seconds * 1000);
    const dateText = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).format(date);
    const timeText = new Intl.DateTimeFormat("en-GB", {
        timeZone,
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
    }).format(date);
    return `${dateText} ${timeText}`;
}
// 安全读取字符串字段。
function readString(value) {
    return typeof value === "string" ? value : "";
}
// 判断 unknown 是否为普通对象。
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
