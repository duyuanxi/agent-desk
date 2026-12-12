const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

test('Skill installation is repeatable and restores existing instructions', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), '工作台 test '));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const rules = path.join(home, '.codex', 'AGENTS.md');
  const skill = path.join(home, '.agents/skills/agent-desk/SKILL.md');
  const claude = path.join(home, '.claude/CLAUDE.md');
  const previous = '\ufeff已有指令\r\n<!-- agent-desk-auto:start -->\r\n旧说明\r\n<!-- agent-desk-auto:end -->\r\n';
  fs.mkdirSync(path.dirname(rules), { recursive: true });
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(rules, previous);
  fs.writeFileSync(skill, '原有技能');
  const run = remove => execFileSync('python', ['-B', '-c', [
    'from integration import update, Path',
    'base = Path.home()',
    'update(base, base / "desk.exe", Path("../SKILL.md").read_text("utf-8"), ' + (remove ? 'True' : 'False') + ')'
  ].join('\n')], {
    cwd: path.resolve(__dirname, '../../agent-desk/scripts'),
    env: { ...process.env, USERPROFILE: home, HOME: home, LOCALAPPDATA: home }
  });
  run(false);
  const installed = fs.readFileSync(rules, 'utf8');
  assert.match(installed, /已有指令/);
  assert.match(fs.readFileSync(skill, 'utf8'), /desk\.exe/);
  assert.match(fs.readFileSync(claude, 'utf8'), /Claude Code/);
  run(false);
  assert.equal(fs.readFileSync(rules, 'utf8'), installed);
  fs.appendFileSync(claude, '\n新增指令');
  run(true);
  assert.equal(fs.readFileSync(rules, 'utf8'), previous);
  assert.equal(fs.readFileSync(skill, 'utf8'), '原有技能');
  assert.equal(fs.readFileSync(claude, 'utf8'), '\n新增指令');
});
