// 单独指定微信时只调整微信推送；未指定渠道或同时要求修改日历提醒时沿用原有流程。
import type { CalendarAction } from '../contract/index.js';

const wechat = /(?:微信|wechat)\s*(?:(?:消息|推送|这边|上|里|的|提前|到点|开场|给我|发个|发|个|[\d一二两三四五六七八九十百]+分钟)\s*)*(?:提醒|通知)|(?:提醒|通知).{0,8}(?:发到|发在|走|通过|改用)(?:微信|wechat)/iu;
const calendar = /飞书|苹果|系统|本机|手机日历|日历(?:自带|的?(?:提醒|闹钟|通知))|原生|\bical\b|icloud|outlook|feishu|lark/iu;
const preserve = /^(?:但|不过)?\s*(?:保留|保持|不改|不动|别动|不取消|不要(?:改|动|关|取消)|不用(?:动|改))|(?:提醒|通知)(?:照常|照旧|保持|不变|别动|保留)/u;

// 操作和提醒值由模型及参数校验器决定，此处只限制已经获准更新的渠道。
export function isWechatOnlyReminderPatch(action: CalendarAction, source: string): boolean {
    if (action.type !== 'update_event' || action.adjustment || typeof source !== 'string') return false;
    const { patch } = action;
    const fields = Object.keys(patch).filter(key => patch[key as keyof typeof patch] !== undefined);
    if (!fields.length || !fields.every(key => key === 'reminderMinutes' || key === 'reminderAtStart')) return false;
    const clauses = source.split(/[，,。；;！!？?\n]+|(?=但|保留|保持|别动|不动|不改|不取消|不要改|不要动|不用动)/u);
    return clauses.some(clause => wechat.test(clause) && !preserve.test(clause)) &&
        !clauses.some(clause => calendar.test(clause) && !preserve.test(clause));
}
