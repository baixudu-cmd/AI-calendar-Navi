// 区分日程筛选条件和改期要求。只消去服务端本来就会保证的动作约束。
import {shiftFromSource,shiftSign} from './update-shift-source.js';
const scope = /^(?:(?:其[余他]|其它|别的|剩下的)(?:的)?(?:会(?:议)?|行程|活动|安排|日程|场次|事项)?(?:一律|都|也)?(?:照[常旧]|别(?:改动?|动|调整)|不要(?:改动?|动|调整)|不(?:改动?|动|变|调整)|保持(?:原样|不变))|只(?:要|需)?(?:改|动|调整|挪|移动)(?:这|那)(?:一)?(?:场|次|个|项)(?:会议|会|日程|安排)?)$/u;
const duration = /^(?:(?:保持|保留|维持|按照?|照|沿用|用)?(?:原(?:来|有|先)?的?)?(?:会议)?(?:时长|持续时间|长度)(?:保持)?(?:不变|照旧|一样|来|不改|别改|不调整|跟原来一样)?|(?:仍然?|还是|照常|继续)(?:开|用|占用)?(?:原来|原先|之前)(?:那么|一样)(?:久|长))$/u;
const unchanged = /^(?:leave (?:all )?(?:the )?other (?:events|meetings|appointments) (?:alone|unchanged)|(?:keep|retain|preserve|maintain)(?:ing)? (?:its |the )?(?:original |same )?(?:duration|length)(?: unchanged)?)$/iu;
const separators=/[，,。.;；!！?？\n]/u;
const softEnd=/(?:就好|就行|即可|一下|吧|哦|哈|吗|呢|呀|啊)$/u;

// 只识别末尾独立的展示要求。人员、地点和任何修饰字段的条件都留给原筛选器。
const fieldRequest=/^(?:请|麻烦你?)?(?:顺便|另外|再|也)?(?:只(?:要|用|需)?|我只想)?(?:看|说(?:一下|下)?|报(?:一下|下)?|列出|告诉我|给我|我想知道|想知道)?(?:它|那场|这场)?(?:的)?(会名|(?:会议|日程)?(?:名称|标题|名字)|(?:开始|结束|散会)(?:时间|时刻)|(?:几[点时]|什么时候)(?:开(?:始|会)?|结束|散(?:会)?)|(?:总共|一共)?(?:开|持续)?多久|时长)$/u;
export function displayRequest(source: string) {
    const text=source.trim().replace(/[。.!！?？]+$/u,'');
    const clause=text.split(separators).at(-1);
    if (!clause || clause===text) return;
    const match=fieldRequest.exec(clause.trim().replace(softEnd,''));
    if (!match) return;
    return {
        clause:clause.trim(),
        titleOnly:/只/u.test(clause) && /名|标题/u.test(match[1]),
        subject:text.slice(0,-clause.length-1).trim(),
    };
}

// 整场平移必须同时改变两个端点。单独提及开始或结束时，让用户明确变更范围。
const bothEnds=/(?:起止|开始(?:时间|时刻)?(?:和|与|及|、)结束|开场(?:和|与|及|、)散场)(?:时间|时刻)?(?:都|也)?(?:一起|同时|同步|一并)?$/u;
export function wholeEventSubject(prefix: string,endFollows=false) {
    let base=prefix.trim().replace(/(?:整体|整场|整个|一并|一起|同步|统一)(?:都)?$/u,'').trim().replace(bothEnds,'').trim();
    if (endFollows && !/(?:只|仅|单独|光)(?:把|将|改|调)?(?:开始|开场|起始)/u.test(base))
        base=base.replace(/(?:开始|开场|起始)(?:时间|时刻|点)?$/u,'').trim();
    if (/(?:开始|结束|散会|开场|散场|起始|截止|开头|结尾)(?:时间|时刻|点)?(?:都|也|只|要|需要|一起|同时|同步|一并|先|稍微|再|请|帮我|麻烦你?|给我|想|请你|一下|大概|稍稍|就|就把|整体|整场|往|向|[\s,]){0,6}$/u.test(base) ||
        /(?:开始|结束|散会|开场|散场|起始|截止)(?:时间|时刻|点)/u.test(base) ||
        /(?:别|不|先别|暂缓|暂停|取消|无需|禁止|放弃)(?:再|把|将)?$/u.test(base) ||
        /\b(?:start|end|finish)(?:ing)?(?: time)?(?: by| to)?$/iu.test(base)) return;
    return base;
}

// 用户若指定结束如何跟随，保留方向和幅度，到选中场次后再对照实际起止时间。
export function endMovement(source: string): { sign: -1 | 0 | 1; minutes?: number } | undefined {
    const part=source.trim().replace(/[。.!！?？]+$/u,'').replace(softEnd,'').trim();
    const hit=/^(?:(?:开始|开场)(?:时间|时刻)?(?:和|与|及|、))?(?:结束|散会|散场|结束点)(?:时间|时刻)?(?:也|都)?(一起|跟着|相应|同步|一并|同时|随之)?\s*(.+)$/u.exec(part);
    if (!hit) return;
    if (hit[1] && /^(?:挪动?|移动?|调整|变动|平移|推)$/u.test(hit[2])) return {sign:0};
    const minutes=shiftFromSource(hit[2]);
    if (minutes !== undefined && Number.isInteger(minutes)) return {sign:minutes < 0 ? -1 : 1,minutes};
    const sign=shiftSign(hit[2]);
    if (sign) return {sign};
}

// 从末尾逐句读取保留要求，未识别的限定条件仍由完整的原句校验处理。
export function endConstraints(source: string) {
    const parts=source.normalize('NFKC').trim().replace(/[。.!！?？]+$/u,'').split(separators);
    const constraints=[];
    while (parts.length>1) {
        const part = parts.pop();
        if (part === undefined) break;
        const end = endMovement(part);
        if (end) constraints.push(end);
        else if (!unchangedClause(part)) break;
    }
    return constraints;
}

// “时长”本身没说明要保留还是修改，只有明确说沿用原时长才可跳过。
export function unchangedClause(source: string) {
    const part=source.trim().replace(/[。.!！?？]+$/u,'').replace(softEnd,'').trim();
    if (/^(?:开|用|持续)多久(?:照旧|不变|和原来一样)$/u.test(part)) return true;
    return scope.test(part) || unchanged.test(part) ||
        (duration.test(part) && /保持|保留|维持|沿用|原|仍|还是|继续|不变|照旧|别改|不改|不调整|一起|跟着|相应|同步/u.test(part));
}

// 只从末尾取出完整的保留指令，原文里若还有其他要求，改期解析必须单独核对。
export function durationActionSource(source: string) {
    let text=source.trim().replace(/[。.!！?？]+$/u,'').trim();
    const parts=text.split(separators);
    while (parts.length>1 && (unchangedClause(parts[parts.length - 1]) || endMovement(parts[parts.length - 1]))) {
        text = text.slice(0, -(parts[parts.length - 1].length + 1)).trim();
        parts.pop();
    }
    return text.replace(softEnd,'').trim();
}

// 时长排序以明确类型为准。没有分类的标题先排除常见的非会议词和独立活动，再看会议标记。
const social=/(?:聚会|约会|宴会|酒会|派对|舞会|晚会|音乐会|演唱会|运动会|庙会|展览会|游园会|庚会|联欢会|灯会)$/u;
const unclear=/(?:社会|机会|体会|学会|协会|委员会|误会|理事会|教会|领会|大会章程|公会|不会|可能会|将会|工会|基金会)$/u;
const individual=/^(?:(?:我)?(?:自己|独自|独立|一个人|个人|单独)(?:去|在.{1,16}?)?(?:写|画|整理|清点|归档|做|读|学习|看|练|复习|跑|散步|休息|编辑|准备|核对|赶|编写|修改|撰写|完成|设计|处理|盘点)|(?:在.{1,16})?(?:写|撰写|编写|修改)(?:.{0,12})(?:稿|报告|文章|文档|论文|日记)|(?:顺路|顺便|下班后|去|回家|出门)?(?:拿|取|领|寄|买|归还)(?!得|消|证|胜|舍|决|材|经|样|名|导|先|用|款|回执会议).+|陪.{1,10}(?:练|骑|跑|游泳|散步|运动|体检|就诊|看病|上课).+)/u;
const meetingName = /会议|例会|早会|晨会|周会|开会|碰头|评审|复盘|研讨|讨论|同步会|对齐会|[\p{L}\p{N}]{2,}会(?:[（(][^()（）]*[）)])?$|\b(?:meeting|stand[- ]?up|conference call|team sync|briefing|retrospective|design review|project review)\b/iu;
const nonMeeting = /午饭|午餐|晚餐|吃饭|健身|锻炼|通勤|航班|写作|专注|休假|\b(?:lunch|dinner|breakfast|focus|gym|flight|commute|vacation)\b/iu;

// 标题只能辅助缺少类型的记录，不能替换来源提供的分类。
export function durationTitleKind(title: string): "personal" | "meeting" | undefined {
    const text=title.normalize('NFKC').trim();
    if (social.test(text)) return 'personal';
    if (unclear.test(text)) return;
    if (/(?:会议?|会后|会前)(?:纪要|资料|材料|记录|总结|准备|整理|议程|邀请函|方案|文档)(?:整理|准备|撰写|校对|归档)?$/u.test(text)) return 'personal';
    if (meetingName.test(text)) return 'meeting';
    if (nonMeeting.test(text) || individual.test(text)) return 'personal';
}

// 放弃的是参会人筛选，不能把简单的催办、否定或重复询问解释成重新授权。
const personTerm=/(?:参会(?:者|人(?:员)?)?|参加(?:者|人(?:员)?)|与会(?:者|人(?:员)?)|出席(?:者|人(?:员)?)|人员|人名|名单|同事|跟谁|和谁|谁参加|谁来)/u;
// 词表每次只前进一个最长匹配，不能在长消息的重叠词之间反复回溯。
function stripWords(text: string, words: readonly string[]): string {
    let index=0;
    while (index<text.length) {
        const token=words.find(word=>text.startsWith(word,index));
        if (!token) break;
        index+=token.length;
        while (text[index]===' ') index++;
    }
    return text.slice(index);
}
const words = (source: string) => source.split(' ').sort((a,b)=>b.length-a.length);
const revokeWords=words('这次 先 我 你 现在 刚才 之前 那 就 再 也 都 要 是 谁 按 同 跟 和 与 在 开 来 说的 那条 那个 这个 这条 这一条 这一项 的 关于 对 哪些人 是否 有没有 是不是 同事 关系 身份 人员 人名 名单 参会 参会人 参会者 参会人员 与会人 与会者 与会人员 出席 出席人 出席者 出席人员 参加 参加人 参加者 参加人员 参与 条件 限制 筛选 要求 范围 限定 不用 不要 不再 不必 不管 不限 不限制 不限定 不看 不要求 不考虑 不筛 不管 看 核实 核对 管 查 纠结 区分 考虑 筛 去掉 取消 放弃 忽略 撤掉 算了 都算 无所谓 也行 都可以 都行 了 啦 吧');
const revokeVerb=/(?:去掉|取消|放弃|忽略|撤掉|算了|不管|不限|不看|不筛|不要求|不考虑|无所谓|(?:不用|不要|不再|不必)(?:再)?(?:按|看|核实|核对|管|查|纠结|区分|考虑|筛|限定|限制|要求|是|有|和|跟|与|了|$))/u;
const checkWords=words('这次 就 去 先 请 麻烦 麻烦你 帮我 你 自己 再 直接 先去 日历里 看 查 核对 核实 一下 下 看看 一遍 吧 就行 就好 就可以了');
const nameWords=words('那 还是 直接 改成 现在 就 只 请 麻烦 麻烦你 帮我 你 先 再 把 将 给 查一下 查下 找一下 选 选中 叫做 叫 名称为 名字是 标题是 标题为 名为 那场 这场');

// 用户另外说“自己查一下”只要求重新读取日历，其他附加指令仍需核实。
export function replacementInstruction(text: string) {
    const parts=text.normalize('NFKC').toLowerCase().trim().split(/[,;。.!！\n]/u).map(s=>s.trim()).filter(Boolean);
    if (!parts.some(part=>personTerm.test(part) && revokeVerb.test(part))) return;
    const kept=[];
    let dropped=false;
    for(const part of parts){
        if (personTerm.test(part) && revokeVerb.test(part) && !stripWords(part,revokeWords) &&
            !/(?:不|别)(?:要|用|必|再)?(?:去掉|取消|放弃|忽略|撤掉)|不能|不可以/u.test(part)) {
            dropped=true;
            continue;
        }
        if (!stripWords(part,checkWords) && /查|看|核实|核对/u.test(part)) continue;
        kept.push(part);
    }
    return {instruction:dropped && kept.length===1 ? kept[0] : undefined};
}

// 整个名称短语必须来自用户。模型可以辅助识别标点，不能自选一个相似标题。
export function exactReplacementName(subject: string) {
    const name=stripWords(subject.trim(),nameWords)
        .replace(/(?:这|那)(?:一)?场(?:会(?:议)?)?$/u,'').trim();
    const quoted=/^(?:"([^"]+)"|“([^”]+)”|「([^」]+)」)$/u.exec(name);
    const value = (quoted ? quoted.slice(1).find(Boolean) ?? '' : name).trim();
    if (value.length<2 || value.length>160 || /[?？]|^(?:会议|活动|日程|安排|它|那一场|这一场|meeting|event|that one|that meeting)$/iu.test(value) ||
        !quoted && (!/^[\p{L}\p{N}][\p{L}\p{N} '&_\-]+$/u.test(value) || /其他|最长|最短|另外|除外|不含|取消|如果|别改|不改/u.test(value))) return;
    return value;
}
