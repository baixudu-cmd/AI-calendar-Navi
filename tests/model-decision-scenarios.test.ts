// 验证决策层按结构化状态选取规则，避免给普通消息附上所有续接说明。
import { expect, it } from 'vitest';
import type { DecisionRequest } from '../src/decision/index.js';
import { buildModelDecisionMessages, createModelDecisionClient } from '../src/decision/model/index.js';

const now = '2026-11-04T09:00:00+08:00';
const date = '2026-11-04';

// 读取实际交给模型的系统消息。
function instructions(overrides: Partial<DecisionRequest> = {}): string {
  return buildModelDecisionMessages({ text: '明天十点开会', state: {}, now, ...overrides }, 'wechat')[0].content;
}

it('普通请求可以发现新任务和记忆工具，同时省去无关续接规则', () => {
  const prompt = instructions();
  expect(prompt).toContain('calendar.plan_range');
  expect(prompt).toContain('assistant.manage_memory');
  expect(prompt).toContain('calendar.create_and_clarify');
  expect(prompt).not.toContain('contextRef:pending_plan');
  expect(prompt).not.toContain('kind:memory');
  expect(prompt).not.toContain('state.memory_items');
  expect(prompt).not.toContain('图片图注');
  expect(prompt).not.toContain('本轮只读检查已经完成');
});

it('只有当前多日方案可以启用原方案修改和确认说明', () => {
  const plan = {
    id: 'plan:sandbox', createdAt: now, expiresAt: Date.parse(now) + 60_000,
    status: 'draft' as const, startDate: date, endDate: date, tasks: [], items: [],
    unscheduled: [], assumptions: [], settings: {}, completedCount: 0,
  };
  const active = instructions({ state: { pending_plan: plan } });
  expect(active).toContain('contextRef:pending_plan');
  expect(active).toContain('taskChanges');
  expect(active).not.toContain('kind:memory');
  const expired = instructions({ state: { pending_plan: { ...plan, expiresAt: Date.parse(now) - 1 } } });
  expect(expired).not.toContain('contextRef:pending_plan');
  expect(expired).toContain('先重新核对或生成方案');
});

it('记忆预览只加入本轮确认所需的真实引用说明', () => {
  const pending_memory = {
    id: 'memory:sandbox', operation: 'save' as const, createdAt: now, expiresAt: Date.parse(now) + 60_000,
    memory: { kind: 'alias' as const, entityKind: 'project' as const, alias: '测试简称', canonical: '测试项目' },
  };
  const prompt = instructions({ state: { pending_memory } });
  expect(prompt).toContain('kind:memory');
  expect(prompt).toContain('assistant.confirm_memory');
  expect(prompt).not.toContain('state.memory_items');
  expect(instructions({ state: { pending_memory: { ...pending_memory, expiresAt: Date.parse(now) - 1 } } })).not.toContain('kind:memory');
});

it('图片规则看服务器标记，普通文字提到图片也不用加规则', () => {
  expect(instructions({ text: '把图片识别内容加到日程里' })).not.toContain('图片图注');
  expect(instructions({ inputOrigin: 'image_text' })).toContain('图片图注');
});

it('独立决策客户端运行时使用精简规则', async () => {
  const client = createModelDecisionClient({
    model: 'synthetic',
    transport: async ({ messages }) => {
      expect(messages[0].content).not.toContain('混合创建和追问示例');
      expect(messages[0].content).not.toContain('日报条目删除示例');
      expect(messages[0].content).toContain('不能把普通确认默认理解为旧删除');
      return { content: JSON.stringify({ toolName: 'calendar.list_events', arguments: { date } }) };
    },
  });
  await expect(client.decide({ text: '今天有事吗', state: {}, now })).resolves.toEqual({ type: 'list_events', date });
});
