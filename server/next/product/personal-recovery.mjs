// 宿主启动恢复只遍历既有可信范围索引；身份已撤回的关闭记录仍可完成最后收尾。
import {personalRows} from './personal-contracts.mjs';
const REGISTRY_SCOPE={tenantId:'runtime-management',userId:'runtime-service'};
// 此函数只由宿主调用，客户端不能提交其他人的范围或启动新的关闭。
export async function recoverPersonalClosures({repository,personalLifecycle,onError=()=>{},maxScopes=10000}={}){
 if(!repository?.transaction||!repository?.read||!personalLifecycle?.resumeClose||typeof onError!=='function'||!Number.isSafeInteger(maxScopes)||maxScopes<1||maxScopes>100000)throw new TypeError('关闭恢复需要宿主可信范围索引。');
 let scopes;try{scopes=await repository.transaction(REGISTRY_SCOPE,tx=>personalRows(tx,'runtime_scopes',{maxRows:maxScopes}));}catch{try{onError({code:'PERSONAL_CLOSE_RECOVERY_INDEX_UNAVAILABLE'});}catch{}return {scopes:0,resumed:0,pending:0,failed:1,incomplete:true};}let resumed=0,pending=0,failed=0;
 for(const row of scopes){try{const scope=row.data.scope,record=await repository.read(scope,'personal_lifecycle','self');if(record?.data.status!=='closing')continue;const result=await personalLifecycle.resumeClose(scope);if(result.status==='closed_retained')resumed++;else pending++;}catch{failed++;try{onError({code:'PERSONAL_CLOSE_RECOVERY_PENDING'});}catch{/* 日志不可用时仍保留关闭记录，不能撤回或伪报成功。 */}}}
 return {scopes:scopes.length,resumed,pending,failed};
}
