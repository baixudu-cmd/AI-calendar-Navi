// 汇总飞书同一会议的多个日历视图，保留各来源引用；adapter负责读取和实际写入。

// 只按供应商真实编号与相同会议事实识别副视图，不按同名同时间合并独立会议。
function meetingKey(row) {
  if (row.provider !== 'feishu') return undefined;
  const event = row.event;
  return JSON.stringify([event.id, row.mapped.title, row.mapped.start, row.mapped.end || null,
    row.mapped.location || '', row.mapped.notes || '', row.mapped.recurrence || null]);
}

// 相同会议优先沿用默认来源，其次使用可写来源，避免编号随目录遍历次序变化。
function preferred(left, right, writeCalendarId) {
  const rank = row => row.calendarId === writeCalendarId ? 0 : row.writable ? 1 : 2;
  return rank(left) - rank(right) || left.calendarId.localeCompare(right.calendarId);
}

// 只有内容一致且真实编号相同的飞书副视图折叠；不同实例、冲突快照和其他供应商全部保留。
export function distinctCalendarEvents(rows, writeCalendarId) {
  const selected = [], groups = new Map();
  for (const row of rows) {
    const key = meetingKey(row);
    if (key === undefined) { selected.push(row); continue; }
    const index = groups.get(key);
    if (index === undefined) { groups.set(key, selected.length); selected.push(row); }
    else if (preferred(row, selected[index], writeCalendarId) < 0) selected[index] = row;
  }
  return selected.map(row => row.mapped).sort((left, right) => left.start.localeCompare(right.start) || left.id.localeCompare(right.id));
}
