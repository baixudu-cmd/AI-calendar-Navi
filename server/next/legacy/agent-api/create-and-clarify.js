// 创建与追问组合流程：通过注入的主创建函数写入，成功后才保存待补时间草稿。
import { businessQuestionForMissing } from "../business-scope/index.js";
// 保留主流程的写入事实和失败回复，冲突或部分失败时不覆盖追问状态。
export async function executeCreateAndClarify(input) {
    const createAction = input.action.events.length === 1
        ? { type: "create_event", event: input.action.events[0] }
        : { type: "create_events", events: input.action.events };
    const created = await input.executeCreate(createAction);
    if (!created.ok || (created.actionType !== "create_event" && created.actionType !== "create_events"))
        return created;
    const clarification = input.replyContext ? { ...input.action.clarification, question: businessQuestionForMissing(input.action.clarification.missing, { ...input.action.clarification.createDraft, ...input.replyContext }) } : input.action.clarification;
    try {
        input.state.update({ pending_clarification: clarification });
    }
    catch {
        return { ...created, ok: false, actionType: "create_and_clarify", reply: `${created.reply}\n\n待补信息未能保存：${clarification.question}` };
    }
    return { ...created, actionType: "create_and_clarify", reply: `${created.reply}\n\n${clarification.question}` };
}
