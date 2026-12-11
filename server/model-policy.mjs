// 根据明确操作和输入规模选择模型档位，不解读中文关键词，也不增加分类模型请求。
const DEFAULTS=Object.freeze({contextChars:24000,longInputChars:12000,focusedInputChars:8000,attachmentChars:6000,attachmentCount:3,multiAttachmentChars:4000,historyMessages:12,generalHistoryMessages:20});
const MODES=new Set(['auto','fast','thinking']);

// 读取可配置阈值，错误配置应在调用模型前明确报错。
function thresholds(input={}){const result={...DEFAULTS};for(const key of Object.keys(DEFAULTS)){if(input[key]===undefined)continue;if(!Number.isSafeInteger(input[key])||input[key]<1)throw new Error(`模型路由阈值 ${key} 无效`);result[key]=input[key];}return result;}
// 只统计文字和结构化上下文规模，统计结果不包含原文。
function characters(content){if(typeof content==='string')return content.length;if(!content)return 0;return JSON.stringify(content).length;}
// 使用已知附件和历史元数据；缺失时直接统计实际传入的消息。
function metricsFor(messages,context={}){const list=Array.isArray(messages)?messages:[],conversation=list.filter(item=>['user','assistant'].includes(item?.role)),latestUser=[...list].reverse().find(item=>item?.role==='user'),number=(value,fallback)=>Number.isSafeInteger(value)&&value>=0?value:fallback;return{contextChars:list.reduce((sum,item)=>sum+characters(item?.content??item?.output??item?.arguments),0),inputChars:number(context.inputChars,characters(latestUser?.content)),attachmentCount:number(context.attachmentCount,0),attachmentChars:number(context.attachmentChars,0),historyMessages:number(context.historyMessages,Math.max(0,conversation.length-1))};}

// 显式档位优先；自动规划、密集资料和长上下文才升级思考档。
export function chooseModelMode({messages,mode='auto',task,focus,routingContext}={},routing={}){
  if(!MODES.has(mode))throw new Error('模型模式无效');const limits=thresholds(routing),metrics=metricsFor(messages,routingContext);
  if(mode!=='auto')return{requestedMode:mode,selectedMode:mode,reason:'explicit_mode',metrics};
  let reason='short_request',selectedMode='fast';
  if(task==='day-plan')reason='day_plan';
  else if(metrics.contextChars>=limits.contextChars)reason='large_context';
  else if(metrics.attachmentChars>=limits.attachmentChars||metrics.attachmentCount>0&&metrics.inputChars>=limits.attachmentChars)reason='long_attachment';
  else if(metrics.attachmentCount>=limits.attachmentCount&&metrics.inputChars>=limits.multiAttachmentChars)reason='many_attachments';
  else if(metrics.historyMessages>=(['calendar','todo'].includes(focus)?limits.historyMessages:limits.generalHistoryMessages))reason='multi_turn_history';
  else if(metrics.inputChars>=(['calendar','todo'].includes(focus)?limits.focusedInputChars:limits.longInputChars))reason='long_input';
  if(reason!=='short_request')selectedMode='thinking';
  return{requestedMode:mode,selectedMode,reason,metrics};
}

// 为业务回执挑选可展示字段，排除调用上下文、消息和提供商的任意扩展内容。
export function visibleInvocation(value){if(!value||typeof value!=='object')return undefined;const result={};for(const key of ['model','requestedModel','requestedMode','selectedMode','reason','elapsedMs','success','errorCode'])if(value[key]!==undefined)result[key]=value[key];return Object.keys(result).length?result:undefined;}
