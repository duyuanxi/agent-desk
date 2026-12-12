const { runCli, rpcSession, jsonObjects, percent, connected } = require('./cli.cjs');
const { readAgyTerminal, readKimi } = require('./terminal-quota.cjs');
const { version } = require('../package.json');

function agyGroups(result) {
  const groups = result?.command?.data?.groups;
  if (result?.status !== 'SUCCESS' || result.command?.name !== 'usage' || !Array.isArray(groups)) return [];
  const labels = new Map([
    ['weekly', '每周额度'], ['5h', '5 小时额度'], ['5-hour', '5 小时额度'], ['five_hour', '5 小时额度'],
    ['Weekly Limit Remaining', '每周额度'], ['Five Hour Limit Remaining', '5 小时额度']
  ]);
  return groups.flatMap(group => {
    if (typeof group?.name !== 'string' || !Array.isArray(group.buckets)) return [];
    const windows = group.buckets.flatMap(bucket => {
      const label = labels.get(bucket?.window) || labels.get(bucket?.name);
      if (!label || !Number.isFinite(bucket?.remaining_fraction)) return [];
      const reset = Date.parse(bucket.reset_time);
      return [{ label, remaining: percent(bucket.remaining_fraction * 100), resetAt: reset > 0 ? reset : null }];
    });
    return windows.length ? [{ label: group.name, windows }] : [];
  });
}

async function readAgy(executable, cwd) {
  const output = await runCli(executable, ['usage', '--json'], cwd, 10000, { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
  const payload = jsonObjects(output.stdout).find(value => value?.command?.name === 'usage');
  const groups = agyGroups(payload);
  if (groups.length) return connected(groups);
  if (payload?.status === 'SUCCESS' && Array.isArray(payload.command?.data?.groups)) {
    return connected([], 'Antigravity CLI 未返回可用的额度窗口。');
  }
  if (/not signed in|please sign in|not authenticated|unauthenticated|authentication required|not logged in/i
    .test(output.stdout + '\n' + output.stderr)) return null;
  return readAgyTerminal(executable, cwd);
}

function grokGroups(result) {
  const config = result?.config;
  const period = config?.currentPeriod;
  const start = Date.parse(period?.start);
  const end = Date.parse(period?.end);
  if (typeof period?.type !== 'string' || !period.type || !Number.isFinite(start) || !(end > start)) return [];
  // ACP uses proto-JSON, which omits the zero-percent default for a valid period.
  const used = Object.hasOwn(config, 'creditUsagePercent') ? config.creditUsagePercent : 0;
  if (!Number.isFinite(used)) return [];
  const label = period.type === 'USAGE_PERIOD_TYPE_WEEKLY' ? '每周额度' : (end - start === 18000000 ? '5 小时额度' : '周期额度');
  return [{ label: null, windows: [{ label, remaining: percent(100 - used), resetAt: end }] }];
}

function rpcError(packet) {
  const error = packet?.error;
  const strings = [error?.message, error?.data, error?.data?.message, error?.data?.details];
  return strings.filter(value => typeof value === 'string').join(' ');
}

async function readGrok(executable, cwd) {
  let signedIn = false;
  try {
    return await rpcSession(executable, ['agent', '--no-leader', 'stdio'], cwd, async rpc => {
      const initialized = await rpc.request('initialize', {
        protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'agent-desk', version }
      });
      if (!initialized.result || initialized.error) return null;
      if (['xai.api_key', 'api_key'].includes(initialized.result._meta?.defaultAuthMethodId)) {
        return null;
      }
      const auth = await rpc.request('authenticate', { methodId: 'cached_token' });
      if (!auth.result || auth.error) return null;
      signedIn = true;
      const mode = auth.result._meta?.auth_mode || auth.result.meta?.auth_mode;
      if (typeof mode === 'string' && /^(api_key|apikey)$/i.test(mode)) {
        return connected([], 'Grok 当前使用 API Key，未返回订阅额度。');
      }
      const billing = await rpc.request('_x.ai/billing', {});
      const error = rpcError(billing);
      if (/authentication required|not authenticated|not logged in|token expired|invalid token|unauthenticated/i.test(error)) {
        return null;
      }
      const groups = grokGroups(billing.result);
      if (groups.length) return connected(groups);
      return connected([], billing.error && !/no personal team/i.test(error)
        ? 'Grok 额度暂时无法查询。' : 'Grok 当前账户未返回个人订阅额度。');
    }, { versioned: true });
  } catch {
    return signedIn ? connected([], 'Grok 额度暂时无法查询。') : null;
  }
}

function minimaxGroups(payload, now = Date.now()) {
  if (!Array.isArray(payload?.model_remains) || (payload.base_resp && payload.base_resp.status_code !== 0)) return [];
  const keys = [
    ['5 小时额度', 'current_interval_status', 'current_interval_remaining_percent',
      'current_interval_usage_count', 'current_interval_total_count', 'remains_time'],
    ['每周额度', 'current_weekly_status', 'current_weekly_remaining_percent',
      'current_weekly_usage_count', 'current_weekly_total_count', 'weekly_remains_time']
  ];
  return payload.model_remains.flatMap(pool => {
    if (!pool || typeof pool.model_name !== 'string') return [];
    const windows = keys.flatMap(([label, status, remaining, count, total, duration]) => {
      if (pool[status] === 3) return [];
      const value = Number.isFinite(pool[remaining]) ? pool[remaining]
        : (Number.isFinite(pool[count]) && Number.isFinite(pool[total]) && pool[total] > 0
          ? 100 * pool[count] / pool[total] : null);
      if (value === null) return [];
      const durationMs = pool[duration];
      return [{ label, remaining: percent(value),
        resetAt: Number.isFinite(durationMs) && durationMs > 0 ? now + durationMs : null }];
    });
    if (!windows.length) return [];
    const names = { general: '通用', video: '视频' };
    return [{ label: Object.hasOwn(names, pool.model_name) ? names[pool.model_name] : pool.model_name, windows }];
  });
}

function minimaxPayload(value) {
  return Array.isArray(value?.model_remains) || minimaxBalance(value) !== null;
}

function minimaxBalance(payload) {
  for (const value of [payload?.available_amount, payload?.cash_balance]) {
    if (Number.isFinite(value) || (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value))) return value;
  }
  return null;
}

function minimaxResult(payload) {
  const groups = minimaxGroups(payload);
  if (groups.length) return connected(groups);
  const balance = minimaxBalance(payload);
  return connected([], balance !== null ? `账户可用余额 ${balance}` : 'MiniMax 当前账户未返回订阅额度。');
}

async function readMinimax(executable, cwd) {
  const flags = ['--output', 'json', '--quiet', '--non-interactive'];
  const auth = await runCli(executable, ['auth', 'status', ...flags], cwd, 10000);
  if (auth.code === 3) return null;
  const account = jsonObjects(auth.stdout).find(value => value && typeof value === 'object');
  const signedIn = auth.code === 0 && Boolean(account);
  if (signedIn && minimaxPayload(account.usage) &&
      (!account.usage.base_resp || account.usage.base_resp.status_code === 0)) {
    return minimaxResult(account.usage);
  }
  const output = await runCli(executable, ['quota', 'show', ...flags], cwd, 15000);
  if (output.code === 3 || /not authenticated|not logged in|no credentials|unauthorized/i.test(output.stderr)) return null;
  const payload = jsonObjects(output.stdout).find(minimaxPayload);
  if (output.code === 0 && payload && (!payload.base_resp || payload.base_resp.status_code === 0)) {
    return minimaxResult(payload);
  }
  return signedIn ? connected([], 'MiniMax 额度暂时无法查询。') : null;
}

module.exports = { readAgy, readGrok, readKimi, readMinimax, agyGroups, grokGroups, minimaxGroups };
