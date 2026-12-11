// ClawBot 入站归一化：把微信消息变成 Navi 能处理的文本输入。

import type { ClawBotMessage, ClawBotMessageItem, NormalizedBridgeMessage } from "./types.js";

export type NormalizeClawBotMessageInput = {
  accountId: string;
  message: ClawBotMessage;
};

export type NormalizeClawBotMessageResult =
  | { ok: true; message: NormalizedBridgeMessage }
  | { ok: false; message: string };

// 归一化 ClawBot 消息；P38.1 只接文本和微信语音转写文本。
export function normalizeClawBotMessage(input: NormalizeClawBotMessageInput): NormalizeClawBotMessageResult {
  if (!input || !input.message || typeof input.message !== 'object') return { ok: false, message: '微信消息内容格式无效，请重新发送文字或语音转写。' };
  const accountId = typeof input.accountId === 'string' ? input.accountId.trim() : '';
  const wechatUserId = typeof input.message.from_user_id === 'string' ? input.message.from_user_id.trim() : '';
  const rawMessageId = input.message.message_id;
  if (!accountId) return { ok: false, message: "缺少 ClawBot accountId。" };
  if (!wechatUserId) return { ok: false, message: "缺少微信发送人。" };
  if (!['string', 'number'].includes(typeof rawMessageId) || typeof rawMessageId === 'number' && !Number.isFinite(rawMessageId) || String(rawMessageId).trim().length === 0) {
    return { ok: false, message: "缺少微信消息 ID。" };
  }

  const items = input.message.item_list || [];
  if (!Array.isArray(items) || items.some(item => !item || typeof item !== 'object')) return { ok: false, message: '微信消息内容格式无效，请重新发送文字或语音转写。' };
  // 不处理未读媒体的文字说明，避免把只收到图注误报成已经读懂附件。
  if (items.some(item => item.type !== undefined && ![1, 3].includes(item.type))) return { ok: false, message: '这条消息包含尚未读取的图片或附件，请先发送文字或语音转写。' };
  if (items.some(item => item.type === 3 && !readText(item.voice_item?.text))) return { ok: false, message: '这条语音还没有可用的转写文字，请重试或发送文字。' };
  const text = extractText(items), contextToken = readText(input.message.context_token);
  if (!text) return { ok: false, message: "这条微信消息暂时不是可处理的文本。" };

  return {
    ok: true,
    message: {
      accountId,
      wechatUserId,
      messageId: `${accountId}:${String(rawMessageId).trim()}`,
      text,
      ...(contextToken ? { contextToken } : {}),
    },
  };
}

function extractText(items: ClawBotMessageItem[]): string | undefined {
  const parts: string[] = [];
  for (const item of items) {
    const text = readText(item.text_item?.text), voiceText = readText(item.voice_item?.text);
    if (text) parts.push(text);
    if (voiceText) parts.push(voiceText);
  }
  return parts.length ? parts.join('\n') : undefined;
}

// 外部内容不保证符合静态类型，非文字值不能触发trim异常。
function readText(value: unknown): string { return typeof value === 'string' ? value.trim() : ''; }
