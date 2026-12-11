// 工具请求和恢复的日程动作共用原场次的查询条件。
import {minuteClock} from '../../../calendar-connectors/time.mjs';

// 时间、地点和顺序必须各自有效，不能丢掉无效的筛选条件后扩大匹配。
export function normalizeEventTargetSelection(value) {
    const selection = {};
    if (value.startTime !== undefined) {
        selection.startTime = minuteClock(value.startTime);
        if (!selection.startTime) return null;
    }
    if (value.location !== undefined) {
        if (typeof value.location !== 'string' || !value.location.trim() || value.location.length > 2000 || /[\u0000-\u001f\u007f]/.test(value.location))
            return null;
        selection.location = value.location.trim();
    }
    if (value.timeOrder !== undefined) {
        if (value.timeOrder !== 'earliest' && value.timeOrder !== 'latest')
            return null;
        selection.timeOrder = value.timeOrder;
    }
    return selection;
}
// 查询条件只表达用户选择；程序仍须读取实际日历，不能让模型指定供应商编号。
export function eventTargetParameters(allowContext = true) {
    const local = [{ type: 'object', required: ['kind'], properties: { kind: { const: 'last_event' } } }, { type: 'object', required: ['kind', 'itemNumber'], properties: { kind: { enum: ['briefing_item', 'recent_event_item'] }, itemNumber: { type: 'integer', minimum: 1 } } }];
    return { type: 'object', anyOf: [...local, ...(allowContext ? [{ type: 'object', required: ['kind', 'ref'], properties: { kind: { const: 'context_event' }, ref: { type: 'string' } } }] : []), { type: 'object', required: ['kind'], properties: { kind: { const: 'event_query' }, date: { type: 'string', format: 'date' }, range: { type: 'object', required: ['startDate', 'endDate'], properties: { startDate: { type: 'string', format: 'date' }, endDate: { type: 'string', format: 'date' } } }, title: { type: 'string' }, startTime: { type: 'string', format: 'time' }, timeWindow: { type: 'string', enum: ['morning', 'afternoon', 'evening'] }, location: { type: 'string', maxLength: 2000, description: '用户明确指出的地点，与日历实际地点规范化后精确匹配。' }, timeOrder: { type: 'string', enum: ['earliest', 'latest'], description: '在符合日期、标题、地点等条件的真实日程中选最早或最晚开始的一场；同时开始仍需选择。' } } }] };
}
