// 日期、会议编号与时刻之间的空白不能让时间校验把数字误接到一起。
import {it,expect} from 'vitest';import {hasStartTimeEvidence} from '../src/tool-contract/time-evidence.js';
it.each(['2026-11-02 14:00–15:30','2026-11-02\n14:00—15:30','2026-11-02　１４：００—１５：３０','会议号123456789 14:00 开始'])('保留合法时刻与前置数字之间的边界 %s',source=>{expect(hasStartTimeEvidence({startTime:'14:00',startTimeEvidence:'14:00'},source)).toBe(true);});
it.each(['2026-11-0214:00','314:00','214:00'])('没有分隔时不能从连续数字中借出另一个时刻 %s',source=>{expect(hasStartTimeEvidence({startTime:'14:00',startTimeEvidence:'14:00'},source)).toBe(false);});
