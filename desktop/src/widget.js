const api = window.agentDesk;
const el = id => document.getElementById(id);
const date = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const tabs = [...document.querySelectorAll('[role="tab"]')];
const quotaLabels = { live: '已更新', unavailable: '已登录', stale: '上次数据' };
const projectLabels = { planned: '计划中', in_progress: '进行中', done: '已完成' };
const todoStates = {
  pending: { label: '待办', mark: '' },
  completed: { label: '已完成', mark: '✓' },
  failed: { label: '未通过', mark: '×' },
  cancelled: { label: '已取消', mark: '×' }
};
let board = { ideas: [], archive: [], projects: [], unreadable: 0 };
let boardKey = '';
let boardRequest = 0;
const expandedProjects = new Set();
let editing = null;
let archived = false;
let noticeTimer;
let widgetAction = false;
let organizer = null;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, onClick) {
  const node = element('button', 'quiet-button', text);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

function time(value) {
  const moment = new Date(value);
  const node = element('time', 'meta', date.format(moment));
  node.dateTime = moment.toISOString();
  return node;
}

function notice(text) {
  el('notice').textContent = text;
  el('notice').hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { el('notice').hidden = true; }, 2900);
}

function errorMessage(error) {
  return String(error?.message || '操作失败，请重试。')
    .replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
}

function setWidget({ collapsed, pinned, hoverEnabled, rotation = 5, iconOnly = false, rotateUsage = false }) {
  displayOptions = { rotation, iconOnly, rotateUsage };
  document.body.classList.toggle('icon-only', iconOnly);
  const wasCollapsed = el('body').hidden;
  document.body.classList.toggle('folded', collapsed);
  el('body').hidden = collapsed;
  el('summary').hidden = !collapsed;
  el('summary').title = hoverEnabled ? '悬停展开' : '点击展开';
  el('fold').setAttribute('aria-expanded', String(!collapsed));
  el('fold').setAttribute('aria-label', collapsed ? '展开' : '收起');
  el('fold').title = collapsed ? '展开' : '收起';
  el('pin').setAttribute('aria-pressed', String(pinned));
  el('pin').title = pinned ? '取消置顶' : '窗口置顶';
  el('pin').textContent = pinned ? '已置顶' : '置顶';
  el('pin').setAttribute('aria-label', el('pin').title);
  if (collapsed) {
    el('notice').hidden = true;
    renderCompact();
  } else {
    clearInterval(rotationTimer);
    updateResetTimes();
    if (wasCollapsed) refreshVisibleBoard();
  }
}

async function toggle(action, fromSummary = false) {
  if (widgetAction) return;
  widgetAction = true;
  try {
    const state = await action();
    setWidget(state);
    if (fromSummary) el('tab-quota').click();
  } catch {
    notice('窗口操作失败。');
  } finally {
    widgetAction = false;
  }
}

function activate(tab, focus = false) {
  if (tab.id === 'tab-ideas') void api.warmModels();
  for (const other of tabs) {
    other.setAttribute('aria-selected', String(other === tab));
    other.tabIndex = other === tab ? 0 : -1;
    el(other.getAttribute('aria-controls')).hidden = other !== tab;
  }
  if (focus) tab.focus();
  updateResetTimes();
  refreshVisibleBoard();
}

for (const [index, tab] of tabs.entries()) {
  tab.addEventListener('click', () => activate(tab));
  tab.addEventListener('keydown', event => {
    const targets = {
      ArrowLeft: (index + tabs.length - 1) % tabs.length,
      ArrowRight: (index + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1
    };
    if (!Object.hasOwn(targets, event.key)) return;
    event.preventDefault();
    activate(tabs[targets[event.key]], true);
  });
}

function updateResetTimes() {
  if (document.hidden || el('body').hidden || el('quota').hidden) return;
  const now = Date.now();
  for (const clock of el('quota-cards').querySelectorAll('time.reset')) {
    const value = resetTime(Date.parse(clock.dateTime), now);
    if (!value) continue;
    clock.firstElementChild.textContent = value.at + ' 重置';
    clock.lastElementChild.textContent = value.countdown;
  }
}

function quotaLine(window) {
  const row = element('div', window.remaining <= 20 ? 'quota-line low' : 'quota-line');
  const remaining = element('strong', 'quota-remaining', `${window.remaining}%`);
  const meter = element('meter');
  meter.max = 100;
  meter.value = window.remaining;
  meter.setAttribute('aria-label', `${window.label}剩余百分比`);
  row.append(element('span', 'quota-label', window.label), remaining, meter);
  const value = resetTime(window.resetAt);
  if (value) {
    const clock = element('time', 'reset');
    clock.dateTime = new Date(window.resetAt).toISOString();
    clock.title = new Date(window.resetAt).toLocaleString('zh-CN', { hour12: false }) + ' 重置（本地时间）';
    clock.append(element('strong', '', value.at + ' 重置'), element('span', '', value.countdown));
    row.append(clock);
  } else {
    row.append(element('span', 'reset', window.resetLabel ? '重置 · ' + window.resetLabel : '重置时间未提供'));
  }
  return row;
}

function balanceText({ currency, amount }) {
  return (currency === 'CNY' ? '¥' : '$') + amount;
}

let displayOptions = { rotation: 5, iconOnly: false, rotateUsage: false };
let quotaItems = [];
let checkingQuotas = false;
let rotationTimer;
let currentProvider;
const shortNumber = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });

function renderCompact() {
  clearInterval(rotationTimer);
  if (!document.body.classList.contains('folded')) return;
  const summary = el('summary');
  if (displayOptions.iconOnly) {
    summary.replaceChildren(element('span', 'brand-mark'));
    return;
  }
  const entries = quotaItems.flatMap(provider => {
    if (provider.status === 'stale') return [];
    const snapshot = provider.snapshot;
    const first = snapshot?.groups[0]?.windows[0];
    const balance = snapshot?.balances?.[0];
    let value;
    if (Number.isFinite(snapshot?.credits)) value = snapshot.credits + ' 分';
    else if (first) value = first.remaining + '%';
    else if (balance) value = balanceText(balance);
    else if (snapshot?.usage && displayOptions.rotateUsage) value = shortNumber.format(snapshot.usage.today) + ' T';
    if (!value) return [];
    const name = Number.isFinite(snapshot?.credits) ? 'WB' : provider.name.length <= 8 ? provider.name : provider.short;
    if (Number.isFinite(snapshot?.credits)) return [{ id: provider.id, name, value, title: 'WorkBuddy · 剩余积分' }];
    return [{ id: provider.id, name, value, title: provider.name + ' · ' + (first?.label || (balance ? '余额' : '今日 Token')) }];
  });
  if (!entries.length) {
    summary.replaceChildren(element('b', 'compact-name', checkingQuotas ? '正在扫描…' : '查看用量'));
    return;
  }
  let index = Math.max(0, entries.findIndex(item => item.id === currentProvider));
  function display(rolling) {
    const item = entries[index];
    currentProvider = item.id;
    summary.title = item.title + ' ' + item.value;
    summary.classList.toggle('roll', rolling);
    summary.replaceChildren(element('b', 'compact-name', item.name), element('b', 'compact-value', item.value));
  }
  display(false);
  if (entries.length > 1 && displayOptions.rotation) {
    rotationTimer = setInterval(() => {
      index = (index + 1) % entries.length;
      display(true);
    }, displayOptions.rotation * 1000);
  }
}

function showQuotas({ items: providers, checking }) {
  quotaItems = providers;
  checkingQuotas = checking;
  el('refresh').disabled = checking;
  renderCompact();
  updateDetection();
  const ordered = [...providers].sort((a, b) => Number(!!a.snapshot?.usage) - Number(!!b.snapshot?.usage));
  const cards = ordered.map(provider => {
    const { id, name, short, status, snapshot, message } = provider;
    const card = element('article', 'card');
    const head = element('div', 'card-head');
    const symbol = element('span', `provider-symbol ${id}`, short);
    symbol.setAttribute('aria-hidden', 'true');
    head.append(symbol, element('h2', 'provider-name', name), element('span', `source-status ${status}`, quotaLabels[status]));
    card.append(head);
    if (id === 'workbuddy') {
      const line = element('div', 'balance-line');
      const linked = Number.isFinite(snapshot?.credits);
      line.append(linked ? element('span', 'quota-label', '剩余积分') : button('连接积分', () => api.connectWorkBuddy()),
        element('strong', 'balance-value', linked ? snapshot.credits.toLocaleString('zh-CN') + ' 分' : '—'));
      card.append(line);
      if (!linked) card.append(element('p', 'detail', '使用同一账号登录官方套餐页，读取可用积分后窗口会自动关闭。'));
    }
    if (snapshot?.usage) {
      const usage = snapshot.usage;
      const counts = element('div', 'local-counts');
      for (const [label, value] of [['今日 Token', usage.today], ['累计 Token', usage.total], ['请求', usage.requests]]) {
        const metric = element('div', 'meta', label);
        metric.append(element('strong', '', value.toLocaleString('zh-CN')));
        counts.append(metric);
      }
      card.append(counts, element('p', 'detail',
        `本地记录 · 缓存命中 ${usage.cached.toLocaleString('zh-CN')} Token · 最近 ${date.format(usage.last)}`));
    }
    for (const balance of snapshot?.balances || []) {
      const line = element('div', 'balance-line');
      line.append(element('span', 'quota-label', 'API 余额 · ' + balance.currency),
        element('strong', 'balance-value', balanceText(balance)));
      card.append(line);
    }
    for (const group of snapshot?.groups || []) {
      const section = element('div', 'quota-group');
      if (group.label) section.append(element('h3', '', group.label));
      section.append(...group.windows.map(quotaLine));
      card.append(section);
    }
    if (snapshot) {
      const stamp = head.querySelector('.source-status');
      stamp.textContent = new Date(snapshot.checkedAt).toLocaleTimeString('zh-CN', {
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
      }) + (status === 'stale' ? ' 缓存' : ' 更新');
      stamp.title = date.format(snapshot.checkedAt);
    }
    if (message) card.append(element('p', 'detail', message));
    return card;
  });
  el('quota-cards').replaceChildren(...(cards.length ? cards : [
    empty(checking ? '正在检查本机 CLI 登录状态…' : '没有检测到已登录的服务。')
  ]));
}

function empty(text) {
  return element('p', 'empty', text);
}

function updateComposer() {
  el('composer').hidden = archived || organizer !== null;
  el('archive-toggle').setAttribute('aria-pressed', String(archived));
  el('archive-toggle').textContent = archived ? '返回想法' : '查看归档';
  el('cancel-edit').hidden = editing === null;
  el('save-idea').textContent = editing ? '保存修改' : '保存';
}

function renderIdeas() {
  const list = archived ? board.archive : board.ideas;
  const cards = list.map(idea => {
    const card = element('article', 'card');
    const actions = element('div', 'idea-actions');
    actions.append(time(idea.created_at));
    if (!archived) {

      actions.append(button('编辑', () => {
        editing = idea.id;
        el('idea-text').value = idea.text;
        updateComposer();
        el('idea-text').focus();
      }));
    }
    actions.append(button(archived ? '恢复' : '归档', async () => {
      try {
        await api.moveIdea(idea.id, !archived);
        if (editing === idea.id) clearComposer();
        await refreshBoard();
      } catch { notice('暂时无法移动这条想法。'); }
    }));
    if (archived) card.append(element('p', 'idea-text', idea.text));
    else {
      const open = button(idea.text, () => void startOrganizer(idea.text));
      open.className = 'idea-text idea-node';
      card.append(open);
    }
    card.append(actions);
    return card;
  });
  el('idea-cards').replaceChildren(...(cards.length ? cards : [empty(archived ? '还没有归档的想法。' : '还没有想法。')]));
}

function projectTodos(plan) {
  const steps = plan.slice(0, 3).map(step => typeof step === 'string' ? { text: step, status: 'pending' } : step);
  const list = element('ol', 'todo-list');
  list.setAttribute('role', 'list');
  for (const step of steps) {
    const { label, mark } = todoStates[step.status];
    const row = element('li', `todo-row ${step.status}`);
    const icon = element('span', 'todo-mark', mark);
    icon.setAttribute('aria-hidden', 'true');
    const actions = element('div', 'todo-actions');
    actions.append(element('span', 'todo-state', label));
    if (step.conversation) {
      const { agent, sessionId } = step.conversation;
      const open = button('打开对话', async () => {
        open.disabled = true;
        try {
          await api.openProjectConversation(agent, sessionId);
        } catch (error) {
          notice(errorMessage(error));
        } finally {
          open.disabled = false;
        }
      });
      open.classList.add('todo-open');
      open.setAttribute('aria-label', `打开对话 · ${step.text}`);
      actions.append(open);
    }
    row.append(icon, element('span', 'todo-text', step.text), actions);
    list.append(row);
  }
  const heading = element('div', 'todo-heading');
  const completed = steps.filter(step => step.status === 'completed').length;
  heading.append(element('h3', '', '待办'), element('span', 'meta', `${completed}/${steps.length} 完成`));
  const section = element('div', 'project-todos');
  section.append(heading, list);
  return section;
}

function renderProjects() {
  for (const card of el('project-cards').querySelectorAll('details[data-project-key]')) {
    if (card.open) expandedProjects.add(card.dataset.projectKey);
    else expandedProjects.delete(card.dataset.projectKey);
  }
  const cards = board.projects.map(project => {
    const key = project.id || JSON.stringify([project.agent, project.project_id]);
    const card = element('details', 'card project-card');
    card.dataset.projectKey = key;
    card.open = expandedProjects.has(key);
    const head = element('summary', 'project-heading');
    const marker = element('span', 'project-chevron');
    marker.setAttribute('aria-hidden', 'true');
    const identity = element('span', 'project-identity');
    const subtitle = element('span', 'meta');
    const visibleCount = project.plan.slice(0, 3).filter(item =>
      typeof item === 'string' || item.status === 'pending' || item.status === 'failed').length;
    const pendingCount = Math.max(visibleCount, project.detectedPending || 0);
    subtitle.textContent = pendingCount ? `${project.agent} · ${pendingCount} 项待办` : project.agent;
    identity.append(element('span', 'project-title', project.title), subtitle);
    const normalizedStatus = project.status === 'blocked' ? 'in_progress' : project.status;
    const status = Object.hasOwn(projectLabels, normalizedStatus) ? normalizedStatus : '';
    head.append(marker, identity, element('span', `project-state ${status}`, projectLabels[status] || '状态未知'));
    const content = element('div', 'project-content');
    const meta = element('p', 'meta');
    meta.append('更新时间 · ', time(project.updated_at));
    content.append(meta, element('p', 'project-summary', project.summary));
    const claims = (board.assignments || []).filter(item =>
      item.directory === project.project_id && item.agent === project.agent);
    if (claims.length) {
      const details = element('details', 'assignment');
      const summary = element('summary', '', `${project.agent} 认领记录 · ${claims.length}`);
      details.append(summary);
      for (const claim of claims) {
        const line = element('p', 'idea-text', claim.task);
        line.append(' · ', time(claim.created_at));
        details.append(line);
      }
      content.append(details);
    }
    if (project.plan.length) content.append(projectTodos(project.plan));
    content.append(button('认领新任务', () => void startOrganizer('', project)));
    card.append(head, content);
    return card;
  });
  el('project-cards').replaceChildren(...(cards.length ? cards : [empty('还没有检测到本机项目或待办。')]));
}

function showProjectScan(scan) {
  if (!scan) return;
  const refresh = el('refresh-projects');
  refresh.disabled = scan.scanning;
  refresh.replaceChildren(element('span', '', scan.scanning ? '正在检查…' : '↻ 刷新'));
  refresh.title = scan.checkedAt ? `上次检查 · ${date.format(scan.checkedAt)}` : '检查本机对话';
}

function refreshVisibleBoard() {
  if (document.hidden || el('body').hidden || !el('quota').hidden) return;
  void refreshBoard();
}

async function refreshBoard() {
  const request = ++boardRequest;
  try {
    const { conversation, ...next } = await api.board();
    if (request !== boardRequest) return;
    showProjectScan(conversation);
    const key = JSON.stringify(next);
    if (key === boardKey) return;
    if (next.unreadable > board.unreadable) notice(`有 ${next.unreadable} 条本机记录暂时无法读取。`);
    boardKey = key;
    board = next;
    renderIdeas();
    renderProjects();
  } catch {
    if (!boardKey) {
      el('project-cards').replaceChildren(empty('暂时无法读取本机记录。'));
      el('idea-cards').replaceChildren(empty('暂时无法读取本机记录。'));
    }
  }
}

function clearComposer() {
  editing = null;
  el('composer').reset();
  updateComposer();
}

function setOptions(select, items) {
  select.replaceChildren(...items.map(({ value, label }) => {
    const option = element('option', '', label);
    option.value = value;
    return option;
  }));
}

function showOrganizer(show) {
  const modal = el('idea-organizer');
  if (show) modal.showModal();
  else modal.close();
  void api.composing(show);
  el('ideas-heading').hidden = show;
  el('idea-cards').hidden = show;
  updateComposer();
  el('ideas').scrollTop = 0;
}

function organizerMessage(message) {
  el('organizer-status').textContent = message;
}

function organizerError(error) {
  organizerMessage(errorMessage(error));
}

async function startOrganizer(source, target = null) {
  const value = source.trim();
  if (!value && !target) {
    el('idea-text').focus();
    return;
  }
  const session = { source: value, providers: [], directory: null, busy: false, receipt: null, fromProjects: !!target };
  if (target) activate(el('tab-ideas'));
  el('organizer-heading').textContent = target ? '新建项目或认领任务' : '扩充与导入';
  el('organizer-back').textContent = target ? '返回项目' : '返回想法';
  document.querySelector('.organize-source').hidden = !!target;
  document.querySelector('label[for="organizer-brief"]').textContent = target ? '任务目标' : '整理稿';
  organizer = session;
  el('organizer-source').textContent = value;
  el('organizer-provider-fields').hidden = true;
  el('organizer-draft').hidden = false;
  el('organizer-receipt').hidden = true;
  el('organizer-mode').value = target?.project_id ? 'existing' : 'new';
  el('organizer-title').value = Array.from(value.split(/\r?\n/)[0]).slice(0, 60).join('');
  el('organizer-brief').value = Array.from(value).slice(0, 3000).join('');
  el('organizer-steps').value = '';
  el('idea-branches').replaceChildren();
  el('idea-branches').hidden = true;
  el('organizer-agent').replaceChildren();
  el('organizer-back').disabled = false;
  showOrganizer(true);
  updateTarget();
  el('client-json').value = '';
  organizerMessage('正在读取本机模型和客户端…');
  try {
    const { providers, projects, agents } = await api.ideaOrganizer();
    if (organizer !== session) return;
    const clients = agents.filter(item => item.clipboard);
    session.providers = [...providers, ...clients];
    const select = el('organizer-provider');
    select.replaceChildren();
    for (const [label, items] of [
      ['DeepSeek · API', providers.filter(item => item.host)],
      ['Codex · 本机 CLI', providers.filter(item => !item.host && !item.hidden)],
      ['Codex · 默认隐藏，权限受限', providers.filter(item => item.hidden)],
      ['客户端 · 复制提示词', clients]
    ]) {
      if (!items.length) continue;
      const group = document.createElement('optgroup');
      group.label = label;
      setOptions(group, items.map(item => ({ value: item.id, label: item.clipboard ? item.name :
        item.model + (item.local ? '（仅本地目录）' : '') })));
      select.append(group);
    }
    setOptions(el('organizer-agent'), agents.map(item => ({ value: item.id, label: item.name + (item.clipboard ? ' · 复制' : '') })));
    setOptions(el('organizer-existing'), [{ value: '', label: '请选择项目' },
      ...projects.map(project => ({ value: project.directory, label: project.title }))]);
    el('organizer-existing').disabled = !projects.length;
    if (target?.project_id) {
      session.directory = projects.find(item => item.directory === target.project_id)?.directory;
      el('organizer-existing').value = session.directory || '';
      const preferred = agents.find(item => item.name === target.agent);
      if (preferred) el('organizer-agent').value = preferred.id;
    }
    el('organizer-provider-fields').hidden = !session.providers.length;
    el('organizer-run').disabled = !session.providers.length;
    setProviderNote();
    updateTarget();
    organizerMessage('');
  } catch (error) {
    if (organizer === session) organizerError(error);
  }
}

function setProviderNote() {
  const choice = organizer?.providers.find(item => item.id === el('organizer-provider').value);
  el('client-result').hidden = !choice?.clipboard;
  el('organizer-run').textContent = choice?.clipboard ? '打开客户端并复制提示词' : '生成扩充分支';
  el('organizer-provider-note').textContent = choice?.clipboard ? '自行粘贴发送，返回后可导入结果逐项采纳。'
    : choice?.host ? '仅发送这条想法到 ' + choice.host + '。' + (choice.local ? '在线列表未确认此型号。' : '')
    : '通过本机 Codex 登录账号整理，使用临时只读会话。' + (choice?.hidden ? '此型号默认隐藏，账号未必可用。' : '');
}

function updateTarget() {
  const newProject = el('organizer-mode').value === 'new';
  el('organizer-projects').hidden = newProject;
  el('organizer-folder').textContent = newProject ? '选择上级文件夹' : '浏览项目文件夹';
  const directory = organizer?.directory;
  el('organizer-target').hidden = !directory;
  el('organizer-target').textContent = directory ? `${newProject ? '上级文件夹' : '项目文件夹'} · ${directory}` : '';
  if (!directory && newProject) {
    el('organizer-target').hidden = false;
    el('organizer-target').textContent = '默认在「文档 / Agent Desk Projects」下创建';
  }
  el('organizer-launch').textContent = newProject ? '新建项目并打开对话' : '认领任务并打开对话';
  el('organizer-launch').disabled = (!newProject && !directory) || organizer.busy || !el('organizer-agent').value;
}

function showReceipt(receipt) {
  organizer.receipt = receipt;
  el('organizer-draft').hidden = true;
  el('organizer-provider-fields').hidden = true;
  el('organizer-receipt').hidden = false;
  const confirmation = receipt.created ? '已新建项目' : `已由 ${receipt.agent} 认领`;
  el('organizer-result').textContent = receipt.opened
    ? receipt.draftCopied ? confirmation + '，已打开 ' + receipt.surface + '。提示词已复制，请粘贴后确认发送。'
      : `${confirmation}，已在 ${receipt.surface} 打开「${receipt.title}」。` : '整理稿已保存到项目。';
  el('organizer-note').textContent = receipt.note;
  el('organizer-retry').hidden = receipt.opened;
  organizerMessage(receipt.opened ? '' : receipt.message);
  el('organizer-receipt').scrollIntoView({ block: 'nearest' });
  void refreshBoard();
}

async function withOrganizerAction(run, success, progress) {
  const session = organizer;
  if (!session || session.busy) return;
  session.busy = true;
  el('organizer-run').disabled = true;
  el('organizer-back').disabled = true;
  el('organizer-retry').disabled = true;
  updateTarget();
  organizerMessage(progress);
  try {
    success(await run(session));
  } catch (error) {
    organizerError(error);
  } finally {
    session.busy = false;
    el('organizer-run').disabled = !session.providers.length;
    el('organizer-back').disabled = false;
    el('organizer-retry').disabled = false;
    updateTarget();
  }
}

el('pin').addEventListener('click', () => void toggle(api.pin));
el('fold').addEventListener('click', () => void toggle(api.fold));
const bar = document.querySelector('.window-bar');
let dragPointer = null;
bar.addEventListener('pointerdown', event => {
  if (!el('body').hidden || event.button !== 0 || dragPointer !== null) return;
  dragPointer = event.pointerId;
  bar.setPointerCapture(dragPointer);
  void api.moveCompact('start', event.screenX, event.screenY);
});
bar.addEventListener('pointermove', event => {
  if (event.pointerId === dragPointer) void api.moveCompact('move', event.screenX, event.screenY);
});
async function finishDrag(event) {
  if (event.pointerId !== dragPointer) return;
  dragPointer = null;
  const phase = event.type === 'pointerup' ? 'end' : 'cancel';
  if (await api.moveCompact(phase, event.screenX, event.screenY)) void toggle(api.fold, true);
}
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) bar.addEventListener(type, finishDrag);
el('summary').addEventListener('click', event => {
  if (!event.detail) void toggle(api.fold, true);
});
el('hide').addEventListener('click', () => void api.hide());
el('refresh').addEventListener('click', async () => {
  try { showQuotas(await api.refresh()); }
  catch { notice('暂时无法刷新额度。'); }
});
let historySessions = [];
let handoffSelection = 0;

async function showLocalHandoffs() {
  const selection = ++handoffSelection;
  const session = historySessions[Number(el('handoff-session').value)];
  const panel = el('handoff-local');
  panel.replaceChildren();
  if (!session) return;
  try {
    const records = await api.readHandoffs(session.agent, session.sessionId);
    if (selection !== handoffSelection) return;
    panel.replaceChildren(...records.map(record => {
      const entry = element('div', 'idea-branch');
      entry.append(element('strong', '', record.agent + (record.title ? ' · ' + record.title : '')),
        element('p', 'idea-text', [record.brief, ...(record.steps || [])].filter(Boolean).join('\n')));
      return entry;
    }));
  } catch (error) {
    if (selection === handoffSelection) panel.textContent = errorMessage(error);
  }
}
el('handoff-session').addEventListener('change', () => {
  el('handoff-result').replaceChildren();
  el('handoff-summarize').disabled = false;
  void showLocalHandoffs();
});
el('open-handoffs').addEventListener('click', async () => {
  const dialog = el('handoff-dialog');
  const result = el('handoff-result');
  const request = ++handoffSelection;
  historySessions = [];
  el('handoff-local').replaceChildren();
  el('handoff-session').replaceChildren();
  result.textContent = '正在读取本机对话…';
  el('handoff-summarize').disabled = true;
  dialog.showModal();
  void api.composing(true);
  try {
    const sessions = await api.handoffList();
    if (request !== handoffSelection) return;
    historySessions = sessions;
    setOptions(el('handoff-session'), historySessions.map((session, index) => ({
      value: String(index), label: `${session.agent} · ${session.directory} · ${date.format(session.at)}`
    })));
    el('handoff-summarize').disabled = !historySessions.length;
    result.textContent = historySessions.length ? '' : '还没有检测到可提炼的历史对话。';
    void showLocalHandoffs();
  } catch (error) {
    if (request === handoffSelection) result.textContent = errorMessage(error);
  }
});
el('handoff-dialog').addEventListener('close', () => {
  handoffSelection++;
  void api.composing(false);
});
el('handoff-summarize').addEventListener('click', async () => {
  const session = historySessions[Number(el('handoff-session').value)];
  if (!session) return;
  const result = el('handoff-result');
  const selection = handoffSelection;
  const submit = el('handoff-summarize');
  submit.disabled = true;
  result.textContent = 'DeepSeek 正在提炼…';
  try {
    await api.summarizeHandoff(session.agent, session.sessionId);
    if (selection !== handoffSelection) return;
    result.textContent = '已同步到同项目的交接记录。';
    submit.disabled = false;
    void showLocalHandoffs();
  } catch (error) {
    if (selection === handoffSelection) result.textContent = errorMessage(error);
  } finally {
    if (selection === handoffSelection) submit.disabled = false;
  }
});
el('refresh-projects').addEventListener('click', async () => {
  try {
    const scan = await api.refreshProjects();
    await refreshBoard();
    notice(scan.errors.length
      ? `已检查 ${scan.files} 个对话，部分来源暂时无法读取。`
      : `已检查 ${scan.files} 个本机对话。`);
  } catch { notice('暂时无法刷新项目。'); }
});
el('archive-toggle').addEventListener('click', () => {
  archived = !archived;
  updateComposer();
  renderIdeas();
});
el('cancel-edit').addEventListener('click', clearComposer);
el('organize-current').addEventListener('click', () => void startOrganizer(el('idea-text').value));
el('idea-organizer').addEventListener('cancel', event => {
  event.preventDefault();
  if (!organizer?.busy) el('organizer-back').click();
});
el('project-create').addEventListener('click', () => void startOrganizer('', {}));
el('organizer-back').addEventListener('click', () => {
  const returnToProjects = organizer?.fromProjects;
  organizer = null;
  showOrganizer(false);
  if (returnToProjects) activate(el('tab-projects'));
});
el('organizer-provider').addEventListener('change', setProviderNote);
el('organizer-run').addEventListener('click', () => {
  const id = el('organizer-provider').value;
  if (organizer.providers.find(item => item.id === id)?.clipboard) {
    return void withOrganizerAction(session => api.organizeClient(id, session.source),
      result => organizerMessage(result.surface + ' 已打开，提示词已复制。请自行粘贴发送。'), '正在打开客户端…');
  }
  void withOrganizerAction(session => api.organizeIdea(id, session.source), showSuggestions, '正在整理想法…');
});
el('import-client').addEventListener('click', () => void withOrganizerAction(
  () => api.importResult(el('client-json').value), showSuggestions, '正在读取整理结果…'));
function showSuggestions(draft) {
    const branches = el('idea-branches');
    const suggestions = [
      { label: '整理后的标题', value: draft.title, field: 'organizer-title' },
      { label: '目标与构想', value: draft.brief, field: 'organizer-brief' },
      ...draft.steps.map(value => ({ label: '建议步骤', value, field: 'organizer-steps' }))
    ];
    branches.replaceChildren(...suggestions.map(({ label, value, field }) => {
      const row = element('div', 'idea-branch');
      const accept = button('采纳', () => {
        const target = el(field);
        if (field !== 'organizer-steps') target.value = value;
        else {
          const steps = target.value.split('\n').filter(Boolean);
          if (steps.length >= 3) return organizerMessage('请先编辑已采纳的步骤，最多保留三项。');
          target.value = [...steps, value].join('\n');
        }
        accept.disabled = true;
        accept.textContent = '已采纳';
      });
      row.append(element('strong', '', label), element('p', 'idea-text', value), accept);
      return row;
    }));
    branches.hidden = false;
    el('organizer-draft').hidden = false;
    organizerMessage('');
    branches.scrollIntoView({ block: 'nearest' });
}
el('organizer-mode').addEventListener('change', () => {
  organizer.directory = null;
  el('organizer-existing').value = '';
  updateTarget();
});
el('organizer-existing').addEventListener('change', () => {
  organizer.directory = el('organizer-existing').value;
  updateTarget();
});
el('organizer-folder').addEventListener('click', () => void withOrganizerAction(
  () => api.chooseProjectDirectory(el('organizer-mode').value),
  directory => {
    if (directory) {
      organizer.directory = directory;
      el('organizer-existing').value = directory;
    }
    organizerMessage('');
  },
  '选择文件夹…'
));
el('organizer-draft').addEventListener('submit', event => {
  event.preventDefault();
  void withOrganizerAction(session => api.launchIdea({
    unsent: true,
    original: session.source,
    directory: session.directory,
    mode: el('organizer-mode').value,
    agent: el('organizer-agent').value,
    draft: {
      title: el('organizer-title').value,
      brief: el('organizer-brief').value,
      steps: el('organizer-steps').value.split(/\r?\n/).map(step => step.trim()).filter(Boolean)
    }
  }), showReceipt, '正在保存整理稿并打开对话…');
});
el('organizer-retry').addEventListener('click', () => void withOrganizerAction(
  session => api.reopenIdea(session.receipt.id), showReceipt, '正在重新打开对话…'
));

function updateDetection() {
  el('scan-now').disabled = checkingQuotas;
  for (const label of document.querySelectorAll('.provider-list label')) {
    const item = quotaItems.find(provider => provider.id === label.querySelector('input').value);
    const status = label.querySelector('small');
    status.classList.toggle('ready', Boolean(item));
    status.textContent = item ? '已检测' : checkingQuotas ? '检测中' : '';
  }
}

async function openSettings() {
  const dialog = el('preferences');
  if (dialog.open) return;
  try {
    const values = await api.preferences();
    el('placement').value = values.placement;
    el('rotation').value = values.rotation;
    el('refresh-minutes').value = values.refreshMinutes;
    el('low-quota').value = values.lowQuota;
    el('icon-only').checked = values.iconOnly;
    el('rotate-usage').checked = values.rotateUsage;
    el('local-providers').replaceChildren();
    el('live-providers').replaceChildren();
    for (const provider of values.providers) {
      const label = element('label', '', provider.name);
      const input = element('input');
      input.type = 'checkbox';
      input.value = provider.id;
      input.checked = !values.disabledProviders.includes(provider.id);
      label.append(element('small'), input);
      el(provider.offline ? 'local-providers' : 'live-providers').append(label);
    }
    updateDetection();
    el('settings-status').textContent = '';
    dialog.showModal();
    dialog.querySelector('.settings-body').scrollTop = 0;
    void api.settingsActive(true);
  } catch (error) { notice(errorMessage(error)); }
}

function savePreferences() {
  const disabledProviders = [...document.querySelectorAll('.provider-list input:not(:checked)')].map(node => node.value);
  return api.savePreferences({
    disabledProviders, rotation: Number(el('rotation').value), placement: el('placement').value,
    refreshMinutes: Number(el('refresh-minutes').value), lowQuota: Number(el('low-quota').value),
    iconOnly: el('icon-only').checked, rotateUsage: el('rotate-usage').checked
  });
}

api.onSettings(openSettings);
el('settings-button').addEventListener('click', openSettings);
el('preferences-cancel').addEventListener('click', () => el('preferences').close());
el('preferences').addEventListener('close', () => void api.settingsActive(false));
el('preferences-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    await savePreferences();
    el('preferences').close();
  } catch (error) { el('settings-status').textContent = errorMessage(error); }
});
el('scan-now').addEventListener('click', async () => {
  el('scan-now').disabled = true;
  el('settings-status').textContent = '正在扫描…';
  try {
    await savePreferences();
    const result = await api.refresh();
    showQuotas(result);
    el('settings-status').textContent = `已保存 · 检测到 ${result.items.length} 家`;
  } catch (error) { el('settings-status').textContent = errorMessage(error); }
  finally { el('scan-now').disabled = false; }
});
el('open-analytics').addEventListener('click', async () => {
  try { el('settings-status').textContent = await api.analytics(); }
  catch (error) { el('settings-status').textContent = errorMessage(error); }
});

function reportComposerFocus() {
  const focused = document.activeElement?.matches('#idea-text, #idea-organizer input, #idea-organizer textarea');
  void api.composing(document.hasFocus() && (focused || el('idea-organizer').open || el('handoff-dialog').open));
}
el('ideas').addEventListener('focusin', reportComposerFocus);
el('ideas').addEventListener('focusout', () => queueMicrotask(reportComposerFocus));
window.addEventListener('focus', reportComposerFocus);
el('idea-text').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    el('composer').requestSubmit();
  }
});
el('composer').addEventListener('submit', async event => {
  event.preventDefault();
  const input = el('idea-text');
  const submit = el('save-idea');
  if (submit.disabled || !input.value.trim()) return;
  submit.disabled = true;
  input.readOnly = true;
  try {
    await api.saveIdea(input.value, editing);
    clearComposer();
    await refreshBoard();
    input.focus();
  } catch {
    notice('保存失败，输入内容已保留。');
  } finally {
    submit.disabled = false;
    input.readOnly = false;
  }
});

api.onWidget(setWidget);
api.onQuota(showQuotas);
api.onBoard(refreshVisibleBoard);
void api.widget().then(setWidget);
void api.quotas().then(showQuotas);
document.addEventListener('visibilitychange', refreshVisibleBoard);
document.addEventListener('visibilitychange', updateResetTimes);
setInterval(updateResetTimes, 15000);
setInterval(refreshVisibleBoard, 2500);
