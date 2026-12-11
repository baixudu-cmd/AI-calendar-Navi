// 日程模型分工只使用现有公开别名，显式快速或思考选择始终优先，不改账户授权。
export const DIALOGUE_MODEL_POLICY = Object.freeze({ longInputChars: 1400, ambiguousPendingCount: 3, complexOperations: 3, largeAgendaEvents: 12 });
// 自定义提供商沿用原模型；自动档才允许按业务阶段使用现有快速/思考别名。
export function dialogueModels(model) { return model === 'navi-auto' ? { decision: model, reasoning: 'navi-thinking', reply: 'navi-fast' } : { decision: model, reasoning: model, reply: model }; }
