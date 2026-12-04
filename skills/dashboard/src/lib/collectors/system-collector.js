import os from 'node:os';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createCgroupCollector } from '../cgroup-resources.js';
import { loadCoreModule } from '../core-modules.js';

const { DEFAULT_RUNTIME } = await loadCoreModule('runtime/descriptors.js');

export function parseVmStatFreeMem(vmStatOutput) {
  const pageSizeMatch = vmStatOutput.match(/page size of (\d+) bytes/);
  const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 16384;
  const get = (label) => {
    const m = vmStatOutput.match(new RegExp(`^${label}:\\s+(\\d+)`, 'm'));
    return m ? Number(m[1]) * pageSize : 0;
  };
  return get('Pages free') + get('Pages speculative') + get('Pages inactive') + get('Pages purgeable');
}

// MemAvailable is the kernel's estimate of what can still be allocated without swapping. MemFree (os.freemem)
// leaves out reclaimable page cache, so it counts most of the file cache as used.
export function parseMeminfo(text) {
  const get = label => {
    const m = String(text).match(new RegExp(`^${label}:\\s+(\\d+)\\s+kB`, 'm'));
    return m ? Number(m[1]) * 1024 : null;
  };
  const totalBytes = get('MemTotal'), availableBytes = get('MemAvailable');
  if (!(totalBytes > 0) || availableBytes == null) return null;
  return { totalBytes, availableBytes: Math.min(availableBytes, totalBytes) };
}

export function readSwap({ platform = process.platform, readFile = fs.readFileSync, execFile = execFileSync } = {}) {
  try {
    if (platform === 'linux') {
      const text = readFile('/proc/meminfo', 'utf8');
      const total = text.match(/^SwapTotal:\s+(\d+)\s+kB/m);
      const free = text.match(/^SwapFree:\s+(\d+)\s+kB/m);
      if (total && free) return { totalBytes: Number(total[1]) * 1024, usedBytes: Math.max(0, total[1] - free[1]) * 1024 };
    }
    if (platform === 'darwin') {
      const text = execFile('sysctl', ['-n', 'vm.swapusage'], { encoding: 'utf8', timeout: 3000 });
      const bytes = label => {
        const match = text.match(new RegExp(`\\b${label}\\s*=\\s*(\\d+(?:\\.\\d+)?)([KMGT])`));
        return match ? Number(match[1]) * 1024 ** ('KMGT'.indexOf(match[2]) + 1) : null;
      };
      const totalBytes = bytes('total'), usedBytes = bytes('used');
      if (totalBytes !== null && usedBytes !== null) return { totalBytes, usedBytes };
    }
  } catch { /* The current sample is unavailable. */ }
  return null;
}

/** Read memory and paging together so macOS only needs one vm_stat invocation. */
export function readMemorySample({ platform = process.platform, readFile = fs.readFileSync, execFile = execFileSync } = {}) {
  const reading = { memory: null, swapCounters: null, psiAvg300: null, pressureLevel: null };
  if (platform === 'linux') {
    try { reading.memory = parseMeminfo(readFile('/proc/meminfo', 'utf8')); } catch { /* Unavailable. */ }
    try {
      const text = readFile('/proc/vmstat', 'utf8');
      const swapIn = text.match(/^pswpin\s+(\d+)$/m);
      const swapOut = text.match(/^pswpout\s+(\d+)$/m);
      if (swapIn && swapOut) reading.swapCounters = { in: Number(swapIn[1]), out: Number(swapOut[1]) };
    } catch { /* Unavailable. */ }
    try {
      const text = readFile('/proc/pressure/memory', 'utf8');
      const match = text.match(/^some\s+.*\bavg300=(\d+(?:\.\d+)?)(?=\s|$)/m);
      if (match) reading.psiAvg300 = Number(match[1]);
    } catch { /* PSI is optional. */ }
    return reading;
  }

  reading.memory = { totalBytes: os.totalmem(), availableBytes: os.freemem() };
  if (platform === 'darwin') {
    try {
      const text = execFile('vm_stat', { encoding: 'utf8', timeout: 3000 });
      reading.memory.availableBytes = parseVmStatFreeMem(text);
      const swapIn = text.match(/^Swapins:\s+(\d+)/m);
      const swapOut = text.match(/^Swapouts:\s+(\d+)/m);
      if (swapIn && swapOut) reading.swapCounters = { in: Number(swapIn[1]), out: Number(swapOut[1]) };
    } catch { /* Keep the OS memory fallback. */ }
    try {
      const text = execFile('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { encoding: 'utf8', timeout: 3000 }).trim();
      if (/^[124]$/.test(text)) reading.pressureLevel = Number(text);
    } catch { /* Pressure level is optional. */ }
  }
  return reading;
}

export class SystemCollector {
  constructor(store, config, { readMemorySample: readMemoryNow = readMemorySample, readSwap: readSwapNow = readSwap,
    cgroupCollector = createCgroupCollector() } = {}) {
    this.store = store;
    this.config = config;
    this._readMemory = readMemoryNow;
    this._readSwap = readSwapNow;
    this._cgroup = cgroupCollector;
    this._cache = null;
    this._timer = null;
    this._onUpdate = null;
    this._prevCpuTimes = null;
    this._prevSwapCounters = null;
  }

  async collect() {
    const now = new Date().toISOString();
    const collectedAt = Date.now();
    const runtime = this.config.runtime || DEFAULT_RUNTIME;
    const data = {};

    try {
      const cpuInfo = os.cpus();
      const cpuCount = cpuInfo.length || 1;
      const curTimes = { idle: 0, total: 0 };
      for (const core of cpuInfo) {
        const t = core.times;
        curTimes.idle += t.idle;
        curTimes.total += t.user + t.nice + t.sys + t.idle + t.irq;
      }

      if (this._prevCpuTimes) {
        const idleDelta = curTimes.idle - this._prevCpuTimes.idle;
        const totalDelta = curTimes.total - this._prevCpuTimes.total;
        data.cpu_pct = totalDelta > 0 ? (1 - idleDelta / totalDelta) * 100 : 0;

        data.cpu_count = cpuCount;
      }

      this._prevCpuTimes = curTimes;
    } catch (err) {
      process.stderr.write(`[system-collector] CPU error: ${err.message}\n`);
    }

    const hostMemory = this._readMemory();
    const { memory } = hostMemory;
    if (memory) {
      data.mem_total_bytes = memory.totalBytes;
      data.mem_used_bytes = memory.totalBytes - memory.availableBytes;
    }

    const swap = this._readSwap();
    data.swap_total_bytes = swap?.totalBytes ?? null;
    data.swap_used_bytes = swap?.usedBytes ?? null;
    // Each controller chooses its own source. An unreadable limit is unknown,
    // never evidence that a container controller is unlimited.
    this._cgroup.sample();
    const cgroup = this._cgroup.read();
    data.cgroup_version = cgroup.cgroup_version;
    const host = cgroup.cgroup_version === 'none';
    const cpuHost = host || cgroup.cpu_limit_cores === null && !cgroup.errors?.includes('cpu_limit_unreadable');
    const memHost = host || cgroup.mem_total_bytes === null && !cgroup.errors?.includes('memory_limit_unreadable');
    data.cpu_source = cpuHost ? 'host' : 'container';
    data.mem_source = memHost ? 'host' : 'container';
    data.resource_scope = cpuHost === memHost ? data.cpu_source : 'mixed';
    if (!cpuHost) {
      data.cpu_pct = cgroup.cpu_pct;
      data.cpu_count = cgroup.cpu_limit_cores;
      data.cpu_usage_cores = cgroup.cpu_usage_cores;
    }
    if (!memHost) {
      data.mem_used_bytes = cgroup.mem_used_bytes;
      data.mem_total_bytes = cgroup.mem_total_bytes;
      data.mem_pct = cgroup.mem_pct;
    } else {
      data.mem_pct = data.mem_total_bytes > 0 ? +((data.mem_used_bytes / data.mem_total_bytes) * 100).toFixed(2) : null;
    }

    const { swapCounters = null, psiAvg300 = null } = memHost ? hostMemory : cgroup;
    const pagingSource = memHost ? 'host' : cgroup.cgroup_version;
    const previous = this._prevSwapCounters;
    this._prevSwapCounters = swapCounters && { ...swapCounters, source: pagingSource };
    const comparable = previous?.source === pagingSource && swapCounters &&
      swapCounters.in >= previous.in && swapCounters.out >= previous.out;
    data.swap_in_pages = comparable ? swapCounters.in - previous.in : null;
    data.swap_out_pages = comparable ? swapCounters.out - previous.out : null;
    data.memory_psi_avg300 = psiAvg300;
    data.memory_pressure_level = memHost ? hostMemory.pressureLevel : null;

    try {
      const stats = fs.statfsSync(this.config.zylosDir);
      const totalBytes = stats.blocks * stats.bsize;
      const availBytes = stats.bavail * stats.bsize;
      data.disk_total_bytes = totalBytes;
      data.disk_free_bytes = availBytes;
      data.disk_used_pct = totalBytes > 0 ? (1 - availBytes / totalBytes) * 100 : 0;

    } catch (err) {
      process.stderr.write(`[system-collector] Disk error: ${err.message}\n`);
    }

    const dims = {
      resource_scope: data.resource_scope,
      cgroup_version: data.cgroup_version,
      cpu_source: data.cpu_source, mem_source: data.mem_source,
      cpu_pct: data.cpu_source === 'container' ? data.cpu_pct : (data.cpu_pct ?? 0),
      cpu_count: data.cpu_source === 'container' ? data.cpu_count : (data.cpu_count ?? (os.cpus().length || 1)),
      cpu_usage_cores: data.cpu_usage_cores ?? null,
      mem_used_bytes: data.mem_used_bytes ?? null,
      mem_total_bytes: data.mem_total_bytes ?? null,
      mem_used_mb: data.mem_used_bytes != null ? +(data.mem_used_bytes / 1024 / 1024).toFixed(2) : null,
      mem_total_mb: data.mem_total_bytes != null ? +(data.mem_total_bytes / 1024 / 1024).toFixed(2) : null,
      mem_used_pct: data.mem_pct,
      swap_used_bytes: data.swap_used_bytes,
      swap_total_bytes: data.swap_total_bytes,
      disk_used_pct: data.disk_used_pct ?? null,
      disk_free_bytes: data.disk_free_bytes ?? null,
      disk_free_gb: data.disk_free_bytes != null ? +(data.disk_free_bytes / 1024 / 1024 / 1024).toFixed(2) : null,
      path: this.config.zylosDir
    };
    this.store.insertMetric({
      timestamp: now,
      runtime,
      metric_name: 'system_summary',
      // The summary row requires a numeric value; nullable gauges and scope
      // remain in dimensions and the live cache.
      metric_value: dims.cpu_pct ?? 0,
      dimensions: dims,
      source: 'system',
      confidence: 'actual'
    });

    this._cache = { ...data, collectedAt };

    this.store.upsertSourceHealth('system_sampler', 'collector_liveness', 'healthy', {
      last_success: now
    });

    if (this._onUpdate) this._onUpdate(this._cache);
  }

  async warmup() {
    await this.collect();
    await new Promise((r) => setTimeout(r, 200));
    await this.collect();
  }

  getLatestSystemData() {
    return this._cache;
  }

  start(intervalMs = 30_000) {
    this.stop();
    this._timer = setInterval(() => this.collect(), intervalMs);
    this._timer.unref();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}
