// 导入先复用实际业务State合同；任何被规范化器丢弃或改义的旧字段都留档待核对。
import { createShortTermStateStore } from '../legacy/state/index.js';
import { normalizeRecurringSeries } from '../legacy/wechat-reminder/recurring-series.js';

// 对象增加默认值不构成丢失，旧字段的删除、数组截断和已有值改变均需核对。
function differences(original, normalized, path, output) {
  if (output.length >= 100) return;
  if (Array.isArray(original)) {
    if (!Array.isArray(normalized) || original.length !== normalized.length) {
      output.push({ kind: 'state_normalization_loss', path });
      return;
    }
    for (const [index, item] of original.entries()) differences(item, normalized[index], `${path}[${index}]`, output);
  } else if (original && typeof original === 'object') {
    if (!normalized || typeof normalized !== 'object' || Array.isArray(normalized)) {
      output.push({ kind: 'state_normalization_loss', path });
      return;
    }
    for (const [key, item] of Object.entries(original)) {
      if (!Object.hasOwn(normalized, key)) output.push({ kind: 'state_field_removed', path: `${path}.${key}` });
      else differences(item, normalized[key], `${path}.${key}`, output);
      if (output.length >= 100) break;
    }
  } else if (original !== normalized) output.push({ kind: 'state_value_changed', path });
}

// 本模块只运行内存规范化，不启动业务入口、模型、日历或任何恢复动作。
export function normalizeImportedInteraction(interaction) {
  const reasons = [];
  let state;
  try {
    state = JSON.parse(JSON.stringify(createShortTermStateStore(interaction).snapshot()));
    differences(interaction, state, 'interaction', reasons);
  } catch {
    state = {};
    reasons.push({ kind: 'invalid_interaction_contract', path: 'interaction' });
  }
  return { state, reasons };
}

// 单次覆盖必须在映射后仍属于同一个系列，模板损坏时只保留原文待交接核对。
export function normalizeImportedSeries(series) {
  const reasons = [];
  let normalized;
  try {
    normalized = JSON.parse(JSON.stringify(normalizeRecurringSeries(series)));
    differences(series, normalized, 'reminders.series', reasons);
  } catch {
    normalized = [];
    reasons.push({ kind: 'invalid_reminder_series_contract', path: 'reminders.series' });
  }
  return { series: normalized, reasons };
}
