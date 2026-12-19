import fs from 'node:fs';
import path from 'node:path';

const missing = { found: false };

function quotaV2(read, directory) {
  const input = read(path.join(directory, 'cpu.max'));
  const [quota, period, extra] = input?.split(/\s+/) ?? [];
  if (extra !== undefined || !(Number(period) > 0) || !Number.isFinite(Number(period))) return missing;
  if (quota === 'max') return { found: true, limitCores: null };
  return quotaResult(quota, period);
}

function quotaResult(quota, period) {
  const cores = Number(quota) / Number(period);
  return cores > 0 && Number.isFinite(cores) ? { found: true, limitCores: cores } : missing;
}

function quotaV1(read, directory) {
  const quota = read(path.join(directory, 'cpu.cfs_quota_us'));
  if (Number(quota) < 0) return { found: true, limitCores: null };
  return quotaResult(quota, read(path.join(directory, 'cpu.cfs_period_us')));
}

function tightestQuota(read, readQuota, root, group) {
  if (!group?.startsWith('/') || group.split('/').includes('..')) return readQuota(read, root);
  let result = missing;
  let directory = path.resolve(root, '.' + group);
  while (true) {
    const quota = readQuota(read, directory);
    if (quota.found && (!result.found || (quota.limitCores !== null &&
      (result.limitCores === null || quota.limitCores < result.limitCores)))) result = quota;
    if (directory === root) return result;
    const parent = path.dirname(directory);
    const relative = path.relative(root, parent);
    if (parent === directory || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') return result;
    directory = parent;
  }
}

/** Read the tightest CPU quota visible between this process and the cgroup mount root. */
export function readCgroupCpuQuota({
  cgroupRoot = '/sys/fs/cgroup',
  rootOnly = false,
  readFile = file => fs.readFileSync(file, 'utf8'),
} = {}) {
  const read = file => {
    try { return String(readFile(file)).trim(); }
    catch { return null; }
  };
  const memberships = rootOnly ? [] : (read('/proc/self/cgroup') ?? '').split('\n').map(line => line.split(':'));
  const root = path.resolve(cgroupRoot);
  const v2Group = memberships.find(([id, controllers]) => id === '0' && controllers === '')?.[2];
  const v2 = tightestQuota(read, quotaV2, root, v2Group);
  if (v2.found) return v2;
  const v1Group = memberships.find(([, controllers]) => controllers?.split(',').includes('cpu'))?.[2];
  for (const mount of ['cpu', 'cpu,cpuacct', 'cpuacct,cpu']) {
    const v1 = tightestQuota(read, quotaV1, path.join(root, mount), v1Group);
    if (v1.found) return v1;
  }
  return missing;
}
