const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { validateDraft, text } = require('./deepseek.cjs');

function folderName(title) {
  const cleaned = title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ')
    .replace(/^[. ]+|[. ]+$/g, '');
  if (!cleaned) throw new Error('这个标题无法用作 Windows 文件夹名称，请修改标题。');
  return /^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(cleaned) ? `项目 ${cleaned}` : cleaned;
}

async function confirmedDirectory(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('请先选择项目文件夹。');
  try {
    const resolved = await fs.realpath(directory);
    if ((await fs.stat(resolved)).isDirectory()) return resolved;
  } catch {
    // The selected folder may have been removed since the dialog closed.
  }
  throw new Error('找不到选择的项目文件夹。');
}

async function createDirectory(parent, name) {
  for (let index = 1; index <= 200; index++) {
    const directory = path.join(parent, index === 1 ? name : `${name} (${index})`);
    try {
      await fs.mkdir(directory);
      return directory;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('同名项目太多，请换一个标题。');
}

async function localChildDirectory(parent, name) {
  const directory = path.join(parent, name);
  await fs.mkdir(directory).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  const entry = await fs.lstat(directory);
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('项目的想法目录不可写入。');
  return directory;
}

function markdown(draft) {
  const parts = [`# ${draft.title}`, draft.brief];
  if (draft.steps.length) parts.push('## 下一步\n\n' + draft.steps.map(step => `- ${step}`).join('\n'));
  return parts.join('\n\n') + '\n';
}

function ideaProjects(store, agents, defaultParent) {
  const saved = new Map();

  async function list() {
    const { projects } = await store.board();
    const targets = await Promise.all(projects.map(async item => {
      try {
        return { title: item.title, directory: await confirmedDirectory(item.project_id) };
      } catch {
        return null;
      }
    }));
    const directories = new Map();
    for (const item of targets) {
      if (item && !directories.has(item.directory)) directories.set(item.directory, item);
    }
    return [...directories.values()];
  }

  async function open(id) {
    const entry = saved.get(id);
    if (!entry) throw new Error('找不到待打开的项目，请回到整理稿。');
    if (entry.opening) return entry.opening;
    entry.opening = (async () => {
      const result = { id, agent: entry.agentLabel, created: entry.created, directory: entry.directory, note: entry.note, title: entry.title };
      try {
        if (!entry.projectionSaved) {
          if (!entry.created && store.assignTask) {
            await store.assignTask({ id, agent: entry.agentLabel, directory: entry.directory,
              task: entry.draft.title, note: entry.note });
          }
          await store.planNewProject({
            agent: entry.agentLabel, directory: entry.directory,
            title: entry.created ? entry.title : path.basename(entry.directory),
            summary: entry.draft.brief, steps: entry.draft.steps.length ? entry.draft.steps : [entry.draft.title]
          });
          entry.projectionSaved = true;
        }
        const opened = await agents.open(entry);
        saved.delete(id);
        return { ...result, opened: true, surface: opened.surface, draftCopied: opened.draftCopied };
      } catch (error) {
        return { ...result, opened: false, message: error.message };
      } finally {
        entry.opening = null;
      }
    })();
    return entry.opening;
  }

  async function prepare(input) {
    const draft = validateDraft(input?.draft);
    const original = input?.original ? text(input.original, 8000, '原始想法') : null;
    const mode = input?.mode;
    if (mode !== 'new' && mode !== 'existing') throw new Error('请选择加入现有项目或新建项目。');
    const created = mode === 'new';
    const launch = await agents.prepare(input.agent, input.unsent === true);
    if (created && !input.directory && defaultParent) await fs.mkdir(defaultParent, { recursive: true });
    const target = await confirmedDirectory(input.directory || (created && defaultParent));
    const directory = created ? await createDirectory(target, folderName(draft.title)) : target;
    const title = created ? path.basename(directory) : draft.title;
    const id = randomUUID();
    const notes = await localChildDirectory(await localChildDirectory(directory, '.agent-desk'), 'ideas');
    const note = path.join(notes, `${id}.md`);
    const content = markdown(draft) + (original && original !== draft.brief
      ? '\n## 原始想法\n\n' + original + '\n' : '');
    await fs.writeFile(note, content, { encoding: 'utf8', flag: 'wx' });
    saved.set(id, { ...launch, directory, title, note, content, draft, created, unsent: input.unsent === true });
    return open(id);
  }

  return { list, prepare, open };
}

module.exports = { ideaProjects, folderName };
