// 运行角色只由宿主配置决定，聊天、提醒和复制分别扫描，避免互相等待。
export function runtimeRoles(role = 'combined') {
  if (!['combined', 'api', 'chat-worker', 'notification-worker', 'sync-worker'].includes(role)) throw Object.assign(Error('运行角色无效'), { code: 'INVALID_RUNTIME_CONFIG' });
  return { role, serve: ['combined', 'api'].includes(role), chat: ['combined', 'chat-worker'].includes(role), notify: ['combined', 'notification-worker'].includes(role), sync: ['combined', 'sync-worker'].includes(role), deferExecution: role === 'api' };
}

// 公开恢复入口保留原结果，手动检查也会等待各类独立工作完成。
export function workerGroup({ chat, notification, sync, memoryDream }) {
  const workers = [chat, notification, sync, memoryDream].filter(Boolean);
  return {
    start() { for (const worker of workers) worker.start(); },
    async stop() { await Promise.all(workers.map(worker => worker.stop())); },
    async sweep() { const results = await Promise.all(workers.map(worker => worker.sweep())); return results[0] || { scopes: 0, resumed: 0, failed: 0 }; },
  };
}
