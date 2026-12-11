// 待办提醒只接受明确的本地日期和 24 小时制钟点，供工具和内部动作共用。
export function normalizeTodoReminderAt(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const text = value.trim();
  if (!/^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d$/u.test(text)) return;
  const date = text.slice(0, 10);
  const parsed = new Date(date + 'T00:00:00Z');
  if (Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date) return text;
}
