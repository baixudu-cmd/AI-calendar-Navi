// 读取官方 SIWC 配置并处理有限 HTTP 请求，不记录访问令牌、授权代码或原始请求。
import { readFileSync } from 'node:fs';
export const defaults=Object.freeze(JSON.parse(readFileSync(new URL('./config.json',import.meta.url),'utf8')));

export class ChatGPTError extends Error {
  // 返回可展示的错误和有限诊断字段，保留实际状态但不泄露凭据。
  constructor(code,message,{status,requestId,details}={}){super(message);this.name='ChatGPTError';this.code=code;if(status!==undefined)this.status=status;if(requestId)this.requestId=requestId;if(details)this.details=details;}
}

// 固定官方认证与推理来源，调用方只能调整超时和模型候选等非协议参数。
export function settings(input={}){const config={...defaults,...input};for(const key of ['issuer','resource','callbackPath','requestedScope'])if(config[key]!==defaults[key])throw new ChatGPTError('invalid_config','ChatGPT 连接只能使用官方 SIWC 地址和权限。');return config;}

// 读取有限响应正文，避免服务端异常数据无限占用内存。
export async function limitedText(response,maxBytes){const chunks=[];let total=0;if(response.body?.getReader){const reader=response.body.getReader();try{for(;;){const item=await reader.read();if(item.done)break;total+=item.value.byteLength;if(total>maxBytes)throw new ChatGPTError('response_limit','ChatGPT 返回的数据超过允许大小。');chunks.push(Buffer.from(item.value));}}finally{await reader.cancel().catch(()=>{});}return Buffer.concat(chunks).toString('utf8');}const text=await response.text();if(Buffer.byteLength(text)>maxBytes)throw new ChatGPTError('response_limit','ChatGPT 返回的数据超过允许大小。');return text;}

// 去掉异常文本中的所有调用方令牌，诊断只保留标准错误代码和字段名。
function diagnostic(value){return typeof value==='string'&&/^[a-zA-Z0-9_.\[\]-]{1,120}$/.test(value)?value:undefined;}

// 区分授权、配额、地区和临时故障，不改走其他计费来源。
export function responseError(response,body){const details={bodyType:body&&typeof body==='object'?(body.error?'error':Object.hasOwn(body,'detail')?'detail':'object'):'non_json',providerCode:diagnostic(body?.error?.code||body?.error),param:diagnostic(body?.error?.param)};const status=response.status,code=details.providerCode||`http_${status}`;const message=status===401?'ChatGPT 授权未被接受，请重新登录或检查套餐使用权限。':status===403?'ChatGPT 拒绝了此请求，请检查账户、工作区或服务地区限制。':status===429?'ChatGPT 当前用量已达限制，请稍后再试。':status===503?'ChatGPT 套餐调用暂时不可用，请稍后再试。':status>=500?'ChatGPT 服务暂时出现故障，请稍后再试。':'ChatGPT 请求失败，请检查连接配置。';return new ChatGPTError(code,message,{status,requestId:response.headers.get('x-request-id')||undefined,details});}

// 请求官方固定来源；禁止自动重试和任何重定向，避免授权信息转发。
export function transport({fetch:fetchImpl=globalThis.fetch,config:input}={}){const config=settings(input);return async function request(url,init={},timeoutMs=config.requestTimeoutMs){const parsed=new URL(url);if(![config.issuer,new URL(config.resource).origin].includes(parsed.origin)||parsed.username||parsed.password)throw new ChatGPTError('unsafe_endpoint','ChatGPT 连接地址无效。');let response;try{response=await fetchImpl(parsed.href,{...init,redirect:'error',signal:AbortSignal.timeout(timeoutMs)});}catch(error){throw new ChatGPTError(error.name==='AbortError'||error.name==='TimeoutError'?'timeout':'network_error',error.name==='AbortError'||error.name==='TimeoutError'?'ChatGPT 请求超时，系统没有重发请求。':'无法连接 ChatGPT，系统没有重发请求。');}return response;};}

// 解析小型 JSON 响应，并保留失败响应的安全诊断。
export async function readJson(response,config=defaults){let body;try{body=JSON.parse(await limitedText(response,config.maxJsonBytes));}catch(error){if(error instanceof ChatGPTError)throw error;if(!response.ok)throw responseError(response);throw new ChatGPTError('invalid_response','ChatGPT 返回了无法读取的数据。');}if(!response.ok)throw responseError(response,body);if(!body||typeof body!=='object'||Array.isArray(body))throw new ChatGPTError('invalid_response','ChatGPT 返回的数据格式无效。');return body;}

// 向发现文档指定的令牌接口发送表单，不附带 API Key 或客户端密钥。
export async function tokenRequest(fields,options={}){const config=settings(options.config),request=transport(options);return readJson(await request(`${config.issuer}/api/accounts/oauth/token`,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',Accept:'application/json'},body:new URLSearchParams(fields).toString()}),config);}
