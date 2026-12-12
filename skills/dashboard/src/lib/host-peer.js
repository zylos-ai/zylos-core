import { execFile } from 'node:child_process';
import { readFile, readlink } from 'node:fs/promises';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { processStartTime } from './sandbox/files.js';

const execute = promisify(execFile);
const runTool = async (file, args, timeout) => {
  const { stdout } = await execute(file, args, { timeout, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 });
  return stdout;
};

async function socketInode(socket) {
  const fd = socket._handle?.fd;
  if (!Number.isInteger(fd) || fd < 0) return null;
  const link = await readlink('/proc/self/fd/' + fd);
  return link.match(/^socket:\[(\d+)\]$/)?.[1];
}

// The row whose remote inode matches our accepted socket belongs to the
// client. Check its reported file descriptor as well as the reverse row.
async function peerOwner(socket, run) {
  const inode = await socketInode(socket);
  if (!inode) return null;
  const rows = (await run('ss', ['-xpnH'], 1500)).split('\n')
    .map(line => line.trim().match(/^u_str\s+ESTAB\s+\d+\s+\d+\s+.+?\s+(\d+)\s+.+?\s+(\d+)(?:\s+users:\((.*)\))?$/))
    .filter(Boolean);
  const clients = rows.filter(row => row[2] === inode);
  if (clients.length !== 1) return null;
  const [, remote, , owners] = clients[0];
  if (!rows.some(row => row[1] === inode && row[2] === remote)) return null;
  const holder = owners?.match(/^\("[^"]*",pid=(\d+),fd=(\d+)\)$/);
  if (!holder) return null;
  const [, pid, fd] = holder;
  if (await readlink('/proc/' + pid + '/fd/' + fd) !== 'socket:[' + remote + ']') return null;
  if (socket.destroyed || await socketInode(socket) !== inode) return null;
  return Number(pid);
}

function componentProcesses(list) {
  const components = new Map();
  for (const { pid, pm2_env: env } of list) {
    const name = env?.ZYLOS_COMPONENT;
    if (!name || env.status !== 'online') continue;
    if (components.has(name) || env.exec_mode !== 'fork_mode' ||
        !['node', 'nodejs'].includes(basename(env.exec_interpreter || '')) ||
        !Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(env.pm_uptime)) {
      components.set(name, null);
      continue;
    }
    // Do not keep the environment returned by PM2.
    components.set(name, {
      pid, uptime: env.pm_uptime, start: processStartTime(pid),
      args: Array.isArray(env.node_args) ? env.node_args : [],
    });
  }
  return components;
}

const restart = 'unsafe_node_flags: restart the component (请重启组件)';
async function checkLaunch(record, executable, run) {
  if (!['node', 'nodejs'].includes(basename(executable))) return 'not_node';
  const { pid, uptime, start, args } = record;
  // pm_uptime is stamped just before spawn in wall-clock milliseconds.
  // Convert kernel ticks from boot, allowing for spawn delay and tick rounding.
  const [frequency, up, cmd, env] = await Promise.all([
    run('getconf', ['CLK_TCK'], 1000),
    readFile('/proc/uptime', 'utf8'),
    readFile('/proc/' + pid + '/cmdline', 'utf8'),
    readFile('/proc/' + pid + '/environ', 'utf8'),
  ]);
  const delta = Date.now() - (Number(up.split(' ')[0]) - Number(start) / Number(frequency)) * 1000 - uptime;
  if (!start || !Number.isFinite(delta) || delta < -100 || delta > 2000 ||
      processStartTime(pid) !== start) return 'start_time_mismatch';
  const options = env.split('\0').filter(value => /^(?:PM2_)?NODE_OPTIONS=/.test(value));
  const flags = [...args, ...options, cmd].join(' ').replaceAll('_', '-').replace(/["'\\]/g, '');
  const flag = '--disable-sigusr1';
  if (!args.includes(flag) || !cmd.split(/[\s\0]+/).includes(flag) ||
      /--inspect|--no-disable-sigusr1|--debug/.test(flags)) return restart;
  return null;
}

export function createHostPeerCheck({ run = runTool, now = () => performance.now() } = {}) {
  const connections = new WeakMap();
  let updated = -Infinity;
  let processes;
  let pending;
  // jlist covers every component. Coalesce concurrent refreshes and bound
  // misses globally so changing the claimed component cannot increase load.
  async function snapshot() {
    if (!pending && now() - updated >= 5000) {
      updated = now();
      pending = run('pm2', ['jlist'], 3000)
        .then(output => componentProcesses(JSON.parse(output)))
        .catch(() => null)
        .then(value => { processes = value; pending = null; });
    }
    await pending;
    return processes;
  }
  return async function checkHostPeer(socket, name) {
    let peerPid = null;
    let executable = null;
    const result = reason => ({ peerMatches: !reason, peerPid, executable, reason });
    if (process.platform !== 'linux') return result('linux_required');
    try {
      const list = await snapshot();
      const record = list?.get(name);
      const cached = connections.get(socket);
      if (record && cached?.name === name && cached.pid === record.pid &&
          cached.uptime === record.uptime && cached.start === record.start &&
          record.start && processStartTime(record.pid) === record.start &&
          cached.args === JSON.stringify(record.args) && !socket.destroyed) return cached.result;
      connections.delete(socket);
      try {
        peerPid = await peerOwner(socket, run);
      } catch {
        return result('ss_or_socket_unavailable');
      }
      if (!peerPid) return result('single_peer_required');
      executable = await readlink('/proc/' + peerPid + '/exe');
      if (!list) return result('pm2_unavailable');
      if (!record) return result('single_pm2_node_fork_required');
      if (record.pid !== peerPid) return result('peer_pid_mismatch');
      const reason = await checkLaunch(record, executable, run);
      if (reason) return result(reason);
      if (socket.destroyed || processes !== list) return result('peer_changed');
      const verified = result(null);
      connections.set(socket, { name, ...record, args: JSON.stringify(record.args), result: verified });
      return verified;
    } catch {
      return result('process_unverifiable');
    }
  };
}

export const checkHostPeer = createHostPeerCheck();
