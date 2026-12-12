// 根据本轮回执、查询和待办组织回复，补查权限仍由业务入口限制。
import type {PendingClarificationState} from '../state/index.js';
import type {CleanupWindow} from '../state/index.js';
import type {WechatReminderJob} from '../wechat-reminder/index.js';
import type {DirectCalendarRead} from './direct-calendar-read.js';
import type {CalendarAction,EventQuery} from '../contract/index.js';
import type {SeedLiteItem} from '../seed-lite/index.js';
import type {ConversationQueryRecord} from '../state/conversation.js';
import type {CalendarAgentRequest,CalendarAgentResponse} from './types.js';
import type {observeConversationCalendar} from './conversation-calendar.js';
import type { DialogueReplyInput } from '../dialogue/reply.js';
export type TurnOperation={id:string;type:string;ok:boolean;calendarChanged:boolean;reply:string;warnings?:string[];clarification?:PendingClarificationState};
export type DialogueTrace={agendaOnlyEvents?: boolean; cleanupWindow?:CleanupWindow; cleanupSourceId?:string; standaloneCalendarRead?:boolean; copyExternalNotSent?:boolean; rankedIds?:string[]; directRead?:DirectCalendarRead; secretaryContext?:import("../secretary-memory/index.js").SecretaryContext;action?:CalendarAction;continuationId?:string;timeEvidence?:string;evidenceSourceText?:string;imageSourceText?:string;readPurpose?:ConversationQueryRecord['purpose'];operations?:TurnOperation[];todos?:SeedLiteItem[];todoCoverage?:'complete'|'unavailable'};
type Observation=ReturnType<typeof observeConversationCalendar>;
import { hasCompleteCalendarList } from '../calendar/read-completeness.js';
import { buildDialogueLayout, finishDialogueReply } from '../dialogue/reply-layout.js';
import { formatConfirmedPlan } from "./plan-reply.js";
import { renderDialogueFacts } from '../dialogue/reply.js';
import { DIALOGUE_LIMITS } from '../dialogue/budget.js';
import { normalizeDialogueQuery } from '../dialogue/contracts.js';
import { canSupplementDiscussion, nextDiscussionWindow } from './discussion-coverage.js';
import { directNamedAlternatives, directReadMatches } from './direct-calendar-read.js';
import { formatMobileTodoList, rememberMobileTodoList } from '../watchlist-pullback/mobile-list.js';
import { singleCalendarDate } from '../reply/event-format.js';
import { participantLookup } from '../dialogue/participant-query.js';
// 日历仍按日期读取。答复拿到时段和筛选结果，观察记录仍保留供应商原始覆盖。
function scopedReplyQueries(queries: ConversationQueryRecord[], read: DirectCalendarRead | undefined,
    visibleIds: ReadonlySet<string>): DialogueReplyInput['queries'] {
    if (!read) return queries;
    return queries.map(query=>{
        if (query.purpose!=='answer') return query;
        const eventIds=query.eventIds.filter(id=>visibleIds.has(id));
        if (!read.window||!('date' in read.query)||!('date' in query.query)||query.query.date!==read.query.date)
            return {...query,eventIds};
        const from=periodClock(read.window.startMinute-read.startMinute);
        const to=periodClock(read.window.endMinute-read.startMinute);
        return {...query,eventIds,window:{label:read.window.label,from,to}};
    });
}
// 日历查询范围始终以本地钟点展示。
function periodClock(minutes: number) {
    return String(Math.floor(minutes/60)).padStart(2,'0')+':'+String(minutes%60).padStart(2,'0');
}

// 补查异常按读取失败处理，已经完成的操作仍沿用真实回执。
async function readForReply(observed:Observation,query:EventQuery){try{return await observed.calendar.listEvents(query);}catch{return {ok:false as const};}}
// 常规创建和查询直接用真实字段表达；跨来源总览与讨论才增加一次无工具推理。
export async function completeDialogueTurn(input: CalendarAgentRequest, result: CalendarAgentResponse, trace: DialogueTrace, observed: Observation) : Promise<CalendarAgentResponse> {
    const action = trace.action;
    if (!input.decisionClient.replyToTurn || !action || result.actionType === 'scope_decline' || result.actionType === 'rejected') {
        return result;
    }
    const operations = trace.operations || [{id:input.requestId||'current',type:result.actionType==='clarify'?'clarify':action.type,ok:result.ok,calendarChanged:result.calendarChanged===true,reply:result.reply,...(result.postWriteWarning?{warnings:[result.postWriteWarning]}:{})}];
    const metadata=()=>({operations:operations.map(({id,type,ok,calendarChanged})=>({id,type,ok,calendarChanged})),queries:observed.queries()});
    if(!result.ok||operations.some(op=>!op.ok))return {...result,dialogue:metadata()};
    // 单日清单已经用执行器的真实回读生成，不再查其他来源或重新生成正文。
    const calendarOnly = action.type === 'list_events' ||
        (action.type === 'review_agenda' && trace.agendaOnlyEvents && !observed.partial());
    if (input.presentation === 'wechat' && calendarOnly && singleCalendarDate(action) &&
        !participantLookup({ request: input.text, actionTypes: [action.type], writes: observed.writes(), operations })) {
        return { ...result, dialogue: metadata() };
    }
    if(action.type==='snooze_reminder')return {...result,dialogue:metadata()};
    if(action.type==='confirm_schedule'&&result.calendarChanged){const actual=observed.writes().filter(write=>write.ok&&write.kind==='create'&&write.event).map(write=>write.event!);if(actual.length)return {...result,reply:formatConfirmedPlan(actual,[],{now:input.now,timezone:input.timezone})+(result.postWriteWarning||''),dialogue:metadata()};}
    if(action.type==='analyze_schedule')return {...result,dialogue:metadata()};
    if(action.type==='conversation_reply'&&action.kind==='acknowledge')return {...result,reply:'好。',dialogue:metadata()};
    let todos=trace.todos||input.state.snapshot().seed_items||[],todoCoverage=trace.todoCoverage||'unavailable';
    if(!trace.todos&&input.seedStore){try{todos=await input.seedStore.list();todoCoverage='complete';}catch{todoCoverage='unavailable';}}
    // 讨论或总览附带了完整待办时，下一轮也使用这次回复的编号。
    const finish = (reply: string): CalendarAgentResponse => {
        if (input.presentation === 'wechat' && reply.includes('待办\n')) {
            const list = formatMobileTodoList(todos, input);
            if (list && reply.includes(list)) rememberMobileTodoList(input.state, todos, input);
        }
        return { ...result, reply, dialogue: metadata() };
    };
    let reminderJobs: WechatReminderJob[] | undefined;
    let reminderCoverage: 'complete' | 'unavailable' = 'unavailable';
    let reminderReadAt: string | undefined;
    // 提醒事实总在实际读取后标记完整，失败不把未知队列变成空数组。
    const refreshReminders = async () => {
        reminderJobs = undefined;
        reminderCoverage = 'unavailable';
        reminderReadAt = undefined;
        if (!input.wechatReminderStore) return;
        try {
            const jobs = await input.wechatReminderStore.list();
            if (Array.isArray(jobs)) {
                reminderJobs = jobs;
                reminderCoverage = 'complete';
                reminderReadAt = input.now || new Date().toISOString();
            }
        }
        catch {
            // 不完整的读取不会进入回复事实。
            reminderCoverage = 'unavailable';
        }
    };
    await refreshReminders();
    // 展示窗口只过滤本轮真实读到的事项，原始查询仍留在观察记录中。
    const build = () => {
        const queries = observed.queries();
        const answerIds = new Set(queries.filter(query => query.purpose === 'answer' && query.ok).flatMap(query => query.eventIds));
        const answerEvents = observed.facts().filter(event => answerIds.has(event.id));
        const read = trace.directRead;
        const exact = read ? answerEvents.filter(event => directReadMatches(event, read)) : answerEvents;
        const alternatives = read && !exact.length ? directNamedAlternatives(answerEvents, read) : [];
        const events = alternatives.length ? alternatives : exact;
        const visibleIds = new Set(events.map(event => event.id));
        const replyQueries = scopedReplyQueries(queries, read, visibleIds);
        const facts: DialogueReplyInput = {
            request: trace.imageSourceText || input.text, now: input.now, timezone: input.timezone || 'Asia/Shanghai',
            presentation: input.presentation, actionTypes: action.type === 'compose_turn' ? action.actions.map(item => item.type) : [action.type],
            operations, events, writes: observed.writes(), queries: replyQueries, todos,
            ...(input.presentation === 'wechat' || input.wechatReminderStore ? { reminderJobs, reminderCoverage, reminderReadAt } : {}),
            state: input.state.snapshot(), fallbackReply: result.reply, todoCoverage,
            secretaryContext: trace.secretaryContext, factsPartial: observed.partial(),
        };
        return { facts, alternatives };
    };
    const needsReasoning=action.type==='review_agenda'||action.type==='compose_turn'&&action.actions.some(action=>action.type==='review_agenda')||action.type==='conversation_reply'&&action.kind==='discuss';
    if (!needsReasoning) {
        const { facts } = build();
        return finish(action.type==='compose_turn' ? finishDialogueReply(facts,buildDialogueLayout(facts),[]) : renderDialogueFacts(facts));
    }
    const readOnlyDiscussion = action.type === 'conversation_reply' && action.kind === 'discuss' && !observed.writes().length && operations.every(op => op.type === 'conversation_reply' && !op.calendarChanged);
    const lastTurn = input.state.snapshot().conversation_context?.turns.at(-1);
    let initialQuery: EventQuery | undefined;
    let forwardQuery: EventQuery | undefined;
    let inheritedScope = false;
    // 讨论沿用当前明确的日期范围重新读取；历史本身不能证明今天仍然空闲。
    if (action.type === 'conversation_reply') {
        const discussion=input.state.snapshot().conversation_context?.discussion;
        const previousQuery=[...(input.state.snapshot().conversation_context?.turns||[])].reverse().flatMap(turn=>[...(turn.queries||[])].reverse()).find(query=>query.ok&&query.complete)?.query;
        initialQuery = action.query || (discussion?.range ? { range: discussion.range } : previousQuery);
        inheritedScope = !action.query;
        if (readOnlyDiscussion)
            forwardQuery = nextDiscussionWindow(initialQuery, lastTurn, input.text, input.now, input.timezone);
        const query = forwardQuery || initialQuery;
        if (query) {
            trace.readPurpose='answer';
            const read=await readForReply(observed,query);
            if (!hasCompleteCalendarList(read)) {
                const preserved=operations.filter(operation=>operation.type!=='conversation_reply').map(operation=>operation.reply);
                const warnings = operations.flatMap(operation => operation.warnings || []);
                return {...result,ok:false,reply:[...preserved,'这次未能完整读到日历，暂时不能判断那段时间的安排。',...warnings].filter(Boolean).join('\n'),dialogue:metadata()};
            }
            if (trace.directRead?.window && observed.partial())
                return { ...result, ok:false, reply:'这段时间的日历结果没核对全，暂时不能确认安排。', dialogue:metadata() };
            await refreshReminders();
        }
    }
    const render = () => trace.directRead?.kind === 'relatedDay'
        ? '我还没确认你说的是哪一天。告诉我日程名称或日期，我再帮你查当天的安排。'
        : renderDialogueFacts(build().facts);
    let reply = render();
    let extraReads = forwardQuery || (!readOnlyDiscussion && action.type === 'conversation_reply' && observed.queries().some(q => q.purpose === 'answer')) ? 1 : 0;
    for (let attempt = 0; attempt < DIALOGUE_LIMITS.maxReplyModelCalls; attempt++) {
        const { facts, alternatives } = build();
        if (alternatives.length > 1) {
            const choices = alternatives.slice(0, 3).map(event => event.start.slice(0, 16) + ' ' + event.title).join('\n');
            return { ...result, reply: '有几场名字相近，你指哪一场？\n' + choices, dialogue:metadata() };
        }
        let answer;
        try {
            answer = await input.decisionClient.replyToTurn(facts);
        }
        catch {
            return finish(reply);
        }
        if(!answer.ok)return finish(reply);
        if (answer.readRequest) {
            if (trace.directRead?.window) return {...result,reply,dialogue:metadata()};
            const query=normalizeDialogueQuery(answer.readRequest);
            if(!query||extraReads>=DIALOGUE_LIMITS.maxExtraReads||attempt+1>=DIALOGUE_LIMITS.maxReplyModelCalls)return {...result,reply,dialogue:metadata()};
            if (readOnlyDiscussion && !canSupplementDiscussion(query, initialQuery, observed.queries(), input.text, inheritedScope ? lastTurn : undefined, input.now, input.timezone))
                return {...result,reply,dialogue:metadata()};
            extraReads++;
            trace.readPurpose='answer';
            const read=await readForReply(observed,query);
            if(!hasCompleteCalendarList(read))return {...result,reply:reply+'\n这次未能完整读到补查的日历，暂时不能判断那段时间的安排。',dialogue:metadata()};
            await refreshReminders();
            reply = render();
            continue;
        }
        reply=answer.reply;
        break;
    }
    for(const warning of operations.flatMap(op=>op.warnings||[]))if(!reply.includes(warning))reply+=warning;
    return finish(reply);
}
