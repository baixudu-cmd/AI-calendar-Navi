import { renderDialogueFacts, replyWarnings, withReplyWarnings, SUCCESS_RECEIPT_ACTIONS, canRenderCombinationReceipt } from './reply-render.js';
// 复杂写入保留原回执，普通写入使用真实字段；模型不能代替这部分确认。
export function buildDialogueLayout(input) {
    const extended = input.operations.some(op => ['create_recurring_event', 'create_and_clarify', 'create_and_propose_schedule', 'confirm_plan', 'confirm_schedule'].includes(op.type) || op.type === 'update_and_create_events' && !canRenderCombinationReceipt(input));
    let receipt = input.writes.length && !extended ? renderDialogueFacts({ ...input, actionTypes: [], operations: input.operations.filter(op => SUCCESS_RECEIPT_ACTIONS.has(op.type)), queries: [], todos: [], state: {} }) : '';
    for (const warning of replyWarnings(input))
        receipt = receipt.replace(warning, '');
    const agenda = input.actionTypes.some(type => ['review_agenda', 'list_events'].includes(type)) ? renderDialogueFacts({ ...input, actionTypes: ['review_agenda'], operations: input.operations.filter(op => ['review_agenda', 'list_events'].includes(op.type)), writes: [], fallbackReply: '' }) : '';
    const mandatory = input.operations.filter(op => !['list_events', 'review_agenda', 'conversation_reply', ...(!extended && receipt.trim() ? [...SUCCESS_RECEIPT_ACTIONS] : [])].includes(op.type)).map(op => op.reply);
    return { before: [receipt.trim(), agenda].filter(Boolean), after: mandatory.filter(Boolean) };
}
// 只归一化空白与句末标点，不把不同时间、数字或否定词当成相同内容。
function comparable(text) { return text.normalize('NFKC').replace(/\s+/gu, '').replace(/[。！？.!?]+$/u, ''); }
// 只删已经原样展示的整段，不按关键词猜测两句话是否含义相同。
export function finishDialogueReply(input, layout, paragraphs) {
    const visible = new Set([...layout.before, ...layout.after].flatMap(block => [block, ...block.split('\n')]).map(comparable));
    const seen = new Set();
    const commentary = paragraphs.filter(body => { const key = comparable(body); if (!key || visible.has(key) || seen.has(key))
        return false; seen.add(key); return true; });
    const sections = [...layout.before, ...commentary, ...layout.after], unique = [];
    seen.clear();
    for (const section of sections) {
        const key = comparable(section);
        if (!key || seen.has(key))
            continue;
        seen.add(key);
        unique.push(section);
    }
    return withReplyWarnings(unique.join('\n\n') || renderDialogueFacts(input), input);
}
