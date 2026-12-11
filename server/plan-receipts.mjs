// 计划执行回执使用独立文件，首次独占创建以阻止重复提交，不读取或覆盖现有业务状态。
import fs from 'node:fs/promises';
import path from 'node:path';

// 文件名只允许本服务生成的 UUID，所有内容使用 UTF-8。
export function createPlanReceiptStore(directory) {
  const file = id => { if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('计划标识无效'); return path.join(directory, `${id}.json`); };
  return {
    async get(id) { try { return JSON.parse(await fs.readFile(file(id), 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } },
    async claim(id, receipt) { await fs.mkdir(directory, { recursive: true, mode: 0o700 }); try { await fs.writeFile(file(id), JSON.stringify(receipt), { flag: 'wx', mode: 0o600, encoding: 'utf8' }); return true; } catch (error) { if (error.code === 'EEXIST') return false; throw error; } },
    async save(id, receipt) { const destination = file(id); const temporary = `${destination}.tmp`; await fs.writeFile(temporary, JSON.stringify(receipt), { mode: 0o600, encoding: 'utf8' }); await fs.rename(temporary, destination); },
  };
}
