// Linux宿主以机器摘要、启动编号和进程启动时刻证明调用归属；计量服务按证明恢复中断。
import {readFile as readFileDefault} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {usageOwner} from '../product/usage-owner-contract.mjs';
const DEFAULT_PATHS={machineId:'/etc/machine-id',bootId:'/proc/sys/kernel/random/boot_id',procRoot:'/proc'};
// comm字段可以含空格及括号，先定位末尾括号再读取内核starttime字段。
function startTicks(stat,pid){
 const end=stat.lastIndexOf(')'),fields=stat.slice(end+2).trim().split(/\s+/);
 if(end<0||stat.slice(0,stat.indexOf(' '))!==String(pid)||!/^\d{1,30}$/.test(fields[19]||''))throw new Error('INVALID_PROCESS_PROOF');
 return fields[19];
}
// 文件读取端口与路径可替换，测试不检查或终止真实进程。
export function createUsageOwnerSource({readFile=readFileDefault,pid=process.pid,platform=process.platform,paths=DEFAULT_PATHS}={}){
 // 仅从可信宿主读取证明；非Linux或读取失败都不能声称进程已经退出。
 async function host(){
  if(platform!=='linux')return null;
  const [machine,boot]=await Promise.all([readFile(paths.machineId,'utf8'),readFile(paths.bootId,'utf8')]);
  if(!/^[a-f0-9]{32}$/i.test(machine.trim()))throw new Error('INVALID_MACHINE_PROOF');
  return {hostId:createHash('sha256').update(machine.trim().toLowerCase()).digest('hex'),bootId:boot.trim().toLowerCase()};
 }
 // 当前调用必须有可核对的完整证明，不能降级成无法恢复的记录。
 async function current(){const local=await host();if(!local)return null;return usageOwner({...local,pid,startTicks:startTicks(await readFile(`${paths.procRoot}/${pid}/stat`,'utf8'),pid)});}
 // 只在同一机器上判断死亡；PID复用与本机重启均有独立证明。
 async function isStopped(value){
  const owner=usageOwner(value);let local;
  try{local=await host();}catch{return null;}
  if(!local||local.hostId!==owner.hostId)return null;
  if(local.bootId!==owner.bootId){try{usageOwner({...local,pid:owner.pid,startTicks:owner.startTicks});return true;}catch{return null;}}
  try{return startTicks(await readFile(`${paths.procRoot}/${owner.pid}/stat`,'utf8'),owner.pid)!==owner.startTicks;}catch(error){return error?.code==='ENOENT'?true:null;}
 }
 return {current,isStopped};
}
