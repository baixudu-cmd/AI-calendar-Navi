// 设备写入结果不明时只读核对已冻结资源；没有同内容或删除证明就保留未知，不重发写入。
import {createHash} from 'node:crypto';
import {calendarUsername} from './access.mjs';
const digest=value=>createHash('sha256').update(value).digest('hex');
// 本人路径由activity合同核准，后端仍再次检查canonical用户名，不接受页面提供的核对结果。
export async function verifyHostedActivity(backend,{scope,activity}){
 if(!backend?.request||!['PUT','DELETE'].includes(activity.method)||!activity.metadata?.resourcePath)return {verified:false};
 const result=await backend.request({username:calendarUsername(scope),path:activity.metadata.resourcePath,method:'GET',headers:{accept:'text/calendar'}});
 const proved=activity.method==='DELETE'?[404,410].includes(result.status):result.status===200&&typeof result.text==='string'&&digest(Buffer.from(result.text,'utf8'))===activity.metadata.payloadHash;
 if(!proved)return {verified:false};
 return {verified:true,proofId:digest(JSON.stringify([activity.activityId,activity.method,activity.metadata.resourcePath,activity.metadata.payloadHash||null,result.status,result.status===200?digest(Buffer.from(result.text,'utf8')):null]))};
}
