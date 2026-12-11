// 独立PostgreSQL验收使用合成范围，验证真实事务、并发及重启恢复；不接入日历或生产数据库。
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createPostgresRepository } from './postgres.mjs';

// 参数只传配置路径和合成验收编号，禁止在命令行传数据库密码。
function options(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 2) {
    assert.ok(['--config', '--mode', '--run', '--out'].includes(argv[index]));
    assert.equal(typeof argv[index + 1], 'string');
    result[argv[index].slice(2)] = argv[index + 1];
  }
  assert.ok(result.config?.startsWith('/'));
  assert.ok(['initialize', 'run', 'child-read', 'after-restart'].includes(result.mode));
  result.run ||= randomUUID();
  assert.match(result.run, /^[a-zA-Z0-9-]{1,100}$/);
  return result;
}

// 明确限制到本次新建的回环测试库，错误配置不能触发任何查询。
function testConfig(config) {
  assert.deepEqual(Object.keys(config).sort(), ['database', 'host', 'password', 'port', 'user']);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 55436);
  assert.equal(config.database, 'navi_next_test');
  assert.equal(config.user, 'navi_next_test');
  assert.equal(typeof config.password, 'string');
  return { ...config, max: 12, connectionTimeoutMillis: 5000, idleTimeoutMillis: 1000 };
}

// 只有空测试库才执行显式结构初始化，已有结构只核对，不删除或重建数据。
async function initialize(pool) {
  const existing = await pool.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
  if (existing.rows.length === 0) await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
  const result = await pool.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
  assert.deepEqual(result.rows.map(row => row.tablename), ['navi_next_records', 'navi_next_scopes']);
}

// 每项验证独立记录结果，错误详情留在进程内部，避免输出连接信息。
async function check(report, name, action) {
  try { await action(); report.passed++; report.checks.push({ name, passed: true }); }
  catch (error) { report.failed++; report.checks.push({ name, passed: false, code: error.code || error.name || 'FAILED' }); }
}

// 当前编号只定位合成验收范围，重启检查不会扫描其他人的数据。
function scopeOf(run, suffix = 'primary') { return { tenantId: 'integration-' + run, userId: suffix }; }

// 新进程和容器重启后都核对同一条已提交标记及实际并发计数。
async function recovery(repository, run) {
  const marker = await repository.read(scopeOf(run), 'recovery', 'committed');
  assert.deepEqual(marker?.data, { run, value: '合成重启标记' });
  const counter = await repository.read(scopeOf(run, 'concurrent'), 'counters', 'value');
  assert.equal(counter?.data.value, 40);
  assert.equal(counter.revision, 41);
}

// 验证真实连接池之间的并发和行锁行为，不以SQL替身代替数据库执行。
async function runChecks({ pool, config, opts, report }) {
  const secondPool = new pg.Pool(config), repository = createPostgresRepository({ pool }), second = createPostgresRepository({ pool: secondPool });
  const scope = scopeOf(opts.run);
  try {
    await check(report, 'scope_isolation', async () => {
      const scopes = [scope, scopeOf(opts.run, 'other'), { tenantId: 'other-' + opts.run, userId: scope.userId }];
      for (const [index, current] of scopes.entries()) await repository.transaction(current, tx => tx.put('objects', 'same-id', { index }));
      for (const [index, current] of scopes.entries()) assert.deepEqual((await repository.read(current, 'objects', 'same-id')).data, { index });
      assert.equal(await repository.read(scopeOf(opts.run, 'missing'), 'objects', 'same-id'), undefined);
    });
    await check(report, 'parameterized_scope', async () => {
      const quoted = { tenantId: "quoted-'" + opts.run, userId: "user-' OR 1=1 --" };
      await repository.transaction(quoted, tx => tx.put('objects', 'object', { value: '参数绑定' }));
      assert.deepEqual((await second.read(quoted, 'objects', 'object')).data, { value: '参数绑定' });
      assert.equal(await second.read(scope, 'objects', 'object'), undefined);
    });
    await check(report, 'concurrent_same_scope', async () => {
      const concurrent = scopeOf(opts.run, 'concurrent');
      await repository.transaction(concurrent, tx => tx.put('counters', 'value', { value: 0 }));
      await Promise.all(Array.from({ length: 40 }, (_, index) => (index % 2 ? repository : second).transaction(concurrent, async tx => {
        const row = await tx.get('counters', 'value');
        await tx.put('counters', 'value', { value: row.data.value + 1 }, { expectedRevision: row.revision });
      })));
      const row = await repository.read(concurrent, 'counters', 'value');
      assert.equal(row.data.value, 40); assert.equal(row.revision, 41); assert.equal(row.sequence, 41);
    });
    await check(report, 'independent_scopes_do_not_block', async () => {
      let unblock, ready;
      const gate = new Promise(resolve => { unblock = resolve; }), entered = new Promise(resolve => { ready = resolve; });
      const held = repository.transaction(scopeOf(opts.run, 'held'), async tx => { await tx.put('objects', 'held', { value: true }); ready(); await gate; });
      let timer;
      try {
        await entered;
        await Promise.race([second.transaction(scopeOf(opts.run, 'unblocked'), tx => tx.put('objects', 'other', { value: true })), new Promise((_, reject) => { timer = setTimeout(() => reject(Error('范围互相阻塞')), 5000); })]);
      } finally { clearTimeout(timer); unblock(); await held; }
    });
    await check(report, 'transaction_rollback', async () => {
      const rollback = scopeOf(opts.run, 'rollback');
      await assert.rejects(repository.transaction(rollback, async tx => { await tx.put('objects', 'one', { value: 1 }); await tx.put('objects', 'two', { value: 2 }); throw Error('合成回滚'); }));
      assert.deepEqual(await repository.list(rollback, 'objects'), []);
      assert.equal((await repository.transaction(rollback, tx => tx.put('objects', 'three', { value: 3 }))).sequence, 1);
    });
    await check(report, 'stale_revision_preserves_record', async () => {
      const revision = scopeOf(opts.run, 'revision');
      const first = await repository.transaction(revision, tx => tx.put('objects', 'one', { value: 1 }));
      await assert.rejects(second.transaction(revision, tx => tx.put('objects', 'one', { value: 2 }, { expectedRevision: 0 })), { code: 'REVISION_CONFLICT' });
      assert.deepEqual(await repository.read(revision, 'objects', 'one'), first);
      assert.equal((await repository.transaction(revision, tx => tx.put('objects', 'two', { value: 2 }))).sequence, 2);
    });
    await check(report, 'incremental_sequence', async () => {
      const incremental = scopeOf(opts.run, 'incremental');
      await repository.transaction(incremental, async tx => { await tx.put('messages', 'one', { value: 1 }); await tx.put('state', 'other', { value: 2 }); await tx.put('messages', 'three', { value: 3 }); });
      assert.deepEqual((await repository.list(incremental, 'messages', { afterSequence: 1, limit: 1 })).map(row => [row.id, row.sequence]), [['three', 3]]);
      assert.deepEqual((await second.list(incremental, 'messages', { afterSequence: 3 })).map(row => row.id), []);
    });
    await check(report, 'json_copy_and_validation', async () => {
      const original = { label: '合成数据', nested: [{ value: 1 }] };
      await repository.transaction(scope, tx => tx.put('objects', 'copy', original));
      original.nested[0].value = 2;
      const read = await repository.read(scope, 'objects', 'copy'); read.data.nested[0].value = 3;
      assert.equal((await second.read(scope, 'objects', 'copy')).data.nested[0].value, 1);
      await assert.rejects(repository.transaction(scope, tx => tx.put('objects', 'invalid', { value: undefined })), { code: 'INVALID_DATA' });
      assert.equal(await second.read(scope, 'objects', 'invalid'), undefined);
    });
    await check(report, 'transaction_handle_closes', async () => {
      let leaked;
      await repository.transaction(scope, async tx => { leaked = tx; });
      await assert.rejects(leaked.get('objects', 'same-id'), { code: 'TRANSACTION_CLOSED' });
      await assert.rejects(leaked.put('objects', 'late', { value: true }), { code: 'TRANSACTION_CLOSED' });
      assert.equal(await repository.read(scope, 'objects', 'late'), undefined);
    });
    await check(report, 'prepare_committed_recovery', async () => {
      await repository.transaction(scope, tx => tx.put('recovery', 'committed', { run: opts.run, value: '合成重启标记' }));
      await recovery(repository, opts.run);
    });
    await check(report, 'new_process_recovery', async () => {
      const child = await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), '--config', opts.config, '--mode', 'child-read', '--run', opts.run], { timeout: 20000, maxBuffer: 10000 });
      assert.equal(JSON.parse(child.stdout).passed, 1);
      assert.equal(JSON.parse(child.stdout).failed, 0);
    });
  } finally { await secondPool.end(); }
}

// 输出只包含合成编号与验收数量，绝不输出配置或数据库错误原文。
async function main() {
  let pool, opts;
  const report = { passed: 0, failed: 0, checks: [] };
  try {
    opts = options(process.argv.slice(2)); report.run = opts.run; report.mode = opts.mode;
    const config = testConfig(JSON.parse(await readFile(opts.config, 'utf8')));
    pool = new pg.Pool(config);
    if (opts.mode === 'initialize') await check(report, 'test_schema', () => initialize(pool));
    else if (['child-read', 'after-restart'].includes(opts.mode)) await check(report, opts.mode === 'child-read' ? 'new_process_recovery' : 'container_restart_recovery', () => recovery(createPostgresRepository({ pool }), opts.run));
    else await runChecks({ pool, config, opts, report });
  } catch (error) { report.failed++; report.checks.push({ name: 'configuration_or_execution', passed: false, code: error.code || error.name || 'FAILED' }); }
  finally { if (pool) await pool.end(); }
  if (opts?.out) await writeFile(opts.out, JSON.stringify(report, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  process.stdout.write(JSON.stringify(report) + '\n');
  process.exitCode = report.failed ? 1 : 0;
}

await main();
