const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function writeJson(file, value, { onlyNew = false } = {}) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = path.join(path.dirname(file), `${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
    if (onlyNew) await fs.link(temporary, file);
    else await fs.rename(temporary, file);
  } finally {
    await fs.unlink(temporary).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

async function readRecords(folder, timeField, isRecord) {
  const entries = await fs.readdir(folder, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const results = await Promise.allSettled(entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
    .map(async entry => {
      const record = await readJson(path.join(folder, entry.name));
      if (!record) return null; // A desktop user may have just archived it.
      if (!isRecord(record)) throw new Error('记录格式无效');
      return record;
    }));
  return {
    records: results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : [])
      .sort((a, b) => Date.parse(b[timeField]) - Date.parse(a[timeField])),
    unreadable: results.filter(result => result.status === 'rejected').length
  };
}

const isText = value => typeof value === 'string';
const isDate = value => isText(value) && Number.isFinite(Date.parse(value));
const isIdeaId = value => isText(value) && /^[0-9a-f]{32}$/.test(value);
const isIdea = value => isIdeaId(value.id) && isText(value.text) && isDate(value.created_at);
const todoStatuses = new Set(['pending', 'completed', 'failed', 'cancelled']);
const isTodo = value => isText(value) || (isText(value?.text) && todoStatuses.has(value.status));
const isProject = value => isText(value.title) && isText(value.agent)
  && isText(value.status) && isText(value.summary) && isDate(value.updated_at)
  && Array.isArray(value.plan) && value.plan.every(isTodo);

function deskStorage(root) {
  const ideas = path.join(root, 'ideas');
  const archive = path.join(root, 'archived-ideas');
  const projects = path.join(root, 'projects');
  const assignments = path.join(root, 'assignments');
  let pendingChange = Promise.resolve();

  function withIdeaChange(operation) {
    const change = pendingChange.then(operation);
    pendingChange = change.catch(() => {});
    return change;
  }

  function ideaPath(folder, id) {
    if (!isIdeaId(id)) throw new Error('想法编号无效');
    return path.join(folder, `${id}.json`);
  }

  return {
    async board() {
      const [active, archived, projectList, claims] = await Promise.all([
        readRecords(ideas, 'created_at', isIdea),
        readRecords(archive, 'created_at', isIdea),
        readRecords(projects, 'updated_at', isProject),
        readRecords(assignments, 'created_at', item => isDate(item.created_at) && isText(item.task)
          && isText(item.directory) && isText(item.agent))
      ]);
      return {
        ideas: active.records,
        archive: archived.records,
        projects: projectList.records,
        assignments: claims.records,
        unreadable: active.unreadable + archived.unreadable + projectList.unreadable + claims.unreadable
      };
    },
    async assignTask({ id, agent, directory, task, note }) {
      await writeJson(path.join(assignments, id + '.json'), {
        id, agent, directory, task, note, created_at: new Date().toISOString()
      });
    },
    async planNewProject({ agent, directory, title, summary, steps }) {
      // Match the Skill's JSON encoding of [agent, project_id] so its next update replaces this record.
      const identity = `[${JSON.stringify(agent)}, ${JSON.stringify(directory)}]`;
      const id = createHash('sha256').update(identity).digest('hex');
      const plan = steps.map(text => ({ text, status: 'pending' }));
      const record = { id, agent, project_id: directory, title, status: 'planned', summary, plan,
        updated_at: new Date().toISOString() };
      await writeJson(path.join(projects, `${id}.json`), record, { onlyNew: true }).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
    },
    saveIdea(text, id) {
      return withIdeaChange(async () => {
        if (!isText(text) || !text.trim() || Array.from(text.trim()).length > 8000) {
          throw new Error('想法须为 1 至 8000 字');
        }
        const previous = id == null ? null : await readJson(ideaPath(ideas, id));
        if (id != null && !previous) throw new Error('找不到这条想法');
        const idea = previous
          ? { ...previous, text: text.trim() }
          : { id: randomUUID().replaceAll('-', ''), text: text.trim(), created_at: new Date().toISOString() };
        await writeJson(ideaPath(ideas, idea.id), idea);
        return idea;
      });
    },
    moveIdea(id, shouldArchive) {
      return withIdeaChange(async () => {
        const [from, to] = shouldArchive ? [ideas, archive] : [archive, ideas];
        await fs.mkdir(to, { recursive: true });
        await fs.rename(ideaPath(from, id), ideaPath(to, id));
      });
    }
  };
}

module.exports = { deskStorage, readJson, writeJson };
