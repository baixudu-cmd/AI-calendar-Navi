// 用户业务设置摘要：只说明提醒和日程操作，不读取模型诊断或输出内部配置位置。

import type { SettingsSummaryTopic } from "../contract/index.js";
import type { EnvSource } from "../config/index.js";
import { loadAppSettings } from "../settings/index.js";
import { isBusinessSettingsTopic, SCOPE_DECLINE_REPLY } from "../business-scope/index.js";

// 保留旧调用签名；管理主题和省略主题都固定拒绝，业务主题只返回产品信息。
export function buildSettingsSummary(input: {
  topic?: SettingsSummaryTopic;
  env?: EnvSource;
  defaultWechatReminderLeadMinutes?: number[];
} = {}): string {
  if (!isBusinessSettingsTopic(input.topic)) return SCOPE_DECLINE_REPLY;
  if (input.topic === "calendar") return "日程推荐会先让你确认。你可以查看日程、修改时间、取消安排，或让我规划一天。";
  if (input.topic === "memory") return "你可以查看待办、修改提醒、完成或搁置事项，也可以让我把待办推荐到空闲时间。";
  const settings = loadAppSettings({ env: input.env });
  const leads = input.defaultWechatReminderLeadMinutes || settings.reminders.wechatLeadMinutes;
  return `默认微信提醒：提前 ${leads.join("、")} 分钟。你可以为具体事项指定提醒时间，也可以说不用提醒。`;
}
