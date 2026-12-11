// 中文分针必须与实际时刻一致，不能因校验器只认数字而阻断正常补时间。
import {describe,it,expect} from 'vitest';
import {hasStartTimeEvidence} from '../src/tool-contract/time-evidence.js';

describe('中文分钟的原文证据',()=>{
 for(const [time,evidence,source] of [['03:00','三点','周四三点跟合成甲聊'],['04:20','四点二十','星期五四点二十见合成乙'],['02:30','两点半','礼拜六两点半复盘']]){
  it(source+'的星期与钟点有独立边界',()=>expect(hasStartTimeEvidence({startTime:time,startTimeEvidence:evidence},source,{allowAmbiguousPeriod:true})).toBe(true));
 }
 for(const [time,evidence] of [['16:10','下午四点十分'],['14:20','下午两点二十开始'],['11:05','上午十一点零五分'],['16:10','十六点十分'],['14:15','下午两点一刻'],['10:45','上午十点三刻']]){
  it(evidence+'可用于准确补时',()=>expect(hasStartTimeEvidence({startTime:time,startTimeEvidence:evidence},'就'+evidence+'，放日历。')).toBe(true));
 }
 for(const [time,evidence] of [['16:00','下午四点十分'],['14:02','下午两点二十'],['11:05','上午十一点五十分'],['14:20','上午两点二十']]){
  it(evidence+'不能证明'+time,()=>expect(hasStartTimeEvidence({startTime:time,startTimeEvidence:evidence},evidence)).toBe(false));
 }
});
