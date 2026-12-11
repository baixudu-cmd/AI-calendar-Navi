// 组合回执恢复只使用合成记录与新建临时目录，不执行任何业务写入。
import {describe,it,expect} from 'vitest';
import {mkdtemp} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createFileInteractionState} from '../src/state/file-store.js';
import {createShortTermStateStore} from '../src/state/index.js';
import {normalizeTurnReceipts,type TurnReceipt} from '../src/state/turn-receipts.js';

const base:TurnReceipt={id:'turn-one',messageId:'message-one',status:'executing',completedCount:1,operationCount:3,createdAt:'2026-10-30T08:00:00Z'};
describe('组合操作回执',()=>{
  it.each(['executing','uncertain','complete'] as const)('重启与确认闲置过期均保留%s回执',async status=>{let now=1000;const filename=join(await mkdtemp(join(tmpdir(),'navi-turn-receipts-')),'state.json');const first=await createFileInteractionState(filename,{now:()=>now,retentionMs:100});const receipt={...base,status};first.state.update({turn_receipts:[receipt],pending_delete:{eventId:'old',title:'旧确认',source:'last_event'}});await first.save();now=1100;const restored=await createFileInteractionState(filename,{now:()=>now,retentionMs:100});expect(restored.state.snapshot().turn_receipts).toEqual([receipt]);expect(restored.state.snapshot().pending_delete).toBeUndefined();});
  it.each([{completedCount:4,operationCount:3},{completedCount:-1},{completedCount:1.5},{operationCount:5},{createdAt:'昨天九点'},{messageId:'https://private.invalid/token'},{id:'x'.repeat(201)},{status:'confirmed'}])('丢弃非法回执并标记不完整：%j',fields=>{const state=createShortTermStateStore({turn_receipts:[{...base,...fields} as any]});expect(state.snapshot().turn_receipts).toBeUndefined();expect(state.snapshot().conversation_context?.partial).toBe(true);});
  it('回执不保存额外参数或凭据',()=>{const normalized=normalizeTurnReceipts([{...base,credentials:'SECRET',arguments:{exec:'invalid'}}]);expect(normalized.receipts).toEqual([base]);expect(JSON.stringify(normalized)).not.toContain('SECRET');});
  it('回执只保留最近128条并标明淘汰',()=>{const normalized=normalizeTurnReceipts(Array.from({length:130},(_,i)=>({...base,id:'turn-'+i,messageId:'message-'+i})));expect(normalized.receipts).toHaveLength(128);expect(normalized.receipts[0].id).toBe('turn-2');expect(normalized.partial).toBe(true);});
});
