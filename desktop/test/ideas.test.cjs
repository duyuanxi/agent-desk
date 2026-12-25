const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { publicProviders, organizeIdea, readDeepSeek } = require('../src/deepseek.cjs');
const { folderName, ideaProjects } = require('../src/idea-projects.cjs');
const { deskStorage } = require('../src/storage.cjs');
const { agentLaunch, terminalCommand } = require('../src/agent-launch.cjs');

test('online DeepSeek models are deduplicated, selectable and cached without credentials', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'desk-catalog-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const database = path.join(root, 'cc-switch.db');
  providerFixture(database);
  const { deepSeekModels } = require('../src/deepseek.cjs');
  const cache = {};
  const list = await deepSeekModels(database, async () => ({ ok: true, json: async () => ({
    data: [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-flash' }]
  }) }), cache, (id, names) => { cache[id] = names; });
  assert.equal(list.filter(x => x.model === 'deepseek-v4-pro').length, 1);
  assert.equal(JSON.stringify([cache, list]).includes('fixture-secret'), false);
  const offline = await deepSeekModels(database, async () => ({ ok: false }), cache);
  assert.ok(offline.some(x => x.model === 'deepseek-flash' && x.local));
  let selected;
  await organizeIdea('local-profile', '书单', { database, model: 'deepseek-flash', request: async (_, options) => {
    selected = JSON.parse(options.body).model;
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ title: '书单', brief: '阅读', steps: [] }) } }] }) };
  } });
  assert.equal(selected, 'deepseek-flash');
});

test('web handoff keeps the draft and directory out of the URL', async () => {
  let url, draft;
  const launch = agentLaunch(() => ({}), value => { url = value; }, value => { draft = value; });
  const entry = await launch.prepare('deepseek', true);
  const result = await launch.open({ ...entry, created: true, directory: 'private-folder', content: 'private-draft' });
  assert.equal(url, 'https://chat.deepseek.com/');
  assert.ok(draft.includes('private-folder') && draft.includes('private-draft'));
  assert.equal(result.draftCopied, true);
});

function providerFixture(filename) {
  const db = new DatabaseSync(filename);
  try {
    db.exec('CREATE TABLE providers (id TEXT, name TEXT, app_type TEXT, is_current INT, settings_config TEXT, meta TEXT)');
    const insert = db.prepare('INSERT INTO providers VALUES (?, ?, ?, ?, ?, ?)');
    for (const [id, base] of [['local-profile', 'https://api.deepseek.com'], ['other-origin', 'https://example.org']]) {
      const config = `model_provider = "test"\nmodel = "deepseek-v4-pro"\n[model_providers.test]\nbase_url = "${base}"\n`;
      insert.run(id, 'DeepSeek', 'codex', 0, JSON.stringify({ auth: { OPENAI_API_KEY: 'fixture-secret' }, config }),
        JSON.stringify({ apiFormat: 'openai_chat' }));
    }
  } finally {
    db.close();
  }
}

test('DeepSeek reads official balances including zero and hides rejected credentials', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'desk-balance-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const database = path.join(root, 'cc-switch.db');
  providerFixture(database);
  const result = await readDeepSeek({ database, async request(url, options) {
    assert.equal(url, 'https://api.deepseek.com/user/balance');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer fixture-secret');
    return { ok: true, json: async () => ({ is_available: false, balance_infos: [
      { currency: 'CNY', total_balance: '0.00' }, { currency: 'USD', total_balance: '1.234' }
    ] }) };
  } });
  assert.deepEqual(result, { groups: [], balances: [
    { currency: 'CNY', amount: '0.00' }, { currency: 'USD', amount: '1.234' }
  ], message: '余额不足' });
  assert.equal(await readDeepSeek({ database, request: async () => ({ ok: false }) }), null);
});

test('CC Switch credentials stay in the request and only the selected idea is sent', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-desk-deepseek-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const database = path.join(root, 'cc-switch.db');
  providerFixture(database);
  assert.deepEqual(publicProviders(database), [
    { id: 'local-profile', name: 'DeepSeek', model: 'deepseek-v4-pro', host: 'api.deepseek.com' }
  ]);
  const expected = { title: '阅读清单', brief: '记录待读的资料。', steps: ['确认字段'] };
  const result = await organizeIdea('local-profile', '做一个简单的阅读清单。', {
    database,
    async request(url, options) {
      assert.equal(url, 'https://api.deepseek.com/chat/completions');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, 'Bearer fixture-secret');
      const payload = JSON.parse(options.body);
      assert.equal(payload.model, 'deepseek-v4-pro');
      assert.deepEqual(payload.messages.filter(message => message.role === 'user'), [
        { role: 'user', content: '做一个简单的阅读清单。' }
      ]);
      return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(expected) } }] }) };
    }
  });
  assert.deepEqual(result, expected);
});

test('new projects get safe names and retrying a launch reuses the prepared directory and note', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-desk-project-launch-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = deskStorage(path.join(root, 'desk'));
  const parent = path.join(root, 'work');
  await fs.mkdir(parent);
  await fs.mkdir(path.join(parent, '阅读 清单'));
  const launched = [];
  const service = ideaProjects(store, {
    async prepare(agent) { return { agent, agentLabel: 'Codex' }; },
    async open(entry) {
      launched.push(entry);
      if (launched.length === 1) throw new Error('模拟启动失败');
      return { surface: 'Codex 桌面端' };
    }
  });
  const draft = { title: '阅读:清单', brief: '整理用户读书的想法。', steps: ['核对范围'] };
  const result = await service.prepare({ agent: 'codex', mode: 'new', directory: parent, draft });
  assert.equal(folderName('CON.'), '项目 CON');
  assert.equal(result.opened, false);
  assert.equal(path.basename(result.directory), '阅读 清单 (2)');
  assert.match(await fs.readFile(result.note, 'utf8'), /核对范围/);
  assert.equal((await store.board()).projects[0].status, 'planned');
  assert.deepEqual(await service.list(), [{ title: '阅读 清单 (2)', directory: result.directory }]);
  const retry = await service.open(result.id);
  assert.equal(retry.opened, true);
  assert.equal(retry.note, result.note);
  const existing = await service.prepare({ agent: 'codex', mode: 'existing', directory: result.directory, draft });
  assert.equal(existing.directory, result.directory);
  assert.notEqual(existing.note, result.note);
  assert.deepEqual((await fs.readdir(parent)).sort(), ['阅读 清单', '阅读 清单 (2)']);
  const board = await store.board();
  assert.equal(board.projects.length, 1);
  assert.equal(board.projects[0].title, '阅读 清单 (2)');
  assert.equal(board.assignments.length, 1);
  assert.equal(board.assignments[0].agent, 'Codex');
  assert.equal(board.assignments[0].directory, result.directory);
  assert.equal(board.assignments[0].note, existing.note);
});

test('the terminal launcher sends user names and paths as data', () => {
  const pathToProject = 'C:\\Projects\\读书;归档';
  const args = terminalCommand({
    directory: pathToProject, executable: 'C:\\Tools\\claude.exe', title: '书单 & "验证"',
    note: path.join(pathToProject, '.agent-desk', 'ideas', 'fixture.md')
  });
  const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
  const encoded = script.match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/)[1];
  const data = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  assert.equal(data.directory, pathToProject);
  assert.deepEqual(data.args.slice(0, 5), ['--name', '书单 & "验证"', '--permission-mode', 'plan', '--']);
  assert.match(data.args[5], /\.agent-desk\/ideas\/fixture\.md/);
});

test('existing conversations use exact identifiers and do not send prompts', async () => {
  const sessionId = '8bfceb67-fa8b-4ec9-89f7-c29ff488ebbc';
  const links = [];
  const agents = agentLaunch(() => { throw new Error('Codex desktop does not require CLI settings'); },
    async url => links.push(url));
  await agents.resume({ agent: 'Codex', sessionId });
  await assert.rejects(agents.resume({ agent: 'Codex', sessionId: 'bad/id' }), /会话标识无效/);
  assert.deepEqual(links, [`codex://threads/${sessionId}`]);

  const directory = 'C:\\Projects\\读书;归档';
  const executable = 'C:\\Tools\\claude.exe';
  const args = terminalCommand({ directory, executable, sessionId });
  const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
  const encoded = script.match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/)[1];
  assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')), {
    directory, executable, args: ['--resume', sessionId]
  });
});
