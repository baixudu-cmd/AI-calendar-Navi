// 业务读取折叠已经证实相同的镜像；复制引擎仍读取两份原始来源。
export function calendarView(directory, { assertActive, sync } = {}) {
  return {
    ...directory,
    // 原生系列同步也逐次核对暂停状态，预览不能因此获得默认写入资格。
    ...(typeof directory.bindSyncAdapter==='function'?{async bindSyncAdapter(scope,options={}){
      const beforeWrite=options.beforeWrite;
      return directory.bindSyncAdapter(scope,{...options,...(beforeWrite?{beforeWrite:async context=>{await assertActive?.(scope);return beforeWrite(context);}}:{})});
    }}:{}),
    // 每次提交都复查个人暂停与原调用方资格，不能只在开始聊天时查一次。
    async bindAdapter(scope, options = {}) {
      const beforeWrite = options.beforeWrite || options.authorize;
      const adapter = await directory.bindAdapter(scope, { ...options, beforeWrite: async context => { await assertActive?.(scope); return beforeWrite ? beforeWrite(context) : true; } });
      if (!sync) return adapter;
      return {
        ...adapter,
        // 未读全时不折叠；相同名称也不能自动认成同一日程。
        async listEvents(query) {
          const result = await adapter.listEvents(query);
          if (!result?.ok || result.complete === false || result.partial) return result;
          const projected = await sync.projectEvents(scope, result.data, { preferCalendarId: adapter.target?.calendarId, viewTimezone: adapter.target?.timezone });
          return { ...result, data: projected.events, mirrorProjection: { duplicatesFolded: projected.duplicatesFolded } };
        },
      };
    },
  };
}
