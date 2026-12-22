import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ruleReviewMaterial } from '../dream-rule-review.js';
import { publishCorrections, readCorrections, updateCorrections } from '../dream-corrections.js';

const sections = ['Who I Am', 'Principles', 'Communication Style', 'Personality & Behavioral Traits'];
const render = (names, body = 'Original') => names.map(name => `## ${name}\n\n${body}\n`).join('\n');
const legacy = Buffer.concat([
  Buffer.from('\n## Timezone\n\nUTC\n\n## Digital Assets\n\n### Accounts\n\nCaf\u00e9\n'),
  Buffer.from([0xff]),
]);

function fixture(t, identity) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-identity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'memory', 'identity.md');
  fs.mkdirSync(path.join(root, 'memory', 'reference'), { recursive: true });
  fs.writeFileSync(file, identity);
  function run(script, input, args) {
    return spawnSync(process.execPath, [fileURLToPath(new URL(`../${script}.js`, import.meta.url)), ...args], {
      env: { ...process.env, ZYLOS_DIR: root }, input, encoding: 'utf8', timeout: 5000,
    });
  }
  const write = (section, ...args) => run('dream-personality-write', 'Revised', ['--section', section, ...args]);
  return { root, read: () => fs.readFileSync(file), run, write };
}

function result(command) {
  assert.equal(command.status, 0, command.stderr);
  return JSON.parse(command.stdout);
}

test('identity template and example have exactly four ordered sections', () => {
  for (const file of ['../../../../templates/memory/identity.md', '../../examples/identity.md']) {
    const markdown = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.deepEqual([...markdown.matchAll(/^## (.+)$/gm)].map(match => match[1]), sections, file);
  }
});

for (const [index, section] of sections.entries()) {
  const approval = index < 2 ? ['--owner-approved'] : [];
  const expected = render(sections).replace(render([section]), render([section], 'Revised'));

  test(`inserts a missing ${section} in order`, t => {
    const existing = render(sections.filter(name => name !== section));
    const { read, write } = fixture(t, existing);
    const preview = result(write(section));
    assert.equal(preview.written, false);
    assert.equal(read().toString(), existing);
    assert.equal(result(write(section, '--sha256', preview.sha256, ...approval)).written, true);
    assert.equal(read().toString(), expected);
  });

  test(`replaces only ${section} in a legacy identity`, t => {
    const current = Buffer.concat([Buffer.from(render(sections)), legacy]);
    const { read, write } = fixture(t, current);
    const preview = result(write(section));
    assert.equal(result(write(section, '--sha256', preview.sha256, ...approval)).written, true);
    assert.deepEqual(read(), Buffer.concat([Buffer.from(expected), legacy]));
  });

  test(`keeps ${section} correction evidence pending until write or rejection`, t => {
    const current = render(sections);
    const { root, read, run, write } = fixture(t, current);
    const first = { type: section, date: '2026-12-10', text: 'First correction', source: 'C4 #1' };
    const extracted = [{ items: [{ about: 'agent', error_type: section, text: 'Second correction', source: 'C4 #2' }] }];
    const proposal = updateCorrections([first], '2026-12-11', extracted);
    publishCorrections(root, proposal.records);
    const preview = result(write(section));
    assert.equal(preview.written, false);
    assert.equal(write(section, '--sha256', 'stale', ...approval).status, 1);
    assert.equal(read().toString(), current);
    assert.deepEqual(readCorrections(root), proposal.personality_candidates[0].records);

    const outcome = index % 2 === 0 ? 'applied' : 'rejected';
    if (outcome === 'applied') {
      assert.equal(result(write(section, '--sha256', preview.sha256, ...approval)).written, true);
      assert.equal(read().toString(), expected);
    }
    assert.deepEqual(result(run('dream-corrections', JSON.stringify(proposal), ['--outcome', outcome, section])), { marked: 2 });
    assert.ok(readCorrections(root).every(record => record.review_outcome === outcome));
  });
}

for (const section of sections.slice(0, 2)) {
  test(`automatic review cannot write ${section} without explicit owner approval`, t => {
    const current = render(sections);
    const { root, read, write } = fixture(t, current);
    const review = ruleReviewMaterial({
      root, candidates: [], extracted: [], conversations: [], alertTarget: 'default',
      personalityCandidates: [{ type: section }], skipOwnerApproval: true,
    });
    assert.deepEqual(review.askOwnerVia, { channel: 'dashboard', endpoint: 'origin' });
    assert.deepEqual(review.notifyOwnerVia, review.askOwnerVia);
    const preview = result(write(section));
    assert.equal(preview.requiresOwnerApproval, true);
    const automatic = write(section, '--sha256', preview.sha256);
    assert.equal(automatic.status, 1);
    assert.match(automatic.stderr, /explicit owner approval/);
    assert.equal(read().toString(), current);
    assert.equal(result(write(section, '--sha256', preview.sha256, '--owner-approved')).written, true);
  });
}

test('matches a complete section name and stops at the next peer heading', t => {
  const original = 'Old\n\n~~~md\n## Principles\n~~~\n\n### Detail\nRemove this.';
  const current = '## Principles appendix\n\nKeep this.\n\n## Principles\n\n' + original +
    '\n\n## Communication Style\n\nKeep this too.\n';
  const { read, write } = fixture(t, current);
  const preview = result(write('Principles'));
  assert.equal(result(write('Principles', '--sha256', preview.sha256, '--owner-approved')).written, true);
  assert.equal(read().toString(), current.replace(original, 'Revised'));
  assert.equal(write('Principle').status, 1);
});
