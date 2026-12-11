// 候选服务的日历目录入口，宿主显式注入个人范围、密钥存储和原飞书授权桥。
export {createCalendarDirectory} from './directory.mjs';
export {ConnectorError} from './contracts.mjs';
export {createWritableCalendarConnector} from './writable.mjs';
export {describeEventReference,opaqueEventReference,seriesEventReference,isEventReference} from './references.mjs';
