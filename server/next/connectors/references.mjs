// 日程引用保留系列与原始实例的关系；供应商实际写入仍只使用逐项持久映射。
import { createHash } from 'node:crypto';
import { instant } from '../../calendar-connectors/time.mjs';
import { scopeKey, ConnectorError } from './contracts.mjs';

// 外部编号只参与哈希和目录映射，不能成为模型可提交的直接写入目标。
function sourceId(value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) throw new ConnectorError('INVALID_RESPONSE', '日历返回的来源编号无效。');
  return value;
}

// 普通事项沿用旧opaque引用，旧版本已保存的引用仍可精确解析。
export function opaqueEventReference(scope, calendarId, externalId) {
  return 'evt_' + createHash('sha256').update(JSON.stringify([scopeKey(scope), calendarId, sourceId(externalId)])).digest('hex');
}

// 系列统一以_0结尾，旧提醒算法据此把原始秒时间戳对应到某次实例。
export function seriesEventReference(scope, calendarId, externalId) {
  return opaqueEventReference(scope, calendarId, externalId) + '_0';
}

// 仅接受实际供应商提供的原始时刻，不能按改期后的start反推原实例。
function occurrenceStamp(value, timezone) {
  if (value === undefined) return undefined;
  let stamp;
  try { stamp = Math.floor(instant(value, timezone) / 1000); } catch { throw new ConnectorError('INVALID_RESPONSE', '重复日程缺少有效的原始实例时刻。'); }
  if (!Number.isSafeInteger(stamp) || stamp === 0) throw new ConnectorError('INVALID_RESPONSE', '重复日程的原始实例时刻无效。');
  return String(stamp);
}

// 元数据描述业务关系，引用本身不授予母项或实例的操作权限。
export function describeEventReference({ scope, calendarId, provider, event, timezone = 'Asia/Shanghai' }) {
  const externalId = sourceId(event?.id), opaque = opaqueEventReference(scope, calendarId, externalId);
  let parent = event.seriesId === undefined ? undefined : sourceId(event.seriesId), stamp;
  const feishu = provider === 'feishu' ? /^(.+)_(-?\d+)$/.exec(externalId) : undefined;
  if (feishu && Number.isSafeInteger(Number(feishu[2]))) {
    const suffix = String(Number(feishu[2]));
    if (suffix === '0') return { id: seriesEventReference(scope, calendarId, externalId), kind: event.recurrence ? 'series' : 'event' };
    const inferred = feishu[1] + '_0';
    if (parent && parent !== inferred) throw new ConnectorError('INVALID_RESPONSE', '重复日程的系列来源与实例编号不匹配。');
    parent = inferred; stamp = suffix;
  } else if (parent && parent !== externalId) {
    const original = event.recurrenceId ?? (externalId.startsWith(parent + '#') ? externalId.slice(parent.length + 1) : undefined);
    stamp = occurrenceStamp(original, event.timezone || timezone);
  }
  if (parent && parent !== externalId) {
    const seriesId = seriesEventReference(scope, calendarId, parent);
    return { id: stamp === undefined ? opaque : seriesId.slice(0, -1) + stamp, kind: 'instance', seriesId, seriesExternalId: parent, ...(stamp === undefined ? {} : { occurrenceStamp: stamp }) };
  }
  if (event.recurrence || parent === externalId) return { id: seriesEventReference(scope, calendarId, externalId), kind: 'series' };
  return { id: opaque, kind: 'event' };
}

// 新旧格式都必须再读取仓库精确记录，合法外观不会生成任何供应商目标。
export function isEventReference(value) {
  if (typeof value !== 'string') return false;
  const match = /^evt_[a-f0-9]{64}(?:_(-?\d+))?$/.exec(value);
  return !!match && (match[1] === undefined || Number.isSafeInteger(Number(match[1])) && String(Number(match[1])) === match[1]);
}
