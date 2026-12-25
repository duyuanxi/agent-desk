const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, screen, shell, Tray } = require('electron');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { trayId, removePreviousIcon } = require('./windows-tray.cjs');
const { performance } = require('node:perf_hooks');
const { atHotspot, contains, hoverController } = require('./hover.cjs');
const { deskStorage, readJson, writeJson } = require('./storage.cjs');
const { providers, quotaService } = require('./quotas.cjs');
const { publicProviders, organizeIdea } = require('./deepseek.cjs');
const { agentChoices, agentLaunch } = require('./agent-launch.cjs');
const { ideaProjects } = require('./idea-projects.cjs');
const { conversationScanner } = require('./conversation-scan.cjs');
const { mergeProjects } = require('./project-detection.cjs');

const { handoffs } = require('./handoffs.cjs');

const APP_ID = 'local.agentdesk.widget';
app.setName('Agent Desk');
app.setAppUserModelId(APP_ID);

const SIZE = { open: { width: 414, height: 560 }, closed: { width: 144, height: 36 } };
const ROTATION_SECONDS = [0, 3, 5, 10, 15];
const REFRESH_MINUTES = [0, 5, 10, 15, 30, 60];
const PROJECT_SCAN_INTERVAL = 60 * 1000;
const HOVER_INTERVAL = 90;
const TOP_INTERVAL = 350;
const user32 = require('koffi').load('user32.dll');
const setWindowPos = user32.func('int __stdcall SetWindowPos(uintptr_t, intptr_t, int, int, int, int, unsigned int)');
const HWND_TOPMOST = -1;
const SWP_NOSIZE = 1;
const SWP_NOMOVE = 2;
const SWP_NOACTIVATE = 16;
const LOGIN_ARGUMENT = '--agent-desk-at-login';
const QUIT_ARGUMENT = '--agent-desk-quit';
const CONNECT_ARGUMENT = '--agent-desk-connect-workbuddy';
const icon = path.join(__dirname, '..', 'assets', 'desk.ico');
let win;
let tray;
let quitting = false;
let openWidget = () => {};

function destroyTray() {
  if (tray && !tray.isDestroyed()) tray.destroy();
  tray = null;
}

function makeSettings(file, initial) {
  let state = initial;
  let writing = Promise.resolve();
  return {
    get: () => state,
    update(patch) {
      state = { ...state, ...patch(state) };
      const snapshot = state;
      const update = writing.then(() => writeJson(file, snapshot));
      writing = update.catch(() => {});
      return update;
    }
  };
}

function widgetBounds(collapsed, anchor, placement, iconOnly) {
  const hasAnchor = Number.isInteger(anchor?.right) && Number.isInteger(anchor?.top);
  const display = hasAnchor ? screen.getDisplayNearestPoint({ x: anchor.right - 1, y: anchor.top }) : screen.getPrimaryDisplay();
  const area = display.workArea;
  const size = collapsed ? SIZE.closed : SIZE.open;
  const width = Math.min(collapsed && iconOnly ? 36 : size.width, area.width);
  const height = Math.min(size.height, area.height);
  const right = placement === 'custom' && hasAnchor ? anchor.right : area.x + area.width - 12;
  let top = area.y + 12;
  if (placement === 'bottom') top = area.y + area.height - height - 8;
  if (placement === 'custom' && hasAnchor) {
    const bottomHalf = (anchor.top + (anchor.bottom || anchor.top)) / 2 > area.y + area.height / 2;
    top = bottomHalf && anchor.bottom ? anchor.bottom - height : anchor.top;
  }
  return {
    x: Math.min(area.x + area.width - width, Math.max(area.x, right - width)),
    y: Math.min(area.y + area.height - height, Math.max(area.y, top)),
    width,
    height
  };
}

async function start() {
  const root = path.join(process.env.LOCALAPPDATA, 'AgentDesk', 'v1');
  const store = deskStorage(root);
  const stateFile = path.join(app.getPath('userData'), 'widget.json');
  const saved = await readJson(stateFile).catch(() => null);
  const settings = makeSettings(stateFile, saved || {});
  const firstHoverRun = settings.get().hoverEnabled === undefined;
  let hoverEnabled = settings.get().hoverEnabled !== false;
  let collapsed = process.argv.includes(LOGIN_ARGUMENT) || hoverEnabled || settings.get().collapsed === true;
  let pinned = firstHoverRun || settings.get().pinned !== false;
  let moveTimer;
  let dragging = false;
  let compactDrag;
  let compactAnchor;
  let composing = false;
  let placement = saved?.placement || 'bottom';
  let refreshTimer;
  let settingsOpen = false;
  let dialogOpen = false;
  let editMenuOpen = false;
  const hover = hoverController();
  const startup = process.platform === 'win32' && app.isPackaged;
  const startupOptions = { path: process.execPath, args: [LOGIN_ARGUMENT] };

  function broadcast(channel, value) {
    if (win && !win.isDestroyed() && !win.webContents.isLoadingMainFrame()) {
      win.webContents.send(channel, value);
    }
  }

  const alerted = new Set();
  const buddy = require('./workbuddy.cjs').workBuddyWindow(BrowserWindow, credits => {
    prefer({ workBuddyConnected: true });
    rebuildTray();
    void quotas.connectedWorkBuddy(credits);
  });
  app.on('second-instance', (_event, args) => {
    if (args.includes(CONNECT_ARGUMENT)) void buddy.connect();
  });
  const quotas = quotaService(path.join(root, 'cli-work'), settings.get, settings.update, value => {
    broadcast('quota:changed', value);
    if (value.checking || !tray) return;
    const threshold = settings.get().lowQuota;
    const warnings = [];
    for (const item of value.items) {
      if (item.status === 'stale') continue;
      const windows = item.snapshot?.groups.flatMap(group => group.windows) || [];
      const remaining = Math.min(...windows.map(window => window.remaining));
      if (!threshold || remaining > threshold) alerted.delete(item.id);
      else if (!alerted.has(item.id)) {
        warnings.push(item.name + ' 剩余 ' + remaining + '%');
        alerted.add(item.id);
      }
    }
    if (warnings.length) tray.displayBalloon({ title: '额度提醒', content: warnings.join('\n'), noSound: true });
  }, buddy.read);
  const exchange = handoffs(root);
  let synchronizedAt;
  const scanner = conversationScanner(() => {
    const { sources, history, checkedAt, scanning } = scanner.state();
    if (!scanning && checkedAt && checkedAt !== synchronizedAt) {
      synchronizedAt = checkedAt;
      void exchange.sync(sources, history).catch(error => {
        console.error('Agent Desk handoff:', error.code || error.name);
      });
    }
    broadcast('board:changed');
  });

  function projectScanStatus() {
    const { files, errors, checkedAt, scanning } = scanner.state();
    return { files, errors, checkedAt, scanning };
  }

  async function board() {
    const local = await store.board();
    const { sources } = scanner.state();
    return { ...local, projects: mergeProjects(local.projects, sources), conversation: projectScanStatus() };
  }

  const agents = agentLaunch(settings.get, url => shell.openExternal(url), text => clipboard.writeText(text));
  let projectRoot;
  try {
    projectRoot = app.getPath('documents');
  } catch {
    // Windows can have an unavailable or redirected Documents folder.
    projectRoot = app.getPath('home');
  }
  const ideas = ideaProjects({ board, planNewProject: store.planNewProject, assignTask: store.assignTask }, agents, path.join(projectRoot, 'Agent Desk Projects'));

  function prefer(patch) {
    settings.update(() => patch).catch(error => console.error('Widget preferences:', error.code || error.name));
  }

  function state() {
    const { rotation = 5, iconOnly = false, rotateUsage = false } = settings.get();
    return { collapsed, pinned, hoverEnabled, rotation, iconOnly, rotateUsage };
  }

  function anchor() {
    const { x, y, width, height } = win.getBounds();
    return { right: x + width, top: y, bottom: y + height };
  }

  function place(widgetAnchor) {
    dragging = false;
    clearTimeout(moveTimer);
    win.setBounds(widgetBounds(collapsed, widgetAnchor, placement, settings.get().iconOnly));
  }

  function setCollapsed(value, manual = false) {
    if (collapsed !== value) {
      if (collapsed) compactAnchor = anchor();
      const current = value && compactAnchor ? compactAnchor : anchor();
      collapsed = value;
      place(current);
      if (manual) prefer({ collapsed, anchor: compactAnchor || anchor() });
      broadcast('widget:changed', state());
      if (!collapsed && settings.get().refreshMinutes !== 0) void quotas.refreshIfOlder(60000);
    }
    if (manual) hover.reset(value);
    return state();
  }

  function keepOnTop() {
    if (!pinned || dialogOpen || editMenuOpen || !win.isVisible()) return;
    if (!win.isAlwaysOnTop()) win.setAlwaysOnTop(true, 'screen-saver');
    const handle = win.getNativeWindowHandle();
    const hwnd = handle.length === 8 ? handle.readBigUInt64LE() : handle.readUInt32LE();
    // Fullscreen transitions can reorder topmost windows even while Electron reports pinned.
    if (!setWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE)) {
      win.moveTop();
    }
  }

  function show() {
    if (!win || win.isDestroyed()) return;
    setCollapsed(false, true);
    win.show();
    win.focus();
    keepOnTop();
  }

  function hide() {
    composing = false;
    hover.reset();
    win.hide();
  }

  function pollPointer() {
    if (!hoverEnabled || !win.isVisible() || compactDrag || dragging || editMenuOpen) return;
    const cursor = screen.getCursorScreenPoint();
    const bounds = win.getBounds();
    const width = Math.min(SIZE.closed.width, bounds.width);
    const folded = { ...bounds, x: bounds.x + bounds.width - width, width, height: Math.min(SIZE.closed.height, bounds.height) };
    const inside = contains(bounds, cursor) || (placement === 'top'
      && atHotspot(folded, screen.getDisplayMatching(bounds).bounds, cursor));
    const change = hover.sample({ now: performance.now(), collapsed, inside, paused: composing || dialogOpen || settingsOpen });
    if (!change) return;
    setCollapsed(change === 'close');
    if (change === 'open') keepOnTop();
  }

  function launchesAtLogin() {
    return startup && app.getLoginItemSettings(startupOptions).launchItems.some(
      item => item.name === APP_ID && item.scope === 'user' && item.enabled
    );
  }

  function setLaunchAtLogin(enabled) {
    if (!startup) return;
    app.setLoginItemSettings({ ...startupOptions, name: APP_ID, openAtLogin: enabled, enabled });
    if (launchesAtLogin() === enabled) prefer({ startupConfigured: true });
  }

  async function chooseCli(id) {
    const provider = providers.find(item => item.id === id);
    if (!provider) throw new Error('额度来源无效');
    dialogOpen = true;
    let result;
    try {
      result = await dialog.showOpenDialog(win, {
        title: `选择 ${provider.name} CLI 程序`,
        properties: ['openFile'],
        filters: [{ name: 'Windows CLI 程序', extensions: ['exe', 'cmd'] }]
      });
    } finally {
      dialogOpen = false;
      hover.reset();
    }
    if (!result.canceled && result.filePaths.length) await quotas.changeCli(id, result.filePaths[0]);
    return quotas.list();
  }

  function rebuildTray() {
    if (!tray) return;
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开工作台', click: show },
      { label: '设置', click: () => {
        show();
        broadcast('settings:open');
      } },
      { label: '立即扫描', click: () => void quotas.refresh() },
      { label: '连接 WorkBuddy 积分', click: () => void buddy.connect() },
      { label: '断开 WorkBuddy 积分', visible: !!settings.get().workBuddyConnected, click: async () => {
        prefer({ workBuddyConnected: false });
        await buddy.disconnect();
        await quotas.connectedWorkBuddy(null);
        rebuildTray();
      } },
      { label: '隐藏到托盘', click: hide },
      { label: '窗口置顶', type: 'checkbox', checked: pinned, click: togglePinned },
      { label: '悬停自动展开', type: 'checkbox', checked: hoverEnabled, click: () => {
        hoverEnabled = !hoverEnabled;
        hover.reset();
        prefer({ hoverEnabled, collapsed });
        rebuildTray();
        broadcast('widget:changed', state());
      } },
      { label: '登录时启动', type: 'checkbox', enabled: startup, checked: launchesAtLogin(), click: () => {
        setLaunchAtLogin(!launchesAtLogin());
        rebuildTray();
      } },
      { label: '指定 CLI 路径', submenu: providers.filter(provider => provider.file).map(provider => ({
        label: provider.name,
        click: () => {
          show();
          void chooseCli(provider.id).catch(() => dialog.showErrorBox('Agent Desk', '无法设置额度来源。'));
        }
      })) },
      { type: 'separator' },
      { label: '退出工作台', click: () => app.quit() }
    ]));
  }

  function togglePinned() {
    pinned = !pinned;
    if (pinned) win.setAlwaysOnTop(true, 'screen-saver');
    else win.setAlwaysOnTop(false);
    keepOnTop();
    prefer({ pinned });
    rebuildTray();
    broadcast('widget:changed', state());
    return state();
  }

  win = new BrowserWindow({
    ...widgetBounds(collapsed, settings.get().anchor, placement, settings.get().iconOnly),
    show: false, title: 'Agent Desk · 桌面工作台', icon,
    frame: false, transparent: true, resizable: false, maximizable: false, minimizable: false,
    skipTaskbar: true, alwaysOnTop: pinned, backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true }
  });
  if (pinned) win.setAlwaysOnTop(true, 'screen-saver');
  openWidget = show;
  win.setMenu(null);
  win.webContents.on('context-menu', (event, params) => {
    if (!params.isEditable && !params.selectionText) return;
    event.preventDefault();
    const menu = Menu.buildFromTemplate(require('./edit-menu.cjs')(win.webContents, params));
    editMenuOpen = true;
    menu.popup({ window: win, callback: () => {
      editMenuOpen = false;
      hover.reset();
    } });
  });
  win.once('session-end', destroyTray);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.on('close', event => {
    if (!quitting) {
      event.preventDefault();
      hide();
    }
  });
  win.on('will-move', () => { dragging = true; compactAnchor = null; });
  win.on('move', () => {
    if (!dragging) return;
    clearTimeout(moveTimer);
    moveTimer = setTimeout(() => {
      dragging = false;
      placement = 'custom';
      prefer({ placement, anchor: anchor() });
    }, 250);
  });
  win.on('blur', () => {
    composing = false;
    keepOnTop();
  });
  win.once('ready-to-show', () => {
    win.showInactive();
    keepOnTop();
  });
  screen.on('display-removed', () => place(anchor()));
  screen.on('display-metrics-changed', () => place(anchor()));

  const guid = trayId(process.execPath, app.getPath('userData'));
  try {
    removePreviousIcon(guid);
  } catch (error) {
    console.warn('无法清理上次的托盘图标', error.message);
  }
  tray = new Tray(icon, guid);
  tray.setToolTip('Agent Desk · 桌面工作台');
  tray.on('click', () => win.isVisible() ? hide() : show());
  if (firstHoverRun) prefer({ hoverEnabled, pinned });
  if (startup && settings.get().startupConfigured !== true) setLaunchAtLogin(true);
  rebuildTray();

  function handle(channel, action) {
    ipcMain.handle(channel, (event, ...args) => {
      if (event.sender !== win.webContents || event.senderFrame?.parent) throw new Error('无效的窗口请求');
      return action(...args);
    });
  }

  function scheduleRefresh() {
    clearInterval(refreshTimer);
    const minutes = settings.get().refreshMinutes ?? 10;
    if (minutes) refreshTimer = setInterval(() => void quotas.refresh(), minutes * 60000);
  }

  handle('settings:read', () => {
    const { disabledProviders = [], refreshMinutes = 10, lowQuota = 0 } = settings.get();
    return { ...state(), placement, refreshMinutes, lowQuota, disabledProviders,
      providers: providers.map(({ id, name, offline }) => ({ id, name, offline })) };
  });
  handle('settings:active', active => {
    settingsOpen = active === true;
    hover.reset();
  });
  handle('settings:save', async input => {
    const { rotation, refreshMinutes, iconOnly, rotateUsage, lowQuota, disabledProviders } = input;
    if (!ROTATION_SECONDS.includes(rotation) || !REFRESH_MINUTES.includes(refreshMinutes)
        || !['top', 'bottom', 'custom'].includes(input.placement) || ![0, 5, 10, 20].includes(lowQuota)
        || !Array.isArray(disabledProviders) || !disabledProviders.every(id => providers.some(p => p.id === id))) {
      throw new Error('设置项无效。');
    }
    const previous = settings.get();
    const changed = JSON.stringify(previous.disabledProviders || []) !== JSON.stringify(disabledProviders);
    const position = anchor();
    await settings.update(() => ({ rotation, refreshMinutes, iconOnly: !!iconOnly, rotateUsage: !!rotateUsage,
      lowQuota, placement: input.placement, disabledProviders, anchor: position }));
    placement = input.placement;
    compactAnchor = null;
    place(position);
    scheduleRefresh();
    broadcast('widget:changed', state());
    if (changed || previous.refreshMinutes !== refreshMinutes) quotas.applyPreferences();
    if (refreshMinutes && (changed || previous.refreshMinutes === 0)) void quotas.refresh();
    return state();
  });
  let analytics;
  handle('settings:analytics', async () => {
    if (analytics) return 'VibeBar 已在运行，可从托盘打开。';
    const file = path.join(root, '..', 'tools', 'VibeBar', 'vibebar.exe');
    await new Promise((resolve, reject) => {
      analytics = spawn(file, [], { cwd: path.dirname(file), detached: true, stdio: 'ignore' });
      analytics.once('error', () => {
        analytics = null;
        reject(new Error('无法打开本机 VibeBar 分析工具。'));
      });
      analytics.once('exit', () => { analytics = null; });
      analytics.once('spawn', () => {
        analytics.unref();
        resolve();
      });
    });
    return '已启动 VibeBar';
  });
  handle('widget:state', state);
  handle('widget:fold', () => setCollapsed(!collapsed, true));
  handle('widget:move-compact', (phase, x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (phase === 'start' && collapsed) {
      hover.reset();
      compactDrag = { x, y, bounds: win.getBounds(), moved: false };
      return;
    }
    if (!compactDrag) return;
    const drag = compactDrag;
    const dx = Math.round(x - drag.x);
    const dy = Math.round(y - drag.y);
    if (phase !== 'cancel' && (drag.moved || Math.hypot(dx, dy) >= 4)) {
      drag.moved = true;
      win.setPosition(drag.bounds.x + dx, drag.bounds.y + dy);
    }
    if (phase === 'move') return;
    compactDrag = null;
    hover.reset(true);
    if (drag.moved) {
      placement = 'custom';
      place(anchor());
      compactAnchor = anchor();
      prefer({ placement, anchor: compactAnchor });
    }
    return phase === 'end' && !drag.moved && collapsed;
  });
  handle('widget:composing', isComposing => {
    composing = isComposing === true && win.isFocused();
  });
  handle('widget:pin', togglePinned);
  handle('widget:hide', hide);
  handle('board:read', board);
  handle('handoff:list', () => scanner.state().history.slice().sort((a, b) => b.at - a.at)
    .map(({ agent, directory, sessionId, at }) => ({ agent, directory, sessionId, at })));
  handle('handoff:read', (agent, sessionId) => {
    const source = scanner.state().history.find(item => item.agent === agent && item.sessionId === sessionId);
    return source ? exchange.read(source.directory) : [];
  });
  handle('handoff:summarize', async (agent, sessionId) => {
    const source = scanner.state().history.find(item => item.agent === agent && item.sessionId === sessionId);
    if (!source) throw new Error('没有找到选中的本机对话。');
    return exchange.summarize(source, excerpt => {
      const provider = publicProviders()[0];
      if (!provider) throw new Error('没有找到 CC Switch 中可用的 DeepSeek 配置。');
      return organizeIdea(provider.id, excerpt, { handoff: true });
    });
  });
  handle('projects:refresh', async () => {
    await scanner.refresh();
    return projectScanStatus();
  });
  handle('projects:open-conversation', (agent, sessionId) => {
    const source = scanner.state().sources.find(item => item.agent === agent && item.sessionId === sessionId);
    if (!source) throw new Error('找不到这条待办的来源对话，请刷新项目后重试。');
    return agents.resume(source);
  });
  handle('idea:save', store.saveIdea);
  handle('idea:move', store.moveIdea);
  const models = require('./idea-models.cjs').ideaModels(settings.get, app.getPath('temp'), (id, names) => {
    const catalog = settings.get().deepSeekCatalog || {};
    if (JSON.stringify(catalog[id]) !== JSON.stringify(names)) prefer({ deepSeekCatalog: { ...catalog, [id]: names } });
  });
  handle('idea:organizer', async () => ({
    providers: await models.list(), projects: await ideas.list(), agents: agentChoices
  }));
  handle('idea:warm-models', async () => { await models.list(); });
  handle('idea:organize', models.run);
  handle('idea:client', (id, source) => agents.sendDraft(id,
    require('./idea-models.cjs').instruction + require('./deepseek.cjs').text(source, 8000, '想法')));
  handle('idea:import-result', value => {
    try {
      return require('./deepseek.cjs').validateDraft(JSON.parse(value.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')));
    } catch { throw new Error('请粘贴客户端返回的完整 JSON，包含 title、brief 和 steps。'); }
  });
  handle('idea:directory', async mode => {
    if (mode !== 'new' && mode !== 'existing') throw new Error('项目类型无效。');
    dialogOpen = true;
    try {
      const result = await dialog.showOpenDialog(win, {
        title: mode === 'new' ? '选择新项目的上级文件夹' : '选择现有项目文件夹',
        properties: ['openDirectory']
      });
      return result.canceled ? null : result.filePaths[0] || null;
    } finally {
      dialogOpen = false;
      hover.reset();
    }
  });
  handle('idea:launch', ideas.prepare);
  handle('idea:reopen', ideas.open);
  handle('skill:copy', () => clipboard.writeText('请使用 agent-desk Skill，同步当前项目、已确认的进展和最多三项待办，更新每项的实际状态。'));
  handle('quota:read', quotas.list);
  handle('workbuddy:connect', () => { void buddy.connect(); });
  handle('quota:refresh', async () => {
    await quotas.refresh();
    return quotas.list();
  });

  await win.loadFile(path.join(__dirname, 'index.html'));
  if (process.argv.includes(CONNECT_ARGUMENT)) void buddy.connect();
  scheduleRefresh();
  const scanTimer = setInterval(() => void scanner.refresh(), PROJECT_SCAN_INTERVAL);
  const hoverTimer = setInterval(pollPointer, HOVER_INTERVAL);
  const topTimer = setInterval(keepOnTop, TOP_INTERVAL);
  app.once('will-quit', () => {
    clearTimeout(moveTimer);
    clearInterval(refreshTimer);
    clearInterval(scanTimer);
    clearInterval(hoverTimer);
    clearInterval(topTimer);
    void scanner.close();
  });
  if (settings.get().refreshMinutes !== 0) void quotas.refresh();
  void scanner.refresh();
}

if (!app.requestSingleInstanceLock() || process.argv.includes(QUIT_ARGUMENT)) {
  app.quit();
} else {
  app.on('second-instance', (_event, commandLine) => {
    if (commandLine.includes(QUIT_ARGUMENT)) return app.quit();
    if (!commandLine.includes(LOGIN_ARGUMENT) && !commandLine.includes(CONNECT_ARGUMENT)) openWidget();
  });
  app.on('activate', () => openWidget());
  app.on('before-quit', () => {
    quitting = true;
    destroyTray();
  });
  app.whenReady().then(start).catch(error => {
    dialog.showErrorBox('Agent Desk 无法启动', error.message);
    app.quit();
  });
}
