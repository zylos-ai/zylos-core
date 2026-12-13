import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { removeOwnedTree } from '../../../comm-bridge/scripts/remove-owned-tree.js';

const TICK_MS = 5_000;
const STALL_MS = 60_000;
const MIN_TICKS = 10;
const MARKER_MS = 100;
const BUDGET = 3;
const BUDGET_WINDOW_MS = 3_600_000;
const HARD_EXIT_MS = 10_000;
const MAX_REPORTS = 5;

function redactReport(report) {
  // Older Node releases and individual workers can lack one of the report flags.
  delete report.environmentVariables;
  if (report.header) {
    delete report.header.networkInterfaces;
    delete report.header.host;
    delete report.header.commandLine;
  }
  if (report.libuv) {
    report.libuv = report.libuv.filter(handle => !['tcp', 'udp', 'pipe'].includes(handle.type));
  }
  for (const worker of report.workers ?? []) redactReport(worker);
  return report;
}

function writeReport(logDir, report, timestamp) {
  const excludeEnv = report.excludeEnv;
  const excludeNetwork = report.excludeNetwork;
  let snapshot;
  try {
    report.excludeEnv = true;
    report.excludeNetwork = true;
    snapshot = redactReport(report.getReport());
  } finally {
    report.excludeEnv = excludeEnv;
    report.excludeNetwork = excludeNetwork;
  }
  const name = `threadpool-wedge-${new Date(timestamp).toISOString().replaceAll(':', '-')}-${randomUUID()}.json`;
  fs.writeFileSync(path.join(logDir, name), JSON.stringify(snapshot) + '\n', { mode: 0o600, flag: 'wx' });
}

function pruneReports(logDir) {
  const reports = fs.readdirSync(logDir).filter(name => /^threadpool-wedge-.*\.json$/.test(name)).sort();
  for (const name of reports.slice(0, Math.max(0, reports.length - MAX_REPORTS))) {
    fs.unlinkSync(path.join(logDir, name));
  }
}

function reserveRestart(dataDir, timestamp) {
  const file = path.join(dataDir, 'threadpool-watchdog.json');
  let history = [];
  try {
    history = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!Array.isArray(history) || !history.every(time => Number.isFinite(time))) {
    throw new Error('invalid restart history');
  }
  const recent = history.filter(time => timestamp - time < BUDGET_WINDOW_MS);
  if (recent.length >= BUDGET) return false;

  const temporary = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify([...recent, timestamp]) + '\n', { mode: 0o600, flag: 'wx' });
  try {
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.unlinkSync(temporary);
    throw error;
  }
  return true;
}

export class ThreadpoolWatchdog {
  constructor({ dataDir, logDir = path.join(dataDir, 'logs'), timers = globalThis,
    now = () => performance.now(), wallNow = Date.now, probe = fs.promises.stat,
    writeMarker = fs.promises.writeFile, report = process.report, exit = code => process.exit(code),
    log = message => process.stderr.write(`${message}\n`) }) {
    Object.assign(this, { dataDir, logDir, timers, now, wallNow, probe, writeMarker, report, exit, log });
    this.lastOkAt = null;
    this.wedgedAt = null;
  }

  start(shutdown) {
    if (this.interval) return;
    this.shutdown = shutdown;
    this.interval = this.timers.setInterval(() => this.tick(), TICK_MS);
    this.interval.unref();
  }

  stop() {
    this.timers.clearInterval(this.interval);
    this.interval = null;
    this.pending = null;
  }

  tick() {
    if (this.wedgedAt !== null) return;
    if (!this.pending) {
      const pending = { startedAt: this.now(), ticks: 0 };
      this.pending = pending;
      const responded = () => {
        if (this.pending !== pending) return;
        this.pending = null;
        this.lastOkAt = this.wallNow();
      };
      Promise.resolve().then(() => this.probe(this.dataDir)).then(responded, responded);
      return;
    }
    const pendingMs = this.now() - this.pending.startedAt;
    this.pending.ticks += 1;
    if (pendingMs >= STALL_MS && this.pending.ticks >= MIN_TICKS) {
      this.wedgedAt = this.wallNow();
      void this.onWedge(Math.floor(pendingMs));
    }
  }

  snapshot() {
    return {
      ok: this.wedgedAt === null,
      probe_pending_ms: this.pending ? Math.floor(this.now() - this.pending.startedAt) : 0,
      last_ok_at: this.lastOkAt,
      ...(this.wedgedAt === null ? {} : { wedged_at: this.wedgedAt }),
      ...(this.kind ? { kind: this.kind } : {}),
      ...(this.restartSuppressed ? { restart_suppressed: true } : {}),
    };
  }

  noteFailure(step, error) {
    this.log(`[threadpool-watchdog] ${step} failed (${error.code || error.name})`);
  }

  async classify() {
    const root = fs.realpathSync(this.dataDir);
    const dir = fs.mkdtempSync(path.join(root, '.tp-probe-'));
    const file = path.join(dir, `marker-${process.pid}`);
    try {
      Promise.resolve().then(() => this.writeMarker(file, 'x', { mode: 0o600, flag: 'wx' })).catch(() => {});
      await new Promise(resolve => this.timers.setTimeout(resolve, MARKER_MS));
      // Presence proves dispatch. Absence only means no marker was observed within the window.
      return fs.existsSync(file) ? 'completion_lost' : 'not_dispatched';
    } finally {
      // Removing the private directory also prevents a queued open from creating a late marker.
      try {
        removeOwnedTree(root, dir);
      } catch (error) {
        // One queued exclusive (wx) write can add one marker after the scan.
        // Retrying once picks it up before removing the directory.
        if (error.code !== 'ENOTEMPTY') throw error;
        removeOwnedTree(root, dir);
      }
    }
  }

  async onWedge(pendingMs) {
    try { writeReport(this.logDir, this.report, this.wedgedAt); }
    catch (error) { this.noteFailure('report', error); }
    try { pruneReports(this.logDir); }
    catch (error) { this.noteFailure('report retention', error); }
    try { this.kind = await this.classify(); }
    catch (error) { this.noteFailure('marker', error); }

    const active = {};
    for (const type of process.getActiveResourcesInfo()) active[type] = (active[type] ?? 0) + 1;
    this.log(`[threadpool-watchdog] wedged pending_ms=${pendingMs} kind=${this.kind ?? 'unknown'} active=${JSON.stringify(active)}`);

    if (!this.interval) return;
    try {
      this.restartSuppressed = !reserveRestart(this.dataDir, this.wallNow());
    } catch (error) {
      this.noteFailure('restart history', error);
      this.restartSuppressed = true;
    }
    if (this.restartSuppressed) {
      this.log('[threadpool-watchdog] automatic restart suppressed');
      return;
    }

    let exited = false;
    const forceExit = () => {
      if (exited) return;
      exited = true;
      this.exit(1);
    };
    const deadline = this.timers.setTimeout(forceExit, HARD_EXIT_MS);
    try {
      await this.shutdown(1);
    } catch (error) {
      this.noteFailure('shutdown', error);
    } finally {
      this.timers.clearTimeout(deadline);
      forceExit();
    }
  }
}
