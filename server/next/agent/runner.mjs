import { durationParameters, likelyDuration, normalizeDurationTool } from '../legacy/contract/duration-tool.js';
// Navi模型循环按需读取事实后选择业务动作，写入仍由核心服务核对并执行。
import { buildFacadeSpecs, resolveFacade } from './tool-facade.mjs';
import { Agent, Runner, tool } from '@openai/agents';
import { createGatewayModel, textTransport } from './gateway-model.mjs';
import { prepareCoreAction } from '../core/legacy-loader.mjs';
import {focusAllowsAction,focusInstructions} from '../core/focus.mjs';
import { missingClockChoice, recoverClockClarification, verifiedClocksByLine } from './fast-create.mjs';
import { decisionCoreInstructions, decisionScenarioInstructions } from './decision-instructions.mjs';
import { isMobileTodoListRequest } from '../legacy/watchlist-pullback/mobile-list.js';
import { MAX_SNOOZE_MINUTES, hasStandaloneShift, validatesSnoozeDuration } from '../legacy/agent-api/update-shift-source.js';
import { parseMeetingInvitation, reconcileMeetingInvitation } from '../legacy/agent-api/meeting-invitation.js';

// 工具的数据覆盖属于宿主能力合同，避免模型把未完成队列误当成全部安排。
const READ_CONTRACTS = Object.freeze({
  status_overview: { calendarRead: false, covers: ['unresolved_context', 'active_todos', 'reminder_delivery'] },
  review_agenda: { calendarRead: true, covers: ['calendar_events', 'active_todos', 'unconfirmed_proposals'], maximumDays: 31 },
});
const EDIT_CONTRACT = Object.freeze({
  existingTargetRequiresRead: true, eventQueryResolvedByService: true,
  appendNotesResolvedByService: true, combinedUpdatesResolvedByService: true,
  explicitRelativeAdjustmentResolvedByService: true, combinedRecoveryRequiresStableId: true,
  modelInspectionRequiredFor: ['current_value_dependent_change', 'ambiguous_time_period'],
  notesPatchSemantics: 'replace_entire_value', appendNotesRequiresCurrentValue: true,
});


// 只允许有限的星期或日期和当天占用，工具不接受日历引用、写入授权或任意文字。
const SHARED_AVAILABILITY_PARAMETERS = {
  type:'object', additionalProperties:false, required:['durationMinutes','workStart','workEnd','days'],
  properties:{
    durationMinutes:{type:'integer',minimum:1,maximum:1440},
    workStart:{type:'string',description:'用户给的工作窗口开始，格式 HH:MM'},
    workEnd:{type:'string',description:'用户给的工作窗口结束，格式 HH:MM'},
    days:{type:'array',minItems:1,maxItems:7,items:{
      type:'object',additionalProperties:false,required:['day','blocked'],
      properties:{
        day:{type:'string',description:'明确日期用 YYYY-MM-DD；只给星期用 Monday、Tuesday 等，不自行填日历日期'},
        blocked:{type:'array',maxItems:96,items:{type:'string'},description:'只填忙闲表中的全部已占用时段，格式 HH:MM-HH:MM。另列的偏好与禁排要求使用下面的日期限制字段。'},
        earliestStart:{type:'string',description:'不能早于或不愿在某钟点之前开会，填最晚的最早开始 HH:MM。英文 can’t / would rather not meet before 属于此字段。'},
        latestEnd:{type:'string',description:'不能晚于或不愿在某钟点之后开会，填最早的最晚结束 HH:MM。英文 can’t / would rather not meet after 属于此字段。'},
        unavailable:{type:'boolean',description:'只要某人说这一天不能开或不想加会，就填 true。would like to avoid more meetings on Monday 如果没有附钟点，指周一整天。'},
      },
    }},
  },
};

// 原工具参数不变，只明确更新授权与两个总览工具各自能回答的问题。
function actionDescription(modules, toolName) {
  const guidance = {
    'calendar.create_event': '只有原文或同一事项补充中有明确的开始钟点才选择。只有上午、下午、用时、提前量或到点提醒时，改用assistant.clarify并保留已知资料。',
    'calendar.create_and_clarify': '只用于同一请求的多个独立事项，至少一场有明确的开始钟点，可以提交；另一场缺信息。单场缺钟点时直接用 assistant.clarify。',
    'assistant.clarify': '会议缺开始钟点，已有活动、日期和宽泛时段时，仅问startTime；在createDraft中保留日期、preferredWindow、用时、地点及提醒。',
    'calendar.delete_event': '只在明确要求取消日程时用。仅指刚才那场用 last_event，刚新建的可能立即删除。日期、标题、编号必须按原条件预览。',
    'calendar.confirm_delete': '只处理已经展示的删除预览。用户口语同意也可填confirmed:true；明确不删填false。犹豫、假设、问问题用discuss或clarify；更换删除范围要重新预览。',
    'calendar.confirm_schedule': '只处理已经展示的空档方案。口语同意填confirmed:true；明确放弃填false；假设、比较或提问用discuss或clarify。改选另一时间时按原话续办或重新查空档。',
    'calendar.confirm_create': '沿用已展示的冲突预览和 confirmationRef。选了展示的替代时间时填对应 optionNumber，明确接受原冲突时间时省略 optionNumber；放弃填 confirmed:false。',
    'calendar.update_event': '明确补充、保留或清除已有某场内容属于更新，不要求先有活动草案。普通明确改期可直接用event_query交给执行器回读与继承时长，不必模型先inspect；新时间昼夜不明或变更依赖旧字段时先查事实。明确追加备注使用patch.appendNotes，只提供新增原文，由执行器回读后合并；patch.notes保留完整替换语义。只取消提醒时，patch只填提醒字段。全部关闭时用reminderMinutes:0和reminderAtStart:false。',
    'calendar.update_and_create_events': '一次交代已有事项的修改和新建。支持appendNotes、真实上下文引用和相对调整，由执行器逐步回读、合并和核对，不必为追加额外inspect。遇到歧义或未知结果时保留整组剩余交代；续接使用pendingCombinedOperations的recoveryId和必要target，不能重新提交整组或只处理单项后遗漏新建。',
    'assistant.manage_memory': '新增、修改或撤回日程习惯时先生成预览。历史和推测不能当已确认偏好。',
    'calendar.plan_range': '用户要安排多天的待办时保留日期、时段、用时和截止日。续改使用现有方案与任务真实编号。',
    'calendar.propose_schedule': '如果用户交代在某具体时刻以后、以前或某两个钟点之间安排事项，带上已知日期、时段及场次名称，把明确边界填进 preferredStartTime 和 preferredEndTime，由服务查冲突并生成确认前的方案。',
    'assistant.remember_todo': '只记事时使用。用户明确说要在某个钟点提醒他做一件独立待办，选择 assistant.remind_todo，不能只填写处理日期或时段。',
    'assistant.remind_todo': '按原话设置待办的一次微信提醒。完整填 title、reminderAt（YYYY-MM-DD HH:mm）和 startTimeEvidence。会议的已有日历提醒由会议工具处理。',
    'assistant.manage_todos': '用户说某项已经做完，选 complete；明确说取消那项、无需再做，选 delete。按标题或描述找到唯一事项时用真实 seedId，多个相似事项无法区分就追问。说“第 2 和第 4 个”填 itemNumbers，说单个序号填 itemNumber，不填 group。序号优先沿用上次展示的完整列表。',
    'assistant.status_overview': '仅覆盖未完成事项，不读取已排日历，不能单独回答已排与待排事项的完整状态。',
    'assistant.review_agenda': '覆盖范围内已排日历、待办和未确认方案；混合状态总结必须同时保留已排和待排两类事实。',
    'assistant.reply': '消息仍有事实询问时使用discuss回答，即使同时表示接受或保持原样；acknowledge只用于没有待答问题的纯确认。',
  };
  return '选择业务动作，随后由服务核对执行。' + modules.tool.TOOL_SCHEMAS[toolName].description + (guidance[toolName] || '');
}

// 查询范围先经过原业务合同校验，所有来源事实带完整性和当前读取时间。
async function inspectCalendar({ modules, calendar, query, now, contextRefs }) {
  // 决策读取沿用 31 天上限，适配器只接收已核对的日期，不能让模型传入其他字段。
  if (!query || Object.keys(query).some(key => !['date', 'range'].includes(key)) ||
      (query.range && Object.keys(query.range).some(key => !['startDate', 'endDate'].includes(key)))) {
    return { ok: false, complete: false, error: '只接受日期或日期范围' };
  }
  const checked = modules.tool.validateToolCall({ toolName: 'calendar.list_events', arguments: { ...query, forDecision: true } });
  if (!checked.ok) return { ok: false, complete: false, error: checked.message };
  const { forDecision, ...verifiedQuery } = checked.call.arguments;
  let result;
  try { result = await calendar.listEvents(verifiedQuery); } catch { return { ok: false, complete: false, error: '没有完整读到日历' }; }
  if (!result.ok || !modules.completeness.hasCompleteCalendarList(result)) return { ok: false, complete: false, error: '没有完整读到日历' };
  if (result.data.length > 100 || Buffer.byteLength(JSON.stringify(result.data)) > 32768) return { ok: false, complete: false, error: '查询结果较多，请缩小日期范围' };
  const events = result.data.map(event => Object.fromEntries(['title', 'start', 'end', 'location', 'notes', 'busy', 'recurrence', 'reminderMinutes', 'reminderAtStart'].filter(key => event[key] !== undefined).map(key => [key, event[key]])));
  return { ok: true, complete: true, readAt: now, query, events, authorityForWrites: false, targetContract: { kind: 'event_query', contextRefs, instruction: '保留用户明确指出的筛选条件和原修改或取消动作；多项匹配交由业务服务保存动作并追问。这里没有新增context ref。' } };
}

// 原业务名转换为合法原生工具名，参数直接交给SDK和原业务合同核对。
function actionToolName(name) { return 'select_' + name.replaceAll('.', '_'); }

// 工具结构与会话无关。候选编号放在本轮上下文，提交前另外核对。
function actionParameters(parameters, includeScopeRemainder = false) {
  const schema = structuredClone(parameters);
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (value.properties) delete value.properties.forDecision;
    for (const child of Object.values(value)) if (child && typeof child === 'object') visit(child);
  }
  visit(schema);
  if (includeScopeRemainder) schema.properties = { ...schema.properties, scopeRemainder: { type: 'array', maxItems: 1, uniqueItems: true, items: { type: 'string', enum: ['external_communication'] }, description: '尚未代为联系的说明标记，不写进日历备注。' } };
  return schema;
}

const CONFIRM_STATE = new Map([
  ['assistant.confirm_memory', 'pending_memory'],
  ['calendar.confirm_plan', 'pending_plan'],
  ['calendar.confirm_schedule', 'pending_schedule'],
  ['calendar.confirm_delete', 'pending_delete'],
  ['calendar.confirm_create', 'pending_conflict'],
]);
const EXTENDED_ACTIONS = new Set([
  'calendar.plan_range', 'calendar.confirm_plan', 'calendar.analyze_schedule', 'calendar.create_and_propose_schedule',
  'assistant.manage_memory', 'assistant.settings_summary', 'calendar.daily_briefing', 'calendar.delete_events',
]);
const EXTENDED_SPECIAL_TOOLS = new Set([
  'select_calendar_compare_duration', 'select_calendar_reuse_event_slot', 'select_calendar_copy_event',
]);
// 只有这些内部动作还需要独立参数。扩展档继续共用门面，不能用旧确认入口绕开引用核对。
const DAILY_ACTIONS = new Set(['assistant.clarify', 'calendar.propose_schedule', 'calendar.draft_availability_message']);
const MORE_ACTIONS = new Set([
  ...[...EXTENDED_ACTIONS].filter(name => name !== 'calendar.confirm_plan'),
  'assistant.compose_turn', 'calendar.update_and_create_events', 'assistant.manage_todos',
]);
const INSPECTIONS = new Set(['inspect_calendar', 'inspect_todos', 'inspect_memory']);
const TOOL_SPECS = new WeakMap();

// 每个宿主只整理一次定义，调用处理器仍按当前会话创建。
function actionSpecs(modules) {
  const contract = modules.tool;
  if (!TOOL_SPECS.has(contract)) TOOL_SPECS.set(contract, contract.TOOL_NAMES.map(name => {
    const parameters = actionParameters(contract.TOOL_SCHEMAS[name].parameters, true);
    if (name === 'assistant.scope_decline') {
      parameters.properties.focusOperation = { type: 'string', enum: ['calendar_write', 'calendar_reminder', 'todo_write', 'memory_write'] };
    }
    return { name, schema: { name: actionToolName(name), description: actionDescription(modules, name), parameters, strict: false } };
  }));
  return TOOL_SPECS.get(contract);
}

// 只识别忙闲表的基本结构。其他表达由模型在需要完整工具时主动交回。
function hasAvailabilityTable(text) {
  const ranges = text.match(/\b\d{1,2}:\d{2}\s*[-–—~]\s*\d{1,2}:\d{2}\b/gu);
  return (ranges?.length || 0) >= 2 && (text.includes('\n') || text.includes('|'));
}

// 将事项归到原话中唯一出现其标题的一行，避免用别场的时间拒绝正确动作。
function timeEvidenceForTitle(title, lines, evidence) {
  const fold = value => value.normalize('NFKC').replace(/\s+/gu, '');
  if (!title) return;
  const matching = evidence.filter(part => fold(lines[part.line - 1]).includes(fold(title)));
  return matching.length === 1 ? matching[0] : undefined;
}

// 日期或钟点已能从同一句核对时，要求模型改正参数，不把这层校验当作写入授权。
function contradictsLineTime(action, original, evidence) {
  const clarification = action.clarification;
  if (!['create_events', 'create_and_clarify'].includes(action.type) || evidence.length < 2) return;
  const lines = original.split(/\r?\n/u);
  const checked = action.events.map(event => ({ event, part: timeEvidenceForTitle(event.title, lines, evidence) }));
  if (checked.some(({ event, part }) => part?.date && part.date !== event.date && part.times.some(clock => clock.time === event.startTime)))
    return 'LINE_DATE_MISMATCH';
  if (clarification?.missing.length !== 1 || clarification.missing[0] !== 'startTime' || !clarification.createDraft.date) return;
  const part = timeEvidenceForTitle(clarification.createDraft.title, lines, evidence);
  if (part?.times.length === 1 && checked.some(other => other.part && other.part.line !== part.line &&
      other.part.times.some(clock => clock.time === other.event.startTime))) return 'CLOCK_ALREADY_PRESENT';
}
// 模型和原业务时间校验读取同一个政策对象，宿主不再维护另一份小时列表。
function clockPolicyContext(modules) {
  const policy = modules.clockPolicy?.CLOCK_INTERPRETATION_POLICY;
  if (!policy || !Array.isArray(policy.ambiguousEarlyHours)) throw Error('业务时间解释配置尚未加载');
  return structuredClone(policy);
}

// 纯业务校验信息只供同轮纠错，去除控制字符并限制长度，不转发堆栈。
function validationMessage(value) {
  const message = typeof value === 'string' ? value : typeof value?.message === 'string' ? value.message : '';
  return [...message.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim()].slice(0, 200).join('') || '业务参数无法核对，请保留原交代并修正参数。';
}

// 即使供应商没有强制schema，也不能接受模型生成的rawID、伪造ref或跨轮候选。
function hasUnknownContextReference(value, contextRefs) {
  if (!value || typeof value !== 'object') return false;
  if (value.resolution?.candidateRefs && (!Array.isArray(value.resolution.candidateRefs) || value.resolution.candidateRefs.some(ref => !contextRefs.has(ref)))) return true;
  if (value.target?.kind === 'context_event' && !contextRefs.has(value.target.ref)) return true;
  return Object.values(value).some(child => child && typeof child === 'object' && hasUnknownContextReference(child, contextRefs));
}

const CALENDAR_DELETE_TOOLS = new Set(['calendar.delete_event', 'calendar.delete_events', 'calendar.confirm_delete']);
const STOP_EVENT = /取消|删除|删掉|删了|撤销|撤掉|去掉|清空|停办|不开了|不去了/;
const KEEP_EVENT = /(?:不(?:要|必|用)?|别|先不|暂不)(?:再)?(?:取消|删除|删掉|删|撤销|撤掉|去掉|停办)|(?:照常|照旧|如期)(?:开会|进行|举行|开|参加)|(?:会|日程|安排|活动|行程)(?:照常|照旧|保留|不变|继续开|还开|继续举行|还是要开)/;
const REMINDER_MENTION = /提醒|通知|闹钟|铃声|提示音/;
const EVENT_FIELD_MENTION = /备注|描述|附件|地点|参会人|参与者|标题|时长/;
const DELETE_EVENT_FIELD = /(?:删除|删掉|撤掉|取消|去掉|清空).{0,30}(?:的|里的|中的)(?:备注|描述|附件|地点|参会人|参与者|标题|时长)|(?:的|里的|中的)(?:备注|描述|附件|地点|参会人|参与者|标题|时长).{0,16}(?:删除|删掉|删了|撤掉|取消|去掉|清空)/;
const DELETE_HYPOTHESIS = /(?:是否|是不是|如果|要是|万一|的话|吗$|么$|考虑|可能|想不想|要不要|应该)/;
const ALL_DAY_DELETION = /(?:所有|全部|整天|全体|全都|清空).{0,12}(?:日程|安排|会议|活动|行程)|(?:日程|安排|会议|活动|行程).{0,14}(?:全部|全都|全删|全取消|清空)/;
const REMINDER_TAIL = /(?:另外|同时|也|就|并|顺便)?(?:不用|不必|无需|不要|别)(?:再|给我|再给我)?(?:发|设)?(?:微信)?(?:提醒|通知|闹钟)(?:我|了|一下)?$/;
const AFFIRM_DELETE = /^(?:(?:嗯|好|好的|对|对的|是|是的|可以|行|同意|确认|确定|ok)(?:的|了|吧)?|(?:好|可以|行|确认|确定)?(?:删吧|删掉吧|删了吧|删掉它|确认删除|确定删除|确认取消|取消吧)(?:(?:这|那)(?:个|场|次)(?:会|会议|日程)?)?)$/i;
const CHINESE_NUMBERS = ['零','一','二','三','四','五','六','七','八','九','十'];
const KEEP_SELECTION = /留着|留住|保留|别动|照常|照旧|不变|不要|先别|跳过|算了|不选|不确定|是不是|如果/;

// 微信合并沿用执行层的删除与确认语汇，保留这些原话的单独处理边界。
export function isWechatBurstBoundary(text) {
  const command = text.trim().replace(/[。！!，,]+$/u, '');
  return command.startsWith('/') || isMobileTodoListRequest(command) || STOP_EVENT.test(command) || AFFIRM_DELETE.test(command) || KEEP_SELECTION.test(command);
}

// 把原话分成操作分句，单独跟在会议取消后的「别提醒」不改变前一项授权。
function actionClauses(text) {
  return text.normalize('NFKC').replace(/[ \t]/g, '').split(/[，,。！？；;!?\n]/).filter(Boolean);
}

// 判断会议取消动词的作用对象，保留否定、疑问和条件时不授权直接执行。
function explicitDeletionClauses(clauses) {
  return clauses.map(clause => clause.replace(REMINDER_TAIL, '')).filter(clause =>
    STOP_EVENT.test(clause) && !KEEP_EVENT.test(clause) && !REMINDER_MENTION.test(clause)
    && !DELETE_EVENT_FIELD.test(clause)
    && !DELETE_HYPOTHESIS.test(clause));
}

// 用户只授权停止提醒时，拒绝模型发起或确认会议删除，不代替模型猜会议对象。
function preservesMeetingOnReminderCancellation(clauses, deletionClauses) {
  if (!clauses.some(clause => REMINDER_MENTION.test(clause))) return false;
  const preserve = /(?:会议|日程|安排|活动|行程|那场|这场)(?:还是|继续|仍然|原样|也)?(?:保留|留着|照常|照旧|不变|别(?:动|删|取消)|不要(?:动|删|取消))|(?:保留|别(?:动|删|取消)|不要(?:动|删|取消))(?:这场|那场|原有的|这个)?(?:会议|日程|安排|活动|行程)/;
  if (clauses.some(clause => preserve.test(clause) || KEEP_EVENT.test(clause))) return true;
  const stopReminder = /(?:取消|关闭|关掉|停掉|停止|删掉|删除|撤掉|撤销|去掉|不(?:用|要|需要|再)|别).{0,36}(?:提醒|通知|闹钟|铃声|提示音)|(?:提醒|通知|闹钟|铃声|提示音)(?:都|全|一律|统统|先|也|就|全部|请)*(?:取消|关闭|关掉|停掉|停止|删掉|删除|撤掉|撤销|去掉|不用|不要|别发|不发|算了)/;
  return deletionClauses.length === 0 && clauses.some(clause => stopReminder.test(clause));
}

// 只有最近发出的成功删除核对继续提供授权，旧的待删除状态不能接管其他对话的同意。
function activeDeletePrompt(state) {
  const last = state.conversation_context?.turns?.at(-1);
  const pending = state.pending_delete;
  if (!pending || last?.status !== 'complete') return;
  if (['request_delete_event', 'request_delete_events'].includes(last.actionType)) return pending;
  if (last.actionType === 'undo_calendar_write' && !('items' in pending) &&
      state.last_calendar_write?.status === 'awaiting_delete' &&
      state.last_calendar_write.after.id === pending.eventId) return pending;
}

// 序号由原话提供，不能从模型参数倒推用户选的是哪一场。
function mentionedDeleteItem(text, itemNumber) {
  if (!Number.isInteger(itemNumber) || itemNumber < 1) return false;
  const values = [String(itemNumber), CHINESE_NUMBERS[itemNumber]].filter(Boolean).join('|');
  return new RegExp('(?:^|[^0-9零一二三四五六七八九十百两])(?:第(?:' + values + ')(?:个|条|项|场|次)?|(?:' + values + ')(?:号|条|项|场|次|个))(?=$|[^0-9零一二三四五六七八九十百两])').test(text)
    || text === String(itemNumber) || text === CHINESE_NUMBERS[itemNumber];
}

// 对当前确实展示过的删除预览，模型可接受口语同意，但不能把疑问、否定或改字段当成同意。
function confirmsPendingDeletion(source, pending, confirmed, itemNumbers) {
  if (!pending || /[?？]/u.test(source)) return false;
  const items = pending.items || [pending];
  const clauses = actionClauses(source);
  const instruction = clauses.map(clause => items.reduce((part, item) => {
    const title = item.title?.normalize('NFKC').replace(/[ 	]/g, '');
    return title ? part.replaceAll(title, '') : part;
  }, clause));
  if (instruction.some(clause => DELETE_HYPOTHESIS.test(clause))) return false;
  if (!confirmed) return true;
  if (instruction.some(clause => KEEP_EVENT.test(clause) || EVENT_FIELD_MENTION.test(clause) ||
      KEEP_SELECTION.test(clause.replace(REMINDER_TAIL, '')))) return false;
  const references = [...source.normalize('NFKC').matchAll(/第\s*[0-9零一二三四五六七八九十百两]+\s*(?:个|条|项|场|次)?/gu)];
  const numbered = items.flatMap((_item, index) =>
    clauses.some(clause => mentionedDeleteItem(clause, index + 1)) ? [index + 1] : []);
  const bareNumber = /^(?:[0-9]+|[零一二三四五六七八九十百两]+)$/u.test(clauses.join(''));
  if (!itemNumbers?.length) return !pending.requireSelection && !references.length && !bareNumber;
  return Array.isArray(pending.items) && references.length <= numbered.length &&
    itemNumbers.length === numbered.length && itemNumbers.every(number => numbered.includes(number));
}

// 有重名场次时，用户用地点而非编号指定的，也必须与已展示预览唯一对应。
function selectsPendingDeletion(target, clauses, pending) {
  if (target?.kind !== 'event_query' || !pending?.requireSelection || !target.location) return false;
  const mentionsLocation = clauses.some(clause => clause.includes(target.location) && !KEEP_EVENT.test(clause)
    && !KEEP_SELECTION.test(clause) && /(?:^就|^选|^是|那场|这场|那次|这次|那条|这条)/.test(clause));
  const matches = pending.items.filter(item => item.location === target.location && item.title === target.title
    && (!target.startTime || item.startTime === target.startTime) && (!target.date || item.date === target.date));
  return mentionsLocation && matches.length === 1;
}

// 每轮创建独立SDK实例与预算，避免把其他用户或其他请求留在进程级Agent里。
export function createAgentDecisionClient({ modules, complete, calendar, seedStore, memoryStore, reminderFollowUp, proactiveMemoryOffer, mode = 'auto', focus = {mode:'all',revision:0}, inputOrigin = { type: 'text', captureRequested: false }, limits = {}, modelRequest, onTrace = () => {}, signal, beforeRead = async () => {} }) {
  const completeInFocus = focus.mode === 'all' ? complete : (payload, options) => complete({
    ...payload, messages: [{ role: 'system', content: focusInstructions(focus) }, ...payload.messages],
  }, options);
  const transport = textTransport(completeInFocus);
  let replySignal;
  let formatRepairAvailable = true;
  return {
    async decide(request) {
      const budget = { reads: 0, maxReads: limits.maxReads ?? 4 };
      if (!Number.isSafeInteger(budget.maxReads) || budget.maxReads < 0 || budget.maxReads > 32) throw Error('本轮读取预算无效');
      const controller = AbortSignal.timeout(limits.timeoutMs || 120000), turnSignal = signal ? AbortSignal.any([signal, controller]) : controller;
      const maxCalls = limits.maxModelCalls || 6;
      // 运行时明确指定微信门面。未声明版本的独立调用方仍可沿用原工具协议。
      const facade = modelRequest?.toolProtocol === 'facade';
      const context = facade ? modules.prompt.buildWechatDecisionContext(request) : modules.prompt.buildModelDecisionContext(request);
      // 单行同样给模型可核实的时间证据。它只标识钟点，不决定意图或触发写入。
      const clockEvidenceByLine = (inputOrigin.type === 'text' && (facade || request.text.includes('\n')) ||
        facade && inputOrigin.type === 'voice_text' && !request.text.includes('\n'))
        ? verifiedClocksByLine(request.text, modules.tool.hasStartTimeEvidence, request) : [];
      if (clockEvidenceByLine.length > 1) context.clockEvidenceByLine = clockEvidenceByLine;
      else if (facade && clockEvidenceByLine[0]?.times.length === 1 && !request.text.includes('\n')) {
        const { date, times: [verified] } = clockEvidenceByLine[0];
        context.clockEvidence = verified;
        // 时区换算只做一次。已指定日期或正在续接的事项沿用原日期。
        if (!date && context.localClock && !context.conversation.pending.length && verified.time > context.localClock) {
          context.clockEvidence = { ...verified, ifDateOmitted: context.currentDate };
        }
      }
      if (facade && ['text', 'voice_text'].includes(inputOrigin.type) && context.conversation.pending.length) {
        const candidate = modules.conversation.bareClockCandidate(request, context.conversation);
        if (candidate) context.bareClockCandidate = candidate;
      }
      if (proactiveMemoryOffer && context.state.pending_memory?.id === proactiveMemoryOffer.id) {
        context.proactiveMemoryOffer = proactiveMemoryOffer;
      }
      const undo = request.state.last_calendar_write;
      // 恢复字段只留在会话存储，模型只能选择撤回这一步。
      delete context.state.last_calendar_write;
      if (undo) context.lastCalendarWrite = { kind: undo.kind, title: undo.after.title, status: undo.status };
      if (request.state.last_event?.reminderContext) {
        context.lastReminderInstruction = 'last_event 是刚收到的微信提醒。承接这场日程的相对改期用 last_event；取消会议先预览确认。只要求过一会儿再提醒时，使用 snooze 工具并抄录原文间隔，保留会议时间。若用户另指一场，按原话找该场。';
      }
      const todoReminder = reminderFollowUp?.todo && reminderFollowUp;
      if (todoReminder) context.lastTodoReminder = { title: todoReminder.title, time: todoReminder.start };
      // 完整恢复意图留在服务器；模型使用下方剩余摘要，避免重复注入原文和已完成步骤。
      if (context.state?.turn_receipts) context.state.turn_receipts = context.state.turn_receipts.map(({updateAndCreateRecovery, ...receipt}) => receipt);
      if(focus.mode!=='all')context.focusPolicy={mode:focus.mode,instruction:focusInstructions(focus)};
      context.inputOrigin = inputOrigin;
      const invitation = inputOrigin?.type === 'text' ? parseMeetingInvitation(request.text) : undefined;
      if (invitation) context.meetingInvitation = { platform: invitation.platform, time: invitation.time,
        ambiguous: invitation.ambiguous, hasTitle: Boolean(invitation.title), hasLink: Boolean(invitation.link), hasPasscode: Boolean(invitation.passcode) };
      const openGroup = inputOrigin?.type === 'text' ? modules.api.openGroupReply?.(request.text,request.state,request.now,request.timezone) : undefined;
      if (openGroup?.members) context.unfinishedSteps = { members:openGroup.members, instruction:'只续这次补时间的事项。每个步骤用自己的 continuationId、原日期和对应时间；已经完成的步骤不用重做。' };
      const compound = inputOrigin?.type === 'text' && focus.mode === 'all' ? modules.api.compoundIntents?.(request.text) || [] : [];
      if (compound.length) context.requestedOperations = { kinds: compound, instruction: '逐项覆盖原话。用户补时间后，结合原请求和追问，把仍待办的事项一起交给对应的组合工具。拿不准哪项缺什么时，一次只问具体缺项。' };
      // 原文和冻结动作由执行器保存；模型只看到当前剩余交代及真实恢复编号。
      context.pendingCombinedOperations = (request.state?.turn_receipts || []).filter(receipt => receipt.status !== 'complete' && receipt.updateAndCreateRecovery).map(receipt => {
        const recovery = receipt.updateAndCreateRecovery;
        return { recoveryId: receipt.id, status: receipt.status, completedUpdates: Math.min(receipt.completedCount, recovery.action.updates.length),
          remainingUpdates: recovery.action.updates.slice(receipt.completedCount),
          remainingEvents: recovery.action.events.slice(Math.max(0, receipt.completedCount - recovery.action.updates.length)).map(({title,date,startTime,endTime}) => ({title,date,startTime,endTime})),
        };
      });
      context.replyIntentContract = { acknowledgeRequiresNoUnansweredQuestion: true, acceptingCurrentScheduleDoesNotCancelFactQuestion: true };
      const onlyWindowClocks = modules.tool.clockWindowOnly?.(request.text) === true;
      const clauses = actionClauses(request.text), deletionClauses = explicitDeletionClauses(clauses);
      const keepMeeting = preservesMeetingOnReminderCancellation(clauses, deletionClauses);
      const pendingDelete = activeDeletePrompt(request.state);
      const slotClock={now:request.now,timezone:request.timezone};
      const availabilityDraft=inputOrigin?.type==='text' ? modules.api.availabilityCreateDraft?.(request.text,slotClock) : undefined;
      const reuseRequest=modules.api.reuseSlotForDecision?.(request.text,request.state,slotClock);
      const copyRequest = reuseRequest?.event && reuseRequest.source && !reuseRequest.continuation ? undefined :
        modules.api.calendarCopyForDecision?.(request.text,request.state,slotClock);
      const canUndo = Boolean(undo && !compound.length && !openGroup && inputOrigin?.type !== 'image_text' && focus.mode === 'all');
      const reminderReply = !compound.length && !openGroup && !copyRequest && !reuseRequest && inputOrigin?.type === 'text';
      const canFinishTodoReminder = Boolean(reminderReply && todoReminder);
      const canSnooze = Boolean(reminderReply && (todoReminder || request.state.last_event?.reminderContext) && !hasStandaloneShift(request.text));
      const canReuse = Boolean(reuseRequest && !copyRequest && inputOrigin?.type !== 'image_text');
      const canCopy = Boolean(copyRequest && inputOrigin?.type !== 'image_text');
      const canCompareDuration = !compound.length && !openGroup && !copyRequest && !reuseRequest && likelyDuration(request.text);
      context.specialActionAvailability = {
        undo: canUndo, snooze: canSnooze, finishTodoReminder: canFinishTodoReminder,
        reuseSlot: canReuse, copyEvent: canCopy, compareDuration: canCompareDuration,
      };
      // 只有整句都能核对成单一条件新建时才直接选候选；执行器仍查询真实忙闲并核对冲突。
      const confirmedMemory = context.secretaryContext?.confirmedMemory;
      const hasAlias = confirmedMemory?.partial || confirmedMemory?.entries?.some(entry => entry.kind === 'alias');
      if (availabilityDraft && !invitation && !hasAlias && focus.mode === 'all' && !compound.length && !openGroup && !copyRequest && !reuseRequest) {
        try {
          const action = prepareCoreAction(modules, { toolName: 'calendar.create_event', arguments: availabilityDraft }, request);
          if (action.type === 'create_event') {
            onTrace({ event: 'decision_completed', toolName: 'calendar.create_event', modelCalls: 0, reads: 0 });
            return action;
          }
        } catch {
          onTrace({ event: 'conditional_create_unverified' });
        }
      }
      const contextRefs = (context.eventCandidates || []).map(candidate => candidate.ref), knownRefs = new Set(contextRefs);
      context.knownRefs = contextRefs;
      const scenarioInstructions = decisionScenarioInstructions(context);
      if (scenarioInstructions.length) context.scenarioInstructions = scenarioInstructions;
      const table = hasAvailabilityTable(request.text);
      const planActive = Boolean(context.state?.pending_plan);
      const decisionMode = mode === 'auto' ? planActive || table ? 'thinking' : 'fast' : mode;
      // 在 SDK 分发前识别整批读取。读写混发时只允许取事实，避免用还没读到的结果做决定。
      let inspectionBatch = false;
      const incompleteDays = new Set();
      const completeDecision = async (...args) => {
        const response = await complete(...args);
        inspectionBatch = response.choices?.[0]?.message?.tool_calls?.some(call => INSPECTIONS.has(call.function?.name)) === true;
        return response;
      };
      const model = createGatewayModel({complete: completeDecision, model:'navi-' + decisionMode, fallbackModel:decisionMode === 'fast' ? 'navi-thinking' : undefined,
        maxCalls, signal:turnSignal, onCall:onTrace, reasoningEffort: modelRequest?.reasoningEffort});
      let finishForReview = false, canCompareAvailability = table;
      let requestedReview;
      let selected, selectedTool, unresolvedActionRejection = false;
      // 所有读取共用同一预算，包括同一次模型响应中的多个工具调用。
      const read = async callback => {
        if (selected || finishForReview) return locked();
        if (budget.reads >= budget.maxReads) return { ok: false, complete: false, error: '本轮已达到读取预算，请使用已有事实或追问必要信息' };
        budget.reads++;
        await beforeRead();
        const result = await callback();
        return Buffer.byteLength(JSON.stringify(result)) > 32768 ? { ok: false, complete: false, error: '读取内容较多，请缩小范围' } : result;
      };
      // 参数错误留在同一主循环内纠正，不把失败候选当作本轮完成。
      const reject = (toolName, code, message) => {
        onTrace({ event: 'action_rejected', toolName, code });
        model.useFallback();
        if (toolName !== 'assistant.reply') unresolvedActionRejection = true;
        return { ok: false, selected: false, code, error: message, preserveOriginalIntent: true, contextRefs, nextStep: '继续调用正确的select业务动作工具。修改或取消已有事项可保留用户原筛选条件，用event_query交给服务核对；不要改为普通文字结束，也不要丢掉修改内容。' };
      };
      // 锁只属于当前 decide，所有选择器在第一次异步等待前完成校验和占位。
      function locked() {
        onTrace({ event: 'action_blocked', code: 'ACTION_ALREADY_SELECTED' });
        return { ok: false, selected: true, code: 'ACTION_ALREADY_SELECTED' };
      }
      // 让所有常规、扩展和特殊动作共用同一个选择门禁。
      function businessTool({ execute, ...definition }) {
        return tool({ ...definition, execute: async args => {
          if (selected || finishForReview) return locked();
          if (inspectionBatch) return { ok: false, selected: false, code: 'READ_RESULTS_FIRST', error: '先看本轮读取结果，再单独提交一个动作。' };
          if (facade && incompleteDays.size && !['select_query_schedule', 'select_assistant_clarify', 'select_reply'].includes(definition.name)) {
            return { ok: false, selected: false, code: 'INCOMPLETE_CALENDAR', error: '日历未读全，请重新核对缺失日期，或先向用户说明。' };
          }
          return execute(args);
        } });
      }
      // 原合同接收内部工具名和参数，门面不能直接构造执行结果。
      function selectAction(toolName, args) {
        if (!args || typeof args !== 'object' || Array.isArray(args) || args.forDecision === true) return reject(toolName, 'INVALID_ACTION', '请直接提供这个业务动作的结构化参数，不使用旧式forDecision。');
        if (context.bareClockCandidate && toolName === 'calendar.confirm_schedule')
          return reject(toolName, 'NOT_A_SCHEDULE_OPTION', '这个数字不对应推荐方案。请核对原草案补充的钟点，不能据此取消或确认排期。');
        const requiredState = CONFIRM_STATE.get(toolName);
        if (requiredState && !request.state[requiredState]) return reject(toolName, 'NO_PENDING_CONFIRMATION', '当前没有对应的待确认事项，请按本轮原话处理。');
        if (keepMeeting && CALENDAR_DELETE_TOOLS.has(toolName)) return reject(toolName, 'REMINDER_CHANGE_ONLY', '本轮只要求调整提醒，会议要保留。请使用 calendar.update_event，并只修改提醒字段。全部关闭时填写 reminderMinutes:0 和 reminderAtStart:false。');
        const { scopeRemainder, focusOperation, ...parameters } = args;
        if (openGroup && !modules.api.coversOpenGroup(openGroup,toolName,parameters,modules.tool.hasStartTimeEvidence))
          return reject(toolName,'INCOMPLETE_CONTINUATION','请按未办步骤的编号和各自的时间续接。先前已办的场次不再提交。');
        if (compound.length && !modules.api.compoundCoverage(compound,toolName,parameters))
          return reject(toolName,'INCOMPLETE_REQUEST','所选动作只覆盖了部分交代。请逐项核对，已有日程的修改和独立新建可使用 calendar.update_and_create_events。还有待补时间时请指明哪一项缺什么。');
        if (toolName === 'calendar.confirm_delete' &&
            !confirmsPendingDeletion(request.text, pendingDelete, parameters.confirmed, parameters.itemNumbers)) {
          return reject(toolName, 'DELETE_CONFIRMATION_UNVERIFIED', '请只在用户同意删除刚展示的场次时确认。询问、假设或修改其他内容请用对应的动作。');
        }
        if (toolName === 'calendar.delete_event' && !deletionClauses.length &&
            !selectsPendingDeletion(parameters.target, clauses, pendingDelete)) {
          return reject(toolName, 'DELETE_NOT_REQUESTED', '本轮原话没有授权删除日程，请按实际意图处理或追问。');
        }
        if (toolName === 'calendar.delete_events' && !deletionClauses.some(clause => ALL_DAY_DELETION.test(clause))) {
          return reject(toolName, 'DELETE_NOT_REQUESTED', '本轮原话没有授权清空该日期范围的日程。若用户只取消一场，请使用单场工具；范围不清楚时请追问。');
        }
        if(focusOperation!==undefined&&(toolName!=='assistant.scope_decline'||focus.mode==='all'||!['calendar_write','calendar_reminder','todo_write','memory_write'].includes(focusOperation)))return reject(toolName,'INVALID_FOCUS_REASON','当前范围说明无效。');
        if (!modules.scope.validScopeRemainder(scopeRemainder)) return reject(toolName, 'INVALID_SCOPE_REMAINDER', '未执行说明只接受external_communication标记，不能填写其他指令或正文。');
        // 未完成动作的参数错误不能被一句普通确认掩盖；可继续修正、追问或据实讨论。
        if (unresolvedActionRejection && toolName === 'assistant.reply' && parameters.kind === 'acknowledge') return reject(toolName, 'UNRESOLVED_ACTION', '刚才的业务动作尚未通过核对，不能只确认后结束。请保留原交代，修正参数或追问实际缺项。');
        if (hasUnknownContextReference(parameters, knownRefs)) return reject(toolName, 'INVALID_CONTEXT_REFERENCE', '候选引用不在本轮eventCandidates中；只读日历事实不会新增context ref。');
        if (invitation && toolName === 'calendar.create_event') {
          const problem = reconcileMeetingInvitation(parameters, invitation, context.timezone);
          if (problem) return reject(toolName, 'INVITATION_FACTS_UNVERIFIED', problem);
        }
        if (invitation && !invitation.ambiguous && toolName === 'assistant.clarify' && parameters.createDraft) {
          const problem = reconcileMeetingInvitation(parameters.createDraft, invitation, context.timezone, true);
          if (problem) return reject(toolName, 'INVITATION_FACTS_UNVERIFIED', problem);
        }
        if (onlyWindowClocks && toolName === 'assistant.clarify' && !parameters.continuationId && !parameters.resolution &&
            parameters.createDraft?.title && parameters.createDraft.date && parameters.missing?.length === 1 &&
            parameters.missing[0] === 'startTime' && !['hold', 'review'].includes(parameters.responseMode)) {
          return reject(toolName, 'SCHEDULE_WINDOW_KNOWN', '本轮已经给出排期时刻的边界。请保留具体钟点和日期，用 calendar.propose_schedule 先查空档。若明确不确定是否早已约定，引用已知的窗口并只核对是否由你挑时间。');
        }
        let action;
        try { action = prepareCoreAction(modules, { toolName, arguments: parameters, ...(scopeRemainder === undefined ? {} : { scopeRemainder }) }, request); } catch (error) { return reject(toolName, 'INVALID_ACTION', validationMessage(error)); }
        if (action.action) return reject(toolName, 'INVALID_ACTION', validationMessage(action.error));
        if (facade && focus.mode === 'all' && ['text','voice_text'].includes(inputOrigin.type)
            && ['calendar.create_event','assistant.clarify'].includes(toolName)
            && !scopeRemainder && !availabilityDraft && !copyRequest && !reuseRequest && !compound.length) {
          const question = missingClockChoice(context, clockEvidenceByLine, action, parameters);
          if (question) {
            try {
              const checked = prepareCoreAction(modules, { toolName: 'assistant.clarify', arguments: question }, request);
              if (checked.type !== 'clarify') return reject(toolName, 'INVALID_CLOCK', '请先核对这场的日期和时段。');
              selected = checked;
              selectedTool = 'assistant.clarify';
              return { ok: true, selected: true };
            } catch (error) {
              return reject(toolName, 'INVALID_CLOCK', validationMessage(error));
            }
          }
        }
        const lineTimeProblem = contradictsLineTime(action, request.text, clockEvidenceByLine);
        if (lineTimeProblem) {
          return reject(toolName, lineTimeProblem, '按 clockEvidenceByLine 核对各场自己的钟点和日期。当天、当日和同一天沿用前一行已核对的日期。多场都已明确时一次用 calendar.create_events。');
        }
        // 有真实来源的复制和沿用交给专用工具，避免先接受另一次写入再改写模型结果。
        if (inputOrigin?.type !== 'image_text' && focus.mode === 'all' && (copyRequest || reuseRequest)
            && ['update_event', 'update_and_create_events', 'create_event', 'create_events', 'compose_turn'].includes(action.type)) {
          return reject(toolName, 'SOURCE_BASED_SCHEDULE_REQUIRES_TOOL',
            copyRequest ? '这次要复制已有日程，请使用 select_calendar_copy_event 核对原场次。'
              : '这次要沿用旧时段，请用 select_calendar_reuse_event_slot 核对来源。');
        }
        // 只续已经绑定的单场草案，并把原话中的钟点再交给创建合同校验。
        if (toolName === 'assistant.clarify' && !availabilityDraft && !copyRequest && !reuseRequest && !compound.length
            && focus.mode === 'all' && ['text', 'voice_text'].includes(inputOrigin?.type) && scopeRemainder === undefined) {
          const continuationId = modules.metadata.getPreparedToolMetadata(action)?.continuationId;
          const conversation = modules.conversation.buildConversationContext(request.state);
          const pending = continuationId && !conversation.partial && conversation.pending.find(item => item.id === continuationId);
          if (pending) {
            const event = recoverClockClarification(action, { ...context, text: request.text, now: request.now, timezone: request.timezone }, pending, modules.tool.hasStartTimeEvidence);
            if (event) {
              try {
                const candidate = prepareCoreAction(modules, { toolName: 'calendar.create_event', arguments: event }, request);
                if (candidate.type === 'create_event') {
                  selected = candidate;
                  selectedTool = 'calendar.create_event';
                  return { ok: true, selected: true };
                }
              } catch {
                onTrace({ event: 'clock_clarification_unverified' });
              }
            }
          }
        }
        if(!focusAllowsAction(focus,action)){
          // 范围不匹配后结束整轮，不能让模型改成只执行组合中允许的一半。
          onTrace({event:'action_rejected',toolName,code:'FOCUS_RESTRICTED',focusOperation:toolName==='calendar.create_reminder'?'calendar_reminder':undefined});
          selected={type:'scope_decline'};selectedTool='assistant.scope_decline';
          return {ok:false,selected:true,code:'FOCUS_RESTRICTED',error:'这轮交代超出当前模式，原文已保留，尚未提交。'};
        }
        if(focusOperation)onTrace({event:'action_rejected',toolName,code:'FOCUS_RESTRICTED',focusOperation});
        selected = action; selectedTool = toolName;
        return { ok: true, selected: true };
      }
      const readQuery = actionParameters(modules.tool.TOOL_SCHEMAS['calendar.list_events'].parameters);
      // 聚焦限制沿用正常日历写入业务，模型没有传入源编号或新字段的入口。
      const selectCopy = () => {
        if (!focusAllowsAction(focus,{type:'calendar_copy_event'})) {
          onTrace({event:'action_rejected',toolName:'calendar.copy_event',code:'FOCUS_RESTRICTED',focusOperation:'calendar_write'});
          selected={type:'scope_decline'}; selectedTool='assistant.scope_decline';
          return {ok:false,selected:true,code:'FOCUS_RESTRICTED'};
        }
        selected={type:'calendar_copy_event'}; selectedTool='calendar.copy_event';
        return {ok:true,selected:true};
      };
      // 新标题、日期和来源由服务从原话核对，模型不能提交猜测的起止。
      const selectReusedSlot = () => {
        if (!focusAllowsAction(focus,{type:'calendar_reuse_event_slot'})) {
          onTrace({event:'action_rejected',toolName:'calendar.reuse_event_slot',code:'FOCUS_RESTRICTED',focusOperation:'calendar_write'});
          selected={type:'scope_decline'}; selectedTool='assistant.scope_decline';
          return {ok:false,selected:true,code:'FOCUS_RESTRICTED'};
        }
        selected={type:'calendar_reuse_event_slot'}; selectedTool='calendar.reuse_event_slot';
        return {ok:true,selected:true};
      };
      // 提醒核销只使用投递回执中的待办编号。
      function finishTodoReminder(args) {
        if (!canFinishTodoReminder) return reject('todo.finish_reminder', 'TODO_REMINDER_UNAVAILABLE', '当前没有可接着处理的待办提醒。请核对用户说的是哪件事。');
        if (!['complete', 'delete'].includes(args?.operation)) return reject('todo.finish_reminder', 'INVALID_TODO_OPERATION', '请保留用户是做完了还是取消这件事。');
        const action = { type: 'manage_todos', operation: args.operation, target: { seedId: todoReminder.todo.seedId } };
        if (!focusAllowsAction(focus, action)) {
          onTrace({ event: 'action_rejected', toolName: 'todo.finish_reminder', code: 'FOCUS_RESTRICTED', focusOperation: 'todo_write' });
          selected = { type: 'scope_decline' }; selectedTool = 'assistant.scope_decline';
          return { ok: false, selected: true, code: 'FOCUS_RESTRICTED' };
        }
        selected = action; selectedTool = 'todo.finish_reminder';
        return { ok: true, selected: true };
      }
      const durationTool = businessTool({name:'select_calendar_compare_duration',
        description:'比较实际日历中哪场用时最长或最短。只提交用户的范围、类别及所有限制。会议名称由服务器查出；读、平移、改到新钟点均可。不能把地点、参会人或其他约束漏掉。',
        parameters:durationParameters,strict:false,execute:async args=>{
          if (!canCompareDuration) return reject('calendar.compare_duration', 'DURATION_COMPARISON_UNAVAILABLE', '当前原话没有明确要求比较场次时长。');
          const selector=normalizeDurationTool(args);
          if (!selector) return reject('calendar.compare_duration','INVALID_SELECTOR','请保留原文限制，复核比较和移动参数。');
          const action={type:'calendar_duration_selection',selector};
          if (!focusAllowsAction(focus,action)) {
            onTrace({event:'action_rejected',toolName:'calendar.compare_duration',code:'FOCUS_RESTRICTED',focusOperation:'calendar_write'});
            selected={type:'scope_decline'};selectedTool='assistant.scope_decline';
            return {ok:false,selected:true,code:'FOCUS_RESTRICTED'};
          }
          selected=action;selectedTool='calendar.compare_duration';return {ok:true,selected:true};
        }});
      const specialTools = [
        businessTool({ name: 'select_calendar_undo_write',
          description: '用户明确要求撤回刚刚完成的日历写入且 specialActionAvailability.undo 为 true 时使用。仅指 lastCalendarWrite。取消未确认的方案继续用原确认工具。撤回新建仍要确认删除。',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          execute: async args => {
            if (!canUndo) return reject('calendar.undo_write', 'UNDO_UNAVAILABLE', '本轮没有能撤回的已完成日历写入。');
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length)
              return reject('calendar.undo_write', 'INVALID_UNDO_ARGS', '撤回只用上一步真实回执，不填写目标或恢复参数。');
            selected = { type: 'undo_calendar_write' }; selectedTool = 'calendar.undo_write';
            return { selected: true };
          },
        }),
        businessTool({
          name:'select_calendar_snooze_reminder',
          description:'只在 specialActionAvailability.snooze 为 true、原话明确要过一会儿再提醒当前日程或待办时使用。单独说“推迟”或“提前”会议用日程修改。evidence 抄录原话给出的数字和单位。',
          parameters:{type:'object',properties:{minutes:{type:'integer',minimum:1,maximum:MAX_SNOOZE_MINUTES},evidence:{type:'string',maxLength:40}},required:['minutes','evidence'],additionalProperties:false},
          strict:false,
          execute:async args=>{
            if (!canSnooze) return reject('calendar.snooze_reminder', 'SNOOZE_UNAVAILABLE', '本轮没有可顺延的提醒；如果要改会议时间，请走日程修改。');
            if (!args || Object.keys(args).some(field => !['minutes','evidence'].includes(field)) ||
                !validatesSnoozeDuration(request.text,args.evidence,args.minutes))
              return reject('calendar.snooze_reminder','INVALID_SNOOZE','请核对原文给出的再提醒间隔。');
            const action={type:'snooze_reminder',minutes:args.minutes,evidence:args.evidence};
            const scopedAction = todoReminder ? { type: 'manage_todos', operation: 'update' } : action;
            if (!focusAllowsAction(focus,scopedAction)) {
              onTrace({ event:'action_rejected',toolName:'calendar.snooze_reminder',code:'FOCUS_RESTRICTED',focusOperation:todoReminder ? 'todo_write' : 'calendar_reminder' });
              selected={type:'scope_decline'}; selectedTool='assistant.scope_decline';
              return {ok:false,selected:true,code:'FOCUS_RESTRICTED'};
            }
            selected=action; selectedTool='calendar.snooze_reminder'; return {ok:true,selected:true};
          },
        }),
        businessTool({ name: 'select_todo_finish_reminder',
          description: '只有 specialActionAvailability.finishTodoReminder 为 true 且用户明确做完或取消刚收到提醒的待办时，选择 complete 或 delete。服务从已送达回执取得目标，其他待办仍用 select_assistant_manage_todos。',
          parameters: { type: 'object', properties: { operation: { type: 'string', enum: ['complete', 'delete'] } }, required: ['operation'], additionalProperties: false },
          execute: finishTodoReminder,
        }),
        durationTool,
        businessTool({name:'select_calendar_reuse_event_slot',
          description:'当 specialActionAvailability.reuseSlot 为 true 且用户明确要求新建并沿用已有日程的时间时使用。回读原场次，按用户给的新标题和日期处理；原时段不清楚就追问。',
          parameters:{type:'object',properties:{},additionalProperties:false},strict:false,execute:async args=>{
            if (!canReuse) return reject('calendar.reuse_event_slot', 'REUSE_UNAVAILABLE', '本轮没有可核对的沿用请求。');
            if (!args || typeof args!=='object' || Array.isArray(args) || Object.keys(args).length)
              return reject('calendar.reuse_event_slot','INVALID_REUSED_SLOT_ARGS','沿用旧时段不接受额外字段。');
            return selectReusedSlot();
          }}),
        businessTool({name:'select_calendar_copy_event',
          description:'当 specialActionAvailability.copyEvent 为 true 时按原话核对唯一原场次，把相同时段复制到新日期。不可修改原日程或复制参会人和提醒。',
          parameters:{type:'object',properties:{},additionalProperties:false},strict:false,execute:async args=>{
            if (!canCopy) return reject('calendar.copy_event', 'COPY_UNAVAILABLE', '本轮没有可核对的复制请求。');
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length)
              return reject('calendar.copy_event','INVALID_COPY_ARGUMENTS','复制不接受自定义日期、编号或其他字段。');
            return selectCopy();
          }}),
      ];
      const availabilityTool = modules.availability ? businessTool({name:'select_compare_availability',
          description:'当用户提供多人忙闲表并请你推荐共同空档时使用，按原文抄录每一天所有人的忙碌和禁排时段。只有星期时保留星期。这里只计算建议；需要查写用户真实日历时选择相应日历工具。',
          parameters:SHARED_AVAILABILITY_PARAMETERS,strict:false,execute:async args=>{
            if (!canCompareAvailability) return reject('compare_availability', 'AVAILABILITY_UNAVAILABLE', '当前没有提供多人忙闲表。');
            const availability=modules.availability.normalizeSharedAvailability(args);
            if (!availability) return reject('compare_availability','INVALID_AVAILABILITY','请核对天数、时长和每段开始结束时间。');
            selected={type:'compare_availability',...availability};
            selectedTool='compare_availability';
            return {ok:true,selected:true};
          }}) : undefined;
      // 任一候选日期未读全时，不让模型用另一日的结果替代。重读同一日期成功才解除。
      async function readCalendar(query) {
        const key = JSON.stringify([query?.date, query?.range?.startDate, query?.range?.endDate]);
        // 读取抛错或授权失效也保留未核实标记。
        incompleteDays.add(key);
        const result = await read(() => inspectCalendar({ modules, calendar, query, now: request.now, contextRefs }));
        if (result.complete) incompleteDays.delete(key);
        return result;
      }
      const inspectCalendarTool = tool({ name: 'inspect_calendar', description: '查某日或范围的占用。比较几个候选日期时并行调用，每个日期传一次 date。普通单场改期由执行器回读。', parameters: readQuery, strict: false, execute: readCalendar });
      const inspectionTools = [
        tool({ name: 'inspect_todos', description: '查完整待办和备注。itemNumber 沿用上次展示顺序，未展示项按 seedId 区分。', parameters: { type: 'object', properties: {}, required: [], additionalProperties: false }, execute: () => read(async () => ({ items: modules.prompt.numberWechatTodos(await seedStore.list(), request) })) }),
        tool({ name: 'inspect_memory', description: '只读查看当前用户已确认且有效的日程习惯。', parameters: { type: 'object', properties: {}, required: [], additionalProperties: false }, execute: () => read(() => modules.memory.loadConfirmedMemoryContext(memoryStore, { text: request.text, maxBytes: 8192 })) }),
      ];
      const reviewTool = businessTool({name:'review_full_turn',
        description:'多日规划、组合修改和新建、混合操作、多人忙闲、早晚报、设置、管理习惯、批删、复制、沿用、比较时长或搁置待办用扩展档。只查询多天无需升级。',
        parameters:{type:'object',properties:{reason:{type:'string',enum:['planning','availability','discussion','other']}},additionalProperties:false},
        strict:false, execute:async args=>{
          requestedReview = args?.reason || 'other';
          finishForReview = true;
          return { selected: false };
        }});
      // 门面只翻译工具参数，旧客户端和新入口共享相同的选择器与校验。
      const specs = actionSpecs(modules);
      const facadeTools = facade ? buildFacadeSpecs(specs).map(({ name, schema }) => businessTool({
        ...schema, execute(args) {
          let call;
          try { call = resolveFacade(name, args, context); }
          catch (error) { return reject(name, 'INVALID_FACADE_ARGUMENTS', validationMessage(error)); }
          return call.toolName === 'todo.finish_reminder'
            ? finishTodoReminder(call.arguments) : selectAction(call.toolName, call.arguments);
        },
      })) : [];
      // 低频独立工具同样不能绕开动作门禁。
      const independent = ({name, schema}) => businessTool({ ...schema, execute: args => selectAction(name, args) });
      // 日常工具前缀固定。只有受信任的扩展状态或模型主动请求才加载低频操作。
      const toolsForProfile = extended => {
        const available = specs.filter(({name}) => facade
          ? DAILY_ACTIONS.has(name) || (extended && MORE_ACTIONS.has(name))
          : extended || !EXTENDED_ACTIONS.has(name));
        return [
          ...facadeTools, ...available.map(independent),
          ...specialTools.filter(({name}) => (!facade || name !== 'select_todo_finish_reminder') &&
            (extended || !EXTENDED_SPECIAL_TOOLS.has(name))),
          inspectCalendarTool, ...(facade || extended ? inspectionTools : []),
          ...(extended ? (availabilityTool ? [availabilityTool] : []) : [reviewTool]),
        ];
      };
      const runner = new Runner({ tracingDisabled: true, traceIncludeSensitiveData: false });
      // 两套工具共用校验和调用预算。需要扩展工具时继续使用原上下文。
      const { now, text, state, ...remainder } = context;
      const userContext = JSON.stringify({ ...remainder, state, now, text });
      const run = (instructions, tools, maxTurns) => runner.run(new Agent({
        name:'Navi', instructions, model:model.model, tools, resetToolChoice:false, modelSettings:{parallelToolCalls:facade,toolChoice:'required'},
        toolUseBehavior:async()=>({isFinalOutput:Boolean(selected)||finishForReview,finalOutput:selected?'selected':finishForReview?'review':undefined}),
      }), [{role:'user',content:userContext}], {maxTurns,signal:turnSignal});
      try {
        // 单独比较时长时，模型只能提交比较条件，不能直接猜一场来改。
        const comparisonOnly = canCompareDuration && !deletionClauses.length
          && !/[;；\n]|然后|顺便|另外|同时|\band (?:then|also)\b|删|取消|\b(?:delete|cancel)\b/iu.test(request.text);
        const initiallyExtended = Boolean((facade && (compound.length || context.pendingCombinedOperations.length)) || mode === 'thinking' || planActive || table || canCopy || canReuse || canCompareDuration);
        const reusable = { timezone: context.timezone, clockInterpretationPolicy: clockPolicyContext(modules),
          readContracts: READ_CONTRACTS, editContract: EDIT_CONTRACT };
        const instructions = decisionCoreInstructions() + focusInstructions(focus) + '\n' + JSON.stringify(reusable);
        if (comparisonOnly) {
          await run(instructions, [durationTool, independent(specs.find(action => action.name === 'assistant.scope_decline'))], maxCalls);
        } else {
          await run(instructions, toolsForProfile(initiallyExtended), maxCalls);
          if (!selected && requestedReview && model.calls() < maxCalls) {
            onTrace({ event: 'full_review', reason: requestedReview });
            finishForReview = false;
            canCompareAvailability = requestedReview === 'availability';
            model.useFallback();
            await run(instructions, toolsForProfile(true), maxCalls - model.calls());
          }
        }
        if (!selected) return { action: '__malformed_model_output__', error: '这次还没确认你想怎么安排。' };
        onTrace({ event: 'decision_completed', toolName: selectedTool, modelCalls: model.calls(), reads: budget.reads });
        return selected;
      } catch (error) {
        onTrace({ event: 'decision_failed', code: error.code || error.name || 'RUN_FAILED', modelCalls: model.calls(), reads: budget.reads });
        const unavailable = error.name === 'UsageError' || ['MODEL_ACCOUNT_REQUIRED','INVALID_MODEL_GRANTS','MODEL_CREDENTIALS_UNAVAILABLE'].includes(error.code) || /^(?:MODEL_HTTP_[45]\d\d|http_[45]\d\d|server_is_overloaded|rate_limit_exceeded|ETIMEDOUT|ECONNRESET|ECONNREFUSED)$/.test(error.code || '') || ['AbortError', 'TimeoutError', 'TypeError'].includes(error.name);
        return { action: '__malformed_model_output__', ...(unavailable ? { failureKind: 'unavailable' } : {}), error: '这次暂时未能整理完整，请稍后再试；原事项仍保留。' };
      }
    },
    replyToTurn: request => {
      const policy = modules.dialoguePolicy.DIALOGUE_MODEL_POLICY;
      const hasHistory = Boolean(request.state.conversation_context?.turns.length);
      const contextualAnswer = hasHistory && request.actionTypes.some(type => ['conversation_reply', 'status_overview', 'analyze_schedule'].includes(type));
      const complex = contextualAnswer || request.operations.length >= policy.complexOperations || request.events.length >= policy.largeAgendaEvents;
      // 同一轮的格式修复和补查后的回复共享截止时间，格式修复最多领取一次。
      if (!replySignal) {
        const deadline = AbortSignal.timeout(limits.replyTimeoutMs ?? 55_000);
        replySignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      }
      const replyTransport = textTransport(payload => completeInFocus(payload, { signal: replySignal }), {
        responseFormat: modelRequest?.replyJsonObject ? 'json_object' : undefined,
        reasoningEffort: modelRequest?.reasoningEffort?.[complex ? 'thinking' : 'fast'],
      });
      return modules.reply.composeDialogueReply(request, {
        model: complex ? 'navi-thinking' : 'navi-fast',
        transport: replyTransport,
        signal: replySignal,
        claimFormatRepair() {
          if (!formatRepairAvailable) return false;
          formatRepairAvailable = false;
          return true;
        },
        onTrace,
      });
    },
    analyzeSchedule: request => modules.analysis.analyzeSchedule(request, { model: 'navi-thinking', transport }),
  };
}
