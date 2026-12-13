// 草案回复引用已保存字段，尊重暂缓补充；本模块不执行日历或推测缺项。
import type {ClarifyEventDraft} from '../contract/clarify-draft.js';
import type {ClarificationMode} from '../contract/clarification-mode.js';
import {businessQuestionForMissing} from '../business-scope/index.js';
import {naturalDateLabel,type CalendarEventFormatOptions} from './event-format.js';
import type { ReplyPresentation } from '../dialogue/reply-types.js';

// 将真实草案压成可核对的正文，未定钟点明确保留为未定时段。
export function formatClarification(input:{missing:string[];createDraft?:ClarifyEventDraft;responseMode?:ClarificationMode},options:CalendarEventFormatOptions & { presentation?: ReplyPresentation }={}):string{
  const draft=input.createDraft;
  if (input.responseMode !== 'hold' && input.responseMode !== 'review' && !input.missing.includes('confirmed')) {
    const onlyMissingStart = input.missing.length === 1 && input.missing[0] === 'startTime' && !draft?.startTime;
    if (draft?.title && onlyMissingStart) {
      const day = draft.date ? naturalDateLabel(draft.date, options) : '';
      const period = draft.preferredWindow ? { morning: '上午', afternoon: '下午', evening: '晚上' }[draft.preferredWindow] : '';
      const title = draft.title.replace(/\s+/gu, ' ').trim();
      if (options.presentation === 'wechat') return `「${title}」${day || period ? '定在' + day + period : '想定在'}几点？`;
      if (period) return `${day}${period}的“${title}”几点开始？`;
    }
    return businessQuestionForMissing(input.missing, { ...draft, ...options });
  }
  if(!draft?.title)return input.responseMode==='hold'?'好，先等你补充，暂不安排。':businessQuestionForMissing(input.missing, { ...draft, ...options });
  const details:string[]=[draft.title];
  if(draft.date)details.push(naturalDateLabel(draft.date,options));
  if(!draft.startTime&&!draft.unqualifiedStartTime&&draft.preferredWindow)details.push({morning:'上午',afternoon:'下午',evening:'晚上'}[draft.preferredWindow]);
  if(draft.startTime)details.push(draft.startTime+(draft.endTime?'—'+(draft.endDate&&draft.endDate!==draft.date?naturalDateLabel(draft.endDate,options)+' ':'')+draft.endTime:''));
  else if(draft.unqualifiedStartTime)details.push(draft.unqualifiedStartTime+'（时段未定）');
  if(draft.durationMinutes!==undefined&&!draft.endTime)details.push(draft.durationMinutes+'分钟');
  if(draft.location)details.push(draft.location);
  if(draft.notes)details.push('备注：'+draft.notes);
  const lead = options.presentation === 'wechat'
    ? (input.responseMode === 'hold' ? '我先记着：' : '我先整理成这样：')
    : (input.responseMode === 'hold' ? '先留着这个安排：' : '目前的草案是：');
  const missing=input.missing.filter(field=>field!=='confirmed');
  const labels:Record<string,string>={date:'日期',startTime:'开始时间',endTime:'结束时间',timePeriod:'时段',title:'事项'};
  const unresolved=missing.map(field=>labels[field]).filter(Boolean);
  const tail=unresolved.length?unresolved.join('、')+(input.responseMode==='hold'?'等你定好再补，暂未写入日历。':'还没定，暂未写入日历。'):input.responseMode==='ask'||input.responseMode===undefined?'确认后再写入日历。':'暂未写入日历。';
  return lead+details.join('，')+'。\n'+tail;
}
