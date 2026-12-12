const fs = require('node:fs/promises');
const path = require('node:path');

if (process.platform !== 'win32') throw new Error('请在 Windows 上打包桌面小组件。');

const executable = require('electron');
const runtime = path.dirname(executable);
const project = path.join(__dirname, '..');
const output = path.join(project, 'dist', 'AgentDesk');
const resources = path.join(output, 'resources', 'app');
const lock = require('../package-lock.json');

async function packageApp() {
  await fs.cp(runtime, output, { recursive: true, filter: source => source !== executable });
  await fs.mkdir(resources, { recursive: true });
  for (const entry of ['src', 'assets', 'package.json']) {
    await fs.cp(path.join(project, entry), path.join(resources, entry), { recursive: true });
  }
  for (const [entry, metadata] of Object.entries(lock.packages)) {
    if (entry.startsWith('node_modules/') && !metadata.dev) {
      if (metadata.optional && metadata.os && !metadata.os.includes(process.platform)) continue;
      if (metadata.optional && metadata.cpu && !metadata.cpu.includes(process.arch)) continue;
      await fs.cp(path.join(project, entry), path.join(resources, entry), { recursive: true });
    }
  }
  await fs.copyFile(executable, path.join(output, 'AgentDesk.exe'));
  console.log(path.join(output, 'AgentDesk.exe'));
}

packageApp().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
