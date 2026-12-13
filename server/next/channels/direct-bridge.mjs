// 已配对微信入口复用旧回执记录，把可信发送人签名后交给候选API，不经过外层模型。
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { signWechatEnvelope } from './wechat.mjs';
import { createTrustedMediaResolver, resolveExistingVoiceTranscript, unavailableMediaReply, validateMediaSettings } from './media.mjs';
import { WECHAT_CHECK_CALENDAR_REPLY } from '../legacy/reply/index.js';

const TEXT_REPLY = '请把要安排的内容发成文字，每条控制在2000字以内。';
const TURN_PROGRESS_AFTER_MS = 12_000;
const IMAGE_PROGRESS_AFTER_MS = 6_000;
const PROGRESS_DELIVERY_MS = 1000;
const IMAGE_PROGRESS = '正在看这张图，稍等一下…';
const TURN_PROGRESS = '我正在处理这条，稍等一下…';

// 只净化失败中的内部诊断，成功事项与业务追问、冲突和未知说明保持原话。
function publicFailure(body) {
  if (body?.ok !== false || typeof body.reply !== 'string') return body;
  const internal = /飞书日历(?:\s*API\s*返回错误|请求失败)[：:]|guard_rejected|工具\s*schema\s*(?:未通过|校验失败)|\bBearer\s+\S+|\b(?:access[_-]?token|refresh[_-]?token|api[_-]?key)\s*[:=]|\b(?:invalid|expired|missing)\s+(?:access[_ -]?token|refresh[_ -]?token|api[_ -]?key)\b|(?:ENOENT|EACCES|ERR_[A-Z_]+|Error:|请求失败|返回错误)[\s\S]*\/(?:opt|etc|private|Users)\//i;
  return internal.test(body.reply) ? { ...body, reply: WECHAT_CHECK_CALENDAR_REPLY } : body;
}

// 旧reply_ready没有ok字段；只按明确失败开头处理，成功事项里的相同词语不能触发替换。
function publicReceipt(reply) {
  const failed = /^\s*(?:(?:没有成功|失败|错误)[：:]\s*)?(?:飞书日历(?:\s*API\s*返回错误|请求失败)[：:]|工具\s*schema\s*(?:未通过|校验失败)[：:]|guard_rejected\b)/i;
  return typeof reply === 'string' && failed.test(reply) ? WECHAT_CHECK_CALENDAR_REPLY : reply;
}

// 轮询等待沿用本次请求的取消信号，超时后不再查询或重新提交业务。
function waitForPoll(ms, { signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(Error('本次等待已经结束')); return; }
    const stop = () => { clearTimeout(timer); reject(Error('本次等待已经结束')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

// 配置错误不附带路径、文件正文或底层异常，插件据此停止本次处理。
function invalid() { throw Object.assign(Error('候选微信入口配置不可用，未调用日历服务。'), { code: 'NAVI_NEXT_BRIDGE_UNAVAILABLE' }); }

// 宿主路径只接受绝对位置；原消息中的媒体路径永远不能成为配置。
function absolute(value) { if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f]/.test(value)) invalid(); return value; }

// HTTP只能发到明确的回环API，禁止查询串、跳转与URL凭据。
function endpoint(value) {
  let url; try { url = new URL(value); } catch { invalid(); }
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.pathname !== '/api' || url.username || url.password || url.search || url.hash) invalid();
  return url;
}

// 目录与文件分别采用700和600；配置读取有大小和编码限制。
async function privateJson(filename) {
  absolute(filename);
  const directory = await fs.lstat(path.dirname(filename));
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.mode & 0o077) invalid();
  const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.mode & 0o077 || info.size > 65536) invalid();
    const buffer = Buffer.alloc(65537), { bytesRead } = await handle.read(buffer);
    if (bytesRead > 65536) invalid();
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)));
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
    return value;
  } finally { await handle.close(); }
}

// 仅首次领取请求持有进度发送器。先发进度，再交付最终回执；进度失败也不重试。
function progressForTurn(input, { signal, image, delayMs, deliveryMs, log }) {
  const started = performance.now();
  let attempted;
  function emit() {
    if (attempted || signal?.aborted) return;
    const controller = new AbortController();
    const sendSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let deadline;
    const send = () => !sendSignal.aborted && input.sendProgress(image ? IMAGE_PROGRESS : TURN_PROGRESS,
      { signal: sendSignal, timeoutMs: deliveryMs });
    attempted = Promise.race([
      Promise.resolve().then(send),
      new Promise((_, reject) => {
        deadline = setTimeout(() => {
          controller.abort();
          reject(Error('微信进度投递等待结束'));
        }, deliveryMs);
      }),
    ])
      .catch(() => {
        try { log?.({ event: 'navi_next_direct', outcome: 'progress_delivery_failed' }); }
        catch { /* 观测异常不能改变最终回执。 */ }
      })
      .finally(() => clearTimeout(deadline));
  }
  const timer = image ? setTimeout(emit, delayMs) : undefined;
  return {
    observe(receipt) {
      if (receipt?.ok === true && receipt.progressEligible === true &&
          receipt.delivery !== 'silent' && performance.now() - started >= delayMs) emit();
    },
    async finish() { clearTimeout(timer); await attempted; },
  };
}

// 旧处理器继续拥有processing、reply_ready和sent，包装器只替换HTTP传输。
export async function createNextDirectWeixinBridge(options) {
  const url = endpoint(options?.endpoint), now = options.now || Date.now, transport = options.fetch || globalThis.fetch;
  absolute(options.legacyDirectory);
  if (options.journalPath !== undefined) absolute(options.journalPath);
  if (!options.journalPath) invalid();
  if (options.wechatSecretsFile !== undefined) absolute(options.wechatSecretsFile);
  if (typeof options.secretSource !== 'function' && !options.wechatSecretsFile) invalid();
  const secretSource = options.secretSource || (async accountId => {
    const values = await privateJson(options.wechatSecretsFile);
    return Object.hasOwn(values, accountId) ? values[accountId] : undefined;
  });
  const module = options.legacyModule || await import(pathToFileURL(path.join(options.legacyDirectory, 'openclaw/direct-bridge.js')).href);
  if (typeof module.createDirectWeixinBridge !== 'function') invalid();
  const media = options.media === undefined ? undefined : validateMediaSettings(options.media);
  const resolveMedia = options.resolveMedia || (media ? await createTrustedMediaResolver({ legacyDirectory: options.legacyDirectory, ...media }) : undefined);
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 1 || pollIntervalMs > 10000 || options.wait !== undefined && typeof options.wait !== 'function') invalid();
  // 两个微信入口共用默认等待时间。显式覆盖仍对所有消息生效，0 表示关闭。
  const turnDelayMs = options.progressAfterMs ?? TURN_PROGRESS_AFTER_MS;
  const imageDelayMs = options.progressAfterMs ?? IMAGE_PROGRESS_AFTER_MS;
  const progressDeliveryMs = options.progressDeliveryMs ?? PROGRESS_DELIVERY_MS;
  if (!Number.isInteger(turnDelayMs) || turnDelayMs < 0 || turnDelayMs > 60000 ||
      !Number.isInteger(progressDeliveryMs) || progressDeliveryMs < 1 || progressDeliveryMs > 5000) invalid();
  const pollLimit = Math.min(240, Math.max(1, Math.ceil((options.timeoutMs || 120000) / pollIntervalMs))), wait = options.wait || waitForPoll;
  const context = new AsyncLocalStorage();
  // 重启后的查询用原消息编号，跳过媒体解析，也不会再次提交日程交代。
  const fetchReceipt = initialAction => async (_legacyUrl, request) => {
    const input = context.getStore();
    if (!input) invalid();
    const key = createHash('sha256').update(JSON.stringify([input.accountId, input.senderId, input.messageId])).digest('hex');
    let text = initialAction === 'wechat_status' ? '核对消息' : input.text;
    let inputMode = initialAction === 'wechat_message' && input.inputMode === 'voice_text' ? 'voice_text' : 'text', captureRequested = false;
    // 状态查询与提交使用同一条交代，但每次核对最新签名密钥和时效。
    const call = async (action, signal = request.signal) => {
      const secret = await secretSource(input.accountId);
      if (signal?.aborted) throw Error('候选请求已经停止，未继续提交。');
      const envelope = signWechatEnvelope({ receivingAccountId: input.accountId, platformUserId: input.senderId, messageId: 'weixin:' + key,
        conversationId: 'default', text: action === 'wechat_status' ? '核对消息' : text,
        inputMode, captureRequested, timestamp: now() }, secret);
      const response = await transport(url, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, input: { envelope } }), signal, redirect: 'error' });
      if (!response.ok) throw Error('候选入口暂时无法核对');
      return response.json();
    };
    let body, progress;
    try {
      const image = typeof input.mediaType === 'string' && input.mediaType.startsWith('image/');
      const progressAfterMs = image ? imageDelayMs : turnDelayMs;
      const canReport = initialAction === 'wechat_message' && input.sendProgress && progressAfterMs;
      let canStartProgress = Boolean(canReport);
      if (canReport && image) {
        // 图片在入队前处理。先只读核对仍在服务端的旧回执，避免本地记录过期后又提示一次。
        canStartProgress = false;
        try {
          const prior = await call('wechat_status', AbortSignal.any([request.signal, AbortSignal.timeout(750)]));
          if (prior?.status === 'not_found') canStartProgress = true;
          else if (prior?.status) body = prior;
        } catch { /* 只读探测失败时继续原处理，跳过进度。 */ }
      }
      if (canStartProgress) progress = progressForTurn(input, { signal: request.signal, image, delayMs: progressAfterMs,
        deliveryMs: progressDeliveryMs, log: options.log });
      if (!body && initialAction === 'wechat_message' && input.hasMedia) {
        let resolved;
        const fallback = unavailableMediaReply(input.mediaType);
        try { resolved = resolveExistingVoiceTranscript(input) || (resolveMedia ? await resolveMedia({
          text, mediaPath: input.mediaPath, mediaType: input.mediaType, loadMedia: input.loadMedia, durationMs: input.durationMs, signal: request.signal,
        }) : { ok: false, reply: fallback }); }
        catch { resolved = { ok: false, reply: fallback }; }
        if (resolved?.ok !== true || typeof resolved.text !== 'string') return { ok: true, json: async () => ({ ok: false, reply: typeof resolved?.reply === 'string' && resolved.reply ? resolved.reply : fallback }) };
        text = resolved.text;
        inputMode = resolved.inputMode === 'voice_text' ? 'voice_text' : 'image_text';
        captureRequested = inputMode === 'image_text';
      }
      if (!body && (typeof text !== 'string' || !text.trim() || [...text].length > 2000)) return { ok: true, json: async () => ({ ok: false, reply: TEXT_REPLY }) };
      body ||= await call(initialAction);
      let polls = 0;
      if (initialAction === 'wechat_message' && body?.ok === true && ['queued', 'processing', 'pending'].includes(body.status)) input.onQueued?.();
      while (['queued', 'processing', 'pending'].includes(body?.status) && body.delivery !== 'silent') {
        if (body.ok !== true || polls++ >= pollLimit) throw Error('本次核对超过等待预算');
        progress?.observe(body);
        await wait(pollIntervalMs, { signal: request.signal });
        if (request.signal?.aborted) throw Error('本次等待已经结束');
        body = await call('wechat_status');
      }
      if (initialAction === 'wechat_status' && body?.status === 'not_found') throw Error('先前的消息尚无回执');
      return { ok: true, json: async () => publicFailure(body) };
    } finally { await progress?.finish(); }
  };
  const bridge = module.createDirectWeixinBridge({
    url: url.href, secret: randomBytes(32).toString('hex'), journalPath: options.journalPath, timeoutMs: options.timeoutMs, ttlMs: options.ttlMs, maxEntries: options.maxEntries, now,
    log: record => { if (options.log) options.log({ event: 'navi_next_direct', elapsedMs: record.elapsedMs, outcome: record.outcome }); },
    fetch: fetchReceipt('wechat_message'),
    statusFetch: fetchReceipt('wechat_status'),
    uncertainReply: WECHAT_CHECK_CALENDAR_REPLY,
    sendRetryWait: options.sendRetryWait,
  });
  // input来自插件完成配对核对后的通道，公开HTTP不能调用此函数伪造发送人。
  function submit(input, returnAfterQueue = false) {
    if (!input || typeof input.send !== 'function') throw Error('微信回执发送器无效');
    for (const name of ['accountId', 'senderId']) if (typeof input[name] !== 'string' || !/^[A-Za-z0-9_.:@-]{1,160}$/.test(input[name])) throw Error('微信消息缺少有效通道身份，未执行日历操作。');
    if (input.messageId === undefined || input.messageId === null || !String(input.messageId).trim() || String(input.messageId).length > 200) throw Error('微信消息缺少稳定标识，未执行日历操作。');
    const queued = Promise.withResolvers();
    let queuedConfirmed = false;
    const snapshot = {
      accountId: input.accountId, senderId: input.senderId, messageId: String(input.messageId), text: input.text,
      mediaPath: input.mediaPath, mediaType: input.mediaType, hasMedia: input.mediaPath !== undefined || input.mediaType !== undefined,
      inputMode: input.inputMode, loadMedia: input.loadMedia, durationMs: input.durationMs,
      sendProgress: typeof input.sendProgress === 'function' ? input.sendProgress :
        input.deliveryContextToken ? reply => input.send(reply) : undefined,
      onQueued: returnAfterQueue ? () => { queuedConfirmed = true; queued.resolve(); } : undefined,
    };
    const delivery = context.run(snapshot, () => bridge({
      accountId: snapshot.accountId, senderId: snapshot.senderId, messageId: snapshot.messageId,
      text: snapshot.text, deliveryContextToken: input.deliveryContextToken,
      send: (reply, route) => input.send(publicReceipt(reply), route),
    }));
    if (!returnAfterQueue) return delivery;
    void delivery.catch(() => {
      if (queuedConfirmed) options.log?.({ event: 'navi_next_direct', outcome: 'queued_delivery_failed' });
    });
    return Promise.race([queued.promise, delivery]).then(() => ({ delivered: delivery }));
  }
  // 插件逐条等待处理函数。只有持久入队成功才放行下一条，回复仍由这次任务发送。
  return Object.assign(input => submit(input), {
    accept: input => submit(input, true),
    recover: (accountId, send) => bridge.recover(accountId, (reply, route) => send(publicReceipt(reply), route)),
  });
}

let productionBridge;
// 初始化保留同一份发送记录和连接，由直连处理与提前放行共用。
function getProductionBridge() {
  if (!productionBridge) productionBridge = (async () => {
    try {
      const config = await privateJson(process.env.NAVI_NEXT_BRIDGE_CONFIG_FILE);
      if (Object.keys(config).some(key => !['version', 'legacyDirectory', 'endpoint', 'wechatSecretsFile', 'journalPath', 'timeoutMs', 'ttlMs', 'maxEntries', 'media'].includes(key)) || config.version !== 1) invalid();
      for (const key of ['timeoutMs', 'ttlMs', 'maxEntries']) if (config[key] !== undefined && (!Number.isInteger(config[key]) || config[key] < 1 || config[key] > 2147483647)) invalid();
      return await createNextDirectWeixinBridge({ ...config, log: value => console.info(JSON.stringify(value)) });
    } catch { invalid(); }
  })();
  return productionBridge;
}

// 老版微信插件可以继续等待最终回复。
export async function handleDirectWeixinMessage(input) { return (await getProductionBridge())(input); }

// 新版补丁只等待可信服务确认入队，随后继续接收用户的下一条消息。
export async function acceptDirectWeixinMessage(input) { return (await getProductionBridge()).accept(input); }

// OpenClaw 已启动单独账号，按私有记录里的原接收人和上下文补送未领走的回执。
export async function recoverDirectWeixinReplies({ accountId, send }) {
  if (typeof accountId !== 'string' || !/^[A-Za-z0-9_.:@-]{1,160}$/.test(accountId) || typeof send !== 'function') invalid();
  return (await getProductionBridge()).recover(accountId, send);
}
