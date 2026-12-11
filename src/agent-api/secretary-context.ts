// 将历史安排和常用业务词交给模型参考；它们不能替代当前日历或直接提供写入权限。
import type {CalendarAgentRequest} from './types.js';
import {loadConfirmedMemoryContext,type ConfirmedMemoryContext} from '../confirmed-memory/index.js';
import {buildSecretaryProfile,selectSecretaryContext,type SecretaryContext} from '../secretary-memory/index.js';
import {selectBusinessWordHints,type BusinessWordHints} from '../secretary-memory/business-vocabulary.js';
// 词表优先保留完整名称，历史卡片不足预算时整条让位，不截断人名或公司名。
function attachWordHints(context:SecretaryContext,hints:BusinessWordHints|undefined):SecretaryContext{
 if(!hints?.matches.length)return context;
 const output={...context,matches:[...context.matches],wordHints:hints};
 while(Buffer.byteLength(JSON.stringify(output),'utf8')>context.limits.bytes&&output.matches.length){output.matches.pop();output.contextPartial=true;}
 if(Buffer.byteLength(JSON.stringify(output),'utf8')>context.limits.bytes)return {...context,contextPartial:true};
 return output;
}
// 预算不足先让历史卡片和未确认词候选让位，不截断已确认名称。
function attachConfirmedMemory(context:SecretaryContext,memory:ConfirmedMemoryContext):SecretaryContext{
 const output:SecretaryContext={...context,matches:[...context.matches],...(context.wordHints?{wordHints:{...context.wordHints,matches:[...context.wordHints.matches]}}:{}),confirmedMemory:memory};
 const tooLarge=()=>Buffer.byteLength(JSON.stringify(output),'utf8')>context.limits.bytes;
 while(tooLarge()&&output.matches.length){output.matches.pop();output.contextPartial=true;}
 while(tooLarge()&&output.wordHints?.matches.length){output.wordHints.matches.pop();output.wordHints.partial=true;output.contextPartial=true;}
 if(tooLarge())return {...context,confirmedMemory:{...memory,entries:[],partial:true},contextPartial:true};
 return output;
}
// 只读取有限词表；缺失或损坏时不猜词，也不妨碍原日程功能。
async function loadWordHints(input:CalendarAgentRequest):Promise<BusinessWordHints|undefined>{
 if(!input.businessVocabularySource)return;
 try{const vocabulary=await input.businessVocabularySource.load();return vocabulary?selectBusinessWordHints({text:input.text,vocabulary}):undefined;}
 catch{console.warn('业务常用词暂时不可读，本轮沿用用户原文。');return;}
}
// 每轮读取最新观察并按当前交代检索，外部词表与日历历史分别校验。
export async function loadSecretaryContext(input:CalendarAgentRequest):Promise<SecretaryContext|undefined>{
 if(input.secretaryContext)return input.secretaryContext;
 if(!input.secretaryProfileSource&&!input.memoryDreamStore&&!input.businessVocabularySource&&!input.confirmedMemoryStore)return;
    // 四份资料彼此独立，同时读取；拼装顺序仍按原来的资料优先级。
    const [history, profileResult, hints, memory] = await Promise.all([
        Promise.resolve().then(() => input.memoryDreamStore?.load()).catch(() => { console.warn('历史业务记录暂时不可读，本轮只用已有上下文。'); }),
        Promise.resolve().then(() => input.secretaryProfileSource?.load()).catch(() => { console.warn('历史安排暂时不可读，本轮不推测习惯。'); }),
        loadWordHints(input),
        input.confirmedMemoryStore ? loadConfirmedMemoryContext(input.confirmedMemoryStore, { text: input.text, maxBytes: 2048 }) : undefined,
    ]);
    const observations = history?.observations || [];
    const profile = profileResult || buildSecretaryProfile({ events: [], observations, now: input.now || new Date().toISOString(), timezone: input.timezone || 'Asia/Shanghai', coverage: { complete: false, sourceErrorCount: 1 } });
 const context=selectSecretaryContext({text:input.text,profile,observations,now:input.now||new Date().toISOString()});
    const withWords = attachWordHints(context, hints);
    return memory ? attachConfirmedMemory(withWords, memory) : withWords;
}
