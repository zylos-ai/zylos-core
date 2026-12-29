import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import Database from 'better-sqlite3';
import { createStore } from '../../c4-v2-store.js';
import { SupervisorRunEndings } from '../../../../activity-monitor/scripts/supervisor-run-endings.js';
import { createRouter } from '../../router/scheduler.js';
import { tmuxNameForGroup } from '../../../../../cli/lib/session-group-paths.js';

const [directory, phase, boundary] = process.argv.slice(2);
let now = 1800000000000;
const database = new Database(path.join(directory, 'c4.db'));
const store = createStore(database, { now: () => now, validateComponent: () => true,
  readConfig: () => ({ state: 'ok', config: { runtime: 'claude', session_mode: 'multi' } }), validateModel: () => true });
const file = name => path.join(directory, name);
const readScene = () => JSON.parse(fs.readFileSync(file('scene.json'), 'utf8'));
const record = (event, fields = {}) => fs.appendFileSync(file('events.jsonl'), JSON.stringify({ phase, event, ...fields }) + '\n');
function barrier(name) {
  if (phase !== 'crash' || name !== boundary) return;
  // Write then rename: the parent reads barrier.json as soon as it exists.
  fs.writeFileSync(file('barrier.json.tmp'), JSON.stringify({ name, pid: process.pid }));
  fs.renameSync(file('barrier.json.tmp'), file('barrier.json'));
  // A synchronous test barrier freezes the exact observed production boundary.
  // Parent SIGKILLs this process; no graceful cleanup or finally block runs.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
  database.close(); process.exit(2);
}
function publishReady(scene) {
  const recovery = store.insertControl('recovery', { sessionGroup: 'a', priority: 0, bypassState: true, appendAckSuffix: false });
  const prompt = store.insertControl('startup', { sessionGroup: 'a', priority: 2, appendAckSuffix: false });
  scene.a.ready = true;
  scene.a.current = { runId: scene.a.runId, sessionId: scene.a.sessionId, startupControlIds: [prompt.id] };
  fs.writeFileSync(file('scene.json'), JSON.stringify(scene));
  record('ready', { recoveryId: recovery.id, promptId: prompt.id });
}
let router;
let done = false;
const db = { ...store,
  getControlById: id => database.prepare('SELECT * FROM control_queue WHERE id=?').get(id),
  expireTimedOutControls: seconds => database.prepare("UPDATE control_queue SET status='timeout' WHERE status IN ('pending','running') AND ack_deadline_at<?").run(seconds).changes,
  cleanupControlQueue: () => {},
  recoverOrphanRunning: () => { record('recover'); return store.recoverOrphanRunning(); },
  claimConversation: id => { const result = store.claimConversation(id); if (result) barrier('claimed'); return result; },
  expirePendingControls: options => { barrier('reserved'); const result = store.expirePendingControls(options); barrier('old-controls-expired'); return result; },
};
router = createRouter({ db, now: () => now,
  readSessionMode: () => ({ mode: 'multi', keyPresent: true }),
  readLiveIdentities: async groups => new Map(groups.map(group => [group, readScene()[group] ?? { present: false, ready: false }])),
  readLiveIdentity: async group => readScene()[group] ?? { present: false, ready: false },
  listGroupTmuxSessions: async () => Object.entries(readScene()).map(([sessionGroup, live]) => ({ sessionGroup, tmuxName: live.tmuxName })),
  readCurrentSession: async group => readScene()[group]?.current,
  readRuntimeHealth: () => ({ health: 'ok' }),
  session: { launch: async input => {
    const scene = readScene();
    if (scene.a) { record('duplicate-launch'); throw Object.assign(Error('duplicate scene'), { code: 'NAME_CONFLICT' }); }
    record('launch', { runId: input.runId });
    scene.a = { present: true, ready: false, runtime: 'claude', tmuxName: tmuxNameForGroup('a'),
      runId: input.runId, sessionId: `session-${input.runId}`, createdAt: now / 1000 };
    fs.writeFileSync(file('scene.json'), JSON.stringify(scene));
    barrier('scene-created');
    publishReady(scene); barrier('ready-published');
  }, stop: async () => { record('unexpected-stop'); throw Error('fixture scene must be adopted'); } },
  submit: async () => { throw Error('healthy runtime must not register'); },
  deliverControl: async row => {
    record('control', { id: row.id, content: row.content });
    database.prepare("UPDATE control_queue SET status='done' WHERE id=? AND status='running'").run(row.id);
  },
  deliverConversation: async (row, live) => {
    barrier('startup-controls-delivered'); record('paste', { id: row.id }); barrier('business-pasted');
    store.markDelivered(row.id, { sessionId: live.sessionId }); record('settled', { id: row.id });
    if (phase === 'restart' && !done) {
      done = true;
      setImmediate(async () => { await router.stop(); database.close(); process.disconnect(); });
    }
  },
  findLegacySessions: async () => [], advanceLegacy: async () => {},
  diagnostic: (event, fields) => record(event, fields), alert: (event, fields) => record('alert', { alert: event, ...fields }),
}, { poolSize: () => 1, readyTimeoutMs: 1000, pollIntervalMs: 5 });
await router.initialize();
if (phase === 'restart') {
  process.send({ initialized: true });
  await once(process, 'message');
  const scene = readScene();
  // This fixture hook is outside Router: finish a pre-existing process startup
  // only after restart has observed the persisted unready scene.
  if (scene.a && !scene.a.ready) publishReady(scene);
  if (!scene.a) {
    const slot=store.listSlotOccupancy().find(row=>row.sessionGroup==='a');
    if (!slot || slot.state!=='running') throw Error('Crashed Router lost occupancy');
    for(let i=0;i<2;i++){router.tick();await router.idle();}
    if(readScene().a) throw Error('Restart launched before orphan slot cleanup');
    now = Math.max(now, slot.createdAt * 1000);
    const supervisor = new SupervisorRunEndings({
      db: store, now: () => now, readIdentity: group => readScene()[group] ?? { present: false },
    });
    const context = { configuration: { mode: 'multi' }, scenes: [] };
    await supervisor.prune(context);
    now += 29_999;
    await supervisor.prune(context);
    if (!store.listSlotOccupancy().some(row => row.runId === slot.runId)) throw Error('Premature orphan removal');
    now += 1;
    await supervisor.prune(context);
    if (store.listSlotOccupancy().some(row => row.runId === slot.runId)) throw Error('Orphan slot cleanup failed');
    record('orphan-pruned',{runId:slot.runId});
  }
}
await router.start();
