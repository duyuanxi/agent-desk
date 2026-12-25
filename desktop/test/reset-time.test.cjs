const test = require('node:test');
const assert = require('node:assert/strict');
const { resetTime } = require('../src/reset-time.js');
const { providers, quotaService } = require('../src/quotas.cjs');

test('quota reset uses local time, including midnight, and rounds minutes up', () => {
  const now = new Date(2026, 11, 31, 20, 8).getTime();
  assert.deepEqual(resetTime(now + 7201000, now), {
    at: '今天 22:08', countdown: '还有 2 小时 1 分钟'
  });
  assert.deepEqual(resetTime(now + 5 * 3600000, now), {
    at: '明天 01:08', countdown: '还有 5 小时'
  });
  assert.equal(resetTime(new Date(2027, 0, 3, 14, 0).getTime(), now).at, '1月3日 14:00');
  assert.equal(resetTime(now + 1000, now).countdown, '不到 1 分钟');
  assert.equal(resetTime(now, now).countdown, '已到时间，待刷新');
  for (const value of [null, undefined, NaN, 0, Infinity, 1e18]) assert.equal(resetTime(value), null);
});

test('reset triggers one check for just that provider and respects manual mode', async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start });
  const [first, second] = providers.filter(p => p.offline);
  const prefs = { disabledProviders: providers.filter(p => p !== first && p !== second).map(p => p.id) };
  const firstQuery = t.mock.method(first, 'query', () => ({
    groups: [{ windows: [{ resetAt: start + 10000 }, { resetAt: start + 60000 }] }]
  }));
  const secondQuery = t.mock.method(second, 'query', () => ({ groups: [] }));
  const service = quotaService('', () => prefs, () => {}, () => {});
  await service.refresh();
  t.mock.timers.tick(11000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(firstQuery.mock.callCount(), 2);
  assert.equal(secondQuery.mock.callCount(), 1);
  prefs.refreshMinutes = 0;
  service.applyPreferences();
  t.mock.timers.tick(60000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(firstQuery.mock.callCount(), 2);
});
