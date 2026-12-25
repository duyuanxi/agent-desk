const { spawn } = require('node:child_process');
const path = require('node:path');
const { findCli, rpcSession } = require('./cli.cjs');
const { version } = require('../package.json');
const sessionIdPattern = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const clients = new Map([
  ['deepseek', { name: 'DeepSeek 网页', url: 'https://chat.deepseek.com/' }],
  ['harness', { name: 'DeepSeek Harness', exe: path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe') }],
  ['workbuddy', { name: 'WorkBuddy', exe: path.join(process.env.ProgramFiles || '', 'WorkBuddy', 'WorkBuddy.exe') }],
  ['doubao', { name: '豆包工作流', exe: path.join(process.env.LOCALAPPDATA || '', 'Doubao', 'Application', 'Doubao.exe') }]
]);
const agentChoices = [
  { id: 'codex', name: 'Codex' },
  { id: 'claude', name: 'Claude Code' },
  ...Array.from(clients, ([id, client]) => ({ id, name: client.name, clipboard: true }))
];

function requireResult(packet, message) {
  if (!packet?.result || packet.error) throw new Error(message);
  return packet.result;
}

async function createCodexChat(entry) {
  return rpcSession(entry.executable, ['app-server', '--stdio'], entry.directory, async rpc => {
    requireResult(await rpc.request('initialize', {
      clientInfo: { name: 'agent_desk_widget', title: 'Agent Desk', version }, capabilities: null
    }), '无法连接 Codex 会话服务。');
    rpc.notify('initialized');
    if (!entry.threadId) {
      const start = requireResult(await rpc.request('thread/start', {
        cwd: entry.directory, ephemeral: false, serviceName: 'agent_desk_widget'
      }), 'Codex 未能创建会话。');
      if (!sessionIdPattern.test(start.thread?.id)) {
        throw new Error('Codex 返回了无效的会话标识。');
      }
      entry.threadId = start.thread.id;
    } else {
      requireResult(await rpc.request('thread/resume', { threadId: entry.threadId, excludeTurns: true }),
        'Codex 未能重新打开已创建的会话。');
    }
    if (!entry.contextSaved) {
      requireResult(await rpc.request('thread/inject_items', {
        threadId: entry.threadId, items: [{
          type: 'message', role: 'user',
          content: [{ type: 'input_text', text: `以下是我想讨论的项目想法。\n\n${entry.content}` }]
        }]
      }), 'Codex 未能保存整理稿到会话。');
      entry.contextSaved = true;
    }
    requireResult(await rpc.request('thread/name/set', { threadId: entry.threadId, name: entry.title }),
      'Codex 未能设置会话标题。');
    entry.named = true;
  });
}

function terminalCommand(entry) {
  let args;
  if (entry.sessionId) {
    args = ['--resume', entry.sessionId];
  } else {
    const notePath = path.relative(entry.directory, entry.note).split(path.sep).join('/');
    const prompt = `请读取工作目录下的 ${notePath}，与我讨论这条想法及下一步。先讨论，等我确认后再实施。`;
    args = ['--name', entry.title, '--permission-mode', 'plan'];
    if (!entry.unsent) args.push('--', prompt);
  }
  const settings = Buffer.from(JSON.stringify({
    directory: entry.directory, executable: entry.executable, args
  }), 'utf8').toString('base64');
  const command = [
    "$ErrorActionPreference = 'Stop'",
    `$AgentDeskLaunch = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${settings}')) | ConvertFrom-Json`,
    'Set-Location -LiteralPath $AgentDeskLaunch.directory',
    '$AgentDeskArgs = @($AgentDeskLaunch.args)',
    '& $AgentDeskLaunch.executable @AgentDeskArgs'
  ].join('\n');
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return ['-w', 'new', 'new-tab', '--', powershell, '-NoLogo', '-NoProfile', '-NoExit',
    '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')];
}

function openTerminal(executable, args) {
  return new Promise((resolve, reject) => {
    const process = spawn(executable, args, { detached: true, stdio: 'ignore' });
    process.once('error', () => reject(new Error('无法打开 Windows 终端。')));
    process.once('spawn', () => {
      process.unref();
      resolve();
    });
  });
}

function agentLaunch(loadSettings, openExternal, copyDraft) {
  async function prepare(agent, unsent = false) {
    const choice = agentChoices.find(item => item.id === agent);
    if (!choice) throw new Error('请选择一个 Agent。');
    if (clients.has(agent)) {
      const client = clients.get(agent);
      if (client.exe && !require('node:fs').existsSync(client.exe)) throw new Error('本机未找到 ' + choice.name);
      return { agent, agentLabel: choice.name };
    }
    if (agent === 'codex' && unsent) return { agent, agentLabel: choice.name };
    const settings = loadSettings();
    const trustedDirectory = path.dirname(process.execPath);
    const executable = await findCli(agent, settings.cliPaths?.[agent],
      settings.discoveredCliPaths?.[agent], trustedDirectory).catch(() => {
      throw new Error(`本机未找到 ${choice.name} CLI。`);
    });
    const terminal = agent === 'claude' ? await findCli('wt', null, null, trustedDirectory).catch(() => {
      throw new Error('本机未找到 Windows 终端。');
    }) : null;
    return { agent, executable, terminal, agentLabel: choice.name };
  }

  function openCodexThread(sessionId) {
    return openExternal(`codex://threads/${sessionId}`);
  }

  async function sendDraft(id, prompt, directory) {
    const client = clients.get(id);
    if (!client) throw new Error('请选择有效的客户端。');
    if (client.url) await openExternal(client.url);
    else await new Promise((resolve, reject) => {
      const child = spawn(client.exe, [], { cwd: directory, detached: true, stdio: 'ignore' });
      child.once('error', () => reject(new Error('无法打开 ' + client.name)));
      child.once('spawn', () => { child.unref(); resolve(); });
    });
    copyDraft((id === 'doubao' ? '请按工作流梳理输入、处理步骤、输出和验收条件。\n' : '') + prompt);
    return { surface: client.name, draftCopied: true };
  }

  return {
    prepare, sendDraft,
    async open(entry) {
      if (clients.has(entry.agent)) {
        const goal = entry.created ? '规划这个新项目' : '认领已有项目中的这项任务';
        return sendDraft(entry.agent, '请先' + goal + '，等我确认再执行。\n项目目录：' + entry.directory + '\n\n' + entry.content, entry.directory);
      }
      if (entry.unsent) {
        const goal = entry.created ? '我想启动这个项目。' :
          '请认领当前项目的这项任务，先检查已有进度和交接记录，说明如何接续现有工作。';
        const prompt = goal + '请先梳理目标与实施计划，等我确认后再执行。\n\n' + entry.content;
        if (entry.agent === 'codex') {
          const link = new URL('codex://new');
          link.searchParams.set('path', entry.directory);
          link.searchParams.set('prompt', prompt);
          if (link.href.length > 2000) {
            const note = path.relative(entry.directory, entry.note).split(path.sep).join('/');
            link.searchParams.set('prompt', `${goal}请读取 ${note} 中的目标和要求，先拟定计划，等我确认后再执行。`);
          }
          await openExternal(link.href);
          return { surface: 'Codex 桌面端' };
        }
        await openTerminal(entry.terminal, terminalCommand(entry));
        copyDraft(prompt);
        return { surface: 'Claude Code 终端', draftCopied: true };
      }
      if (entry.agent === 'codex') {
        if (!entry.named) await createCodexChat(entry);
        await openCodexThread(entry.threadId).catch(() => {
          throw new Error('整理稿和 Codex 会话已保存。桌面端链接未打开，可以重试。');
        });
        return { surface: 'Codex 桌面端' };
      }
      await openTerminal(entry.terminal, terminalCommand(entry));
      return { surface: 'Claude Code 终端' };
    },
    async resume({ agent, sessionId, directory }) {
      if (!sessionIdPattern.test(sessionId)) throw new Error('会话标识无效。');
      if (agent === 'Codex') {
        await openCodexThread(sessionId).catch(() => { throw new Error('无法在 Codex 桌面端打开原对话。'); });
        return;
      }
      if (agent !== 'Claude Code') throw new Error('此 Agent 暂不支持打开原对话。');
      const target = await prepare('claude');
      await openTerminal(target.terminal, terminalCommand({ ...target, directory, sessionId }));
    }
  };
}

module.exports = { agentChoices, agentLaunch, createCodexChat, terminalCommand };
