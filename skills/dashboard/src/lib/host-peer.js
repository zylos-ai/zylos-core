import { execFile } from 'node:child_process';
import { readFile, readlink } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { promisify } from 'node:util';
import { toolPath } from '../../../comm-bridge/scripts/tool-paths.js';
import { processStartTime } from './sandbox/files.js';
import { peerPlatform } from './peer-platform.js';

const execute = promisify(execFile);
const runTool = async (file, args, timeout) => {
  if (file === 'ss') {
    file = peerPlatform().ss;
    if (!file) throw new Error('ss is unavailable');
  }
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
    .flatMap(line => {
      const match = line.trim().match(/^u_str\s+ESTAB\s+\d+\s+\d+\s+.+?\s+(-?\d+)\s+.+?\s+(-?\d+)(?:\s+users:\((.*)\))?$/);
      if (!match) return [];
      const [, local, remote, owners] = match;
      // Older iproute2 prints these 32-bit inodes as signed decimals.
      return [{ local: String(Number(local) >>> 0), remote: String(Number(remote) >>> 0), owners }];
    });
  const clients = rows.filter(row => row.remote === inode);
  if (clients.length !== 1) return null;
  const { local: remote, owners } = clients[0];
  if (!rows.some(row => row.local === inode && row.remote === remote)) return null;
  const holder = owners?.match(/^\("[^"]*",pid=(\d+),fd=(\d+)\)$/);
  if (!holder) return null;
  const [, pid, fd] = holder;
  if (await readlink('/proc/' + pid + '/fd/' + fd) !== 'socket:[' + remote + ']') return null;
  if (socket.destroyed || await socketInode(socket) !== inode) return null;
  return Number(pid);
}

function componentProcesses(list) {
  const components = new Map();
  for (const { pid, name: app, pm2_env: env } of list) {
    if (env?.status !== 'online') continue;
    // null is reserved for Core's gateway. Component names never select it.
    const gateway = app === 'sandbox-gateway' && env.ZYLOS_COMPONENT === '';
    if (!gateway && !env.ZYLOS_COMPONENT) continue;
    const name = gateway ? null : env.ZYLOS_COMPONENT;
    if (components.has(name) || env.exec_mode !== 'fork_mode' ||
        !['node', 'nodejs'].includes(basename(env.exec_interpreter || '')) ||
        !Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(env.pm_uptime)) {
      components.set(name, null);
      continue;
    }
    // Do not keep the environment returned by PM2.
    components.set(name, {
      pid, uptime: env.pm_uptime, start: processStartTime(pid),
      script: typeof env.pm_exec_path === 'string' ? env.pm_exec_path : '',
      args: Array.isArray(env.node_args) ? env.node_args : [],
    });
  }
  return components;
}

const restart = 'unsafe_node_flags: restart the component (请重启组件)';
async function checkLaunch(record, executable, run) {
  if (!['node', 'nodejs'].includes(basename(executable))) return 'not_node';
  const { pid, uptime, start, args, script } = record;
  // pm_uptime is stamped just before spawn in wall-clock milliseconds.
  // Convert kernel ticks from boot, allowing for spawn delay and tick rounding.
  const [frequency, up, cmd, env] = await Promise.all([
    run('getconf', ['CLK_TCK'], 1000),
    readFile('/proc/uptime', 'utf8'),
    readFile('/proc/' + pid + '/cmdline', 'utf8'),
    readFile('/proc/' + pid + '/environ', 'utf8'),
  ]);
  const delta = Date.now() - (Number(up.split(' ')[0]) - Number(start) / Number(frequency)) * 1000 - uptime;
  // A wall clock correction can make delta negative. PID reuse produces
  // a later launch, and exact kernel ticks must still match the snapshot.
  if (!start || !Number.isFinite(delta) || delta > 2000 ||
      processStartTime(pid) !== start) return 'start_time_mismatch: restart the component (请重启组件)';
  const options = env.split('\0').filter(value => /^(?:PM2_)?NODE_OPTIONS=/.test(value));
  const flags = [...args, ...options, cmd].join(' ').replaceAll('_', '-').replace(/["'\\]/g, '');
  const flag = '--disable-sigusr1';
  // PM2 rewrites cmdline. A PROCESS_TITLE marker proves nothing by itself.
  if (!args.includes(flag)) {
    if (script && !['.js', '.cjs', '.mjs'].includes(extname(script))) {
      return 'node_entry_requires_interpreter: use a .js/.cjs/.mjs entry or set interpreter to node, then regenerate the PM2 configuration and restart (请配置 Node 入口后重启)';
    }
    return restart;
  }
  if (/--inspect|--no-disable-sigusr1|--debug/.test(flags)) return restart;
  return null;
}

function sameLaunch(a, b) {
  return a && b && a.pid === b.pid && a.uptime === b.uptime && a.start === b.start && a.script === b.script &&
    JSON.stringify(a.args) === JSON.stringify(b.args);
}

export function createHostPeerCheck({ run = runTool, now = () => performance.now() } = {}) {
  const connections = new WeakMap();
  const refreshed = new Map();
  let processes;
  let pending;
  // Share in-flight jlist calls. The initial successful lookup does not
  // consume a component's refresh, so a prompt restart can succeed.
  async function refresh(name, pid) {
    const time = now();
    if (!pending && time - (refreshed.get(name) ?? -Infinity) < 5000) return;
    const initial = processes === undefined;
    if (!pending) {
      pending = Promise.resolve()
        .then(() => run(toolPath('pm2'), ['jlist'], 3000))
        .then(output => componentProcesses(JSON.parse(output)))
        .catch(() => null)
        .then(value => { processes = value; pending = null; });
    }
    await pending;
    if (!initial || processes?.get(name)?.pid !== pid) refreshed.set(name, time);
  }
  return async function checkHostPeer(socket, name) {
    let peerPid = null;
    let executable = null;
    const result = reason => ({ peerMatches: !reason, peerPid, executable, reason });
    if (process.platform !== 'linux') return result('linux_required');
    try {
      const previous = processes?.get(name);
      const cached = connections.get(socket);
      if (cached?.name === name && sameLaunch(cached?.record, previous) && previous.start &&
          processStartTime(previous.pid) === previous.start && !socket.destroyed) return cached.result;
      connections.delete(socket);
      try {
        peerPid = await peerOwner(socket, run);
      } catch {
        return result('ss_or_socket_unavailable');
      }
      if (!peerPid) return result('single_peer_required');
      executable = await readlink('/proc/' + peerPid + '/exe');
      const current = processes?.get(name);
      if (current?.pid !== peerPid || !current.start || current.start !== processStartTime(peerPid)) {
        await refresh(name, peerPid);
      }
      if (!processes) return result('pm2_unavailable');
      const record = processes.get(name);
      if (!record) return result('single_pm2_node_fork_required');
      if (record.pid !== peerPid) return result('peer_pid_mismatch');
      const reason = await checkLaunch(record, executable, run);
      if (reason) return result(reason);
      if (socket.destroyed || !sameLaunch(record, processes?.get(name))) return result('peer_changed');
      const verified = result(null);
      connections.set(socket, { name, record, result: verified });
      return verified;
    } catch {
      return result('process_unverifiable');
    }
  };
}

export const checkHostPeer = createHostPeerCheck();
export const checkGatewayPeer = socket => checkHostPeer(socket, null);
