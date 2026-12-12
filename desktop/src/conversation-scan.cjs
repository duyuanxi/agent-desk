const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { isMainThread, parentPort, Worker } = require('node:worker_threads');

const taskTools = new Set(['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'TodoWrite']);
const activeGoals = new Set(['active', 'paused', 'blocked', 'usage_limited', 'budget_limited']);
const statusMap = new Map([
  ['pending', 'pending'], ['in_progress', 'pending'], ['inProgress', 'pending'],
  ['completed', 'completed'], ['deleted', 'cancelled']
]);
const hasText = value => typeof value === 'string' && Boolean(value.trim());

function parseJson(value) {
  try { return JSON.parse(value); } catch { return null; }
}

function task(text, status) {
  if (!hasText(text) || !statusMap.has(status)) return null;
  return { text: Array.from(text.trim()).slice(0, 500).join(''), status: statusMap.get(status) };
}

async function directoryEntries(directory) {
  return fs.readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
}

async function logs(directory, depth = Infinity) {
  const found = [];
  for (const entry of await directoryEntries(directory)) {
    const absolute = path.join(directory, entry.name);
    if (entry.isFile() && entry.name.endsWith('.jsonl')) found.push(absolute);
    if (entry.isDirectory() && depth > 0) found.push(...await logs(absolute, depth - 1));
  }
  return found;
}

async function readLines(file, read) {
  const input = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (line.length <= 1024 * 1024) read(line);
    }
  } finally {
    lines.close();
    input.destroy();
  }
}

function acceptedPlan(output) {
  return output === 'Plan updated' || (Array.isArray(output) && output.some(part => part?.text === 'Plan updated'));
}

function remember(messages, parts, at) {
  const text = parts.filter(value => typeof value === 'string').join('\n').trim();
  if (!text || !Number.isFinite(at)) return;
  const prefix = '跨 Agent 交接：';
  const notes = text.split(/\r?\n/).filter(line => line.startsWith(prefix))
    .map(line => line.slice(prefix.length).trim()).filter(Boolean);
  messages.push({ text: text.slice(0, 4000), at, notes });
  if (messages.length > 8) messages.shift();
}

async function codexLog(file) {
  const messages = [];
  let session;
  let latest;
  const pending = new Map();
  await readLines(file, line => {
    if (!/"session_meta"|"plan_update"|"update_plan"|Plan updated|"final_answer"/.test(line)) return;
    const row = parseJson(line);
    const payload = row?.payload;
    if (!payload) return;
    if (row.type === 'session_meta' && !session) session = payload;
    if (row.type === 'response_item' && payload.type === 'message' && payload.role === 'assistant' &&
        payload.phase === 'final_answer' && Array.isArray(payload.content)) {
      remember(messages, payload.content.filter(block => block.type === 'output_text').map(block => block.text),
        Date.parse(row.timestamp));
    }
    let plan;
    if (row.type === 'event_msg' && payload.type === 'plan_update') plan = payload.plan;
    if (row.type === 'response_item' && payload.type === 'function_call' && payload.name === 'update_plan') {
      pending.set(payload.call_id, parseJson(payload.arguments)?.plan);
    }
    if (row.type === 'response_item' && payload.type === 'function_call_output' && acceptedPlan(payload.output)) {
      plan = pending.get(payload.call_id);
      pending.delete(payload.call_id);
    }
    if (!Array.isArray(plan)) return;
    const items = plan.map(value => task(value?.step, value?.status));
    if (items.every(Boolean)) latest = { at: Date.parse(row.timestamp), tasks: items };
  });
  if (!session || session.source?.subagent) return null;
  return { sessionId: session.id, directory: session.cwd, latest, messages };
}

function claudeToolResult(tasks, call, result) {
  if (call.name === 'TaskList' && Array.isArray(result.tasks)) {
    tasks.clear();
    for (const item of result.tasks) {
      const state = task(item?.subject, item?.status);
      if (hasText(item?.id) && state) tasks.set(item.id, state);
    }
    return true;
  }
  if (call.name === 'TodoWrite' && Array.isArray(result.newTodos)) {
    tasks.clear();
    for (const [index, item] of result.newTodos.entries()) {
      const state = task(item?.content, item?.status);
      if (state) tasks.set(index, state);
    }
    return true;
  }
  if (call.name === 'TaskCreate' || call.name === 'TaskGet') {
    const item = result.task;
    const state = task(item?.subject, call.name === 'TaskCreate' ? 'pending' : item?.status);
    if (!hasText(item?.id) || !state) return false;
    tasks.set(item.id, state);
    return true;
  }
  if (call.name !== 'TaskUpdate' || result.success !== true || result.taskId !== call.input?.taskId) return false;
  const previous = tasks.get(result.taskId);
  if (!previous) return false;
  const fields = Array.isArray(result.updatedFields) ? result.updatedFields : [];
  const subject = fields.includes('subject') ? call.input.subject : previous.text;
  const observedStatus = result.statusChange?.to ?? (fields.includes('status') ? call.input.status : null);
  const state = task(subject, observedStatus) || { ...previous, text: hasText(subject) ? subject : previous.text };
  tasks.set(result.taskId, state);
  return true;
}

async function claudeLog(file) {
  const sessionId = path.basename(file, '.jsonl');
  const messages = [];
  const pending = new Map();
  const tasks = new Map();
  let directory;
  let at;
  await readLines(file, line => {
    if (directory && !/"TaskCreate"|"TaskUpdate"|"TaskList"|"TaskGet"|"TodoWrite"|"toolUseResult"|"assistant"/.test(line)) return;
    const row = parseJson(line);
    if (!row || row.isSidechain || row.sessionId !== sessionId) return;
    if (!directory && hasText(row.cwd)) directory = row.cwd;
    if (!Array.isArray(row.message?.content)) return;
    if (row.type === 'assistant' && row.message.stop_reason === 'end_turn') {
      remember(messages, row.message.content.filter(block => block.type === 'text').map(block => block.text),
        Date.parse(row.timestamp));
    }
    for (const block of row.message.content) {
      if (row.type === 'assistant' && block?.type === 'tool_use' && taskTools.has(block.name)) {
        pending.set(block.id, block);
      }
      if (row.type !== 'user' || block?.type !== 'tool_result') continue;
      const call = pending.get(block.tool_use_id);
      pending.delete(block.tool_use_id);
      if (call && !block.is_error && row.toolUseResult && claudeToolResult(tasks, call, row.toolUseResult)) {
        at = Date.parse(row.timestamp);
      }
    }
  });
  return { sessionId, directory, messages, latest: Number.isFinite(at) ? { at, tasks: [...tasks.values()] } : null };
}

async function claudeDiskTasks(root, sessionId) {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId)) return null;
  const folder = path.join(root, 'tasks', sessionId);
  const tasks = [];
  let at = 0;
  for (const file of await directoryEntries(folder)) {
    if (!file.isFile() || !/^\d+\.json$/.test(file.name)) continue;
    const location = path.join(folder, file.name);
    const value = parseJson(await fs.readFile(location, 'utf8'));
    if (value?.id !== path.basename(file.name, '.json')) continue;
    const state = task(value.subject, value.status);
    if (!state) continue;
    tasks.push(state);
    at = Math.max(at, (await fs.stat(location)).mtimeMs);
  }
  return tasks.length ? { at, tasks } : null;
}

function dbRows(file, query) {
  if (!require('node:fs').existsSync(file)) return [];
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true, timeout: 1200 });
  try { return db.prepare(query).all(); } finally { db.close(); }
}

function createScan() {
  const cache = new Map();
  return async function scan({ codexHome, claudeHome }) {
    const errors = [];
    const sources = [];
    const history = [];
    const observed = new Set();
    let files = 0;
    let threads = new Map();
    let goals = new Map();
    try {
      threads = new Map(dbRows(path.join(codexHome, 'state_5.sqlite'),
        'SELECT id, cwd, archived, source FROM threads').map(row => [row.id, row]));
      goals = new Map(dbRows(path.join(codexHome, 'goals_1.sqlite'),
        'SELECT thread_id, objective, status, updated_at_ms FROM thread_goals').map(row => [row.thread_id, row]));
    } catch { errors.push('Codex 状态库'); }

    async function readAgent(agent, root, folder, parser, depth) {
      let entries;
      try { entries = await logs(path.join(root, folder), depth); } catch {
        errors.push(agent);
        return;
      }
      for (const file of entries) {
        observed.add(file);
        try {
          const stat = await fs.stat(file);
          const stamp = `${stat.mtimeMs}/${stat.size}`;
          let cached = cache.get(file);
          if (cached?.stamp !== stamp) {
            cached = { stamp, value: await parser(file) };
            cache.set(file, cached);
          }
          files++;
          const value = cached.value;
          if (!value?.directory) continue;
          let latest = value.latest;
          if (value.messages.length) history.push({ agent, directory: value.directory, sessionId: value.sessionId,
            at: value.messages.at(-1).at, messages: value.messages });
          if (agent === 'Codex') {
            if (threads.get(value.sessionId)?.archived) continue;
            const goal = goals.get(value.sessionId);
            if (goal && !latest?.tasks.some(item => item.status === 'pending') &&
                activeGoals.has(goal.status) && hasText(goal.objective)) {
              latest = { at: goal.updated_at_ms, tasks: [task(goal.objective, 'pending')] };
            }
            goals.delete(value.sessionId);
          } else {
            const disk = await claudeDiskTasks(root, value.sessionId);
            if (disk && (!latest || disk.at >= latest.at)) latest = disk;
          }
          if (latest?.tasks.length) {
            sources.push({ agent, directory: value.directory, sessionId: value.sessionId,
              at: Number.isFinite(latest.at) ? latest.at : stat.mtimeMs, tasks: latest.tasks });
          }
        } catch { errors.push(agent); }
      }
    }

    await Promise.all([
      readAgent('Codex', codexHome, 'sessions', codexLog, Infinity),
      readAgent('Claude Code', claudeHome, 'projects', claudeLog, 1)
    ]);
    for (const [sessionId, goal] of goals) {
      const thread = threads.get(sessionId);
      if (thread && !thread.archived && !parseJson(thread.source)?.subagent
          && activeGoals.has(goal.status) && hasText(goal.objective)) {
        sources.push({ agent: 'Codex', directory: thread.cwd, sessionId, at: goal.updated_at_ms,
          tasks: [task(goal.objective, 'pending')] });
      }
    }
    const directories = new Map();
    for (const item of [...sources, ...history]) {
      if (!hasText(item.directory) || !path.isAbsolute(item.directory) || directories.has(item.directory)) continue;
      const resolved = await fs.realpath(item.directory).then(async real =>
        (await fs.stat(real)).isDirectory() ? real : null).catch(() => null);
      directories.set(item.directory, resolved);
    }
    for (const file of cache.keys()) if (!observed.has(file)) cache.delete(file);
    return {
      files, errors: [...new Set(errors)], checkedAt: Date.now(),
      history: history.flatMap(item => {
        const directory = directories.get(item.directory);
        return directory ? [{ ...item, directory }] : [];
      }),
      sources: sources.flatMap(item => {
        const directory = directories.get(item.directory);
        return directory ? [{ ...item, directory }] : [];
      })
    };
  };
}

if (!isMainThread) {
  const scan = createScan();
  parentPort.on('message', homes => {
    scan(homes).then(value => parentPort.postMessage({ value }), () => parentPort.postMessage({ failed: true }));
  });
}

function conversationScanner(onChange, homes = {
  codexHome: process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
  claudeHome: process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
}) {
  let worker;
  let pending;
  let scan = { sources: [], history: [], files: 0, errors: [], checkedAt: null };
  const state = () => ({ ...scan, scanning: Boolean(pending) });

  function scanInWorker() {
    return new Promise((resolve, reject) => {
      try {
        worker ??= new Worker(__filename);
        const selected = worker;
        const failure = () => {
          selected.removeListener('message', done);
          worker = null;
          reject(new Error('读取本机对话失败。'));
        };
        const done = ({ value, failed }) => {
          selected.removeListener('error', failure);
          selected.removeListener('exit', failure);
          if (failed) reject(new Error('读取本机对话失败。'));
          else resolve(value);
        };
        selected.once('message', done);
        selected.once('error', failure);
        selected.once('exit', failure);
        selected.postMessage(homes);
      } catch (error) { reject(error); }
    });
  }

  function refresh() {
    if (pending) return pending;
    pending = scanInWorker().then(value => { scan = value; }, () => {
      scan = { ...scan, errors: ['本机对话'] };
    }).finally(() => {
      pending = null;
      onChange();
    });
    onChange();
    return pending;
  }

  return { state, refresh, close: () => worker?.terminate() };
}

module.exports = { conversationScanner, createScan, codexLog, claudeLog };
