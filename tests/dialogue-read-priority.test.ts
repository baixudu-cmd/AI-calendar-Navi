// 回复模型先要求补读时丢弃未核对正文；测试只注入合成回复，不连接模型或日历。
import {describe,it,expect,vi} from 'vitest';
import {composeDialogueReply,type DialogueReplyInput} from '../src/dialogue/reply.js';
import type {ModelDecisionTransport} from '../src/decision/model/client.js';

// 旧会面仍未定开始时间，用户当前插话查询明早；旧草案不能代替实际读取。
function input():DialogueReplyInput{return {
 request:'顺便看下我明早有没有安排？',now:'2026-11-03T08:00:00+08:00',timezone:'Asia/Shanghai',
 actionTypes:['conversation_reply'],operations:[{id:'op-discussion',type:'conversation_reply',ok:true,calendarChanged:false,reply:'需要先核对明天的日历。'}],
 events:[],writes:[],queries:[],todos:[],todoCoverage:'complete',
 state:{pending_clarification:{question:'开始时间等你决定。',missing:['startTime'],responseMode:'hold',createDraft:{title:'青山林沟通',date:'2026-11-04',durationMinutes:45}}},
 fallbackReply:'需要先核对明天的日历。'
};}

// 合成模型照抄真实操作状态，测试可单独覆盖坏字段，正文始终不会发给任何用户。
function response(facts:any,paragraphs:unknown,readRequest:unknown,extra:Record<string,unknown>={}){return {content:JSON.stringify({
 scope:'scheduling',outcomeStates:facts.operations.map((op:any)=>({operationId:op.operationId,state:op.state})),paragraphs,readRequest,...extra
})};}

describe('补读先于未经核对的自然正文',()=>{
 it.each([
  {label:'合法草案引用',text:'青山林的安排还差开始时间，我先查看明天。',ref:'known'},
  {label:'不存在的日历引用',text:'这句话引用了尚未取得的日历正文。',ref:'unknown'},
  {label:'尚无依据的空日历结论',text:'明天上午完全没有安排，所有时间都空闲。',ref:'known'},
 ])('保留补读并丢弃附带正文：$label',async({text,ref})=>{
  const data=input(),before=structuredClone(data),query={date:'2026-11-04'};
  const transport=vi.fn<ModelDecisionTransport>(async req=>{const facts=JSON.parse(req.messages[1].content);const known=facts.pending[0]?.ref||facts.operations[0].ref;return response(facts,[{text,refs:[ref==='known'?known:'event:unread-999']}],query);});
  const result=await composeDialogueReply(data,{model:'synthetic',transport});
  expect(result.ok).toBe(true);
  if(!result.ok)throw Error('应保留合法补读');
  expect(result.readRequest).toEqual(query);expect(result.reply).not.toContain(text);expect(result.reply).not.toContain('event:unread-999');
  expect(transport).toHaveBeenCalledTimes(1);expect(data).toEqual(before);expect(data.writes).toEqual([]);
 });
 it('31天补读保留原范围，不因附带说明扩大读取',async()=>{
  const query={range:{startDate:'2026-11-04',endDate:'2026-12-04'}};
  const result=await composeDialogueReply(input(),{model:'synthetic',transport:async req=>response(JSON.parse(req.messages[1].content),[{text:'还需要看一下那段时间。',refs:['unknown-ref']}],query)});
  expect(result.ok&&result.readRequest).toEqual(query);
 });
});

describe('补读仍遵守结构、状态与日期限制',()=>{
 it.each([
  {label:'不存在的日期',query:{date:'2026-11-31'}},
  {label:'倒置范围',query:{range:{startDate:'2026-11-05',endDate:'2026-11-04'}}},
  {label:'32天范围',query:{range:{startDate:'2026-11-04',endDate:'2026-12-05'}}},
  {label:'夹带写入工具字段',query:{date:'2026-11-04',toolName:'calendar.create_event'}},
 ])('拒绝非法补读：$label',async({query})=>{
  const transport=vi.fn<ModelDecisionTransport>(async req=>response(JSON.parse(req.messages[1].content),[{text:'先读再说。',refs:['unknown-ref']}],query));
  await expect(composeDialogueReply(input(),{model:'synthetic',transport})).resolves.toEqual({ok:false});expect(transport).toHaveBeenCalledTimes(1);
 });
 it('已有完整读取覆盖目标日期时不重复补读',async()=>{
  const data=input();data.queries=[{query:{range:{startDate:'2026-11-03',endDate:'2026-11-05'}},ok:true,complete:true,readAt:data.now!,eventIds:[],purpose:'answer'}];
  const result=await composeDialogueReply(data,{model:'synthetic',transport:async req=>response(JSON.parse(req.messages[1].content),[{text:'重复读取前先显示这句。',refs:['query:1']}],{date:'2026-11-04'})});
  expect(result).toEqual({ok:false});
 });
 it.each([
  {label:'未知顶层字段',extra:{events:[{title:'伪造创建'}]}},
  {label:'操作结果被改成失败',extra:{outcomeStates:[{operationId:'op-discussion',state:'failed'}]}},
  {label:'操作结果被遗漏',extra:{outcomeStates:[]}},
  {label:'错误业务范围',extra:{scope:'out_of_scope'}},
 ])('即使补读合法也拒绝：$label',async({extra})=>{
  const transport=vi.fn<ModelDecisionTransport>(async req=>response(JSON.parse(req.messages[1].content),[{text:'不要提前展示。',refs:['unknown-ref']}],{date:'2026-11-04'},extra));
  await expect(composeDialogueReply(input(),{model:'synthetic',transport})).resolves.toEqual({ok:false});expect(transport).toHaveBeenCalledTimes(1);
 });
});
