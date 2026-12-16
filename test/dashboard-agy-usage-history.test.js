import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getDashboardRuntime } from '../skills/dashboard/src/lib/runtime/index.js';
import { getDataDir, loadConfig } from '../skills/dashboard/src/lib/config.js';
import { Store } from '../skills/dashboard/src/lib/store.js';
import { HistoryService } from '../skills/dashboard/src/lib/history/history-service.js';
import { DEFERRED_LINE_BYTES } from '../skills/dashboard/src/lib/history/session-log-index.js';
import { UsageTranscripts } from '../skills/dashboard/src/lib/collectors/usage-transcripts.js';
import { usagePricing, usageSummary } from '../skills/dashboard/src/lib/workbench/usage-api.js';
import { readSnapshotEvents } from '../skills/dashboard/src/lib/workbench/snapshot-events.js';
import { transcript } from '../cli/lib/runtime/agy/usage.js';

const runtime = 'agy';
const sessionId = 'native-session';
const sessionGroup = 'dashboard:private';
const model = 'gemini-4-neon-high';
const now = new Date('2026-12-07T00:00:00Z');
const sample = new URL('./fixtures/agy/transcript.jsonl', import.meta.url);

function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dashboard-')));
  const homeDir = path.join(root, 'home');
  const file = transcript.pathForSession({ home: homeDir }, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.copyFileSync(sample, file);
  const full = path.join(path.dirname(file), 'transcript_full.jsonl');
  fs.copyFileSync(sample, full);
  const store = new Store(path.join(root, 'dashboard.db'));
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const stamp = '2026-12-06T15:33:00.000Z';
  store.insertEvent({
    id: 'start', ingest_id: 'start', timestamp: stamp, source: 'core-log',
    runtime, session_id: sessionId, session_group: sessionGroup, run_id: 'run',
    event_type: 'session_start', category: 'session', metadata: { transcript_path: full },
  });
  return { file, full, store, homeDir, zylosDir: root };
}

test('AGY text clears the nudge marker and is ingested only once across replay', async t => {
  const { file, store, ...config } = setup(t);
  const { collector } = await getDashboardRuntime(runtime);
  const transcripts = new UsageTranscripts(store, config, { collectors: { [runtime]: collector }, now: () => +now });
  const instance = collector.create(store, config, { transcripts });
  const second = '2026-12-06T15:34:42';
  const nudge = Date.parse(second + '.006Z');
  const base = { created_at: second + 'Z' };
  const model = { ...base, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE' };
  fs.writeFileSync(file, JSON.stringify({ ...base, type: 'USER_INPUT', step_index: 14 }) + '\n');
  store.insertEvent({
    id: 'nudge', ingest_id: 'nudge', timestamp: new Date(nudge).toISOString(),
    runtime, session_id: sessionId, session_group: sessionGroup, run_id: 'run',
    event_type: 'no_response_nudge', category: 'session', source: 'core-log',
  });
  const marker = () => readSnapshotEvents(store, {
    at: nudge + 2000, requests: [{ sessionGroup, runId: 'run', working: true }],
  }).groups.get(sessionGroup).nudgeSince;
  const events = () => store.queryEvents({ types: ['assistant_message'], sessionId });
  assert.equal(marker(), nudge);
  assert.equal(await instance.collect(), 0);
  fs.appendFileSync(file, [
    { ...model, step_index: 15, thinking: 'A private thought' },
    { ...model, step_index: 16, status: 'ERROR', content: 'Failed output' },
  ].map(JSON.stringify).join('\n') + '\n');
  await instance.collect();
  assert.equal(marker(), nudge);
  assert.deepEqual(events(), []);
  fs.appendFileSync(file, JSON.stringify({ ...model, step_index: 17, content: 'Reply for example@example.test' }) + '\n');
  await instance.collect();
  assert.equal(marker(), null);
  const [event] = events();
  assert.equal(event.ingest_id, `agy-${sessionId}-17`);
  assert.equal(event.timestamp, second + '.999Z');
  assert.equal(event.summary, 'Reply for [EMAIL]');
  store.updateUsageTranscript(file, { byte_offset: 0, now: now.toISOString() });
  await collector.create(store, config, { transcripts }).collect();
  assert.equal(events().length, 1);
});

// Private fixture files and SQLite cover default and overridden prices, unknown
// models and replay. Run for discovery, usage metrics or pricing changes. Skip
// for UI-only changes. No child processes or network.
test('native planner steps keep split token counts and do not charge twice on replay', async t => {
  const { collector, pricing: adapterPricing } = await getDashboardRuntime(runtime);
  const scenarios = [
    { model, expectedCost: 0.045951 },
    { model, override: { input: 2, output: 8, cacheRead: 0.5, cacheCreation: 0 }, expectedCost: 0.071294 },
    { model: 'gemini-pro-orchestrator-neon', expectedCost: null },
  ];
  for (const scenario of scenarios) {
    const { file, full, store, homeDir, zylosDir } = setup(t);
    if (scenario.model !== model) {
      const records = fs.readFileSync(file, 'utf8').replaceAll(model, scenario.model);
      fs.writeFileSync(file, records);
    }
    if (scenario.override) {
      const dataDir = getDataDir(zylosDir);
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
        runtimeModelPrices: { [runtime]: { 'gemini-4-neon': scenario.override } },
      }));
    }
    const config = { ...loadConfig({ zylosDir, pricing: { [runtime]: adapterPricing } }), homeDir };
    const transcripts = new UsageTranscripts(store, config, { collectors: { [runtime]: collector }, now: () => +now });
    const instance = collector.create(store, config, { transcripts });
    assert.equal(await instance.collect(), 2);
    assert.equal(store.getUsageTranscript(full), null);
    assert.equal(store.getUsageTranscript(file).byte_offset, fs.statSync(file).size);
    store.updateUsageTranscript(file, { byte_offset: 0, now: now.toISOString() });
    assert.equal(await instance.collect(), 0);

    const { sevenDay: { byRuntime } } = usageSummary(store, { now, tz: 'Asia/Singapore', group: sessionGroup });
    const counts = byRuntime[runtime];
    assert.equal(counts.inputTokens, 111659);
    assert.equal(counts.cacheReadTokens, 106160);
    assert.equal(counts.outputTokens, 902);
    const pricing = usagePricing(store, { now, tz: 'Asia/Singapore' });
    if (scenario.expectedCost === null) {
      assert.equal(pricing.models.length, 0);
      assert.deepEqual(pricing.unmatched, [{ runtime, model: scenario.model, tokens: 112561 }]);
    } else {
      assert.equal(pricing.unmatched.length, 0);
      assert.equal(pricing.models.length, 1);
      assert.equal(pricing.models[0].model, scenario.model);
      assert.ok(Math.abs(pricing.models[0].cost - scenario.expectedCost) < 1e-12);
    }
  }
});

async function requestHistory(service, route, query) {
  const url = new URL(`http://localhost/api/observer/history/${route}?${new URLSearchParams(query)}`);
  let status;
  let body;
  await service.handle({ method: 'GET' }, {
    apiPath: url.pathname, writeHead(code) { status = code; }, end(text) { body = text; },
  }, url);
  return { status, body: JSON.parse(body) };
}

// History HTTP handler with in-process response and private SQLite. Run when
// history routing, scope or transcript projection changes. Skip pricing-only
// edits. No listening sockets, service processes or live instance directories.
test('native history projects conversation text within its group and excludes thinking', async t => {
  const { file, store, homeDir, zylosDir } = setup(t);
  const records = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  records[0].thinking = 'private_thinking_fixture';
  records[0].content = 'answer zylos_st_synthetic_sensitive_fixture_abcdefghijk';
  const toolStep = fs.readFileSync(new URL('./fixtures/agy/tool-step.jsonl', import.meta.url), 'utf8');
  fs.writeFileSync(file, toolStep + records.map(record => JSON.stringify(record)).join('\n') + '\n');
  const service = new HistoryService({
    config: { runtime, homeDir, zylosDir }, store, readGroupKey: async () => {},
  });
  t.after(() => service.close());

  const scope = { session_group: sessionGroup, session: sessionId };
  const listing = await requestHistory(service, 'sessions', { session_group: sessionGroup });
  assert.equal(listing.status, 200);
  assert.deepEqual(listing.body.items.map(item => item.id), [sessionId]);
  const entries = await requestHistory(service, 'entries', { ...scope, internal: 'true' });
  assert.equal(entries.status, 200);
  assert.deepEqual(entries.body.items.map(item => item.kind), ['tool', 'text', 'inbound', 'text']);
  const [tool, first] = entries.body.items;
  assert.equal(tool.name, 'run_command');
  assert.equal(JSON.parse(tool.fields.input.preview).WaitMsBeforeAsync, '5000');
  const content = await requestHistory(service, 'content', { ...scope, entry: first.id, field: 'body' });
  assert.equal(content.status, 200);
  assert.match(content.body.text, /answer/);
  assert.doesNotMatch(content.body.text, /synthetic_sensitive_fixture|private_thinking_fixture/);
  assert.doesNotMatch(JSON.stringify(entries.body), /synthetic_sensitive_fixture|private_thinking_fixture/);
  assert.equal((await requestHistory(service, 'entries', { ...scope, session_group: 'origin' })).status, 404);
});

// Normal history detail handler with private files and SQLite. Run for native
// history sanitization or deferred detail changes. Skip pricing and UI edits.
test('oversized native history details exclude thinking and preserve projected fields', async t => {
  const { file, store, homeDir, zylosDir } = setup(t);
  const toolStep = new URL('./fixtures/agy/tool-step.jsonl', import.meta.url);
  const record = JSON.parse(fs.readFileSync(toolStep, 'utf8'));
  const privateText = 'private_deferred_thinking_fixture';
  record.thinking = privateText + 'x'.repeat(DEFERRED_LINE_BYTES);
  record.content = 'Visible assistant reply';
  fs.writeFileSync(file, JSON.stringify(record) + '\n');

  const service = new HistoryService({
    config: { runtime, homeDir, zylosDir }, store, readGroupKey: async () => {},
  });
  t.after(() => service.close());

  const scope = { session_group: sessionGroup, session: sessionId };
  const entries = await requestHistory(service, 'entries', scope);
  assert.equal(entries.status, 200);
  assert.equal(entries.body.items.length, 1);
  const [marker] = entries.body.items;
  assert.equal(marker.kind, 'marker');
  assert.equal(marker.fields.body.truncated, true);

  const detail = { ...scope, entry: marker.id };
  const expanded = await requestHistory(service, 'content', { ...detail, field: 'body' });
  assert.equal(expanded.status, 200);
  assert.equal(JSON.stringify(expanded.body).includes(privateText), false);
  assert.equal(expanded.body.next, null);
  const visible = JSON.parse(expanded.body.text);
  assert.equal(Object.hasOwn(visible, 'thinking'), false);
  assert.equal(visible.content, record.content);

  const reply = await requestHistory(service, 'content', { ...detail, field: 'body_0' });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.text, record.content);
  const tool = await requestHistory(service, 'content', { ...detail, field: 'input_1' });
  assert.equal(tool.status, 200);
  assert.equal(JSON.parse(tool.body.text).WaitMsBeforeAsync, '5000');
});

// Private fixture files and SQLite only. Run when transcript cursor lifecycle
// changes. Skip history, pricing and UI-only changes. No processes or network.
test('a finished native transcript resumes collection when its conversation appends', async t => {
  const { file, store, ...config } = setup(t);
  const { collector } = await getDashboardRuntime(runtime);
  let time = +now;
  const transcripts = new UsageTranscripts(store, config, { collectors: { [runtime]: collector }, now: () => time });
  const instance = collector.create(store, config, { transcripts });
  assert.equal(await instance.collect(), 2);
  store.updateUsageTranscript(file, { status: 'finished', now: now.toISOString() });
  fs.appendFileSync(file, fs.readFileSync(new URL('./fixtures/agy/tool-step.jsonl', import.meta.url)));
  time += 60_000;
  assert.equal(await instance.collect(), 1);
  assert.equal(store.getUsageTranscript(file).byte_offset, fs.statSync(file).size);
});
