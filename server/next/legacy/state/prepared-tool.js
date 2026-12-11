const metadata = new WeakMap();
// 元数据跟随同一轮已校验工具对象，不写磁盘或对外消息。
export function setPreparedToolMetadata(value, meta) { metadata.set(value, meta); Object.defineProperties(value, { conversationToolCall: { value: true, configurable: true }, conversationContinuationId: { value: meta.continuationId, configurable: true }, conversationTimeEvidence: { value: meta.timeEvidence, configurable: true } }); }
// 仅返回服务端先前登记的元数据，普通对象上的同名字段无效。
export function getPreparedToolMetadata(value) { return metadata.get(value); }
const bareClockQualifications = new WeakSet();
// 签发对象不写入磁盘，也不允许跨轮从模型参数恢复。
export function issueBareClockEvidence(raw, startTime, continuationId) { const proof = Object.freeze({ raw, startTime, continuationId }); bareClockQualifications.add(proof); return proof; }
// 后续校验同时核对签发身份、原始短答和模型所选钟点。
export function matchesBareClockEvidence(proof, value, sourceText) { return typeof proof === 'object' && proof !== null && bareClockQualifications.has(proof) && value.startTime === proof.startTime && value.startTimeEvidence === proof.raw && sourceText.trim() === proof.raw; }
