// 单日与多日排期共用禁排时段校验，只处理结构化时间，不解析备注或自然语言。
export type ExcludedWindow = { startTime: string; endTime: string };
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

// 显式空数组表示解除禁排；非法输入返回undefined，调用方不得将其当作空数组。
export function normalizeExcludedWindows(value: unknown): ExcludedWindow[] | undefined {
  if (!Array.isArray(value) || value.length > 8) return;
  const result: ExcludedWindow[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    const raw = item as Record<string, unknown>;
    if (Object.keys(raw).some(key => !['startTime', 'endTime'].includes(key)) || typeof raw.startTime !== 'string' || !CLOCK.test(raw.startTime) || typeof raw.endTime !== 'string' || !CLOCK.test(raw.endTime) || raw.startTime >= raw.endTime) return;
    result.push({ startTime: raw.startTime, endTime: raw.endTime });
  }
  return result;
}

// 各入口共用可选字段合同，遗漏保留为空对象，非法字段不能静默删除。
export function normalizeExcludedWindowFields(value: {excludedWindows?: unknown; excludedWindowsEstimated?: unknown}): {excludedWindows?: ExcludedWindow[]; excludedWindowsEstimated?: boolean} | undefined {
  const windows = value.excludedWindows === undefined ? undefined : normalizeExcludedWindows(value.excludedWindows);
  if (value.excludedWindows !== undefined && !windows || value.excludedWindowsEstimated !== undefined && typeof value.excludedWindowsEstimated !== 'boolean') return;
  return {...(windows !== undefined ? {excludedWindows: windows} : {}), ...(typeof value.excludedWindowsEstimated === 'boolean' ? {excludedWindowsEstimated:value.excludedWindowsEstimated} : {})};
}

// 半开区间允许任务恰好在禁排开始时结束，或在禁排结束时开始。
export function overlapsExcludedWindows(startTime: string, endTime: string, windows: readonly ExcludedWindow[] = [], endNextDay = false): boolean {
  return windows.some(window => startTime < window.endTime && (endNextDay || endTime > window.startTime));
}
