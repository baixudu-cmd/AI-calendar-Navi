// 只投影供应商已有的参会人姓名和关系标签。缺失或不完整的名单不能证明某人没有参会。
function plain(value) { return typeof value==='string' && value.trim().length>0 && value.trim().length<=240 && !/[\x00-\x1f]/u.test(value) ? value.trim() : undefined; }

// 仅接受表示参会人的字段，不把标题、组织者或会议备注当作邀请名单。
export function participantFacts(event) {
    const list = event.attendees ?? event.participants ?? event.attendees_names;
    if (!Array.isArray(list) || list.length>200) return;
    let complete = event.attendeesComplete === true || event.participantsComplete === true;
    const names = [], relations = [];
    for (const person of list) {
        const name = plain(typeof person==='string'? person : person?.displayName || person?.name || person?.emailAddress?.name);
        if (name) names.push(name); else complete=false;
        const relation = plain(person?.relationship);
        if (relation) relations.push(relation);
    }
    return {names,relations,complete,relationsComplete:list.length>0 && complete && relations.length===list.length};
}
