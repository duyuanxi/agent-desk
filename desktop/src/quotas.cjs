const { mkdir } = require('node:fs/promises');
const path = require('node:path');
const { stripVTControlCharacters } = require('node:util');
const { findCli, runCli, jsonObjects, rpcSession, connected, percent } = require('./cli.cjs');
const { readAgy, readGrok, readKimi, readMinimax } = require('./provider-quotas.cjs');
const { version } = require('../package.json');
const { readDeepSeek } = require('./deepseek.cjs');
const { localUsage } = require('./local-usage.cjs');

const providers = [
  { id: 'workbuddy', name: 'WorkBuddy', short: 'WB', offline: true, query: localUsage('workbuddy') },
  { id: 'codebuddy', name: 'CodeBuddy', short: 'CB', offline: true, query: localUsage('codebuddy') },
  { id: 'qoder', name: 'Qoder / Qoder CN', short: 'Qo', offline: true, query: localUsage('qoder') },
  { id: 'trae', name: 'TRAE CLI', short: 'Tr', offline: true, query: localUsage('trae') },
  { id: 'commandcode', name: 'Command Code', short: 'Cmd', offline: true, query: localUsage('commandcode') },
  { id: 'codex', name: 'Codex', short: 'Cx', file: 'codex', query: readCodex },
  { id: 'deepseek', name: 'DeepSeek', short: 'DS', query: readDeepSeek },
  { id: 'claude', name: 'Claude Code', short: 'CC', file: 'claude', query: readClaude },
  { id: 'antigravity', name: 'Antigravity', short: 'Ag', file: 'agy', query: readAgy },
  { id: 'grok', name: 'Grok', short: 'Gr', file: 'grok', query: readGrok },
  { id: 'kimi', name: 'Kimi Code', short: 'Ki', file: 'kimi', query: readKimi },
  { id: 'minimax', name: 'MiniMax', short: 'MM', file: 'mmx', query: readMinimax }
];

function durationLabel(minutes, slot) {
  if (!Number.isFinite(minutes) || minutes <= 0) return slot === 'primary' ? '主要额度' : '次要额度';
  if (minutes === 10080) return '每周额度';
  if (minutes % 1440 === 0) return `${minutes / 1440} 天额度`;
  if (minutes % 60 === 0) return `${minutes / 60} 小时额度`;
  return `${minutes} 分钟额度`;
}

function percentLeft(used) {
  return percent(100 - used);
}

function codexGroups(result) {
  const buckets = Object.entries(result?.rateLimitsByLimitId ?? {});
  const primary = result?.rateLimits;
  if (buckets.length === 0 && primary) buckets.push([primary.limitId, primary]);

  const groups = buckets.flatMap(([id, bucket]) => {
    const windows = ['primary', 'secondary'].flatMap(slot => {
      const current = bucket?.[slot];
      if (!Number.isFinite(current?.usedPercent)) return [];
      return [{
        label: durationLabel(current.windowDurationMins, slot),
        remaining: percentLeft(current.usedPercent),
        resetAt: Number.isFinite(current.resetsAt) ? current.resetsAt * 1000 : null
      }];
    });
    return windows.length ? [{ label: buckets.length > 1 ? (bucket.limitName || id) : null, windows }] : [];
  });
  if (groups.length === 0 && buckets.length && primary && primary !== buckets[0][1]) {
    return codexGroups({ rateLimits: primary });
  }
  return groups;
}

async function readCodex(executable, cwd) {
  let signedIn = false;
  try {
    return await rpcSession(executable, ['app-server', '--stdio'], cwd, async rpc => {
      const init = await rpc.request('initialize', {
        clientInfo: { name: 'agent_desk_widget', title: 'Agent Desk', version }, capabilities: null
      });
      if (init.error) return null;
      rpc.notify('initialized');
      const auth = await rpc.request('account/read', { refreshToken: false });
      if (!auth.result?.account || auth.error) return null;
      signedIn = true;
      const limits = await rpc.request('account/rateLimits/read', { excludeResetCreditDetails: true });
      const groups = codexGroups(limits.result);
      return groups.length ? connected(groups) : connected([], limits.error
        ? 'Codex 额度暂时无法查询。' : 'Codex CLI 未返回订阅额度。');
    });
  } catch {
    return signedIn ? connected([], 'Codex 额度暂时无法查询。') : null;
  }
}

// Accept the inline and multiline /usage panel formats documented in VibeBar's fixtures.
function claudeGroups(text) {
  const windows = [];
  let current = null;
  for (const line of stripVTControlCharacters(text).split(/\r?\n/)) {
    const value = line.trim();
    if (/^(Extra usage\b|What's contributing to your usage\?)/i.test(value)) break;
    const session = value.match(/^Current session(?:\s*\([^)]*\))?(?:\s*:\s*(.*))?$/i);
    const week = value.match(/^Current week(?:\s*\(([^)]+)\))?(?:\s*:\s*(.*))?$/i);
    let fields = value;
    if (session || week) {
      const scope = week?.[1];
      const label = session ? '当前会话' : (!scope || scope === 'all models' ? '每周 · 全部模型' : `每周 · ${scope}`);
      current = { label, remaining: null, resetLabel: null };
      windows.push(current);
      fields = session ? (session[1] || '') : (week[2] || '');
    }
    if (!current) continue;
    const percentage = fields.match(/(\d+(?:\.\d+)?)\s*%\s*(used|left|remaining)\b/i);
    if (percentage && current.remaining === null) {
      current.remaining = percentage[2].toLowerCase() === 'used'
        ? percentLeft(Number(percentage[1])) : Math.min(100, Number(percentage[1]));
    }
    const reset = fields.match(/\bresets?\s+(.+)$/i);
    if (reset) current.resetLabel = reset[1].trim();
  }
  const known = windows.filter(window => window.remaining !== null);
  return known.length ? [{ label: null, windows: known }] : [];
}

async function readClaude(executable, cwd) {
  const status = await runCli(executable, ['auth', 'status', '--json'], cwd, 10000);
  const auth = jsonObjects(status.stdout).find(value => typeof value?.loggedIn === 'boolean');
  if (!auth?.loggedIn) return null;
  if (auth.authMethod === 'api_key') return connected([], 'Claude Code 当前使用 API Key，未返回订阅额度。');

  const args = ['-p', '/usage', '--output-format', 'json', '--no-session-persistence',
    '--strict-mcp-config', '--setting-sources', '', '--tools', ''];
  const output = await runCli(executable, args, cwd);
  const response = jsonObjects(output.stdout).find(value => value?.local_command === 'usage');
  if (!response || response.is_error || typeof response.result !== 'string') {
    return connected([], 'Claude Code 额度暂时无法查询。');
  }
  const groups = claudeGroups(response.result);
  return groups.length ? connected(groups) : connected([], 'Claude Code 当前登录方式未返回订阅额度。');
}

function quotaService(cwd, loadSettings, updateSettings, publish, readCredits) {
  const states = new Map();
  const inFlight = new Map();
  const resetTimers = new Map();
  let lastRefresh = 0;
  let refreshTask;
  const enabled = id => !loadSettings().disabledProviders?.includes(id);
  const list = () => ({
    items: providers.flatMap(({ id }) => enabled(id) && states.has(id) ? [states.get(id)] : []),
    checking: Boolean(refreshTask) || inFlight.size > 0
  });

  function scheduleReset(provider) {
    const id = provider.id;
    clearTimeout(resetTimers.get(id));
    resetTimers.delete(id);
    const snapshot = states.get(id)?.snapshot;
    if (!snapshot || loadSettings().refreshMinutes === 0) return;
    const now = Date.now();
    const next = Math.min(...snapshot.groups.flatMap(group => group.windows)
      .map(window => window.resetAt).filter(at => Number.isFinite(at) && at > now));
    // A regular check will replace the timer for more distant resets.
    if (next - now > 24 * 3600000) return;
    const timer = setTimeout(async () => {
      await refreshTask?.catch(() => {});
      if (resetTimers.get(id) !== timer || loadSettings().refreshMinutes === 0) return;
      resetTimers.delete(id);
      await refreshOne(provider)?.catch(() => {});
    }, next - now + 1000);
    resetTimers.set(id, timer);
  }

  function refreshOne(provider) {
    if (!enabled(provider.id)) return;
    if (inFlight.has(provider.id)) return inFlight.get(provider.id);
    const attempt = Promise.resolve().then(async () => {
      const settings = loadSettings();
      const selected = settings.cliPaths?.[provider.id];
      let executable;
      let result;
      try {
        if (!provider.file) {
          result = await provider.query();
          if (provider.id === 'workbuddy' && readCredits && settings.workBuddyConnected) {
            const credits = await readCredits().catch(() => null);
            result = { groups: [], ...result, credits,
              message: credits === null ? '积分未读取，请检查网络或重新连接官方套餐页。' : null };
          }
        } else {
          const sandbox = path.join(cwd, provider.id);
          await mkdir(sandbox, { recursive: true });
          executable = await findCli(provider.file, selected, settings.discoveredCliPaths?.[provider.id], sandbox);
          result = await provider.query(executable, sandbox);
        }
      } catch {
        // Only a fresh positive authentication or quota response may create a card.
      }
      const previous = states.get(provider.id)?.snapshot;
      const snapshot = result?.groups.length || result?.balances?.length || result?.usage || Number.isFinite(result?.credits)
        ? { groups: result.groups, balances: result.balances, credits: result.credits, usage: result.usage, checkedAt: Date.now() } : null;
      if (result && enabled(provider.id)) {
        const stale = provider.id !== 'workbuddy' && !snapshot && previous && Date.now() - previous.checkedAt < 3600000;
        states.set(provider.id, { id: provider.id, name: provider.name, short: provider.short,
          status: snapshot ? 'live' : stale ? 'stale' : 'unavailable',
          snapshot: snapshot || (stale ? previous : null), message: result.message });
      } else {
        states.delete(provider.id);
      }
      if (executable && !selected && settings.discoveredCliPaths?.[provider.id] !== executable) {
        await updateSettings(current => ({
          discoveredCliPaths: { ...current.discoveredCliPaths, [provider.id]: executable }
        }));
      }
    }).finally(() => {
      inFlight.delete(provider.id);
      scheduleReset(provider);
      publish(list());
    });
    inFlight.set(provider.id, attempt);
    publish(list());
    return attempt;
  }

  function refresh() {
    if (refreshTask) return refreshTask;
    lastRefresh = Date.now();
    refreshTask = Promise.resolve().then(async () => {
      const local = Promise.allSettled(providers.filter(item => !item.file).map(refreshOne));
      // Only one CLI probe at a time. Local readers can run alongside it.
      for (const provider of providers.filter(item => item.file)) {
        await refreshOne(provider)?.catch(() => {});
      }
      await local;
    }).finally(() => {
      refreshTask = null;
      publish(list());
    });
    return refreshTask;
  }

  return {
    list,
    refresh,
    async connectedWorkBuddy(credits) {
      const provider = providers.find(p => p.id === 'workbuddy');
      await inFlight.get(provider.id)?.catch(() => {});
      if (!enabled(provider.id)) return;
      const previous = states.get(provider.id)?.snapshot;
      if (credits === null && !previous?.usage) {
        states.delete(provider.id);
        publish(list());
        return;
      }
      states.set(provider.id, { id: provider.id, name: provider.name, short: provider.short,
        status: 'live', snapshot: { groups: [], ...previous, credits, checkedAt: Date.now() } });
      publish(list());
    },
    applyPreferences() {
      for (const id of states.keys()) if (!enabled(id)) states.delete(id);
      for (const provider of providers) scheduleReset(provider);
      publish(list());
    },
    refreshIfOlder: interval => Date.now() - lastRefresh >= interval ? refresh() : null,
    async changeCli(id, file) {
      const provider = providers.find(entry => entry.id === id);
      if (!provider) throw new Error('额度来源无效');
      await refreshTask?.catch(() => {});
      await inFlight.get(id)?.catch(() => {});
      await updateSettings(current => ({ cliPaths: { ...current.cliPaths, [id]: file } }));
      states.delete(id);
      return refreshOne(provider);
    }
  };
}

module.exports = { providers, quotaService, codexGroups, claudeGroups };
