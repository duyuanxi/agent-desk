const assert = require('node:assert/strict');
const { test } = require('node:test');
const { agyGroups, grokGroups, minimaxGroups } = require('../src/provider-quotas.cjs');
const { agyScreen, kimiScreen } = require('../src/terminal-quota.cjs');

test('Antigravity supports JSON and terminal quota output', () => {
  const data = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [{
    name: 'Gemini Models',
    buckets: [
      { window: 'weekly', remaining_fraction: 0.62, reset_time: '2026-12-18T10:00:00Z' },
      { window: '5h', remaining_fraction: 0, reset_time: '1970-01-01T00:00:00Z' }
    ]
  }] } } };
  const result = agyGroups(data);
  assert.equal(result[0].windows[0].remaining, 62);
  assert.deepEqual(result[0].windows[1], { label: '5 小时额度', remaining: 0, resetAt: null });
  const terminal = agyScreen('Models & Quota\nGEMINI MODELS\nWeekly Limit Remaining\n87%\nRefreshes in 2d\nFive Hour Limit Remaining\n10%\nWithin each group,');
  assert.deepEqual(terminal.groups[0].windows[0], { label: '每周额度', remaining: 87, resetLabel: '2d' });
  assert.deepEqual(agyGroups({ status: 'ERROR' }), []);
});

test('Grok does not assume a missing percentage without a valid subscription period', () => {
  assert.deepEqual(grokGroups({ config: {} }), []);
  const currentPeriod = { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-12-11T00:00:00Z', end: '2026-12-18T00:00:00Z' };
  const group = grokGroups({ config: { currentPeriod } })[0];
  assert.equal(group.windows[0].remaining, 100);
  assert.equal(group.windows[0].resetAt, Date.parse(currentPeriod.end));
  assert.equal(grokGroups({ config: { currentPeriod, creditUsagePercent: 19 } })[0].windows[0].remaining, 81);
});

test('MiniMax reads explicit percentages, resets and hides pools without limits', () => {
  const model_remains = [
    { model_name: 'general', current_interval_status: 3, current_weekly_status: 3 },
    { model_name: 'video', current_interval_remaining_percent: 80, remains_time: 1500,
      current_weekly_remaining_percent: 0, weekly_remains_time: 8000 }
  ];
  const [group] = minimaxGroups({ base_resp: { status_code: 0 }, model_remains }, 10000);
  assert.equal(group.label, '视频');
  assert.deepEqual(group.windows, [
    { label: '5 小时额度', remaining: 80, resetAt: 11500 },
    { label: '每周额度', remaining: 0, resetAt: 18000 }
  ]);
});

test('Kimi converts used percentages and preserves a monthly window', () => {
  const panel = '╭   Usage   ───╮\n│ Plan usage │\n│ 5h limit   41% used    resets in 39m │\n│ Monthly limit    50% used   resets in 14d │';
  const windows = kimiScreen(panel).groups[0].windows;
  assert.deepEqual(windows, [
    { label: '5 小时额度', remaining: 59, resetLabel: '39m' },
    { label: '每月额度', remaining: 50, resetLabel: '14d' }
  ]);
  assert.equal(kimiScreen('Welcome to Kimi Code'), null);
});
