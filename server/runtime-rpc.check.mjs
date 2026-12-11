// 常驻服务通过两个身份分开业务与模型请求，测试仅使用临时目录和内存依赖。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { start, createServerRuntime } from './workspace-server.mjs';
import { createRuntimeInvoker } from './runtime-rpc.mjs';
import { createWorkspaceRuntime } from './workspace-v2/index.mjs';

// 监听随机回环端口，并在每项检查结束后关闭全部连接。
async function fixture(t, request) {
  const workspaceToken='test-workspace-token-at-least-24-chars',modelToken='test-model-token-at-least-24-chars';
  const adminToken='test-admin-token-at-least-24-chars';
  const server=await start({host:'127.0.0.1',port:0},{runtime:{request},workspaceToken,modelToken,adminToken});
  t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
  const base=`http://127.0.0.1:${server.address().port}`;
  return {base,workspaceToken,modelToken,workspace:createRuntimeInvoker({url:base+'/workspace',token:workspaceToken}),model:createRuntimeInvoker({url:base+'/model',token:modelToken})};
}

test('慢模型不会阻塞状态读取，模型并发有明确上限', async t=>{
  let release;const gate=new Promise(resolve=>{release=resolve;});let entered=0;
  const f=await fixture(t,async request=>{if(request.action==='chatgpt_complete'){entered++;await gate;}return{ok:true,action:request.action};});
  const first=f.model('chatgpt_complete'),second=f.model('chatgpt_complete');
  while(entered<2)await new Promise(resolve=>setTimeout(resolve,2));
  assert.equal((await f.workspace('status')).action,'status');
  await assert.rejects(f.model('chatgpt_complete'), /无法处理/);
  release();assert.equal((await first).ok,true);assert.equal((await second).ok,true);
});

for(const action of ['chatgpt_complete','chatgpt_import']) {
  test(`桌面身份不能直调底层模型：${action}`,async t=>{
    let calls=0;const f=await fixture(t,async()=>{calls++;return{ok:true};});
    await assert.rejects(f.workspace(action),/无法处理/);assert.equal(calls,0);
    const wrong=await fetch(f.base+'/model',{method:'POST',headers:{authorization:`Bearer ${f.workspaceToken}`},body:JSON.stringify({action:'chatgpt_status'})});assert.equal(wrong.status,401);
  });
}

test('工作区在聊天等待模型时仍可读取状态与历史',async()=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'navi-persistent-'));let release,entered=false;const gate=new Promise(resolve=>{release=resolve;});
  const runtime=await createWorkspaceRuntime({directory,secretStore:{get:async()=>null,set:async()=>{}},model:async()=>{entered=true;await gate;return JSON.stringify({scope:'scheduling',missing:['task']});}});
  const chat=runtime.request({action:'chat',input:{messageId:'slow',focus:'general',text:'规划一天'}});
  while(!entered)await new Promise(resolve=>setTimeout(resolve,2));
  const state=await runtime.request({action:'status'});const history=await runtime.request({action:'chat_history'});
  assert.equal(state.ok,true);assert.equal(history.messages.length,1);
  release();assert.equal((await chat).ok,true);
});

test('激活新模型的服务无需预读旧模型配置',async()=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'navi-lazy-'));
  const runtime=await createServerRuntime({directory,timezone:'Asia/Shanghai',modelConfigFile:path.join(directory,'missing-legacy.json')});
  assert.equal((await runtime.request({action:'status'})).ok,true);
});

test('代理拒绝公网、重定向入口和异常路径',()=>{
  for(const url of ['https://example.com/workspace','http://localhost/workspace','http://127.0.0.1/other','http://127.0.0.1/workspace?url=elsewhere'])assert.throws(()=>createRuntimeInvoker({url,token:'long-enough-test-token-for-rpc'}));
});
