const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { createScan } = require('../src/conversation-scan.cjs');
const { mergeProjects } = require('../src/project-detection.cjs');

const timestamp = '2026-12-11T10:00:00.000Z';
const before = '2026-12-10T10:00:00.000Z';
const after = '2026-12-12T10:00:00.000Z';

async function jsonl(file, rows) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, rows.map(value => JSON.stringify(value)).join('\n') + '\n');
}

function database(file, schema, query, records) {
  const db = new DatabaseSync(file);
  try {
    db.exec(schema);
    const insert = db.prepare(query);
    for (const row of records) insert.run(...row);
  } finally { db.close(); }
}

test('scans acknowledged Codex plans, saved goals and Claude task results', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-desk-scan-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const codexHome = path.join(root, 'codex');
  const claudeHome = path.join(root, 'claude');
  const directory = path.join(root, '已有项目');
  await fs.mkdir(directory);
  const codexEvent = (type, payload) => ({ timestamp, type, payload });
  const codexFile = path.join(codexHome, 'sessions', '2026', 'test-rollout.jsonl');
  await jsonl(codexFile, [
    codexEvent('session_meta', { id: 'thread-plan', cwd: directory, source: 'cli' }),
    codexEvent('response_item', { type: 'function_call', name: 'update_plan', call_id: '1',
      arguments: JSON.stringify({ plan: [{ step: '尚未执行的校验', status: 'in_progress' }] }) }),
    codexEvent('response_item', { type: 'function_call_output', call_id: '1', output: 'Plan updated' }),
    codexEvent('response_item', { type: 'function_call', name: 'update_plan', call_id: '2',
      arguments: JSON.stringify({ plan: [{ step: '失败的上报不能覆盖', status: 'pending' }] }) }),
    codexEvent('response_item', { type: 'function_call_output', call_id: '2', output: 'tool failed' })
  ]);
  database(path.join(codexHome, 'state_5.sqlite'), 'CREATE TABLE threads (id TEXT, cwd TEXT, archived INT, source TEXT)',
    'INSERT INTO threads VALUES (?, ?, ?, ?)', [['thread-goal', directory, 0, 'cli'], ['thread-archive', directory, 1, 'cli']]);
  database(path.join(codexHome, 'goals_1.sqlite'),
    'CREATE TABLE thread_goals (thread_id TEXT, objective TEXT, status TEXT, updated_at_ms INT)',
    'INSERT INTO thread_goals VALUES (?, ?, ?, ?)',
    [['thread-goal', '跟进对话目标', 'active', Date.parse(timestamp)], ['thread-archive', '归档目标', 'active', Date.parse(timestamp)]]);

  const sessionId = '14142991-1a81-458a-882c-d3663153e59e';
  const claudeFile = path.join(claudeHome, 'projects', 'fixture', `${sessionId}.jsonl`);
  const claudeRow = (type, content, result) => ({
    type, sessionId, cwd: directory, timestamp, message: { content }, toolUseResult: result
  });
  const tool = (name, id, input) => claudeRow('assistant', [{ type: 'tool_use', name, id, input }]);
  const result = (id, payload, is_error = false) =>
    claudeRow('user', [{ type: 'tool_result', tool_use_id: id, is_error }], payload);
  await jsonl(claudeFile, [
    tool('TaskCreate', 'create', { subject: '确认目录' }),
    result('create', { task: { id: '1', subject: '确认目录' } }),
    tool('TaskUpdate', 'update', { taskId: '1', status: 'completed' }),
    result('update', { success: true, taskId: '1', statusChange: { from: 'pending', to: 'completed' } }),
    tool('TaskCreate', 'pending', { subject: '准备记录' }),
    result('pending', { task: { id: '2', subject: '准备记录' } }),
    tool('TaskUpdate', 'failed-call', { taskId: '2', status: 'completed' }),
    result('failed-call', { success: false, taskId: '2' }, true)
  ]);
  const scan = createScan();
  const first = await scan({ codexHome, claudeHome });
  assert.equal(first.files, 2);
  assert.deepEqual(first.errors, []);
  assert.deepEqual(first.sources.filter(source => source.agent === 'Codex').flatMap(source => source.tasks.map(item => item.text)).sort(),
    ['尚未执行的校验', '跟进对话目标']);
  assert.deepEqual(first.sources.find(source => source.agent === 'Claude Code').tasks, [
    { text: '确认目录', status: 'completed' },
    { text: '准备记录', status: 'pending' }
  ]);
  await fs.appendFile(claudeFile, '\n' + JSON.stringify(tool('TaskList', 'empty', {}))
    + '\n' + JSON.stringify(result('empty', { tasks: [] })) + '\n');
  assert.equal((await scan({ codexHome, claudeHome })).sources.some(source => source.agent === 'Claude Code'), false);
});

test('updates matched tasks from fresh transcripts and preserves newer published status', () => {
  const directory = path.resolve('Project');
  const item = { id: 'manually-reported', project_id: directory, agent: 'Codex', title: '手动标题',
    status: 'in_progress', updated_at: before, plan: ['确认输入'], summary: '已上报的说明' };
  const source = { agent: 'Codex', directory, at: Date.parse(timestamp), tasks: [
    { text: '确认输入', status: 'completed' }, { text: '检查输出', status: 'pending' }
  ] };
  const [merged] = mergeProjects([item], [source]);
  assert.deepEqual(merged.plan.map(({ text, status }) => ({ text, status })), [
    { text: '确认输入', status: 'completed' }, { text: '检查输出', status: 'pending' }
  ]);
  assert.equal(merged.summary, item.summary);
  const completed = { ...item, status: 'done', updated_at: after };
  assert.deepEqual(mergeProjects([completed], [source]), [completed]);
  const detected = mergeProjects([], [source]);
  assert.equal(detected[0].project_id, directory);
  assert.equal(detected[0].plan.length, 1);
  assert.deepEqual(mergeProjects([], [{ ...source, tasks: [{ text: '检查输出', status: 'completed' }] }]), []);
});

test('opens the source of each displayed task when sessions share a project', () => {
  const directory = path.resolve('Project');
  const firstId = 'bdfa6116-7fa5-4b67-8bd9-878ea84aa978';
  const secondId = 'fc26a760-c5b5-4c9e-a012-767da8734e8f';
  const agent = 'Claude Code';
  const sources = [
    { agent, directory, sessionId: firstId, at: Date.parse(before), tasks: [
      { text: '检查输入', status: 'pending' }
    ] },
    { agent, directory, sessionId: secondId, at: Date.parse(timestamp), tasks: [
      { text: '检查输入', status: 'completed' }, { text: '核对输出', status: 'pending' }
    ] }
  ];
  const [detected] = mergeProjects([], sources);
  assert.deepEqual(detected.plan.map(({ text, conversation }) => [text, conversation]), [
    ['检查输入', { agent, sessionId: firstId }], ['核对输出', { agent, sessionId: secondId }]
  ]);
  const record = { ...detected, updated_at: after, plan: [
    { text: '核对输出', status: 'completed' }, '手动补充'
  ] };
  const [merged] = mergeProjects([record], sources);
  assert.equal(merged.updated_at, after);
  assert.deepEqual(merged.plan, [
    { text: '核对输出', status: 'completed', conversation: { agent, sessionId: secondId } },
    { text: '手动补充', status: 'pending' }
  ]);
});

test('preserves trailing handoff notes and reuses summaries for unchanged sessions', async t => {
  const { handoffs } = require('../src/handoffs.cjs');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'desk-handoff-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const codexHome = path.join(root, 'codex');
  const claudeHome = path.join(root, 'claude');
  const file = path.join(codexHome, 'sessions', 'rollout.jsonl');
  const text = '长'.repeat(4200) + '\n跨 Agent 交接：保留末尾约束';
  await jsonl(file, [
    { type: 'session_meta', payload: { id: 'thread', cwd: root } },
    { timestamp, type: 'response_item', payload: { type: 'message', role: 'assistant',
      phase: 'final_answer', content: [{ type: 'output_text', text }] } }
  ]);
  const { history } = await createScan()({ codexHome, claudeHome });
  const store = handoffs(root);
  await store.sync([], history);
  assert.equal((await store.read(root))[0].brief, '保留末尾约束');
  let calls = 0;
  const generate = async () => {
    calls++;
    return { brief: '历史摘要', steps: [] };
  };
  const [session] = history;
  await Promise.all([store.summarize(session, generate), store.summarize(session, generate)]);
  await handoffs(root).summarize(session, generate);
  assert.equal(calls, 1);
  await store.summarize({ ...session, at: session.at + 1 }, generate);
  assert.equal(calls, 2);
  assert.deepEqual(await store.read(codexHome), []);
});
