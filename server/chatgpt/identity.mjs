// 校验 OpenAI OIDC 发现文档及 RS256 ID 令牌，不相信客户端传入的姓名或账户标识。
import { createPublicKey, verify, timingSafeEqual } from 'node:crypto';
import { ChatGPTError, settings, transport, readJson } from './http.mjs';

// 比较随机 state / nonce 时不暴露逐字符匹配时间。
export function equalSecret(a,b){if(typeof a!=='string'||typeof b!=='string')return false;const left=Buffer.from(a),right=Buffer.from(b);return left.length===right.length&&timingSafeEqual(left,right);}

// 读取官方发现配置，所有关键地址必须留在同一个官方认证来源。
export async function discovery(options={}){const config=settings(options.config),request=transport(options),data=await readJson(await request(`${config.issuer}/.well-known/openid-configuration`),config);if(data.issuer!==config.issuer)throw new ChatGPTError('discovery_failed','无法验证 ChatGPT 登录服务。');for(const field of ['authorization_endpoint','token_endpoint','jwks_uri']){let value;try{value=new URL(data[field]);}catch{throw new ChatGPTError('discovery_failed','ChatGPT 登录配置不完整。');}if(value.origin!==config.issuer||value.username||value.password)throw new ChatGPTError('discovery_failed','ChatGPT 登录配置包含无效地址。');}if(data.authorization_endpoint!==`${config.issuer}/api/accounts/authorize`||data.token_endpoint!==`${config.issuer}/api/accounts/oauth/token`)throw new ChatGPTError('discovery_failed','ChatGPT 登录接口与已支持的官方协议不符。');return data;}

// 解码 JWT 组成部分，限制单个令牌大小并拒绝无签名格式。
function decodeJwt(token){if(typeof token!=='string'||token.length>32768)throw new ChatGPTError('invalid_identity','ChatGPT 身份令牌无效。');const parts=token.split('.');if(parts.length!==3||parts.some(p=>!p||!/^[a-zA-Z0-9_-]+$/.test(p)))throw new ChatGPTError('invalid_identity','ChatGPT 身份令牌无效。');try{return{parts,header:JSON.parse(Buffer.from(parts[0],'base64url')),claims:JSON.parse(Buffer.from(parts[1],'base64url'))};}catch{throw new ChatGPTError('invalid_identity','ChatGPT 身份令牌无法读取。');}}

// 通过官方 JWKS 验证签名、发行方、受众、时间、nonce 和返回账户的一致性。
export async function verifyIdentity(token,{clientId,nonce,expectedProfile,receivedAt}={},options={}){
  const config=settings(options.config),{parts,header,claims}=decodeJwt(token),now=Date.now()/1000;
  if(header.alg!=='RS256'||typeof header.kid!=='string'||header.crit||header.jku||header.x5u)throw new ChatGPTError('invalid_identity','ChatGPT 身份令牌的签名算法无效。');
  const metadata=await discovery(options),request=transport(options),jwks=await readJson(await request(metadata.jwks_uri),config);
  if(!Array.isArray(jwks.keys))throw new ChatGPTError('identity_unavailable','暂时无法获取 ChatGPT 身份验证密钥。');
  const matches=jwks.keys.filter(key=>key.kid===header.kid&&key.kty==='RSA'&&(!key.use||key.use==='sig')&&(!key.alg||key.alg==='RS256'));
  if(matches.length!==1)throw new ChatGPTError('identity_unavailable','暂时无法找到 ChatGPT 身份验证密钥，请重新尝试登录。');
  let verified=false;try{verified=verify('RSA-SHA256',Buffer.from(`${parts[0]}.${parts[1]}`),createPublicKey({key:matches[0],format:'jwk'}),Buffer.from(parts[2],'base64url'));}catch{}
  const audience=Array.isArray(claims.aud)?claims.aud:[claims.aud],clock=receivedAt===undefined?now:receivedAt/1000;
  if(!verified||claims.iss!==config.issuer||!audience.includes(clientId)||typeof claims.sub!=='string'||!claims.sub||typeof claims.exp!=='number'||typeof claims.iat!=='number'||claims.exp<=clock-5||claims.iat>clock+5||claims.nbf!==undefined&&(typeof claims.nbf!=='number'||claims.nbf>clock+5)||claims.azp!==undefined&&claims.azp!==clientId||audience.length>1&&claims.azp!==clientId||nonce!==undefined&&!equalSecret(claims.nonce,nonce)||!Number.isFinite(clock)||clock>now+5||clock<now-31*86400)throw new ChatGPTError('invalid_identity','ChatGPT 身份验证未通过，请重新登录。');
  if(expectedProfile&&expectedProfile.id!==claims.sub)throw new ChatGPTError('account_mismatch','此次登录与原先选择的 ChatGPT 账户不同，请添加为新账户。');
  return{id:claims.sub,issuer:config.issuer,...(typeof claims.email==='string'?{email:claims.email}:{}),...(typeof claims.name==='string'?{name:claims.name}:{})};
}

// 将官方令牌响应转换为应用内部记录，scope 只能来自实际响应或刷新时保留的原授权。
export async function credentialsFromResponse(data,{clientId,hostId,nonce,previous,receivedAt=Date.now()}={},options={}){
  const config=settings(options.config),scope=typeof data.scope==='string'?data.scope:previous?.scope;
  const sharing=typeof scope==='string'&&scope.split(/\s+/).includes('chatgpt.tokens.use.direct'),access=data.access_token,refresh=data.refresh_token||previous?.refreshToken;
  if(typeof scope!=='string'||sharing&&(typeof access!=='string'||!access||typeof refresh!=='string'||!refresh)||access!==undefined&&(typeof access!=='string'||!access||data.token_type?.toLowerCase()!=='bearer'||!Number.isFinite(Number(data.expires_in))||Number(data.expires_in)<=0))throw new ChatGPTError('invalid_credentials','ChatGPT 没有返回可续期的授权信息，请重新登录并允许套餐使用。');
  if(!data.id_token&&!previous)throw new ChatGPTError('invalid_identity','ChatGPT 登录没有返回身份令牌。');
  const profile=data.id_token?await verifyIdentity(data.id_token,{clientId,nonce,expectedProfile:previous?.profile,receivedAt},options):previous.profile;
  return{clientId,hostId,accessToken:access,refreshToken:refresh,idToken:data.id_token||previous?.idToken,expiresAt:access?receivedAt+Number(data.expires_in)*1000:0,scope,tokenType:'Bearer',issuer:config.issuer,profile,receivedAt,idTokenReceivedAt:data.id_token?receivedAt:previous?.idTokenReceivedAt,...(data.earliest_refresh_at!==undefined?{earliestRefreshAt:data.earliest_refresh_at}:{}),savedAt:new Date(receivedAt).toISOString()};
}
