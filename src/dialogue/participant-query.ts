// 日历回复区分邀请人、受邀名单和实际到场证据。
const READ_ACTIONS = new Set(['conversation_reply', 'list_events', 'review_agenda']);
const QUOTED = /“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"|(?<![\p{L}\p{N}])'[^'\n]+'(?![\p{L}\p{N}])/gu;
const CLAUSE_BREAK = /[。！？；;!?\n]+|(?:\.\s+|[,]?\s+(?:and|also)\s+)(?=(?:who|which|what|where|when|how|can|could|please)\b)|[，、,]\s*(?=(?:谁|哪些|哪几位|几点|何时|哪里|在哪|什么时候|时间|地点|地址|备注|主办人|组织者|受邀人|参会人员))|(?:顺便|另外|以及|还有)(?=(?:帮我|请|看看|查查|谁|哪些|几点|何时|哪里|在哪|什么时候|时间|地点|地址|备注|主办人|组织者))/giu;
const CONTEXT_ONLY = /^(?:(?:我)?(?:并)?(?:不是要|不是让你|不用|不需要|不要|不想)(?:再|直接)?(?:安排|处理|新建|创建|修改|取消|删除|更改)(?:任何|这个|这场|这些)?(?:日程|会议|活动|安排)|今天|明天|后天|昨天|本周|这周|下周|today|tomorrow|yesterday)$/iu;
const NOTE_QUESTION = /\b(?:(?:in|from|according to|per)\s+(?:the\s+)?(?:event |calendar )?(?:notes?|description)\b|(?:notes?|description)\s+(?:actually\s+)?(?:say|says|mention|mentions|list|lists|include|includes)\b|(?:read|show|summarize)\s+(?:me\s+)?(?:the\s+)?(?:event\s+)?(?:notes?|description)\b)|(?:备注|描述)(?:里|中|上|提到|写|列|记载|的内容)|(?:读|看|念)(?:一下)?(?:这场|这个)?(?:日程)?(?:的)?备注/iu;
const ATTENDANCE = /\b(?:who|which (?:people|participants))\s+(?:(?:actually|really)\s+)?(?:attended|came(?: to(?: the)? (?:event|meeting|call|workshop))?(?! up\b)|showed up|joined)\b|(?:谁|哪些人|哪几位)(?:实际|已经|真的|最后)?(?:到场|出席了|参加了)|(?:到场|实际出席)(?:的)?(?:人(?:员)?|名单)/iu;
const INVITER = /\bwho\s+(?:sent|issued)\s+(?:(?:me|us)\s+)?(?:(?:the|an?)\s+)?(?:(?:calendar|event|meeting)\s+)?(?:invite|invitation)\b|\bwho invited (?:me|us|you)\b|邀请人(?:是|有)?谁|谁(?:发了|发的|发出|发送)(?:这场|这个|了)?(?:日程|会议)?(?:的)?邀请|谁邀请(?:的|我|我们)/iu;
const ROSTER = /\bwho\s+(?:(?:is|are|was|were)\s+(?:(?:an?|the|one of the)\s+)?(?:invitees?|attendees?|participants?)|(?:(?:is|are|was|were|has been|have been|got)\s+)?invited|(?:is|are)\s+(?:coming|attending)|(?:will|is going to)\s+(?:come|attend)|(?:did|does|do)\b.{0,60}\binvite)\b|\b(?:which|what)\s+(?:invitees?|attendees?|participants?)\b|\b(?:show|list|check|get|see)\b.{0,45}\b(?:attendee|invitee|guest|participant)\s+(?:list|roster)\b|(?:受邀人|被邀请人|参会人(?:员)?)(?:有|是|都有|都是)?(?:谁|哪些|哪几[个位]?)|(?:参会|受邀|与会|邀请|出席|来宾)(?:的)?名单|谁(?:受邀|被邀请|被邀|会参加|来参加|要参加|会出席|将出席|参会|一起参加|收到(?:了|过)?.{0,36}邀请)|邀请了(?:谁|哪些人)|(?:查|看|列)(?:一下|下|看)?.{0,18}(?:参会人|受邀人)/iu;
// 标题和引用不参与判断，移除问句时使用它在原文的位置。
function clauses(request: string): Array<[original: string, visible: string]> {
    const visible = request.replace(QUOTED, match => ' '.repeat(match.length));
    const parts: Array<[string, string]> = [];
    let start = 0;
    for (const separator of visible.matchAll(CLAUSE_BREAK)) {
        const end = separator.index;
        parts.push([request.slice(start, end).trim(), visible.slice(start, end)]);
        start = end + separator[0].length;
    }
    parts.push([request.slice(start).trim(), visible.slice(start)]);
    return parts;
}
// 实际到场和受邀字段来源不同，每个问句只判断自己请求的证据。
function missingEvidence(sentence: string): string | undefined {
    const plain = sentence.normalize('NFKC');
    if (NOTE_QUESTION.test(plain))
        return;
    if (ATTENDANCE.test(plain))
        return '日历没有提供可核实的到场记录，我无法确认谁实际出席。';
    if (INVITER.test(plain))
        return '我还没读到是谁发出的邀请，暂时无法核实。';
    if (ROSTER.test(plain) || /(?:受邀者|被邀请者|参会者|与会者)(?:有|是|都有|都是)?(?:谁|哪些人|哪几位)|(?:查|看|列)(?:一下|下|看)?.{0,18}(?:受邀者|参会者|与会者)/u.test(plain))
        return '我还没读到这场日程的受邀或参会名单，暂时无法核实。';
}
// 保留同一句中其他可回答的日历问题。
function participantQuestions(request: string): { request: string; notice: string } | undefined {
    const remaining = [];
    const notices = new Set<string>();
    for (const [original, visible] of clauses(request)) {
        if (!original)
            continue;
        const notice = missingEvidence(visible);
        if (notice)
            notices.add(notice);
        else
            remaining.push(original);
    }
    // 日期和不写入的说明可以修饰另一问，单独出现时无需再调用回复模型。
    if (notices.size)
        return {
            request: remaining.some(part => !CONTEXT_ONLY.test(part)) ? remaining.join('\n') : '',
            notice: [...notices].join('\n'),
        };
}
// 只接手纯日历读取。写入回执、失败和待确认操作继续用对应业务回复。
export function participantLookup(input: {
    request: string;
    factsPartial?: boolean;
    actionTypes: readonly string[];
    writes: readonly unknown[];
    operations: ReadonlyArray<{ ok: boolean; calendarChanged?: boolean; type: string }>;
}) {
    if (typeof input.request !== 'string' || input.factsPartial || !input.actionTypes.length || !input.actionTypes.every(type => READ_ACTIONS.has(type)) ||
        input.writes.length || input.operations.some(op => !op.ok || op.calendarChanged || !READ_ACTIONS.has(op.type)))
        return;
    return participantQuestions(input.request);
}
// 即使模型误拒绝，明确只问名单时也能说明缺少可核实的来源。
export function participantOnlyNotice(request: string): string | undefined {
    const otherCommand = /\b(?:when|where|what time|how long)\b|(?:^|\band\s+(?:then\s+)?)(?:\s*(?:please|also|can you|could you)\s+)*\s*(?:create|add|move|cancel|delete|reschedule|send|copy|invite)\b|(?:几点|什么时候|在哪|哪里|多久|顺手|同时|再帮我|也帮我|新建|删除|取消|改期|复制)/iu;
    if (otherCommand.test(request.replace(QUOTED, ' ')))
        return;
    const lookup = participantQuestions(request);
    if (lookup && !lookup.request)
        return lookup.notice;
}
