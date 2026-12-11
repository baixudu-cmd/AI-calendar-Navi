// 由预构建配置选择口语钟点规则，独立入口保留对凌晨歧义的确认。
import { readFileSync } from 'node:fs';

export type ClockPolicy = Readonly<{
  ambiguousEarlyHours: readonly number[];
  colloquialAfternoonHours: readonly number[];
  explicit24HourLeadingZero: boolean;
}>;

const standalonePolicy: ClockPolicy = {
  ambiguousEarlyHours: [1, 2, 3, 4, 5],
  colloquialAfternoonHours: [],
  explicit24HourLeadingZero: true,
};

// 返回有效的小时清单，拒绝重复或跨半日的值。
function validHours(value: unknown): value is number[] {
  return Array.isArray(value) && value.length <= 12
    && new Set(value).size === value.length
    && value.every((hour) => Number.isInteger(hour) && hour >= 1 && hour <= 12);
}

// 服务器构建包携带已选默认，部署者仍可使用原有的环境配置覆盖。
function readDefault(): unknown {
  try {
    return JSON.parse(readFileSync(new URL('./clock-policy-default.json', import.meta.url), 'utf8'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return standalonePolicy;
    throw error;
  }
}

const configuredDefault = readDefault();

// 从构建配置选择同一套合同内的入口行为，环境变量只调整钟点解释。
export const CALENDAR_RUNTIME_PROFILE = configuredDefault && typeof configuredDefault === "object"
  && "presentation" in configuredDefault && configuredDefault.presentation === "wechat" ? "wechat" : "standalone";

// 同一钟点不能同时属于需追问与默认下午两组。
function configuredPolicy(raw: string | undefined): ClockPolicy {
  const value: unknown = raw ? JSON.parse(raw) : configuredDefault;
  if (typeof value !== 'object' || value === null) throw new Error('NAVI_CLOCK_POLICY 的口语钟点设置无效');
  const { ambiguousEarlyHours, colloquialAfternoonHours, explicit24HourLeadingZero } =
    value as Record<string, unknown>;
  if (!validHours(ambiguousEarlyHours) || !validHours(colloquialAfternoonHours)
    || typeof explicit24HourLeadingZero !== 'boolean'
    || ambiguousEarlyHours.some(hour => colloquialAfternoonHours.includes(hour))) {
    throw new Error('NAVI_CLOCK_POLICY 的口语钟点设置无效');
  }
  return Object.freeze({
    ambiguousEarlyHours: Object.freeze([...ambiguousEarlyHours]),
    colloquialAfternoonHours: Object.freeze([...colloquialAfternoonHours]),
    explicit24HourLeadingZero,
  });
}

export const CLOCK_INTERPRETATION_POLICY = configuredPolicy(process.env.NAVI_CLOCK_POLICY);
