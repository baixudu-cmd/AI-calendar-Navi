// 独立桌面业务的状态与签名配置；只保存公开账户信息，凭据由宿主 secretStore 管理。
import fs from 'node:fs/promises';
import path from 'node:path';
import { isProtectedDirectory } from '../protected-directory.mjs';
import { randomBytes, randomUUID } from 'node:crypto';

// 校验存储目录，防止桌面试验误用原 Navi 的目录。
export async function openState(directory, timezone) {
  if (!path.isAbsolute(directory || '') || isProtectedDirectory(path.resolve(directory))) throw new Error('桌面服务必须使用独立的绝对目录');
  let ancestor = path.resolve(directory), suffix = [];
  for (;;) { try { ancestor = await fs.realpath(ancestor); break; } catch (error) { if (error.code !== 'ENOENT') throw error; suffix.unshift(path.basename(ancestor)); ancestor = path.dirname(ancestor); } }
  const destination = path.join(ancestor, ...suffix);
  if (isProtectedDirectory(destination)) throw new Error('桌面服务不能使用现有 Navi 目录');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const real = await fs.realpath(directory);
  if (isProtectedDirectory(real)) throw new Error('桌面服务不能使用现有 Navi 目录');
  new Intl.DateTimeFormat('zh-CN', { timeZone: timezone }).format();
  const filename = path.join(real, 'workspace.json');
  let state;
  try { state = JSON.parse(await fs.readFile(filename, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw new Error(`独立工作区读取失败：${error.message}`); }
  state ||= { version: 1, profile: { name: 'Navi', instructions: '' }, memories: [], groups: [{ id: 'inbox', name: '收件箱' }], todos: [], accounts: [], calendars: [], preferences: { defaultCalendarId: '', inputMode: 'draft', grouping: 'list' }, conversations: {} };
  for (const key of ['memories', 'groups', 'todos', 'accounts', 'calendars']) if (!Array.isArray(state[key])) throw new Error('工作区状态格式无效');
  let signingKey;
  const keyFile = path.join(real, 'signing.key');
  try { signingKey = await fs.readFile(keyFile); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const value = randomBytes(32);
    try { await fs.writeFile(keyFile, value, { flag: 'wx', mode: 0o600 }); signingKey = value; }
    catch (writeError) { if (writeError.code !== 'EEXIST') throw writeError; signingKey = await fs.readFile(keyFile); }
  }
  if (signingKey.length !== 32) throw new Error('工作区签名配置无效');
  // 每次操作只替换本工作区文件，写入失败时保留原文件。
  const save = async () => { const temporary = `${filename}.${randomUUID()}.tmp`; await fs.writeFile(temporary, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 }); await fs.rename(temporary, filename); };
  return { state, save, signingKey, directory: real };
}

// 限定文字长度，拒绝对象隐式转换和空白名称。
export function text(value, label, max = 1000, optional = false) {
  if (optional && (value === undefined || value === null)) return '';
  if (typeof value !== 'string' || value.length > max || (!optional && !value.trim())) throw new Error(`${label}无效`);
  return value.trim();
}

// 日期范围使用包含结束日的界面约定，连接器收到排他的次日日期。
export function dateRange(input) {
  const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
  if (!date(input.startDate) || !date(input.endDate) || input.endDate < input.startDate) throw new Error('日历日期范围无效');
  const days = (Date.parse(input.endDate) - Date.parse(input.startDate)) / 86400000;
  if (days > 93) throw new Error('每次最多读取 94 天');
  return { startDate: input.startDate, endDate: new Date(Date.parse(input.endDate) + 86400000).toISOString().slice(0, 10) };
}
