// 提醒任务编号随已核对事件引用一起迁移，原发送状态和旧编号映射共同保留。
import { buildWechatReminderJobs, DEFAULT_WECHAT_REMINDER_LEAD_MINUTES } from '../legacy/wechat-reminder/index.js';

const FIELDS = new Set(['jobId', 'eventId', 'title', 'start', 'location', 'leadMinutes', 'leadSource', 'dueAt', 'status', 'deliveryUncertain', 'recurringSeriesId', 'parentSeriesId', 'occurrenceStart', 'occurrenceExpired', 'lastError', 'lastAttemptAt']);

// 只认旧业务实际生成的标准任务编号，非标准记录继续留档等待交接核对。
export function mapReminderJobs(originalJobs, mappedJobs) {
  const mappings = [], reasons = [], ids = new Set();
  const jobs = mappedJobs.map((mapped, index) => {
    const original = originalJobs[index], path = `reminders.jobs[${index}]`;
    let next = { ...mapped };
    try {
      if (!original || typeof original !== 'object' || Array.isArray(original) || Object.keys(original).some(key => !FIELDS.has(key))) throw Error('未知任务字段');
      if (['eventId', 'title', 'start', 'dueAt'].some(key => typeof original[key] !== 'string' || !original[key].trim())) throw Error('任务字段缺失');
      if (original.location !== undefined && (typeof original.location !== 'string' || !original.location.trim() || [...original.location].length > 160)) throw Error('任务地点无效');
      if (['deliveryUncertain', 'occurrenceExpired'].some(key => original[key] !== undefined && typeof original[key] !== 'boolean')) throw Error('任务标记无效');
      if (['recurringSeriesId', 'parentSeriesId', 'occurrenceStart', 'lastError', 'lastAttemptAt'].some(key => original[key] !== undefined && (typeof original[key] !== 'string' || !original[key].trim()))) throw Error('任务事实无效');
      if (!['pending', 'sent', 'failed'].includes(original.status) || original.leadSource !== undefined && !['explicit', 'at_start'].includes(original.leadSource)) throw Error('任务状态无效');
      if (original.leadSource === undefined && original.leadMinutes !== DEFAULT_WECHAT_REMINDER_LEAD_MINUTES[0]) throw Error('旧默认提前量需要核对');
      const options = original.leadSource ? { leadSource: original.leadSource } : {};
      const expected = buildWechatReminderJobs({ id: original.eventId, title: original.title, start: original.start }, [original.leadMinutes], options);
      const changed = buildWechatReminderJobs({ id: mapped.eventId, title: mapped.title, start: mapped.start }, [mapped.leadMinutes], options);
      if (expected.length !== 1 || changed.length !== 1 || original.jobId !== expected[0].jobId || Date.parse(original.dueAt) !== Date.parse(expected[0].dueAt)) throw Error('任务编号或时刻不一致');
      next.jobId = changed[0].jobId;
      mappings.push({ originalId: original.jobId, id: next.jobId });
      if (ids.has(next.jobId)) throw Error('任务编号冲突');
      ids.add(next.jobId);
    } catch {
      reasons.push({ kind: 'reminder_job_requires_review', path });
    }
    return next;
  });
  return { jobs, mappings, reasons };
}
