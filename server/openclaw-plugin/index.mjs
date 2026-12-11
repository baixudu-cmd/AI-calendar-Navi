// OpenClaw 的 Navi 提供商适配器：在请求提交前撤除套餐接口不支持的默认生成字段。
import { registerCalendarTool } from './calendar-tool.mjs';
const OMIT = ['max_tokens', 'max_completion_tokens', 'temperature'];

// 保留所有消息和工具信息，只调整当前提供商的网络参数，失败时不自动重发。
export function wrapNaviStream({ streamFn }) {
  if (typeof streamFn !== 'function') throw new Error('Navi 提供商缺少模型请求接口');
  return (model, context, options = {}) => streamFn(model, context, {
    ...options, maxRetries: 0,
    onPayload: async (payload, selectedModel) => {
      const previous = await options.onPayload?.(payload, selectedModel);
      const value = { ...(previous || payload) };
      for (const key of OMIT) delete value[key];
      return value;
    },
  });
}

// 凭据继续由 OpenClaw 配置的回环网关令牌处理，插件不发起 ChatGPT 登录或读取授权文件。
export default {
  id: 'navi-chatgpt-runtime', name: 'Navi server ChatGPT', description: '连接服务器统一管理的 ChatGPT 套餐模型。',
  register(api) {
    api.registerProvider({ id: 'navi-chatgpt', label: 'Navi server ChatGPT', docsPath: '/providers/custom', auth: [], wrapStreamFn: wrapNaviStream });
    registerCalendarTool(api);
  },
};
