// 旧早晚报成功发送键只作为去重历史导入，定时配置保持隔离，等待受控交接启用。
import { MigrationError, shape, hash, text } from './contracts.mjs';

// 只接收已记录的非空旧键，不猜发送时间，也不把未知结果改成成功。
export function proactiveHistory(value) {
  shape(value, ['sentKeys']);
  if (!Array.isArray(value.sentKeys) || value.sentKeys.length > 10000) throw new MigrationError('invalid_proactive_history');
  return [...new Set(value.sentKeys.map(key => text(key, 1024)))].sort().map(key => ({ collection: 'proactive_sent', id: hash(key), data: { key, status: 'sent', legacy: true } }));
}

// 个人早晚报只启用旧循环明确迁移的模式，不给其他个人套用默认时间。
export function proactiveSchedule(value) {
  shape(value, ['enabled', 'timezone', 'modes', 'morningTime', 'eveningTime', 'windowMinutes', 'intervalSeconds', 'conversationId', 'quietWeekendMorning']);
  if (value.quietWeekendMorning !== undefined && typeof value.quietWeekendMorning !== 'boolean') throw new MigrationError('invalid_proactive_schedule');
  const clock = time => typeof time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time);
  if (typeof value.enabled !== 'boolean' || !Array.isArray(value.modes) || value.modes.length > 2 || value.modes.some(mode => !['morning', 'evening'].includes(mode)) || new Set(value.modes).size !== value.modes.length || value.enabled !== (value.modes.length > 0) || !clock(value.morningTime) || !clock(value.eveningTime) || !Number.isSafeInteger(value.windowMinutes) || value.windowMinutes < 1 || value.windowMinutes > 120 || !Number.isSafeInteger(value.intervalSeconds) || value.intervalSeconds < 1 || value.intervalSeconds > 3600 || value.conversationId !== 'default') throw new MigrationError('invalid_proactive_schedule');
  if (typeof value.timezone !== 'string' || !value.timezone.trim()) throw new MigrationError('invalid_proactive_schedule');
  try { new Intl.DateTimeFormat('zh-CN', { timeZone: value.timezone }); } catch { throw new MigrationError('invalid_proactive_schedule'); }
  return { ...value, modes: [...value.modes] };
}
