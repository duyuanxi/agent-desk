const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const run = (exe, args) => execFileSync(exe, args, { stdio: 'inherit' });
process.chdir(path.resolve(__dirname, '..'));
if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('需要 Windows x64');
const app = 'dist/AgentDesk';
fs.rmSync(app, { recursive: true, force: true });
run(process.execPath, ['scripts/package.cjs']);
const nsis = 'nsis-3.0.4.1';
const archive = 'dist/' + nsis + '.7z';
if (!fs.existsSync(archive)) {
  run('curl.exe', ['-fL', '--retry', '3', '-o', archive,
    'https://github.com/electron-userland/electron-builder-binaries/releases/download/' + nsis + '/' + nsis + '.7z']);
}
if (createHash('sha256').update(fs.readFileSync(archive)).digest('hex') !==
    '9877df902530f96357d13a7a31ae2b9df67f48b11ffc9a1700a7c961574ec5fa') throw Error('NSIS 校验失败');
run(require('7zip-bin').path7za, ['x', archive, '-odist/nsis', '-y']);
run('python', ['-m', 'PyInstaller', '--noconfirm', '--onefile', '--clean',
  '--specpath', 'dist', '--workpath', 'dist/build', '--distpath', app,
  '--icon', path.resolve('assets/desk.ico'), '--add-data', path.resolve('../agent-desk/SKILL.md') + ':.',
  '../agent-desk/scripts/desk.py']);
const lines = [];
function visit(folder) {
  for (const entry of fs.readdirSync(path.join(app, folder), { withFileTypes: true })) {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) visit(file);
    lines.push((entry.isDirectory() ? 'RMDir' : 'Delete') + ' "$INSTDIR\\' + file.replaceAll('$', '$$$$') + '"');
  }
}
visit('');
fs.writeFileSync('dist/remove.nsh', '\ufeff' + lines.join('\r\n'));
run('dist/nsis/Bin/makensis.exe', ['/V2', '/INPUTCHARSET', 'UTF8',
  '/DVERSION=' + require('../package.json').version, 'scripts/setup.nsi']);
