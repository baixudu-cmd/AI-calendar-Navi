// 重复系列删除展示必须保留范围，不通过编号猜测普通日程类型。
import {it,expect} from 'vitest';
import {createShortTermStateStore} from '../src/state/index.js';
import {resolvePendingDelete,formatPendingDeleteForReply} from '../src/agent-api/delete-flow.js';
it.each([['series_a_0','每天检查'],['series_b_0','每周例会'],['series_c_0','双周复盘']])('恢复状态和删除确认都保留系列范围 %s',async(eventId,title)=>{const state=createShortTermStateStore(JSON.parse(JSON.stringify({last_event:{eventId,title,date:'2026-11-02',startTime:'09:00',recurringSeries:true}})));const r=await resolvePendingDelete({type:'request_delete_event',target:{kind:'last_event',eventId}},state,{} as any);expect(r.ok).toBe(true);if(!r.ok)return;state.update({pending_delete:r.pendingDelete});expect(state.snapshot().pending_delete).toHaveProperty('recurringSeries',true);expect(formatPendingDeleteForReply(r.pendingDelete)).toContain('整个重复系列');});
it('普通日程的_0编号不能被误判为整个系列',async()=>{const state=createShortTermStateStore({last_event:{eventId:'ordinary_0',title:'面谈'}});const r=await resolvePendingDelete({type:'request_delete_event',target:{kind:'last_event',eventId:'ordinary_0'}},state,{} as any);expect(r.ok&&r.pendingDelete).not.toHaveProperty('recurringSeries');});
