const { execFile, spawn } = require('node:child_process');
const { access, readdir, stat } = require('node:fs/promises');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { promisify, stripVTControlCharacters } = require('node:util');

const execute = promisify(execFile);
const MAX_OUTPUT = 512 * 1024;
const options = { encoding: 'utf8', windowsHide: true, timeout: 18000, maxBuffer: MAX_OUTPUT };

function launchSpec(executable, args, cwd) {
  if (path.extname(executable).toLowerCase() !== '.cmd') return { executable, args, options: { cwd } };
  // A .cmd must run under cmd.exe on Windows. Every argument here is a fixed CLI flag or value.
  if (args.some(arg => !/^[a-zA-Z0-9_./:-]*$/.test(arg))) throw new Error('CLI 参数无法安全传入批处理包装器。');
  const command = `""%AGENT_DESK_CLI_PATH%"${args.map(arg => ` ${arg || '""'}`).join('')}"`;
  return {
    executable: path.join(process.env.SystemRoot, 'System32', 'cmd.exe'),
    args: ['/d', '/s', '/v:off', '/c', command],
    options: { cwd, env: { ...process.env, AGENT_DESK_CLI_PATH: executable }, windowsVerbatimArguments: true }
  };
}

async function findCli(file, selected, previous, cwd) {
  if (selected) {
    await access(selected);
    return selected;
  }
  const filenames = [`${file}.exe`, `${file}.cmd`];
  try {
    const where = path.join(process.env.SystemRoot, 'System32', 'where.exe');
    const { stdout } = await execute(where, filenames, { ...options, timeout: 5000, cwd });
    const result = stdout.split(/\r?\n/).map(line => line.trim()).find(
      line => path.isAbsolute(line) && filenames.includes(path.basename(line).toLowerCase())
    );
    if (result) return result;
  } catch {
    // Explorer can have a different PATH from the shell that last discovered the CLI.
  }
  if (previous && path.isAbsolute(previous) && filenames.includes(path.basename(previous).toLowerCase())) {
    if (await access(previous).then(() => true, () => false)) return previous;
  }
  if (file === 'codex' && process.env.LOCALAPPDATA) {
    // Desktop updates replace the version directory even while Explorer is running.
    const root = path.join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    const installs = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const exe = path.join(root, entry.name, 'codex.exe');
      const info = await stat(exe).catch(() => null);
      if (info?.isFile()) installs.push({ exe, time: info.mtimeMs });
    }
    if (installs.length) return installs.sort((a, b) => b.time - a.time)[0].exe;
  }
  throw new Error('未找到本机 CLI。');
}

async function runCli(executable, args, cwd, timeout = options.timeout, environment = {}) {
  const spec = launchSpec(executable, args, cwd);
  try {
    const env = { ...(spec.options.env || process.env), ...environment };
    const { stdout, stderr } = await execute(spec.executable, spec.args, { ...options, ...spec.options, timeout, env });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout || '', stderr: error.stderr || '' };
  }
}

function jsonObjects(stdout) {
  const content = stripVTControlCharacters(stdout).trim();
  try { return [JSON.parse(content)]; } catch {
    const begin = content.indexOf('{');
    const end = content.lastIndexOf('}');
    if (begin >= 0 && end > begin) {
      try { return [JSON.parse(content.slice(begin, end + 1))]; } catch { /* JSON Lines may follow. */ }
    }
    return content.split(/\r?\n/).flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  }
}

async function rpcSession(executable, args, cwd, task, { versioned = false, timeout = 20000 } = {}) {
  const spec = launchSpec(executable, args, cwd);
  const child = spawn(spec.executable, spec.args, { ...spec.options, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let abort;
  const ended = new Promise((_, reject) => { abort = reject; });
  const finishError = () => abort(new Error('本机 CLI 连接中断。'));
  const timer = setTimeout(() => abort(new Error('本机 CLI 查询超时。')), timeout);
  const pending = new Map();
  let id = 0;
  let bytes = 0;

  function send(method, params, requestId) {
    const packet = versioned ? { jsonrpc: '2.0' } : {};
    child.stdin.write(JSON.stringify({ ...packet, method, params, id: requestId }) + '\n');
  }

  child.on('error', finishError);
  child.stdout.on('end', finishError);
  child.stdin.on('error', finishError);
  child.stdout.on('data', buffer => {
    bytes += buffer.length;
    if (bytes > MAX_OUTPUT) finishError();
  });
  lines.on('line', line => {
    let packet;
    try { packet = JSON.parse(line); } catch { return; }
    if (!packet || packet.method || !pending.has(packet.id)) return;
    const resolve = pending.get(packet.id);
    pending.delete(packet.id);
    resolve(packet);
  });

  try {
    return await Promise.race([ended, task({
      request(method, params) {
        const requestId = ++id;
        return new Promise(resolve => {
          pending.set(requestId, resolve);
          send(method, params, requestId);
        });
      },
      notify: send
    })]);
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin.destroy();
    child.kill();
  }
}

function percent(value) {
  return Math.round(Math.max(0, Math.min(100, value)) * 10) / 10;
}

function connected(groups = [], message = null) {
  return { groups, message };
}

module.exports = { launchSpec, findCli, runCli, jsonObjects, rpcSession, percent, connected };
