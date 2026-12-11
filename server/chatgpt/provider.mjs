// 在独立服务器保管 SIWC 会话、续期和推理；不会读取 Codex 凭据或改用其他计费来源。
import { createHash } from 'node:crypto';
import { ChatGPTError, settings, transport, readJson, limitedText, responseError, tokenRequest } from './http.mjs';
import { verifyIdentity, credentialsFromResponse } from './identity.mjs';
import { validClientId, validateHostId, sharingAllowed } from './sign-in.mjs';
import { consumeResponseStream } from './stream.mjs';
import { validPromptCacheKey, validReasoningEffort } from '../model-request-options.mjs';
import { isBoundedVisionRequest, VISION_REQUEST_BYTES } from '../model-image-request.mjs';
const credentialQueues=new Map();

// 同一常驻进程中的同一会话串行续期；宿主只允许一个进程持有账户状态。
async function serialize(key,work){const previous=credentialQueues.get(key)||Promise.resolve();const current=previous.catch(()=>{}).then(work);credentialQueues.set(key,current);try{return await current;}finally{if(credentialQueues.get(key)===current)credentialQueues.delete(key);}}
// 只返回账户展示信息，令牌、原始 JWT 和刷新状态细节不进入页面。
function publicProfile(credential){if(!credential?.profile)return null;const profile=credential.profile,email=profile.email?.replace(/^(.{1,2})[^@]*(@.*)$/,'$1***$2');return{id:createHash('sha256').update(`${credential.issuer}|${credential.clientId}|${profile.id}`).digest('hex').slice(0,20),...(profile.name?{name:profile.name}:{}),...(email?{email}:{})};}
// 检查存储记录，不把缺失授权当作可用连接。
function validateRecord(value,{requireSharing=true}={}){if(!value||!validClientId(value.clientId)||typeof value.scope!=='string'||!Number.isFinite(value.expiresAt)||typeof value.profile?.id!=='string'||value.issuer!=='https://auth.openai.com')throw new ChatGPTError('not_connected','请先使用 ChatGPT 登录并允许 Navi 使用套餐额度。');if(requireSharing&&!sharingAllowed(value.scope))throw new ChatGPTError('sharing_not_enabled','当前 ChatGPT 连接没有获得套餐使用权限。');if((requireSharing||sharingAllowed(value.scope))&&(typeof value.accessToken!=='string'||!value.accessToken||typeof value.refreshToken!=='string'||!value.refreshToken))throw new ChatGPTError('invalid_credentials','ChatGPT 套餐使用需要有效访问令牌和刷新令牌。');return value;}
// 从用户设定和真实账号目录中选择模型；目录可见只代表候选，实际完成请求后才记为已验证。
function selectModel(models,mode,config){const thinking=['thinking','complex','plan'].includes(mode),configured=config.modelByMode?.[thinking?'thinking':'fast'],candidates=configured?[configured]:(thinking?config.thinkingCandidates:config.fastCandidates);const selected=candidates.map(slug=>models.find(model=>model.slug===slug)).find(Boolean);if(!selected)throw new ChatGPTError('model_unavailable','当前 ChatGPT 账户没有配置中的模型，请刷新模型列表并重新选择。');const effort=thinking?config.thinkingReasoningEffort:config.fastReasoningEffort;if(!validReasoningEffort(effort))throw new ChatGPTError('invalid_config','ChatGPT 推理级别配置无效。');return{model:selected.slug,displayName:selected.displayName,reasoningEffort:effort};}
// 转换已有对话的角色，避免 SIWC 拒绝显式 system 消息。
function responseInput(messages, maximum) {
  if (!Array.isArray(messages) || !messages.length || Buffer.byteLength(JSON.stringify(messages)) > maximum) {
    throw new ChatGPTError('invalid_input', 'ChatGPT 对话为空或超过允许大小。');
  }
  return messages.map(message => {
    const role = message.role === 'system' ? 'developer' : message.role;
    if (!['developer', 'user', 'assistant'].includes(role) || typeof message.content !== 'string' && !Array.isArray(message.content)) {
      throw new ChatGPTError('invalid_input', 'ChatGPT 对话内容格式无效。');
    }
    if (Array.isArray(message.content) && message.content.some(item => !item || !['input_text', 'input_image', 'input_file', 'output_text'].includes(item.type))) {
      throw new ChatGPTError('invalid_input', 'ChatGPT 对话包含暂不支持的附件类型。');
    }
    return { role, content: structuredClone(message.content) };
  });
}

// 创建 provider；宿主必须传入独立的加密存储和 VM 主机标识。
export function createChatGPTProvider({secretStore,hostId,config:input,fetch,log=message=>console.warn(message)}={}){
  validateHostId(hostId);if(!secretStore||typeof secretStore.get!=='function'||typeof secretStore.set!=='function')throw new ChatGPTError('invalid_store','ChatGPT 需要独立的加密凭据存储。');
  const config=settings(input),options={fetch,config},request=transport(options),key=config.credentialStoreKey,queueKey=`${hostId}:${key}`;
  const catalogs=new Map();
  // 同时绑定发行方、客户端和已验证账户；旧的仅客户端缓存不能证明身份。
  function accountIdentity(current){return{issuer:current.issuer,clientId:current.clientId,profileId:current.profile.id};}
  // 只使用身份摘要作为存储槽名称，避免把账户标识写进诊断日志。
  function accountKey(base,current){return`${base}:${createHash('sha256').update(JSON.stringify(accountIdentity(current))).digest('hex')}`;}
  // 存储槽与内容双重核对，避免错置缓存继承验证或用户偏好。
  function sameAccount(saved,current){return saved?.identity?.issuer===current.issuer&&saved.identity.clientId===current.clientId&&saved.identity.profileId===current.profile.id;}
  // 在宿主锁保护下读取和刷新；先保存轮换检查点，再验证可能需要联网的 ID token。
  async function credentials(){return serialize(queueKey,async()=>{
    let current=validateRecord(await secretStore.get(key));
    if(current.pendingRefresh){const pending=current.pendingRefresh;const next=await credentialsFromResponse(pending.response,{clientId:current.clientId,hostId,previous:current,receivedAt:pending.receivedAt},options);const{pendingRefresh,...clean}=next;await secretStore.set(key,clean);current=validateRecord(clean);}
    if(current.requiresSignIn)throw new ChatGPTError('auth_required','ChatGPT 会话已经失效，请重新登录。');
    if(current.expiresAt>Date.now()+60000)return current;
    let data;try{data=await tokenRequest({grant_type:'refresh_token',client_id:current.clientId,refresh_token:current.refreshToken,resource:config.resource},options);}catch(error){if(error.code==='invalid_grant'||error.status===401){await secretStore.set(key,{...current,requiresSignIn:true});throw new ChatGPTError('auth_required','ChatGPT 会话已经失效，请重新登录。',{status:error.status,requestId:error.requestId});}throw error;}
    const pending={response:data,receivedAt:Date.now()};await secretStore.set(key,{...current,pendingRefresh:pending});
    const next=await credentialsFromResponse(data,{clientId:current.clientId,hostId,previous:current,receivedAt:pending.receivedAt},options);validateRecord(next);await secretStore.set(key,next);return next;
  });}
  // 每个账户单独恢复目录；没有完整身份绑定的旧缓存保留在原槽中但不再使用。
  async function restoreCatalog(current){
    const storageKey=accountKey(config.modelCatalogStoreKey,current);
    let state=catalogs.get(storageKey);
    if(!state){
      state={storageKey,identity:accountIdentity(current),catalog:[],catalogAt:0,actualSelection:null,verifiedModels:new Set()};
      catalogs.set(storageKey,state);
      state.ready=(async()=>{const saved=await secretStore.get(storageKey);if(sameAccount(saved,current)&&Array.isArray(saved.models)&&Number.isFinite(saved.checkedAt)){state.catalog=saved.models;state.catalogAt=saved.checkedAt;state.actualSelection=saved.selection||null;state.verifiedModels=new Set(state.catalog.filter(model=>model.verified).map(model=>model.slug));}})();
    }
    try{await state.ready;}catch(error){catalogs.delete(storageKey);throw error;}
    return state;
  }
  // 目录是非关键缓存，保存失败只记固定提示，不丢掉已经完成的推理或暴露错误正文。
  async function saveCatalog(state){try{await secretStore.set(state.storageKey,{identity:state.identity,models:state.catalog.map(model=>({...model,verified:state.verifiedModels.has(model.slug)})),checkedAt:state.catalogAt,selection:state.actualSelection});}catch{try{log('Navi 无法保存 ChatGPT 模型目录缓存');}catch{}}}
  // 用户模型偏好按完整账户身份保存，不继承身份不明的旧偏好。
  async function modelConfig(current){const saved=await secretStore.get(accountKey(config.modelPreferenceStoreKey,current));return sameAccount(saved,current)?{...config,modelByMode:saved.modelByMode,fastReasoningEffort:saved.fastReasoningEffort||config.fastReasoningEffort,thinkingReasoningEffort:saved.thinkingReasoningEffort||config.thinkingReasoningEffort}:config;}
  // 查询同一令牌授权的当前目录；并发请求只修改所属账户的缓存。
  async function availableModels(force=false){const current=await credentials(),state=await restoreCatalog(current);if(!force&&state.catalogAt&&Date.now()-state.catalogAt<config.catalogTtlMs)return{current,models:state.catalog,state};const body=await readJson(await request(`${config.resource}/models`,{headers:{Authorization:`Bearer ${current.accessToken}`,Accept:'application/json'}}),config);if(!Array.isArray(body.models))throw new ChatGPTError('invalid_catalog','ChatGPT 没有返回账号模型目录。');state.catalog=body.models.filter(model=>model.visibility==='list').map(model=>{if(typeof model.slug!=='string'||typeof model.display_name!=='string')throw new ChatGPTError('invalid_catalog','ChatGPT 模型目录包含无效条目。');const previous=state.catalog.find(saved=>saved.slug===model.slug);return{slug:model.slug,displayName:model.display_name,visibility:'list',verified:state.verifiedModels.has(model.slug),...(previous?.actualModel?{actualModel:previous.actualModel}:{}),verifiedReasoningEfforts:previous?.verifiedReasoningEfforts||[]};});state.catalogAt=Date.now();await saveCatalog(state);return{current,models:state.catalog,state};}
  // 生成页面需要的两档配置，不把目录可见说成真实推理已经成功。
  async function modelStatus(current,state){const configured=await modelConfig(current),result={fast:false,thinking:false,fastReasoningEffort:configured.fastReasoningEffort,thinkingReasoningEffort:configured.thinkingReasoningEffort};for(const mode of ['fast','thinking']){try{const selected=selectModel(state.catalog,mode,configured);result[mode+'Name']=selected.displayName;result[mode+'Model']=selected.model;result[mode+'Available']=true;result[mode]=(state.catalog.find(model=>model.slug===selected.model)?.verifiedReasoningEfforts||[]).includes(selected.reasoningEffort);}catch{result[mode+'Name']='尚未选择可用模型';result[mode+'Available']=false;}}return result;}
  // 统一提交一次 Responses 请求，工具由调用端执行，服务只返回模型的选择。
  async function infer(inputMessages,{mode='fast',focus,tools,toolChoice,parallelToolCalls,allowToolCalls=false}={}, {responseFormat,reasoningEffort:override,promptCacheKey}={}) {
    const {current,models,state}=await availableModels(),selection=selectModel(models,mode,await modelConfig(current));
    const reasoningEffort = override ?? selection.reasoningEffort;
    const body={model:selection.model,input:inputMessages,reasoning:{effort:reasoningEffort},store:false,stream:true};
    if (promptCacheKey !== undefined) body.prompt_cache_key = promptCacheKey;
    if (responseFormat) body.text = { format: { type: responseFormat } };
    if(typeof focus==='string'&&focus)body.instructions=`本次请求的 Focus 为 ${focus.slice(0,80)}。请遵守对话中规定的权限和确认要求。`;
    if(tools?.length)body.tools=[{type:'namespace',name:'functions',description:'由调用客户端提供和执行的工具。',tools}];
    if(toolChoice!==undefined)body.tool_choice=typeof toolChoice==='object'?{...toolChoice,namespace:'functions'}:toolChoice;
    if(parallelToolCalls!==undefined)body.parallel_tool_calls=parallelToolCalls;
    const response=await request(`${config.resource}/responses`,{method:'POST',headers:{Authorization:`Bearer ${current.accessToken}`,'Content-Type':'application/json',Accept:'text/event-stream'},body:JSON.stringify(body)},config.inferenceTimeoutMs);
    if(!response.ok){let errorBody;try{errorBody=JSON.parse(await limitedText(response,config.maxJsonBytes));}catch{}throw responseError(response,errorBody);}
    const result=await consumeResponseStream(response,{config,allowToolCalls});
    if(result.output?.some(item=>item.type==='function_call'&&item.namespace&&item.namespace!=='functions'))throw new ChatGPTError('invalid_tool_call','ChatGPT 返回了未知工具范围，尚未执行工具。');
    state.verifiedModels.add(selection.model);state.catalog=state.catalog.map(model=>model.slug===selection.model?{...model,actualModel:result.model||selection.model,verifiedReasoningEfforts:[...new Set([...(model.verifiedReasoningEfforts||[]),reasoningEffort])]}:model);
    state.actualSelection={...selection,reasoningEffort,requestedModel:selection.model,model:result.model||selection.model,verified:true};await saveCatalog(state);
    return{...result,model:result.model||selection.model,requestedModel:selection.model,displayName:selection.displayName,reasoningEffort};
  }
  return{
    // 只读加密存储和缓存，不续期、不发模型请求；过期令牌与目录单独标记。
    async status(){const stored=await secretStore.get(key);if(!stored)return{connected:false,sharing:false,profile:null,models:{fast:false,thinking:false},modelCatalog:[],catalogLoaded:false,selection:null};let valid;try{valid=validateRecord(stored,{requireSharing:false});}catch{return{connected:false,sharing:false,profile:null,models:{fast:false,thinking:false},modelCatalog:[],catalogLoaded:false,selection:null};}const state=await restoreCatalog(valid);return{connected:!valid.requiresSignIn,sharing:!valid.requiresSignIn&&sharingAllowed(valid.scope),profile:publicProfile(valid),hostId:createHash('sha256').update(hostId).digest('hex').slice(0,12),expiresAt:valid.expiresAt,needsRefresh:valid.expiresAt<=Date.now()+60000,pendingVerification:!!valid.pendingRefresh,models:await modelStatus(valid,state),modelCatalog:state.catalog.map(model=>({...model,verified:state.verifiedModels.has(model.slug)})),catalogLoaded:!!state.catalogAt,catalogCheckedAt:state.catalogAt||null,selection:state.actualSelection};},
    // 校验经 SSH 转入的身份，允许身份登录但未开通套餐时显示 sharing:false。
    async importCredentials(value){validateRecord(value,{requireSharing:false});if(typeof value.idToken!=='string'||!value.idToken)throw new ChatGPTError('invalid_identity','转入的 ChatGPT 连接缺少已验证身份令牌。');const profile=await verifyIdentity(value.idToken,{clientId:value.clientId,expectedProfile:value.profile,receivedAt:value.idTokenReceivedAt||value.receivedAt},options);const saved={clientId:value.clientId,hostId,issuer:config.issuer,profile,accessToken:value.accessToken,refreshToken:value.refreshToken,idToken:value.idToken,expiresAt:value.expiresAt,scope:value.scope,tokenType:'Bearer',receivedAt:value.receivedAt||Date.now(),idTokenReceivedAt:value.idTokenReceivedAt||value.receivedAt||Date.now(),savedAt:new Date().toISOString(),...(value.earliestRefreshAt!==undefined?{earliestRefreshAt:value.earliestRefreshAt}:{})};await serialize(queueKey,()=>secretStore.set(key,saved));return this.status();},
    // 显式刷新真实目录；返回的数据不含令牌。
    async listModels(){const{models,state}=await availableModels(true);return models.map(model=>({...model,verified:state.verifiedModels.has(model.slug)}));},
    // 只接受最近真实目录中的模型，不允许页面提交任意未获准模型名称。
    async configureModels({fastModel,thinkingModel,fastReasoningEffort,thinkingReasoningEffort}={}){const{current,models}=await availableModels();const previous=await modelConfig(current),selected={fast:fastModel||selectModel(models,'fast',previous).model,thinking:thinkingModel||selectModel(models,'thinking',previous).model};for(const slug of Object.values(selected))if(!models.some(model=>model.slug===slug))throw new ChatGPTError('model_unavailable','所选模型不在此 ChatGPT 账户的当前目录中。');const next={identity:accountIdentity(current),modelByMode:selected,fastReasoningEffort:fastReasoningEffort||previous.fastReasoningEffort,thinkingReasoningEffort:thinkingReasoningEffort||previous.thinkingReasoningEffort};selectModel(models,'fast',{...config,...next});selectModel(models,'thinking',{...config,...next});await secretStore.set(accountKey(config.modelPreferenceStoreKey,current),next);return this.status();},
    // 每个调用最多提交一次 Responses 请求，失败后交由用户决定下一步。
    async complete(messages,options={}){return infer(responseInput(messages,config.maxInputBytes),options);},
    // 原生工具调用专供服务器网关，不能读取凭据，也不能指定任意推理端点。
    async completeProtocol({messages,tools,toolChoice,parallelToolCalls,mode='fast',responseFormat,reasoningEffort,promptCacheKey}={}) {
      const maximum = isBoundedVisionRequest({ messages, tools }) ? VISION_REQUEST_BYTES : config.maxInputBytes;
      if(!['fast','thinking'].includes(mode)||!Array.isArray(messages)||!messages.length||Buffer.byteLength(JSON.stringify({messages,tools}))>maximum)throw new ChatGPTError('invalid_input','模型请求为空、过大或模式无效。');
      if (reasoningEffort !== undefined && !validReasoningEffort(reasoningEffort)) throw new ChatGPTError('invalid_input','模型推理级别无效。');
      if (promptCacheKey !== undefined && !validPromptCacheKey(promptCacheKey)) throw new ChatGPTError('invalid_input','模型缓存键格式无效。');
      if (responseFormat !== undefined && (responseFormat !== 'json_object' || tools !== undefined || toolChoice !== undefined || parallelToolCalls !== undefined)) {
        throw new ChatGPTError('invalid_input','只支持纯文字回复使用 JSON 对象格式。');
      }
      const input=messages.map(item=>{
        if(item?.type==='function_call'){
          if(typeof item.call_id!=='string'||!item.call_id||typeof item.name!=='string'||!/^[a-zA-Z0-9_-]{1,64}$/.test(item.name)||typeof item.arguments!=='string')throw new ChatGPTError('invalid_input','历史工具调用格式无效。');
          return{type:'function_call',call_id:item.call_id,name:item.name,arguments:item.arguments,namespace:'functions'};
        }
        if(item?.type==='function_call_output'){
          if(typeof item.call_id!=='string'||!item.call_id||typeof item.output!=='string'&&(!Array.isArray(item.output)||item.output.some(part=>!part||!['input_text','input_image'].includes(part.type))))throw new ChatGPTError('invalid_input','工具结果格式无效。');
          return{type:'function_call_output',call_id:item.call_id,output:item.output};
        }
        return responseInput([item],maximum)[0];
      });
      if(tools!==undefined&&(!Array.isArray(tools)||tools.length>128||tools.some(tool=>tool?.type!=='function'||typeof tool.name!=='string'||!/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name)||!tool.parameters||typeof tool.parameters!=='object'||Array.isArray(tool.parameters))))throw new ChatGPTError('invalid_input','只支持有效的客户端函数工具。');
      if(toolChoice!==undefined&&!['auto','none','required'].includes(toolChoice)&&!(toolChoice&&toolChoice.type==='function'&&tools?.some(tool=>tool.name===toolChoice.name)))throw new ChatGPTError('invalid_input','工具选择无效。');
      if(parallelToolCalls!==undefined&&typeof parallelToolCalls!=='boolean')throw new ChatGPTError('invalid_input','并行工具选项无效。');
      return infer(input,{mode,tools,toolChoice,parallelToolCalls,allowToolCalls:true},{responseFormat,reasoningEffort,promptCacheKey});
    }
  };
}
