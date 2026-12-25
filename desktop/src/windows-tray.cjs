const { createHash } = require('node:crypto');
const koffi = require('koffi');

// Keep the existing ID so Explorer retains the user's tray preferences.
function trayId(executable, profile) {
  const hash = createHash('sha256').update(executable + profile).digest('hex');
  return [hash.slice(0, 8), hash.slice(8, 12), '4' + hash.slice(13, 16),
    '8' + hash.slice(17, 20), hash.slice(20, 32)].join('-');
}

// Only called by the profile's single-instance lock owner, before creating
// the first Tray. Explorer can retain an icon after an unclean shutdown.
function removePreviousIcon(id) {
  const NIM_DELETE = 2;
  const NIF_GUID = 0x20;
  const guid = koffi.struct({
    Data1: 'uint32_t', Data2: 'uint16_t', Data3: 'uint16_t', Data4: koffi.array('uint8_t', 8)
  });
  const data = koffi.struct({
    cbSize: 'uint32_t', hWnd: 'uintptr_t', uID: 'uint32_t', uFlags: 'uint32_t',
    uCallbackMessage: 'uint32_t', hIcon: 'uintptr_t', szTip: koffi.array('uint16_t', 128),
    dwState: 'uint32_t', dwStateMask: 'uint32_t', szInfo: koffi.array('uint16_t', 256),
    uVersion: 'uint32_t', szInfoTitle: koffi.array('uint16_t', 64), dwInfoFlags: 'uint32_t',
    guidItem: guid, hBalloonIcon: 'uintptr_t'
  });
  const notify = koffi.load('shell32.dll').func('__stdcall', 'Shell_NotifyIconW',
    'int', ['uint32_t', koffi.pointer(data)]);
  const [a, b, c, d, e] = id.split('-');
  return Boolean(notify(NIM_DELETE, {
    cbSize: koffi.sizeof(data), uFlags: NIF_GUID,
    guidItem: { Data1: parseInt(a, 16), Data2: parseInt(b, 16), Data3: parseInt(c, 16),
      Data4: Buffer.from(d + e, 'hex') }
  }));
}

module.exports = { trayId, removePreviousIcon };
