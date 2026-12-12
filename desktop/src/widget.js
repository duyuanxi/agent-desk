const api = window.agentDesk;
const el = id => document.getElementById(id);
const date = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const tabs = [...document.querySelectorAll('[role="tab"]')];
const quotaLabels = { live: '已更新', unavailable: '已登录' };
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

function setWidget({ collapsed, pinned, hoverEnabled }) {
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
    reportCompactWidth();
  } else if (wasCollapsed) {
    refreshVisibleBoard();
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
  for (const other of tabs) {
    other.setAttribute('aria-selected', String(other === tab));
    other.tabIndex = other === tab ? 0 : -1;
    el(other.getAttribute('aria-controls')).hidden = other !== tab;
  }
  if (focus) tab.focus();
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

function quotaLine(window) {
  const row = element('div', window.remaining <= 20 ? 'quota-line low' : 'quota-line');
  const remaining = element('strong', 'quota-remaining', `${window.remaining}%`);
  const meter = element('meter');
  meter.max = 100;
  meter.value = window.remaining;
  meter.setAttribute('aria-label', `${window.label}剩余百分比`);
  const reset = window.resetAt ? date.format(window.resetAt) : window.resetLabel;
  row.append(element('span', 'quota-label', window.label), remaining, meter,
    element('span', 'reset', reset ? `重置 · ${reset}` : '重置时间未提供'));
  return row;
}

function balanceText({ currency, amount }) {
  return (currency === 'CNY' ? '¥' : '$') + amount;
}

function reportCompactWidth() {
  if (!document.body.classList.contains('folded')) return;
  const bar = document.querySelector('.window-bar');
  const style = getComputedStyle(bar);
  const children = [...bar.children].filter(child => !child.hidden);
  const items = children.map(child => {
    const css = getComputedStyle(child);
    return child.scrollWidth + parseFloat(css.marginLeft)
      + (css.marginRight === 'auto' ? 0 : parseFloat(css.marginRight));
  });
  // The window controls use an automatic margin to absorb spare space.
  items[items.length - 1] = children.at(-1).scrollWidth;
  const width = items.reduce((total, item) => total + item, 0)
    + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)
    + parseFloat(style.columnGap) * (children.length - 1) + 2;
  void api.compactWidth(Math.max(220, Math.ceil(width)));
}

function showQuotas({ items: providers, checking }) {
  el('refresh').disabled = checking;
  const compact = providers.map(provider => {
    const first = provider.snapshot?.groups[0]?.windows[0];
    const balance = provider.snapshot?.balances?.[0];
    const summary = element('span');
    summary.title = provider.name;
    summary.append(element('b', 'compact-name', provider.short),
      element('b', 'compact-value', balance ? balanceText(balance) : first ? `${first.remaining}%` : '—'));
    return summary;
  });
  if (!providers.length) compact.push(element('span', 'compact-name', checking ? '查询中' : '额度'));
  const cards = providers.map(provider => {
    const { id, name, short, status, snapshot, message } = provider;
    const card = element('article', 'card');
    const head = element('div', 'card-head');
    const symbol = element('span', `provider-symbol ${id}`, short);
    symbol.setAttribute('aria-hidden', 'true');
    head.append(symbol, element('h2', 'provider-name', name), element('span', `source-status ${status}`, quotaLabels[status]));
    card.append(head);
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
      }) + ' 更新';
      stamp.title = date.format(snapshot.checkedAt);
    }
    if (message) card.append(element('p', 'detail', message));
    return card;
  });
  el('summary').replaceChildren(...compact);
  reportCompactWidth();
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
    if (project.plan.length) content.append(projectTodos(project.plan));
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

async function startOrganizer(source) {
  const value = source.trim();
  if (!value) {
    el('idea-text').focus();
    return;
  }
  const session = { source: value, providers: [], directory: null, busy: false, receipt: null };
  organizer = session;
  el('organizer-source').textContent = value;
  el('organizer-provider-fields').hidden = true;
  el('organizer-draft').hidden = false;
  el('organizer-receipt').hidden = true;
  el('organizer-mode').value = 'new';
  el('organizer-title').value = Array.from(value.split(/\r?\n/)[0]).slice(0, 60).join('');
  el('organizer-brief').value = Array.from(value).slice(0, 3000).join('');
  el('organizer-steps').value = '';
  el('idea-branches').replaceChildren();
  el('idea-branches').hidden = true;
  el('organizer-agent').replaceChildren();
  el('organizer-back').disabled = false;
  showOrganizer(true);
  updateTarget();
  organizerMessage('正在读取 CC Switch 配置…');
  try {
    const { providers, projects, agents } = await api.ideaOrganizer();
    if (organizer !== session) return;
    session.providers = providers;
    setOptions(el('organizer-provider'), providers.map(item => ({ value: item.id, label: `${item.name} · ${item.model}` })));
    setOptions(el('organizer-agent'), agents.map(item => ({ value: item.id, label: item.name })));
    setOptions(el('organizer-existing'), [{ value: '', label: '请选择项目' },
      ...projects.map(project => ({ value: project.directory, label: project.title }))]);
    el('organizer-existing').disabled = !projects.length;
    el('organizer-provider-fields').hidden = !providers.length;
    el('organizer-run').disabled = !providers.length;
    setProviderNote();
    updateTarget();
    organizerMessage(providers.length ? '' : '没有找到 CC Switch 里可用的 DeepSeek 配置。');
  } catch (error) {
    if (organizer === session) organizerError(error);
  }
}

function setProviderNote() {
  const choice = organizer?.providers.find(item => item.id === el('organizer-provider').value);
  el('organizer-provider-note').textContent = choice ? `仅发送这条想法到 ${choice.host} 整理。` : '';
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
  el('organizer-launch').disabled = (!newProject && !directory) || organizer.busy || !el('organizer-agent').value;
}

function showReceipt(receipt) {
  organizer.receipt = receipt;
  el('organizer-draft').hidden = true;
  el('organizer-provider-fields').hidden = true;
  el('organizer-receipt').hidden = false;
  el('organizer-result').textContent = receipt.opened
    ? `已在 ${receipt.surface} 打开「${receipt.title}」。` + (receipt.draftCopied ? ' 草稿已复制，粘贴到 Claude Code 后可编辑再发送。' : '') : '整理稿已保存到项目。';
  el('organizer-note').textContent = receipt.note;
  el('organizer-retry').hidden = receipt.opened;
  organizerMessage(receipt.opened ? '' : receipt.message);
  el('organizer-receipt').scrollIntoView({ block: 'nearest' });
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
    el('organizer-run').disabled = false;
    el('organizer-back').disabled = false;
    el('organizer-retry').disabled = false;
    updateTarget();
  }
}

el('pin').addEventListener('click', () => void toggle(api.pin));
el('fold').addEventListener('click', () => void toggle(api.fold));
el('summary').addEventListener('click', () => void toggle(api.fold, true));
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
el('organizer-back').addEventListener('click', () => {
  organizer = null;
  showOrganizer(false);
});
el('organizer-provider').addEventListener('change', setProviderNote);
el('organizer-run').addEventListener('click', () => void withOrganizerAction(
  session => api.organizeIdea(el('organizer-provider').value, session.source),
  draft => {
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
  },
  'DeepSeek 正在整理…'
));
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
setInterval(refreshVisibleBoard, 2500);
