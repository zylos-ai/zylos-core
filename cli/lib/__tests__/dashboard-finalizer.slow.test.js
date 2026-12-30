// covers: cli/lib/self-upgrade.js cli/lib/dashboard-install.js skills/comm-bridge/scripts/sqlite-driver.js skills/dashboard/src/lib/store.js skills/dashboard/src/lib/schema.js
import { selectPm2Fixture } from './helpers/pm2-path.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { completeUpgradeFinalization } from '../self-upgrade.js';
import * as dashboardOwner from '../dashboard-install.js';
import Database from '../../../skills/comm-bridge/scripts/sqlite-driver.js';
import { Store } from '../../../skills/dashboard/src/lib/store.js';
import { TARGET_SCHEMA_VERSION } from '../../../skills/dashboard/src/lib/schema.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const maintenance = createRequire(import.meta.url)('../upgrade-maintenance.cjs');
const secret = 'synthetic-dashboard-password-do-not-forward';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-finalizer-'));
  const code = path.join(root, '.claude/skills/dashboard');
  const data = path.join(root, 'components/dashboard');
  const bin = path.join(root, 'fixture-bin');
  for (const dir of [path.join(code, 'hooks'), data, bin, path.join(root, 'pm2')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(code, 'package.json'), '{"type":"module"}');
  for (const item of ['src', 'public', 'node_modules']) fs.symlinkSync(path.join(repo, 'skills/dashboard', item), path.join(code, item), 'dir');
  fs.writeFileSync(path.join(code, 'hooks/post-install.js'), `console.log(${JSON.stringify(secret)});console.error(${JSON.stringify(secret)});if(process.env.FAIL_HOOK==='1')process.exit(1);`);
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ port: 3470, auth: { enabled: true, password: 'fixture-hash' } }));
  fs.writeFileSync(path.join(root, 'pm2/ecosystem.config.cjs'), '// Core-published fixture\n');
  fs.writeFileSync(path.join(bin, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(bin, 'pm2'), `#!${process.execPath}
import fs from 'node:fs';import path from 'node:path';
import net from 'node:net';
const root=process.env.ZYLOS_DIR, code=path.join(root,'.claude/skills/dashboard');
const args=process.argv.slice(2);
fs.appendFileSync(path.join(root,'pm2-calls'),JSON.stringify(args)+'\\n');
if(args[0]==='jlist')console.log(JSON.stringify([{name:'zylos-dashboard',pid:4242,pm2_env:{status:'online',pm_exec_path:path.join(code,'src/index.js'),pm_cwd:code}}]));
`, { mode: 0o755 });
  selectPm2Fixture(path.join(bin, 'pm2'));
  for (const item of ['home','pm2-home','tmp']) fs.mkdirSync(path.join(root,item));
  const env = { ...process.env, HOME:path.join(root,'home'), PM2_HOME:path.join(root,'pm2-home'), TMPDIR:path.join(root,'tmp'), ZYLOS_DIR: root, PATH: bin + path.delimiter + process.env.PATH };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, code, data, env };
}

async function closedLoopbackPort() {
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}

function prerequisites() {
  return {

    updateConfig: () => {}, ensureMemoryMigration: () => {}, verifyPublicationForServices: () => {}, protectedSuccess: () => {},
    startServices: () => ({ status: 'done' }), verifyServices: () => ({ status: 'done' }),
    readModeStatus: () => ({ sessionMode: 'single', transition: null }),
    restart: () => ({ ok: true, data: { result: 'accepted' } }),
    ensureLogRotation: () => ({ state: 'present' })
  };
}

for (const failHook of [false, true]) test(`finalizer child preserves JSON stdout and hides noisy hook credentials (${failHook ? 'failure' : 'success'})`, t => {
  const { root, env } = fixture(t);
  const script = `
    import {completeUpgradeFinalization} from ${JSON.stringify(path.join(repo, 'cli/lib/self-upgrade.js'))};
    import {applyDashboardRegistration} from ${JSON.stringify(path.join(repo, 'cli/lib/dashboard-install.js'))};
    const root=process.env.ZYLOS_DIR;
    const ctx={zylosDir:root,firstDashboardTakeover:true,from:'0.9.3',to:'new',servicesWereRunning:[],steps:[],mergeConflicts:[],mergedFiles:[],journal:{firstTakeover:true}};
    const deps=(${prerequisites.toString()})();
    deps.dashboardOwner={applyDashboardRegistration,applyDashboardRoute:()=>({state:'done'}),verifyDashboard:()=>({state:'ready',errors:[]})};
    process.stdout.write(JSON.stringify(await completeUpgradeFinalization(ctx,deps)));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8', timeout: 15000, env: { ...env, FAIL_HOOK: failHook ? '1' : '0' }
  });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.equal(result.success, true);
  assert.equal(result.completion.dashboard, failHook ? 'degraded' : 'ready');
  assert.equal(child.stdout.includes(secret), false);
  assert.equal(child.stderr.includes(secret), false);
  if (!failHook) assert.deepEqual(fs.readFileSync(path.join(root, 'pm2-calls'), 'utf8').trim().split('\n').map(JSON.parse).map(args => args[0]), ['jlist', 'start', 'jlist', 'save']);
});

// Finalization integration: run for Dashboard schema/takeover changes; skip
// UI-only edits. Runner isolates HOME/ZYLOS_DIR/PM2_HOME/short TMPDIR, fixture
// owns the SQLite database and uses a private pm2 stub plus loopback health port.
// No real PM2/tmux/service is started; bounded finalizer steps finish before cleanup.
test('takeover migration 20 failure restores the copy, leaves Core upgrade_complete and Dashboard degraded', async t => {
  const { root, data, env } = fixture(t);
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({port: await closedLoopbackPort(), auth: {enabled: true, password: 'fixture-hash'}}));
  const dbPath = path.join(data, 'dashboard.db');
  const store = new Store(dbPath);
  store.db.exec(`DROP TABLE group_display_names;
    DROP TABLE usage_transcripts;
    DROP INDEX idx_metric_points_group_ts;
    ALTER TABLE metric_points DROP COLUMN session_group;
    DROP INDEX idx_events_group_seq;
    DROP INDEX idx_events_group_run_seq;
    DROP INDEX idx_events_group_type_ts;
    DROP INDEX idx_events_group_run_type_agent;
    DROP TABLE core_log_cursors;
    ALTER TABLE runtime_events DROP COLUMN session_group;
    ALTER TABLE runtime_events DROP COLUMN run_id;
    DELETE FROM schema_migrations WHERE version>=20;
    CREATE TRIGGER reject_migration20 BEFORE INSERT ON schema_migrations WHEN NEW.version=20
      BEGIN SELECT RAISE(ABORT, 'fixture migration20 failed'); END;`);
  assert.equal(store.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v, 13);
  store.close();
  const transactionDir = path.join(root, 'transaction');
  fs.mkdirSync(transactionDir);
  // The cutoff copy is the rollback material for the takeover migration.
  assert.deepEqual(dashboardOwner.copyDashboardDb(root, transactionDir), { ok: true, error: null });
  const copied = fs.readFileSync(path.join(transactionDir, 'dashboard/db-copy/dashboard.db'));
  const journal = { firstTakeover: true, phase: 'compensation_closed', transactionId: 'fixture', snapshotManifestHash: 'a'.repeat(64),
    compensationCutoff: { formatVersion: 1, closed: true, transactionId: 'fixture', snapshotManifestHash: 'a'.repeat(64), closedAt: '2026-10-27T00:00:00.000Z', writer: 'finalizer' } };
  fs.writeFileSync(path.join(transactionDir, 'journal.json'), JSON.stringify(journal));
  let terminalCalls = 0, restartCalls = 0;
  const ctx = { zylosDir: root, firstDashboardTakeover: true, from: '0.9.3', to: 'new', servicesWereRunning: [], steps: [], mergeConflicts: [], mergedFiles: [],
    transactionDir, transactionId: 'fixture', journal,
    maintenance: { ...maintenance, finishTerminal: () => { terminalCalls++; } } };
  const priorPath = process.env.PATH;
  process.env.PATH = env.PATH;
  let result;
  try {
    result = await completeUpgradeFinalization(ctx, { ...prerequisites(), dashboardOwner, protectedSuccess: undefined,
      restart: () => { restartCalls++; return {ok: true, data: {result: 'accepted'}}; } });
  } finally { process.env.PATH = priorPath; }
  // The migration fails before the service is started, not inside the service.
  const pm2Calls = fs.existsSync(path.join(root, 'pm2-calls'))
    ? fs.readFileSync(path.join(root, 'pm2-calls'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  assert.equal(pm2Calls.some(args => args[0] === 'start'), false, JSON.stringify(pm2Calls));
  assert.equal(result.success, true);
  assert.equal(result.completion.install, 'done');
  assert.equal(result.completion.dashboard, 'degraded');
  assert.equal(restartCalls, 1);
  assert.equal(result.completion.sessionRestart, 'accepted');
  const registration = result.dashboard.errors.find(error => error.item === 'registration');
  assert.equal(registration?.code, 'dashboard_migration_failed', JSON.stringify(result.dashboard));
  assert.match(registration.message, /restored from the takeover copy/);
  assert.match(registration.message, /fixture migration20 failed/);
  assert.ok(result.dashboard.errors.some(error => error.code === 'health_failed'), JSON.stringify(result.dashboard));
  const persisted = JSON.parse(fs.readFileSync(path.join(transactionDir, 'journal.json'), 'utf8'));
  assert.equal(persisted.phase, 'upgrade_complete');
  assert.deepEqual(persisted.terminalEvidence, { verified: true, kind: 'code_data_services' });
  assert.equal(terminalCalls, 1);
  assert.ok(fs.readFileSync(dbPath).equals(copied), `${dbPath} changed`);
  for (const suffix of ['-wal', '-shm']) assert.equal(fs.existsSync(dbPath + suffix), false);
  const db = new Database(dbPath, { readonly: true });
  try {
    assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v, 13);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='core_log_cursors'").get(), undefined);
    assert.equal(db.pragma('table_info(runtime_events)').some(column => column.name === 'session_group'), false);
    for (const name of ['group_display_names', 'usage_transcripts', 'idx_metric_points_group_ts']) {
      assert.equal(db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name), undefined);
    }
    assert.equal(db.pragma('table_info(metric_points)').some(column => column.name === 'session_group'), false);
  } finally { db.close(); }
  assert.throws(() => new Store(dbPath), error => error.code === 'SCHEMA_UPGRADE_REQUIRED');
  // Positive control: the same takeover migration succeeds once the injected fault is removed.
  const repair = new Database(dbPath);
  repair.exec('DROP TRIGGER reject_migration20');
  repair.close();
  assert.deepEqual(dashboardOwner.migrateTakeoverDashboardDb({ zylosDir: root, transactionDir }), { state: 'migrated', version: TARGET_SCHEMA_VERSION });
  const recovered = new Store(dbPath);
  try { assert.equal(recovered.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v, TARGET_SCHEMA_VERSION); }
  finally { recovered.close(); }
});


// Independent children exercise the full fixed HTTP window without sharing fetch
// or environment mutations with another finalizer.
test('hung health headers and bodies time out after a full step window and Core continues',{concurrency:2},async t=>{
  await Promise.all([false,true].map(sendHeaders=>t.test(sendHeaders?'body never completes':'headers never arrive',async childTest=>{
    const {root,data,env}=fixture(childTest);
    let requests=0;
    const server=http.createServer((_req,res)=>{requests++;if(sendHeaders){res.writeHead(200,{'content-type':'application/json'});res.flushHeaders();}});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    childTest.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
    fs.writeFileSync(path.join(data,'config.json'),JSON.stringify({port:server.address().port}));
    fs.writeFileSync(path.join(data,'health-process.json'),JSON.stringify({pid:4242,bootId:randomUUID()}),{mode:0o600});
    const script=`
      import {completeUpgradeFinalization} from ${JSON.stringify(path.join(repo,'cli/lib/self-upgrade.js'))};
      import * as dashboardOwner from ${JSON.stringify(path.join(repo,'cli/lib/dashboard-install.js'))};
      const ctx={zylosDir:process.env.ZYLOS_DIR,from:'1.0.0',to:'new',journal:{firstTakeover:false},servicesWereRunning:[],steps:[],mergeConflicts:[],mergedFiles:[]};
      let restartCalls=0;const started=Date.now();
      const result=await completeUpgradeFinalization(ctx,{...(${prerequisites.toString()})(),dashboardOwner,
        restart:()=>{restartCalls++;return {ok:true,data:{result:'accepted'}};}});
      process.stdout.write(JSON.stringify({result,restartCalls,elapsed:Date.now()-started}));
    `;
    const child=spawn(process.execPath,['--input-type=module','-e',script],{env,stdio:['ignore','pipe','pipe'],timeout:40000});
    let stdout='',stderr='';child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
    child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk);
    const status=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
    assert.equal(status,0,stderr);
    const {result,restartCalls,elapsed}=JSON.parse(stdout);
    assert.equal(requests,1);assert.equal(result.success,true);assert.equal(result.completion.dashboard,'degraded');
    assert.deepEqual(result.dashboard.errors.map(error=>error.code),['verify_timeout']);
    assert.equal(restartCalls,1);assert.ok(elapsed>=29500 && elapsed<35000,`elapsed ${elapsed}ms`);
  })));
});
