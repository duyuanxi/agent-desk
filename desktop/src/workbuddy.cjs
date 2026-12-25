const PLAN = 'https://www.codebuddy.cn/profile/plans-usage';

function parseCredits(text) {
  const match = /^\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?\s*\/\s*[\d,]+(?:\.\d+)?\s*$/.exec(text);
  if (!match) return null;
  const value = Number(match[1].replaceAll(',', '') + '.' + (match[2] || '0'));
  return Number.isFinite(value) ? value : null;
}

// Use the displayed available amount, excluding frozen credits. No access to
// WorkBuddy desktop credentials, cookies, request headers or conversation text.
const readTotal = `(() => {
  if (location.origin !== 'https://www.codebuddy.cn' || location.pathname !== '/profile/plans-usage') return '';
  const total = document.querySelector('.buddy-one-credits:not([aria-hidden="true"]) .buddy-one-credits__total');
  return total?.getClientRects().length ? total.innerText : '';
})()`;

function workBuddyWindow(BrowserWindow, onConnected) {
  let current;
  function open(interactive) {
    if (current) {
      if (interactive) current.show();
      return current.result;
    }
    const win = new BrowserWindow({
      width: 1060, height: 760, show: interactive, autoHideMenuBar: true,
      webPreferences: { partition: 'persist:workbuddy-credits', sandbox: true,
        nodeIntegration: false, contextIsolation: true, backgroundThrottling: false }
    });
    const web = win.webContents;
    web.setWindowOpenHandler(() => ({ action: 'deny' }));
    web.session.setPermissionRequestHandler((_wc, _permission, respond) => respond(false));
    let manual = interactive;
    let resolve;
    const result = new Promise(done => { resolve = done; });
    current = { result, close: () => win.destroy(), show() { manual = true; win.show(); win.focus(); } };
    const deadline = Date.now() + 18000;
    let timer;
    win.once('closed', () => {
      clearTimeout(timer);
      current = null;
      resolve(null);
    });
    async function poll() {
      if (win.isDestroyed()) return;
      if (!manual && Date.now() > deadline) return win.destroy();
      const text = await web.executeJavaScriptInIsolatedWorld(1001, [{ code: readTotal }]).catch(() => '');
      if (win.isDestroyed()) return;
      const amount = parseCredits(text);
      if (amount === null) {
        timer = setTimeout(poll, 800);
        return;
      }
      resolve(amount);
      win.destroy();
      if (manual) onConnected(amount);
    }
    timer = setTimeout(poll, 700);
    const timeout = setTimeout(() => { if (!manual && !win.isDestroyed()) win.destroy(); }, 20000);
    win.once('closed', () => clearTimeout(timeout));
    win.loadURL(PLAN).catch(() => { if (!manual && !win.isDestroyed()) win.destroy(); });
    return result;
  }
  return {
    connect: () => open(true),
    read: () => current ? Promise.resolve(null) : open(false),
    async disconnect() {
      current?.close();
      await require('electron').session.fromPartition('persist:workbuddy-credits').clearStorageData();
    }
  };
}

module.exports = { parseCredits, workBuddyWindow };
