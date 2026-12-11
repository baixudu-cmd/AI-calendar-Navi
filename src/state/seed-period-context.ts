// 待办转日历只借用真实活跃来源自己的粗时段；本轮日期、标题和钟点仍独立校验。
import type {ShortTermState} from './index.js';
import {validClarifyWindow,draftPeriodEvidence} from '../contract/clarify-draft.js';
import {hasStartTimeEvidence} from '../tool-contract/time-evidence.js';
// 只为唯一、同名且日期不冲突的真实待办构造证据，不按用户句式选择意图。
export function prepareSeedPeriodContext(args:Record<string,unknown>,request:{text:string;state:ShortTermState}):{arguments:Record<string,unknown>;sourceText:string;timeEvidence:string}|undefined{
 const ids=args.sourceIds;
 if(!Array.isArray(ids)||ids.length!==1||typeof ids[0]!=='string'||!ids[0].startsWith('seed_'))return;
 const matches=(request.state.seed_items||[]).filter(item=>item.seedId===ids[0]);
 if(matches.length!==1)return;
 const seed=matches[0];
 if(seed.status!==undefined||!validClarifyWindow(seed.preferredWindow)||args.title!==seed.title||typeof args.date!=='string'||seed.targetDate!==undefined&&seed.targetDate!==args.date)return;
 const evidence=args.startTimeEvidence;
 // 用户本轮明确给出的新时段优先，不能让旧待办偏好覆盖本轮修正。
 if(typeof evidence==='string'&&(/凌晨|午夜|深夜|夜里|清晨|早晨|上午|早上|明早|下午|中午|傍晚|晚上|夜晚/.test(evidence)||evidence.normalize('NFKC').trim()===args.startTime)&&hasStartTimeEvidence(args,request.text))return;
 const joined=draftPeriodEvidence(seed.preferredWindow,args,request.text);
 return {arguments:{...args,startTimeEvidence:joined},sourceText:joined+'；\n'+request.text,timeEvidence:joined};
}
