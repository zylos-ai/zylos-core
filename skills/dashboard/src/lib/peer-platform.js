import { accessSync, constants } from 'node:fs';

const SYSTEM_SS = ['/usr/bin/ss', '/bin/ss', '/usr/sbin/ss', '/sbin/ss'];

function isExecutable(file) {
  try { accessSync(file, constants.X_OK); return true; }
  catch { return false; }
}

export function peerPlatform({ platform = process.platform, executable = isExecutable } = {}) {
  if (platform !== 'linux') return { ss: null, reason: 'linux_required' };
  const ss = SYSTEM_SS.find(file => executable(file));
  return ss ? { ss, reason: null } : { ss: null, reason: 'ss_or_socket_unavailable' };
}

export async function hostPeerAvailability(readProcesses, platform = peerPlatform) {
  const { reason } = platform();
  if (reason) return { available: false, reason };
  try {
    if (Array.isArray(await readProcesses())) return { available: true, reason: null };
  } catch { /* PM2 did not provide its process list. */ }
  return { available: false, reason: 'pm2_unavailable' };
}
