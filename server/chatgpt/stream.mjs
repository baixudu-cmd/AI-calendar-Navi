// 读取Responses SSE：分别收集消息通道与工具项，只有成功完成后才返回可见回复，不重放中断请求。
import { ChatGPTError, settings } from './http.mjs';

// 仅最终助手消息可作为正文；分析、注释等通道不能进入用户回复或业务JSON。
function visibleMessage(item){return item?.type==='message'&&(!item.channel||item.channel==='final')&&(!item.role||item.role==='assistant');}
// 完成项中的正文优先于增量；不把内部推理当成可见输出。
function outputText(items){return items.filter(visibleMessage).flatMap(item=>(item.content||[]).filter(content=>content.type==='output_text').map(content=>content.text||'')).join('');}

// 解析UTF-8跨块SSE；最终响应缺少output时，从同一次请求的已完成消息项恢复，不能混合各通道的delta。
export async function consumeResponseStream(response,options={}){
  const config=settings(options.config);if(!response.body?.getReader)throw new ChatGPTError('invalid_stream','ChatGPT 没有返回可读取的回复流。');
  const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true}),items=new Map(),deltas=new Map(),doneTexts=new Map();let pending='',bytes=0,unindexed='',completed;
  // 输出位置必须有界，异常位置不能覆盖其他消息。
  function indexOf(event){return Number.isSafeInteger(event.output_index)&&event.output_index>=0&&event.output_index<1024?event.output_index:null;}
  // 校验每个事件，显式失败立即停止；不采集推理摘要事件。
  function dispatch(block){
    const data=block.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).replace(/^ /,'')).join('\n');if(!data||data==='[DONE]')return;
    let event;try{event=JSON.parse(data);}catch{throw new ChatGPTError('invalid_stream','ChatGPT 回复流的数据格式无效，系统没有重发。');}
    const index=indexOf(event);
    if(['response.output_item.added','response.output_item.done'].includes(event.type)){
      if(index===null||!event.item||typeof event.item.type!=='string')throw new ChatGPTError('invalid_stream','ChatGPT 回复项格式无效。');
      items.set(index,{...items.get(index),...event.item});
    }else if(event.type==='response.output_text.delta'){
      if(typeof event.delta!=='string')throw new ChatGPTError('invalid_stream','ChatGPT 回复片段无效。');
      if(index===null)unindexed+=event.delta;else deltas.set(index,(deltas.get(index)||'')+event.delta);
    }else if(event.type==='response.output_text.done'){
      if(index!==null&&typeof event.text==='string')doneTexts.set(index,event.text);
    }else if(['error','response.failed','response.incomplete','response.cancelled'].includes(event.type)){
      const detail=event.response?.error||event.error||event,providerCode=typeof detail.code==='string'&&/^[a-z_]{1,100}$/.test(detail.code)?detail.code:undefined,param=typeof detail.param==='string'&&/^[a-zA-Z0-9_.\[\]-]{1,120}$/.test(detail.param)?detail.param:undefined;
      throw new ChatGPTError(providerCode||'inference_failed','ChatGPT 没有完成回复，系统没有重发。',{status:response.status,requestId:response.headers.get('x-request-id')||undefined,details:{eventType:event.type,providerCode,param}});
    }else if(event.type==='response.completed'){
      if(!event.response||event.response.status!=='completed')throw new ChatGPTError('inference_failed','ChatGPT 没有完成回复。');completed=event.response;
    }
  }
  try{
    for(;;){
      let item;try{item=await reader.read();}catch{throw new ChatGPTError('stream_interrupted','ChatGPT 回复中断，系统没有重发。');}if(item.done)break;
      bytes+=item.value.byteLength;if(bytes>config.maxStreamBytes)throw new ChatGPTError('response_limit','ChatGPT 回复超过允许大小，系统没有重发。');
      try{pending+=decoder.decode(item.value,{stream:true});}catch{throw new ChatGPTError('invalid_stream','ChatGPT 回复编码无效。');}
      for(;;){const boundary=/\r?\n\r?\n/.exec(pending);if(!boundary)break;const block=pending.slice(0,boundary.index);pending=pending.slice(boundary.index+boundary[0].length);dispatch(block);if(completed)break;}if(completed)break;
    }
    try{pending+=decoder.decode();}catch{throw new ChatGPTError('invalid_stream','ChatGPT 回复编码无效。');}
    if(!completed&&pending.trim())dispatch(pending);
    if(!completed)throw new ChatGPTError('stream_incomplete','ChatGPT 回复没有收到完成确认，系统没有重发。');
    const output=Array.isArray(completed.output)&&completed.output.length?completed.output:[...items.entries()].sort(([a],[b])=>a-b).map(([index,item])=>{
      if(!visibleMessage(item)||outputText([item]))return item;
      const text=doneTexts.get(index)??deltas.get(index);return text?{...item,content:[{type:'output_text',text}]}:item;
    });
    // 兼容只提供文本delta的旧响应；一旦提供消息项，就严格按消息通道取正文。
    const text=outputText(output)||(output.length?'':unindexed+[...deltas.entries()].sort(([a],[b])=>a-b).map(([,text])=>text).join(''));
    const publicOutput=output.filter(item=>visibleMessage(item)||item.type==='function_call');
    if(!text&&!(options.allowToolCalls&&publicOutput.some(item=>item.type==='function_call')))throw new ChatGPTError('empty_response','ChatGPT 已结束请求，但没有返回文本。');
    return {text,responseId:completed.id,model:completed.model,usage:completed.usage,...(options.allowToolCalls?{output:publicOutput}:{})};
  }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}
