// 图片确认只选择当前草案所列的场次，并允许按用户原话调整开始时间。
export type ImagePreviewSelection = { number: number; startTime?: string; startTimeEvidence?: string };
export type ImagePreviewConfirmation = { confirmed: boolean; confirmationRef: string; items?: ImagePreviewSelection[] };

// 不接收标题、日期或完整事件对象，模型无权在确认时从图外补造日程。
export function normalizeImagePreviewConfirmation(value: unknown): ImagePreviewConfirmation | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !['confirmationRef', 'confirmed', 'items'].includes(key)) ||
      typeof input.confirmed !== 'boolean' || typeof input.confirmationRef !== 'string' ||
      !/^confirm:[a-f0-9]{24}$/u.test(input.confirmationRef)) return;
  const result = { confirmed: input.confirmed, confirmationRef: input.confirmationRef };
  if (input.items === undefined) return result;
  if (!input.confirmed || !Array.isArray(input.items) || !input.items.length || input.items.length > 5) return;
  const numbers = new Set<number>();
  const items: ImagePreviewSelection[] = [];
  for (const part of input.items) {
    if (!part || typeof part !== 'object' || Array.isArray(part) ||
        Object.keys(part).some(key => !['number', 'startTime', 'startTimeEvidence'].includes(key)) ||
        !Number.isSafeInteger(part.number) || part.number < 1 || part.number > 5 || numbers.has(part.number)) return;
    numbers.add(part.number);
    if (part.startTime === undefined && part.startTimeEvidence === undefined) {
      items.push({ number: part.number });
      continue;
    }
    if (typeof part.startTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/u.test(part.startTime) ||
        typeof part.startTimeEvidence !== 'string' || !part.startTimeEvidence.trim() || part.startTimeEvidence.length > 100) return;
    items.push({ number: part.number, startTime: part.startTime, startTimeEvidence: part.startTimeEvidence });
  }
  return { ...result, items };
}
