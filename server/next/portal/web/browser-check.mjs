// 独立无头浏览器只检查回环合成页面，不复用用户Chrome资料或访问真实日历。
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const [packageDirectory, baseUrl, outputDirectory, browserExecutable, only] = process.argv.slice(2), { chromium } = await import(pathToFileURL(path.join(packageDirectory, 'index.mjs')).href);
if (!path.isAbsolute(outputDirectory) || new URL(baseUrl).hostname !== '127.0.0.1') throw Error('预览检查只允许回环地址与专用产物目录');
await fs.mkdir(outputDirectory, { recursive: true });
const browser = await chromium.launch({ headless: true, ...(browserExecutable ? { executablePath: browserExecutable } : {}) }), context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 }), page = await context.newPage();
page.setDefaultTimeout(7000);
const report = { passed: 0, failed: 0, checks: [] }, errors = [];
page.on('pageerror', error => errors.push(error.message));
// 每项检查保留简短结果，测试不输出表单密码或网络响应正文。
async function check(name, action) { if (only && !name.includes(only)) return; try { await action(); report.passed++; report.checks.push({ name, passed: true }); } catch (error) { report.failed++; report.checks.push({ name, passed: false, code: error.name, message: error.message.slice(0, 240) }); } }
// 页面进入后等待实际账户标题出现，避免把加载骨架当作完成。
async function open(scenario) { await page.goto(baseUrl + '?scenario=' + scenario + '#ticket=synthetic'); await page.getByRole('heading', { name: '日历账户', exact: true }).waitFor(); }
// 独立页面截图只包含本脚本的合成账户。
async function screenshot(name) { await page.screenshot({ path: path.join(outputDirectory, name + '.png'), fullPage: true }); }

try {
  await check('手机初始页面正确载入且清理票据', async () => { await open('empty'); assert.equal(new URL(page.url()).hash, ''); assert.equal((await page.locator('#app').innerText()).includes('null'), false); assert.equal(await page.getByRole('button', { name: '连接苹果', exact: true }).count(), 1); await screenshot('mobile-empty'); });
  await check('苹果密码提交后清空，默认日历仍需明确选择', async () => {
    await page.getByRole('button', { name: '连接苹果', exact: true }).click(); await page.locator('#apple-email').fill('synthetic@example.test'); await page.locator('#apple-password').fill('abcd-efgh-ijkl-mnop');
    await page.getByRole('button', { name: '连接苹果日历', exact: true }).click(); await page.getByText('苹果日历已连接。请选择新安排的默认写入位置。', { exact: true }).waitFor();
    assert.equal(await page.locator('#apple-password').count(), 0); assert.equal(await page.locator('#default-calendar').inputValue(), '');
    await page.locator('#default-calendar').selectOption('synthetic-apple'); await page.getByText('新的安排会写入你刚选的日历。', { exact: true }).waitFor(); assert.equal(await page.locator('#default-calendar').inputValue(), 'synthetic-apple');
  });
  await check('账户断开需要第二次确认，取消不提交', async () => { await page.getByRole('button', { name: '断开苹果日历', exact: true }).click(); await page.getByRole('button', { name: '确认断开', exact: true }).waitFor(); await page.getByRole('button', { name: '取消', exact: true }).click(); assert.equal(await page.getByRole('button', { name: '确认断开', exact: true }).count(), 0); });
  await check('复制预览不会自动启用，明确确认后才显示活动状态', async () => { await open('preview'); assert.equal(await page.getByText('等待确认', { exact: true }).count(), 1); await screenshot('mobile-preview'); await page.getByRole('button', { name: '确认开始互相复制', exact: true }).click(); await page.getByText('已确认这组日历互相复制。', { exact: true }).waitFor(); assert.equal(await page.getByRole('button', { name: '暂停同步', exact: true }).count(), 1); });
  await check('同一组复制可以暂停和恢复', async () => { await page.getByRole('button', { name: '暂停同步', exact: true }).click(); await page.getByRole('button', { name: '继续同步', exact: true }).waitFor(); await page.getByRole('button', { name: '继续同步', exact: true }).click(); await page.getByRole('button', { name: '暂停同步', exact: true }).waitFor(); });
  await check('未开放启用时按钮保持禁用且仍可看预览', async () => { await open('disabled'); assert.equal(await page.getByRole('button', { name: '确认开始互相复制', exact: true }).isDisabled(), true); assert.equal(await page.getByRole('button', { name: '刷新预览', exact: true }).isEnabled(), true); });
  await check('双边冲突先展示实际时间再确认选择', async () => { await open('conflict'); assert.match(await page.locator('.conflict').innerText(), /14:00/); assert.match(await page.locator('.conflict').innerText(), /15:00/); await screenshot('mobile-conflict'); await page.getByRole('button', { name: '采用飞书这版', exact: true }).click(); await page.getByRole('button', { name: '确认选择', exact: true }).waitFor(); await page.getByRole('button', { name: '确认选择', exact: true }).click(); await page.getByText('这项同步选择已提交。', { exact: true }).waitFor(); assert.equal(await page.locator('.conflict').count(), 0); });
  await check('失败连接可重试且保留已连接日历', async () => { await open('retry'); assert.equal(await page.locator('.account-entry').count(), 2); await page.getByRole('button', { name: '重试连接', exact: true }).click(); await page.getByText('苹果日历已恢复连接。', { exact: true }).waitFor(); assert.equal(await page.locator('.account-entry').count(), 2); });
  await check('手机与桌面页面没有横向溢出', async () => { assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true); await page.setViewportSize({ width: 1280, height: 900 }); await open('conflict'); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true); await screenshot('desktop-conflict'); });
  await check('从缓存页面返回时重新核对会话并恢复操作', async () => { await open('empty'); await page.getByRole('button', { name: '连接苹果', exact: true }).click(); await page.locator('#apple-password').fill('abcd-efgh-ijkl-mnop'); await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))); await page.waitForFunction(() => document.getElementById('app').getAttribute('aria-busy') === 'false'); await page.getByRole('heading', { name: '日历账户', exact: true }).waitFor(); assert.equal(await page.getByRole('button', { name: '连接苹果日历', exact: true }).isEnabled(), true); assert.equal(await page.locator('#apple-password').inputValue(), ''); });
  await check('退出后清除账户界面', async () => { await page.getByRole('button', { name: '退出设置', exact: true }).click(); await page.getByRole('heading', { name: '已退出设置', exact: true }).waitFor(); assert.equal(await page.locator('.account-entry').count(), 0); });
  await check('真实页面运行没有JavaScript异常', async () => { assert.deepEqual(errors, []); });
} finally { await browser.close(); }
await fs.writeFile(path.join(outputDirectory, only ? 'result-focused.json' : 'result.json'), JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify({ passed: report.passed, failed: report.failed })); if (report.failed) process.exitCode = 1;
