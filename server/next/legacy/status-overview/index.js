import { formatBusinessMemoryLabel } from '../confirmed-memory/index.js';
import { reconcilePendingContext } from '../state/pending-context.js';
// 状态总览：把当前挂起上下文整理成用户可读回复，不写日历、不写状态。
import { formatSeedLiteReminderTime, isSeedLiteReminder } from "../seed-lite/index.js";
import { filterWatchlistGroup } from "../watchlist-pullback/groups.js";
import { formatClarification } from "../reply/clarification.js";
import { overviewPendingQuestions } from './pending-questions.js';
const EMPTY_STATUS_REPLY = "现在我这里没有挂起的待处理事项。";
// 生成“我现在记着什么”的只读说明，帮助用户理解当前待处理上下文。
export function buildStatusOverview(input) {
    input = { ...input, state: reconcilePendingContext(input.state, input.now) };
    const allSeedItems = input.seedItems || input.state.seed_items || [];
    const seedItems = filterActiveSeedItems(allSeedItems);
    const seedSections = formatSeedWatchlist(seedItems);
    const pendingQuestions = overviewPendingQuestions(input.state, input.today);
    const sections = [
        formatGentlePullback(seedItems, input.today),
        formatPendingClarification(pendingQuestions),
        formatConfirmations(input.state, input.now),
        formatUncertainWork(input.state),
        input.state.pending_plan?.status === 'draft' && input.now && input.state.pending_plan.expiresAt <= Date.parse(input.now) ? formatPendingRangePlan(input.state, input.now) : '',
        ...seedSections,
    ].filter((section) => Boolean(section));
    const shelvedHint = formatShelvedHint(allSeedItems);
    if (sections.length === 0)
        return shelvedHint ? `现在我这里没有活跃的待处理事项。\n${shelvedHint}` : EMPTY_STATUS_REPLY;
    return [formatActiveSummary(input.state, seedItems, pendingQuestions, input.now), ...sections, shelvedHint]
        .filter(Boolean)
        .join("\n");
}
function filterActiveSeedItems(items) {
    return items.filter((item) => item.status !== "shelved");
}
function formatShelvedHint(items) {
    const count = items.filter((item) => item.status === "shelved").length;
    return count > 0 ? `搁置区还有 ${count} 件。` : "";
}
function formatGentlePullback(items, today) {
    if (!isDateText(today))
        return "";
    const overdue = items.filter((item) => isSeedItemOverdue(item, today)).slice(0, 3);
    if (overdue.length === 0)
        return "";
    return `- 原定日期已过：${overdue.map((item) => item.title).join("、")}。`;
}
// 计数和正文使用同一份可提示投影，不能在正文过滤后再把旧追问计入总数。
function formatPendingClarification(active) {
    return active.map(item => {
        const question = item.status === 'uncertain' ? '写入结果还需要核对，请先查看日历。' : formatClarification({ missing: item.missing, createDraft: item.draft, responseMode: item.responseMode });
        const title = item.draft.title?.trim(), location = item.draft.location?.trim();
        const label = item.status === 'uncertain' && (title || location) ? '“' + (title || location) + '”：' : !title && location ? '“' + location + '”的安排：' : '';
        return '- ' + label + question;
    }).join('\n');
}
function formatConfirmations(state, now) {
    const lines = [
        state.pending_plan?.status === 'draft' && now && state.pending_plan.expiresAt <= Date.parse(now) ? '' : formatPendingRangePlan(state, now),
        formatPendingSchedule(state.pending_schedule),
        formatPendingDelete(state.pending_delete),
        formatPendingConflict(state),
        state.pending_memory ? '记忆变更：' + (state.pending_memory.memory ? formatBusinessMemoryLabel(state.pending_memory.memory) : '撤回上次选中的记忆') + '，尚未确认。' : '',
    ].filter(Boolean);
    if (lines.length === 0)
        return "";
    return ["- 待确认：", ...lines.map((line) => `  ${line}`)].join("\n");
}
// 每个候选都是尚未写入的互斥选择，沿用实际展示编号，不改动方案或事项顺序。
function formatPendingSchedule(pending) {
    if (!pending?.options.length)
        return '';
    const choices = pending.options.map(option => {
        const items = option.items.map(item => formatSavedScheduleItem(item));
        return '  ' + option.optionNumber + '. ' + items.join('；');
    });
    return '排程推荐：' + (pending.options.length > 1 ? pending.options.length + '个互斥候选，任选一个，均未写入日历。' : '尚未写入日历。') + '\n' + choices.join('\n');
}
// 起止只使用保存值；旧记录缺少结束时刻时明确说明，不从用时推造结束。
function formatSavedScheduleItem(item) {
    const end = item.endTime ? '–' + (item.endDate && item.endDate !== item.date ? item.endDate + ' ' : '') + item.endTime : '';
    const duration = Number.isInteger(item.durationMinutes) && item.durationMinutes > 0 ? '，' + item.durationMinutes + '分钟' : '';
    return item.title + '（' + item.date + ' ' + item.startTime + end + duration + (item.endTime ? '' : '，结束时间未记录') + '）';
}
function formatPendingDelete(pending) {
    if (!pending)
        return "";
    if ("items" in pending)
        return `删除确认：${pending.title}（${pending.items.length} 个日程）`;
    const meta = [pending.date, pending.startTime].filter(Boolean).join(" ");
    return `删除确认：${pending.title}${meta ? `（${meta}）` : ""}`;
}
function formatPendingConflict(state) {
    const conflict = state.pending_conflict;
    if (!conflict)
        return "";
    const titles = conflict.conflicts.map((item) => item.title).join("、");
    return `冲突确认：${titles || "有日程冲突"}，需要确认是否继续创建`;
}
function formatSeedWatchlist(items) {
    const pendingReminder = filterWatchlistGroup(items, "pending_reminder").slice(0, 10);
    const pendingSchedule = filterWatchlistGroup(items, "pending_schedule").slice(0, 10);
    const pendingTodo = filterWatchlistGroup(items, "pending_todo").slice(0, 10);
    return [
        formatSeedGroup("待提醒", pendingReminder, formatReminderSeedItem),
        formatSeedGroup("待安排", pendingSchedule, formatSeedItem),
        formatSeedGroup("待推进", pendingTodo, formatSeedItem),
    ].filter((section) => Boolean(section));
}
function formatSeedGroup(title, items, formatter) {
    if (items.length === 0)
        return "";
    const lines = items.map((item, index) => `  ${index + 1}. ${formatter(item)}`);
    return [`- ${title}：`, ...lines].join("\n");
}
function formatReminderSeedItem(item) {
    return `${item.title}（${formatSeedLiteReminderTime(item)}）`;
}
function formatSeedItem(item) {
    const reminder = formatSeedLiteReminderTime(item);
    const meta = [item.targetDate, reminder ? `提醒：${reminder}` : ""].filter(Boolean);
    return meta.length > 0 ? `${item.title}（${meta.join("，")}）` : item.title;
}
function isSeedItemOverdue(item, today) {
    if (item.recurrence)
        return false;
    const targetDate = item.targetDate || parseReminderDate(item.reminderAt);
    return Boolean(targetDate && targetDate < today);
}
function parseReminderDate(value) {
    const [date] = (value || "").trim().split(" ");
    return isDateText(date) ? date : undefined;
}
function formatActiveSummary(state, seedItems, pendingQuestions, now) {
    const counts = buildWatchlistCounts(state, seedItems, pendingQuestions, now);
    const parts = [
        formatCount("需要你补充信息", counts.pendingInfo),
        formatCount("待确认", counts.pendingConfirm),
        formatCount("需要重新安排", counts.expiredPlans),
        counts.needsCheck ? "有结果需要核对" : "",
        formatCount("待安排", counts.pendingSchedule),
        formatCount("待提醒", counts.pendingReminder),
        formatCount("待推进", counts.pendingTodo),
    ].filter((item) => Boolean(item));
    if (counts.pendingInfo && parts.length === 1)
        return `还有 ${counts.pendingInfo} 件事需要你补充信息：`;
    return `还有这些事没处理完：${parts.join("、")}。`;
}
function buildWatchlistCounts(state, seedItems, pendingQuestions, now) {
    const expiredPlan = state.pending_plan?.status === 'draft' && !!now && state.pending_plan.expiresAt <= Date.parse(now);
    return {
        pendingInfo: pendingQuestions.filter(item => item.status !== 'uncertain').length,
        pendingConfirm: [!expiredPlan && state.pending_plan?.status === 'draft' ? state.pending_plan : undefined, state.pending_schedule, state.pending_delete, state.pending_conflict, state.pending_memory].filter(Boolean).length,
        needsCheck: Boolean(state.pending_plan && state.pending_plan.status !== 'draft' || state.pending_resolution?.status === 'uncertain' || state.turn_receipts?.some(item => item.status !== 'complete') || pendingQuestions.some(item => item.status === 'uncertain')),
        expiredPlans: expiredPlan ? 1 : 0,
        pendingReminder: seedItems.filter(isSeedLiteReminder).length,
        pendingSchedule: seedItems.filter((item) => !isSeedLiteReminder(item) && item.targetDate).length,
        pendingTodo: seedItems.filter((item) => !isSeedLiteReminder(item) && !item.targetDate).length,
    };
}
function formatCount(label, count) {
    return count > 0 ? `${label} ${count} 件` : "";
}
function isDateText(value) {
    if (!value)
        return false;
    const [yearText, monthText, dayText] = value.split("-");
    if (!yearText || !monthText || !dayText || yearText.length !== 4 || monthText.length !== 2 || dayText.length !== 2)
        return false;
    const year = Number(yearText);
    const month = Number(monthText);
    const day = Number(dayText);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
// 多日方案按真实保存状态显示，执行中或未知结果不能再提示直接确认。
function formatPendingRangePlan(state, now) { const p = state.pending_plan; if (!p || p.status !== 'draft')
    return ""; if (p.status === 'draft' && now && p.expiresAt <= Date.parse(now))
    return '原来的规划方案已过期，尚未写入日历：' + p.tasks.map(task => task.title).join('、') + '。需要重新核对时间。'; return p.status === "draft" ? [`多日方案：${p.startDate}至${p.endDate}，${p.items.length}段待确认、${p.unscheduled.length}项未排入，尚未写入日历。`, ...p.items.map((item, index) => '  ' + (index + 1) + '. ' + item.title + '（' + item.date + ' ' + item.startTime + '–' + (item.endDate && item.endDate !== item.date ? item.endDate + ' ' : '') + item.endTime + '，' + item.durationMinutes + '分钟）'), ...p.unscheduled.map(item => '  未排入：' + item.title + '（' + item.reason + '）')].join('\n') : `多日方案执行结果待核对，已有${p.completedCount}段获得确认；请先查日历，勿重复提交。`; }
// 未知执行只提示核对，不把它列成等待再次确认的事项。
function formatUncertainWork(state) {
    const lines = [];
    if (state.pending_plan && state.pending_plan.status !== 'draft')
        lines.push('原规划的执行结果还需要核对，已有' + state.pending_plan.completedCount + '段获得确认，请先查看日历，不要重复确认。');
    if (state.pending_resolution?.status === 'uncertain')
        lines.push('“' + state.pending_resolution.candidates.map(item => item.title).join('、') + '”的改动结果还需要核对，请先查看日历。');
    if (state.turn_receipts?.some(item => item.status !== 'complete'))
        lines.push('上次还有处理结果需要核对，我保留了执行记录，不会自动重做。');
    return lines.join('\n');
}
