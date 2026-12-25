const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCredits } = require('../src/workbuddy.cjs');
const { quotaService, providers } = require('../src/quotas.cjs');

test('WorkBuddy reads available credits including zero, never capacity or placeholder', () => {
  assert.equal(parseCredits('1,234.56 / 2,000'), 1234.56);
  assert.equal(parseCredits('0\n / 200'), 0);
  for (const text of ['— / 300', '', '200', '0 T', '1.2.3 / 500']) assert.equal(parseCredits(text), null);
});

test('WorkBuddy account balance remains separate from local token usage', async t => {
  const prefs = { disabledProviders: providers.filter(p => p.id !== 'workbuddy').map(p => p.id) };
  const wb = providers.find(p => p.id === 'workbuddy');
  t.mock.method(wb, 'query', async () => ({ groups: [], usage: { today: 999 } }));
  let amount = 0;
  const service = quotaService('', () => prefs, () => {}, () => {}, async () => amount);
  const snapshot = () => service.list().items[0].snapshot;
  await service.refresh();
  assert.equal(snapshot().credits, undefined);
  prefs.workBuddyConnected = true;
  await service.refresh();
  assert.equal(snapshot().credits, 0);
  amount = null;
  await service.refresh();
  assert.equal(snapshot().credits, null);
  await service.connectedWorkBuddy(37.8);
  assert.equal(snapshot().credits, 37.8);
  assert.equal(snapshot().usage.today, 999);
});
