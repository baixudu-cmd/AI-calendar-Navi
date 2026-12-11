import { normalizeDurationTool } from '../contract/duration-tool.js';
// 用户要求按条件选场改期时，会话保存原条件；后续泛指或要求重查不能降级成任意一场。
const explicitEdit = /^(?:(?:请|麻烦你?|帮我)\s*)*(?:把|将|修改|调整|改期)|^(?:(?:please|can you|could you|would you)\s+)*(?:move|shift|change|reschedule|postpone|delay|advance)\s/iu;
const referent = /^(?:it|that (?:one|event|meeting)|meeting|event|conference|那(?:个|场|次)|会议|日程|安排|那场会)$/iu;
const namedNew = /^(?:(?:请|麻烦你?|帮我)\s*)*(?:新建|新增|添加|记录|安排)|^(?:(?:please|can you)\s+)*(?:add|create|schedule|book)\s/iu;
const clear = /^(?:算了|不用改了|先不改了|取消这次(?:改期|调整)|never mind|forget (?:it|that)|cancel (?:this|the) (?:change|rescheduling))[。.!！]?$/iu;
const read = new Set(['list_events','review_agenda','conversation_reply','analyze_schedule','daily_briefing']);
const explicitRead = /(?:今天|明天|周[一二三四五六日天]|星期|下周|本周|日历|日程).*(?:什么|安排|有空|还有|几点)|\b(?:what|which|when|where)\b.*\b(?:today|tomorrow|on (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/iu;

// 这份状态只保留用户原话和当时的业务时钟，不能保存模型给出的日程编号或写入参数。
export function validDurationHold(value) {
    if (!value || typeof value.text!=='string' || !value.text || value.text.length>2000 ||
        typeof value.now!=='string' || !Number.isFinite(Date.parse(value.now)) || typeof value.timezone!=='string' || value.timezone.length>100) return;
    const selector=value.selector && normalizeDurationTool(value.selector);
    return {text:value.text,now:value.now,timezone:value.timezone,...(selector&&{selector})};
}

// 必须由新交代中的明确名称解除未核实的筛选条件；“让你自己查”沿用原提问。
export function durationContinuation(hold,text,action) {
    if (!hold) return;
    if (clear.test(text.trim())) return {dismiss:true};
    const title = action?.target?.kind==='event_query' && action.target.title;
    if (action?.type==='update_event' && title && explicitEdit.test(text) && !referent.test(title) && text.toLowerCase().includes(title.toLowerCase()))
        return {independent:true};
    if (action?.type==='create_event' && namedNew.test(text) && text.includes(action.event?.title)) return {independent:true};
    if (read.has(action?.type) && explicitRead.test(text)) return {read:true};
    return {repeat:true};
}
