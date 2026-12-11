// 赶路提示和空档查询共用线下地点的判断，会议号和远程会议不算线下地点。
export function offlinePlace(event: { location?: string }): string | undefined {
  const place = (event.location || '').replace(/\s+/gu, ' ').trim();
  if (!place || /https?:\/\/|线上|在线|视频会议|腾讯会议|飞书会议|会议号|\b(?:zoom|teams|webex|google meet|meeting id)\b/iu.test(place)) return;
  if (/^(?:待定|未定|待确认|暂无|无|未知|TBD|TBC|N\/A|-+|[\d -]{6,})$/iu.test(place)) return;
  return place.replace(/[\s\p{P}]/gu, '').toLowerCase() || undefined;
}
