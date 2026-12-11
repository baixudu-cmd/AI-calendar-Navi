// 内存元数据只由服务端写入，模型JSON不能伪造其他事项的历史时间证据。
export type PreparedToolMetadata={sourceText:string;continuationId?:string;timeEvidence?:string};
const metadata=new WeakMap<object,PreparedToolMetadata>();
// 元数据跟随同一轮已校验工具对象，不写磁盘或对外消息。
export function setPreparedToolMetadata(value:object,meta:PreparedToolMetadata){metadata.set(value,meta);Object.defineProperties(value,{conversationToolCall:{value:true,configurable:true},conversationContinuationId:{value:meta.continuationId,configurable:true},conversationTimeEvidence:{value:meta.timeEvidence,configurable:true}});}
// 仅返回服务端先前登记的元数据，普通对象上的同名字段无效。
export function getPreparedToolMetadata(value:object){return metadata.get(value);}
