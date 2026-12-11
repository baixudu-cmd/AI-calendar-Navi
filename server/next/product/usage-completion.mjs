// 为已经获得个人模型授权的complete端口计量；不选择账户、不共享授权、不保存模型正文。
import {randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {normalizeScope} from '../persistence/shared.mjs';
import {UsageError,callKey,modelName} from './usage-contracts.mjs';
import {modelSourceRef,sourceSubject} from './source-contracts.mjs';

// 每次真正的供应商调用使用独立编号；稳定编号由上层传入时，重复领取不会再次调用供应商。
export function createMeteredCompletion({service,scope,complete,prepare,reserveTokens,idForCall=()=>randomUUID(),clock=()=>performance.now(),onAccountingError}={}){
 scope=normalizeScope(scope);
 if(!service?.reserve||!service?.settle||!service?.release||(typeof complete!=='function'&&typeof prepare!=='function')||prepare!==undefined&&typeof prepare!=='function'||typeof reserveTokens!=='function'||typeof idForCall!=='function'||typeof onAccountingError!=='function')throw new UsageError('MISSING_METERING_PORT','模型计量需要已有授权调用、预留计算和错误报告端口。');
 // 上层错误报告只收到分类与调用摘要，不能得到供应商返回正文或凭据。
 const report=async callId=>onAccountingError({code:'USAGE_SETTLEMENT_UNCERTAIN',callId:callKey(callId)});
 return async(payload,options={})=>{
  if(options.signal?.aborted)throw options.signal.reason||new UsageError('MODEL_ABORTED_BEFORE_START','本次模型调用已取消。');
  // 即使不启用共享预算，也可冻结实际来源；旧接口不新增读取、等待或默认限额。
  const frozen=prepare?await prepare():undefined;
  if(prepare&&(!frozen||typeof frozen.complete!=='function'||typeof frozen.assertCurrent!=='function'))throw new UsageError('INVALID_FROZEN_SOURCE','本次来源授权不完整。');
  const provenance=frozen?{source:modelSourceRef(frozen.source),subjectHash:sourceSubject(scope)}:{};
  const active=frozen?.complete||complete;
  const callId=idForCall(payload),model=modelName(payload?.model),reservation=await service.reserve(scope,{callId,model,reserveTokens:await reserveTokens(payload),...provenance});
  if(!reservation.created)throw new UsageError('MODEL_CALL_ALREADY_RECORDED','这次模型调用已有记录，未重复提交。');
  if(options.signal?.aborted){await service.release(scope,{callId,reason:'aborted_before_start'});throw options.signal.reason||new UsageError('MODEL_ABORTED_BEFORE_START','本次模型调用已取消。');}
  // 预留期间撤回或换绑仍属于未开始，释放个人预留后停止，不使用新来源重试。
  if(frozen)try{await frozen.assertCurrent();}catch(error){await service.release(scope,{callId,reason:'authorization_denied_before_start'});throw error;}
  if(frozen&&options.signal?.aborted){await service.release(scope,{callId,reason:'aborted_before_start'});throw options.signal.reason||new UsageError('MODEL_ABORTED_BEFORE_START','本次模型调用已取消。');}
  if(reservation.call?.owner&&typeof service.start!=='function')throw new UsageError('MISSING_USAGE_START_PORT','模型调用恢复需要启动确认。');
  if(service.start)await service.start(scope,{callId});
  const started=clock();let result;
  try{result=await active(payload,options);}catch(error){
   const code=/^[A-Z][A-Z0-9_]{0,79}$/.test(error?.code||'')?error.code:'MODEL_CALL_FAILED';
   try{await service.settle(scope,{callId,outcome:'failed',durationMs:Math.max(0,Math.round(clock()-started)),errorCode:code});}catch{await report(callId);}
   throw error;
  }
  const rawModel=result?.actualModel||result?.model;let actualModel;try{actualModel=modelName(rawModel);}catch{/* 未报告有效模型名称时，计价保持未知。 */}
  try{await service.settle(scope,{callId,outcome:'succeeded',durationMs:Math.max(0,Math.round(clock()-started)),...(actualModel?{actualModel}:{}),...(result?.usage?{usage:result.usage}:{})});}catch{await report(callId);}
  return result;
 };
}
