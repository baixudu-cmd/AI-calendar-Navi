// 保存微信图片的原草案和生成时间，后续回复只能选择这里已有的场次。
import type { EventDraft } from '../contract/index.js';
import { normalizeImageCalendarDraft } from '../image-capture/index.js';
import type { ShortTermState } from './index.js';

export type ImagePreview = { previewId: string; previewedAt: string; items: EventDraft[] };
export const IMAGE_PREVIEW_TTL_MS = 10 * 60_000;

// 仅保留用户预览会看到的字段，图片文字不能设置提醒并绕过单独确认。
export function normalizeImagePreviewEvent(value: unknown): EventDraft | undefined {
  const parsed = normalizeImageCalendarDraft(value);
  if (!parsed.ok) return;
  const { title, date, startTime, endTime, endDate, location } = parsed.draft;
  return { title, date, startTime, ...(endTime ? { endTime, ...(endDate ? { endDate } : {}) } : {}), ...(location ? { location } : {}) };
}

// 复查每场日期和时间，并拒绝重复场次。
export function normalizePendingImagePreview(value: unknown): ImagePreview | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const entry = value as Record<string, unknown>;
  if (typeof entry.previewId !== 'string' || !entry.previewId || entry.previewId.length > 200 ||
      typeof entry.previewedAt !== 'string' || !Number.isFinite(Date.parse(entry.previewedAt)) ||
      !Array.isArray(entry.items) || !entry.items.length || entry.items.length > 5) return;
  const items: EventDraft[] = [];
  const seen = new Set<string>();
  for (const item of entry.items) {
    const event = normalizeImagePreviewEvent(item);
    if (!event) return;
    const key = JSON.stringify([event.title, event.date, event.startTime]);
    if (seen.has(key)) return;
    seen.add(key);
    items.push(event);
  }
  return { previewId: entry.previewId, previewedAt: entry.previewedAt, items };
}

// 只有真实生成于十分钟内的草案可由新消息确认。
export function activeImagePreview(state: ShortTermState, now?: string): ImagePreview | undefined {
  const value = state.pending_image_draft;
  if (!value) return;
  const previous = 'items' in value ? undefined : state.conversation_context?.turns.findLast(turn => turn.actionType === 'image_preview' && turn.status === 'complete');
  const preview = 'items' in value ? value : previous?.time ? { previewId: previous.id, previewedAt: previous.time, items: [value] } : undefined;
  if (!preview) return;
  const age = Date.parse(now || new Date().toISOString()) - Date.parse(preview.previewedAt);
  return age >= 0 && age < IMAGE_PREVIEW_TTL_MS ? preview : undefined;
}
