// 状态总览：把当前挂起上下文整理成用户可读回复，不写日历、不写状态。

import { formatSeedLiteReminderTime, isSeedLiteReminder, type SeedLiteItem } from "../seed-lite/index.js";
import type { PendingDeleteState, PendingScheduleState, ShortTermState } from "../state/index.js";
import { filterWatchlistGroup } from "../watchlist-pullback/groups.js";
import { buildConversationContext } from "../state/conversation.js";
import {formatClarification} from "../reply/clarification.js";
import { businessQuestionForMissing } from "../business-scope/index.js";
import { formatBusinessMemoryLabel } from '../confirmed-memory/index.js';
import { reconcilePendingContext } from '../state/pending-context.js';
import { overviewPendingQuestions, type OverviewQuestion } from './pending-questions.js';
import type { ReplyPresentation } from '../dialogue/reply-types.js';
import { formatMobileTodoList } from '../watchlist-pullback/mobile-list.js';

export type StatusOverviewInput = {
  state: ShortTermState;
  seedItems?: SeedLiteItem[];
  today?: string;
  now?: string;
  timezone?: string;
  presentation?: ReplyPresentation;
};

const EMPTY_STATUS_REPLY = "现在我这里没有挂起的待处理事项。";

// 生成“我现在记着什么”的只读说明，帮助用户理解当前待处理上下文。
export function buildStatusOverview(input: StatusOverviewInput): string {
  const wechat = input.presentation === 'wechat';
  const state = wechat ? reconcilePendingContext(input.state, input.now) : input.state;
  const pendingQuestions = wechat ? overviewPendingQuestions(state, input.today) : undefined;
  const allSeedItems = input.seedItems || state.seed_items || [];
  const seedItems = filterActiveSeedItems(allSeedItems);
  const seedSections = wechat ? [formatMobileTodoList(seedItems, input)] : formatSeedWatchlist(seedItems);
  const sections = [
    wechat ? '' : formatGentlePullback(seedItems, input.today),
    pendingQuestions ? formatWechatQuestions(pendingQuestions) : formatPendingClarification(state),
    formatConfirmations(state, wechat ? input.now : undefined, wechat),
    wechat ? formatUncertainWork(state) : '',
    wechat && isExpiredPlan(state, input.now) ? formatExpiredPlan(state) : '',
    ...seedSections,
  ].filter((section): section is string => Boolean(section));
  const shelvedHint = wechat ? '' : formatShelvedHint(allSeedItems);
  const partialHint = !wechat && buildConversationContext(state).partial ? "部分较早记录未进入本次上下文，请指定要核对的事项；不能据此认定所有事项已经处理完。" : "";

  if (sections.length === 0 && partialHint) return [EMPTY_STATUS_REPLY, partialHint, shelvedHint].filter(Boolean).join("\n");
  if (sections.length === 0) return shelvedHint ? `现在我这里没有活跃的待处理事项。\n${shelvedHint}` : EMPTY_STATUS_REPLY;
  return [formatActiveSummary(state, seedItems, pendingQuestions, input.now), ...sections, partialHint, shelvedHint]
    .filter(Boolean)
    .join("\n");
}

function filterActiveSeedItems(items: SeedLiteItem[]): SeedLiteItem[] {
  return items.filter((item) => item.status !== "shelved");
}

function formatShelvedHint(items: SeedLiteItem[]): string {
  const count = items.filter((item) => item.status === "shelved").length;
  return count > 0 ? `搁置区还有 ${count} 件。` : "";
}

function formatGentlePullback(items: SeedLiteItem[], today: string | undefined): string {
  if (!isDateText(today)) return "";
  const overdue = items.filter((item) => isSeedItemOverdue(item, today)).slice(0, 3);
  if (overdue.length === 0) return "";
  return `- 原定日期已过：${overdue.map((item) => item.title).join("、")}。`;
}

function formatPendingClarification(state: ShortTermState): string {
  const active = buildConversationContext(state).pending;
  if (active.length) return active.map((item, index) => {
    const meta = [item.draft.date, item.draft.startTime].filter(Boolean).join(" ");
    return `- ${item.status === "uncertain" ? "待核对日历" : "待补信息"} ${index + 1}：${item.draft.title || "未命名事项"}${meta ? `（${meta}）` : ""}；${item.status === "uncertain" ? "写入结果还需核对，请先查实际日历。" : item.responseMode ? formatClarification({missing:item.missing,createDraft:item.draft,responseMode:item.responseMode}) : businessQuestionForMissing(item.missing)}`;
  }).join("\n");
  const pending = state.pending_clarification;
  if (!pending) return "";
  const draft = pending.createDraft;
  const title = draft?.title || "未命名事项";
  const meta = [draft?.date, draft?.startTime].filter(Boolean).join(" ");
  return `- 待补信息：${title}${meta ? `（${meta}）` : ""}；${pending.responseMode ? formatClarification(pending) : businessQuestionForMissing(pending.missing)}`;
}

// 标签来自真实草案。如果缺标题，地点仍可明确这次要补什么。
function formatWechatQuestions(active: OverviewQuestion[]): string {
  return active.map(item => {
    const question = item.status === 'uncertain' ? '写入结果还需要核对，请先查看日历。' :
      formatClarification({ missing: item.missing, createDraft: item.draft, responseMode: item.responseMode }, { presentation: 'wechat' });
    const title = item.draft.title?.trim(), location = item.draft.location?.trim();
    const label = item.status === 'uncertain' && (title || location) ? '“' + (title || location) + '”：' :
      !title && location ? '“' + location + '”的安排：' : '';
    return '- ' + label + question;
  }).join('\n');
}

// 执行中的方案、过期草案和待核对操作不再出现在确认入口。
function formatConfirmations(state: ShortTermState, now?: string, wechat = false): string {
  const lines = [
    wechat && (isExpiredPlan(state, now) || state.pending_plan?.status !== 'draft') ? '' : formatPendingRangePlan(state),
    formatPendingSchedule(state.pending_schedule),
    formatPendingDelete(state.pending_delete),
    formatPendingConflict(state),
    wechat && state.pending_memory ? '记忆变更：' + (state.pending_memory.memory ?
      formatBusinessMemoryLabel(state.pending_memory.memory) : '撤回上次选中的记忆') + '，尚未确认。' : '',
  ].filter(Boolean);
  if (lines.length === 0) return "";
  return ["- 待确认：", ...lines.map((line) => `  ${line}`)].join("\n");
}

// 比较保存的到期时间和本轮业务时刻。
function isExpiredPlan(state: ShortTermState, now?: string): boolean {
  return Boolean(state.pending_plan?.status === 'draft' && now && state.pending_plan.expiresAt <= Date.parse(now));
}

// 过期方案保留任务名，供用户重新发起安排。
function formatExpiredPlan(state: ShortTermState): string {
  return '原来的规划方案已过期，尚未写入日历：' + state.pending_plan?.tasks.map(task => task.title).join('、') + '。需要重新核对时间。';
}

// 未知写入结果单独列出，避免用户把核对理解为再次确认。
function formatUncertainWork(state: ShortTermState): string {
  const lines: string[] = [];
  if (state.pending_plan && state.pending_plan.status !== 'draft') {
    lines.push('原规划的执行结果还需要核对，已有' + state.pending_plan.completedCount + '段获得确认，请先查看日历，不要重复确认。');
  }
  if (state.pending_resolution?.status === 'uncertain') {
    lines.push('“' + state.pending_resolution.candidates.map(item => item.title).join('、') + '”的改动结果还需要核对，请先查看日历。');
  }
  if (state.turn_receipts?.some(item => item.status !== 'complete')) lines.push('上次还有处理结果需要核对，我保留了执行记录，不会自动重做。');
  return lines.join('\n');
}

// 每个候选都是尚未写入的互斥选择，沿用实际展示编号，不改动方案或事项顺序。
function formatPendingSchedule(pending: PendingScheduleState | undefined): string {
 if(!pending?.options.length)return '';
 const choices=pending.options.map(option=>{
  const items=option.items.map(item=>formatSavedScheduleItem(item));
  return '  '+option.optionNumber+'. '+items.join('；');
 });
 return '排程推荐：'+(pending.options.length>1?pending.options.length+'个互斥候选，任选一个，均未写入日历。':'尚未写入日历。')+'\n'+choices.join('\n');
}
// 起止只使用保存值；旧记录缺少结束时刻时明确说明，不从用时推造结束。
function formatSavedScheduleItem(item:PendingScheduleState['options'][number]['items'][number]):string{
 const end=item.endTime?'–'+(item.endDate&&item.endDate!==item.date?item.endDate+' ':'')+item.endTime:'';
 const duration=Number.isInteger(item.durationMinutes)&&item.durationMinutes>0?'，'+item.durationMinutes+'分钟':'';
 return item.title+'（'+item.date+' '+item.startTime+end+duration+(item.endTime?'':'，结束时间未记录')+'）';
}

function formatPendingDelete(pending: PendingDeleteState | undefined): string {
  if (!pending) return "";
  if ("items" in pending) return `删除确认：${pending.title}（${pending.items.length} 个日程）`;
  const meta = [pending.date, pending.startTime].filter(Boolean).join(" ");
  return `删除确认：${pending.title}${meta ? `（${meta}）` : ""}`;
}

function formatPendingConflict(state: ShortTermState): string {
  const conflict = state.pending_conflict;
  if (!conflict) return "";
  const titles = conflict.conflicts.map((item) => item.title).join("、");
  return `冲突确认：${titles || "有日程冲突"}，需要确认是否继续创建`;
}

function formatSeedWatchlist(items: SeedLiteItem[]): string[] {
  const pendingReminder = filterWatchlistGroup(items, "pending_reminder").slice(0, 10);
  const pendingSchedule = filterWatchlistGroup(items, "pending_schedule").slice(0, 10);
  const pendingTodo = filterWatchlistGroup(items, "pending_todo").slice(0, 10);
  return [
    formatSeedGroup("待提醒", pendingReminder, formatReminderSeedItem),
    formatSeedGroup("待安排", pendingSchedule, formatSeedItem),
    formatSeedGroup("待推进", pendingTodo, formatSeedItem),
  ].filter((section): section is string => Boolean(section));
}

function formatSeedGroup(title: string, items: SeedLiteItem[], formatter: (item: SeedLiteItem) => string): string {
  if (items.length === 0) return "";
  const lines = items.map((item, index) => `  ${index + 1}. ${formatter(item)}`);
  return [`- ${title}：`, ...lines].join("\n");
}

function formatReminderSeedItem(item: SeedLiteItem): string {
  return `${item.title}（${formatSeedLiteReminderTime(item)}）`;
}

function formatSeedItem(item: SeedLiteItem): string {
  const reminder = formatSeedLiteReminderTime(item);
  const meta = [item.targetDate, reminder ? `提醒：${reminder}` : ""].filter(Boolean);
  return meta.length > 0 ? `${item.title}（${meta.join("，")}）` : item.title;
}

function isSeedItemOverdue(item: SeedLiteItem, today: string): boolean {
  if (item.recurrence) return false;
  const targetDate = item.targetDate || parseReminderDate(item.reminderAt);
  return Boolean(targetDate && targetDate < today);
}

function parseReminderDate(value: string | undefined): string | undefined {
  const [date] = (value || "").trim().split(" ");
  return isDateText(date) ? date : undefined;
}

function formatActiveSummary(state: ShortTermState, seedItems: SeedLiteItem[], pendingQuestions?: OverviewQuestion[], now?: string): string {
  const wechat = pendingQuestions !== undefined;
  const counts = buildWatchlistCounts(state, seedItems, pendingQuestions, now);
  if (wechat) {
    const details = [
      counts.pendingInfo ? `${counts.pendingInfo} 件事需要你补充信息` : '',
      counts.pendingConfirm ? `${counts.pendingConfirm} 件等你确认` : '',
      counts.expiredPlans ? `${counts.expiredPlans} 份方案需要重新排` : '',
      counts.needsCheck ? '有日程结果需要核对' : '',
    ].filter(Boolean);
    if (counts.pendingInfo && details.length === 1) return `还有 ${counts.pendingInfo} 件事需要你补充信息：`;
    return details.length ? details.join('，') + '。' : '';
  }
  const parts = [
    formatCount("待补信息", counts.pendingInfo),
    formatCount("待确认", counts.pendingConfirm),
    formatCount("需要重新安排", counts.expiredPlans),
    counts.needsCheck ? "有结果需要核对" : "",
    formatCount("待安排", counts.pendingSchedule),
    formatCount("待提醒", counts.pendingReminder),
    formatCount("待推进", counts.pendingTodo),
  ].filter((item): item is string => Boolean(item));
  return `目前还有这些待处理事项：${parts.join("、")}。`;
}

// 微信总览的计数使用已经用于正文的可提示事项，排除过期方案与未知写入。
function buildWatchlistCounts(state: ShortTermState, seedItems: SeedLiteItem[], questions?: OverviewQuestion[], now?: string) {
  const expiredPlan = questions !== undefined && isExpiredPlan(state, now);
  const pendingPlan = questions && (expiredPlan || state.pending_plan?.status !== 'draft') ? undefined : state.pending_plan;
  return {
    pendingInfo: questions ? questions.filter(item => item.status !== 'uncertain').length :
      buildConversationContext(state).pending.length || (state.pending_clarification ? 1 : 0),
    pendingConfirm: [pendingPlan, state.pending_schedule, state.pending_delete, state.pending_conflict,
      questions ? state.pending_memory : undefined].filter(Boolean).length,
    expiredPlans: expiredPlan ? 1 : 0,
    needsCheck: Boolean(questions && (state.pending_plan && state.pending_plan.status !== 'draft' ||
      state.pending_resolution?.status === 'uncertain' || state.turn_receipts?.some(item => item.status !== 'complete') ||
      questions.some(item => item.status === 'uncertain'))),
    pendingReminder: seedItems.filter(isSeedLiteReminder).length,
    pendingSchedule: seedItems.filter((item) => !isSeedLiteReminder(item) && item.targetDate).length,
    pendingTodo: seedItems.filter((item) => !isSeedLiteReminder(item) && !item.targetDate).length,
  };
}

function formatCount(label: string, count: number): string {
  return count > 0 ? `${label} ${count} 件` : "";
}

function isDateText(value: string | undefined): value is string {
  if (!value) return false;
  const [yearText, monthText, dayText] = value.split("-");
  if (!yearText || !monthText || !dayText || yearText.length !== 4 || monthText.length !== 2 || dayText.length !== 2) return false;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

// 多日方案按真实保存状态显示，执行中或未知结果不能再提示直接确认。
function formatPendingRangePlan(state: ShortTermState): string { const p=state.pending_plan;if(!p)return "";return p.status==="draft"?[`多日方案：${p.startDate}至${p.endDate}，${p.items.length}段待确认、${p.unscheduled.length}项未排入，尚未写入日历。`,...p.items.map((item,index)=>'  '+(index+1)+'. '+item.title+'（'+item.date+' '+item.startTime+'–'+(item.endDate&&item.endDate!==item.date?item.endDate+' ':'')+item.endTime+'，'+item.durationMinutes+'分钟）'),...p.unscheduled.map(item=>'  未排入：'+item.title+'（'+item.reason+'）')].join('\n'):`多日方案执行结果待核对，已有${p.completedCount}段获得确认；请先查日历，勿重复提交。`; }
