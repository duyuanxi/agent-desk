const path = require('node:path');
const { createHash } = require('node:crypto');

const stepLimit = 3;
const isPending = item => item.status === 'pending' || item.status === 'failed';
const normalize = item => typeof item === 'string' ? { text: item, status: 'pending' } : item;
const groupKey = (agent, location) => JSON.stringify([agent, path.normalize(location)]);

function pendingTasks(sources) {
  const tasks = new Map();
  const ordered = [...sources].sort((a, b) => b.at - a.at);
  for (const source of ordered) {
    for (const item of source.tasks) {
      const existing = tasks.get(item.text);
      if (!existing || (!isPending(existing) && isPending(item))) {
        const task = { ...item, at: source.at };
        if (source.sessionId) task.conversation = { agent: source.agent, sessionId: source.sessionId };
        tasks.set(item.text, task);
      }
    }
  }
  return [...tasks.values()];
}

function detectedProject(key, sources) {
  const overview = pendingTasks(sources).filter(isPending);
  if (!overview.length) return null;
  const { directory, agent } = sources[0];
  const reportTime = Math.max(...overview.map(item => item.at));
  return {
    id: createHash('sha256').update(key).digest('hex'),
    project_id: directory,
    title: path.basename(directory) || directory,
    agent, status: 'in_progress', summary: '从本机对话的任务记录检测到待办。',
    updated_at: new Date(reportTime).toISOString(),
    plan: overview.slice(0, stepLimit),
    detectedPending: overview.length
  };
}

function mergeProject(record, sources) {
  if (!sources?.length) return record;
  const writtenAt = Date.parse(record.updated_at);
  const tasks = pendingTasks(sources);
  const known = new Map(tasks.map(item => [item.text, item]));
  const explicit = record.plan.slice(0, stepLimit).map(normalize);
  const unmatchedPending = tasks.filter(item => isPending(item) && (item.at > writtenAt ||
    (record.status !== 'done' && !explicit.length)));
  if (record.status === 'done') {
    if (!unmatchedPending.length) return record;
    return {
      ...record, status: 'in_progress',
      plan: unmatchedPending.slice(0, stepLimit),
      updated_at: new Date(Math.max(...unmatchedPending.map(item => item.at))).toISOString(),
      detectedPending: unmatchedPending.length
    };
  }

  let plan = explicit.map(item => {
    const match = known.get(item.text);
    if (!match) return item;
    if (match.at > writtenAt) return match;
    return match.conversation ? { ...item, conversation: match.conversation } : item;
  });
  const titles = new Set(plan.map(item => item.text));
  const additions = unmatchedPending.filter(item => !titles.has(item.text));
  if (additions.length && plan.length >= stepLimit && !plan.some(isPending)) plan = [...additions, ...plan].slice(0, stepLimit);
  else plan = [...plan, ...additions].slice(0, stepLimit);
  const changed = plan.length !== explicit.length || plan.some((item, index) =>
    item.text !== explicit[index]?.text || item.status !== explicit[index]?.status ||
    item.conversation?.sessionId !== explicit[index]?.conversation?.sessionId ||
    item.conversation?.agent !== explicit[index]?.conversation?.agent);
  if (!changed) return record;
  const at = Math.max(writtenAt, ...plan.flatMap(item => Number.isFinite(item.at) ? [item.at] : []));
  return {
    ...record, plan,
    updated_at: new Date(at).toISOString(),
    detectedPending: unmatchedPending.length
  };
}

function mergeProjects(reported, sources) {
  const groups = new Map();
  for (const source of sources) {
    const key = groupKey(source.agent, source.directory);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(source);
  }
  const projects = reported.map(record => {
    if (typeof record.project_id !== 'string' || !path.isAbsolute(record.project_id)) return record;
    const key = groupKey(record.agent, record.project_id);
    const matched = groups.get(key);
    groups.delete(key);
    return mergeProject(record, matched);
  });
  for (const [key, snapshots] of groups) {
    const record = detectedProject(key, snapshots);
    if (record) projects.push(record);
  }
  return projects.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
}

module.exports = { mergeProjects };
