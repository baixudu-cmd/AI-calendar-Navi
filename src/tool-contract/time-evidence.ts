// 时间证据校验：供工具参数校验器核对本条时刻与原文证据，不决定动作或执行工具。
import {CLOCK_INTERPRETATION_POLICY} from "../config/clock-policy.js";

// 原文仅证明证据存在；时刻匹配只读取本条证据，不能借用原文里的其他事项。
export function hasStartTimeEvidence(value: Record<string, unknown>, sourceText: string,options:{allowAmbiguousPeriod?:boolean}={}): boolean {
  if (!isNonEmptyString(value.startTimeEvidence)) return false;
  const checked=withAdjacentPeriod(value,sourceText);
  if(!evidenceDescribesStartTime(checked)||!options.allowAmbiguousPeriod&&ambiguousClockPeriod(checked))return false;
  const normalizedSource = normalizeEvidenceText(sourceText);
  const normalizedEvidence = normalizeEvidenceText(value.startTimeEvidence);
  return containsBoundedTimeVariant(normalizedSource, [normalizedEvidence, ...canonicalTimeEvidenceVariants(value.startTimeEvidence)]);
}

// 证据可省略紧挨它的原文时段，但不能借用另一事项中的上午或下午。
function withAdjacentPeriod(value:Record<string,unknown>,sourceText:string):Record<string,unknown>{
 if(!isNonEmptyString(value.startTimeEvidence))return value;
 const evidence=normalizeEvidenceText(value.startTimeEvidence),source=normalizeEvidenceText(sourceText);
 for(let offset=source.indexOf(evidence);offset>=0;offset=source.indexOf(evidence,offset+1)){
  const match=/(凌晨|午夜|深夜|夜里|清晨|早晨|上午|早上|明早|下午|中午|傍晚|晚上|夜晚)[，,、：:]*$/.exec(source.slice(0,offset));
  if(match)return {...value,startTimeEvidence:match[1]+evidence};
 }
 return value;
}

// 低小时裸钟点存在昼夜两种合理解释，不能直接写成凌晨或借十二小时制猜下午。
function ambiguousClockPeriod(value:Record<string,unknown>):boolean{
 if(!isNonEmptyString(value.startTime)||!isNonEmptyString(value.startTimeEvidence))return false;
 const hour=Number(value.startTime.split(':')[0]),evidence=normalizeEvidenceText(value.startTimeEvidence);
 if(!CLOCK_INTERPRETATION_POLICY.ambiguousEarlyHours.includes(hour>12?hour-12:hour))return false;
 if(/凌晨|午夜|深夜|夜里|清晨|早晨|上午|早上|明早|下午|中午|傍晚|晚上|夜晚|am|pm/i.test(evidence))return false;
 if(hour>=13)return !containsBoundedTimeVariant(evidence,canonicalStartTimeEvidenceVariants(value.startTime,false));
 return !new RegExp('(?:^|[^0-9])0'+hour+'(?:[:点])').test(evidence);
}

// 每条事项只匹配自己的证据时刻，沿用时段与数字边界保护。
function evidenceDescribesStartTime(value: Record<string, unknown>): boolean {
  if (!isNonEmptyString(value.startTimeEvidence) || !isNonEmptyString(value.startTime)) return false;
  const evidence = normalizeEvidenceText(value.startTimeEvidence);
  const hour = Number(value.startTime.split(":")[0]);
  if (/凌晨|午夜|深夜|夜里|清晨|早晨|明早/.test(evidence) && hour >= 12) return false;
  if ((evidence.includes("上午") || evidence.includes("早上")) && hour >= 12) return false;
  if (evidence.includes("下午") && (hour < 12 || hour > 18)) return false;
  if ((evidence.includes("晚上") || evidence.includes("晚")) && (hour < 18 || hour > 23)) return false;
  const hasPeriodContext = evidence.includes("下午") || evidence.includes("晚上") || evidence.includes("晚");
  const variants = canonicalStartTimeEvidenceVariants(value.startTime, hasPeriodContext);
  // 保留历史数字钟点证据“3:30”对应 15:30；明确的早晚时段仍由上方校验。
  if (hour > 12) {
    const minute = value.startTime.split(":")[1];
    variants.push(`${hour - 12}:${minute}`, `${String(hour - 12).padStart(2, "0")}:${minute}`);
  }
  return containsBoundedTimeVariant(evidence, variants);
}

// 防止从 18:00、十一点或六点半中截取另一个小时或整点。
function containsBoundedTimeVariant(text: string, variants: string[]): boolean {
  return variants.some((variant) => {
    const normalized = normalizeEvidenceText(variant);
    for (let offset = text.indexOf(normalized); offset >= 0; offset = text.indexOf(normalized, offset + 1)) {
      const before = text[offset - 1] || "";
      const after = text[offset + normalized.length] || "";
      if (/^\d/.test(normalized) && /\d/.test(before)) continue;
      if (/^[零一二两三四五六七八九十]/.test(normalized) && /[零一二两三四五六七八九十]/.test(before) && !/(?:周|星期|礼拜)[一二三四五六日天]$/.test(text.slice(0,offset))) continue;
      if (/[\d零一二两三四五六七八九十半:]/.test(after)) continue;
      return true;
    }
    return false;
  });
}

// 统一空格与全角字符，保留原有时间表达。
function normalizeEvidenceText(value: string): string {
  // 数字字段之间的空白保留边界，避免OCR把时刻与下一行日期或编号连成一个数字。
  return Array.from(value.normalize("NFKC").replace(/(\d)\s+(?=\d)/g,"$1|"))
    .filter((char) => char.trim().length > 0)
    .join("");
}

// 保留整点数字证据与口语整点之间的历史兼容。
function canonicalTimeEvidenceVariants(value: string): string[] {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.normalize("NFKC").trim());
  if (!match || match[2] !== "00") return [];
  const hour = Number(match[1]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return [];

  const variants = [`${hour}:00`, `${String(hour).padStart(2, "0")}:00`, `${hour}点`, `${String(hour).padStart(2, "0")}点`];
  if (hour < 12) variants.push(`上午${hour}点`, `早上${hour}点`);
  if (hour >= 12 && hour < 18) {
    const twelveHour = hour === 12 ? 12 : hour - 12;
    variants.push(`下午${twelveHour}点`, `下午${String(twelveHour).padStart(2, "0")}点`);
  }
  if (hour >= 18 && hour <= 23) {
    const twelveHour = hour - 12;
    variants.push(`晚上${twelveHour}点`, `晚${twelveHour}点`, `晚上${String(twelveHour).padStart(2, "0")}点`);
    if (hour === 18) variants.push(`下午${twelveHour}点`, `下午${String(twelveHour).padStart(2, "0")}点`);
  }
  return variants;
}

// 列出指定时刻支持的数字、中文和时段表达。
function canonicalStartTimeEvidenceVariants(value: string, hasPeriodContext: boolean): string[] {
  const [hourText, minuteText] = value.normalize("NFKC").trim().split(":");
  if (hourText === undefined || minuteText === undefined) return [];
  const hour = Number(hourText);
  const minute = Number(minuteText);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) return [];

  const minutePadded = String(minute).padStart(2, "0");
  const hourPadded = String(hour).padStart(2, "0");
  const variants = [
    `${hour}:${minutePadded}`,
    `${hourPadded}:${minutePadded}`,
    `${hour}点${minutePadded}`,
    `${hourPadded}点${minutePadded}`,
  ];
  for(const minuteForm of minuteEvidenceVariants(minute))variants.push(`${hour}点${minuteForm}`,`${hourPadded}点${minuteForm}`);
  if (minute === 0) variants.push(`${hour}点`, `${hourPadded}点`);
  if (minute === 30) variants.push(`${hour}点半`, `${hourPadded}点半`);
  for (const chineseHour of chineseHourVariants(hour)) {
    for(const minuteForm of minuteEvidenceVariants(minute))variants.push(`${chineseHour}点${minuteForm}`);
    if (minute === 0) variants.push(`${chineseHour}点`);
    if (minute === 30) variants.push(`${chineseHour}点半`);
  }

  const addPeriodVariants = (period: string, displayHour: number) => {
    const displayHourPadded = String(displayHour).padStart(2, "0");
    variants.push(`${period}${displayHour}:${minutePadded}`, `${period}${displayHourPadded}:${minutePadded}`);
    for(const minuteForm of minuteEvidenceVariants(minute))variants.push(`${period}${displayHour}点${minuteForm}`,`${period}${displayHourPadded}点${minuteForm}`);
    if (minute === 0) variants.push(`${period}${displayHour}点`, `${period}${displayHourPadded}点`);
    if (minute === 30) variants.push(`${period}${displayHour}点半`, `${period}${displayHourPadded}点半`);
    for (const chineseHour of chineseHourVariants(displayHour)) {
      for(const minuteForm of minuteEvidenceVariants(minute))variants.push(`${period}${chineseHour}点${minuteForm}`);
      if (minute === 0) variants.push(`${period}${chineseHour}点`);
      if (minute === 30) variants.push(`${period}${chineseHour}点半`);
    }
  };

  if (hour < 12) {
    addPeriodVariants("上午", hour);
    addPeriodVariants("早上", hour);
  }
  if (hour >= 12 && hour < 18) addPeriodVariants("下午", hour === 12 ? 12 : hour - 12);
  if (hour >= 18 && hour <= 23) {
    const displayHour = hour - 12;
    addPeriodVariants("晚上", displayHour);
    addPeriodVariants("晚", displayHour);
    if (hour === 18) addPeriodVariants("下午", displayHour);
  }
  // 本条证据已含明确时段时，允许后续钟点省略时段前缀，不读取完整原文。
  if (hasPeriodContext && hour > 12) addPeriodVariants("", hour - 12);
  return [...new Set(variants)];
}

// 提供已支持的中文小时写法，不扩展新的时间语义。
function chineseHourVariants(value: number): string[] {
  const map: Record<number, string[]> = {
    0: ["零"],
    1: ["一"],
    2: ["二", "两"],
    3: ["三"],
    4: ["四"],
    5: ["五"],
    6: ["六"],
    7: ["七"],
    8: ["八"],
    9: ["九"],
    10: ["十"],
    11: ["十一"],
    12: ["十二"],
  };
  return map[value] || (value>=13&&value<=23?[chineseNumber(value)]:[]);
}

// 拒绝空证据和非字符串输入。
function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

// 中文分钟与数字分钟表示同一已给定时刻，不参与意图或日期推断。
function minuteEvidenceVariants(minute:number):string[]{return [...new Set([String(minute).padStart(2,'0'),String(minute),chineseNumber(minute),...(minute>0&&minute<10?['零'+chineseNumber(minute)]:[]),...(minute===15?['一刻']:minute===45?['三刻']:[])])];}
// 将有限钟点数值转换为中文表盘写法，只用于逐项证据比对。
function chineseNumber(value:number):string{const digits='零一二三四五六七八九';return value<10?digits[value]:(value>=20?digits[Math.floor(value/10)]:'')+'十'+(value%10?digits[value%10]:'');}
