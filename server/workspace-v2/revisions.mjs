// 草案续改只继承明确引用的原事项，替换成功后旧凭据失效，不修改真实日历。
import { instant } from '../calendar-connectors/time.mjs';

// 未提供的新字段沿用原草案；只改开始时间时保留原时长，不重新猜一小时。
export function revisedProposal(input, activeDrafts, timezone) {
  if (!input?.replacesDraftId) return { ok: true, event: input, assumptions: [] };
  const previous = activeDrafts.find(item => item.id === input.replacesDraftId);
  if (!previous || previous.kind !== 'event' || previous.status !== 'draft' || !previous.event) return { ok: false, reply: '这份草案已经确认、替换或结果未确认，请先同步核对再修改。' };
  if (input.calendarId && input.calendarId !== previous.calendarId) return { ok: false, reply: '修改草案时不能暗中更换目标日历，请单独选择并重新预览。' };
  const { replacesDraftId, ...patch } = input;
  const event = { ...previous.event, ...patch, calendarId: previous.calendarId }, assumptions = [];
  if (patch.start !== undefined && patch.end === undefined) {
    try {
      const duration = instant(previous.event.end, previous.event.timezone || timezone) - instant(previous.event.start, previous.event.timezone || timezone);
      if (duration <= 0) throw new Error('invalid duration');
      event.end = new Date(instant(event.start, event.timezone || timezone) + duration).toISOString();
      event.assumedDuration = false;
      assumptions.push('已保留原草案的时长，确认前仍可调整。');
    } catch { return { ok: false, reply: '原草案的时间还无法核对，请补充新的开始和结束时间。' }; }
  }
  return { ok: true, event, replacementId: previous.id, assumptions };
}

// 逐项保存替换回执，发生问题时保留已完成的草案替换，不把它们隐藏成整批失败。
export async function replaceDraftVersions(drafts, receipts) {
  const ids = drafts.map(item => item.replacementId).filter(Boolean);
  if (new Set(ids).size !== ids.length) return { ok: false, reply: '同一份草案出现了多次修改，请合并为一次要求后再提交。' };
  const accepted = [], issues = [];
  for (const item of drafts) {
    const { replacementId, ...draft } = item;
    if (!replacementId) { accepted.push(draft); continue; }
    try {
      const receipt = { ok: false, kind: 'event', planId: replacementId, status: 'superseded', replacementPlanId: draft.draft.planId, replacementDraft: draft, reply: '这份草案已有新版本，请使用最新草案确认。' };
      if (!await receipts.claim(replacementId, receipt)) { issues.push('有一份原草案已经确认或替换，本次没有再次修改它。'); continue; }
      accepted.push(draft);
    } catch { issues.push('有一份草案的替换结果尚未确认，请先同步核对，暂勿重复提交。'); }
  }
  return accepted.length ? { ok: true, drafts: accepted, issues } : { ok: false, reply: issues.join('\n') || '没有可确认的新草案。' };
}
