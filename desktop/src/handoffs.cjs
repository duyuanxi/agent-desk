const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { readJson, writeJson } = require('./storage.cjs');

function handoffs(root) {
  const folder = path.join(root, 'handoffs');

  const synced = new Map();

  function recordPath({ directory, agent, sessionId }, kind) {
    const name = createHash('sha256').update(JSON.stringify([directory, agent, sessionId, kind])).digest('hex');
    return path.join(folder, name + '.json');
  }

  async function save(source, kind, details) {
    const { directory, agent, sessionId, at } = source;
    const file = recordPath(source, kind);
    if (synced.get(file) >= at) return;
    const existing = await readJson(file);
    if (existing?.at >= at) {
      synced.set(file, existing.at);
      return;
    }
    await writeJson(file, { directory, agent, sessionId, at, kind, ...details });
    synced.set(file, at);
  }

  async function sync(sources, history) {
    for (const source of sources) {
      const steps = source.tasks.filter(item => item.status === 'pending' || item.status === 'failed')
        .slice(0, 3).map(item => item.text);
      await save(source, 'plan', { steps });
    }
    for (const source of history) {
      const annotated = source.messages.filter(message => message.notes?.length);
      if (!annotated.length) continue;
      const notes = annotated.flatMap(message => message.notes).reverse();
      const brief = [...new Set(notes)].slice(0, 5).join('\n').slice(0, 1200);
      await save({ ...source, at: annotated.at(-1).at }, 'turn', { brief });
    }
  }

  async function read(directory) {
    const resolved = await fs.realpath(directory);
    const names = await fs.readdir(folder).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const rows = await Promise.all(names.filter(name => /^[a-f0-9]{64}\.json$/.test(name))
      .map(name => readJson(path.join(folder, name)).catch(() => null)));
    return rows.filter(row => row?.directory === resolved && (row.brief || row.steps?.length))
      .sort((a, b) => b.at - a.at).slice(0, 12);
  }

  const summaries = new Map();

  async function summarize(source, generate) {
    const file = recordPath(source, 'history');
    const active = summaries.get(file);
    if (active) {
      if (active.at === source.at) return active.promise;
      await active.promise.catch(() => {});
      return summarize(source, generate);
    }
    const promise = (async () => {
      const previous = await readJson(file);
      if (previous?.at >= source.at) return;
      const excerpt = source.messages.map(message => message.text).join('\n\n');
      const draft = await generate(Array.from(excerpt).slice(-8000).join(''));
      await save(source, 'history', draft);
    })().finally(() => summaries.delete(file));
    summaries.set(file, { at: source.at, promise });
    return promise;
  }

  return { save, summarize, sync, read };
}

if (require.main === module && process.argv[2] === 'read') {
  const root = path.join(process.env.LOCALAPPDATA, 'AgentDesk', 'v1');
  handoffs(root).read(process.cwd()).then(rows => {
    process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
  }, error => {
    console.error(error.code || error.name);
    process.exitCode = 1;
  });
}

module.exports = { handoffs };
