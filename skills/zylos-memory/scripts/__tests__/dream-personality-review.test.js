import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { personalityCandidate } from '../dream-personality-write.js';
import { publishCorrections, readCorrections, updateCorrections } from '../dream-corrections.js';

const heading = '## Personality & Behavioral Traits';
const body = '- Verifies a write by reading it back.';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-personality-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const identity = path.join(root, 'memory', 'identity.md');
  fs.mkdirSync(path.join(root, 'memory', 'reference'), { recursive: true });

  function run(script, input, args = []) {
    return spawnSync(process.execPath, [fileURLToPath(new URL(`../${script}.js`, import.meta.url)), ...args], {
      env: { ...process.env, ZYLOS_DIR: root }, input, encoding: 'utf8', timeout: 5000,
    });
  }

  return { root, identity, run };
}

function result(command) {
  assert.equal(command.status, 0, command.stderr);
  return JSON.parse(command.stdout);
}

function approve(run) {
  const preview = result(run('dream-personality-write', body));
  assert.equal(preview.written, false);
  assert.equal(preview.budget.status, 'ok');
  return result(run('dream-personality-write', body, ['--sha256', preview.sha256]));
}

test('a fresh install applies an approved personality update without manual edits', t => {
  const { identity, run } = fixture(t);
  fs.copyFileSync(new URL('../../../../templates/memory/identity.md', import.meta.url), identity);
  const installed = fs.readFileSync(identity, 'utf8');
  assert.equal(approve(run).written, true);
  assert.ok(installed.includes(`${heading}\n\n## Timezone`));
  assert.ok(fs.readFileSync(identity, 'utf8').includes(`${heading}\n\n${body}\n\n## Timezone`));
});

test('an approved update inserts the missing section once and preserves legacy identity bytes', t => {
  const { identity, run } = fixture(t);
  const prefix = Buffer.from('# Identity\r\n\r\n## Communication Style\r\n\r\nCaf\u00e9\r\n\r\n', 'utf8');
  const suffix = Buffer.concat([Buffer.from('## Timezone\r\n'), Buffer.from([0xff])]);
  fs.writeFileSync(identity, Buffer.concat([prefix, suffix]));

  assert.equal(approve(run).written, true);
  assert.deepEqual(fs.readFileSync(identity), Buffer.concat([
    prefix, Buffer.from(`${heading}\r\n\r\n${body}\r\n\r\n`), suffix,
  ]));
  assert.equal(approve(run).written, false);
  const minimal = Buffer.from('# Identity');
  assert.equal(personalityCandidate(minimal, body).toString(), `# Identity\n\n${heading}\n\n${body}\n`);
  assert.throws(() => personalityCandidate(Buffer.from(`${heading}\n${heading}\n`), body),
    /multiple personality sections/);
});

test('correction evidence survives a skipped or explicitly rejected personality review', t => {
  const { root, run } = fixture(t);
  const first = { type: 'Verify writes', date: '2026-11-25', text: 'Read it back', source: 'C4 #1' };
  const extraction = [{ items: [{ about: 'agent', error_type: first.type, text: first.text, source: 'C4 #2' }] }];
  const proposal = updateCorrections([first], '2026-11-26', extraction);
  const evidence = proposal.personality_candidates[0].records;
  publishCorrections(root, proposal.records);

  assert.deepEqual(readCorrections(root), evidence);
  const later = updateCorrections(readCorrections(root), '2026-11-27', extraction);
  assert.equal(later.personality_candidates.length, 1);
  publishCorrections(root, later.records);
  const review = JSON.stringify(proposal);
  const reject = () => run('dream-corrections', review, ['--outcome', 'rejected', first.type]);
  assert.deepEqual(result(reject()), { marked: 2 });
  assert.deepEqual(result(reject()), { marked: 0 });
  assert.deepEqual(readCorrections(root), [
    ...evidence.map(record => ({ ...record, review_outcome: 'rejected' })),
    later.records.at(-1),
  ]);

  const renewed = updateCorrections(readCorrections(root), '2026-11-28', extraction);
  assert.deepEqual(renewed.personality_candidates[0].records.map(record => record.date),
    ['2026-11-27', '2026-11-28']);
  publishCorrections(root, renewed.records);
  assert.deepEqual(result(run('dream-corrections', JSON.stringify(renewed), ['--outcome', 'applied', first.type])), { marked: 2 });
  assert.deepEqual(updateCorrections(readCorrections(root), '2026-11-29', extraction).personality_candidates, []);
});
