// 内存元数据只由服务端写入，模型JSON不能伪造其他事项的历史时间证据。
export type BareClockEvidence = Readonly<{
  raw: string;
  startTime: string;
  continuationId: string;
}>;
export type PreparedToolMetadata={
  sourceText:string;
  continuationId?:string;
  timeEvidence?:string;
  bareClockEvidence?:BareClockEvidence;
  value?:{toolName?:string};
};
const metadata=new WeakMap<object,PreparedToolMetadata>();
// 元数据跟随同一轮已校验工具对象，不写磁盘或对外消息。
export function setPreparedToolMetadata(value:object,meta:PreparedToolMetadata){metadata.set(value,meta);Object.defineProperties(value,{conversationToolCall:{value:true,configurable:true},conversationContinuationId:{value:meta.continuationId,configurable:true},conversationTimeEvidence:{value:meta.timeEvidence,configurable:true}});}
// 仅返回服务端先前登记的元数据，普通对象上的同名字段无效。
export function getPreparedToolMetadata(value:object){return metadata.get(value);}

const bareClockQualifications = new WeakSet<object>();

// 签发对象不写入磁盘，也不允许从模型参数恢复。
export function issueBareClockEvidence(raw:string, startTime:string, continuationId:string):BareClockEvidence {
  const proof = Object.freeze({raw, startTime, continuationId});
  bareClockQualifications.add(proof);
  return proof;
}

// 同时核对签发身份、原始短答和模型所选钟点。
export function matchesBareClockEvidence(proof:unknown, value:{startTime?:unknown;startTimeEvidence?:unknown}, sourceText:string):boolean {
  if (typeof proof !== 'object' || proof === null || !bareClockQualifications.has(proof)) return false;
  const issued = proof as BareClockEvidence;
  return value.startTime === issued.startTime && value.startTimeEvidence === issued.raw && sourceText.trim() === issued.raw;
}
