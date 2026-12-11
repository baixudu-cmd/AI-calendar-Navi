// 经验中的旧待办来源只建立归档引用，不恢复为活跃待办或放宽会话执行资格。
import { namespaced, text } from './contracts.mjs';

// 同一旧来源使用相同归档编号，不同来源复用旧seedId时仍保持隔离。
export function experienceSeedReferences(experience, sourceId, activeSeeds) {
  const archivedIds = new Set();
  function collect(value, key) {
    if (Array.isArray(value)) {
      if (key === 'sourceIds') {
        for (const id of value) if (typeof id === 'string' && id.startsWith('seed_') && !activeSeeds.has(id)) archivedIds.add(text(id, 300));
      } else for (const item of value) collect(item);
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [field, child] of Object.entries(value)) {
      if (field === 'seedId' && typeof child === 'string' && child.startsWith('seed_') && !activeSeeds.has(child)) archivedIds.add(text(child, 300));
      else collect(child, field);
    }
  }
  collect(experience);
  const seeds = new Map(activeSeeds), archived = [...archivedIds].sort().map(originalId => {
    const id = namespaced('archived_seed_', sourceId, originalId);
    seeds.set(originalId, id);
    return { originalId, id, kind: 'archived_todo', active: false, sourceReadable: false };
  });
  return { seeds, archived };
}
