// 解析 CalDAV 的小型 XML 响应，只处理元素与文本，拒绝 DTD 和外部实体。
import { CalendarError } from './http.mjs';

// 还原 XML 预定义实体和数字字符，拒绝未知实体。
function decode(value){return value.replace(/&([^;]+);/g,(_,name)=>{if(name==='amp')return'&';if(name==='lt')return'<';if(name==='gt')return'>';if(name==='quot')return'"';if(name==='apos')return"'";if(/^#x[\da-f]+$/i.test(name))return String.fromCodePoint(parseInt(name.slice(2),16));if(/^#\d+$/.test(name))return String.fromCodePoint(Number(name.slice(1)));throw new CalendarError('日历服务器返回了不支持的 XML 实体。');});}
// 转义请求 XML 中的值。
export function xmlEscape(value){return String(value).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;');}
// 通过栈读取元素，忽略命名空间前缀但保留子节点层级。
export function parseXml(text){if(/<!DOCTYPE|<!ENTITY/i.test(text))throw new CalendarError('日历服务器返回了不安全的 XML。');const root={name:'root',children:[],text:''},stack=[root],tokens=text.match(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<[^>]*>|[^<]+/g)||[];for(const token of tokens){if(token.startsWith('<!--')||token.startsWith('<?'))continue;if(token.startsWith('<![CDATA[')){stack.at(-1).text+=token.slice(9,-3);continue;}if(token.startsWith('</')){const name=token.slice(2,-1).trim().split(':').at(-1);if(stack.length===1||stack.at(-1).name!==name)throw new CalendarError('日历服务器 XML 层级无效。');stack.pop();}else if(token.startsWith('<')){const match=token.match(/^<\s*([^\s/>]+)/);if(!match)throw new CalendarError('日历服务器 XML 无效。');const node={name:match[1].split(':').at(-1),children:[],text:''};stack.at(-1).children.push(node);if(!token.endsWith('/>'))stack.push(node);}else stack.at(-1).text+=decode(token);}if(stack.length!==1)throw new CalendarError('日历服务器 XML 没有结束。');return root;}
// 深度查找指定名称的节点。
export function descendants(node,name){return node.children.flatMap(child=>[...(child.name===name?[child]:[]),...descendants(child,name)]);}
// 获取第一个指定后代的文本。
export function textOf(node,name){return descendants(node,name)[0]?.text.trim()||'';}
// 只读取 2xx propstat 的属性，避免把 404 属性当作实际配置。
export function successfulProps(response){return descendants(response,'propstat').filter(stat=>/\s2\d\d\s/.test(textOf(stat,'status'))).flatMap(stat=>descendants(stat,'prop'));}
