import { execFileSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';

function procSkipReason() {
  if (process.platform !== 'linux') return 'requires Linux /proc';
  try {
    accessSync('/proc/self/fd', constants.R_OK | constants.X_OK);
    accessSync('/proc/uptime', constants.R_OK);
  } catch (error) {
    if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) return 'requires readable Linux /proc';
    throw error;
  }
  return false;
}

export const linuxProcSkip = procSkipReason();

function realPeerSkipReason() {
  if (linuxProcSkip) return linuxProcSkip;
  try {
    execFileSync('ss', ['-V'], { stdio: 'ignore', timeout: 2000 });
  } catch (error) {
    if (error.code === 'ENOENT') return 'requires ss from iproute2 (not found on PATH)';
    throw error;
  }
  return false;
}

export const realPeerSkip = realPeerSkipReason();
