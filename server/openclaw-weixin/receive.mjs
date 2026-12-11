// 专用微信号只接收扫码确认的本人文本，把消息交给现有 Navi 日程入口。
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { accountFiles, isolatedDirectories, normalizeBot, readConfig, readPrivate, wechatOrigin, wechatSender, writePrivate } from './state.mjs';
import { downloadWechatMedia, validWechatMediaSource, wechatMediaSource } from './receive-media.mjs';

const maxBatch = 128, maxCursor = 262_144;

// 微信没提供接收字段时，信任已验证的专属 Bot 拉取通道；提供后必须精确匹配。
function matchesReceiver(value, accountId) {
  if (value === undefined || value === '') return true;
  try { return normalizeBot(value) === accountId; } catch { return false; }
}

// 只接受可重放去重的消息标识，不用本地时间制造消息编号。
function inboundId(message) {
  const raw = message.message_id;
  if (Number.isSafeInteger(raw) && raw > 0 || typeof raw === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(raw)) return `id:${raw}`;
  if (typeof message.client_id === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(message.client_id)) return `client:${message.client_id}`;
  return undefined;
}

// 先过滤本人和账号，再读取正文和上下文；只报告固定的拒绝原因。
function inspectInbound(message, pairing) {
  if (!message || typeof message !== 'object') return { reason: 'malformed' };
  if (message.from_user_id !== pairing.senderId) return { reason: 'sender' };
  if (!matchesReceiver(message.to_user_id, pairing.accountId)) {
    return { reason: message.to_user_id === pairing.senderId ? 'receiverIsSender' : 'receiver' };
  }
  if (message.message_type !== undefined && message.message_type !== 1) return { reason: 'messageType' };
  if (typeof message.context_token !== 'string' || !/^[\x21-\x7e]{1,8192}$/.test(message.context_token)) return { reason: 'context' };
  const id = inboundId(message);
  if (!id) return { reason: typeof message.message_id === 'number' && !Number.isSafeInteger(message.message_id) ? 'unsafeNumericId' : 'messageId' };
  if (!Array.isArray(message.item_list)) return { reason: 'itemList' };
  const item = message.item_list.find(value => value?.type === 1 && typeof value?.text_item?.text === 'string');
  const voice = message.item_list.find(value => value?.type === 3 && value?.voice_item);
  const image = message.item_list.find(value => value?.type === 2 && value?.image_item);
  const transcript = typeof voice?.voice_item.text === 'string' ? voice.voice_item.text.trim() : '';
  const caption = item?.text_item.text.trim() || '';
  const row = { id, contextToken: message.context_token, text: [...(transcript || caption)].slice(0, 2001).join('') };
  if (voice && transcript) return { row: { ...row, inputMode: 'voice_text' } };
  if (!voice && !image) return row.text ? { row } : { reason: 'text' };
  const mediaSource = wechatMediaSource(voice || image, Boolean(voice));
  const duration = voice?.voice_item.playtime;
  return { row: { ...row, text: voice ? '[语音]' : row.text || '[图片]', mediaType: voice ? 'audio/wechat' : 'image/wechat',
    ...(mediaSource ? { mediaSource } : {}), ...(Number.isInteger(duration) && duration > 0 ? { durationMs: duration } : {}) } };
}

// 暴露正常的消息筛选结果，不把拒绝记录送入业务模块。
export function selectInbound(message, pairing) {
  return inspectInbound(message, pairing).row ?? null;
}

// 只有官方拉取明确成功才接受新的游标和批次。
function incomingBatch(response, pairing, previous, observe) {
  if (!response || typeof response !== 'object' || (response.ret ?? 0) !== 0 || (response.errcode ?? 0) !== 0 ||
      !Array.isArray(response.msgs ?? []) || (response.msgs?.length ?? 0) > maxBatch) throw Error('WECHAT_UPDATE_FAILED');
  const cursor = response.get_updates_buf || previous;
  if (typeof cursor !== 'string' || cursor.length > maxCursor) throw Error('INVALID_WECHAT_CURSOR');
  const messages = response.msgs ?? [];
  const counts = { observed: messages.length, accepted: 0, duplicate: 0 };
  const unique = new Map();
  for (const message of messages) {
    const { row, reason } = inspectInbound(message, pairing);
    if (row) {
      if (unique.has(row.id)) counts.duplicate++;
      else { unique.set(row.id, row); counts.accepted++; }
    } else counts[reason] = (counts[reason] ?? 0) + 1;
  }
  if (messages.length > 0) observe(counts);
  return { cursor, pending: [...unique.values()] };
}

// 游标和暂未处理的消息是同一份原子记录，保存失败不会先执行日历操作。
export function createReceiver({ pairing, getUpdates, sendReply, bridge, readState, writeState, writeContext, loadMedia = downloadWechatMedia, observe = () => {} }) {
  const accountId = normalizeBot(pairing?.accountId); const senderId = wechatSender(pairing?.senderId);
  const start = { version: 1, accountId, senderId, cursor: '', pending: [] };
  const inFlight = new Map();
  let running = false;

  // 进程恢复时再次确认状态归属，不能加载其他接收账号的队列。
  function restore(value) {
    if (value === undefined) return start;
    if (value?.version !== 1 || value.accountId !== accountId || value.senderId !== senderId ||
      typeof value.cursor !== 'string' || value.cursor.length > maxCursor || !Array.isArray(value.pending) || value.pending.length > maxBatch ||
      !value.pending.every(row => row && /^(?:id|client):[a-zA-Z0-9_.:-]{1,160}$/.test(row.id) &&
        typeof row.contextToken === 'string' && /^[\x21-\x7e]{1,8192}$/.test(row.contextToken) &&
        (row.inputMode === undefined || row.inputMode === 'voice_text') &&
        (row.mediaType === undefined || ['audio/wechat', 'image/wechat'].includes(row.mediaType)) &&
        (row.mediaSource === undefined || row.mediaType !== undefined && validWechatMediaSource(row.mediaSource)) &&
        (row.durationMs === undefined || row.mediaType === 'audio/wechat' && Number.isInteger(row.durationMs) && row.durationMs > 0) &&
        typeof row.text === 'string' && row.text.length > 0 && [...row.text].length <= 2001)) throw Error('STATE_ROUTE_MISMATCH');
    return value;
  }

  // 每次回复只使用确认的发送人和本条消息的原始上下文，客户端编号在重试间相同。
  async function bridgeInput(message) {
    await writeContext({ [senderId]: message.contextToken });
    const id = createHash('sha256').update(JSON.stringify([accountId, senderId, message.id])).digest('hex').slice(0, 40);
    const send = clientId => async (text, { signal, timeoutMs } = {}) => {
      if (typeof text !== 'string' || !text.trim() || text.length > 32_000) throw Error('INVALID_REPLY');
      if (signal?.aborted) return;
      await sendReply({ to: senderId, text, contextToken: message.contextToken, clientId, ...(timeoutMs ? { timeoutMs } : {}) });
    };
    return { accountId, senderId, messageId: message.id, text: message.text, ...(message.inputMode ? { inputMode: message.inputMode } : {}),
      ...(message.mediaType ? { mediaType: message.mediaType, durationMs: message.durationMs,
        ...(message.mediaSource ? { loadMedia: options => loadMedia(message.mediaSource, options) } : {}) } : {}),
      send: send('navi-' + id), sendProgress: send('navi-progress-' + id) };
  }

  // 仅在服务确认接收后继续拉消息，本地仍保留未完成发送的记录并支持重启核对。
  async function acceptPending(state, signal) {
    for (const message of state.pending) {
      if (signal?.aborted) break;
      if (inFlight.has(message.id)) continue;
      const { delivered } = await bridge.accept(await bridgeInput(message));
      const flight = { status: 'processing' };
      flight.finished = delivered.then(() => { flight.status = 'complete'; }, error => {
        flight.status = 'failed';
        flight.error = error;
      });
      inFlight.set(message.id, flight);
    }
  }

  // 只移除已经完成发送或合并为静默回执的队首。发送失败仍从原消息编号恢复。
  async function flushDelivered(state) {
    const index = state.pending.findIndex(message => inFlight.get(message.id)?.status !== 'complete');
    const count = index === -1 ? state.pending.length : index;
    const head = state.pending[count];
    const firstUnsent = inFlight.get(head?.id);
    if (count) {
      const remaining = { ...state, pending: state.pending.slice(count) };
      await writeState(remaining);
      for (const message of state.pending.slice(0, count)) inFlight.delete(message.id);
      state = remaining;
    }
    if (firstUnsent?.status === 'failed') {
      inFlight.delete(head.id);
      throw firstUnsent.error;
    }
    return state;
  }

  // 独立通道在上一条等待回复期间继续长轮询，游标和新消息一起落盘。
  async function tickAccepted(state, signal) {
    state = await flushDelivered(state);
    await acceptPending(state, signal);
    state = await flushDelivered(state);
    if (signal?.aborted) return;
    if (state.pending.length >= maxBatch) {
      await inFlight.get(state.pending[0].id)?.finished;
      await flushDelivered(state);
      return;
    }
    const next = incomingBatch(await getUpdates(state.cursor), pairing, state.cursor, observe);
    if (signal?.aborted) return;
    state = await flushDelivered(state);
    const existing = new Set(state.pending.map(message => message.id));
    const added = next.pending.filter(message => !existing.has(message.id));
    while (state.pending.length + added.length > maxBatch) {
      await inFlight.get(state.pending[0].id)?.finished;
      state = await flushDelivered(state);
    }
    if (state.cursor !== next.cursor || added.length) {
      state = { ...state, cursor: next.cursor, pending: [...state.pending, ...added] };
      await writeState(state);
    }
    await acceptPending(state, signal);
    await flushDelivered(state);
  }

  // 既有 Navi 日志处理业务幂等；这里等待成功再完成队列条目，异常保留以便恢复。
  return async function tick({ signal } = {}) {
    if (running) throw Error('RECEIVER_BUSY');
    running = true;
    try {
      let state = restore(await readState());
      if (signal?.aborted) return;
      if (typeof bridge.accept === 'function') return await tickAccepted(state, signal);
      if (state.pending.length === 0) {
        const next = incomingBatch(await getUpdates(state.cursor), pairing, state.cursor, observe);
        if (signal?.aborted) return;
        if (next.cursor !== state.cursor || next.pending.length) {
          state = { ...state, ...next };
          await writeState(state);
        }
      }
      for (const message of state.pending) {
        if (signal?.aborted) return;
        await bridge(await bridgeInput(message));
        state = { ...state, pending: state.pending.slice(1) };
        await writeState(state);
      }
    } finally { running = false; }
  };
}

// 微信消息编号是 64 位整数，从原始 JSON 恢复十进制编号，防止浮点舍入后丢消息或误去重。
export function parseWechatUpdates(raw) {
  return JSON.parse(raw, (key, value, context) => {
    if (key === 'message_id' && typeof value === 'number' && !Number.isSafeInteger(value) &&
        /^[1-9][0-9]{0,19}$/.test(context?.source ?? '')) return context.source;
    return value;
  });
}

// 保留官方拉取接口和正常超时行为，只替换会丢精度的默认 JSON 解析步骤。
function officialUpdates(api, credentials) {
  return async cursor => {
    try {
      const raw = await api.apiPostFetch({
        baseUrl: credentials.baseUrl, token: credentials.token, endpoint: 'ilink/bot/getupdates',
        timeoutMs: 30_000, label: 'getUpdates',
        body: JSON.stringify({ get_updates_buf: cursor, base_info: api.buildBaseInfo() }),
      });
      return parseWechatUpdates(raw);
    } catch (error) {
      if (error.name === 'AbortError') return { ret: 0, msgs: [], get_updates_buf: cursor };
      throw error;
    }
  };
}

// 调用官方 SDK 的发送接口，固定客户端编号可在响应中断后复核同一条消息。
function officialSender(api, types, credentials) {
  return async ({ to, text, contextToken, clientId, timeoutMs = 12_000 }) => {
    const reply = await api.apiPostFetch({
      baseUrl: credentials.baseUrl, token: credentials.token, endpoint: 'ilink/bot/sendmessage', timeoutMs,
      label: 'sendMessage', body: JSON.stringify({
        msg: { from_user_id: '', to_user_id: to, client_id: clientId, message_type: types.MessageType.BOT,
          message_state: types.MessageState.FINISH, context_token: contextToken,
          item_list: [{ type: types.MessageItemType.TEXT, text_item: { text } }] },
        base_info: api.buildBaseInfo(),
      }),
    });
    if (reply.trim()) {
      const result = JSON.parse(reply);
      if (!result || (result.ret ?? 0) !== 0 || (result.errcode ?? 0) !== 0) throw Error('WECHAT_REPLY_NOT_CONFIRMED');
    }
  };
}

// 正式运行只加载隔离目录中的单个账号，同时复用现有 Navi 本机桥接。
async function run(filename) {
  process.umask(0o077);
  const cfg = await readConfig(filename);
  const { target } = await isolatedDirectories(cfg.stateDirectory, cfg.protectedOwnerStateDirectory, { create: false });
  process.env.OPENCLAW_STATE_DIR = target;
  process.env.OPENCLAW_LOG_LEVEL = 'FATAL';
  const rawPairing = await readPrivate(path.join(target, 'pairing.json'));
  const pairing = { accountId: normalizeBot(rawPairing?.accountId), senderId: wechatSender(rawPairing?.senderId) };
  const files = accountFiles(target, pairing.accountId);
  const raw = await readPrivate(files.credentials);
  if (!raw || raw.userId !== pairing.senderId || typeof raw.token !== 'string' || !/^[\x21-\x7e]{16,8192}$/.test(raw.token)) throw Error('STATE_ROUTE_MISMATCH');
  const credentials = { baseUrl: wechatOrigin(raw.baseUrl), token: raw.token };
  const stateFile = path.join(target, 'receive-state.json');
  const moduleUrl = relative => pathToFileURL(path.join(cfg.pluginDirectory, 'dist/src', relative)).href;
  const [api, types, navi] = await Promise.all([import(moduleUrl('api/api.js')), import(moduleUrl('api/types.js')), import(pathToFileURL(cfg.bridgeModule).href)]);
  const bridge = await navi.createNextDirectWeixinBridge(cfg.bridgeOptions);
  let lastObserved = 0;
  // 每十秒最多输出一行分类计数，永远不记录消息、账号、密钥或微信响应正文。
  function observe(counts) {
    if (Date.now() - lastObserved < 10_000) return;
    lastObserved = Date.now();
    console.log('NAVI_FRIEND_INBOUND ' + JSON.stringify(counts));
  }
  const tick = createReceiver({
    pairing, bridge, observe, sendReply: officialSender(api, types, credentials),
    getUpdates: officialUpdates(api, credentials),
    readState: () => readPrivate(stateFile, { missing: true }),
    writeState: state => writePrivate(stateFile, JSON.stringify(state)),
    writeContext: value => writePrivate(files.context, JSON.stringify(value)),
  });
  const controller = new AbortController();
  process.once('SIGTERM', () => controller.abort());
  process.once('SIGINT', () => controller.abort());
  // 官方插件在轮询前向微信报到，进程退出时只撤下同一个朋友的通道。
  async function notifyLifecycle(phase, operation) {
    try {
      const response = await operation({ ...credentials, timeoutMs: 8_000 });
      const accepted = response && (response.ret ?? 0) === 0 && (response.errcode ?? 0) === 0;
      console.log('NAVI_FRIEND_PROVIDER_' + phase + ' ' + (accepted ? 'ACK' : 'UNCONFIRMED'));
    } catch { console.log('NAVI_FRIEND_PROVIDER_' + phase + ' UNCONFIRMED'); }
  }
  await notifyLifecycle('START', api.notifyStart);
  let failures = 0;
  console.log('NAVI_FRIEND_RECEIVER_READY');
  try {
    while (!controller.signal.aborted) {
      try {
        await tick(controller);
        failures = 0;
        if (!controller.signal.aborted) await sleep(100, undefined, { signal: controller.signal });
      }
      catch (error) {
        if (controller.signal.aborted) break;
        if (error.message === 'STATE_ROUTE_MISMATCH') throw error;
        failures++;
        if (failures === 1 || failures % 20 === 0) console.error('NAVI_FRIEND_RECEIVER_RETRY');
        try { await sleep(Math.min(failures * 1000, 30_000), undefined, { signal: controller.signal }); } catch { break; }
      }
    }
  } finally { await notifyLifecycle('STOP', api.notifyStop); }
}

// 运行日志不输出原始消息、私有路径或任何凭据。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await run(process.argv[2]).catch(error => {
    const reason = /^[A-Z][A-Z_]{2,48}$/.test(error.message) ? error.message : 'RECEIVER_FAILED';
    console.error('NAVI_FRIEND_RECEIVER_FAILED ' + reason);
    process.exitCode = 1;
  });
}
