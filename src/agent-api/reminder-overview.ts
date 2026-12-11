// 业务状态查询只显示失败提醒的事项和处理状态，不输出发送凭据、内部报错或服务器配置。
import type {WechatReminderStore} from '../wechat-reminder/index.js';

// 读取提醒队列不会发送、重试或变更任务；不可读取时明确说明。
export async function reminderOverview(store:WechatReminderStore|undefined):Promise<string>{
  if(!store)return '';
  try{
    const failed=(await store.list()).filter(job=>job.status==='failed');
    if(!failed.length)return '';
    const lines=failed.slice(0,10).map(job=>`${job.title}（${job.start}）：${job.occurrenceExpired?'本次提醒时刻已过，未补发。':job.deliveryUncertain?'发送结果待核对，已暂停自动重发，请核对微信记录。':'发送失败，系统会按原规则重试。'}`);
    if(failed.length>10)lines.push(`另有${failed.length-10}项未展示。`);
    return '提醒状态：\n'+lines.join('\n');
  }catch{return '暂时无法读取提醒状态，请稍后再查询。';}
}
