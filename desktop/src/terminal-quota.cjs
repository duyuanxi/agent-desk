const { performance } = require('node:perf_hooks');
const { launchSpec, connected, percent } = require('./cli.cjs');

const COLS = 180;
const ROWS = 55;

function captureUsage(executable, cwd, protocol) {
  const { spawn } = require('node-pty');
  const { Terminal } = require('@xterm/headless');
  const spec = launchSpec(executable, [], cwd);
  const terminal = new Terminal({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true });
  let child;
  try {
    child = spawn(spec.executable, spec.options.windowsVerbatimArguments ? spec.args.join(' ') : spec.args, {
      name: 'xterm-256color', cols: COLS, rows: ROWS, cwd,
      env: { ...(spec.options.env || process.env), TERM: 'xterm-256color', ...protocol.env }
    });
  } catch (error) {
    terminal.dispose();
    throw error;
  }

  return new Promise(resolve => {
    let usageAt = null;
    let enterAt = null;
    let confirmedTrust = false;
    let retriedEnter = false;
    let responseAt = null;
    let signedOutAt = null;
    let result = null;
    let bytes = 0;
    let done = false;
    const subscriptions = [];
    const timer = setTimeout(() => finish(result), 24000);
    const tick = setInterval(readScreen, 110);

    function finish(value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(tick);
      for (const sub of subscriptions) sub.dispose();
      try { child.kill(); } catch { /* The CLI may have already exited. */ }
      terminal.dispose();
      resolve(value);
    }

    function screenContents() {
      const buffer = terminal.buffer.active;
      return Array.from({ length: buffer.length }, (_, index) =>
        buffer.getLine(index)?.translateToString(true) || '').join('\n');
    }

    function readScreen() {
      const screen = screenContents();
      const now = performance.now();
      if (protocol.signedOut.test(screen)) {
        signedOutAt ??= now;
        if (now - signedOutAt >= 500) finish(null);
        return;
      }
      signedOutAt = null;
      if (usageAt === null) {
        if (!confirmedTrust && protocol.trustPrompt.test(screen)) {
          // The cwd is the private, empty provider directory created by the quota service.
          confirmedTrust = true;
          child.write('\r');
        } else if (protocol.ready.test(screen)) {
          child.write('/usage');
          usageAt = now;
        }
      } else if (enterAt === null && now - usageAt >= 260) {
        child.write('\r');
        enterAt = now;
      } else if (enterAt !== null) {
        const parsed = protocol.parse(screen);
        if (parsed) {
          result = parsed;
          responseAt ??= now;
          if (now - responseAt >= 650) finish(result);
        } else if (!retriedEnter && now - enterAt >= 4000 && screen.includes('/usage')) {
          retriedEnter = true;
          child.write('\r');
        }
      }
    }

    subscriptions.push(terminal.onData(data => child.write(data)));
    subscriptions.push(child.onData(data => {
      bytes += data.length;
      if (bytes > 1024 * 1024) finish(result);
      else terminal.write(data);
    }));
    subscriptions.push(child.onExit(() => {
      // Flush the terminal parser before reading the final frame.
      if (!done) terminal.write('', () => {
        if (done) return;
        const screen = screenContents();
        if (protocol.signedOut.test(screen)) finish(null);
        else finish(enterAt === null ? result : protocol.parse(screen) || result);
      });
    }));
  });
}

function kimiScreen(screen) {
  if (!/╭\s+Usage\b|\bPlan usage\b/i.test(screen)) return null;
  const labels = [
    [/5h limit|5-hour|5 hour/i, '5 小时额度'],
    [/weekly|7d limit/i, '每周额度'],
    [/monthly|30d limit/i, '每月额度']
  ];
  const lines = screen.split(/\r?\n/);
  const windows = labels.flatMap(([heading, label]) => {
    const line = lines.find(value => heading.test(value) && value.includes('%'));
    const match = line?.match(/(\d+(?:\.\d+)?)\s*%\s*(used|left|remaining|已用|剩余)/i);
    if (!match) return [];
    const used = /^(used|已用)$/i.test(match[2]);
    const reset = line.match(/\bresets?\s+in\s+([0-9a-z\s]+?)(?:\s{2,}|│|$)/i);
    return [{ label, remaining: percent(used ? 100 - Number(match[1]) : Number(match[1])),
      resetLabel: reset?.[1].trim() || null }];
  });
  if (windows.length) return connected([{ label: null, windows }]);
  return null;
}

function agyScreen(screen) {
  const start = screen.lastIndexOf('Models & Quota');
  if (start < 0) return null;
  const quota = screen.slice(start).split('Within each group,')[0];
  const headers = [...quota.matchAll(/^[ \t]*([A-Z][A-Z0-9 &/\-]{2,}\s+MODELS)[ \t]*$/gm)];
  const headings = [['Weekly Limit Remaining', '每周额度'], ['Five Hour Limit Remaining', '5 小时额度']];
  const groups = headers.flatMap((header, index) => {
    const text = quota.slice(header.index + header[0].length, headers[index + 1]?.index);
    const windows = headings.flatMap(([heading, label], slot) => {
      const at = text.indexOf(heading);
      if (at < 0) return [];
      const section = text.slice(at + heading.length).split(headings[1 - slot][0])[0];
      const value = section.match(/(\d+(?:\.\d+)?)%/);
      if (!value) return [];
      const reset = section.match(/Refreshes in\s+([^\r\n│]+)/i);
      return [{ label, remaining: percent(Number(value[1])), resetLabel: reset?.[1].trim() || null }];
    });
    return windows.length ? [{ label: header[1].trim(), windows }] : [];
  });
  return groups.length ? connected(groups) : null;
}

function readKimi(executable, cwd) {
  return captureUsage(executable, cwd, {
    trustPrompt: /trust this folder/i,
    signedOut: /oauth login expired|llm not set|send \/login|run \/login|re-login required|authorization failed|not logged in|please login|authenticate with kimi/i,
    ready: /welcome to kimi code|send \/help|no session yet|thinking:|usage cost|ctrl-c quit/i,
    parse: kimiScreen
  });
}

function readAgyTerminal(executable, cwd) {
  return captureUsage(executable, cwd, {
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    trustPrompt: /Do you trust the contents/,
    signedOut: /not signed in|please sign in|sign in to Antigravity|authentication required/i,
    ready: /\? for shortcuts|Antigravity CLI[\s\S]*────────/,
    parse: agyScreen
  });
}

module.exports = { captureUsage, readKimi, readAgyTerminal, kimiScreen, agyScreen };
