import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import report from '../scripts/test-failure-reporter.js';

const root = process.cwd();

function fail({ file = 'test/example.test.js', name = 'example', cause = {}, failureType = 'testCodeFailure' } = {}) {
  return { type: 'test:fail', data: { file: path.join(root, file), name, line: 3,
    details: { error: { cause, failureType } } } };
}

async function render(...events) {
  let output = '';
  for await (const chunk of report(events)) output += chunk;
  return output;
}

test('escapes workflow commands and ignores nested suite failures', async () => {
  const output = await render(
    fail({ file: 'test/100%,:\r\n.test.js', name: 'reads 100%\r\n::warning::injection' }),
    fail({ failureType: 'subtestsFailed' }),
  );
  assert.equal(output, '\n::error title=Node test failures,file=test/100%25%2C%3A%0D%0A.test.js::'
    + 'test/100%25,:%0D%0A.test.js:3 | reads 100%25 | Test failed. See the job log for details.\n');
});

test('bounds each entry and counts every omitted failure', async () => {
  const output = await render(
    fail({ file: `test/${'p'.repeat(200)}.test.js`, name: 'x'.repeat(200) }),
    ...Array.from({ length: 6 }, (_, index) => fail({ name: `case ${index + 2}` })),
  );
  const messages = output.trim().split('::').at(-1).split('%0A');
  assert.equal(messages.length, 6);
  assert.match(messages[0], /^test\/p{152}\.\.\.:3 \| x{157}\.\.\. \|/);
  assert.match(messages[4], /\| case 5 \|/);
  assert.equal(messages[5], '2 additional failures omitted.');
});

test('publishes a short diagnostic without machine paths, raw error data or assertion values', async () => {
  const output = await render(
    fail({ file: 'test/owned-tree-deletion-policy.test.js', name: 'deletion policy', cause: {
      code: 'ERR_ASSERTION', message: 'cli/lib/group-delete.js:12: direct removal is forbidden: raw source',
      actual: 'private actual', expected: 'private expected', stack: 'private stack',
    } }),
    fail({ name: 'at /home/runner/work/private with CONFIG_VALUE=private', cause: {
      code: 'ENOENT', message: 'Command failed with child output: private',
    } }),
  );
  assert.match(output, /Direct removal is forbidden at cli\/lib\/group-delete\.js:12/);
  assert.match(output, /at \[path\] with \[environment\] \| Required file or executable was missing \(ENOENT\)/);
  assert.doesNotMatch(output, /private|raw source|CONFIG_VALUE|\/home\/runner/);
  assert.equal(await render({ type: 'test:pass' }), '');
});

test('reports assertion and file-load failures without replacing the runner result', t => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'test-failure-reporter-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  fs.mkdirSync(path.join(fixture, 'test'));
  fs.writeFileSync(path.join(fixture, 'test/assertion.test.js'), `
const test = require('node:test');
const assert = require('node:assert/strict');
test('failing assertion', () => assert.equal(1, 2));
`);
  fs.writeFileSync(path.join(fixture, 'test/load.test.js'), 'throw new Error("synthetic load failure");\n');
  const runner = fileURLToPath(new URL('../scripts/run-node-tests.js', import.meta.url));
  for (const enabled of ['0', '1']) {
    const env = { ...process.env, ZYLOS_TEST_FAILURE_ANNOTATIONS: enabled };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, [runner, 'test/assertion.test.js', 'test/load.test.js'], {
      cwd: fixture, env,
      encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stdout, /failing assertion/);
    const annotation = run.stdout.split('\n').find(line => line.startsWith('::error'));
    if (enabled === '1') {
      assert.match(annotation, /test\/assertion\.test\.js:\d+ \| failing assertion \| Assertion failed/);
      assert.match(annotation, /test\/load\.test\.js:\d+ \| Test file \| Test file exited before completing/);
      assert.doesNotMatch(annotation, /synthetic load failure/);
    } else {
      assert.equal(annotation, undefined);
    }
  }
});
