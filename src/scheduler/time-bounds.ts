// 排程共用的每日起止边界：模型提供结构化限制，推荐、持久化和确认共同核对。
export type ScheduleTimeBounds={preferredStartTime?:string;preferredEndTime?:string|null};
// 省略沿用已有上限，null明确解除；实际保存和执行只保留有效时刻。
export function normalizeTimeBounds(raw:unknown,allowClear=false):ScheduleTimeBounds|null{
 if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
 const value=raw as Record<string,unknown>,out:ScheduleTimeBounds={};
 for(const key of ['preferredStartTime','preferredEndTime'] as const){const v=value[key];if(v===undefined)continue;if(key==='preferredEndTime'&&v===null&&allowClear){out.preferredEndTime=null;continue;}if(typeof v!=='string'||!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v))return null;out[key]=v;}
 if(out.preferredStartTime&&out.preferredEndTime&&out.preferredEndTime<=out.preferredStartTime)return null;
 return out;
}
// 候选的整个区间必须留在用户指定的每日窗口，跨日不能绕过当天上限。
export function withinTimeBounds(start:string,end:string|undefined,bounds:ScheduleTimeBounds,crossDay=false):boolean{
 return (!bounds.preferredStartTime||start>=bounds.preferredStartTime)&&(!bounds.preferredEndTime||!crossDay&&!!end&&end>start&&end<=bounds.preferredEndTime);
}
