// 媒体与转写回归只使用合成OCR和固定模型替身，不读取附件、不发微信或写日历。
import { describe, expect, it, vi } from 'vitest';
import { normalizeClawBotMessage } from '../src/wechat-bridge/inbound.js';
import { normalizeWeChatMessage } from '../src/wechat/message.js';
import { normalizeImageCalendarDraft, parseOcrCalendarDraft, parseOcrCalendarDraftWithModel } from '../src/image-capture/index.js';

const draft = { title: '客户沟通', date: '2030-01-01', startTime: '10:00', endTime: '11:30' };
// 外部消息使用固定身份，不触及真实用户或回复令牌。
function incoming(items: unknown[]) { return { accountId: 'fixture-account', message: { message_id: 'fixture-id', from_user_id: 'fixture-user', item_list: items as any } }; }

describe('微信媒体输入完整性', () => {
  for (const [name, items] of [
    ['多段文字', [{type:1,text_item:{text:'明天14点客户沟通'}},{type:1,text_item:{text:'世纪大道100号12层'}},{type:1,text_item:{text:'另有16点复盘'}}]],
    ['多段语音转写', [{type:3,voice_item:{text:'明天14点客户沟通'}},{type:3,voice_item:{text:'世纪大道100号12层'}},{type:3,voice_item:{text:'另有16点复盘'}}]],
    ['文字混合语音', [{type:1,text_item:{text:'明天14点客户沟通'}},{type:3,voice_item:{text:'世纪大道100号12层'}},{type:1,text_item:{text:'另有16点复盘'}}]],
  ] as const) it('完整保留'+name+'，不只取第一项', () => {
    const result = normalizeClawBotMessage(incoming([...items])); expect(result.ok).toBe(true); if(result.ok)expect(result.message.text).toBe('明天14点客户沟通\n世纪大道100号12层\n另有16点复盘');
  });

  for (const unsupported of [{type:2},{type:4},{type:3,voice_item:{text:'   '}}]) it('混合消息中未读取的媒体不能被当成已读文本：'+unsupported.type, () => {
    const result = normalizeClawBotMessage(incoming([{type:1,text_item:{text:'按附件里的信息安排'}},unsupported])); expect(result.ok).toBe(false);
  });

  for(const separator of ['\n','\r\n','\u2028'])it('文字和语音转写保留事项换行：'+JSON.stringify(separator),()=>{
    const text=`  明天１４：００客户沟通${separator} A座２４０６室  `;
    expect(normalizeWeChatMessage({id:'fixture-text',kind:'text',text}).text).toBe('明天14:00客户沟通\nA座2406室'); expect(normalizeWeChatMessage({id:'fixture-voice',kind:'voice_transcript',transcript:text}).text).toBe('明天14:00客户沟通\nA座2406室');
  });

  it('不合法的外部消息形状返回明确失败，不抛出trim或迭代异常',()=>{
    for(const value of [incoming([null]),{...incoming([]),message:{message_id:'x',from_user_id:'u',item_list:{text:'wrong'}}},{...incoming([]),message:{message_id:'x',from_user_id:17,item_list:[]}}])expect(()=>normalizeClawBotMessage(value as any)).not.toThrow();
    expect(normalizeWeChatMessage({id:'invalid-transcript',kind:'voice_transcript',transcript:null} as any).text).toBe('');
  });
});

describe('图片草案共同合同',()=>{
  for(const value of [{...draft,startTime:'23:00',endTime:'01:00'},{...draft,endDate:'2030-02-30'},{...draft,endDate:'2030-01-02',endTime:undefined}])it('非法结束区间失败关闭：'+JSON.stringify(value),()=>{expect(normalizeImageCalendarDraft(value).ok).toBe(false);});

  it('跨日结束与多次/到点提醒字段完整保留',()=>{
    expect(normalizeImageCalendarDraft({...draft,startTime:'23:00',endTime:'01:00',endDate:'2030-01-02',reminderMinutes:[30,10],reminderAtStart:true})).toEqual({ok:true,draft:{...draft,startTime:'23:00',endTime:'01:00',endDate:'2030-01-02',reminderMinutes:[30,10],reminderAtStart:true}});
  });

  for(const reminders of [[10,-1],[10,'不明确'],Infinity])it('非法提醒不静默过滤或伪装识别成功：'+String(reminders),()=>{expect(normalizeImageCalendarDraft({...draft,reminderMinutes:reminders}).ok).toBe(false);});

  for(const ocr of ['2030年1月1日\n客户沟通\n会议号123456789\n密码8888','客户沟通\n2030-01-01\n地址A座2406室','只有标题和日期2030年1月1日，没有开始时刻'])it('OCR没有开始时刻时不能接受模型补出的10点：'+ocr.slice(0,12),async()=>{
    const result=await parseOcrCalendarDraftWithModel(ocr,{model:'fixture',transport:async()=>({content:JSON.stringify(draft)})}); expect(result.ok).toBe(false); expect(result.sourceText).toBe(ocr);
  });

  for(const content of ['not-json',JSON.stringify({error:'missing_fields'}),'throw'])it('OCR已读但解析失败仍保留原文，不泄露模型错误：'+content.slice(0,12),async()=>{
    const ocr='客户沟通\n2030-01-01 10:00'; const transport=vi.fn(async()=>{if(content==='throw')throw Error('private-provider-token');return{content};}); const result=await parseOcrCalendarDraftWithModel(ocr,{model:'fixture',transport}); expect(result.ok).toBe(false); expect(result.sourceText).toBe(ocr); expect(JSON.stringify(result)).not.toContain('private-provider-token'); expect(transport).toHaveBeenCalledTimes(1);
  });

  it('标准日期行不会被当成会议标题，未定时间也保留OCR供主链追问',()=>{
    const ocr='2030-01-01 10:00 至 11:30\n客户沟通\n会议号123456789'; const result=parseOcrCalendarDraft(ocr); expect(result.ok).toBe(true);if(result.ok)expect(result.draft.title).toBe('客户沟通');
    const missing='客户沟通\n会议号123456789'; const incomplete=parseOcrCalendarDraft(missing); expect(incomplete.ok).toBe(false);expect(incomplete.sourceText).toBe(missing);
  });

  for(const ocr of ['客户沟通\n10:00\n2030年1月1日','2030年1月1日\r\n10:00\r\n123456789','10:00\n2030-01-01\n客户沟通'])it('分行OCR保留时刻边界，不把下一行数字贴到10点后面：'+ocr.slice(0,12),async()=>{
    const result=await parseOcrCalendarDraftWithModel(ocr,{model:'fixture',transport:async()=>({content:JSON.stringify(draft)})});expect(result.ok).toBe(true);expect(result.sourceText).toBe(ocr);
  });
});
