// OCR换行必须保留数字字段边界，时间证据仍不能截取连续长数字的一部分。
import {describe,it,expect} from 'vitest';
import {hasStartTimeEvidence} from '../src/tool-contract/time-evidence.js';
describe('图片文字时间边界',()=>{
 for(const [startTime,sourceText] of [['15:30','09:41\n会议号310 250 660\n15:30\n2026年5月4日'],['10:45','10:45 2026-11-04\n项目评审'],['18:20','开始 18:20\n300 240 650\n结束19:20']]){
  it(startTime+'后面的日期或编号不与时刻合并',()=>{expect(hasStartTimeEvidence({startTime,startTimeEvidence:startTime},sourceText)).toBe(true);});
 }
 for(const sourceText of ['115:30','15:300','315:30']){
  it(sourceText+'不能截出合法时刻',()=>{expect(hasStartTimeEvidence({startTime:'15:30',startTimeEvidence:'15:30'},sourceText)).toBe(false);});
 }
});
