const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const { createInterface } = require('node:readline');

const roots = {
  workbuddy: ['.workbuddy/projects'],
  codebuddy: ['.codebuddy/projects'],
  qoder: ['.qoder/projects', '.qoder-cn/projects'],
  trae: ['.trae/cli/sessions', '.trae/cli/archived_sessions'],
  commandcode: ['.commandcode/projects']
};

async function* files(folder) {
  const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) yield* files(file);
    if (entry.isFile() && entry.name.endsWith('.jsonl') && !/\.(prompts|checkpoints)\.jsonl$/.test(entry.name)) yield file;
  }
}

function parseEvent(id, row) {
  if (row.timestamp == null) return;
  const at = new Date(row.timestamp).getTime();
  if (!Number.isFinite(at)) return;
  if (id === 'trae') {
    const usage = row.payload?.info?.last_token_usage;
    if (row.type !== 'event_msg' || row.payload?.type !== 'token_count' || !usage) return;
    return { at, tokens: usage.total_tokens, cached: usage.cached_input_tokens };
  }
  if (id === 'commandcode') {
    if (row.message?.role !== 'assistant' || !row.usage) return;
    const { inputTokens, outputTokens, cacheReadTokens } = row.usage;
    return { at, key: row.id, tokens: inputTokens + outputTokens, cached: cacheReadTokens };
  }
  if (id === 'qoder' ? row.type !== 'assistant' : row.role !== 'assistant') return;
  if (id === 'workbuddy' && Number.isFinite(row.providerData?.usage?.totalTokens)) {
    const { usage, messageId } = row.providerData;
    return { at, key: messageId || row.id, tokens: usage.totalTokens,
      cached: usage.inputTokensDetails?.[0]?.cached_tokens };
  }
  const usage = id === 'qoder' ? row.message?.usage : row.providerData?.rawUsage;
  if (!usage) return;
  const key = id === 'qoder' ? row.message.id : row.providerData.messageId;
  if (Number.isFinite(usage.prompt_tokens)) {
    return { at, key, tokens: usage.prompt_tokens + usage.completion_tokens,
      cached: usage.prompt_tokens_details?.cached_tokens };
  }
  return { at, key, tokens: usage.input_tokens + usage.output_tokens
    + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0),
    cached: usage.cache_read_input_tokens };
}

async function parseFile(id, file) {
  const events = [];
  const chain = new Map();
  let tip;
  const lines = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row) continue;
    const event = parseEvent(id, row);
    if (id === 'commandcode' && row.id) {
      tip = row.id;
      chain.set(tip, { parent: row.parentId, event });
    } else if (event) events.push(event);
  }
  while (chain.has(tip)) {
    const { parent, event } = chain.get(tip);
    chain.delete(tip);
    if (event) events.push(event);
    tip = parent;
  }
  return events;
}

function localUsage(id, home = os.homedir()) {
  const cache = new Map();
  return async () => {
    const observed = new Set();
    const unique = new Map();
    for (const root of roots[id]) {
      for await (const file of files(path.join(home, root))) {
        observed.add(file);
        const stat = await fs.stat(file).catch(() => null);
        if (!stat) continue;
        const stamp = stat.mtimeMs + '/' + stat.size;
        if (cache.get(file)?.stamp !== stamp) {
          const events = await parseFile(id, file).catch(() => null);
          if (!events) continue;
          cache.set(file, { stamp, events });
        }
        for (const event of cache.get(file).events) {
          const key = event.key || path.basename(file) + '/' + event.at;
          if (Number.isFinite(event.tokens) && event.tokens >= 0 && !(unique.get(key)?.tokens >= event.tokens)) {
            unique.set(key, event);
          }
        }
      }
    }
    for (const file of cache.keys()) if (!observed.has(file)) cache.delete(file);
    if (!unique.size) return null;
    const today = new Date().setHours(0, 0, 0, 0);
    const usage = { today: 0, total: 0, cached: 0, requests: unique.size, last: 0 };
    for (const { at, tokens, cached } of unique.values()) {
      usage.total += tokens;
      if (at >= today) usage.today += tokens;
      if (Number.isFinite(cached)) usage.cached += cached;
      usage.last = Math.max(at, usage.last);
    }
    return { groups: [], usage };
  };
}

module.exports = { localUsage };
