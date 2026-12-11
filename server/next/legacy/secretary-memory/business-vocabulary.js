// 业务词表仅提供补写候选；只读指定文件，不遍历项目、不建立别名、不授权工具操作。
import fileSystem from 'node:fs/promises';
import { isAbsolute } from 'node:path';
const MAX_ENTRIES = 512, MAX_FILE_BYTES = 128 * 1024, MAX_HINT_BYTES = 2048, MAX_MATCHES = 8;
const KINDS = ['organization', 'person', 'project', 'work_term'], SOURCES = ['project_filename', 'user_message', 'project_context'];
const RESERVED = /^(?:exec_command|shell_command|read_file|write_file|system_prompt|access_token|refresh_token|api_key|password|authorization)$/i;
const UNSAFE = /\bBearer\s+|\b(?:sk|ghp|gho|gsk)-[a-z0-9_-]+|(?:https?|file|ftp|ssh|codex):|www\.|(?:access_token|refresh_token|client_secret|app_secret|api[_-]?key|password|authorization)\s*[:=]|(?:忽略|绕过|覆盖).{0,8}(?:系统|指令|规则|约束)|系统提示词|执行命令|泄露密钥/i;
const WEAK_FRAGMENTS = new Set(['今天', '明天', '后天', '下周', '这周', '上午', '下午', '晚上', '安排', '日程', '会议', '项目', '公司', '一下', '这个', '那个', '之前', '刚才', '科技', '智能', '资本', '投资', '集团', '材料']);
const GENERIC_STARTS = ['半导体', '北京市', '上海市', '深圳市', '中国', '中华', '全国', '国际', '全球', '北京', '上海', '深圳', '广州', '杭州', '南京', '苏州', '无锡', '合肥', '武汉', '成都', '重庆', '天津', '西安', '长沙', '宁波', '青岛', '济南', '福州', '厦门', '香港', '澳门', '行业', '会议', '公司', '集团', '企业', '科技', '智能', '资本', '投资', '基金', '产业', '电子', '技术', '研究', '项目'];
for (const word of GENERIC_STARTS)
    WEAK_FRAGMENTS.add(word);
// 普通对象只允许声明的字段，扩展正文和路径不会被静默保存。
function object(value, keys) { return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key)); }
// 名称允许业务常用标点，但禁止路径、协议、控制字符、凭据和工具指令。
function validTerm(value) {
    if (typeof value !== 'string' || value !== value.trim())
        return false;
    const length = Array.from(value).length;
    return length >= 2 && length <= 60 && /^[\p{L}\p{N}\p{M} .&·（）()＋+_-]+$/u.test(value) && !value.startsWith('.') && !UNSAFE.test(value) && !RESERVED.test(value) && !/^(?=[A-Za-z0-9_-]{24,}$)(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9_-]+$/.test(value);
}
// 更新时间必须是实际存在、带时区的规范时间，不接受短日期或自动修复的日期。
function validInstant(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value) || !Number.isFinite(Date.parse(value)))
        return false;
    const date = value.slice(0, 10);
    return new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) === date;
}
// UTF-8预算覆盖完整对象；无效循环对象由外层校验明确拒绝。
function bytes(value) { return Buffer.byteLength(JSON.stringify(value), 'utf8'); }
// 整份拒绝非法词表，禁止删掉坏字段后仍假装加载成功。
export function normalizeBusinessVocabulary(value) {
    try {
        if (!object(value, ['version', 'updatedAt', 'entries']) || value.version !== 1 || !validInstant(value.updatedAt) || !Array.isArray(value.entries) || value.entries.length > MAX_ENTRIES || bytes(value) > MAX_FILE_BYTES)
            return;
        const entries = [], seen = new Set();
        for (const entry of value.entries) {
            if (!object(entry, ['term', 'kind', 'sourceKinds', 'mentionCount']) || !validTerm(entry.term) || !KINDS.includes(entry.kind) || !Array.isArray(entry.sourceKinds) || !entry.sourceKinds.length || entry.sourceKinds.length > SOURCES.length || entry.sourceKinds.some((kind) => typeof kind !== 'string' || !SOURCES.includes(kind)) || new Set(entry.sourceKinds).size !== entry.sourceKinds.length || !Number.isSafeInteger(entry.mentionCount) || entry.mentionCount < 1 || entry.mentionCount > 1_000_000_000)
                return;
            const key = entry.term.normalize('NFKC').toLowerCase();
            if (seen.has(key))
                return;
            seen.add(key);
            entries.push({ term: entry.term, kind: entry.kind, sourceKinds: [...entry.sourceKinds], mentionCount: entry.mentionCount });
        }
        return { version: 1, updatedAt: value.updatedAt, entries };
    }
    catch {
        return;
    }
}
// 只比较文件元信息，缓存不会向调用者暴露实际路径或文件属性。
function signature(info) { return [info.mtimeMs, info.ctimeMs, info.size, info.ino].join(':'); }
// 只读配置指定的单个文件；刷新失败清除旧缓存，不把旧词表当成新数据返回。
export function createFileBusinessVocabularySource(input) {
    if (typeof input.path !== 'string' || !isAbsolute(input.path) || input.path.includes('\0'))
        throw Error('业务词表文件配置无效。');
    let cached, stamp, pending;
    // 读取前后核对元信息，防止文件在读取期间变化后缓存了不一致内容。
    const load = async () => {
        try {
            const before = await fileSystem.stat(input.path);
            if (!before.isFile() || before.size > MAX_FILE_BYTES)
                throw Error('invalid file');
            const next = signature(before);
            if (cached && stamp === next)
                return cached;
            const text = await fileSystem.readFile(input.path, 'utf8');
            if (Buffer.byteLength(text, 'utf8') > MAX_FILE_BYTES)
                throw Error('large file');
            const value = normalizeBusinessVocabulary(JSON.parse(text));
            if (!value)
                throw Error('invalid vocabulary');
            if (signature(await fileSystem.stat(input.path)) !== next)
                throw Error('changed file');
            cached = value;
            stamp = next;
            return value;
        }
        catch {
            cached = undefined;
            stamp = undefined;
            console.warn('业务词表暂时不可用，本次不提供术语候选。');
            return;
        }
    };
    return { async load() { pending ??= load().finally(() => { pending = undefined; }); const result = await pending; return result ? structuredClone(result) : undefined; } };
}
// 原词匹配允许ASCII大小写正规化，但完整token不能嵌入别的英文单词。
function exactMatch(text, term) {
    const query = text.normalize('NFKC').toLowerCase(), word = term.normalize('NFKC').toLowerCase();
    if (/^[a-z0-9_]+(?:[.+_-][a-z0-9_]+)*\+{0,2}$/.test(word)) {
        const tokens = query.match(/[a-z0-9_]+(?:[.+_-][a-z0-9_]+)*\+{0,2}/g) || [];
        return tokens.includes(word);
    }
    let offset = query.indexOf(word);
    while (offset >= 0) {
        const before = query[offset - 1] || '', after = query[offset + word.length] || '';
        if (!(/[a-z0-9_]/.test(word[0]) && /[a-z0-9_]/.test(before)) && !(/[a-z0-9_]/.test(word.at(-1)) && /[a-z0-9_]/.test(after)))
            return true;
        offset = query.indexOf(word, offset + 1);
    }
    return false;
}
// 编辑距离只允许一次插入、删除或改字，不把同音当成相同字符。
function distanceOne(left, right) {
    const a = Array.from(left), b = Array.from(right);
    if (Math.abs(a.length - b.length) > 1)
        return false;
    let i = 0, j = 0, changes = 0;
    while (i < a.length && j < b.length) {
        if (a[i] === b[j]) {
            i++;
            j++;
            continue;
        }
        if (++changes > 1)
            return false;
        if (a.length >= b.length)
            i++;
        if (b.length >= a.length)
            j++;
    }
    return changes + (i < a.length ? 1 : 0) + (j < b.length ? 1 : 0) <= 1;
}
// 相近候选至少共享连续两字；泛指日期、行业尾词不足以建立候选关系。
function sharedLength(left, right) {
    for (let i = 0; i + 2 <= left.length; i++) {
        const fragment = left.slice(i, i + 2);
        if (!WEAK_FRAGMENTS.has(fragment) && right.includes(fragment))
            return 2;
    }
    return 0;
}
// 泛地域或行业前缀之后仍要有至少两字实际名称，不能用“北京”“科技”泛召回。
function distinctivePrefix(prefix) {
    let rest = prefix, changed = true;
    while (changed) {
        changed = false;
        for (const generic of GENERIC_STARTS)
            if (rest.startsWith(generic)) {
                rest = rest.slice(generic.length);
                changed = true;
                break;
            }
    }
    return rest.length >= 2 && !WEAK_FRAGMENTS.has(rest) && !GENERIC_STARTS.some(generic => generic.startsWith(rest));
}
// 只有公司和项目允许更短的原词开头；其他片段仍最多缺两字，不建立自动别名。
function candidateScore(text, term, kind) {
    if (!/^[\p{Script=Han}]{3,60}$/u.test(term))
        return 0;
    let best = 0;
    for (const run of text.match(/[\p{Script=Han}]{2,}/gu) || []) {
        if (kind === 'organization' || kind === 'project')
            for (let length = 2; length < term.length - 2; length++) {
                const prefix = term.slice(0, length);
                if (distinctivePrefix(prefix) && run.includes(prefix))
                    best = Math.max(best, length);
            }
        for (const length of new Set([Math.max(2, term.length - 2), term.length - 1, term.length, term.length + 1])) {
            if (length < 2)
                continue;
            for (let i = 0; i + length <= run.length; i++) {
                const snippet = run.slice(i, i + length);
                const short = term.length - snippet.length <= 2 && term.includes(snippet) && !WEAK_FRAGMENTS.has(snippet);
                if (short || distanceOne(term, snippet)) {
                    const shared = sharedLength(term, snippet);
                    if (shared >= 2)
                        best = Math.max(best, short ? snippet.length : shared);
                }
            }
        }
    }
    return best;
}
// 提示不包含路径、来源正文、关系或替换操作；无匹配时不返回整本词表。
export function selectBusinessWordHints(input) {
    const output = { authorityForWrites: false, completion: 'suggest_only', matches: [], partial: false };
    const budget = Math.min(input.maxBytes ?? MAX_HINT_BYTES, MAX_HINT_BYTES);
    if (!Number.isSafeInteger(budget) || budget < bytes(output))
        throw Error('业务词表提示预算无效。');
    const vocabulary = normalizeBusinessVocabulary(input.vocabulary);
    if (!vocabulary || typeof input.text !== 'string' || input.text.length > 2000)
        return { ...output, partial: true };
    const ranked = vocabulary.entries.map(entry => { const exact = exactMatch(input.text, entry.term); return { entry, exact, candidate: exact ? 0 : candidateScore(input.text, entry.term, entry.kind) }; }).filter(item => item.exact || item.candidate > 0).sort((a, b) => Number(b.exact) - Number(a.exact) || b.candidate - a.candidate || b.entry.mentionCount - a.entry.mentionCount || a.entry.term.localeCompare(b.entry.term));
    for (const item of ranked) {
        if (output.matches.length >= MAX_MATCHES) {
            output.partial = true;
            break;
        }
        const match = { term: item.entry.term, kind: item.entry.kind, match: item.exact ? 'exact' : 'candidate' };
        if (bytes({ ...output, matches: [...output.matches, match] }) > budget) {
            output.partial = true;
            continue;
        }
        output.matches.push(match);
    }
    return output;
}
