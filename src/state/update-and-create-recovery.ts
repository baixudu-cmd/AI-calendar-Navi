// 修改并创建以真实事件引用和原动作保存续接资格。
import {normalizeDecision,type CalendarAction} from '../contract/index.js';
import {contextCandidate,type ContextEventCandidate} from './business-resolution.js';

export const UPDATE_CREATE_LIMITS = {pending:8,bytes:262144,itemBytes:131072};
export type UpdateAndCreateRecovery = {
  action:Extract<CalendarAction,{type:'update_and_create_events';updates:unknown}>;
  sourceText:string;
  targets:Array<ContextEventCandidate|null>;
  activeIndex?:number;
};

// 恢复只接受完整原动作和逐项绑定，损坏状态不得成为新的授权。
export function normalizeUpdateAndCreateRecovery(value:unknown):UpdateAndCreateRecovery|undefined {
  if(!value || typeof value !== 'object' || Array.isArray(value)) return;
  const {action,sourceText,targets:rawTargets,activeIndex} = value as Record<string,unknown>;
  const normalized = normalizeDecision(action);
  if(!normalized.ok || normalized.action.type !== 'update_and_create_events' || !('updates' in normalized.action) ||
     !normalized.action.updates || typeof sourceText !== 'string' || !sourceText.trim() || sourceText.length > 12000 ||
     !Array.isArray(rawTargets) || rawTargets.length !== normalized.action.updates.length) return;

  const targets:UpdateAndCreateRecovery['targets'] = [];
  for(const target of rawTargets){
    if(target === null){
      targets.push(null);
      continue;
    }
    if(!target || typeof target.date !== 'string' || typeof target.startTime !== 'string') return;
    const candidate = contextCandidate({
      id:target.eventId,title:target.title,start:target.date + ' ' + target.startTime,
      ...(target.endDate && target.endTime && {end:target.endDate + ' ' + target.endTime}),
      ...(target.location && {location:target.location}),
    },target.displayOrder || 1,target.active === true);
    if(!candidate || candidate.ref !== target.ref) return;
    targets.push(candidate);
  }
  if(activeIndex !== undefined && (typeof activeIndex !== 'number' || !Number.isSafeInteger(activeIndex) ||
    activeIndex < 0 || activeIndex >= normalized.action.updates.length + normalized.action.events.length)) return;
  const result = {action:normalized.action,sourceText,targets,...(activeIndex !== undefined && {activeIndex})};
  return Buffer.byteLength(JSON.stringify(result)) <= UPDATE_CREATE_LIMITS.itemBytes ? result : undefined;
}
