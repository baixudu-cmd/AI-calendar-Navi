// 运行本机回调的官方 SIWC 授权；此模块只在 Electron 主进程调用，不把凭据交给页面。
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { ChatGPTError, settings, tokenRequest } from './http.mjs';
import { discovery, equalSecret, credentialsFromResponse } from './identity.mjs';

// 检查正式客户端标识，首次动态入口不能保存为已注册客户端。
export function validClientId(value){return typeof value==='string'&&/^[a-zA-Z0-9_.:-]{3,240}$/.test(value)&&value!=='dynamic_agent_client';}
// 检查主机标识；调用方应先生成并保存各自运行环境的稳定值。
export function validateHostId(value){if(typeof value!=='string'||value.length<8||value.length>240||/[\s\u0000-\u001f]/.test(value))throw new ChatGPTError('invalid_host_id','请先生成并保存此运行环境的 ChatGPT 主机标识。');return value;}
// 判断官方令牌响应是否真正允许使用套餐，不能用回调 scope 代替。
export function sharingAllowed(scope){return typeof scope==='string'&&scope.split(/\s+/).includes('chatgpt.tokens.use.direct');}

// 在随机本机端口接收一次授权；fetch 和超时配置只用于可控测试及常规连接设置。
export async function beginSignIn({hostId,registration,onRegistration,onCredentials,requestPlanConsent=false,serveLaunchPage=false,fetch,config:input}={}){
  validateHostId(hostId);const config=settings(input),options={fetch,config},metadata=await discovery(options);
  if(registration&&!validClientId(registration.clientId))throw new ChatGPTError('invalid_registration','保存的 ChatGPT 注册信息无效。');
  const random=()=>randomBytes(32).toString('base64url'),state=random(),nonce=random(),verifier=random(),challenge=createHash('sha256').update(verifier).digest('base64url');
  let settle,fail,finished=false,processing=false,timer,authorizationUrl;
  const completion=new Promise((resolve,reject)=>{settle=resolve;fail=reject;});
  // 主进程通常先打开浏览器再等待 completion，提前处理拒绝避免未捕获 Promise。
  completion.catch(()=>{});
  // 终结时关闭回调端口；已开始的请求不会把凭据写进浏览器回应。
  function finish(error,value){if(finished)return;finished=true;clearTimeout(timer);server.close();if(error)fail(error);else settle(value);}
  // 输出固定本地结果页，任何错误与令牌细节都留在主进程。
  function reply(response,status,text){response.writeHead(status,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'",'Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'});response.end(text);}
  const server=createServer(async(request,response)=>{
    let url;try{url=new URL(request.url,`http://127.0.0.1:${server.address().port}`);}catch{reply(response,400,'授权回调地址无效。');return;}
    if(request.method!=='GET'){reply(response,405,'此地址只接受授权回调。');return;}
    if(serveLaunchPage&&url.pathname==='/auth/start'&&request.headers.host===`127.0.0.1:${server.address().port}`&&authorizationUrl){response.writeHead(302,{Location:authorizationUrl,'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});response.end();return;}
    if(url.pathname!==config.callbackPath){reply(response,404,'没有这个页面。');return;}
    if(request.headers.host!==`127.0.0.1:${server.address().port}`||!equalSecret(url.searchParams.get('state'),state)){reply(response,400,'授权校验未通过，请返回 Navi。');return;}
    if(processing||finished){reply(response,409,'此授权回调已经处理。');return;}processing=true;
    try{
      if(url.searchParams.has('error'))throw new ChatGPTError(url.searchParams.get('error')==='access_denied'?'access_denied':'oauth_failed',url.searchParams.get('error')==='access_denied'?'你取消了 ChatGPT 授权。':'ChatGPT 登录未完成，请重新尝试。');
      const code=url.searchParams.get('code'),returnedClient=url.searchParams.get('client_id'),clientId=returnedClient||registration?.clientId;
      if(!code||code.length>8192||!validClientId(clientId)||registration&&returnedClient&&returnedClient!==registration.clientId)throw new ChatGPTError('invalid_callback','ChatGPT 授权回调缺少注册信息，或与所选账户不一致。');
      const nextRegistration={clientId,hostId,issuer:config.issuer,...(registration?.profile?{profile:registration.profile}:{})};
      await onRegistration?.(nextRegistration);
      if(finished)throw new ChatGPTError('cancelled','你取消了 ChatGPT 登录。');
      const data=await tokenRequest({grant_type:'authorization_code',client_id:clientId,code,code_verifier:verifier,redirect_uri:redirectUri,resource:config.resource},options);
      if(typeof data.id_token!=='string'||!data.id_token)throw new ChatGPTError('invalid_identity','ChatGPT 登录没有返回身份令牌。');
      const credentials=await credentialsFromResponse(data,{clientId,hostId,nonce,previous:registration?.profile?{profile:registration.profile}:undefined},options);
      if(finished)throw new ChatGPTError('cancelled','你取消了 ChatGPT 登录。');
      await onCredentials?.(credentials);reply(response,200,sharingAllowed(credentials.scope)?'ChatGPT 已连接。你可以关闭此页面并返回 Navi。':'ChatGPT 身份已连接，但套餐使用尚未获准。请返回 Navi 查看提示。');finish(undefined,credentials);
    }catch(error){reply(response,400,'ChatGPT 授权未完成。请返回 Navi 查看提示。');finish(error instanceof ChatGPTError?error:new ChatGPTError('sign_in_failed','ChatGPT 登录信息没有保存，请重新尝试。'));}
  });
  server.headersTimeout=10000;server.requestTimeout=15000;server.maxConnections=8;
  await new Promise((resolve,reject)=>{server.once('error',()=>reject(new ChatGPTError('callback_unavailable','无法启动本机 ChatGPT 授权回调。')));server.listen(0,'127.0.0.1',resolve);});
  server.on('error',()=>finish(new ChatGPTError('callback_unavailable','本机 ChatGPT 授权回调已中断。')));
  const redirectUri=`http://127.0.0.1:${server.address().port}${config.callbackPath}`;
  timer=setTimeout(()=>finish(new ChatGPTError('sign_in_timeout','ChatGPT 登录等待已超时，请重新登录。')),config.signInTimeoutMs);
  const params=new URLSearchParams({client_id:registration?.clientId||'dynamic_agent_client',ext_agent_host_id:hostId,response_type:'code',redirect_uri:redirectUri,scope:config.requestedScope,resource:config.resource,state,nonce,code_challenge_method:'S256',code_challenge:challenge});
  if(!registration)params.set('agent_name_hint',config.agentName);
  if(registration?.idToken)params.set('id_token_hint',registration.idToken);
  if(registration?.profile?.email)params.set('login_hint',registration.profile.email);
  // 只有用户主动选择开启套餐使用时才重新展示同意页面。
  if(requestPlanConsent)params.set('prompt','consent');
  authorizationUrl=`${metadata.authorization_endpoint}?${params}`;
  return{authorizationUrl,callbackPort:server.address().port,completion,cancel:()=>finish(new ChatGPTError('cancelled','你取消了 ChatGPT 登录。'))};
}
