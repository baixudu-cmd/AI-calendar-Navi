// 微信决策模型只提交比较方法和原话中的筛选条件，不能提交日程编号或排名结果。
const choice = (...values)=>({type:'string',enum:values});
const phrase = {type:'string',minLength:1,maxLength:200};
export const durationParameters = {
    type:'object',additionalProperties:false,
    required:['order','category','operation','orderText'],
    properties:{
        order:choice('longest','shortest'),category:choice('meeting','appointment','all'),
        operation:choice('read','shift','reschedule'),
        orderText:{...phrase,description:'原文中表达时长最多或最少的词组。'},
        dayText:{...phrase,description:'原文的日期或整周。如有起止范围，填开始日期，结束填 throughText。'},
        throughText:phrase,period:choice('morning','afternoon','evening'),
        participant:{...phrase,description:'限定的人名或关系词，照录原话，不猜名单。'},
        location:phrase,titleContains:phrase,
        extraConstraint:{...phrase,description:'有其他约束且以上字段无法完整保留时，照录该条件。'},
        changeText:{...phrase,description:'明确要求移动时，照录包含方向与数量或新钟点的分句；不要推测。'},
        newTime:{type:'string',pattern:'^(?:[01]\\d|2[0-3]):[0-5]\\d$'}
    }
};
// 服务端和模型工具沿用相同的严格合同，非法参数不得转换成更宽的查询。
export function normalizeDurationTool(value) {
    if (!value || typeof value!=='object' || Array.isArray(value)) return;
    const properties=durationParameters.properties;
    for (const [key,item] of Object.entries(value)) {
        if (!Object.hasOwn(properties,key) || typeof item!=='string' || !item.trim() || item.length>200 || /[\x00-\x1f]/u.test(item)) return;
        const rule=properties[key];
        if (rule.enum && !rule.enum.includes(item) || rule.pattern && !new RegExp(rule.pattern).test(item)) return;
    }
    if (!durationParameters.required.every(key=>Object.hasOwn(value,key)) || value.throughText&&!value.dayText ||
        (value.operation==='read' && (value.changeText||value.newTime)) || (value.operation!=='read'&&!value.changeText) ||
        (value.operation==='reschedule'&&!value.newTime) || (value.operation==='shift'&&value.newTime)) return;
    return {...value};
}
// 这里只决定是否优先出示比较工具。执行器另外核对原文、范围、权限和实际日历。
export function likelyDuration(text) {
    const source = text.normalize('NFKC').replace(/“[^”]*”|「[^」]*」|"[^"]*"/gu,' ');
    return /(?:最长|最短|最久|最耗时|最费时|最占时间|[花占耗用].{0,8}(?:最多|最少)|\b(?:longest|shortest|(?:most|least) (?:time|time.consuming))\b)/iu.test(source);
}
