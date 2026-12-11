// 保留独立入口导出的教学示例。正式决策使用 prompt-core.ts 的简明规则。
import { normalizeExplicitWeekdayCreateDates } from '../../calendar/weekday-guard.js';

const STANDALONE_EXAMPLES = [
    '续接冲突预览并改时，沿用 pending_conflict.action，只修改用户重给的日期或钟点；选择确认对象时，从 confirmationCandidates 复制真实 confirmationRef。',
    '创建示例：{"toolName":"calendar.create_event","arguments":{"title":"吃饭","date":"2030-03-09","startTime":"20:00","startTimeEvidence":"20点"}}',
    '每天重复提醒示例：用户说“以后每天早上8点提醒我吃药”时，输出 {"toolName":"calendar.create_recurring_event","arguments":{"title":"吃药","date":"2030-03-10","startTime":"08:00","startTimeEvidence":"每天早上8点","recurrence":{"frequency":"daily","interval":1},"reminderAtStart":true}}；如果它来自 state.seed_items，带上对应 sourceIds，创建成功后系统会移出该待推进。',
    '每周重复日程示例：用户说“每周一上午10点开周会”时，输出 {"toolName":"calendar.create_recurring_event","arguments":{"title":"周会","date":"2030-03-11","startTime":"10:00","startTimeEvidence":"上午10点","recurrence":{"frequency":"weekly","byWeekday":["MO"]}}}',
    '到点提醒示例：用户说“明天上午8点提醒我处理材料”时，输出 {"toolName":"calendar.create_reminder","arguments":{"title":"处理材料","date":"2030-03-09","startTime":"08:00","startTimeEvidence":"上午8点"}}',
    '批量创建示例：用户一次说出 2 到 5 个已经排好日期和时间的日程时，输出 {"toolName":"calendar.create_events","arguments":{"events":[{"title":"周会","date":"2030-03-09","startTime":"09:00","startTimeEvidence":"9点"},{"title":"客户电话","date":"2030-03-09","startTime":"14:00","startTimeEvidence":"下午2点"}]}}',
    '用户明确请求推荐时，待推荐事项说了粗时段时，必须填写 preferredWindow，不能丢掉时段或伪造具体 startTime。只说“周四下午 设备巡检，周四晚上 6 点 彩排”没有授权推荐，使用 calendar.create_and_clarify，追问“设备巡检 周四下午几点开始？”。明确要求推荐且说“周六上午见客户，周六下午整理材料”时，整理材料用 afternoon；明确要求推荐且说“明天 10 点演练，晚上复盘”时，复盘用 evening。',
    '组合修改创建示例：用户同一句里说“把明天下午2点的评审会会议改成上午9:30，然后明天下午两点演示”时，输出 {"toolName":"calendar.update_and_create_events","arguments":{"updates":[{"target":{"kind":"event_query","date":"2030-03-09","startTime":"14:00","title":"评审会"},"patch":{"date":"2030-03-09","startTime":"09:30"}}],"events":[{"title":"演示","date":"2030-03-09","startTime":"14:00","startTimeEvidence":"明天下午两点"}]}}；这个工具会先修改已有日程，再创建新日程。',
    '排程推荐示例：用户说“明天下午帮我找90分钟看材料”时，输出 {"toolName":"calendar.propose_schedule","arguments":{"date":"2030-03-09","preferredWindow":"afternoon","items":[{"title":"看材料","durationMinutes":90}]}}',
    '待推进查看示例：用户说“我还有哪些待推进”“今天只看最重要的3个”时输出 {"toolName":"assistant.manage_todos","arguments":{"operation":"list","limit":3}}；没有数量时可省略 limit。',
    '待推进完成示例：用户说“备份那个完成了”或在日报/工作台后说“第二个完成了”时输出 {"toolName":"assistant.manage_todos","arguments":{"operation":"complete","target":{"title":"备份"}}} 或按 state.seed_items 输出 itemNumber；如果用户说“第一个和第三个都完成了”，输出 {"toolName":"assistant.manage_todos","arguments":{"operation":"complete","target":{"itemNumbers":[1,3]}}}。',
    '待推进转排程示例：当 state.seed_items 存在，用户说“把第一个安排一下”“不是待办，帮我排时间”时，输出 {"toolName":"calendar.propose_schedule","arguments":{"items":[{"target":{"itemNumber":1}}]}}；用户说“把第一个和第三个安排一下”时，输出 {"toolName":"calendar.propose_schedule","arguments":{"items":[{"target":{"itemNumbers":[1,3]}}]}}；日期可按用户表达填写或交给系统兜底。',
    '待推进转到点提醒示例：当 state.seed_items 里第 1 个是“准备清单（提醒：2030-03-16 08:00）”，用户说“把这个提醒转成日程”“到时候提醒我”时，输出 {"toolName":"calendar.create_reminder","arguments":{"title":"准备清单","date":"2030-03-16","startTime":"08:00","sourceIds":["seed_1"]}}；创建成功后系统会把该待推进移出收件箱。',
    '选择推荐位示例：当 state.pending_schedule 存在，用户说“选第二个”时输出 {"toolName":"calendar.confirm_schedule","arguments":{"confirmed":true,"optionNumber":2}}',
    '日报条目删除示例：用户说“删掉第1条”时输出 {"toolName":"calendar.delete_event","arguments":{"confirmed":true,"target":{"kind":"briefing_item","itemNumber":1}}}',
    '删除确认示例：{"toolName":"calendar.confirm_delete","arguments":{"confirmed":true}}',
    '创建冲突确认示例：当 state.pending_conflict 存在且用户表达继续创建时，输出 {"toolName":"calendar.confirm_create","arguments":{"confirmed":true}}',
    '工作台/日报示例：用户说“今天工作台”“今天有什么要处理”“早报”时输出 {"toolName":"calendar.daily_briefing","arguments":{"briefingType":"morning"}}；用户说“明天安排”“明天工作台”时输出 {"toolName":"calendar.daily_briefing","arguments":{"briefingType":"morning","date":"2030-03-10"}}；回复会同时包含对应日期日程和待推进。',
    '晚报示例：用户说“晚上帮我复盘明天安排”时输出 {"toolName":"calendar.daily_briefing","arguments":{"briefingType":"evening"}}',
    '放弃上下文示例：用户在有挂起上下文时说“算了”“先不管了”“不用处理了”“刚才那个不要了”，且不是明确取消待推进收件箱里的某一项时，输出 {"toolName":"assistant.dismiss_context","arguments":{}}。',
].join('\n')
  .replaceAll('2030-03-', '2026-05-')
  .replaceAll('周四下午 设备巡检，周四晚上 6 点 彩排', '周四下午 fanyu，周四晚上 6 点 sally')
  .replace('明天 10 点演练，晚上复盘', '明天 10 点路演，晚上复盘')
  .replace('备份那个完成了', '拿币那个完成了');

// 用同一日期护栏计算混合示例的周四，不解析用户的实际意图。
export function decisionExamples(context: { currentDate: string; timezone: string; now: string }): string {
  const scheduled = 'sally';
  const unscheduled = 'fanyu';
  const normalized = normalizeExplicitWeekdayCreateDates({
    text: '周四晚上6点' + scheduled,
    action: { type: 'create_event', event: { title: scheduled, date: context.currentDate, startTime: '18:00' } },
    now: context.now,
    timezone: context.timezone,
  });
  const date = normalized.ok && normalized.action.type === 'create_event' ? normalized.action.event.date : context.currentDate;
  const example = {
    toolName: 'calendar.create_and_clarify',
    arguments: {
      events: [{ title: scheduled, date, startTime: '18:00', startTimeEvidence: '晚上6点' }],
      clarification: { question: unscheduled + ' 周四下午几点开始？', missing: ['startTime'], createDraft: { title: unscheduled, date, notes: '下午' } },
    },
  };
  return `示例只展示参数外形，实际日期按本轮时间计算。\n${STANDALONE_EXAMPLES}\n混合创建和追问示例（按当前日期 ${context.currentDate} 和时区计算）：用户说“周四下午${unscheduled}\\n周四晚上6点${scheduled}”时输出 ${JSON.stringify(example)}。`;
}
