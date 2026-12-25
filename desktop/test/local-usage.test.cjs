const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { localUsage } = require('../src/local-usage.cjs');

test('offline providers count usage without inventing a remaining quota', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'desk-local-usage-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const timestamp = Date.now();
  async function write(name, rows) {
    const file = path.join(home, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, rows.map(row => JSON.stringify({ timestamp, ...row })).join('\n'));
  }
  const work = localUsage('workbuddy', home);
  assert.equal(await work(), null);
  const message = { role: 'assistant', providerData: { messageId: 'one',
    usage: { totalTokens: 300, inputTokensDetails: [{ cached_tokens: 40 }] } } };
  await write('.workbuddy/projects/a/session.jsonl', [message, message]);
  assert.deepEqual(await work(), { groups: [], usage: { total: 300, today: 300, cached: 40, requests: 1, last: timestamp } });
  await write('.workbuddy/projects/a/session.jsonl', [{ ...message, providerData: {
    messageId: 'two', usage: { totalTokens: 100 } } }]);
  assert.equal((await work()).usage.total, 100);

  await write('.codebuddy/projects/a/one.jsonl', [{ role: 'assistant', providerData: {
    messageId: 'cb', rawUsage: { prompt_tokens: 90, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 30 } }
  } }]);
  assert.equal((await localUsage('codebuddy', home)()).usage.total, 100);
  const qoder = { type: 'assistant', message: { id: 'q1', usage: {
    input_tokens: 300, output_tokens: 20, cache_read_input_tokens: 40, cache_creation_input_tokens: 10 } } };
  await write('.qoder-cn/projects/c/one.jsonl', [qoder]);
  await write('.qoder/projects/d/two.jsonl', [qoder]);
  assert.equal((await localUsage('qoder', home)()).usage.total, 370);
  const trae = { type: 'event_msg', payload: { type: 'token_count', info: {
    last_token_usage: { total_tokens: 15, cached_input_tokens: 5 } } } };
  await write('.trae/cli/sessions/one.jsonl', [trae]);
  await write('.trae/cli/archived_sessions/one.jsonl', [trae]);
  assert.equal((await localUsage('trae', home)()).usage.total, 15);
  const turn = { message: { role: 'assistant' }, usage: { inputTokens: 25, outputTokens: 15, cacheReadTokens: 12 } };
  await write('.commandcode/projects/a/log.jsonl', [
    { ...turn, id: 'one' }, { ...turn, id: 'rewound', parentId: 'one' }, { ...turn, id: 'two', parentId: 'one' }
  ]);
  assert.equal((await localUsage('commandcode', home)()).usage.total, 80);
});
