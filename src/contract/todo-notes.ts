// 待办备注共用长度与类型校验，供工具合同、状态及存储保留同一事实。
export const TODO_NOTES_MAX_LENGTH = 2000;

// 空串表示明确清除；未提供字段时不修改原备注，非法值一律拒绝。
export function normalizeTodoNotes(value: { notes?: unknown }): { notes?: string } | null {
  if (value.notes === undefined) return {};
  if (typeof value.notes !== "string" || value.notes.length > TODO_NOTES_MAX_LENGTH) return null;
  return { notes: value.notes };
}
