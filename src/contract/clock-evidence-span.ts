// 从本轮有界原文证据中取出自己的起点，允许模型提交整句而不改变已验证钟点。
export function ownClockEvidence(evidence: unknown, text: string, firstClock: string): string {
    const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/g, '');
    if (typeof evidence !== 'string' || !evidence.trim() || evidence.length > 2000)
        throw Error('本事项需要本轮独立钟点证据。');
    const proof = normalize(evidence), source = normalize(text), clock = normalize(firstClock);
    if (!source.includes(proof) || !proof.includes(clock))
        throw Error('本事项需要本轮独立钟点证据。');
    return firstClock;
}
