const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, screen, shell, Tray } = require('electron');
const path = require('node:path');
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

const SIZE = { open: { width: 414, height: 560 }, closed: { width: 370, height: 52 } };
const REFRESH_INTERVAL = 10 * 60 * 1000;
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
const icon = path.join(__dirname, '..', 'assets', 'desk.ico');
let win;
let tray;
let quitting = false;
let openWidget = () => {};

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

function widgetBounds(collapsed, anchor, compactWidth = SIZE.closed.width) {
  const hasAnchor = Number.isInteger(anchor?.right) && Number.isInteger(anchor?.top);
  const display = hasAnchor ? screen.getDisplayNearestPoint({ x: anchor.right - 1, y: anchor.top }) : screen.getPrimaryDisplay();
  const area = display.workArea;
  const size = collapsed ? SIZE.closed : SIZE.open;
  const width = Math.min(collapsed ? compactWidth : size.width, area.width);
  const height = Math.min(size.height, area.height);
  const right = hasAnchor ? anchor.right : area.x + area.width - 18;
  const top = hasAnchor ? anchor.top : area.y + 18;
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
  let internalBounds;
  let composing = false;
  let compactWidth = SIZE.closed.width;
  let dialogOpen = false;
  const hover = hoverController();
  const startup = process.platform === 'win32' && app.isPackaged;
  const startupOptions = { path: process.execPath, args: [LOGIN_ARGUMENT] };

  function broadcast(channel, value) {
    if (win && !win.isDestroyed() && !win.webContents.isLoadingMainFrame()) {
      win.webContents.send(channel, value);
    }
  }

  const quotas = quotaService(path.join(root, 'cli-work'), settings.get, settings.update,
    value => broadcast('quota:changed', value));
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
  const ideas = ideaProjects({ board, planNewProject: store.planNewProject }, agents, path.join(projectRoot, 'Agent Desk Projects'));

  function prefer(patch) {
    settings.update(() => patch).catch(error => console.error('Widget preferences:', error.code || error.name));
  }

  function state() {
    return { collapsed, pinned, hoverEnabled };
  }

  function anchor() {
    const { x, y, width } = win.getBounds();
    return { right: x + width, top: y };
  }

  function place(widgetAnchor) {
    internalBounds = widgetBounds(collapsed, widgetAnchor, compactWidth);
    win.setBounds(internalBounds);
  }

  function setCollapsed(value, manual = false) {
    if (collapsed !== value) {
      const current = anchor();
      collapsed = value;
      place(current);
      if (manual) prefer({ collapsed, anchor: anchor() });
      broadcast('widget:changed', state());
      if (!collapsed) void quotas.refreshIfOlder(60000);
    }
    if (manual) hover.reset(value);
    return state();
  }

  function keepOnTop() {
    if (!pinned || dialogOpen || !win.isVisible()) return;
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
    if (!hoverEnabled || !win.isVisible()) return;
    const cursor = screen.getCursorScreenPoint();
    const bounds = win.getBounds();
    const width = Math.min(compactWidth, bounds.width);
    const folded = { ...bounds, x: bounds.x + bounds.width - width, width, height: Math.min(SIZE.closed.height, bounds.height) };
    const inside = contains(bounds, cursor) || atHotspot(folded, screen.getDisplayMatching(bounds).bounds, cursor);
    const change = hover.sample({ now: performance.now(), collapsed, inside, paused: composing || dialogOpen });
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
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开工作台', click: show },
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
    ...widgetBounds(collapsed, settings.get().anchor),
    show: false, title: 'Agent Desk · 桌面工作台', icon,
    frame: false, transparent: true, resizable: false, maximizable: false, minimizable: false,
    skipTaskbar: true, alwaysOnTop: pinned, backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true }
  });
  if (pinned) win.setAlwaysOnTop(true, 'screen-saver');
  openWidget = show;
  win.setMenu(null);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.on('close', event => {
    if (!quitting) {
      event.preventDefault();
      hide();
    }
  });
  win.on('move', () => {
    const bounds = win.getBounds();
    if (internalBounds && bounds.x === internalBounds.x && bounds.y === internalBounds.y) return;
    internalBounds = null;
    clearTimeout(moveTimer);
    moveTimer = setTimeout(() => prefer({ anchor: anchor() }), 250);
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

  tray = new Tray(icon);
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

  handle('widget:width', width => {
    if (!Number.isInteger(width) || width < 220 || width > 4096 || compactWidth === width) return;
    compactWidth = width;
    if (collapsed) place(anchor());
  });
  handle('widget:state', state);
  handle('widget:fold', () => setCollapsed(!collapsed, true));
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
  handle('idea:organizer', async () => ({
    providers: publicProviders(), projects: await ideas.list(), agents: agentChoices
  }));
  handle('idea:organize', (provider, source) => organizeIdea(provider, source));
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
  handle('quota:refresh', async () => {
    await quotas.refresh();
    return quotas.list();
  });

  await win.loadFile(path.join(__dirname, 'index.html'));
  const refreshTimer = setInterval(() => void quotas.refresh(), REFRESH_INTERVAL);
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
    tray.destroy();
  });
  void quotas.refresh();
  void scanner.refresh();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, commandLine) => {
    if (!commandLine.includes(LOGIN_ARGUMENT)) openWidget();
  });
  app.on('activate', () => openWidget());
  app.on('before-quit', () => { quitting = true; });
  app.whenReady().then(start).catch(error => {
    dialog.showErrorBox('Agent Desk 无法启动', error.message);
    app.quit();
  });
}
