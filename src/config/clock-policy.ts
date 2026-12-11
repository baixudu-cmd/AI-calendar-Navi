// 裸钟点的昼夜确认规则由时间证据和待补续接共用，不能因模型输出了数字就认定凌晨。
export const CLOCK_INTERPRETATION_POLICY=Object.freeze({ambiguousEarlyHours:[1,2,3,4,5] as readonly number[]});
