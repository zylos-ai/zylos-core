import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { runDream } from '../dream.js';
import { dreamLock, dreamRunDirectory, DREAM_LEASE_MS } from '../dream-lock.js';
import { withMemoryLock } from '../memory-lock.js';
import { createMemoryEditor } from '../memory-mcp-server.js';
import { candidatePages, repairPageHeaders, stageTwoInput, tidyReference, PAGE_SOFT_LIMIT } from '../dream-pages.js';
import { createPage, rebuild } from '../reference-index.js';
import { parseDreamResult } from '../dream-results.js';
import { ruleReviewMaterial } from '../dream-rule-review.js';
import { takeStageTwoBatch } from '../dream-stage-two-batches.js';
import { DREAM_BATCH_BYTES, makeDreamBatches } from '../dream-history.js';
import { instructionPaths } from '../../../../cli/lib/runtime/instruction-builder.js';
import { fixture as c4Fixture } from '../../../comm-bridge/scripts/__tests__/c4-v2-test-helpers.js';
import * as shared from '../shared.js';
import { DEFAULT_RUNTIME, SUPPORTED_RUNTIMES } from '../../../../cli/lib/runtime/index.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-tests-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function write(relative, text) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return { root, write, read: relative => fs.readFileSync(path.join(root, relative), 'utf8') };
}

const reviewDirectory = 'activity-monitor/memory-dreaming/reviews';
const reviewPath = control => {
  const match = / Read (.+?\/rule-review\.json) and follow references\//.exec(control[2]);
  assert.ok(match, control[2]);
  return match[1];
};
const reviewMaterial = control => JSON.parse(fs.readFileSync(reviewPath(control), 'utf8'));

const message = (id, content) => ({ id, content, direction: 'out', timestamp: '2026-11-23 00:00:00' });
const raw = (group, rows) => ({ group, rows });
const responses = groups => JSON.stringify({ groups: groups.map(group => ({ group, summary: `Summary of ${group}`, items: [] })) });
const empty = { diary: '', rule_candidates: [], pages_changed: [], pages_created: [], skipped: [] };
const ruleItem = (text, source, c4_ids) => ({ about: 'work', matter: 'Fixtures', facets: ['lesson'], reusable: true, from: 'owner', text, source, c4_ids });
const ruleCandidate = (text, source, c4_ids) => ({ text, source, c4_ids, owner_stated: true, destination: 'rules' });
const weeklyState = 'activity-monitor/memory-dreaming/weekly-tidy.json';
const weeklyDone = date => ({ rules_last_date: date, tidy_last_date: date });
const tidy = { merged: [], uncertain: [], read_not_merged: [], status_changes: [] };

function fakeDatabase(conversations) {
  const coverage = new Map(), checkpoints = [];
  return { checkpoints, getDreamConversations: () => conversations.map(({ group, rows }) =>
    raw(group, rows.filter(row => row.id > (coverage.get(group) ?? 0)))).filter(group => group.rows.length),
  getCoverageEnd: group => coverage.get(group) ?? 0,
  createCheckpoint: (group, end, summary, options) => { coverage.set(group, end); checkpoints.push({ group, end, summary, ...options }); } };
}

test('the first-stage model schema restricts group names to the current batch', async t => {
  const { root } = fixture(t);
  const groups = ['origin', 'telegram:group-example'];
  const db = fakeDatabase(groups.map((group, index) => raw(group, [message(index + 1, 'message')])));
  const groupSchemas = [];
  const result = await runDream({ root, config: {}, date: '2026-11-23', timezone: 'Asia/Singapore',
    database: () => db, send: () => {},
    newModel: () => ({ stage, schema }) => {
      if (stage !== 'stage1') return JSON.stringify(empty);
      groupSchemas.push(schema.properties.groups.items.properties.group);
      return responses(groups);
    },
  });
  assert.equal(result.failed, false);
  assert.deepEqual(groupSchemas, [{ type: 'string', enum: groups }]);
});

test('run records keep the stats contract on success and failure', async t => {
  const extraction = JSON.stringify({ groups: [{ group: 'origin', summary: 'Summary',
    items: [ruleItem('Today', 'C4 #1', [1])] }] });
  const merge = JSON.stringify({ ...empty, pages_changed: ['existing.md'], pages_created: ['new.md'],
    skipped: [{ item: 'diary', why: 'duplicate' }] });
  const tools = { toolCalls: 2, toolResultBytes: 17, maxToolResultBytes: 11 };

  for (const failed of [false, true]) {
    const { root, read, write } = fixture(t);
    write(weeklyState, JSON.stringify(weeklyDone('2026-11-22')));
    await runDream({ root, config: {}, date: '2026-11-23', timezone: 'Asia/Singapore',
      database: () => fakeDatabase([raw('origin', [message(1, 'message')])]), send: () => {},
      newModel: () => ({ stage, reportToolStats }) => {
        if (stage === 'stage1') return extraction;
        assert.equal(stage, 'stage2');
        reportToolStats(tools);
        if (failed) throw new Error('fixture model exited');
        return merge;
      },
    });
    const { status, stats } = JSON.parse(read('activity-monitor/memory-dreaming/2026-11-22/run.json'));
    assert.equal(status, failed ? 'failed' : 'ok');
    const { calls, ...stages } = stats;
    assert.equal(calls.length, failed ? 4 : 2);
    assert.deepEqual(stages, {
      stage1: { batches: 1, failedBatches: 0, extracted: 1 },
      stage2: { pages_changed: failed ? 0 : 1, pages_created: failed ? 0 : 1, skipped: failed ? 0 : 1 },
      tidy: { merged: 0, archived: 0, condensed: 0, condenseFailed: 0 },
    });
    for (const { durationMs, ...call } of calls) {
      assert.ok(Number.isInteger(durationMs) && durationMs >= 0);
      if (call.stage === 'stage1') {
        assert.deepEqual(call, { stage: 'stage1', ok: true, outputBytes: Buffer.byteLength(extraction),
          toolCalls: 0, toolResultBytes: 0, maxToolResultBytes: 0 });
      } else {
        assert.deepEqual(call, { stage: 'stage2', ok: !failed,
          outputBytes: failed ? 0 : Buffer.byteLength(merge), ...tools,
          ...(failed ? { error: 'fixture model exited' } : {}) });
      }
    }
    assert.equal(calls.filter(call => call.stage === 'stage1').length, 1);
  }
});

test('cleaned batches preserve message order, split only oversized groups and pack small groups together', () => {
  const signal = '<smart-mode>omit this</smart-mode><group-context>keep this</group-context>';
  const { batches } = makeDreamBatches([
    raw('origin', [message(1, 'a'.repeat(100 * 1024) + signal), message(2, 'b'.repeat(100 * 1024))]),
    raw('chat:overflow', [message(5, 'e'.repeat(2 * DREAM_BATCH_BYTES))]),
    raw('chat:small', [message(3, 'c'.repeat(20 * 1024))]),
    raw('chat:short', [message(4, 'd'.repeat(30 * 1024))]),
  ], '2026-11-23', 'Asia/Singapore');
  assert.deepEqual(batches.map(batch => batch.groups.map(group => group.end)), [[1], [2], [null], [null], [5], [3, 4]]);
  assert.deepEqual(batches.map(batch => batch.groups.map(group => group.ids)),
    [[[1]], [[2]], [[5]], [[5]], [[5]], [[3], [4]]]);
  assert.ok(batches.every(batch => Buffer.byteLength(batch.input) <= DREAM_BATCH_BYTES));
  assert.match(batches[0].input, /2026-11-23 08:00 OUT/);
  assert.match(batches[0].input, /<group-context>keep this<\/group-context>/);
  assert.doesNotMatch(batches[0].input, /omit this/);
});

test('dream lease inspection is read-only and requires a fresh heartbeat from a live process', t => {
  const { root, write, read } = fixture(t);
  const file = 'activity-monitor/memory-dreaming/lease.json';
  const heartbeat = Date.now();
  const record = JSON.stringify({ pid: 123, token: 'a'.repeat(32), heartbeat });
  let now = heartbeat, live = true;
  const lease = dreamLock(root, { now: () => now, alive: () => live });
  assert.equal(lease.isActive(), false);
  assert.deepEqual(fs.readdirSync(root), []);
  write(file, record);
  assert.equal(lease.isActive(), true);
  live = false;
  assert.equal(lease.isActive(), false);
  live = true;
  now += DREAM_LEASE_MS + 1;
  assert.equal(lease.isActive(), false);
  assert.equal(read(file), record);
  assert.deepEqual(fs.readdirSync(path.join(root, path.dirname(file))), ['lease.json']);
});

test('dream lock rejects a replaced or expired editor token and can take over a dead owner', async t => {
  const { root, write, read } = fixture(t);
  let now = Date.now() - 150_001, live = true;
  const owner = dreamLock(root, { now: () => now, alive: () => live });
  const token = await owner.acquire();
  const editor = createMemoryEditor({ ZYLOS_MEMORY_DREAM_ROOT: root, ZYLOS_MEMORY_DREAM_TOKEN: token });
  write('memory/identity.md', 'Original');
  assert.equal(await owner.acquire(), null);
  now += 30_000;
  await owner.heartbeat(token);
  now += 120_001;
  await assert.rejects(owner.guard(token, () => assert.fail('expired')), { code: 'TOKEN_MISMATCH' });
  const second = await owner.acquire();
  assert.notEqual(second, token);
  assert.equal((await editor({ op: 'edit', path: 'identity.md', expected: 'Original', replacement: 'Changed' })).code, 'TOKEN_MISMATCH');
  assert.equal(read('memory/identity.md'), 'Original');
  live = false;
  assert.notEqual(await owner.acquire(), null);
});

test('failed extraction blocks later merge input and coverage in that group, while invalid merge JSON commits the good batches', async t => {
  const { root, read } = fixture(t);
  const db = fakeDatabase([
    raw('origin', [message(1, 'a'.repeat(100 * 1024)), message(2, 'b'.repeat(100 * 1024)), message(3, 'c'.repeat(100 * 1024))]),
    raw('chat:peer', [message(4, 'd'.repeat(20 * 1024))]),
  ]);
  const inputs = [], notices = [];
  const result = await runDream({ root, config: {}, date: '2026-11-23', timezone: 'Asia/Singapore',
    database: () => db, send: message => notices.push(message),
    newModel: () => ({ stage, input, tools }) => {
      inputs.push({ stage, input });
      if (stage === 'stage2') {
        assert.equal(tools, true);
        assert.equal(db.checkpoints.length, 0);
        return 'invalid merge result';
      }
      assert.equal(tools, false);
      if (input.includes('(C4 #2)')) return '{';
      if (input.includes('(C4 #3)')) return JSON.stringify({ groups: [{ group: 'origin', summary: 'Deferred origin batch', items: [] }] });
      return responses([input.includes('## Group origin') ? 'origin' : 'chat:peer']);
    },
  });
  assert.equal(result.failed, true);
  const failed = inputs.filter(({ input }) => input.includes('(C4 #2)'));
  assert.equal(failed.length, 3);
  assert.ok(failed[1].input.startsWith(failed[0].input + '\n'));
  assert.match(failed[1].input, /Validation error/);
  const merges = inputs.filter(({ stage }) => stage === 'stage2');
  assert.equal(merges.length, 1);
  assert.match(merges[0].input, /Summary of origin/);
  assert.match(merges[0].input, /Summary of chat:peer/);
  assert.doesNotMatch(merges[0].input, /Deferred origin batch/);
  assert.deepEqual(db.checkpoints.map(({ group, end }) => [group, end]), [['origin', 1], ['chat:peer', 4]]);
  assert.deepEqual(db.getDreamConversations().map(group => group.rows.map(row => row.id)), [[2, 3]]);
  assert.equal(read('activity-monitor/memory-dreaming/2026-11-22/invalid-stage2-response-1-1.txt'), 'invalid merge result');
  assert.equal(fs.existsSync(path.join(root, 'memory/sessions/2026-11-22.md')), false);
  assert.equal(notices.length, 1);
});

test('coverage never advances past an oversized message with a failed fragment', async t => {
  const { root } = fixture(t);
  const rows = [message(1, 'complete'), message(2, 'x'.repeat(DREAM_BATCH_BYTES) + 'final fragment'), message(3, 'later')];
  const db = fakeDatabase([raw('origin', rows)]);
  const result = await runDream({ root, config: {}, date: '2026-11-23', timezone: 'Asia/Singapore',
    database: () => db, send: () => {},
    newModel: () => ({ stage, input }) => {
      if (stage === 'stage2') return JSON.stringify(empty);
      if (input.includes('final fragment')) throw new Error('failed extraction');
      return responses(['origin']);
    },
  });
  assert.equal(result.failedBatches.length, 1);
  assert.equal(db.getCoverageEnd('origin'), 1);
  assert.deepEqual(db.getDreamConversations()[0].rows.map(row => row.id), [2, 3]);
});

test('merge process failure keeps all coverage and alerts once during consecutive failures', async t => {
  const { root } = fixture(t);
  const db = fakeDatabase([raw('origin', [message(1, 'message')])]);
  const notices = [];
  let calls = 0;
  for (const date of ['2026-11-22', '2026-11-23', '2026-11-24']) {
    const result = await runDream({ root, config: {}, date, timezone: 'Asia/Singapore',
      database: () => db, send: message => notices.push(message),
      newModel: () => ({ stage }) => {
        if (stage === 'stage1') return responses(['origin']);
        calls++;
        assert.equal(stage, 'stage2');
        throw new Error('failed inside model process');
      },
    });
    assert.equal(result.failed, true);
  }
  assert.equal(calls, 9);
  assert.equal(db.checkpoints.length, 0);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /two consecutive days/);
});

test('a completed dream queues the rule review for Origin and publishes the diary and repaired pages', async t => {
  const { root, read, write } = fixture(t);
  write(weeklyState, JSON.stringify(weeklyDone('2026-11-29')));
  const db = fakeDatabase([raw('origin', [
    message(96383, '<smart-mode>omit this</smart-mode>Owner message about fixtures'),
    message(96384, 'Another source ' + '😀'.repeat(4000)),
  ])]);
  const relative = 'reference/projects/malformed-1.2.md';
  const malformed = pageText('Broken', 'done', '2026-11-21', '', '正文\r\nBody\n');
  const legacyLog = '# Work log\n\nLate entry after the previous snapshot.';
  const diary = '# Day\n' + 'd'.repeat(25 * 1024);
  const rules = [
    ruleCandidate('Care for fixtures', 'Owner conversation', [96383]),
    ruleCandidate('Keep fixtures small', 'Owner conversation', [96384]),
  ];
  const notices = [], controls = [];
  let repaired = 0;
  const result = await runDream({ root, config: { alert_target: ' telegram : fixture:owner ' }, date: '2026-12-01', timezone: 'Asia/Singapore',
    database: () => db, send: message => notices.push(message),
    enqueue: args => { controls.push(args); return { ok: true }; },
    newModel: () => async ({ stage, page, instructions, input, token }) => {
      if (stage === 'stage1') {
        assert.match(input, /^Day: 2026-11-30 \(Asia\/Singapore\)/);
        return JSON.stringify({ groups: [{ group: 'origin', summary: 'Owner rules', items:
          rules.map(({ text, source, c4_ids }) => ruleItem(text, source, c4_ids)) }] });
      }
      if (stage === 'stage2') {
        assert.equal(instructions.includes(token) || input.includes(token), false, 'stage two prompts omit the lease token');
        assert.match(input, /^Date: 2026-11-30\n/);
        assert.match(input, /c4_ids: \[96383\]/);
        assert.match(input, /c4_ids: \[96384\]/);
        write('memory/' + relative, malformed);
        write('memory/sessions/2026-11-30.md', legacyLog);
        return JSON.stringify({ ...empty, diary, rule_candidates: rules });
      }
      assert.equal(stage, 'repair');
      assert.equal(page, relative);
      assert.match(input, /Invalid Status "done"/);
      const edit = createMemoryEditor({ ZYLOS_MEMORY_DREAM_ROOT: root, ZYLOS_MEMORY_DREAM_PAGE: page, ZYLOS_MEMORY_DREAM_TOKEN: token });
      const response = await edit({ op: 'edit', path: page, expected: '** done', replacement: '** completed' });
      assert.equal(response.ok, true);
      repaired++;
      return 'repaired';
    },
  });
  assert.equal(result.failed, false);
  assert.equal(repaired, 1);
  assert.equal(read('memory/' + relative), malformed.replace('** done', '** completed'));
  assert.match(read('memory/reference/projects/INDEX.md'), /^\| completed .* \| malformed-1\.2\.md \|/m);
  assert.equal(db.getCoverageEnd('origin'), 96384);
  assert.equal(read('memory/sessions/2026-11-30.md'), `${legacyLog}\n\n${diary}`);
  assert.equal(notices.length, 0);
  assert.equal(controls.length, 1);
  const materialPath = reviewPath(controls[0]);
  assert.deepEqual(controls[0].slice(0, 2), ['enqueue', '--content']);
  assert.match(controls[0][2], /^Memory dreaming found 2 rule candidate\(s\) and 0 identity/);
  assert.equal(path.dirname(path.dirname(materialPath)), path.join(root, reviewDirectory));
  assert.match(path.basename(path.dirname(materialPath)), /^2026-11-30-[\da-f-]{36}$/);
  assert.equal(fs.statSync(path.dirname(materialPath)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(root, reviewDirectory)).mode & 0o777, 0o700);
  assert.match(controls[0][2], /zylos-memory/);
  assert.deepEqual(controls[0].slice(3), ['--no-ack-suffix']);
  const { askOwnerVia, candidates } = reviewMaterial(controls[0]);
  assert.deepEqual(askOwnerVia, { channel: 'telegram', endpoint: 'fixture:owner' });
  const route = { root, candidates: rules, extracted: [], conversations: [] };
  assert.equal(ruleReviewMaterial(route).askOwnerVia, null);
  assert.deepEqual(ruleReviewMaterial({ ...route, alertTarget: 'default' }).askOwnerVia,
    { channel: 'dashboard', endpoint: 'origin' });
  const [first, second] = candidates;
  assert.equal(first.text, rules[0].text);
  assert.equal(first.source, rules[0].source);
  assert.equal(first.owner_stated, true);
  assert.equal(first.destination, 'memory/ZYLOS.md or memory/session-groups/origin/rules.md');
  assert.deepEqual(first.c4_ids, [96383]);
  assert.deepEqual(first.originalMessages, [
    { id: 96383, group: 'origin', direction: 'out', text: 'Owner message about fixtures', truncated: false },
  ]);
  assert.equal(Object.hasOwn(first, 'matchingRuleLines'), false);
  assert.equal(second.text, rules[1].text);
  assert.equal(second.originalMessages[0].id, 96384);
  assert.equal(second.originalMessages[0].truncated, true);
  assert.equal([...second.originalMessages[0].text].length, 4000);
  assert.equal(Object.hasOwn(second, 'matchingRuleLines'), false);
});

test('rule citations require integer arrays and are restricted to the extracted group input', t => {
  const { root } = fixture(t);
  const entry = ruleItem('Care for fixtures', 'Owner conversation', [1, 2, 999]);
  const groups = [{ group: 'origin', summary: 'Rule', items: [entry] },
    { group: 'chat:peer', summary: 'Other conversation', items: [] }];
  const batch = [{ group: 'origin', ids: [1] }, { group: 'chat:peer', ids: [2] }];
  const candidate = ruleCandidate(entry.text, entry.source, [1, 2, 999]);
  const merge = value => JSON.stringify({ ...empty, rule_candidates: [value] });
  assert.throws(() => parseDreamResult('stage1', JSON.stringify({ groups: [
    { ...groups[0], items: [{ ...entry, c4_ids: undefined }] }, groups[1],
  ] }), batch), /c4_ids/);
  assert.throws(() => parseDreamResult('stage2', merge({ ...candidate, c4_ids: undefined })), /c4_ids/);
  assert.throws(() => parseDreamResult('stage2', merge({ ...candidate, c4_ids: [1.5] })), /integer/);
  const extracted = parseDreamResult('stage1', JSON.stringify({ groups }), batch).groups;
  assert.deepEqual(extracted[0].items[0].c4_ids, [1]);
  const { rule_candidates } = parseDreamResult('stage2', merge(candidate));
  const other = { id: 2, get content() { assert.fail('read a message from another group'); } };
  const { candidates: [review] } = ruleReviewMaterial({ root, candidates: rule_candidates, extracted,
    conversations: [raw('origin', [message(1, 'Allowed evidence')]), raw('chat:peer', [other])],
  });
  assert.deepEqual(review.c4_ids, [1]);
  assert.equal(review.originalMessages[0].text, 'Allowed evidence');
  assert.equal(review.sourceNote, 'Original message unavailable');
});

test('system notices advance coverage without reaching models or prompting a same-date rerun', async t => {
  const { root, write } = fixture(t);
  write(weeklyState, JSON.stringify(weeklyDone('2026-11-22')));
  const systemNotice = id => ({ ...message(id, 'system-only text'), delivery_action: 'system_notice' });
  const rows = [message(1, 'first'), systemNotice(2)];
  const db = fakeDatabase([raw('origin', rows), raw('chat:notice-only', [systemNotice(3)])]);
  const notices = [];
  let calls = 0;
  const launch = () => runDream({ root, config: {}, date: '2026-11-23', timezone: 'Asia/Singapore',
    database: () => db, send: text => notices.push(text),
    newModel: () => ({ stage, input }) => {
      calls++;
      if (stage === 'stage1') {
        assert.match(input, /\(C4 #1\)/);
        assert.doesNotMatch(input, /system-only text|\(C4 #[23]\)|chat:notice-only/);
      }
      return stage === 'stage1' ? responses(['origin']) : JSON.stringify(empty);
    },
  });
  assert.equal((await launch()).failed, false);
  rows.push(message(4, 'later delivery'));
  assert.equal((await launch()).skipped, 'already attempted');
  assert.equal(calls, 2);
  assert.equal(notices.length, 0);
  assert.equal(db.getCoverageEnd('origin'), 2);
  assert.deepEqual(db.checkpoints.find(({ group }) => group === 'chat:notice-only'),
    { group: 'chat:notice-only', end: 3, summary: null, noContent: true });
});

function pageText(title, status, date, key = 'Shared Key', body = 'Body') {
  return `# ${title}\n<!-- zylos:entry kind=projects -->\n- **Status:** ${status}\n- **Updated:** ${date}\n- **Keys:** ${key}\n\n## Current\n${body}\n`;
}

test('candidate search ranks shared identifiers by rarity and ignores ordinary numbers', () => {
  const pages = Array.from({ length: 6 }, (_, index) => ({
    relative: `page-${index}.md`,
    text: '# Page\n\nZYLO-397 beta.17 2442 8ed23d0 v0.8.2',
  }));
  pages.push({ relative: 'rare.md', text: '# Page\n\n#1638' });
  pages.push({ relative: 'numbers.md', text: '# Page\n\n2026-11-28 11:30 2 24 v2 5m 24h' });
  const search = candidatePages(pages);
  assert.deepEqual(search({
    matter: '#1638 ZYLO-397',
    text: 'beta.17 2442 8ed23d0 2026-11-28 11:30 2 24 v2 5m 24h',
    source: 'v0.8.2',
  }), [
    'rare.md (#1638)',
    'page-0.md (zylo 397, beta.17, 2442, 8ed23d0, v0.8.2)',
    'page-1.md (zylo 397, beta.17, 2442, 8ed23d0, v0.8.2)',
    'page-2.md (zylo 397, beta.17, 2442, 8ed23d0, v0.8.2)',
  ]);
});

test('candidate search includes body identifiers after a heading with no separator', () => {
  const relative = 'reference/projects/missing-separator.md';
  const text = pageText('Fixture', 'active', '2026-11-20', 'META-8219',
    'BODY-8218 is recorded here.\n\nMore details.').replace('\n\n## Current', '\n## Current');
  const search = candidatePages([{ relative, text }]);
  assert.deepEqual(search({ text: 'BODY-8218', source: '' }), [`${relative} (body 8218)`]);
  assert.deepEqual(search({ text: 'META-8219', source: '' }), []);
});

for (const { label, newline, description } of [
  { label: 'LF', newline: '\n', description: [] },
  { label: 'multiline Description', newline: '\n', description: ['- **Description:** A fixture', '  with a continuation'] },
  { label: 'CRLF', newline: '\r\n', description: [] },
]) {
  test(`weekly tidy restores a missing separator (${label})`, async t => {
    const { root, read } = fixture(t);
    const ref = 'reference/projects/missing-separator.md';
    const header = ['# Fixture', '<!-- zylos:entry kind=projects -->', '- **Status:** active',
      '- **Updated:** 2026-11-20', '- **Keys:** fixture', ...description].join(newline);
    const body = ['## Current', 'x'.repeat(27 * 1024), '', '## Results', 'Old result', ''].join(newline);
    const original = header + newline + body;
    const rewrittenBody = '## Current\nRewritten body';
    createPage(root, ref, original);
    rebuild(root);
    const fullRegression = label === 'LF';
    const inputs = [];
    const stats = { merged: 0, archived: 0, condensed: 0, condenseFailed: 0 };
    const { warnings } = await tidyReference({ root, date: '2026-11-22', mutate: action => action(),
      repair: () => [], call: async () => tidy, stats,
      condense: async (input, check) => {
        assert.ok(input.includes(`\n## Body\n${body}`), 'the original body starts at its first heading');
        if (fullRegression) {
          inputs.push(input);
          assert.equal(read(`memory/archive/dreaming/2026-11-22/${ref}`), original);
        }
        return check({ header: '', body: rewrittenBody });
      },
    });
    assert.equal(read(`memory/${ref}`), `${header}\n\n${rewrittenBody}\n`);
    if (!fullRegression) return;
    assert.equal(inputs.length, 1);
    const budget = 24576 - Buffer.byteLength(header) - 3;
    assert.match(inputs[0], new RegExp(`^Body size limit: ${budget} bytes`, 'm'));
    assert.ok(inputs[0].endsWith(`## Header (kept as is by the script)\n${header}\n\n## Body\n${body}`));
    assert.doesNotMatch(inputs[0], /header to rewrite/i);
    assert.deepEqual(warnings, []);
    assert.equal(stats.condensed, 1);
  });
}

test('weekly tidy reviews once, archives by refreshed status, then condenses each large page in its own call', async t => {
  const { root, read, write } = fixture(t);
  const dotted = ['keep', 'duplicate', 'finished', 'large-0'];
  const filename = name => dotted.includes(name) ? `${name}-1.2.md` : `${name}.md`;
  const ref = name => `reference/projects/${filename(name)}`;
  const add = (name, status, date, key, text) => write('memory/' + ref(name), pageText(name, status, date, key, text));
  add('keep', 'active', '2026-11-01', 'unique pair', 'keep');
  add('duplicate', 'active', '2026-11-01', 'unique pair', 'x'.repeat(40 * 1024));
  add('stale', 'active', '2026-10-13');
  add('still-active', 'active', '2026-10-13', 'ongoing');
  add('finished', 'completed', '2026-10-22');
  add('recent', 'completed', '2026-10-24');
  for (const [index, name] of ['large-0', 'large-1', 'large-2', 'large-3'].entries()) {
    add(name, 'active', '2026-11-20', name, `## 当前状况\n${'y'.repeat(25 * 1024 + index * 1000)}`);
  }
  rebuild(root);
  const reviews = [], condensed = [];
  const { completed, warnings: errors } = await tidyReference({ root, date: '2026-11-22', mutate: action => action(), repair: () => [],
    call: async input => {
      reviews.push(input);
      assert.doesNotMatch(input, /## Large pages/);
      assert.match(input, /reference\/projects\/stale\.md \(Updated 2026-10-13\)/);
      assert.match(input, /reference\/projects\/still-active\.md \(Updated 2026-10-13\)/);
      assert.ok(input.includes(`${ref('duplicate')} and ${ref('keep')}`));
      const file = path.join(root, 'memory', ref('stale'));
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('** active', '** completed'));
      return { ...tidy, merged: [{ keep: ref('keep'), archive: ref('duplicate'), why: 'Same matter' }] };
    },
    condense: async (input, check) => {
      const file = input.match(/^Page: (\S+)$/m)[1];
      condensed.push(file);
      assert.equal(read(`memory/archive/dreaming/2026-11-22/${file}`), read(`memory/${file}`));
      assert.match(input, /## Header \(kept as is by the script\)\n# large-\d\n<!-- zylos:entry/);
      assert.throws(() => check({ header: '', body: `## Current\n${'z'.repeat(PAGE_SOFT_LIMIT)}` }));
      if (file === ref('large-2')) throw new Error('Dream model call timed out');
      if (file === ref('large-1')) fs.appendFileSync(path.join(root, 'memory', file), 'live edit\n');
      return check({ header: '', body: `## Current\nCondensed ${file}` });
    },
  });
  assert.equal(completed, true);
  assert.equal(reviews.length, 1);
  assert.deepEqual(condensed, ['large-3', 'large-2', 'large-1', 'large-0'].map(ref));
  assert.deepEqual(errors.map(error => error.en.match(/reference\/\S+\.md/)[0]), [ref('large-2'), ref('large-1')]);
  for (const name of ['large-3', 'large-0']) {
    assert.equal(read(`memory/${ref(name)}`), `${pageText(name, 'active', '2026-11-20', name, '').split('\n\n')[0]}\n\n## Current\nCondensed ${ref(name)}\n`);
  }
  assert.match(read(`memory/${ref('large-1')}`), /live edit/);
  assert.ok(read(`memory/reference/projects/archive/${filename('duplicate')}`).endsWith(`Merged into: ${ref('keep')}\n`));
  for (const file of ['stale', 'finished']) {
    assert.match(read(`memory/reference/projects/archive/${filename(file)}`), /Status:\*\* completed/);
    assert.equal(fs.existsSync(path.join(root, 'memory', ref(file))), false);
  }
  assert.match(read('memory/reference/projects/INDEX.md'), /recent\.md/);
  assert.match(read('memory/reference/projects/still-active.md'), /Status:\*\* active/);
});

test('weekly tidy archives old decision pages marked archived', async t => {
  const { root, read } = fixture(t);
  const ref = name => `reference/decisions/${name}.md`;
  const add = (name, status, date) => createPage(root, ref(name),
    `# ${name}\n<!-- zylos:entry kind=decisions -->\n- **Status:** ${status}\n- **Updated:** ${date}\n- **Keys:** ${name}\n- **Scope:** ${name}\n\nbody\n`);
  add('old-archived', 'archived', '2026-10-22');
  add('replaced', 'active', '2026-10-13');
  add('recent-archived', 'archived', '2026-10-24');
  add('in-force', 'active', '2026-10-13');
  rebuild(root);
  const stats = { merged: 0, archived: 0, condensed: 0, condenseFailed: 0 };
  const { completed, warnings: errors } = await tidyReference({ root, date: '2026-11-22', mutate: action => action(), repair: () => [], stats,
    call: async () => {
      const file = path.join(root, 'memory', ref('replaced'));
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('** active', '** archived'));
      return parseDreamResult('tidy', JSON.stringify({ ...tidy,
        status_changes: [{ page: ref('replaced'), from: 'active', to: 'archived', why: 'Replaced' }] }));
    },
  });
  assert.equal(completed, true);
  assert.deepEqual(errors, []);
  assert.equal(stats.archived, 2);
  const files = index => [...read(index).matchAll(/\| ([a-z-]+\.md) \|/g)].map(match => match[1]);
  assert.deepEqual(files('memory/reference/decisions/INDEX.md'), ['in-force.md', 'recent-archived.md']);
  assert.deepEqual(files('memory/reference/decisions/archive/INDEX.md'), ['old-archived.md', 'replaced.md']);
});

test('weekly tidy archives an old decision with a dotted filename', async t => {
  const { root, read, write } = fixture(t);
  const decisions = 'memory/reference/decisions';
  const filename = 'old-1.2.md';
  const content = '# Old decision\n<!-- zylos:entry kind=decisions -->\n- **Status:** archived\n- **Updated:** 2026-10-22\n\nBody\n';
  write(`${decisions}/${filename}`, content);
  rebuild(root);
  const indexRow = '| old-1.2.md |';
  assert.ok(read(`${decisions}/INDEX.md`).includes(indexRow));

  const { completed, warnings } = await tidyReference({ root, date: '2026-11-22',
    mutate: action => action(), repair: () => [], call: async () => tidy });

  assert.equal(completed, true);
  assert.deepEqual(warnings, []);
  assert.equal(read(`${decisions}/archive/${filename}`), content);
  assert.equal(fs.existsSync(path.join(root, decisions, filename)), false);
  assert.ok(read(`${decisions}/archive/INDEX.md`).includes(indexRow));
  assert.ok(!read(`${decisions}/INDEX.md`).includes(indexRow));
});

test('weekly tidy reports the final header error once without echoing field values', async t => {
  const { root, write, read } = fixture(t);
  const relative = 'reference/decisions/old-1.2.md';
  const initial = '# Older decision\n<!-- zylos:entry kind=decisions -->\n- **Status:** invalid\n- **Updated:** private fixture text\n\nBody\n';
  write('memory/' + relative, initial);
  const token = await dreamLock(root).acquire();
  const editor = createMemoryEditor({ ZYLOS_MEMORY_DREAM_ROOT: root, ZYLOS_MEMORY_DREAM_PAGE: relative,
    ZYLOS_MEMORY_DREAM_TOKEN: token });
  const failedRepairs = new Set();
  const mutate = action => action();
  const attempts = [];
  const repair = () => repairPageHeaders(root, ({ input }) => {
    attempts.push(input);
    return editor({ op: 'edit', path: relative, expected: '** invalid', replacement: '** active' });
  }, mutate, failedRepairs);
  const run = () => tidyReference({ root, date: '2026-11-22', mutate, repair, call: async () => tidy });
  const { warnings } = await run();
  assert.equal(read('memory/' + relative), initial.replace('** invalid', '** active'));
  assert.equal(attempts.length, 2);
  assert.match(attempts[0], /Invalid Status/);
  assert.match(attempts[1], /Invalid Updated/);
  assert.deepEqual(warnings, [{
    en: `Unparsable reference header: ${relative} (Invalid Updated. Use a calendar date (YYYY-MM-DD) on its own line.)`,
    zh: `无法解析引用页页头：${relative}（Updated 无效。请单独一行填写 YYYY-MM-DD 格式的有效日期。）`,
  }]);
  assert.deepEqual((await run()).warnings, []);
  assert.equal(attempts.length, 2);
});

test('weekly tidy rejects non-page merge paths before modifying either page', async t => {
  const { root, write, read } = fixture(t);
  const keep = 'reference/projects/keep.md', source = 'reference/projects/source.md';
  const base = path.join(root, 'memory/reference/projects');
  const content = pageText('Source', 'active', '2026-11-20');
  write('memory/' + keep, pageText('Keep', 'active', '2026-11-20'));
  write('memory/' + source, content);
  fs.mkdirSync(path.join(base, 'folder.md'));
  fs.symlinkSync('source.md', path.join(base, 'alias.md'));
  const rejected = ['folder.md', 'alias.md', 'INDEX.md'].map(name => `reference/projects/${name}`);
  const merged = rejected.flatMap(path => [{ keep, archive: path }, { keep: path, archive: source }]);
  const { warnings } = await tidyReference({ root, date: '2026-11-22', mutate: action => action(),
    repair: () => [], call: async () => ({ ...tidy, merged }) });
  assert.deepEqual(warnings.map(({ en }) => en), merged.map(({ keep, archive }) => `Invalid merged page pair: ${keep} / ${archive}`));
  assert.equal(read('memory/' + source), content);
  assert.equal(fs.lstatSync(path.join(base, 'alias.md')).isSymbolicLink(), true);
  assert.deepEqual(fs.readdirSync(path.join(base, 'archive')), ['INDEX.md']);
});

test('a body too long for one call is condensed from notes on parts cut at entry starts, again while the notes are too long', async t => {
  const { root, read } = fixture(t);
  const ref = 'reference/projects/huge.md';
  const entries = Array.from({ length: 300 }, (_, index) => `- 2026-11-${String(index % 28 + 1).padStart(2, '0')} entry ${index}\n  ${'w'.repeat(700)}`);
  const body = `## 当前状况\nold\n\n## 未完成\n${entries.join('\n')}`;
  createPage(root, ref, pageText('huge', 'active', '2026-11-20', 'huge', body));
  rebuild(root);
  const rounds = [[]];
  let final;
  const { completed, warnings: errors } = await tidyReference({ root, date: '2026-11-22', mutate: action => action(), repair: () => [], call: async () => tidy,
    condense: async (input, check) => {
      const part = input.match(/^## (Body|Notes) part (\d+) of (\d+)\n([\s\S]*)$/m);
      if (!part) { final = input; return check({ header: '', body: '## Current\nFrom notes' }); }
      assert.ok(Buffer.byteLength(part[4]) <= 120 * 1024);
      if (part[2] === '1' && rounds.at(-1).length) rounds.push([]);
      assert.equal(part[1], rounds.length === 1 ? 'Body' : 'Notes');
      rounds.at(-1).push(part[4]);
      // First-round notes are over their target (the notes together exceed one call's input) and are still accepted.
      const body = rounds.length === 1 ? `## Notes ${part[2]}\n${'- n\n'.repeat(20000)}` : `## Notes\nround 2 notes ${part[2]}`;
      return check({ header: '', body });
    },
  });
  assert.equal(completed, true);
  assert.deepEqual(errors, []);
  assert.equal(rounds.length, 2);
  assert.ok(rounds[0].length > 1);
  assert.equal(rounds[0].join('\n'), read(`memory/archive/dreaming/2026-11-22/${ref}`).split(/\r?\n[ \t]*\r?\n/).slice(1).join('\n\n'));
  assert.ok(rounds[0].slice(1).every(part => part.startsWith('- 2026-11-')));
  assert.match(rounds[1].join('\n'), /^### Notes on part 1 of 2\n\n## Notes 1\n[\s\S]*\n### Notes on part 2 of 2\n\n## Notes 2\n/);
  assert.match(final, new RegExp(rounds[1].map((_, index) => `### Notes on part ${index + 1} of ${rounds[1].length}\n\n## Notes\nround 2 notes ${index + 1}`).join('\n\n')));
  assert.doesNotMatch(final, /entry 0|- n\n/);
  assert.match(read(`memory/${ref}`), /\n\n## Current\nFrom notes\n$/);
});

test('notes that do not shorten the text stop condensing the page and leave it unchanged', async t => {
  const { root, read } = fixture(t);
  const ref = 'reference/projects/huge.md';
  const entries = Array.from({ length: 300 }, (_, index) => `- 2026-11-01 entry ${index}\n  ${'w'.repeat(700)}`);
  createPage(root, ref, pageText('huge', 'active', '2026-11-20', 'huge', `## 未完成\n${entries.join('\n')}`));
  rebuild(root);
  const original = read(`memory/${ref}`);
  const labels = [];
  const { completed, warnings: errors } = await tidyReference({ root, date: '2026-11-22', mutate: action => action(), repair: () => [], call: async () => tidy,
    condense: async (input, check) => {
      const part = input.match(/^## (Body|Notes|Notes on the body)\b.*\n([\s\S]*)$/m);
      labels.push(part[1]);
      // Bounds the run if a second round were wrongly started; the assertion below then fails.
      if (part[1] !== 'Body') throw new Error('unexpected call');
      return check({ header: '', body: `## Notes\n${part[2]}` });
    },
  });
  assert.equal(completed, true);
  assert.deepEqual(errors.map(error => error.en.match(/reference\/\S+\.md/)[0]), [ref]);
  assert.ok(labels.length > 1);
  assert.ok(labels.every(label => label === 'Body'));
  assert.equal(read(`memory/${ref}`), original);
});

test('first-stage schema accepts work, agent and owner items and rejects missing fields or facets', () => {
  const work = ruleItem('Check the final fixture', 'C4 #1', [1, 2]);
  const agent = { about: 'agent', matter: '', error_type: 'Verify writes', from: 'other',
    text: '“Read it back” — skipped verification', source: 'C4 #1' };
  const owner = { about: 'owner', matter: '', text: 'Verify writes — “read it back”', source: 'C4 #1' };
  const groups = [{ group: 'origin', ids: [1] }];
  const parse = items => parseDreamResult('stage1', JSON.stringify({ groups: [
    { group: 'origin', summary: 'Verified a fixture', items },
  ] }), groups).groups[0].items;
  assert.deepEqual(parse([work, agent, owner]), [{ ...work, c4_ids: [1] }, agent, owner]);
  assert.throws(() => parse([{ ...work, facets: [] }]), /facets.*must not be empty/);
  assert.throws(() => parse([{ ...work, reusable: undefined }]), /reusable/);
  assert.throws(() => parse([{ ...agent, error_type: undefined }]), /error_type/);
  assert.throws(() => parse([{ ...owner, source: undefined }]), /source/);
});

test('stage two receives reusable work lessons and the full text of available rule files', t => {
  const { root, write } = fixture(t);
  const lesson = { ...ruleItem('Check the final fixture', 'C4 #1', [1]), from: 'other' };
  const entries = [{ group: 'origin', summary: 'Verified a fixture', items: [lesson] }];
  const input = stageTwoInput(root, '2026-11-27', entries);
  assert.match(input, /^- \[project\] Fixtures: Check the final fixture \(C4 #1\)$/m);
  assert.match(input, /^- \[rule, from=other\] Fixtures: Check the final fixture \(C4 #1\) c4_ids: \[1\]$/m);
  assert.doesNotMatch(input, /## Existing rules|ZYLOS\.md/);

  const files = {
    'memory/ZYLOS.md': 'Global rule heading\n\n- Check fixture scope.\n- Keep the source.  \n',
    'memory/session-groups/origin/rules.md': 'Origin rules\n\n- Check local fixture paths.\n',
    'memory/session-groups/chat:peer/rules.md': 'Peer rules\n\n- Check peer fixtures.\n',
  };
  for (const [file, content] of Object.entries(files)) write(file, content);
  write('memory/session-groups/chat:unconfigured/handoff.md', 'A handoff outside the rules.');
  write('memory/reference/preferences.md', 'A preference to search through memory tools.');
  const withRules = stageTwoInput(root, '2026-11-27', entries);
  assert.ok(withRules.includes('## Existing rules'));
  for (const [file, content] of Object.entries(files)) {
    assert.ok(withRules.includes(`### ${file}\n${content}`), file);
  }
  assert.doesNotMatch(withRules, /chat:unconfigured|A handoff outside the rules|A preference to search/);
});

test('corrections commit before coverage, prune older dates and review types observed on a new second date', async t => {
  const { root, read, write } = fixture(t);
  write(weeklyState, JSON.stringify(weeklyDone('2026-11-24')));
  const ledger = 'memory/reference/corrections.jsonl';
  const patterns = 'users/howard/thinking-patterns.md';
  const recurring = { type: 'Verify writes', date: '2026-11-25', text: '“Read it back”', source: 'C4 #91' };
  const expired = { ...recurring, type: 'Expired', date: '2026-09-27' };
  const boundary = { ...recurring, type: 'Boundary', date: '2026-09-28' };
  const sameDate = { ...recurring, type: 'Existing dates', date: '2026-11-27' };
  const earlierDate = { ...sameDate, date: '2026-11-24' };
  const prior = [recurring, expired, boundary, earlierDate, sameDate].map(record => JSON.stringify(record) + '\n').join('');
  write(ledger, prior);
  write('memory/references.md', '## Active IDs\n- Owner: Howard (fixture owner)\n');
  const correction = { about: 'agent', matter: '', error_type: recurring.type, from: 'owner',
    text: '“Check the published version” — reported before verifying', source: 'C4 #1' };
  const single = { ...correction, error_type: 'Use precise dates' };
  const alreadyCountedDate = { ...correction, error_type: sameDate.type };
  const db = fakeDatabase([raw('origin', [message(1, 'Correction fixture')])]);
  const checkpoint = db.createCheckpoint;
  db.createCheckpoint = (...args) => {
    assert.match(read(ledger), /Check the published version/, 'coverage advances only after the ledger is replaced');
    return checkpoint(...args);
  };
  const controls = [], notices = [];
  const launch = (date, merge) => runDream({ root, config: { memory_tidy_weekday: 2 }, date, timezone: 'Asia/Singapore',
    database: () => db, send: text => notices.push(text),
    enqueue: args => { controls.push(args); return { ok: true }; },
    newModel: () => ({ stage, token }) => stage === 'stage1' ? JSON.stringify({ groups: [
      { group: 'origin', summary: 'Correction fixture', items: [correction, single, single, alreadyCountedDate] },
    ] }) : merge(token),
  });
  const failed = await launch('2026-11-27', () => { throw new Error('Stage two failed'); });
  assert.equal(failed.failed, true);
  assert.equal(db.getCoverageEnd('origin'), 0);
  assert.equal(read(ledger), prior);
  assert.equal(controls.length, 0);

  const originalPatterns = [
    '## 1. Read the actual output', '', 'Existing body.', '',
    '## 2. Historical entry', '', '**Reinforced (Day 2)**: Old problem.', '',
    '**Related patterns:**', '- #800 (Old dangling reference)', '',
  ].join('\n');
  write('memory/' + patterns, originalPatterns);
  const recovered = await launch('2026-11-28', async token => {
    const editor = createMemoryEditor({ ZYLOS_MEMORY_DREAM_ROOT: root, ZYLOS_MEMORY_DREAM_TOKEN: token });
    const edit = (expected, replacement) => editor({ op: 'edit', path: patterns, expected, replacement });
    const malformed = '- **Reinforced (2026-11-27, Day 2)**: Added evidence.';
    assert.equal((await edit('Existing body.', 'Existing body.\n\n' + malformed)).ok, true);
    const anchor = '- #800 (Old dangling reference)\n';
    const newEntry = [
      '## 3. Verify writes— 「read it back」', '', '**Reinforcing event**: New evidence.', '',
      '**Related patterns:**', '- #999 (Missing entry) — applies here',
      '- Connects to Historical entry', '- See other branches', '- Read the actual output — similar',
      '- #1 (Read the actual output) — supports this method', '- Whitelist over blacklist',
      '- Contrast with accepting the narrower fix', '- Contrasts with settling for a workaround',
      '- See Issue #687 and PR #12', '',
    ].join('\n');
    assert.equal((await edit(anchor, anchor + '\n' + newEntry)).ok, true);
    assert.equal(read('memory/' + patterns), originalPatterns.replace('Existing body.', 'Existing body.\n\n' + malformed)
      + '\n' + newEntry);
    return 'invalid stage-two JSON after tool edits';
  });
  assert.equal(recovered.failed, false);
  assert.equal(db.getCoverageEnd('origin'), 1);
  const dated = ({ error_type: type, text, source }) => ({ type, date: '2026-11-27', text, source });
  assert.deepEqual(read(ledger).trim().split('\n').map(line => JSON.parse(line)),
    [recurring, boundary, earlierDate, sameDate, dated(correction), dated(single), dated(alreadyCountedDate)]);
  assert.equal(controls.length, 1);
  const material = reviewMaterial(controls[0]);
  assert.deepEqual(material.personality_candidates, [{ type: recurring.type, records: [recurring, dated(correction)] }]);
  assert.doesNotMatch(controls[0][2], /recovered from earlier runs/);
  const run = JSON.parse(read('activity-monitor/memory-dreaming/2026-11-27/run.json'));
  assert.equal(Object.hasOwn(run, 'recoveredBy'), false);
  assert.deepEqual(material.candidates, []);
  assert.equal(notices.length, 2);
  assert.equal(notices[0], [
    '记忆做梦更新了你的思维模式。',
    'Memory dreaming updated your thinking patterns.',
    'Added: 3. Verify writes— 「read it back」',
    'Format check: 2 Reinforced header off format (#1, #3); 3 Related reference without #N (#3); 1 dangling reference (#3)',
  ].join('\n'));
  assert.match(notices[1], /invalid second-stage result/);
});

test('review approval setting selects the instructions and owner routing fields', async t => {
  for (const skip of [undefined, false, true]) {
    const { root } = fixture(t);
    const controls = [];
    const rule = ruleItem('Check the final fixture', 'C4 #1', [1]);
    const config = { alert_target: 'telegram:fixture-owner' };
    if (skip !== undefined) config.memory_dream_skip_owner_approval = skip;
    const result = await runDream({ root, config, date: '2026-11-23', timezone: 'Asia/Singapore',
      database: () => fakeDatabase([raw('origin', [message(1, rule.text)])]), send: () => {},
      enqueue: args => { controls.push(args); return { ok: true }; },
      newModel: () => ({ stage }) => stage === 'stage1' ? JSON.stringify({ groups: [
        { group: 'origin', summary: 'Reusable rule fixture', items: [rule] },
      ] }) : JSON.stringify({ ...empty, rule_candidates: [ruleCandidate(rule.text, rule.source, rule.c4_ids)] }),
    });
    assert.equal(result.failed, false);
    assert.equal(controls.length, 1);
    const instructions = skip ? 'dream-review-automatic.md' : 'dream-rule-review.md';
    assert.ok(controls[0][2].includes(`references/${instructions}`));
    const material = reviewMaterial(controls[0]);
    const route = { channel: 'telegram', endpoint: 'fixture-owner' };
    assert.deepEqual(material.askOwnerVia, skip ? undefined : route);
    assert.deepEqual(material.notifyOwnerVia, skip ? route : undefined);
  }
});

const cleanupRows = [
  { category: 'duplicate', original: '- Verify fixture scope.', replacement: '',
    reason: 'Keep the matching rule in the system instructions.', owner_prediction: 'Approve because the system rule covers it.' },
  { category: 'superseded', original: '- Check the fixture migration by November 1.', replacement: '',
    reason: 'References record fixture migration completion on November 1.', owner_prediction: 'Approve because the migration is done.' },
  { category: 'shorten', original: '- Always check the final file by reading it back. (C4 #1)',
    replacement: '- Read back the final file. (C4 #1)', reason: 'The shorter text preserves the check and source.',
    owner_prediction: 'Approve because the verification stays required.' },
];

function weeklyFixture(t, { split = true } = {}) {
  const { root, read, write } = fixture(t);
  const pathsFor = runtime => instructionPaths(runtime, { zylosDir: root });
  const defaultSystem = pathsFor(DEFAULT_RUNTIME).systemPath;
  const runtime = SUPPORTED_RUNTIMES.find(id => pathsFor(id).systemPath !== defaultSystem);
  const { userPath, systemPath, markerPath } = pathsFor(runtime);
  const relative = file => path.relative(root, file);
  const destination = relative(userPath);
  const rules = '# Global rules\n\n' + cleanupRows.map(row => row.original).join('\n') + '\n';
  const docs = {
    [destination]: rules,
    [relative(systemPath)]: '# Systems\n\n- Verify fixture scope.\n',
    'memory/identity.md': '# Identity\n\nI am Fixture.\n',
    'memory/references.md': '# References\n\nFixture migration completed on November 1.\n',
  };
  for (const [file, body] of Object.entries(docs)) write(file, body);
  if (split) write(relative(markerPath), '{}');
  write(relative(defaultSystem), 'Wrong system instruction fixture');
  write('memory/session-groups/origin/rules.md', 'Excluded group rule fixture');
  const calls = [], controls = [], notices = [];
  const run = ({ date = '2026-11-22', config = {}, db = fakeDatabase([]), queueResult = { ok: true },
    model = ({ stage }) => JSON.stringify(stage === 'ruleCleanup' ? { cleanup_candidates: cleanupRows } : tidy),
  } = {}) => runDream({
    root, config: { runtime, ...config }, date, timezone: 'Asia/Singapore', database: () => db,
    send: notice => notices.push(notice),
    enqueue: args => { controls.push(args); return queueResult; },
    newModel: () => options => { calls.push(options); return model(options); },
  });
  return {
    root, read, write, run, calls, controls, notices, destination, docs, rules,
    material: (index = 0) => reviewMaterial(controls[index]),
  };
}

function longHeader(bytes, newline = '\n') {
  const prefix = pageText('Oversized header', 'active', '2026-11-20', '').split('\n\n')[0].replaceAll('\n', newline);
  const remaining = bytes - Buffer.byteLength(prefix);
  return prefix + '旧'.repeat(Math.floor(remaining / 3)) + 'x'.repeat(remaining % 3);
}

const shortHeader = pageText('Oversized header', 'active', '2026-11-20', 'current aliases').split('\n\n')[0];
const condensedBody = '## Current\nCondensed result';
const oldBody = `## Current\n${'a'.repeat(25 * 1024)}`;

for (const bytes of [12288, 12289]) {
  test(`weekly tidy uses a strict 12 KiB header rewrite threshold (${bytes} bytes)`, async t => {
    const fx = weeklyFixture(t);
    const ref = 'reference/projects/oversized.md';
    const header = longHeader(bytes, '\r\n');
    const original = `${header}\r\n\r\n${oldBody}\n`;
    fx.write(`memory/${ref}`, original);
    rebuild(fx.root);
    const result = await fx.run({ model: ({ stage, input }) => {
      if (stage === 'condense') {
        assert.equal(fx.read(`memory/archive/dreaming/2026-11-21/${ref}`), original);
        return JSON.stringify({ header: shortHeader, body: condensedBody });
      }
      return JSON.stringify(stage === 'ruleCleanup' ? { cleanup_candidates: [] } : tidy);
    } });
    const inputs = fx.calls.filter(call => call.stage === 'condense').map(call => call.input);
    assert.equal(inputs.length, 1);
    assert.deepEqual(result.warnings, []);
    assert.equal(JSON.parse(fx.read('activity-monitor/memory-dreaming/2026-11-21/run.json')).stats.tidy.condensed, 1);
    if (bytes === 12288) {
      assert.doesNotMatch(inputs[0], /Header to rewrite/);
      assert.match(inputs[0], /^Body size limit: 12285 bytes/m);
      assert.equal(fx.read(`memory/${ref}`), `${header}\n\n${condensedBody}\n`);
    } else {
      assert.match(inputs[0], /header is 12289 bytes.*12288 bytes.*4096 bytes/);
      assert.match(inputs[0], /^Body size limit: 20477 bytes/m);
      assert.ok(inputs[0].includes(`## Header to rewrite\n${header}\n\n## Body\n`));
      assert.equal(fx.read(`memory/${ref}`), `${shortHeader}\n\n${condensedBody}\n`);
      const index = fx.read('memory/reference/projects/INDEX.md');
      assert.match(index, /^\| active \| 2026-11-20 \| Oversized header \| oversized\.md \| current aliases \|$/m);
      assert.doesNotMatch(index, /旧/);
    }
  });
}

test('weekly tidy rejects invalid rewritten headers before it writes', async t => {
  const { root, read } = fixture(t);
  const ref = 'reference/projects/oversized.md';
  const original = `${longHeader(12289)}\n\n${oldBody}\n`;
  createPage(root, ref, original);
  rebuild(root);
  const invalid = [
    [shortHeader + '界'.repeat(1400), /\b4096\b/],
    [shortHeader.replace('# Oversized header', '# Changed title'), /\btitle\b/i],
    [shortHeader.replace('<!-- zylos:entry kind=projects -->\n', ''), /\bmarker\b/i],
    [shortHeader.replace('** active', '** completed'), /\bStatus\b/i],
    [shortHeader.replace('2026-11-20', '2026-11-21'), /\bUpdated\b/i],
    [shortHeader + '\n- **Status:** active', /\bStatus\b/i],
    [shortHeader + '\n- **Updated:** 2026-11-20', /\bUpdated\b/i],
    [shortHeader + '\n', /\b(?:newline|line break)\b/i],
    [shortHeader + '\n\t \n- **Description:** Fixture', /\bblank line/i],
    [shortHeader + '\n## Current', /## /],
    ['', /\bempty\b/i],
  ];
  const checked = [];
  const { warnings } = await tidyReference({ root, date: '2026-11-22', mutate: action => action(),
    repair: () => [], call: async () => tidy,
    condense: async (_, check) => {
      for (const [header, expected] of invalid) {
        assert.throws(() => check({ header, body: condensedBody }), expected);
        checked.push(expected);
      }
      return check({ header: shortHeader, body: condensedBody });
    },
  });
  assert.deepEqual(checked, invalid.map(([, expected]) => expected));
  assert.deepEqual(warnings, []);
  assert.equal(read(`memory/${ref}`), `${shortHeader}\n\n${condensedBody}\n`);
});

test('the dream round retries an invalid rewritten header three times and preserves the page', async t => {
  const fx = weeklyFixture(t);
  const ref = 'reference/projects/oversized.md';
  const original = `${longHeader(12289)}\n\n${oldBody}\n`;
  fx.write(`memory/${ref}`, original);
  rebuild(fx.root);
  const result = await fx.run({ model: ({ stage }) => {
    if (stage === 'condense') {
      return JSON.stringify({ header: shortHeader.replace('2026-11-20', '2026-11-21'), body: condensedBody });
    }
    return JSON.stringify(stage === 'ruleCleanup' ? { cleanup_candidates: [] } : tidy);
  } });
  const inputs = fx.calls.filter(call => call.stage === 'condense').map(call => call.input);
  assert.equal(inputs.length, 3);
  for (const input of inputs.slice(1)) {
    assert.ok(input.startsWith(inputs[0]));
    assert.match(input.slice(inputs[0].length), /\bUpdated\b/i);
  }
  const { stats } = JSON.parse(fx.read('activity-monitor/memory-dreaming/2026-11-21/run.json'));
  assert.equal(stats.tidy.condensed, 0);
  assert.equal(stats.tidy.condenseFailed, 1);
  assert.equal(result.warnings.length, 1);
  assert.ok(result.warnings[0].includes(ref));
  assert.match(result.warnings[0], /\b12289\b/);
  assert.match(result.warnings[0], /\bUpdated\b/i);
  assert.equal(fx.read(`memory/${ref}`), original);
  assert.equal(fx.read(`memory/archive/dreaming/2026-11-21/${ref}`), original);
});

test('condense output requires a string header and accepts an empty one', () => {
  const parse = value => parseDreamResult('condense', JSON.stringify({ body: condensedBody, ...value }));
  assert.deepEqual(parse({ header: '' }), { header: '', body: condensedBody });
  assert.throws(() => parse({}), /header/);
  assert.throws(() => parse({ header: 5 }), /header/);
});

test('weekly tidy rewrites a long decision page header only on the final call after notes', async t => {
  const fx = weeklyFixture(t);
  const ref = 'reference/decisions/oversized.md';
  const header = [
    '# Oversized decision header', '<!-- zylos:entry kind=decisions -->',
    '- **Status:** active', '- **Updated:** 2026-11-20',
  ].join('\n');
  const oldHeader = `${header}\n- **Scope:** ${'旧'.repeat(4096)}`;
  const newHeader = `${header}\n- **Scope:** current scope`;
  const newBody = '## 2026-11-20\n### Decision\nCondensed decision';
  const entries = Array.from({ length: 240 }, (_, index) => `- Entry ${index}\n  ${'a'.repeat(740)}`);
  const body = `## 2026-11-20\n${entries.join('\n')}`;
  fx.write(`memory/${ref}`, `${oldHeader}\n\n${body}\n`);
  rebuild(fx.root);
  const result = await fx.run({ model: ({ stage, input }) => {
    if (stage === 'condense') {
      const part = /^## Body part (\d+) of \d+$/m.exec(input);
      const value = part
        ? { header: 'Ignore the header from a notes call', body: `## Notes\nSummary for part ${part[1]}` }
        : { header: newHeader, body: newBody };
      return JSON.stringify(value);
    }
    return JSON.stringify(stage === 'ruleCleanup' ? { cleanup_candidates: [] } : tidy);
  } });
  const inputs = fx.calls.filter(call => call.stage === 'condense').map(call => call.input);
  assert.equal(inputs.length, 3);
  for (const [index, input] of inputs.slice(0, -1).entries()) {
    assert.match(input, new RegExp(`^## Body part ${index + 1} of 2$`, 'm'));
    assert.match(input, /Header \(kept as is by the script\)/);
    assert.doesNotMatch(input, /Header to rewrite/);
  }
  const final = inputs.at(-1);
  assert.match(final, /Header to rewrite/);
  assert.match(final, /Summary for part 1[\s\S]*Summary for part 2/);
  assert.doesNotMatch(final, /Ignore the header from a notes call/);
  assert.deepEqual(result.warnings, []);
  assert.equal(fx.read(`memory/${ref}`), `${newHeader}\n\n${newBody}\n`);
});

test('weekly tasks run after a partial Stage 1 failure and a successful Stage 2', async t => {
  const fx = weeklyFixture(t);
  const db = fakeDatabase([
    raw('accepted', [message(1, 'raw '.repeat(26000))]),
    raw('failed', [message(2, 'raw '.repeat(26000))]),
  ]);
  const result = await fx.run({ db, model: ({ stage, input }) => {
    if (stage === 'stage1') {
      if (input.includes('## Group failed')) throw new Error('Fixture extraction failure');
      return responses(['accepted']);
    }
    return JSON.stringify({ stage2: empty, ruleCleanup: { cleanup_candidates: [] }, tidy }[stage]);
  } });
  assert.equal(result.failed, true);
  assert.equal(result.failedBatches.length, 1);
  assert.equal(db.getCoverageEnd('accepted'), 1);
  assert.equal(db.getCoverageEnd('failed'), 0);
  assert.deepEqual(fx.calls.slice(-3).map(({ stage }) => stage), ['stage2', 'ruleCleanup', 'tidy']);
  assert.deepEqual(JSON.parse(fx.read(weeklyState)), weeklyDone('2026-11-22'));
});

test('extraction, weekly tidy and page condensing stop at a recognized context overflow; extraction still retries other failures', async t => {
  const fx = weeklyFixture(t);
  const large = 'reference/projects/large.md';
  createPage(fx.root, large, pageText('large', 'active', '2026-11-20', 'large', `## 当前状况\n${'y'.repeat(25 * 1024)}`));
  rebuild(fx.root);
  const db = fakeDatabase([
    raw('overflow', [message(1, 'raw '.repeat(26000))]),
    raw('failed', [message(2, 'raw '.repeat(26000))]),
    raw('accepted', [message(3, 'raw '.repeat(26000))]),
  ]);
  const overflow = () => { throw Object.assign(new Error('Fixture context overflow'), { contextOverflow: true }); };
  const result = await fx.run({ db, model: ({ stage, input }) => {
    if (stage === 'stage1') {
      if (input.includes('## Group overflow')) overflow();
      if (input.includes('## Group failed')) throw new Error('Fixture extraction failure');
      return responses(['accepted']);
    }
    if (stage === 'tidy' || stage === 'condense') overflow();
    return JSON.stringify({ stage2: empty, ruleCleanup: { cleanup_candidates: [] } }[stage]);
  } });
  const count = (stage, text) => fx.calls.filter(call => call.stage === stage && call.input.includes(text)).length;
  assert.equal(count('stage1', '## Group overflow'), 1);
  assert.equal(count('stage1', '## Group failed'), 3);
  assert.equal(count('stage1', '## Group accepted'), 1);
  assert.equal(count('tidy', ''), 1);
  assert.equal(count('condense', large), 1);
  assert.deepEqual(result.failedBatches.map(({ groups, error }) => [groups.join(), error]).sort(),
    [['failed', 'Fixture extraction failure'], ['overflow', 'Fixture context overflow']]);
  assert.equal(db.getCoverageEnd('accepted'), 3);
  assert.match(result.warnings.join('\n'), /Weekly memory tidy failed: Fixture context overflow/);
  assert.match(result.warnings.join('\n'), /reference\/projects\/large\.md/);
});

test('weekly tasks remain due after Stage 2 exhausts retries for an ordinary failure', async t => {
  const fx = weeklyFixture(t);
  const db = fakeDatabase([raw('origin', [message(1, 'Fixture message')])]);
  const previous = weeklyDone('2026-11-15');
  fx.write(weeklyState, JSON.stringify(previous));
  const result = await fx.run({ db, model: ({ stage }) => {
    if (stage === 'stage1') return responses(['origin']);
    if (stage === 'stage2') throw new Error('Fixture model failure');
    assert.fail('Unexpected weekly call: ' + stage);
  } });
  assert.equal(result.failed, true);
  assert.equal(result.stageTwoError, 'Fixture model failure');
  assert.deepEqual(fx.calls.map(({ stage }) => stage), ['stage1', 'stage2', 'stage2', 'stage2']);
  assert.equal(db.getCoverageEnd('origin'), 0);
  assert.deepEqual(JSON.parse(fx.read(weeklyState)), previous);
});

test('weekly cleanup reviews the full current instructions without tools or group rules, even without new conversations', async t => {
  const fx = weeklyFixture(t);
  assert.equal((await fx.run()).failed, false);
  assert.deepEqual(fx.calls.map(call => call.stage), ['ruleCleanup', 'tidy']);
  const [cleanup] = fx.calls;
  assert.equal(cleanup.tools, false);
  for (const [file, body] of Object.entries(fx.docs)) {
    assert.ok(cleanup.input.includes(`### ${file}\n${body}`), file);
    assert.equal(fx.read(file), body);
  }
  assert.doesNotMatch(cleanup.input, /rules\.md|Excluded group rule fixture|Wrong system instruction fixture/);
  assert.deepEqual(fx.material(), {
    askOwnerVia: null,
    candidates: [],
    personality_candidates: [],
    cleanup_candidates: cleanupRows.map(row => ({ ...row, destination: fx.destination })),
  });
  assert.equal(fx.controls.length, 1);
  assert.match(fx.controls[0][2], /3 global rule cleanup suggestion\(s\).*references\/dream-rule-review\.md/);

  assert.equal((await fx.run({ date: '2026-11-29' })).failed, false);
  assert.deepEqual(fx.calls.map(call => call.stage), ['ruleCleanup', 'tidy', 'ruleCleanup', 'tidy']);
  assert.equal(fx.controls.length, 2);
  assert.equal(fx.read(fx.destination), fx.rules);
});

test('the completed weekly steps make no model call on a later date in the same week', async t => {
  const fx = weeklyFixture(t);
  fx.write(weeklyState, JSON.stringify(weeklyDone('2026-11-22')));
  assert.equal((await fx.run({ date: '2026-11-23' })).failed, false);
  assert.deepEqual(fx.calls, []);
  assert.deepEqual(fx.controls, []);
});

test('weekly cleanup and new rule candidates share one control, with deletion approval in automatic mode', async t => {
  const fx = weeklyFixture(t);
  const config = { memory_dream_skip_owner_approval: true, alert_target: 'telegram:fixture-owner' };
  const rule = ruleItem('Check fixture coverage', 'C4 #1', [1]);
  const candidate = ruleCandidate(rule.text, rule.source, rule.c4_ids);
  const db = fakeDatabase([raw('origin', [message(1, rule.text)])]);
  await fx.run({ config, db, model: ({ stage }) => JSON.stringify({
    stage1: { groups: [{ group: 'origin', summary: 'Reusable rule', items: [rule] }] },
    stage2: { ...empty, rule_candidates: [candidate] },
    ruleCleanup: { cleanup_candidates: cleanupRows },
    tidy,
  }[stage]) });
  assert.equal(fx.controls.length, 1);
  assert.match(fx.controls[0][2], /references\/dream-review-automatic\.md/);
  const material = fx.material();
  const route = { channel: 'telegram', endpoint: 'fixture-owner' };
  assert.deepEqual(material.askOwnerVia, route);
  assert.deepEqual(material.notifyOwnerVia, route);
  assert.equal(material.candidates.length, 1);
  assert.equal(material.candidates[0].destination, `${fx.destination} or memory/session-groups/origin/rules.md`);
  assert.equal(material.cleanup_candidates.length, 3);
  assert.equal(db.getCoverageEnd('origin'), 1);
  assert.equal(fx.read(fx.destination), fx.rules);

  await fx.run({ date: '2026-11-29', config,
    model: ({ stage }) => JSON.stringify(stage === 'ruleCleanup' ? { cleanup_candidates: [cleanupRows[2]] } : tidy),
  });
  assert.equal(fx.controls.length, 2);
  const shorteningOnly = fx.material(1);
  assert.equal(Object.hasOwn(shorteningOnly, 'askOwnerVia'), false);
  assert.deepEqual(shorteningOnly.notifyOwnerVia, route);
  assert.deepEqual(shorteningOnly.cleanup_candidates, [{ ...cleanupRows[2], destination: fx.destination }]);
});

test('pending split instruction migration warns once per weekly period', async t => {
  const fx = weeklyFixture(t, { split: false });
  const warning = 'Weekly global rule review could not finish: Cannot identify the system-only instructions before split instruction migration';
  for (const date of ['2026-11-22', '2026-11-29']) {
    fx.calls.length = 0;
    const result = await fx.run({ date });
    assert.equal(result.failed, false);
    assert.deepEqual(result.warnings, [warning]);
    assert.deepEqual(fx.calls.map(call => call.stage), ['tidy']);
    assert.deepEqual(JSON.parse(fx.read(weeklyState)), weeklyDone(date));
    if (date === '2026-11-22') {
      fx.calls.length = 0;
      assert.deepEqual((await fx.run({ date: '2026-11-23' })).warnings, []);
      assert.deepEqual(fx.calls, []);
    }
  }
  assert.deepEqual(fx.notices, [warning, warning]);
});

test('failed global rule review warns once and reference tidy still archives completed work', async t => {
  const fx = weeklyFixture(t);
  const archived = 'reference/projects/finished.md';
  fx.write('memory/' + archived, [
    '# Finished project', '<!-- zylos:entry kind=projects -->', '- **Status:** completed',
    '- **Updated:** 2026-10-01', '', 'Fixture project finished.', '',
  ].join('\n'));
  rebuild(fx.root);
  const result = await fx.run({ model: ({ stage }) => {
    if (stage === 'ruleCleanup') throw new Error('Fixture model unavailable');
    return JSON.stringify(tidy);
  } });
  assert.equal(result.failed, false);
  assert.deepEqual(result.warnings, ['Weekly global rule review could not finish: Fixture model unavailable']);
  assert.equal(fx.notices.length, 1);
  assert.deepEqual(fx.calls.map(call => call.stage), ['ruleCleanup', 'tidy']);
  assert.equal(fs.existsSync(path.join(fx.root, 'memory', archived)), false);
  assert.match(fx.read('memory/reference/projects/archive/finished.md'), /Fixture project finished/);
  assert.deepEqual(fx.controls, []);
  assert.equal(fs.existsSync(path.join(fx.root, reviewDirectory)), false);
  assert.equal(fx.read(fx.destination), fx.rules);
  assert.deepEqual(JSON.parse(fx.read(weeklyState)), { tidy_last_date: '2026-11-22' });
  fx.calls.length = 0;
  assert.equal((await fx.run({ date: '2026-11-23' })).failed, false);
  assert.deepEqual(fx.calls.map(call => call.stage), ['ruleCleanup']);
  assert.deepEqual(JSON.parse(fx.read(weeklyState)), { tidy_last_date: '2026-11-22', rules_last_date: '2026-11-23' });
});

test('an empty weekly cleanup result creates no review material or control', async t => {
  const fx = weeklyFixture(t);
  const result = await fx.run({
    model: ({ stage }) => JSON.stringify(stage === 'ruleCleanup' ? { cleanup_candidates: [] } : tidy),
  });
  assert.equal(result.failed, false);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(fx.calls.map(call => call.stage), ['ruleCleanup', 'tidy']);
  assert.deepEqual(fx.controls, []);
  assert.equal(fs.existsSync(path.join(fx.root, reviewDirectory)), false);
  assert.deepEqual(JSON.parse(fx.read(weeklyState)), weeklyDone('2026-11-22'));
  fx.calls.length = 0;
  assert.equal((await fx.run({ date: '2026-11-23' })).failed, false);
  assert.deepEqual(fx.calls, []);
  assert.deepEqual(fx.controls, []);
});

test('cleanup output requires deletion and shortening rows to have matching edit semantics', () => {
  const parse = row => parseDreamResult('ruleCleanup', JSON.stringify({ cleanup_candidates: [row] }));
  assert.throws(() => parse({ ...cleanupRows[0], replacement: 'A replacement' }), /empty deletion replacement/);
  assert.throws(() => parse({ ...cleanupRows[2], replacement: '  ' }), /shorter nonempty rewrite/);
  assert.throws(() => parse({ ...cleanupRows[2], replacement: cleanupRows[2].original }), /shorter nonempty rewrite/);
  assert.throws(() => parse({ ...cleanupRows[2], owner_prediction: '' }), /owner_prediction.*invalid length/);
});

test('a Monday dream makes up both weekly steps and the next anchor stays on Sunday', async t => {
  const fx = weeklyFixture(t);
  assert.equal((await fx.run({ date: '2026-11-23' })).failed, false);
  assert.deepEqual(fx.calls.map(call => call.stage), ['ruleCleanup', 'tidy']);
  assert.deepEqual(JSON.parse(fx.read(weeklyState)), weeklyDone('2026-11-23'));
  assert.equal((await fx.run({ date: '2026-11-29' })).failed, false);
  assert.deepEqual(JSON.parse(fx.read(weeklyState)), weeklyDone('2026-11-29'));
});

test('a weekday stored as a string uses the same weekly anchor as a number', async t => {
  for (const weekday of [2, '2']) {
    const fx = weeklyFixture(t);
    const config = { memory_tidy_weekday: weekday };
    fx.write(weeklyState, JSON.stringify(weeklyDone('2026-11-17')));

    // Monday is still covered by the previous Tuesday. Wednesday makes up
    // the missed Tuesday, and the next Tuesday is due despite the late run.
    assert.deepEqual((await fx.run({ date: '2026-11-23', config })).warnings, []);
    assert.deepEqual(fx.calls, []);
    assert.deepEqual(JSON.parse(fx.read(weeklyState)), weeklyDone('2026-11-17'));
    for (const date of ['2026-11-25', '2026-12-01']) {
      fx.calls.length = 0;
      const result = await fx.run({ date, config });
      assert.equal(result.failed, false);
      assert.deepEqual(result.warnings, []);
      assert.deepEqual(fx.calls.map(call => call.stage), ['ruleCleanup', 'tidy']);
      assert.deepEqual(JSON.parse(fx.read(weeklyState)), weeklyDone(date));
    }
    assert.deepEqual(fx.notices, []);
  }
});

test('a failed main tidy call leaves only page tidy due for the next dream', async t => {
  const fx = weeklyFixture(t);
  const result = await fx.run({ model: ({ stage }) => {
    if (stage === 'tidy') throw new Error('tidy model unavailable');
    return JSON.stringify({ cleanup_candidates: cleanupRows });
  } });
  assert.match(result.warnings[0], /Weekly memory tidy failed: tidy model unavailable/);
  assert.deepEqual(JSON.parse(fx.read(weeklyState)), { rules_last_date: '2026-11-22' });
  assert.equal(fx.controls.length, 1);
  fx.calls.length = 0;
  assert.equal((await fx.run({ date: '2026-11-23' })).failed, false);
  assert.deepEqual(fx.calls.map(call => call.stage), ['tidy']);
  assert.deepEqual(JSON.parse(fx.read(weeklyState)), { rules_last_date: '2026-11-22', tidy_last_date: '2026-11-23' });
  assert.equal(fx.controls.length, 1);
});

test('failed weekly review enqueue leaves only rule review due for the next dream', async t => {
  const fx = weeklyFixture(t);
  const result = await fx.run({ queueResult: { ok: false, output: 'queue unavailable' } });
  assert.match(result.warnings[0], /could not queue/);
  assert.equal(fx.material().cleanup_candidates.length, 3);
  assert.deepEqual(JSON.parse(fx.read(weeklyState)), { tidy_last_date: '2026-11-22' });
  fx.calls.length = 0;
  assert.equal((await fx.run({ date: '2026-11-23' })).failed, false);
  assert.deepEqual(fx.calls.map(call => call.stage), ['ruleCleanup']);
  assert.deepEqual(JSON.parse(fx.read(weeklyState)), { tidy_last_date: '2026-11-22', rules_last_date: '2026-11-23' });
});

for (const { name, state, config, reason } of [
  { name: 'invalid weekly state', state: '{"rules_last_date":"2026-02-30"}',
    config: {}, reason: 'Invalid weekly tidy state' },
  { name: 'invalid weekday', state: JSON.stringify(weeklyDone('2026-11-15')),
    config: { memory_tidy_weekday: 'x' }, reason: 'memory_tidy_weekday must be an integer from 0 to 6' },
]) {
  test(`${name} warns and skips weekly work while the diary and coverage advance`, async t => {
    const fx = weeklyFixture(t);
    fx.write(weeklyState, state);
    const db = fakeDatabase([raw('origin', [message(1, 'Daily message')])]);
    const diary = 'Daily fixture diary.';
    const result = await fx.run({ config, db, model: ({ stage }) =>
      stage === 'stage1' ? responses(['origin']) : JSON.stringify({ ...empty, diary }),
    });
    assert.equal(result.failed, false);
    assert.deepEqual(fx.calls.map(call => call.stage), ['stage1', 'stage2']);
    assert.equal(db.getCoverageEnd('origin'), 1);
    assert.match(fx.read('memory/sessions/2026-11-21.md'), /Daily fixture diary/);
    const warning = `Weekly memory tidy skipped (${path.join(fx.root, weeklyState)}). Reason: ${reason}`;
    assert.deepEqual(result.warnings, [warning]);
    assert.deepEqual(fx.notices, [warning]);
    assert.equal(fx.read(weeklyState), state);
  });
}

test('workspace midnight handles offset changes and a skipped midnight', () => {
  const { midnightInTimeZone } = shared;
  assert.equal(midnightInTimeZone('2026-03-08', 'America/New_York'), '2026-03-08T05:00:00.000Z');
  assert.equal(midnightInTimeZone('2026-03-09', 'America/New_York'), '2026-03-09T04:00:00.000Z');
  assert.equal(midnightInTimeZone('2018-11-04', 'America/Sao_Paulo'), '2018-11-04T03:00:00.000Z');
  assert.equal(midnightInTimeZone('2026-11-01', 'America/Havana'), '2026-11-01T04:00:00.000Z');
});

test('two dreams keep a contiguous midnight prefix through the native single-session frontier', async t => {
  const { root, write } = fixture(t);
  write(weeklyState, JSON.stringify(weeklyDone('2026-11-22')));
  const { db, store } = c4Fixture(t, { readConfig: () => ({ state: 'ok', config: { session_mode: 'single' } }) });
  function seed(id, group, timestamp, { direction = 'out', status = 'delivered', action = null } = {}) {
    db.prepare(`INSERT INTO conversations(id, session_group, direction, channel, status, timestamp, content, delivery_action)
      VALUES (?, ?, ?, 'chat', ?, ?, ?, ?)`).run(id, group, direction, status, timestamp, `fixture ${id}`, action);
    db.prepare(`INSERT INTO group_heads(session_group, head_id) VALUES (?, ?)
      ON CONFLICT(session_group) DO UPDATE SET head_id=max(head_id, excluded.head_id)`).run(group, id);
  }
  const before = '2026-11-22 15:59:59';
  const midnight = Date.parse('2026-11-22T16:00:00Z') / 1000;
  seed(1, 'origin', before);
  seed(2, 'origin', midnight);
  seed(3, 'origin', before);
  seed(4, 'chat:notices', before, { action: 'system_notice' });
  seed(5, 'chat:notices', midnight, { action: 'system_notice' });
  seed(6, 'chat:notices', before, { action: 'system_notice' });
  seed(7, 'chat:old', before, { direction: 'in', status: 'pending' });
  seed(8, 'origin', before);
  assert.equal(store.getDeliveredFrontier('origin'), 6);
  // The global gap also bounds Origin with tomorrow's cutoff, where ID 2
  // no longer masks the gap.
  assert.deepEqual(store.getDreamConversations({ beforeTimestamp: '2026-11-23T16:00:00Z' })
    .find(group => group.group === 'origin').rows.map(row => row.id), [1, 2, 3]);
  const inputs = [];
  const run = date => runDream({ root, config: {}, date, timezone: 'Asia/Singapore',
    database: () => store, send: () => {},
    newModel: () => ({ stage, input }) => {
      if (stage === 'stage2') return JSON.stringify(empty);
      assert.equal(stage, 'stage1');
      inputs.push(Array.from(input.matchAll(/\(C4 #(\d+)\)/g), match => Number(match[1])));
      return responses(['origin']);
    },
  });
  assert.equal((await run('2026-11-23')).failed, false);
  assert.deepEqual(inputs, [[1]]);
  assert.equal(store.getCoverageEnd('origin'), 1);
  assert.equal(store.getCoverageEnd('chat:notices'), 4);
  assert.ok(store.claimConversation(7, { sessionMode: 'single' }));
  assert.ok(store.markDelivered(7, { sessionId: 'fixture', sessionGroup: 'origin' }));
  assert.equal((await run('2026-11-24')).failed, false);
  assert.deepEqual(inputs, [[1], [2, 3, 7, 8]]);
  assert.equal(store.getCoverageEnd('origin'), 8);
  assert.equal(store.getCoverageEnd('chat:notices'), 6);
  assert.deepEqual(store.getDreamConversations(), []);
});

test('Stage 2 includes fixed rule text in the rendered byte budget', async t => {
  const { root, write } = fixture(t);
  write(weeklyState, JSON.stringify(weeklyDone('2026-11-22')));
  const fixedRules = '固定规则'.repeat(6500);
  write('memory/ZYLOS.md', fixedRules);
  const db = fakeDatabase(['a', 'b'].map((group, index) => raw(group, [message(index + 1, 'raw '.repeat(26000))])));
  const sent = [];
  const result = await runDream({ root, date: '2026-11-23', timezone: 'Asia/Singapore', config: {},
    database: () => db, send: () => {}, newModel: () => ({ stage, input }) => {
      if (stage === 'stage1') {
        const [, group] = input.match(/## Group (\S+)/);
        const id = Number(input.match(/C4 #(\d+)/)[1]);
        // 460 KB of item text fits jointly. A single shared 78 KB rule block pushes it over 512 KiB.
        const item = { ...ruleItem('x'.repeat(230000), 'fixture-' + id, [id]), reusable: false };
        return JSON.stringify({ groups: [{ group, summary: 'fixture', items: [item] }] });
      }
      assert.equal(stage, 'stage2');
      assert.ok(input.includes(fixedRules));
      assert.ok(Buffer.byteLength(input) <= 512 * 1024);
      sent.push([...input.matchAll(/\(fixture-(\d+)\)/g)].map(match => Number(match[1])));
      return JSON.stringify(empty);
    },
  });
  assert.deepEqual(sent, [[1], [2]]);
  assert.equal(result.failed, false);
  assert.deepEqual(db.checkpoints.map(({ end }) => end), [1, 2]);
});

test('Stage 2 retries a valid reply with all memory tools denied and leaves that part uncovered', async t => {
  const { root, read, write } = fixture(t);
  write(weeklyState, JSON.stringify(weeklyDone('2026-11-22')));
  const db = fakeDatabase(['a', 'b'].map((group, index) => raw(group, [message(index + 1, 'raw '.repeat(26000))])));
  const attempts = [];
  const error = 'All attempted memory tools were denied during Stage 2';
  const result = await runDream({ root, date: '2026-11-23', timezone: 'Asia/Singapore', config: {},
    database: () => db, send: () => {}, newModel: () => ({ stage, input, reportToolStats }) => {
      if (stage === 'stage1') {
        const [, group] = input.match(/## Group (\S+)/);
        const id = Number(input.match(/C4 #(\d+)/)[1]);
        const item = { ...ruleItem('x'.repeat(270000), 'fixture-' + id, [id]), reusable: false };
        return JSON.stringify({ groups: [{ group, summary: 'fixture', items: [item] }] });
      }
      assert.equal(stage, 'stage2');
      const id = Number(input.match(/\(fixture-(\d+)\)/)[1]);
      attempts.push(id);
      if (id === 2) reportToolStats({ allMemoryToolsDenied: true });
      return JSON.stringify({ ...empty, diary: 'Diary ' + id });
    },
  });
  assert.deepEqual(attempts, [1, 2, 2, 2]);
  assert.equal(result.failed, true);
  assert.equal(result.stageTwoError, error);
  assert.deepEqual(db.checkpoints.map(({ group, end }) => [group, end]), [['a', 1]]);
  assert.equal(read('memory/sessions/2026-11-22.md'), 'Diary 1');
});

test('Stage 2 splits by group first, retains a prior page edit on singleton overflow and continues', async t => {
  const { root, read, write } = fixture(t);
  write(weeklyState, JSON.stringify(weeklyDone('2026-11-22')));
  const page = 'reference/projects/fixture.md';
  const malformed = '# Fixture project\n\nPartial page write';
  const repaired = '# Fixture project\n<!-- zylos:entry kind=projects -->\n- **Status:** active\n- **Updated:** 2026-11-22\n\nPartial page write';
  const db = fakeDatabase([raw('a', [1, 2, 3].map(id => message(id, 'raw '.repeat(26000)))),
    raw('b', [message(4, 'short')])]);
  const sent = [], notices = [], repairs = [];
  let singletonAttempts = 0;
  const advance = db.createCheckpoint;
  db.createCheckpoint = (group, end, ...rest) => {
    if (end === 1) assert.deepEqual(repairs, [page]);
    advance(group, end, ...rest);
  };
  const outcome = await runDream({ root, date: '2026-11-23', timezone: 'Asia/Singapore', config: {},
    database: () => db, send: text => notices.push(text), newModel: () => async ({ stage, input, page: repairPage, token, reportToolStats }) => {
      if (stage === 'stage1') {
        const [, group] = input.match(/## Group (\S+)/);
        const id = Number(input.match(/C4 #(\d+)/)[1]);
        const items = [{ ...ruleItem('Fixture lesson', 'fixture-' + id, [id]), reusable: false }];
        if (id === 1) items.push({ about: 'agent', matter: '', error_type: 'Fixture correction',
          from: 'owner', text: 'Check the record', source: 'C4 #1' });
        return JSON.stringify({ groups: [{ group, summary: 'fixture', items }] });
      }
      const edit = createMemoryEditor({ ZYLOS_MEMORY_DREAM_ROOT: root, ZYLOS_MEMORY_DREAM_TOKEN: token,
        ...(repairPage ? { ZYLOS_MEMORY_DREAM_PAGE: repairPage } : {}) });
      if (stage === 'repair') {
        assert.equal(repairPage, page);
        const header = (updated, previous) => updated.slice(0, updated.indexOf('\n\n' + previous));
        assert.equal((await edit({ op: 'edit', path: repairPage,
          expected: header(malformed, 'Partial page write'),
          replacement: header(repaired, 'Partial page write') })).ok, true);
        repairs.push(repairPage);
        return '{}';
      }
      assert.equal(stage, 'stage2');
      const ids = [...input.matchAll(/\(fixture-(\d+)\)/g)].map(match => Number(match[1]));
      sent.push(ids);
      if (ids.includes(1)) {
        if (ids.length === 1 && ++singletonAttempts === 1) {
          assert.equal((await edit({ op: 'create', path: page, replacement: malformed })).ok, true);
          reportToolStats({ toolCalls: 1 });
          throw new Error('Fixture timeout after writing a page');
        }
        throw Object.assign(new Error('Fixture context overflow'), { contextOverflow: true });
      }
      if (ids[0] === 2) assert.match(input, /Fixture project.*fixture\.md/);
      return JSON.stringify({ ...empty, diary: 'Diary ' + ids.join(', '), pages_changed: ['fixture.md'] });
    },
  });
  assert.equal(outcome.failed, false);
  assert.deepEqual(sent, [[1, 2, 3, 4], [1, 2, 3], [1, 2], [1], [1], [2], [3], [4]]);
  assert.deepEqual(db.checkpoints.map(({ end }) => end), [1, 2, 3, 4]);
  assert.equal(read('memory/' + page), repaired);
  const diary = read('memory/sessions/2026-11-22.md');
  assert.doesNotMatch(diary, /Diary 1/);
  assert.match(diary, /Diary 2[\s\S]*Diary 4/);
  assert.match(read('memory/reference/corrections.jsonl'), /Fixture correction/);
  assert.match(outcome.warnings.join('\n'), /group a, C4 messages 1–1[\s\S]*tools were called/);
  const log = JSON.parse(read('activity-monitor/memory-dreaming/2026-11-22/run.json'));
  assert.equal(log.stats.stage2.pages_changed, 3);
  assert.equal(notices.length, 1);
});

test('Stage 2 persists review evidence, corrections and diary before even the first checkpoint write', async t => {
  const { root, read, write } = fixture(t);
  write(weeklyState, JSON.stringify(weeklyDone('2026-11-22')));
  const db = fakeDatabase([raw('a', [message(1, 'first conversation')]), raw('b', [message(2, 'second conversation')])]);
  const advance = db.createCheckpoint;
  const attempts = [];
  db.createCheckpoint = (group, end, ...rest) => {
    const pending = JSON.parse(read('activity-monitor/memory-dreaming/2026-11-22/pending-rule-candidates.json'));
    assert.equal(pending[0].originalMessages[0].text, 'first conversation');
    assert.match(read('memory/reference/corrections.jsonl'), /Verified correction/);
    assert.equal(read('memory/sessions/2026-11-22.md'), 'Fixture diary');
    attempts.push(group);
    if (group === 'b') throw new Error('Interrupted after the first checkpoint');
    advance(group, end, ...rest);
  };
  const result = await runDream({ root, date: '2026-11-23', timezone: 'Asia/Singapore', config: {},
    database: () => db, send: () => {}, newModel: () => ({ stage }) => stage === 'stage1'
      ? JSON.stringify({ groups: [
        { group: 'a', summary: 'a', items: [ruleItem('Fixture rule', 'C4 #1', [1]),
          { about: 'agent', matter: '', error_type: 'Verified correction', from: 'owner', text: 'Fixture', source: 'C4 #1' }] },
        { group: 'b', summary: 'b', items: [] },
      ] }) : JSON.stringify({ ...empty, diary: 'Fixture diary', rule_candidates: [ruleCandidate('Fixture rule', 'C4 #1', [1])] }),
  });
  assert.equal(result.failed, true);
  assert.equal(result.error, 'Interrupted after the first checkpoint');
  assert.deepEqual(attempts, ['a', 'b']);
  assert.equal(db.getCoverageEnd('a'), 1);
  assert.equal(db.getCoverageEnd('b'), 0);
  assert.deepEqual(db.getDreamConversations().map(({ group }) => group), ['b']);
});

test('batch packing moves an entire fitting group and isolates the tail of an oversized group', () => {
  const record = (id, size) => ({ id, size });
  const groups = [
    { records: [record(1, 320000)] },
    { records: [record(2, 110000), record(3, 110000)] },
    { records: [record(4, 490000), record(5, 30000)] },
    { records: [record(6, 100)] },
  ];
  const render = records => 'x'.repeat(40000 + records.reduce((sum, row) => sum + row.size, 0));
  const parts = [];
  while (groups.length) parts.push(takeStageTwoBatch(groups, render).map(row => row.id));
  assert.deepEqual(parts, [[1], [2, 3], [4], [5], [6]]);
});

test('successful prefix is reviewed once and later groups remain uncovered after a final failure', async t => {
  const { root, read, write } = fixture(t);
  write('memory/references.md', '## Active IDs\n- Owner: Fixture owner\n');
  const patterns = 'users/fixture-owner/thinking-patterns.md';
  write('memory/' + patterns, '## 1. Initial fixture\n');
  write('memory/reference/corrections.jsonl', JSON.stringify({
    type: 'Fixture correction', date: '2026-11-21', source: 'C4 #0', text: 'Earlier evidence',
  }) + '\n');
  write('activity-monitor/memory-dreaming/2026-11-21/run.json', JSON.stringify({ status: 'failed' }));
  const db = fakeDatabase([raw('a', [1, 2, 3, 4].map(id => message(id, 'raw '.repeat(26000))))]);
  const inputIds = [], notices = [], controls = [];
  const longError = 'Fixture failure ' + 'x'.repeat(700);
  const result = await runDream({ root, date: '2026-11-23', timezone: 'Asia/Singapore', config: {},
    database: () => db, send: text => notices.push(text),
    enqueue: args => { controls.push(args); return { ok: true }; },
    newModel: () => ({ stage, input }) => {
      if (stage === 'stage1') {
        const id = Number(input.match(/C4 #(\d+)/)[1]);
        return JSON.stringify({ groups: [{ group: 'a', summary: 'Fixture', items: [
          { ...ruleItem('x'.repeat(270000), 'fixture-' + id, [id]), reusable: false },
          { about: 'agent', matter: '', error_type: 'Fixture correction', from: 'owner',
            text: 'Evidence ' + id, source: 'C4 #' + id },
          ruleItem('Fixture candidate ' + id, 'C4 #' + id, [id]),
        ] }] });
      }
      assert.equal(stage, 'stage2');
      const id = Number(input.match(/\(fixture-(\d+)\)/)[1]);
      inputIds.push(id);
      if (id === 1) write('memory/' + patterns, '## 1. Initial fixture\n\n## 2. New fixture\n');
      if (id > 1) assert.match(input, /Last numbered heading .*2\. New fixture/);
      if (id === 3) throw new Error(longError);
      return JSON.stringify({ ...empty, diary: 'Diary ' + id, pages_changed: ['fixture-' + id],
        rule_candidates: [ruleCandidate('Fixture candidate ' + id, 'C4 #' + id, [id])] });
    },
  });
  assert.equal(result.failed, true);
  assert.deepEqual(inputIds, [1, 2, 3, 3, 3]);
  assert.equal(db.getCoverageEnd('a'), 2);
  assert.deepEqual(db.getDreamConversations()[0].rows.map(({ id }) => id), [3, 4]);
  assert.equal(controls.length, 1);
  const review = reviewMaterial(controls[0]);
  assert.deepEqual(review.candidates.map(({ c4_ids }) => c4_ids), [[1], [2]]);
  assert.deepEqual(review.personality_candidates[0].records.map(({ text }) => text),
    ['Earlier evidence', 'Evidence 1', 'Evidence 2']);
  const log = JSON.parse(read('activity-monitor/memory-dreaming/2026-11-22/run.json'));
  assert.equal(log.stats.stage2.pages_changed, 2);
  assert.equal(log.stats.calls.filter(call => !call.ok)[0].error, longError.slice(0, 500));
  assert.equal(notices.filter(text => text.includes('New fixture')).length, 1);
  assert.ok(notices.some(text => text.endsWith(longError.slice(0, 200))));
  assert.ok(notices.every(text => !text.includes(longError.slice(0, 201))));
});

const recoveryDate = '2026-11-22';
const recoveryRunDate = '2026-11-23';
const nextRunDate = '2026-11-24';
const ledgerPath = 'memory/reference/corrections.jsonl';
const runPath = (name, file) => `activity-monitor/memory-dreaming/${name}/${file}`;
const correction = (type, date, extra = {}) => ({ type, date, text: `Evidence for ${type}`, source: 'C4 #1', ...extra });
const correctionItem = type => ({
  about: 'agent', matter: 'Fixture', error_type: type, from: 'owner', text: `Evidence for ${type}`, source: 'C4 #1',
});
const ruleFixture = (text, overrides = {}) => ({
  ...ruleCandidate(text, 'C4 #1', []), destination: 'memory/ZYLOS.md (source group unknown)',
  originalMessages: [], ...overrides,
});

function recoveryFixture(t) {
  const { root, read, write } = fixture(t);
  const controls = [], notices = [];
  const writeJson = (file, value) => write(file, JSON.stringify(value));
  const record = name => JSON.parse(read(runPath(name, 'run.json')));
  const ledger = rows => write(ledgerPath, rows.map(row => JSON.stringify(row) + '\n').join(''));
  function seed(name, { rules, types, status = 'failed', review = 'pending' } = {}) {
    writeJson(runPath(name, 'run.json'), { status, date: name.slice(0, 10), review });
    if (rules !== undefined) writeJson(runPath(name, 'pending-rule-candidates.json'), rules);
    if (types !== undefined) writeJson(runPath(name, 'pending-identity-types.json'), types);
  }
  const run = (date = recoveryRunDate, options = {}) => {
    writeJson(weeklyState, weeklyDone(date));
    return runDream({
      root, date, timezone: 'Asia/Singapore', config: {}, database: () => fakeDatabase([]),
      newModel: () => ({ stage }) => assert.fail(`Unexpected model stage ${stage}`),
      send: message => notices.push(message),
      enqueue: args => { controls.push(args); return { ok: true }; },
      ...options,
    });
  };
  return { root, read, write, run, seed, record, ledger, controls, notices };
}

function singlePart({ rules = [], items = [], db = fakeDatabase([raw('origin', [message(1, 'Fixture')])]), onMerge } = {}) {
  return {
    database: () => db,
    newModel: () => ({ stage }) => {
      if (stage === 'stage1') return JSON.stringify({ groups: [{ group: 'origin', summary: 'Fixture', items }] });
      assert.equal(stage, 'stage2');
      onMerge?.();
      return JSON.stringify({ ...empty, rule_candidates: rules });
    },
  };
}

const dreamCommandUrl = new URL('../../../../cli/commands/dream.js', import.meta.url).href;
const fixedCliDate = `globalThis.Date = class extends Date {
  constructor(...args) { super(...(args.length ? args : ['2026-11-23T04:00:00.000Z'])); }
};`;
const cliInvocation = ['--input-type=module', '-e',
  `${fixedCliDate} await (await import(${JSON.stringify(dreamCommandUrl)})).dreamCommand([])`];
const execFileAsync = promisify(execFile);

function archiveFixture(fx) {
  // Only the spawned dream worker is a stand-in. The command and its archive code are real.
  fx.write('.claude/skills/zylos-memory/scripts/dream.js', 'console.log("fixture worker reached");\n');
  fx.write('.env', 'TZ=Asia/Singapore\n');
  const archiveEnv = { ...process.env, HOME: fx.root, ZYLOS_DIR: fx.root, TZ: 'Asia/Singapore' };
  return {
    archiveEnv,
    archive: () => execFileAsync(process.execPath, cliInvocation, { env: archiveEnv, timeout: 5000 }),
  };
}

test('dream recovery: submits an older pending round once and records its provenance', async t => {
  const fx = recoveryFixture(t);
  const old = '2026-11-21';
  const rules = [ruleFixture('First'), ruleFixture('Second')];
  const evidence = [correction('A', '2026-11-20'), correction('A', old)];
  fx.seed(old, { rules, types: ['A'] });
  fx.ledger(evidence);
  assert.equal((await fx.run()).failed, false);
  assert.equal(fx.controls.length, 1);
  assert.match(fx.controls[0][2], /2 rule candidate\(s\) and 1 identity type\(s\) recovered from earlier runs: 2026-11-21/);
  const { candidates, personality_candidates } = reviewMaterial(fx.controls[0]);
  assert.deepEqual(candidates, rules.map(rule => ({ ...rule, recoveredFrom: old })));
  assert.deepEqual(personality_candidates, [{ type: 'A', records: evidence }]);
  assert.deepEqual(fx.record(old), { status: 'failed', date: old, review: 'done', recoveredBy: recoveryDate });
  await fx.run(nextRunDate);
  assert.equal(fx.controls.length, 1);
});

test('dream recovery: resumes review after interruption without re-extracting committed messages', async t => {
  const fx = recoveryFixture(t);
  const db = fakeDatabase([raw('origin', [1, 2].map(id => message(id, 'fixture '.repeat(14000))))]);
  fx.ledger([correction('A', '2026-11-21')]);
  const controller = new AbortController();
  const rule = ruleCandidate('First part rule', 'C4 #1', [1]);
  const extracted = [];
  function model({ stage, input }) {
    if (stage === 'stage1') {
      const id = Number(input.match(/C4 #(\d+)/)[1]);
      extracted.push(id);
      const items = [{ ...ruleItem('x'.repeat(275000), `fixture-${id}`, [id]), reusable: false }];
      if (id === 1) items.push(ruleItem(rule.text, rule.source, [1]), correctionItem('A'));
      return JSON.stringify({ groups: [{ group: 'origin', summary: 'Fixture', items }] });
    }
    assert.equal(stage, 'stage2');
    if (input.includes('fixture-2')) {
      if (!controller.signal.aborted) controller.abort(new Error('Interrupted in the second part'));
      return JSON.stringify(empty);
    }
    return JSON.stringify({ ...empty, rule_candidates: [rule] });
  }
  const options = { database: () => db, newModel: () => model };
  const result = await fx.run(recoveryRunDate, { ...options, signal: controller.signal });
  assert.equal(result.error, 'Interrupted in the second part');
  assert.equal(fx.controls.length, 0);
  assert.equal(fx.record(recoveryDate).review, 'pending');
  assert.equal(db.getCoverageEnd('origin'), 1);
  assert.deepEqual(JSON.parse(fx.read(runPath(recoveryDate, 'pending-identity-types.json'))), ['A']);
  assert.equal(JSON.parse(fx.read(runPath(recoveryDate, 'pending-rule-candidates.json')))[0].text, rule.text);
  extracted.length = 0;
  await fx.run(nextRunDate, options);
  assert.deepEqual(extracted, [2]);
  assert.equal(fx.controls.length, 1);
  const material = reviewMaterial(fx.controls[0]);
  assert.deepEqual(material.candidates.map(({ text, recoveredFrom }) => [text, recoveredFrom]), [[rule.text, recoveryDate]]);
  assert.deepEqual(material.personality_candidates.map(({ type }) => type), ['A']);
});

test('dream recovery: the CLI can archive twice without moving review material or losing pending candidates', async t => {
  const fx = recoveryFixture(t);
  const { archive } = archiveFixture(fx);
  const previous = recoveryDate;
  await fx.run(recoveryRunDate, finishWithSummaryFailure(fx));
  assert.deepEqual([fx.record(previous).status, fx.record(previous).review], ['failed', 'done']);
  const originalMaterial = reviewMaterial(fx.controls[0]);
  assert.equal(originalMaterial.candidates[0].text, 'Already sent');
  assert.match((await archive()).stdout, /fixture worker reached/);
  fx.seed(previous, { rules: [ruleFixture('Still pending')] });
  assert.match((await archive()).stdout, /fixture worker reached/);
  const archives = fs.readdirSync(dreamRunDirectory(fx.root)).filter(name => name.startsWith(previous + '.retry-'));
  assert.equal(archives.length, 2);
  const pending = archives.find(name => fx.record(name).review === 'pending');
  assert.ok(pending);
  await fx.run(recoveryRunDate);
  assert.equal(fx.controls.length, 2);
  assert.deepEqual(reviewMaterial(fx.controls[0]), originalMaterial);
  assert.notEqual(reviewPath(fx.controls[0]), reviewPath(fx.controls[1]));
  assert.deepEqual(reviewMaterial(fx.controls[1]).candidates, [{ ...ruleFixture('Still pending'), recoveredFrom: pending }]);
  assert.equal(fx.record(pending).review, 'done');
});

test('dream recovery: folds only complete replays of rule candidates', async t => {
  const fx = recoveryFixture(t);
  const base = ruleCandidate('Base', 'C4 #1', [1, 2]);
  const noIds = ruleCandidate('No IDs', 'Missing source', []);
  const current = { ...base, destination: 'memory/ZYLOS.md or memory/session-groups/origin/rules.md' };
  const sameNoIds = ruleFixture(noIds.text, { source: noIds.source });
  const otherText = { ...current, text: 'Distinct text' };
  const otherIds = { ...current, c4_ids: [2, 3] };
  const otherSource = { ...sameNoIds, source: 'Another source' };
  const otherTarget = { ...current, destination: 'memory/reference/preferences.md' };
  const otherAuthority = { ...current, owner_stated: false };
  const oldOnly = ruleFixture('Only in recovered rounds');
  fx.seed('2026-11-19', { rules: [current, sameNoIds, otherText, otherIds, otherSource,
    { ...current, c4_ids: [2, 1, 1] }, otherTarget, otherAuthority, oldOnly] });
  fx.seed('2026-11-20', { rules: [oldOnly] });
  const db = fakeDatabase([raw('origin', [message(1, 'One'), message(2, 'Two')])]);
  await fx.run(recoveryRunDate, singlePart({ db, rules: [base, base, noIds], items: [ruleItem(base.text, base.source, [1, 2])] }));
  const candidates = reviewMaterial(fx.controls[0]).candidates;
  const fields = ({ text, source, destination, owner_stated, c4_ids, recoveredFrom }) =>
    ({ text, source, destination, owner_stated, c4_ids, recoveredFrom });
  assert.deepEqual(candidates.map(fields), [
    ...[current, current, sameNoIds].map(fields),
    ...[otherText, otherIds, otherSource, otherTarget, otherAuthority, oldOnly]
      .map(rule => fields({ ...rule, recoveredFrom: '2026-11-19' })),
  ]);
});

test('dream recovery: failed enqueue keeps both rounds pending and warns before retrying', async t => {
  for (const fail of [() => ({ ok: false }), () => { throw new Error('Queue unavailable'); }]) {
    const fx = recoveryFixture(t);
    const current = ruleCandidate('Current', 'C4 #1', []);
    const old = '2026-11-21';
    fx.seed(old, { rules: [ruleFixture('Previous')] });
    const result = await fx.run(recoveryRunDate, {
      ...singlePart({ rules: [current] }),
      enqueue: args => { fx.controls.push(args); return fail(); },
    });
    assert.deepEqual([fx.record(recoveryDate).review, fx.record(old).review], ['pending', 'pending']);
    assert.deepEqual(result.warnings, [
      `Memory dreaming could not queue the candidate review. It will retry the next time dreaming reaches the review step. Review material: ${reviewPath(fx.controls[0])}`,
    ]);
    await fx.run(nextRunDate);
    assert.equal(fx.controls.length, 2);
    assert.deepEqual(reviewMaterial(fx.controls[1]).candidates.map(({ text }) => text), ['Previous', 'Current']);
    assert.deepEqual([fx.record(recoveryDate).review, fx.record(old).review], ['done', 'done']);
  }
});

test('dream recovery: ignores valid older material when the run has no review marker', async t => {
  const fx = recoveryFixture(t);
  const old = '2026-11-21';
  fx.seed(old, { review: null, rules: [ruleFixture('Legacy')] });
  fx.write(runPath(old, 'run.json'), '{"status":"failed"}');
  const pending = fx.read(runPath(old, 'pending-rule-candidates.json'));
  await fx.run();
  assert.deepEqual(fx.controls, []);
  assert.equal(fx.read(runPath(old, 'run.json')), '{"status":"failed"}');
  assert.equal(fx.read(runPath(old, 'pending-rule-candidates.json')), pending);
});

test('dream recovery: restores only the types recorded by the original run', async t => {
  const fx = recoveryFixture(t);
  const old = '2026-11-21';
  fx.seed(old, { types: ['A'] });
  fx.ledger(['A', 'B'].flatMap(type => [correction(type, '2026-11-20'), correction(type, old)]));
  await fx.run();
  assert.deepEqual(reviewMaterial(fx.controls[0]).personality_candidates.map(({ type }) => type), ['A']);
});

test('dream recovery: identity evidence excludes reviewed records and still needs two dates', async t => {
  const fx = recoveryFixture(t);
  const old = '2026-11-21';
  fx.seed(old, { types: ['A', 'B', 'C'] });
  const valid = [correction('A', '2026-11-20'), correction('A', old)];
  fx.ledger([...valid, correction('A', '2026-11-19', { review_outcome: 'rejected' }),
    correction('B', '2026-11-20', { review_outcome: 'applied' }), correction('B', old, { review_outcome: 'rejected' }),
    correction('C', '2026-11-20', { review_outcome: 'applied' }), correction('C', old)]);
  await fx.run();
  assert.deepEqual(reviewMaterial(fx.controls[0]).personality_candidates, [{ type: 'A', records: valid }]);
});

function finishWithSummaryFailure(fx) {
  fx.write('memory/references.md', '## Active IDs\n- Owner: Fixture owner\n');
  const patterns = 'memory/users/fixture-owner/thinking-patterns.md';
  fx.write(patterns, '## 1. Original pattern\n');
  return {
    ...singlePart({
      rules: [ruleCandidate('Already sent', 'C4 #1', [])],
      onMerge: () => fx.write(patterns, '## 1. Original pattern\n\n## 2. Added pattern\n'),
    }),
    send: text => {
      assert.match(text, /Added: 2\. Added pattern/);
      throw new Error('Fixture summary delivery failure');
    },
  };
}

test('dream recovery: normal and failed final records preserve the completed review', async t => {
  for (const fail of [false, true]) {
    const fx = recoveryFixture(t);
    const options = fail ? finishWithSummaryFailure(fx) : singlePart({ rules: [ruleCandidate('Success', 'C4 #1', [])] });
    const result = await fx.run(recoveryRunDate, options);
    assert.equal(fx.controls.length, 1);
    assert.equal(result.failed, fail);
    const record = fx.record(recoveryDate);
    assert.equal(record.status, fail ? 'failed' : 'ok');
    assert.equal(record.error, fail ? 'Fixture summary delivery failure' : undefined);
    assert.equal(record.review, 'done');
  }
});

test('dream recovery: all-failed extraction leaves earlier review work pending', async t => {
  const fx = recoveryFixture(t);
  const old = '2026-11-21';
  fx.seed(old, { rules: [ruleFixture('Previous')] });
  const before = fx.record(old);
  const result = await fx.run(recoveryRunDate, {
    ...singlePart(),
    newModel: () => () => { throw new Error('Fixture extraction failed'); },
  });
  assert.equal(result.failed, true);
  assert.deepEqual(fx.controls, []);
  assert.equal(fx.record(recoveryDate).review, 'pending');
  assert.deepEqual(fx.record(old), before);
  await fx.run(nextRunDate);
  assert.deepEqual(reviewMaterial(fx.controls[0]).candidates.map(({ text }) => text), ['Previous']);
  assert.equal(fx.record(old).review, 'done');
});

test('dream recovery: bad JSON and malformed candidate records do not block other rounds', async t => {
  const fx = recoveryFixture(t);
  fx.seed('2026-11-19');
  fx.write(runPath('2026-11-19', 'pending-rule-candidates.json'), '[');
  // A string is iterable, so normalization alone would silently accept it.
  fx.seed('2026-11-20', { rules: [ruleFixture('Malformed', { c4_ids: '12' })] });
  fx.seed('2026-11-21', { rules: [ruleFixture('Readable')] });
  const result = await fx.run();
  assert.equal(fx.controls.length, 1);
  assert.deepEqual(reviewMaterial(fx.controls[0]).candidates.map(({ text }) => text), ['Readable']);
  assert.equal(fx.record('2026-11-19').review, 'pending');
  assert.equal(fx.record('2026-11-20').review, 'pending');
  assert.equal(fx.record('2026-11-21').review, 'done');
  assert.equal(result.warnings.length, 2);
  assert.match(result.warnings[0], /2026-11-19.*pending-rule-candidates\.json/);
  assert.match(result.warnings[1], /2026-11-20.*Invalid pending-rule-candidates\.json/);
});

test('dream recovery: persists identity triggers on both sides of the ledger write', async t => {
  for (const beforeLedger of [true, false]) {
    const fx = recoveryFixture(t);
    const db = fakeDatabase([raw('origin', [message(1, 'Fixture correction')])]);
    const earlier = correction('A', '2026-11-21');
    fx.ledger([earlier]);
    const options = singlePart({ db, items: [correctionItem('A')] });
    let fault;
    if (beforeLedger) {
      const rename = fs.renameSync;
      fault = t.mock.method(fs, 'renameSync', (source, destination) => {
        if (destination === path.join(fx.root, ledgerPath)) throw new Error('Interrupted before publishing corrections');
        return rename(source, destination);
      });
    } else {
      fault = t.mock.method(db, 'createCheckpoint', () => { throw new Error('Interrupted after publishing corrections'); });
    }
    try {
      const result = await fx.run(recoveryRunDate, options);
      assert.match(result.error, new RegExp(beforeLedger ? 'Interrupted before' : 'Interrupted after'));
    } finally {
      fault.mock.restore();
    }
    assert.equal(db.getCoverageEnd('origin'), 0);
    assert.equal(fx.record(recoveryDate).review, 'pending');
    assert.deepEqual(JSON.parse(fx.read(runPath(recoveryDate, 'pending-identity-types.json'))), ['A']);
    const ledgerRows = fx.read(ledgerPath).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(ledgerRows, beforeLedger ? [earlier] : [earlier, correction('A', recoveryDate)]);
    assert.deepEqual(fx.controls, []);
    if (beforeLedger) {
      await fx.run(nextRunDate);
      assert.deepEqual(fx.controls, []);
      assert.equal(fx.record(recoveryDate).review, 'done');
    } else {
      await archiveFixture(fx).archive();
      await fx.run(recoveryRunDate, options);
      assert.equal(db.getCoverageEnd('origin'), 1);
      assert.equal(fs.existsSync(path.join(fx.root, runPath(recoveryDate, 'pending-identity-types.json'))), false);
      assert.deepEqual(reviewMaterial(fx.controls[0]).personality_candidates, [{ type: 'A', records: ledgerRows }]);
    }
  }
});

test('dream recovery: an accepted control can be replayed with a separate readable material batch', async t => {
  const fx = recoveryFixture(t);
  const controller = new AbortController();
  const candidate = ruleCandidate('Accepted before interruption', 'C4 #1', []);
  const result = await fx.run(recoveryRunDate, {
    ...singlePart({ rules: [candidate] }), signal: controller.signal,
    enqueue: args => {
      fx.controls.push(args);
      controller.abort(new Error('Interrupted after enqueue'));
      return { ok: true };
    },
  });
  assert.equal(result.error, 'Interrupted after enqueue');
  assert.equal(fx.record(recoveryDate).review, 'pending');
  const original = reviewMaterial(fx.controls[0]);
  assert.equal(original.candidates[0].text, candidate.text);
  assert.equal(Object.hasOwn(original.candidates[0], 'recoveredFrom'), false);
  await fx.run(nextRunDate);
  assert.equal(fx.controls.length, 2);
  assert.notEqual(reviewPath(fx.controls[0]), reviewPath(fx.controls[1]));
  assert.deepEqual(reviewMaterial(fx.controls[0]), original);
  assert.deepEqual(reviewMaterial(fx.controls[1]), {
    ...original, candidates: original.candidates.map(row => ({ ...row, recoveredFrom: recoveryDate })),
  });
});

test('dream recovery: the CLI waits on the shared lock before archiving even without a lease', {
  skip: process.platform !== 'linux' && 'The fixture signals entry to Linux flock',
}, async t => {
  const fx = recoveryFixture(t);
  const { archiveEnv, archive } = archiveFixture(fx);
  const previous = recoveryDate;
  const runDirectory = path.join(dreamRunDirectory(fx.root), previous);
  fx.seed(previous);
  const lease = dreamLock(fx.root);
  const token = await lease.acquire();
  try {
    assert.match((await archive()).stdout, /Dream skipped: already running/);
    assert.ok(fs.existsSync(runDirectory));
  } finally {
    await lease.release(token);
  }
  const flock = execFileSync('which', ['flock'], { encoding: 'utf8' }).trim();
  const wrapper = path.join(fx.root, 'bin/flock');
  fx.write('bin/flock', '#!/bin/sh\nprintf "archive requested lock\\n" > "$FIXTURE_LOCK_REQUEST"\nexec "$FIXTURE_FLOCK" "$@"\n');
  fs.chmodSync(wrapper, 0o700);

  const request = path.join(fx.root, 'bin/archive-lock-request');
  let completion, watcher;
  try {
    await withMemoryLock(dreamRunDirectory(fx.root), async () => {
      assert.equal(lease.isActive(), false);
      const reachedLock = new Promise(resolve => {
        watcher = fs.watch(path.dirname(request), (_event, name) => {
          if (name === path.basename(request)) resolve(true);
        });
      });
      const child = spawn(process.execPath, cliInvocation, {
        env: { ...archiveEnv, PATH: path.dirname(wrapper) + path.delimiter + archiveEnv.PATH,
          FIXTURE_FLOCK: flock, FIXTURE_LOCK_REQUEST: request },
        timeout: 5000,
      });
      let stdout = '', stderr = '';
      completion = new Promise(resolve => {
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.once('close', code => resolve({ code, stdout, stderr }));
      });
      const waited = await Promise.race([reachedLock, completion.then(() => false)]);
      assert.equal(waited, true, 'CLI exited without requesting the shared lock');
      assert.ok(fs.existsSync(runDirectory));
    });
  } finally {
    watcher?.close();
    if (completion) await completion;
  }
  const result = await completion;
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /fixture worker reached/);
  assert.equal(fs.existsSync(runDirectory), false);
  assert.equal(fs.readdirSync(dreamRunDirectory(fx.root)).filter(name => name.startsWith(previous + '.retry-')).length, 1);
});

test('dream recovery: closes successfully read empty pending rounds without queuing', async t => {
  const fx = recoveryFixture(t);
  const old = '2026-11-21';
  fx.seed(old, { rules: [], types: [] });
  await fx.run();
  assert.equal(fx.record(recoveryDate).review, 'done');
  assert.deepEqual(fx.record(old), { status: 'failed', date: old, review: 'done', recoveredBy: recoveryDate });
  await fx.run(nextRunDate);
  assert.deepEqual(fx.controls, []);
  assert.equal(fx.record(old).recoveredBy, recoveryDate);
});
