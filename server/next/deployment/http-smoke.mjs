// 隔离HTTP验收只创建合成账号和历史，不调用日程模型、日历、邮件或微信发送器。
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { createPostgresRepository } from '../persistence/index.mjs';
import { readHostFile } from '../runtime/config.mjs';

const run = promisify(execFile);
const OLD_UNITS = ['navi-calendar-shadow', 'navi-calendar-proactive-loop', 'openclaw-gateway', 'navi-desktop-v2', 'navi-chatgpt-gateway'];

// 服务状态只用于比较重启前后代际，结果文件不保存进程信息或连接配置。
async function unit(name) {
  const value = await run('/usr/bin/systemctl', ['show', name, '--property=ActiveState,InvocationID,MainPID'], { timeout: 10000 });
  return Object.fromEntries(value.stdout.trim().split('\n').map(line => { const split = line.indexOf('='); return [line.slice(0, split), line.slice(split + 1)]; }));
}

// 所有请求都发向显式候选回环端口；函数不提供chat或日历连接动作。
function httpClient(endpoint) {
  const allowed = new Set(['register', 'verify_email', 'login', 'me', 'chat_history', 'status', 'logout', 'calendar_accounts']);
  return async (action, input = {}, token) => {
    if (!allowed.has(action)) throw Object.assign(Error(), { code: 'HTTP_SMOKE_ACTION_FORBIDDEN' });
    const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify({ action, input }), signal: AbortSignal.timeout(15000), redirect: 'error' });
    return { status: response.status, body: await response.json() };
  };
}

// 只读取注册后新增且邮箱匹配的私有凭据，令牌始终留在当前进程内存。
async function issuedCredential(directory, before, email) {
  const folder = await fs.stat(directory);
  if (folder.mode & 0o077) throw Object.assign(Error(), { code: 'HTTP_SMOKE_SPOOL_PERMISSIONS' });
  for (const filename of await fs.readdir(directory)) {
    if (before.has(filename) || !/^[A-Za-z0-9-]+\.json$/.test(filename)) continue;
    const target = path.join(directory, filename), value = JSON.parse(await readHostFile(target, { privateFile: true }));
    if (value.email === email && value.kind === 'verify') return value;
  }
  throw Object.assign(Error(), { code: 'HTTP_SMOKE_PRIVATE_CREDENTIAL_MISSING' });
}

// 运行凭据只存在RAM；receipt仅保留脱敏断言和实际操作数量。
export async function runHttpSmoke({ configFile, outputFile, expectedDatabasePort, restart = false }) {
  const runId = randomUUID(), checks = [], report = { version: 1, runId, startedAt: new Date().toISOString(), passed: 0, failed: 0, checks, operations: { syntheticUsers: 0, syntheticHistoryRecords: 0, calendarWrites: 0, modelCalls: 0, wechatSends: 0, emailSends: 0, candidateRestarted: false }, credentialsWrittenToProject: false };
  let pool;
  // 失败仅记录固定断言名称，不把比较值或HTTP正文带入报告。
  function check(name, condition) { checks.push({ name, passed: Boolean(condition) }); condition ? report.passed++ : report.failed++; if (!condition) throw Object.assign(Error(), { code: 'HTTP_SMOKE_CHECK_FAILED' }); }
  try {
    const config = JSON.parse(await readHostFile(configFile, { privateFile: true }));
    check('candidate_loopback_and_postgres', ['127.0.0.1', '::1'].includes(config.http?.host) && config.repository?.type === 'postgres' && Number.isInteger(expectedDatabasePort));
    const db = JSON.parse(await readHostFile(config.repository.configFile, { privateFile: true }));
    check('independent_database_port', db.port === expectedDatabasePort && ['127.0.0.1', '::1'].includes(db.host));
    check('private_spool_configured', config.credentialDelivery?.type === 'private-spool' && path.isAbsolute(config.credentialDelivery.directory));
    const spool = config.credentialDelivery.directory;
    const endpoint = `http://${config.http.host === '::1' ? '[::1]' : config.http.host}:${config.http.port}/api`, request = httpClient(endpoint);
    const oldBefore = await Promise.all(OLD_UNITS.map(unit)), candidateBefore = await unit('navi-next-candidate');
    check('old_services_active_before', oldBefore.every(value => value.ActiveState === 'active'));
    check('candidate_active_before', candidateBefore.ActiveState === 'active');
    const users = [];
    for (const suffix of ['a', 'b']) {
      const email = `navi-http-${runId}-${suffix}@isolated.test`, password = randomBytes(32).toString('base64url');
      let files; try { files = new Set(await fs.readdir(spool)); } catch (error) { if (error.code !== 'ENOENT') throw error; files = new Set(); }
      const registered = await request('register', { email, password });
      check('register_' + suffix, registered.status === 200 && registered.body.ok === true && registered.body.requiresVerification === true);
      report.operations.syntheticUsers++;
      check('register_no_private_credential_' + suffix, !Object.hasOwn(registered.body, 'token') && !Object.hasOwn(registered.body, 'password') && !JSON.stringify(registered.body).includes(password));
      const issued = await issuedCredential(spool, files, email);
      check('credential_private_spool_' + suffix, issued.delivery === 'private-spool' && issued.deliveredToUser === false && typeof issued.token === 'string');
      const beforeVerification = await request('login', { email, password });
      check('verification_required_' + suffix, beforeVerification.status === 401);
      const verified = await request('verify_email', { token: issued.token });
      check('verify_' + suffix, verified.status === 200 && verified.body.verified === true);
      const login = await request('login', { email, password });
      check('login_' + suffix, login.status === 200 && login.body.ok === true && typeof login.body.token === 'string');
      const token = login.body.token, me = await request('me', {}, token);
      check('me_' + suffix, me.status === 200 && me.body.scope?.userId === registered.body.userId && me.body.scope?.tenantId === registered.body.tenantId && me.body.user.email === email);
      const history = await request('chat_history', { afterSequence: 0 }, token);
      check('initial_history_empty_' + suffix, history.status === 200 && history.body.messages.length === 0 && history.body.nextSequence === 0);
      const calendars = await request('calendar_accounts', {}, token);
      check('no_implicit_calendar_' + suffix, calendars.status === 200 && calendars.body.accounts.length === 0 && calendars.body.calendars.length === 0 && calendars.body.defaultTarget === null);
      users.push({ suffix, token, scope: me.body.scope, marker: `synthetic-http-${runId}-${suffix}` });
    }
    check('distinct_personal_scopes', users[0].scope.userId !== users[1].scope.userId && users[0].scope.tenantId !== users[1].scope.tenantId);
    pool = new Pool({ ...db, max: 2, connectionTimeoutMillis: 5000 });
    const repository = createPostgresRepository({ pool });
    // 两个scope使用相同记录号写入不同合成文字，以便检测错误的全局索引或范围穿透。
    for (const user of users) {
      await repository.transaction(user.scope, tx => tx.put('messages', 'http_synthetic_history', { role: 'assistant', conversationId: 'default', messageId: 'synthetic-' + runId, text: user.marker, at: new Date().toISOString(), synthetic: true }));
      report.operations.syntheticHistoryRecords++;
      const history = await request('chat_history', { afterSequence: 0, limit: 1 }, user.token);
      check('history_isolation_' + user.suffix, history.status === 200 && history.body.messages.length === 1 && history.body.messages[0].text === user.marker && !JSON.stringify(history.body).includes(users.find(value => value !== user).marker));
      const incremental = await request('chat_history', { afterSequence: history.body.nextSequence }, user.token);
      check('history_incremental_cursor_' + user.suffix, incremental.status === 200 && incremental.body.messages.length === 0 && incremental.body.nextSequence === history.body.nextSequence);
      const injected = await request('chat_history', { scope: users.find(value => value !== user).scope }, user.token);
      check('scope_injection_rejected_' + user.suffix, injected.status === 400 && injected.body.ok === false);
    }
    if (restart) {
      await run('/usr/bin/systemctl', ['restart', 'navi-next-candidate'], { timeout: 30000 });
      report.operations.candidateRestarted = true;
      let ready = false;
      for (let attempt = 0; attempt < 30; attempt++) {
        try { const response = await fetch(endpoint.replace('/api', '/health'), { signal: AbortSignal.timeout(1000) }); if (response.ok) { ready = true; break; } } catch {}
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      check('candidate_ready_after_restart', ready);
      const candidateAfter = await unit('navi-next-candidate');
      check('candidate_restart_confirmed', candidateAfter.ActiveState === 'active' && candidateAfter.InvocationID !== candidateBefore.InvocationID);
      for (const user of users) {
        const me = await request('me', {}, user.token), history = await request('chat_history', {}, user.token);
        check('session_persistent_after_restart_' + user.suffix, me.status === 200 && me.body.scope.userId === user.scope.userId);
        check('history_persistent_after_restart_' + user.suffix, history.status === 200 && history.body.messages.length === 1 && history.body.messages[0].text === user.marker);
      }
    }
    const logout = await request('logout', {}, users[0].token), expired = await request('me', {}, users[0].token), other = await request('me', {}, users[1].token);
    check('logout_confirmed', logout.status === 200 && logout.body.loggedOut === true);
    check('logout_session_invalid', expired.status === 401 && expired.body.ok === false);
    check('other_user_session_unaffected', other.status === 200 && other.body.scope.userId === users[1].scope.userId);
    await request('logout', {}, users[1].token);
    const oldAfter = await Promise.all(OLD_UNITS.map(unit));
    check('old_services_unchanged', oldAfter.every((value, index) => value.ActiveState === 'active' && value.InvocationID === oldBefore[index].InvocationID && value.MainPID === oldBefore[index].MainPID));
    report.completed = true;
  } catch (error) {
    if (!report.failed) { report.failed++; checks.push({ name: 'execution', passed: false }); }
    report.completed = false; report.errorCode = /^[A-Z_0-9]{1,80}$/.test(error.code) ? error.code : 'HTTP_SMOKE_EXECUTION_FAILED';
  } finally {
    await pool?.end();
    report.completedAt = new Date().toISOString();
    if (outputFile) { if (!path.isAbsolute(outputFile)) throw Error('验收记录需要绝对路径'); await fs.mkdir(path.dirname(outputFile), { recursive: true, mode: 0o700 }); await fs.writeFile(outputFile, JSON.stringify(report, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' }); }
  }
  return report;
}

// CLI仅输出脱敏结果，原始HTTP数据、密码和凭据不会进入终端。
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2), values = {};
  for (let index = 0; index < args.length; index += 2) values[args[index]] = args[index + 1];
  if (Object.keys(values).some(key => !['--config', '--output', '--database-port', '--restart'].includes(key)) || !values['--config'] || !values['--output'] || !/^\d+$/.test(values['--database-port'] || '') || !['true', 'false'].includes(values['--restart'] || 'false')) { console.log(JSON.stringify({ passed: 0, failed: 1, errorCode: 'HTTP_SMOKE_ARGUMENTS' })); process.exitCode = 1; }
  else {
    const report = await runHttpSmoke({ configFile: values['--config'], outputFile: values['--output'], expectedDatabasePort: Number(values['--database-port']), restart: values['--restart'] === 'true' });
    console.log(JSON.stringify(report)); if (report.failed) process.exitCode = 1;
  }
}
