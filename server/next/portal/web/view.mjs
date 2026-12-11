// 设置页使用DOM文本节点展示服务器事实，账户名称和日程内容不能变成可执行HTML。
import {renderPersonalData} from './personal-data.mjs';
import { providerName, text, writableCalendars, unpairedCalendars, canEnableSync, conflictChoices, eventTitle, eventTime, recurrenceLabel, choiceLabel, previewCounts, pairStatus, hostedConnections, syncRangeLabel } from './model.mjs';

// 元素属性仅由页面代码决定，服务端文本始终成为文本节点。
function element(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'className') node.className = value;
    else if (key === 'value') node.value = value;
    else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  }
  for (const child of children.flat(Infinity)) if (child !== undefined && child !== null && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  return node;
}

// 按钮使用固定事件与可访问名称，提交过程中由宿主统一禁止重投。
function button(label, onClick, attributes = {}) { return element('button', { type: 'button', onClick, ...attributes }, label); }

// 通知使用读屏区域，错误与普通状态分别播报。
function notice(message, kind = '', global = false) { return element('div', { className: `notice ${kind} ${global ? 'global-notice' : ''}`, role: kind === 'error' ? 'alert' : 'status' }, message); }

// 每段设置保持相同层级，标题与当前操作在同一行。
function section(title, children, action) { return element('section', { className: 'section' }, element('div', { className: 'section-heading' }, element('h2', {}, title), action), children); }

// 输入项具备明确标签，说明只在影响用户填写时出现。
function field(label, input, hint) { return element('label', { className: 'field' }, element('span', {}, label), input, hint ? element('p', { className: 'hint' }, hint) : null); }

// 日历选项使用目录名称，不能用文本名称作为提交身份。
function calendarSelect(id, calendars, selected, onChange) {
  return element('select', { id, name: id, required: true, onChange }, !selected ? element('option', { value: '', selected: true, disabled: true }, '请选择日历') : null, calendars.map(calendar => element('option', { value: calendar.id, selected: calendar.id === selected }, text(calendar.name, providerName(calendar.provider), 180))));
}

// 苹果连接表单只收App专用密码，浏览器不会自动代入主账户密码。
function appleForm(state, handlers) {
  return element('form', { className: 'connection-form', onSubmit: event => { event.preventDefault(); handlers.connectApple(event.currentTarget); } },
    field('Apple 账户邮箱', element('input', { id: 'apple-email', name: 'email', type: 'email', inputmode: 'email', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', required: true, maxlength: 254, value: state.appleEmail || '', placeholder: 'name@example.com' })),
    field('App 专用密码', element('input', { id: 'apple-password', name: 'appPassword', type: 'password', autocomplete: 'new-password', required: true, maxlength: 80, spellcheck: 'false', placeholder: 'abcd-efgh-ijkl-mnop', 'aria-describedby': 'apple-password-help' })),
    element('p', { className: 'hint', id: 'apple-password-help' }, '请填写 ', element('a', { href: 'https://account.apple.com/account/manage', target: '_blank', rel: 'noopener noreferrer', referrerpolicy: 'no-referrer' }, 'Apple 账户中生成的 App 专用密码'), '。不要填写 Apple 主密码。'),
    element('div', { className: 'form-actions' }, element('button', { type: 'submit', className: 'primary', disabled: state.view.account?.lifecycle === 'paused' || state.view.providers?.icloud?.available === false, 'data-pending': '正在连接…' }, '连接苹果日历'), button('取消', () => handlers.toggleApple(false), { className: 'quiet' })));
}

// 个人应用表单只提交凭据，回调地址由服务器提供。
function personalFeishuForm(state, handlers, callbackUrl) {
  return element('form', { id: 'personal-feishu-connection', className: 'connection-form', onSubmit: event => {
    event.preventDefault();
    handlers.connectPersonalFeishu(event.currentTarget);
  } },
    field('飞书重定向 URL', element('input', { type: 'text', readonly: true, value: callbackUrl }),
      '先在飞书开放平台的「安全设置」里添加这个地址。'),
    field('App ID', element('input', { id: 'personal-feishu-app-id', name: 'appId', type: 'text',
      autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', required: true, maxlength: 84,
      pattern: 'cli_[A-Za-z0-9]{8,80}', value: state.personalFeishuAppId || '' })),
    field('App Secret', element('input', { name: 'appSecret', type: 'password', autocomplete: 'new-password',
      required: true, minlength: 12, maxlength: 256, spellcheck: 'false' })),
    element('div', { className: 'form-actions' },
      element('button', { type: 'submit', className: 'primary', 'data-pending': '正在打开…' }, '前往飞书授权'),
      button('取消', () => handlers.togglePersonalFeishu(false), { className: 'quiet' })));
}

// 账户按实际目录列出，断开前在原位置说明影响。
function accountRows(state, handlers) {
  const accounts = Array.isArray(state.view.accounts) ? state.view.accounts : [], calendars = Array.isArray(state.view.calendars) ? state.view.calendars : [];
  return accounts.map(account => {
    const count = calendars.filter(calendar => calendar.accountId === account.id).length;
    return element('div', { className: 'account-entry' }, element('div', { className: 'account-row' }, element('span', { className: `provider-mark ${account.provider === 'feishu' ? 'feishu' : ''}`, 'aria-hidden': 'true' }, account.provider === 'feishu' ? '飞' : '日'),
      element('div', { className: 'account-info' }, element('p', { className: 'account-name' }, text(account.name, providerName(account.provider), 180)), element('p', { className: 'account-description' }, `${providerName(account.provider)} · ${count} 个日历`)),
      button('断开', () => handlers.askDisconnect(account.id), { className: 'quiet danger', 'aria-label': `断开${text(account.name, providerName(account.provider), 180)}` })),
    state.disconnectId === account.id ? element('div', { className: 'inline-confirm' }, element('p', {}, '断开后，Navi 不再读写这个账户，原日程会保留。'), element('div', { className: 'form-actions' }, button('取消', () => handlers.askDisconnect(null), { className: 'quiet' }), button('确认断开', () => handlers.perform('disconnect', { accountId: account.id }, '这个日历账户已断开。'), { className: 'danger' }))) : null);
  });
}

// 提供方连接按钮只启动对应授权流程，不提前显示“已授权”。
function connectionSection(state, handlers) {
  const rows = accountRows(state, handlers), accounts = state.view.accounts || [], paused = state.view.account?.lifecycle === 'paused', configured = state.view.providers || {};
  const hasFeishu = accounts.some(account => account.provider === 'feishu');
  const personalCallback = configured.personalFeishu?.callbackUrl;
  const personalPreset = configured.personalFeishu?.presetAvailable === true;
  const feishuButton = personalPreset
    ? button('连接个人飞书应用', () => handlers.connectFeishu('connect_feishu_personal', { usePreset: true }), { disabled: paused, 'data-pending': '正在打开…' })
    : button(hasFeishu ? '添加飞书账户' : '连接飞书', () => handlers.connectFeishu(), { disabled: paused || configured.feishu?.available === false, 'data-pending': '正在打开…' });
  const appleButton = button(state.appleOpen ? '收起苹果表单' : '连接苹果', () => handlers.toggleApple(!state.appleOpen), { disabled: paused || configured.icloud?.available === false, 'aria-expanded': state.appleOpen ? 'true' : 'false', 'aria-controls': 'apple-connection' });
  const personalButton = personalCallback ? button(personalPreset ? '手动连接个人飞书应用' : '连接个人飞书应用',
    () => handlers.togglePersonalFeishu(!state.personalFeishuOpen), {
      disabled: paused, 'aria-expanded': state.personalFeishuOpen ? 'true' : 'false',
      'aria-controls': 'personal-feishu-connection',
    }) : null;
  return section('日历账户', [
    ...rows,
    paused ? notice('Navi 目前已暂停。请回微信发“恢复Navi”，再连接新的日历。', 'warning') : null,
    rows.length ? element('div', { className: 'add-account-actions' }, feishuButton, appleButton, personalButton) : [
      element('div', { className: 'provider-row' }, element('span', { className: 'provider-mark feishu', 'aria-hidden': 'true' }, '飞'), element('div', { className: 'account-info' }, element('h3', {}, '飞书日历')), feishuButton),
      personalButton ? element('div', { className: 'add-account-actions' }, personalButton) : null,
      element('div', { className: 'provider-row' }, element('span', { className: 'provider-mark', 'aria-hidden': 'true' }, '日'), element('div', { className: 'account-info' }, element('h3', {}, '苹果日历')), appleButton),
    ],
    !personalPreset && configured.feishu?.available === false ? element('p', { className: 'hint' }, text(configured.feishu.message, '飞书授权入口暂未开放。')) : null,
    state.appleOpen ? element('div', { id: 'apple-connection' }, appleForm(state, handlers)) : null,
    state.personalFeishuOpen && !paused && personalCallback ? personalFeishuForm(state, handlers, personalCallback) : null,
    configured.icloud?.available === false ? element('p', { className: 'hint' }, text(configured.icloud.message, '苹果日历连接暂未开放。')) : null,
  ]);
}

// 一次性连接字段保持可手动选中，复制按钮不把秘密拼进地址或日志。
function hostedSecretField(label, key, secret, state, handlers) {
  const id = 'hosted-secret-' + key, value = secret[key], multiline = ['url', 'serverUrl', 'calendarUrl'].includes(key);
  if (typeof value !== 'string' || !value) return null;
  return element('div', { className: 'hosted-secret-field' }, element('label', { for: id }, label), element('div', { className: 'hosted-secret-value' }, element(multiline ? 'textarea' : 'input', { id, type: multiline ? undefined : 'text', rows: multiline ? 2 : undefined, value, readonly: true, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', 'data-hosted-secret': true }), button(state.hostedCopied === key ? '已复制' : '复制', () => handlers.copyHosted(key), { 'aria-label': '复制' + label })));
}

// 密码和订阅地址仅呈现本次动作的结果，普通状态中的连接元数据不能恢复它们。
function hostedSecretView(state, handlers) {
  const secret = state.hostedSecret; if (!secret) return null;
  const device = secret.kind === 'device';
  return element('div', { className: 'hosted-secret', role: 'region', 'aria-label': device ? '新设备连接信息' : '新只读订阅信息' }, element('h3', {}, device ? '把 Navi 加到你的设备' : '只读订阅链接'),
    element('p', { className: 'hint' }, device ? '这份设备密码只显示一次，请保存好。' : '这个链接只显示一次。在日历 App 中选择“添加订阅日历”，再粘贴链接。'),
    device ? [hostedSecretField('服务器', 'serverUrl', secret, state, handlers), hostedSecretField('用户名', 'username', secret, state, handlers), hostedSecretField('设备密码', 'password', secret, state, handlers), element('details', { className: 'hosted-details' }, element('summary', {}, '其他客户端需要的日历地址'), hostedSecretField('日历地址', 'calendarUrl', secret, state, handlers)), element('p', { className: 'hosted-instructions' }, 'iPhone：设置 → App → 日历 → 日历账户 → 添加账户 → 其他 → 添加 CalDAV 账户。填写上面的服务器、用户名和设备密码，保存即可。'), element('p', { className: 'hint' }, '系统版本不同，菜单名称可能略有不同。')] : hostedSecretField('只读订阅链接', 'url', secret, state, handlers),
    element('p', { className: 'hint', id: 'hosted-copy-feedback', role: 'status' }),
    element('div', { className: 'form-actions' }, button('保存好了，关闭', () => handlers.closeHostedSecret(), { className: 'primary' })));
}

// 每份连接先有可辨认的名称，之后用户才能单独停用旧设备或订阅。
function hostedCreateForm(state, handlers) {
  const kind = state.hostedForm; if (!kind || state.hostedSecret) return null;
  return element('form', { className: 'hosted-create-form', onSubmit: event => { event.preventDefault(); handlers.createHosted(kind, event.currentTarget); } },
    field(kind === 'device' ? '设备名称' : '订阅名称', element('input', { id: 'hosted-connection-label', name: 'label', required: true, maxlength: 80, autocomplete: 'off', placeholder: kind === 'device' ? '例如：我的 iPhone' : '例如：我的日历订阅' })),
    element('p', { className: 'hint' }, kind === 'device' ? '设备通过 CalDAV 查看和修改这个日历。' : '订阅只能查看日程，修改安排请用设备连接。'),
    element('div', { className: 'form-actions' }, element('button', { type: 'submit', className: 'primary', 'data-pending': '正在生成…' }, kind === 'device' ? '生成设备密码' : '生成只读订阅'), button('取消', () => handlers.showHostedForm(null), { className: 'quiet' })));
}

// 停用只撤销所选连接，不删除专属日历里的安排。
function hostedConnectionRows(state, handlers) {
  return hostedConnections(state.view).map(connection => element('div', { className: 'hosted-connection' }, element('div', { className: 'hosted-connection-row' }, element('div', { className: 'account-info' }, element('p', { className: 'account-name' }, connection.label), element('p', { className: 'account-description' }, connection.kind === 'device' ? '设备连接 · 可读写' : '日历订阅 · 只读')), connection.status === 'active' ? button('停用', () => handlers.askHostedRevoke(connection.credentialId), { className: 'quiet danger', 'aria-label': '停用' + connection.label }) : element('span', { className: 'muted' }, connection.status === 'revoked' ? '已停用' : '状态待核对')),
    state.hostedRevokeId === connection.credentialId ? element('div', { className: 'inline-confirm' }, element('p', {}, `停用“${connection.label}”后，这条连接将不能继续访问日历。日程会保留。`), element('div', { className: 'form-actions' }, button('取消', () => handlers.askHostedRevoke(null), { className: 'quiet' }), button('确认停用', () => handlers.perform('hosted_revoke', { credentialId: connection.credentialId }, '这条日历连接已停用，日程仍然保留。'), { className: 'danger' }))) : null));
}

// 专属日历由用户明确创建，设备连接与只读订阅分别生成独立凭据。
function hostedSection(state, handlers) {
  const hosted = state.view.hosted; if (!hosted) return null;
  if (hosted.available !== true) return section('Navi 专属日历', notice(text(hosted.message, '服务器暂未开放 Navi 专属日历。')));
  const paused = state.view.account?.lifecycle === 'paused';
  if (!hosted.created) return section('Navi 专属日历', [element('p', { className: 'muted' }, '创建一个空日历，就能把 Navi 直接加到 iPhone 或其他日历 App。创建时不导入旧日程，默认写入位置由你选择。'), element('div', { className: 'form-actions' }, button('创建我的日历', () => handlers.perform('hosted_ensure', {}, 'Navi 专属日历已创建，你可以选择是否把新安排写到这里。'), { className: 'primary', disabled: paused, 'data-pending': '正在创建…' }))]);
  return section('Navi 专属日历', [
    hosted.connected === false ? [notice('专属日历已经建立，Navi 还没接好。重试接入后就能继续设置。', 'warning'), element('div', { className: 'form-actions' }, button('重试接入', () => handlers.perform('hosted_ensure', {}, 'Navi 已重新接入专属日历。'), { disabled: paused }))] : element('p', { className: 'muted' }, '设备连接可以查看和修改安排；只读订阅只能查看。你不需要另外登录 iCloud。'),
    state.hostedSecret ? hostedSecretView(state, handlers) : [element('div', { className: 'pair-actions' }, button('连接设备', () => handlers.showHostedForm('device'), { disabled: paused || hosted.connected === false }), button('添加只读订阅', () => handlers.showHostedForm('feed'), { disabled: paused || hosted.connected === false })), hostedCreateForm(state, handlers)],
    hostedConnectionRows(state, handlers),
  ]);
}

// 默认写入只接受服务端已标记可写的个人日历。
function defaultSection(state, handlers) {
  const calendars = writableCalendars(state.view);
  return section('新安排写到哪里', calendars.length ? [calendarSelect('default-calendar', calendars, state.view.defaultCalendarId, event => handlers.perform('set_default', { calendarId: event.currentTarget.value }, '新的安排会写入你刚选的日历。')), !state.view.defaultCalendarId ? element('p', { className: 'hint' }, '请选择一个默认日历，Navi 才能替你记录新安排。') : null] : element('p', { className: 'muted' }, '连接可写日历后，你就能选择默认写入位置。'));
}

// 冲突两边并排展示实际标题、时间和删除状态。
function conflictSide(side, calendar) {
  const value = side?.value || side || {}, title = eventTitle(side), time = eventTime(side, calendar?.timezone), details = [];
  if(value.recurrence){details.push(element('p',{className:'event-detail'},recurrenceLabel(value)));for(const row of value.exceptions||[]){const original=eventTime({start:row.recurrenceId},calendar?.timezone);details.push(element('p',{className:'event-detail'},original+(row.cancelled?' 这次已取消':' 改为 '+eventTime(row,calendar?.timezone)+(row.title?' · '+text(row.title,'',240):''))));}}
  if (time) details.push(element('p', { className: 'event-detail' }, time));
  if (typeof value.location === 'string' && value.location) details.push(element('p', { className: 'event-detail' }, text(value.location, '', 500)));
  if (typeof value.notes === 'string' && value.notes) details.push(element('p', { className: 'event-detail notes' }, text(value.notes, '', 1000)));
  return element('div', { className: 'event-side' }, element('p', { className: 'event-side-label' }, text(calendar?.name, providerName(calendar?.provider), 180)), element('p', { className: 'event-title' }, title), details);
}

// 覆盖与删除选择都先显示影响，再通过第二个明确按钮提交。
function conflictView(pair, conflict, state, handlers) {
  const selected = state.conflictChoice?.conflictId === conflict.id ? state.conflictChoice.choice : null, canEnable = canEnableSync(state.view);
  const source = selected ? conflict[selected] : null;
  const explanation = selected === 'keep_both' ? '两项会分别保留，Navi 不再自动同步它们。' : selected === 'link' ? 'Navi 会把这两项认作同一场安排，以后按这组关系同步。' : source?.absent ? `这会删除另一边的“${eventTitle(conflict[selected === 'left' ? 'right' : 'left'])}”。` : selected ? `Navi 会用“${eventTitle(source)}”的内容覆盖另一边。` : '';
  return element('div', { className: 'conflict' }, element('p', { className: 'conflict-title' }, text(conflict.message, conflict.kind === 'possible_duplicate' ? '这两项可能是同一场安排，请你核对。' : '两边的内容不一样，请你选一下。', 500)),
    element('div', { className: 'conflict-sides' }, conflictSide(conflict.left, pair.left), conflictSide(conflict.right, pair.right)),
    selected ? element('div', { className: 'inline-confirm' }, element('p', {}, explanation), element('div', { className: 'form-actions' }, button('取消', () => handlers.askChoice(null)), button(source?.absent ? '确认删除' : '确认选择', () => handlers.perform('sync_resolve', { pairId: pair.pairId, conflictId: conflict.id, revision: conflict.revision, choice: selected, confirmed: true }, '这项同步选择已提交。'), { className: source?.absent ? 'danger' : 'primary', disabled: !canEnable }))) : element('div', { className: 'pair-actions' }, conflictChoices(conflict).map(choice => button(choiceLabel(choice, conflict, pair), () => handlers.askChoice({ conflictId: conflict.id, choice }), { disabled: !canEnable }))),
  );
}

// 预览展示读取数量与未支持项，启动按钮保留服务端版本。
function previewView(pair, state, handlers) {
  const counts = previewCounts(pair), canEnable = canEnableSync(state.view), expired = pair.previewExpired === true;
  return element('div', { className: 'preview-summary' },
    element('p', {}, `读取到 ${counts.left} 项${providerName(pair.left?.provider)}日程、${counts.right} 项${providerName(pair.right?.provider)}日程。`),
    (pair.summary?.wholeSeries?.left||pair.summary?.wholeSeries?.right) ? element('p', { className: 'hint' }, '重复日程会按整组复制，包括日期范围外的安排；单次改期和取消也会保留。') : null,
    counts.duplicates ? element('p', { className: 'hint' }, `其中 ${counts.duplicates} 组相似安排需要核对，Navi 不会按名称直接合并。`) : null,
    counts.unsupported ? element('p', { className: 'hint' }, `另有 ${counts.unsupported} 项暂不支持自动复制，会保留原样。`) : null,
    element('p', { className: 'sync-support-note' }, '开始后，两边的新建、修改和明确删除会互相同步。双方同时修改时，Navi 会等你选择。'),
    !canEnable ? notice('同步暂未开放，你可以先核对这份预览。', 'warning') : null,
    element('div', { className: 'pair-actions' }, button(expired ? '重新读取预览' : '刷新预览', () => handlers.perform('sync_refresh', { pairId: pair.pairId })), button('确认开始互相复制', () => handlers.perform('sync_confirm', { pairId: pair.pairId, previewVersion: pair.previewVersion, confirmed: true }, '已确认这组日历互相复制。'), { className: 'primary', disabled: !canEnable || expired || typeof pair.previewVersion !== 'string' })),
  );
}

// 每个配对保留自己的状态，单组失败不会把其他配对显示成失效。
function pairView(pair, state, handlers) {
  const status = pairStatus(pair), conflicts = (Array.isArray(pair.conflicts) ? pair.conflicts : []).filter(item => item.state === undefined || item.state === 'open'), pending = Array.isArray(pair.pendingOperations) ? pair.pendingOperations : [];
  return element('article', { className: 'pair' }, element('div', { className: 'pair-heading' }, element('div', {}, element('p', { className: 'pair-name' }, text(pair.name, text(pair.left?.name, providerName(pair.left?.provider), 80) + ' ↔ ' + text(pair.right?.name, providerName(pair.right?.provider), 80), 180)), pair.name ? element('p', { className: 'pair-names' }, `${text(pair.left?.name, providerName(pair.left?.provider), 180)} ↔ ${text(pair.right?.name, providerName(pair.right?.provider), 180)}`) : null), element('span', { className: `status ${status.kind}` }, status.label)),
    pair.range ? element('p', { className: 'pair-range' }, syncRangeLabel(pair)) : null,
    pair.status?.message ? element('p', { className: 'activity-message' }, text(pair.status.message, '', 500)) : null,
    pair.state === 'preview' ? previewView(pair, state, handlers) : element('div', { className: 'pair-actions' }, pair.state === 'paused' ? button('继续同步', () => handlers.perform('sync_resume', { pairId: pair.pairId }, '这组日历已恢复同步。'), { disabled: !canEnableSync(state.view) }) : button('暂停同步', () => handlers.perform('sync_pause', { pairId: pair.pairId }, '这组日历已暂停同步。'))),
    pending.length ? notice(text(pending[0].message, '上次变更的结果还需要核对，Navi 先不继续复制。'), 'warning') : null,
    (pair.lastResult?.issues || []).length ? element('ul', { className: 'issue-list' }, pair.lastResult.issues.slice(0, 4).map(issue => element('li', {}, text(issue.message, '有一项同步变更需要核对。', 500)))) : null,
    conflicts.map(conflict => conflictView(pair, conflict, state, handlers)),
  );
}

// 用户明确选择两个来源和日期范围，再读取不会写日历的预览。
function newSyncForm(state, handlers) {
  const left = unpairedCalendars(state.view, 'feishu'), right = unpairedCalendars(state.view, 'caldav');
  if ((state.view.sync?.pairs || []).length && (!left.length || !right.length)) return null;
  if (!left.length || !right.length) return element('p', { className: 'muted' }, '连接可写的飞书和苹果 / CalDAV 日历后，你可以让两边互相复制。');
  return element('form', { className: 'new-sync', onSubmit: event => { event.preventDefault(); handlers.preview(event.currentTarget); } }, element('h3', {}, '选择要互相复制的日历'),
    field('飞书日历', calendarSelect('leftCalendarId', left, state.form.leftCalendarId || left[0].id, event => handlers.changeForm('leftCalendarId', event.currentTarget.value))),
    field('苹果 / CalDAV 日历', calendarSelect('rightCalendarId', right, state.form.rightCalendarId || right[0].id, event => handlers.changeForm('rightCalendarId', event.currentTarget.value))),
    field('同步范围',element('select',{name:'rangeMode',value:state.form.rangeMode||'rolling',onChange:event=>handlers.changeForm('rangeMode',event.currentTarget.value)},element('option',{value:'rolling',selected:state.form.rangeMode!=='fixed'},'持续同步最近7天和未来90天'),element('option',{value:'fixed',selected:state.form.rangeMode==='fixed'},'只同步指定日期'))),
    state.form.rangeMode==='fixed' ? element('div', { className: 'split-fields' }, field('开始日期', element('input', { name: 'startDate', type: 'date', required: true, value: state.form.startDate, onChange: event => handlers.changeForm('startDate', event.currentTarget.value) })), field('结束日期', element('input', { name: 'endDate', type: 'date', required: true, min: state.form.startDate, value: state.form.endDate, onChange: event => handlers.changeForm('endDate', event.currentTarget.value) }))) : null,
    element('button', { type: 'submit', disabled: state.view.sync?.canPreview === false, 'data-pending': '正在读取预览…' }, '先看复制预览'),
    element('p', { className: 'sync-support-note' }, '预览不会改日历。当前先支持有明确起止的单次日程，不复制参会人和提醒。'),
  );
}

// 没有开放复制时保持事实说明，不能把代码具备能力显示成已开始同步。
function syncSection(state, handlers) {
  if (state.view.sync?.available !== true) return section('日历互相复制', notice(text(state.view.sync?.message, '服务器暂未开放日历互相复制。你仍可以连接日历，选择默认写入位置。')));
  const pairs = Array.isArray(state.view.sync.pairs) ? state.view.sync.pairs : [];
  return section('日历互相复制', [pairs.map(pair => pairView(pair, state, handlers)), newSyncForm(state, handlers)]);
}

// 通知只改变本人的发送偏好，原任务与原绑定不进入表单。
function notificationSection(state,handlers){
 const saved=state.view.notifications;if(saved?.available!==true)return null;const value=state.notificationForm||saved;
 const choice=(key,label)=>element('label',{className:'notification-choice'},element('input',{type:'checkbox',name:key,checked:value[key]===true,onChange:event=>handlers.changeNotifications(key,event.currentTarget.checked)}),element('span',{},label));
 const zones=[...new Set([value.timezone,'Asia/Shanghai','Asia/Hong_Kong','Asia/Tokyo','Europe/London','America/New_York','America/Los_Angeles'])].filter(Boolean);
 return section('微信通知',saved.connected===false?element('p',{className:'muted'},'请先用当前微信完成接入，再设置通知。'):element('form',{className:'notification-form',onSubmit:event=>{event.preventDefault();handlers.updateNotifications(event.currentTarget);}},
  choice('remindersEnabled','日程提醒'),choice('morningEnabled','早报'),choice('eveningEnabled','晚报'),
  element('div',{className:'split-fields'},field('早报时间',element('input',{name:'morningTime',type:'time',required:true,value:value.morningTime,onChange:event=>handlers.changeNotifications('morningTime',event.currentTarget.value)})),field('晚报时间',element('input',{name:'eveningTime',type:'time',required:true,value:value.eveningTime,onChange:event=>handlers.changeNotifications('eveningTime',event.currentTarget.value)}))),
  field('时区',element('select',{name:'timezone',onChange:event=>handlers.changeNotifications('timezone',event.currentTarget.value)},zones.map(zone=>element('option',{value:zone,selected:zone===value.timezone},zone)))),
  element('button',{type:'submit','data-pending':'正在保存…'},'保存通知设置')));
}

// 计量只展示服务器实际记录，缺少计数时明确等待，不显示猜测费用。
function usageSection(view) {
  const usage = view.usage; if (!usage || typeof usage !== 'object') return null;
  const calls = Number.isSafeInteger(usage.usedCalls) ? usage.usedCalls : 0, tokens = Number.isSafeInteger(usage.usedTokens) ? usage.usedTokens : 0, unknown = Number.isSafeInteger(usage.unknownUsageCalls) ? usage.unknownUsageCalls : 0;
  return section('本期用量', [element('div', { className: 'summary-list' }, element('span', {}, '模型调用'), element('span', {}, `${calls} 次`)), element('div', { className: 'summary-list' }, element('span', {}, '已知用量'), element('span', {}, `${tokens.toLocaleString('zh-CN')} token`)), unknown ? element('p', { className: 'hint' }, `另有 ${unknown} 次调用还在等待实际用量。`) : null]);
}

// 会话失效后清掉账户界面，重开入口始终来自当前微信身份。
function sessionView(state, handlers) {
  return element('div', { className: 'session-state' }, element('h1', {}, state.ended ? '已退出设置' : '重新打开日历设置'), element('p', { className: 'muted' }, state.ended ? '你可以回微信继续使用 Navi。' : text(state.sessionError, '请回微信发“日历设置”，再打开新的链接。')),
    !state.ended ? element('div', { className: 'form-actions' }, button('重试', () => handlers.reopen())) : null);
}

// 页面渲染只使用本人安全视图，业务成功和授权成功均以服务器结果为准。
export function renderPortal(container, state, handlers) {
  container.setAttribute('aria-busy', 'false');
  if(state.personalClosed){container.replaceChildren(element('div',{className:'session-state'},element('h1',{},'当前工作区已关闭'),element('p',{},'Navi已停止处理这里的安排和通知。已有资料按规则保留，外部日历没有删除。')));return;}
  if(state.personalCloseReceipt){container.replaceChildren(element('div',{className:'intro'},element('h1',{},'核对关闭结果')),renderPersonalData({element,section,button,notice},state.view.personal,handlers,state));return;}
  if (state.sessionError || state.ended) { container.replaceChildren(sessionView(state, handlers)); return; }
  const connection = state.view.connection;
  container.replaceChildren(...[element('div', { className: 'intro' }, element('h1', {}, (state.view.accounts || []).length ? '你的日历' : '连接你的日历'), !(state.view.accounts || []).length ? element('p', {}, '连接后，回微信交代安排就行。') : null),
    state.notice ? notice(state.notice, state.noticeKind, true) : null,
    connection?.message && !state.notice && !state.connectionDismissed ? element('div', { className: 'global-notice' }, notice(text(connection.message, '', 500), connection.status === 'failed' ? 'error' : connection.status === 'completed' || connection.status === 'success' ? 'success' : ''), connection.retryable === true && typeof connection.connectionId === 'string' ? element('div', { className: 'pair-actions' }, button('重试连接', () => handlers.perform('retry_connection', { connectionId: connection.connectionId }), { 'data-pending': '正在重试…' })) : null) : null,
    hostedSection(state, handlers), connectionSection(state, handlers), defaultSection(state, handlers), syncSection(state, handlers), notificationSection(state,handlers), usageSection(state.view),renderPersonalData({element,section,button,notice},state.view.personal,handlers,state),
    element('section', { className: 'section session-ended' }, element('div', { className: 'button-row' }, button('刷新状态', () => handlers.refresh(), { className: 'quiet', 'data-pending': '正在刷新…' }), button('退出设置', () => handlers.logout(), { className: 'quiet' })))].filter(Boolean));
}
