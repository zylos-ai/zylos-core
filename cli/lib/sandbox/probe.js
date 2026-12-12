import fs from 'node:fs';
import { constants } from 'node:fs';
import { spawnSync } from 'node:child_process';

const repair = {
  NODE_VERSION_UNSUPPORTED: 'Upgrade Node.js to 22.21.0 or later in the 22.x series, or to 24.5.0 or later.',
  BWRAP_NOT_FOUND: 'sudo apt-get update && sudo apt-get install -y bubblewrap',
  APPARMOR_BLOCKED: [
    "sudo tee /etc/apparmor.d/bwrap >/dev/null <<'EOF'",
    'abi <abi/4.0>,',
    'include <tunables/global>',
    '',
    'profile bwrap /usr/bin/bwrap flags=(unconfined) {',
    '  userns,',
    '  include if exists <local/bwrap>',
    '}',
    'EOF',
    'sudo apparmor_parser -r /etc/apparmor.d/bwrap',
  ].join('\n'),
  USERNS_DISABLED: 'sudo sysctl -w kernel.unprivileged_userns_clone=1',
};

function findBwrap() {
  return ['/usr/bin/bwrap', '/usr/local/bin/bwrap', '/bin/bwrap'].find(file => {
    try { fs.accessSync(file, constants.X_OK); return fs.statSync(file).isFile(); }
    catch { return false; }
  });
}

function readSetting(file) {
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { return null; }
}

export const namespaceArgs = [
  '--unshare-user', '--unshare-pid', '--unshare-net', '--unshare-ipc',
  '--unshare-uts', '--die-with-parent', '--new-session',
];

export const systemMountArgs = [
  '--ro-bind', '/usr', '/usr',
  '--ro-bind-try', '/lib', '/lib',
  '--ro-bind-try', '/lib64', '/lib64',
  '--ro-bind-try', '/bin', '/bin',
  '--ro-bind-try', '/sbin', '/sbin',
];

export function probeSandboxSupport({
  platform = process.platform, nodeVersion = process.versions.node, find = findBwrap, read = readSetting, spawn = spawnSync,
} = {}) {
  const failure = (code, detail = {}) => ({ ok: false, code, repair: repair[code] ?? null, ...detail });
  if (platform !== 'linux') return failure('UNKNOWN', { stderr: 'Component sandboxing requires Linux.', exitCode: null });
  const version = /^v?(\d+)\.(\d+)\.\d+$/.exec(nodeVersion);
  const major = Number(version?.[1]);
  const minor = Number(version?.[2]);
  if (!(major === 22 && minor >= 21 || major === 24 && minor >= 5 || major >= 25)) {
    return failure('NODE_VERSION_UNSUPPORTED', {
      stderr: 'Component sandbox networking requires a Node.js version with native proxy support. ' + repair.NODE_VERSION_UNSUPPORTED,
      exitCode: null,
    });
  }
  const executable = find();
  if (!executable) return failure('BWRAP_NOT_FOUND');
  if (read('/proc/sys/kernel/unprivileged_userns_clone') === '0' ||
      read('/proc/sys/user/max_user_namespaces') === '0') {
    return failure('USERNS_DISABLED');
  }
  const restricted = read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') === '1';
  const result = spawn(executable, [
    ...namespaceArgs, ...systemMountArgs, '--proc', '/proc', '--dev', '/dev',
    '--tmpfs', '/tmp', '--remount-ro', '/', '--', '/bin/true',
  ], { env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, encoding: 'utf8', timeout: 5000 });
  if (result.status === 0) return { ok: true, executable };
  const stderr = result.stderr || result.error?.message || '';
  const code = restricted && /permission denied|operation not permitted/i.test(stderr)
    ? 'APPARMOR_BLOCKED' : 'UNKNOWN';
  return failure(code, { exitCode: result.status, stderr });
}
