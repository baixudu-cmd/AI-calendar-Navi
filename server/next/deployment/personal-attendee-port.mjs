// 个人同步只核对和添加固定参与人；调用方的授权和领取在实际 HTTP 提交前复查。
export function createPersonalAttendeePort(config,json) {
  // 日程编号来自创建回执，不能让带路径含义的编号改变目标端点。
  function endpoint(eventId) {
    if (typeof eventId!=='string' || !eventId.trim() || /^\.{1,2}$/.test(eventId) || /[\x00-\x1f\x7f]/.test(eventId) || eventId.length>4096) throw Error('日程编号无效');
    const url=new URL('https://open.feishu.cn/open-apis/calendar/v4/calendars/'+encodeURIComponent(config.calendarId)+'/events/'+encodeURIComponent(eventId)+'/attendees');
    url.searchParams.set('user_id_type','open_id');
    return url;
  }
  // 读到本人即可确认；分页缺失或未返回用户身份时，不能认定参与人不存在。
  async function personalAttendeeStatus(eventId) {
    const url=endpoint(eventId), seen=new Set(), person=config.defaultAttendeeOpenId?.trim();
    let incomplete=false;
    for (let i=0;i<50;i++) {
      const {response,data}=await json(url.href,{sourceStatus:true});
      if ([193001,193003].includes(data?.code) && [200,404].includes(response.status) || data?.code===193003 && response.status===403) return 'deleted';
      if (response.status<200 || response.status>=300 || data?.code!==0 || !Array.isArray(data.data?.items)) throw Error('个人日历的参与人未读全');
      for (const item of data.data.items) {
        if (item?.type==='user' && item.user_id===person && person) return 'present';
        if (!item?.type || item.type==='user' && !item.user_id) incomplete=true;
      }
      if (data.data.has_more===false && !incomplete) return 'absent';
      const token=data.data.page_token;
      if (data.data.has_more!==true || !token || seen.has(token)) break;
      seen.add(token);url.searchParams.set('page_token',token);
    }
    throw Error('个人日历的参与人未读全');
  }
  // 后台只新增本人且关闭邀请通知；日程的其他参与人照常保留。
  async function addPersonalAttendee(eventId) {
    const user_id=config.defaultAttendeeOpenId?.trim();
    if (!user_id) throw Error('个人日历尚未配置参与人');
    const rejection=()=>Object.assign(Error('飞书已拒绝添加参与人'),{code:'PERSONAL_ATTENDEE_NOT_ADDED'});
    let result;
    try { result=await json(endpoint(eventId).href,{method:'POST',body:JSON.stringify({attendees:[{type:'user',user_id,is_optional:false}],need_notification:false})}); }
    catch (error) { if (error?.code==='AUTH_REQUIRED') throw rejection(); throw error; }
    const {response,data}=result;
    if ([400,401,403,404,429].includes(response.status) || response.status===200 && [193002,99991663,99991672].includes(data?.code)) throw rejection();
    if (response.status<200 || response.status>=300 || data?.code!==0) throw Error('飞书未确认参与人写入');
  }
  return {personalAttendeeStatus,addPersonalAttendee};
}
