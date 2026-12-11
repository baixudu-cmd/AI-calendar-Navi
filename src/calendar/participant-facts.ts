// 从日历事件提取参会名单，供连接器和会议筛选共用。
export type ParticipantFacts = {
  names: string[];
  relations: string[];
  complete: boolean;
  relationsComplete: boolean;
};

// 仅接受长度合理且不含控制字符的参会人字段。
function plain(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const text = value.trim();
  if (text.length > 0 && text.length <= 240 && !/[\x00-\x1f]/u.test(value)) return text;
}

// 只从对象读取供应商字段。
function fields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
}

// 缺失或不完整的名单不能证明某人没有参会。
export function participantFacts(value: unknown): ParticipantFacts | undefined {
  const event = fields(value);
  const list = event.attendees ?? event.participants ?? event.attendees_names;
  if (!Array.isArray(list) || list.length > 200) return;
  let complete = event.attendeesComplete === true || event.participantsComplete === true;
  const names: string[] = [];
  const relations: string[] = [];
  for (const person of list) {
    const attendee = fields(person);
    const name = plain(typeof person === 'string' ? person :
      attendee.displayName || attendee.name || fields(attendee.emailAddress).name);
    if (name) names.push(name);
    else complete = false;
    const relation = plain(attendee.relationship);
    if (relation) relations.push(relation);
  }
  const relationsComplete = list.length > 0 && complete && relations.length === list.length;
  return { names, relations, complete, relationsComplete };
}
