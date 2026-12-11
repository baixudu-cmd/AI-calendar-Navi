// 决策状态暂存：先在内存计算变更，业务范围拒绝时不触碰原有会话状态。

import { createShortTermStateStore, type ShortTermStateStore } from "../state/index.js";

// 暂存状态操作，调用方确认业务动作后才提交同一组操作。
export function deferDecisionState(original: ShortTermStateStore): { state: ShortTermStateStore; commit(): void } {
  const staged = createShortTermStateStore(original.snapshot());
  const mutations: Array<() => void> = [];
  const state: ShortTermStateStore = {
    snapshot: () => staged.snapshot(),
    update(next) {
      const copy = structuredClone(next);
      staged.update(copy);
      mutations.push(() => original.update(copy));
    },
    clearPendingClarification() { staged.clearPendingClarification(); mutations.push(() => original.clearPendingClarification()); },
    clearPendingDelete() { staged.clearPendingDelete(); mutations.push(() => original.clearPendingDelete()); },
    clearPendingConflict() { staged.clearPendingConflict(); mutations.push(() => original.clearPendingConflict()); },
    clearPendingSchedule() { staged.clearPendingSchedule(); mutations.push(() => original.clearPendingSchedule()); },
    clearPendingImageDraft() { staged.clearPendingImageDraft(); mutations.push(() => original.clearPendingImageDraft()); },
  };
  return {
    state,
    commit() { for (const mutate of mutations.splice(0)) mutate(); },
  };
}
