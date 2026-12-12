const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { claudeGroups, codexGroups } = require('../src/quotas.cjs');
const { deskStorage, writeJson } = require('../src/storage.cjs');

test('Codex preserves real zero balances, multiple windows and reset times', () => {
  const primary = { usedPercent: 100, windowDurationMins: 300, resetsAt: 1796990400 };
  const secondary = { usedPercent: 26.5, windowDurationMins: 10080, resetsAt: null };
  const result = { rateLimitsByLimitId: { codex: { primary, secondary } } };
  assert.deepEqual(codexGroups(result), [{
    label: null,
    windows: [
      { label: '5 小时额度', remaining: 0, resetAt: 1796990400000 },
      { label: '每周额度', remaining: 73.5, resetAt: null }
    ]
  }]);
  assert.deepEqual(codexGroups({ rateLimits: { primary: null } }), []);
  assert.equal(codexGroups({
    rateLimitsByLimitId: { codex: { primary: null } },
    rateLimits: { primary }
  })[0].windows[0].remaining, 0);
});

test('Claude reads the subscription windows without treating usage statistics as quota', () => {
  const subscription = [
    'Current session',
    '12% used',
    'Resets in 3h 20m',
    '',
    'Current week (all models): 18.5% used · resets Dec 4 at 12:59am (America/Los_Angeles)',
    '',
    "What's contributing to your usage?",
    '99% Trim AGENTS.md'
  ].join('\n');
  assert.deepEqual(claudeGroups(subscription), [{
    label: null,
    windows: [
      { label: '当前会话', remaining: 88, resetLabel: 'in 3h 20m' },
      { label: '每周 · 全部模型', remaining: 81.5, resetLabel: 'Dec 4 at 12:59am (America/Los_Angeles)' }
    ]
  }]);
  assert.deepEqual(claudeGroups('Total cost: $0.0000\nUsage: 0 input, 0 output'), []);
});

test('idea changes are ordered and the board reads the existing Skill format', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-desk-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = deskStorage(root);
  const record = {
    id: '5a32d7c02ad2f48ccaa36a00bb0c15cd',
    created_at: '2026-12-11T10:00:00.123456+00:00',
    text: '由 Skill 写入的想法'
  };
  await writeJson(path.join(root, 'ideas', record.id + '.json'), record);
  await writeJson(path.join(root, 'projects', 'project.json'), {
    agent: 'Codex',
    project_id: 'project',
    title: '项目',
    status: 'in_progress',
    summary: '当前进展',
    plan: ['下一步'],
    updated_at: '2026-12-11T10:00:00.123456+00:00'
  });
  const idea = await store.saveIdea('小组件里的想法');
  await store.saveIdea('修改后', idea.id);
  await store.moveIdea(idea.id, true);
  const archived = await store.board();
  assert.equal(archived.projects[0].plan[0], '下一步');
  assert.deepEqual(archived.ideas, [record]);
  assert.equal(archived.archive[0].text, '修改后');
  await store.moveIdea(idea.id, false);
  assert.equal((await store.board()).ideas.length, 2);
  await assert.rejects(store.saveIdea('越界', '../project'), /想法编号无效/);
});

test('project board accepts status-bearing to-dos alongside legacy steps', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-desk-todo-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = {
    agent: 'Codex',
    project_id: 'project',
    title: '项目',
    status: 'in_progress',
    summary: '保留已确认结果',
    updated_at: '2026-12-11T10:00:00.123456+00:00',
    plan: [
      '旧版下一步',
      { text: '验证通过', status: 'completed' },
      { text: '放弃的步骤', status: 'cancelled' }
    ]
  };
  await writeJson(path.join(root, 'projects', 'structured.json'), project);
  await writeJson(path.join(root, 'projects', 'invalid.json'), { ...project, plan: [{ text: '无效状态', status: 'unknown' }] });
  const board = await deskStorage(root).board();
  assert.deepEqual(board.projects, [project]);
  assert.equal(board.unreadable, 1);
});
