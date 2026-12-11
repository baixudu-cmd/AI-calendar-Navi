import { businessQuestionForMissing } from '../business-scope/index.js';
import { naturalDateLabel } from './event-format.js';
// 将真实草案压成可核对的正文，未定钟点明确保留为未定时段。
export function formatClarification(input, options = {}) {
    const draft = input.createDraft;
    if (input.responseMode !== 'hold' && input.responseMode !== 'review' && !input.missing.includes('confirmed')) {
        if (draft?.preferredWindow && draft.title && input.missing.length === 1 && input.missing[0] === 'startTime')
            return (draft.date ? naturalDateLabel(draft.date, options) : '') + { morning: '上午', afternoon: '下午', evening: '晚上' }[draft.preferredWindow] + '的“' + draft.title + '”几点开始？';
        return businessQuestionForMissing(input.missing, { ...draft, ...options });
    }
    if (!draft?.title)
        return input.responseMode === 'hold' ? '好，先等你补充，暂不安排。' : businessQuestionForMissing(input.missing);
    const details = [draft.title];
    if (draft.date)
        details.push(naturalDateLabel(draft.date, options));
    if (!draft.startTime && draft.preferredWindow)
        details.push({ morning: '上午', afternoon: '下午', evening: '晚上' }[draft.preferredWindow]);
    if (draft.startTime)
        details.push(draft.startTime + (draft.endTime ? '—' + (draft.endDate && draft.endDate !== draft.date ? naturalDateLabel(draft.endDate, options) + ' ' : '') + draft.endTime : ''));
    else if (draft.unqualifiedStartTime)
        details.push(draft.unqualifiedStartTime + '（上午或下午未定）');
    if (draft.durationMinutes !== undefined && !draft.endTime)
        details.push(draft.durationMinutes + '分钟');
    if (draft.location)
        details.push(draft.location);
    if (draft.notes)
        details.push('备注：' + draft.notes);
    const lead = input.responseMode === 'hold' ? '我先记着：' : '我先整理成这样：';
    const missing = input.missing.filter(field => field !== 'confirmed');
    const labels = { date: '日期', startTime: '开始时间', endTime: '结束时间', timePeriod: '上午或下午', title: '事项' };
    const unresolved = missing.map(field => labels[field]).filter(Boolean);
    const tail = unresolved.length ? unresolved.join('、') + (input.responseMode === 'hold' ? '等你定好再补，暂未写入日历。' : '还没定，暂未写入日历。') : input.responseMode === 'ask' || input.responseMode === undefined ? '确认后再写入日历。' : '暂未写入日历。';
    return lead + details.join('，') + '。\n' + tail;
}
