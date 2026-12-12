// 微信模型只选择一次业务动作。这里合并同类入口，runner 仍用原合同核对和执行。
import { hasValidEventParameterShape } from '../legacy/contract/event-parameters.js';
import { WECHAT_TOOL_SCHEMAS } from '../legacy/tool-contract/index.js';

const CONFIRMATIONS = new Map([
  ['delete', 'calendar.confirm_delete'],
  ['conflict', 'calendar.confirm_create'],
  ['schedule', 'calendar.confirm_schedule'],
  ['image', 'calendar.confirm_image_preview'],
  ['memory', 'assistant.confirm_memory'],
  ['plan', 'calendar.confirm_plan'],
]);
const QUERIES = new Map([
  ['calendar', 'calendar.list_events'],
  ['agenda', 'assistant.review_agenda'],
  ['todos', 'assistant.status_overview'],
]);
const TODO_OPERATIONS = ['add', 'remind', 'complete', 'delete', 'update', 'finish_reminder'];
const REPLIES = ['acknowledge', 'discuss', 'scope_decline', 'dismiss_context'];
const SPEC_CACHE = new WeakMap();

// 保留原工具的字段定义，不把会话里的引用或可选项写进前缀。
export function buildFacadeSpecs(actionSpecs) {
  if (SPEC_CACHE.has(actionSpecs)) return SPEC_CACHE.get(actionSpecs);
  const original = new Map(actionSpecs.map(({ name, schema }) => [name, schema]));
  const fields = name => original.get(name).parameters.properties;
  const event = fields('calendar.create_event');
  const todo = fields('assistant.manage_todos');
  const schedule = fields('calendar.confirm_schedule');
  const { scopeRemainder, sourceIds, ...eventFields } = event;
  // 只有最外层能标记未代办的部分。结构化参数随后由原校验器再次核对。
  const spec = (name, description, properties, required) => ({
    name, schema: { name, description, strict: false,
      parameters: { type: 'object', additionalProperties: false, required, properties: { ...properties, scopeRemainder } } },
  });
  const specs = [
    spec('select_calendar_create',
      '已给具体钟点的日程，每场保留自己的日期和原话钟点。独立日历提醒用 kind=reminder，会议提醒用 reminderMinutes 或 reminderAtStart。重复或独立提醒单独提交。待办转单场填 sourceTodo，用编号或唯一原名。另有一场缺时间才填 clarification。',
      {
        events: { ...fields('calendar.create_events').events, minItems: 1, items: {
          type: 'object', additionalProperties: false,
          anyOf: [{ required: original.get('calendar.create_event').parameters.required }, { required: ['continuationId'] }],
          properties: { ...eventFields,
            sourceTodo: { type: 'object', additionalProperties: false,
              properties: { itemNumber: { type: 'integer', minimum: 1 }, title: { type: 'string', minLength: 1 } },
              anyOf: [{ required: ['itemNumber'] }, { required: ['title'] }] },
            kind: { type: 'string', enum: ['event', 'reminder'] },
            recurrence: fields('calendar.create_recurring_event').recurrence },
        } },
        clarification: fields('calendar.create_and_clarify').clarification,
      }, ['events']),
    spec('select_calendar_update', original.get('calendar.update_event').description,
      fields('calendar.update_event'), ['target']),
    spec('select_calendar_delete', '仅限明确取消日程。刚建的 last_event 可能立即删除，其他目标先预览。',
      fields('calendar.delete_event'), ['target']),
    spec('select_confirm_pending',
      '用 confirmationCandidates 里本轮对象的 ref 确认或放弃。冲突选备选填 optionNumber，接受原时间则省略。删除选 itemNumbers，图片选 items，排期调整填 itemChanges，多日方案调整填 taskChanges。不确定、假设或提问不确认。',
      {
        confirmationRef: { type: 'string' }, confirmed: { type: 'boolean' },
        optionNumber: { type: 'integer', minimum: 1 },
        itemNumbers: fields('calendar.confirm_delete').itemNumbers,
        items: fields('calendar.confirm_image_preview').items,
        itemChanges: schedule.itemChanges, taskChanges: fields('calendar.confirm_plan').taskChanges,
      }, ['confirmationRef', 'confirmed']),
    spec('select_manage_todo',
      'add 记事。remind 只填 title、reminderAt、startTimeEvidence 和可选 notes。完成、删除、修改用 target 指向真实编号或事项。仅当 finishTodoReminder 可用且用户指刚送达的待办，才用 finish_reminder 和 finishOperation。',
      {
        ...fields('assistant.remember_todo'), continuationId: event.continuationId,
        operation: { type: 'string', enum: TODO_OPERATIONS },
        target: todo.target, patch: todo.patch, finishOperation: { type: 'string', enum: ['complete', 'delete'] },
      }, ['operation']),
    spec('select_query_schedule', 'calendar 查已排日程，agenda 综合查看日历与待办，todos 仅列待处理事项，不带日期。',
      { scope: { type: 'string', enum: [...QUERIES.keys()] }, ...fields('calendar.list_events') }, ['scope']),
    spec('select_reply', 'discuss 讨论，可带日期 query。acknowledge 只回应无待答问题的消息。scope_decline 拒绝业务范围外请求。dismiss_context 放弃待补上下文。',
      { kind: { type: 'string', enum: REPLIES }, query: fields('assistant.reply').query,
        focusOperation: fields('assistant.scope_decline').focusOperation, continuationId: event.continuationId }, ['kind']),
  ];
  SPEC_CACHE.set(actionSpecs, specs);
  return specs;
}

// 工具名由服务端指定。不同入口的字段不能相互夹带，也不能静默丢掉。
function checkFields(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) throw Error('当前操作的字段不匹配，请按本轮工具定义重新填写。');
}

// 先查本轮唯一引用，多日方案编号只取服务器保存的原值。
function confirmation(args, context) {
  const { confirmationRef, confirmed, ...changes } = args;
  const matches = context.confirmationCandidates?.filter(candidate => candidate.ref === confirmationRef);
  const toolName = matches?.length === 1 && CONFIRMATIONS.get(matches[0].kind);
  if (!toolName || !confirmationRef || typeof confirmationRef !== 'string' || typeof confirmed !== 'boolean') {
    throw Error('需要本轮唯一的待确认引用和明确的确认或取消。');
  }
  if (!confirmed && Object.keys(changes).length) throw Error('放弃时不能指定序号或修改内容。');
  if (toolName === 'calendar.confirm_plan') {
    const planId = context.state?.pending_plan?.id;
    if (!planId) throw Error('本轮没有有效多日方案。');
    checkFields(changes, ['taskChanges']);
    return { toolName, arguments: { confirmed, planId, ...changes } };
  }
  return { toolName, arguments: args };
}

// 只从当前会话已展示的编号或唯一标题取来源。空号不能顺延到下一条。
function resolveTodoSource(target, context) {
  checkFields(target, ['itemNumber', 'title']);
  const { itemNumber, title } = target;
  if ((itemNumber === undefined && title === undefined) ||
      (itemNumber !== undefined && (!Number.isSafeInteger(itemNumber) || itemNumber < 1)) ||
      (title !== undefined && (typeof title !== 'string' || !title.trim()))) {
    throw Error('需要待办的编号或原名。');
  }
  const matches = (context.state?.seed_items ?? []).filter(item => item.status !== 'shelved' &&
    (itemNumber === undefined || item.itemNumber === itemNumber) &&
    (title === undefined || item.title === title.trim()));
  if (matches.length !== 1 || !matches[0].seedId?.startsWith('seed_'))
    throw Error('没能确定是哪条待办，请核对编号和标题。');
  return matches[0];
}

// 同一批日程不能隐式丢掉其中某一项的重复规则、提醒类型或续接编号。
function creation(args, context) {
  checkFields(args, ['events', 'clarification']);
  if (!Array.isArray(args.events) || !args.events.length || args.events.length > 5) throw Error('需要一到五场日程。');
  const batch = args.events.length > 1 || Object.hasOwn(args, 'clarification');
  const fields = WECHAT_TOOL_SCHEMAS['calendar.create_event'].parameters.properties;
  const events = args.events.map(item => {
    checkFields(item, [...Object.keys(fields).filter(key => key !== 'sourceIds'), 'kind', 'recurrence', 'sourceTodo']);
    const { kind = 'event', sourceTodo, ...event } = item;
    if (sourceTodo !== undefined) {
      if (batch || kind !== 'event' || event.recurrence || event.continuationId || context.inputOrigin?.type === 'image_text')
        throw Error('请单独安排一条待办。');
      const source = resolveTodoSource(sourceTodo, context);
      if (event.title !== undefined && event.title !== source.title)
        throw Error('日程标题和选中的待办不一致，请核对原名。');
      event.title = source.title;
      event.sourceIds = [source.seedId];
    }
    const recurring = Object.hasOwn(event, 'recurrence');
    const { recurrence, ...common } = event;
    if (!hasValidEventParameterShape(common)) throw Error('请核对日程日期、钟点和提醒字段。');
    if (!['event', 'reminder'].includes(kind) || (kind === 'reminder' && (recurring || event.reminderAtStart === false))) {
      throw Error('日程类型与提醒或重复设置不一致。');
    }
    if ((batch && (kind === 'reminder' || recurring)) ||
        ((batch || recurring) && (event.continuationId !== undefined || event.periodContextId !== undefined))) {
      throw Error('请用完整决策处理混合请求，不能省略重复、提醒或续接信息。');
    }
    if (!event.continuationId && (!event.title || !event.date || !event.startTime)) {
      throw Error('新建需要标题、日期和具体开始时间，缺少信息时请保留草案追问。');
    }
    return event;
  });
  if (batch) return { toolName: Object.hasOwn(args, 'clarification') ? 'calendar.create_and_clarify' : 'calendar.create_events',
    arguments: { ...args, events } };
  const toolName = args.events[0].kind === 'reminder' ? 'calendar.create_reminder'
    : Object.hasOwn(events[0], 'recurrence') ? 'calendar.create_recurring_event' : 'calendar.create_event';
  return { toolName, arguments: events[0] };
}

// 送达提醒后的操作只传完成或取消，目标仍由原投递回执决定。
function todo(args, context) {
  const { operation, ...fields } = args;
  switch (operation) {
    case 'add':
      if (!fields.title && !fields.continuationId) throw Error('记待办需要标题或待补事项编号。');
      return { toolName: 'assistant.remember_todo', arguments: fields };
    case 'remind':
      if (!fields.title || !fields.reminderAt || !fields.startTimeEvidence) throw Error('请提供提醒事项、时间和原话钟点。');
      return { toolName: 'assistant.remind_todo', arguments: fields };
    case 'complete':
    case 'delete':
    case 'update':
      checkFields(fields, operation === 'update' ? ['target', 'patch'] : ['target']);
      if (!fields.target || (operation === 'update' && !fields.patch)) throw Error('请选择真实待办并提供对应修改。');
      const allowed = WECHAT_TOOL_SCHEMAS['assistant.manage_todos'].parameters.properties;
      checkFields(fields.target, Object.keys(allowed.target.properties));
      if (fields.patch) checkFields(fields.patch, Object.keys(allowed.patch.properties));
      return { toolName: 'assistant.manage_todos', arguments: args };
    case 'finish_reminder':
      checkFields(fields, ['finishOperation']);
      if (context.specialActionAvailability?.finishTodoReminder !== true || !['complete', 'delete'].includes(fields.finishOperation)) {
        throw Error('需要可用的待办提醒，并明确是完成还是取消。');
      }
      return { toolName: 'todo.finish_reminder', arguments: { operation: fields.finishOperation } };
    default: throw Error('待办操作无效。');
  }
}

// 拒绝把额外筛选条件或供应商编号夹带在本地引用中，以免底层归一化时丢掉限制。
function edit(toolName, args) {
  const fields = WECHAT_TOOL_SCHEMAS[toolName].parameters.properties;
  const selection = fields.target.anyOf.find(({ properties: { kind } }) =>
    kind.const === args.target.kind && kind.const !== undefined || kind.enum?.includes(args.target.kind));
  if (!selection) throw Error('请选择本轮可用的日程引用。');
  checkFields(args.target, Object.keys(selection.properties));
  if (args.target.range !== undefined) {
    if (args.target.date !== undefined) throw Error('请选择单一日期或日期范围。');
    checkFields(args.target.range, ['startDate', 'endDate']);
  }
  if (fields.patch && args.patch !== undefined) checkFields(args.patch, Object.keys(fields.patch.properties));
  return { toolName, arguments: args };
}

// 每个入口只选择一个已有工具，不直接制作可执行动作或取得写权限。
function route(name, args, context) {
  switch (name) {
    case 'select_confirm_pending': return confirmation(args, context);
    case 'select_calendar_create': return creation(args, context);
    case 'select_calendar_update':
      if (!args.target || (!args.patch && !args.adjustment)) throw Error('请提供修改对象和修改内容。');
      return edit('calendar.update_event', args);
    case 'select_calendar_delete':
      if (!args.target) throw Error('删除前需要选定预览对象。');
      return edit('calendar.delete_event', args);
    case 'select_manage_todo': return todo(args, context);
    case 'select_query_schedule': {
      const { scope, ...query } = args;
      const toolName = QUERIES.get(scope);
      if (!toolName || (query.date !== undefined && query.range !== undefined)) throw Error('请选择单一查询范围。');
      return { toolName, arguments: query };
    }
    case 'select_reply': {
      const { kind, ...fields } = args;
      if (!REPLIES.includes(kind)) throw Error('请选择回复类型。');
      if (kind === 'scope_decline' || kind === 'dismiss_context') return { toolName: 'assistant.' + kind, arguments: fields };
      return { toolName: 'assistant.reply', arguments: args };
    }
    default: throw Error('本轮没有这个工具。');
  }
}

// 外层只核对分流所需字段，时间来源、日期范围和业务授权由原执行链路继续核对。
export function resolveFacade(name, args, context = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('工具参数必须是对象。');
  const { scopeRemainder, ...fields } = args;
  const result = route(name, fields, context);
  const { toolName } = result;
  if (toolName === 'todo.finish_reminder') {
    if (scopeRemainder !== undefined) throw Error('完成提醒不接受额外操作。');
    return result;
  }
  const allowed = Object.keys(WECHAT_TOOL_SCHEMAS[toolName].parameters.properties);
  if (toolName === 'assistant.scope_decline') allowed.push('focusOperation');
  if (toolName === 'assistant.dismiss_context' || toolName === 'assistant.remember_todo') allowed.push('continuationId');
  checkFields(result.arguments, allowed.filter(key => key !== 'forDecision'));
  if (scopeRemainder !== undefined) result.arguments.scopeRemainder = scopeRemainder;
  return result;
}
