import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import * as models from '../agy/models.js';
import * as claude from '../claude/launch.js';
import * as codex from '../codex/launch.js';
import * as commands from '../session-command.js';
import * as tmux from '../tmux-connection.js';
import { groupRunDir } from '../../session-group-paths.js';
import { readPaneProcess } from '../pane-process.js';

let modelReads, modelReadError, argv, submissions;
const requested = { model: 'gemini-4-neon', effort: 'low' };
const modelConfig = { ...models.modelConfig, read() {
  modelReads++;
  if (modelReadError) throw new Error('fixture read error');
  return modelReads === 1 ? requested : { model: 'gemini-helium', effort: 'high' };
} };
mock.module('../agy/models.js', { namedExports: { ...models, modelConfig } });
for (const [runtime, adapter] of [['claude', claude], ['codex', codex]]) {
  mock.module(`../${runtime}/launch.js`, { namedExports: {
    ...adapter, modelConfig, prepare: async () => {},
  } });
}
mock.module('../session-command.js', { namedExports: {
  ...commands,
  writeSessionLaunchScript: options => {
    argv = options.args;
    return { file: '/unused', cleanup() {} };
  },
} });
mock.module('../tmux-connection.js', { namedExports: {
  ...tmux,
  runTmuxCommand: async () => {
    submissions++;
    return `1:1\t$1\t%1\t${process.pid}\t123\t1\t1\t1`;
  },
  openTmuxConnection: async () => ({
    bindTarget() {}, close() {}, command: async () => '$1\t%1\t0\tagy',
  }),
} });
const { launchSession } = await import('../launch-flow.js');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-default-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  modelReads = submissions = 0;
  modelReadError = false;
  argv = undefined;
  const options = {
    root, env: { HOME: root, PATH: '/empty' }, runtimeExecutable: () => '/unused',
    runtimeHelp: async () => ' --model ',
    dependencies: {
      openTmuxConnection: async () => ({ close() {} }),
      observeSessionTarget: async () => ({ present: false }),
    },
  };
  return {
    launch: launchConfig => launchSession({
      runtime: launchConfig.runtime, launchConfig, sessionGroup: 'origin',
      runId: 'fixture-run', sessionMode: 'single',
    }, options),
    record: () => readPaneProcess(groupRunDir('origin', { ZYLOS_DIR: root })),
  };
}

test('agy launch reads the default once for both argv and the process record', async t => {
  const f = fixture(t);
  await f.launch({ runtime: 'agy', mode: 'default' });
  assert.equal(modelReads, 1);
  assert.equal(argv[argv.indexOf('--model') + 1], 'gemini-4-neon-low');
  assert.deepEqual(f.record()?.launchDefault, requested);
});

test('an agy default read failure fails preflight before a pane is launched', async t => {
  const f = fixture(t);
  modelReadError = true;
  await assert.rejects(f.launch({ runtime: 'agy', mode: 'default' }), {
    code: 'LAUNCH_FAILED', message: 'Launch preflight failed',
  });
  assert.equal(modelReads, 1);
  assert.equal(submissions, 0);
  assert.equal(f.record(), null);
});

for (const config of [
  { runtime: 'agy', mode: 'override', model: 'gemini-4-neon', effort: 'high' },
  { runtime: 'claude', mode: 'default' },
  { runtime: 'codex', mode: 'default' },
]) test(`${config.runtime} ${config.mode} launch has no default read or record`, async t => {
  const f = fixture(t);
  await f.launch(config);
  assert.equal(modelReads, 0);
  const record = f.record();
  assert.equal(record?.runtime, config.runtime);
  assert.equal(Object.hasOwn(record, 'launchDefault'), false);
});
