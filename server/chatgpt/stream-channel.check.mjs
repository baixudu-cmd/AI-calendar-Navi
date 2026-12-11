// 只用合成SSE检查可见回复和内部分析通道，不调用模型。
import test from 'node:test';import assert from 'node:assert/strict';
import {consumeResponseStream} from './stream.mjs';
const message=(channel,text)=>({type:'message',role:'assistant',channel,content:[{type:'output_text',text}]});
function response(output,deltas=''){return new Response(new TextEncoder().encode((deltas?'data: '+JSON.stringify({type:'response.output_text.delta',delta:deltas})+'\n\n':'')+'data: '+JSON.stringify({type:'response.completed',response:{status:'completed',model:'synthetic',output}})+'\n\n'));}
for(const channel of ['analysis','commentary','justify'])test('排除非最终通道：'+channel,async()=>{const result=await consumeResponseStream(response([message(channel,'PRIVATE'),message('final','{"ok":true}')],'PRIVATE'));assert.equal(result.text,'{"ok":true}');});
test('没有最终回复时不把分析delta当作结果',async()=>{await assert.rejects(consumeResponseStream(response([message('analysis','PRIVATE')],'PRIVATE')),{code:'empty_response'});});
test('保留旧格式未标通道的可见回复',async()=>{assert.equal((await consumeResponseStream(response([message(undefined,'visible')]))).text,'visible');});
test('完成正文优先于不完整delta',async()=>{assert.equal((await consumeResponseStream(response([message('final','complete')],'incomplete'))).text,'complete');});
// 完成帧不重复列出output的提供方，也必须保留通道和原生工具项。
function eventsResponse(events){return new Response(new TextEncoder().encode(events.map(event=>'data: '+JSON.stringify(event)+'\n\n').join('')));}
test('完成帧为空时从已完成项恢复最终回复，排除分析',async()=>{const r=await consumeResponseStream(eventsResponse([{type:'response.output_item.done',output_index:0,item:message('analysis','PRIVATE')},{type:'response.output_item.done',output_index:1,item:message('final','{"ok":true}')},{type:'response.completed',response:{status:'completed',output:[]}}]),{allowToolCalls:true});assert.equal(r.text,'{"ok":true}');assert.equal(r.output.length,1);});
test('按位置合并delta，不把其他消息通道拼进正文',async()=>{const r=await consumeResponseStream(eventsResponse([{type:'response.output_item.added',output_index:0,item:message('analysis','')},{type:'response.output_text.delta',output_index:0,delta:'PRIVATE'},{type:'response.output_item.added',output_index:1,item:message('final','')},{type:'response.output_text.delta',output_index:1,delta:'visible'},{type:'response.completed',response:{status:'completed',output:[]}}]));assert.equal(r.text,'visible');});
test('完成帧为空时仍恢复真实工具调用',async()=>{const r=await consumeResponseStream(eventsResponse([{type:'response.output_item.done',output_index:0,item:{type:'function_call',call_id:'synthetic',name:'calendar',arguments:'{}'}},{type:'response.completed',response:{status:'completed',output:[]}}]),{allowToolCalls:true});assert.equal(r.text,'');assert.equal(r.output[0].call_id,'synthetic');});
test('仅分析项不能触发delta兜底',async()=>{await assert.rejects(consumeResponseStream(eventsResponse([{type:'response.output_item.done',output_index:0,item:message('analysis','PRIVATE')},{type:'response.output_text.delta',output_index:0,delta:'PRIVATE'},{type:'response.completed',response:{status:'completed',output:[]}}])),{code:'empty_response'});});
test('缺少完成确认时拒绝截断正文',async()=>{await assert.rejects(consumeResponseStream(eventsResponse([{type:'response.output_text.delta',delta:'visible'}])),{code:'stream_incomplete'});});
test('错误完成状态不能当成成功',async()=>{await assert.rejects(consumeResponseStream(eventsResponse([{type:'response.failed',response:{error:{code:'invalid_prompt'}}}])),{code:'invalid_prompt'});});
test('消息数据格式错误时不执行恢复',async()=>{await assert.rejects(consumeResponseStream(new Response('data: not-json\n\n')),{code:'invalid_stream'});});
