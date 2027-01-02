import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { getActionsMeta, handleAction } from '../src/lib/actions.js';

async function withCodexHome(fn) {
  const prev = process.env.CODEX_HOME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-codex-actions-'));
  process.env.CODEX_HOME = dir;
  try {
    return await fn(dir);
  } finally {
    if (prev === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeZylosDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-zylos-'));
  fs.mkdirSync(path.join(dir, '.codex'), { recursive: true });
  return dir;
}

test('handleAction stores Codex model and effort in config.toml', async () => {
  await withCodexHome(async (codexHome) => {
    const zylosDir = makeZylosDir();
    fs.writeFileSync(path.join(codexHome, 'models_cache.json'), JSON.stringify({
      models: [{
        slug: 'gpt-5.5',
        visibility: 'list',
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'xhigh' }]
      }]
    }));

    const modelResult = await handleAction('switch-model', { model: 'gpt-6.1-sol' }, { runtime: 'codex', zylosDir });
    assert.equal(modelResult.ok, true);
    const effortResult = await handleAction('switch-effort', { effort: 'xhigh' }, { runtime: 'codex', zylosDir });
    assert.equal(effortResult.ok, true);

    const config = fs.readFileSync(path.join(zylosDir, '.codex', 'config.toml'), 'utf8');
    assert.match(config, /^model = "gpt-6\.1-sol"$/m);
    assert.match(config, /^model_reasoning_effort = "xhigh"$/m);
    assert.equal(fs.existsSync(path.join(codexHome, 'config.toml')), false);

    fs.rmSync(zylosDir, { recursive: true, force: true });
  });
});

test('threshold writes require a model and engine, preserve another model and reject values above the maximum', async () => {
  const zylosDir = makeZylosDir();
  try {
    fs.mkdirSync(path.join(zylosDir, '.zylos')); fs.mkdirSync(path.join(zylosDir, '.claude'));
    fs.writeFileSync(path.join(zylosDir, '.claude/settings.json'), JSON.stringify({ model: 'opus' }));
    fs.writeFileSync(path.join(zylosDir, '.zylos/config.json'), JSON.stringify({ new_session_threshold: 68 }));
    const config = { zylosDir, runtime: 'codex' };
    assert.equal((await handleAction('set-threshold', { model: 'opus', value: 63 }, config)).error, 'INVALID_RUNTIME');
    assert.equal((await handleAction('set-threshold', { runtime: 'claude', value: 63 }, config)).error, 'invalid_model');
    assert.equal((await handleAction('set-threshold', { runtime: 'claude', model: 'opus[1m]', value: 96 }, config)).error, 'invalid_value');
    assert.equal((await handleAction('set-threshold', { runtime: 'claude', model: 'opus[1m]', value: '35junk' }, config)).error, 'invalid_value');
    assert.equal((await handleAction('set-threshold', { runtime: 'claude', model: 'opus[1m]', value: true }, config)).error, 'invalid_value');
    for (const runtime of ['claude', 'codex']) {
      const rejected = await handleAction('set-threshold', { runtime, model: 'opus[1m]', value: 9 }, config);
      assert.equal(rejected.error, 'invalid_value');
      assert.match(rejected.message, /between 10 and 95/);
      assert.equal((await handleAction('set-threshold', { runtime, model: 'opus[1m]', value: 10 }, config)).ok, true);
    }
    const saved = await handleAction('set-threshold', { runtime: 'claude', model: 'opus[1m]', value: 35 }, config);
    assert.equal(saved.ok, true);
    assert.match(saved.message, /35% of the model window/);
    assert.deepEqual(saved.assessment, { status: 'unknown' });
    const stored = JSON.parse(fs.readFileSync(path.join(zylosDir, '.zylos/config.json'), 'utf8'));
    assert.equal(stored.model_rotation_thresholds.claude.opus, 68);
    assert.equal(stored.model_rotation_thresholds.claude['opus[1m]'], 35);
    assert.equal(stored.new_session_threshold, 68, 'legacy key remains unchanged');
  } finally { fs.rmSync(zylosDir, { recursive: true, force: true }); }
});

test('hot TTL actions save integer minutes as seconds and preserve unrelated configuration', async () => {
  const zylosDir = makeZylosDir();
  const previous = process.env.ZYLOS_SESSION_HOT_TTL_SECONDS;
  delete process.env.ZYLOS_SESSION_HOT_TTL_SECONDS;
  try {
    fs.mkdirSync(path.join(zylosDir, '.zylos'));
    const file = path.join(zylosDir, '.zylos/config.json');
    const initial = { session_mode: 'multi', session_hot_ttl_seconds: 1800,
      session_evict_min_idle_seconds: 300, model_rotation_thresholds: { claude: { opus: 65 } } };
    fs.writeFileSync(file, JSON.stringify(initial));
    const config = { zylosDir };
    for (const minutes of [4, 1441, 1.5, 5.5, '5x', false, '', null, undefined]) {
      const before = fs.readFileSync(file, 'utf8');
      const result = await handleAction('set-session-hot-ttl', { minutes }, config);
      assert.equal(result.ok, false);
      assert.equal(result.messageKey, 'result.invalid_hot_ttl');
      assert.equal(fs.readFileSync(file, 'utf8'), before, 'invalid minutes must not change the file');
    }
    for (const minutes of [5, 1440]) {
      const result = await handleAction('set-session-hot-ttl', { minutes }, config);
      assert.equal(result.ok, true);
      assert.equal(result.seconds, minutes * 60);
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(saved.session_hot_ttl_seconds, minutes * 60);
      assert.equal(saved.session_evict_min_idle_seconds, initial.session_evict_min_idle_seconds);
      assert.deepEqual(saved.model_rotation_thresholds, initial.model_rotation_thresholds);
      const meta = getActionsMeta({ ...saved, zylosDir }, {}).session_hot_ttl;
      assert.equal(meta.minutes, minutes);
      assert.equal(meta.read_only, false);
    }
    fs.writeFileSync(file, JSON.stringify({ session_hot_ttl_seconds: initial.session_hot_ttl_seconds }));
    const before = fs.readFileSync(file, 'utf8');
    const single = await handleAction('set-session-hot-ttl', { minutes: 25 }, { ...config, session_mode: 'multi' });
    assert.equal(single.messageKey, 'result.hot_ttl_multi_only', 'actual config mode takes precedence over a stale caller');
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  } finally {
    if (previous === undefined) delete process.env.ZYLOS_SESSION_HOT_TTL_SECONDS;
    else process.env.ZYLOS_SESSION_HOT_TTL_SECONDS = previous;
    fs.rmSync(zylosDir, { recursive: true, force: true });
  }
});

// Covers native single's Dashboard write and effective metadata, with a fixture
// config only. Run for reclaim configuration/actions; skip unrelated settings.

test('custom default saves validate against the live account and describe stored choices', async t => {
  const zylosDir = makeZylosDir();
  const previousBin = process.env.AGY_BIN;
  t.after(() => {
    if (previousBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = previousBin;
    fs.rmSync(zylosDir, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(zylosDir, '.zylos'));
  const bin = path.join(zylosDir, 'model-catalog');
  process.env.AGY_BIN = bin;
  const rows = {
    preset: 'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    planner: 'gemini-4-carbon-medium\tGemini Carbon (Medium)',
    regular: 'gemini-4-neon-high\tGemini Neon (High)',
  };
  const catalog = (...lines) => fs.writeFileSync(bin, lines.length
    ? '#!/bin/sh\n[ "$3" = models ] || exit 1\ncat <<\'MODELS\'\n' + lines.join('\n') + '\nMODELS\n'
    : '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const config = { runtime: 'agy', zylosDir };
  const save = (model, effort) => handleAction('switch-model', { model, effort }, config);
  const custom = { id: 'orchestrator-custom', selections: ['gemini-4-carbon-medium', ''] };
  const encoded = 'orchestrator-custom:gemini-4-carbon-medium:';

  catalog(rows.preset, rows.regular);
  assert.equal((await save(custom)).status, 400);
  catalog(rows.planner, rows.regular);
  assert.equal((await save(encoded)).status, 400);
  catalog();
  assert.equal((await save({ ...custom, selections: ['', ''] })).status, 503);
  assert.equal(getActionsMeta(config).session_model.current, null);

  catalog(rows.preset, rows.planner, rows.regular);
  const result = await save(custom, 'not_applicable');
  assert.equal(result.ok, true);
  assert.equal(result.model, encoded);
  assert.deepEqual(getActionsMeta(config).session_model.current, {
    ...custom, label: 'wb.config.customOrchestrator', labels: ['Gemini Carbon (Medium)', null],
  });
  assert.equal((await save('orchestrator-custom::')).ok, true);
  assert.equal((await save('gemini-4-neon', 'high')).ok, true);
  assert.equal(getActionsMeta(config).session_model.current, null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(zylosDir, '.zylos/config.json'))).agy_session_model, 'gemini-4-neon-high');
});

test('saved custom Orchestrator metadata exposes the shared Neon threshold and its value', t => {
  const zylosDir = makeZylosDir();
  const previousBin = process.env.AGY_BIN;
  t.after(() => {
    if (previousBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = previousBin;
    fs.rmSync(zylosDir, { recursive: true, force: true });
  });
  const bin = path.join(zylosDir, 'model-catalog');
  fs.writeFileSync(bin, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  process.env.AGY_BIN = bin;

  const preset = 'gemini-pro-orchestrator-neon';
  const model = 'orchestrator-custom:gemini-4-carbon-medium:';
  const file = path.join(zylosDir, '.zylos/config.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({
    agy_session_model: model,
    model_rotation_thresholds: { agy: { [preset]: 35 } },
  }));

  const storedConfig = JSON.parse(fs.readFileSync(file, 'utf8'));
  const meta = getActionsMeta({ ...storedConfig, runtime: 'agy', zylosDir });
  assert.equal(meta.current_model, model);
  assert.equal(meta.session_model.threshold_model, preset);
  assert.equal(meta.session_model.threshold_model_display_name, 'Orchestrator (Neon)');
  assert.equal(meta.model_thresholds[preset], 35);
});

test('default model and effort reject install and restart phases before writes', async t => {
  const zylosDir = makeZylosDir();
  t.after(() => fs.rmSync(zylosDir, { recursive: true, force: true }));
  const marker = path.join(zylosDir, '.zylos/upgrade/active.json');
  const requests = path.join(zylosDir, 'activity-monitor/restart-requests.json');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.mkdirSync(path.dirname(requests), { recursive: true });
  const config = { runtime: 'codex', zylosDir };
  for (const phase of ['install', 'restart']) {
    if (phase === 'install') fs.writeFileSync(marker, '{}');
    else {
      fs.unlinkSync(marker);
      fs.writeFileSync(requests, JSON.stringify([{ requestId: 'upgrade', reason: 'upgrade', acceptedAt: 1, runIds: ['a'] }]));
    }
    for (const [action, body] of [['switch-model', { model: phase === 'install' ? 'gpt-5.5' : 'gpt-6.1-sol-fast' }], ['switch-effort', { effort: phase === 'install' ? 'medium' : 'low' }]]) {
      const result = await handleAction(action, body, config);
      assert.deepEqual(result, { ok: false, error: {
        code: 'UPGRADE_IN_PROGRESS', persisted: [], phase,
        message: phase === 'install' ? 'Core upgrade is installing. Retry after it finishes.'
          : 'Core upgrade is waiting for 1 session(s) to restart. Retry after it finishes.',
        ...(phase === 'restart' && { waiting: 1 }),
      } });
    }
    assert.equal(fs.existsSync(path.join(zylosDir, '.codex/config.toml')), false);
  }
});

test('Dashboard runtime action preserves the CLI upgrade block envelope', async t => {
  const { handleCoreAction } = await import('../src/lib/core-actions.js');
  const { executeRuntimeSwitch } = await import('../../../cli/commands/runtime.js');
  const { assertNoUpgrade } = await import('../../../cli/lib/upgrade-block.js');
  const { upgradeRestartState } = await import('../../../test/helpers/upgrade-restart-state.js');
  const zylosDir = makeZylosDir();
  t.after(() => fs.rmSync(zylosDir, { recursive: true, force: true }));
  upgradeRestartState(zylosDir);
  const result = await handleCoreAction('switch-runtime', { runtime: 'codex' }, { zylosDir }, {
    runtimeFor: () => ({ identity: { findExecutable: () => '/fixture/codex' } }),
    run(file, args) {
      assert.equal(file, 'zylos');
      assert.deepEqual(args, ['runtime', 'codex', '--json', '--no-wait']);
      return executeRuntimeSwitch('codex', ['--json'], { guard: () => assertNoUpgrade({ zylosDir }) });
    },
  });
  assert.deepEqual(result, { ok: false, error: {
    code: 'UPGRADE_IN_PROGRESS',
    message: 'Core upgrade is waiting for 2 session(s) to restart. Retry after it finishes.',
    persisted: [], phase: 'restart', waiting: 2,
  }, messageKey: null, messageParams: { value: 'codex' } });
});

test('default model and effort recheck before any persistence', async t => {
  await withCodexHome(async codexHome => {
    const zylosDir = makeZylosDir();
    t.after(() => fs.rmSync(zylosDir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(codexHome, 'models_cache.json'), JSON.stringify({ models: [{
      slug: 'gpt-5.5', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }],
    }] }));
    const file = path.join(zylosDir, '.codex/config.toml');
    for (const [action, body, currentModel] of [
      ['switch-model', { model: 'gpt-6.1-sol', effort: 'low' }, 'gpt-5.5'],
      ['switch-effort', { effort: 'xhigh', runtime: 'codex' }, 'gpt-6.1-sol'],
    ]) {
      const original = `model = "${currentModel}"\nmodel_reasoning_effort = "low"\n`;
      fs.writeFileSync(file, original);
      let checks = 0;
      const result = await handleAction(action, body, { runtime: 'codex', zylosDir }, {
        guard() {
          if (++checks === 2) throw Object.assign(new Error('upgrade started'), { code: 'UPGRADE_IN_PROGRESS', phase: 'restart', waiting: 2, persisted: [] });
        },
      });
      assert.equal(result.error?.code, 'UPGRADE_IN_PROGRESS', JSON.stringify(result));
      assert.equal(result.error.phase, 'restart');
      assert.equal(result.error.waiting, 2);
      assert.equal(fs.readFileSync(file, 'utf8'), original);
      assert.equal(fs.existsSync(path.join(zylosDir, '.zylos/config.json')), false);
    }
  });
});

test('default model reports upgrade conflict after saving when any restart is refused', async t => {
  const zylosDir = makeZylosDir();
  t.after(() => fs.rmSync(zylosDir, { recursive: true, force: true }));
  const observed = { groupsComplete: true, groups: [
    { sessionGroup: 'chat:a', status: 'restart_needed' }, { sessionGroup: 'chat:b', status: 'restart_needed' },
  ] };
  const result = await handleAction('switch-model', { runtime: 'codex', model: 'gpt-6.1-sol', confirmed: true },
    { runtime: 'codex', zylosDir }, { loadCore: async name => {
      if (name === 'config.js') return { readSessionMode: () => ({ mode: 'multi' }) };
      assert.equal(name, 'config-restart.js');
      return {
        observeRuntimeGroups: () => observed,
        restartAfterConfigSave: ({ groups }) => {
          assert.match(fs.readFileSync(path.join(zylosDir, '.codex/config.toml'), 'utf8'), /gpt-6\.1-sol/);
          groups[0].restart = { status: 'accepted' };
          groups[1].restart = { status: 'not_restarted', reason: 'restart_all_pending' };
        },
      };
    } });
  assert.equal(result.error?.code, 'UPGRADE_IN_PROGRESS', JSON.stringify(result));
  assert.match(result.error.message, /Configuration was saved/);
});

test('the automatic dreaming switch saves only strict booleans to the workspace config', async () => {
  const zylosDir = makeZylosDir();
  try {
    const configFile = path.join(zylosDir, '.zylos', 'config.json');
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify({ runtime: 'claude', memory_dream_model: 'keep' }));
    for (const enabled of ['false', undefined]) {
      const refused = await handleAction('set-dream-enabled', enabled === undefined ? {} : { enabled }, { zylosDir });
      assert.equal(refused.ok, false);
      assert.equal(refused.error, 'invalid_dream_enabled');
      assert.equal(refused.status, 400);
    }
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).memory_dream_enabled, undefined, 'a refused value writes nothing');
    const off = await handleAction('set-dream-enabled', { enabled: false }, { zylosDir });
    assert.deepEqual([off.ok, off.dream_enabled], [true, false]);
    const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    assert.equal(saved.memory_dream_enabled, false);
    assert.equal(saved.memory_dream_model, 'keep', 'other settings are kept');
    const on = await handleAction('set-dream-enabled', { enabled: true }, { zylosDir });
    assert.deepEqual([on.ok, on.dream_enabled], [true, true]);
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).memory_dream_enabled, true);
  } finally { fs.rmSync(zylosDir, { recursive: true, force: true }); }
});

test('default model save hands the sessions observed after persistence to the background', async t => {
  const zylosDir = makeZylosDir();
  t.after(() => fs.rmSync(zylosDir, { recursive: true, force: true }));
  const file = path.join(zylosDir, '.codex/config.toml');
  fs.writeFileSync(file, 'model = "gpt-6-astra"\n');
  const before = { groupsComplete: true, groups: [{ sessionGroup: 'chat:before', status: 'not_running' }] };
  const group = { sessionGroup: 'chat:after', status: 'starting', runId: 'new-run' };
  const after = { groupsComplete: true, groups: [group] };
  const observations = [];
  const background = [];
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  t.after(() => finish({ status: 'effective' }));
  const result = await handleAction('switch-model', { runtime: 'codex', model: 'gpt-6.1-sol-fast', confirmed: true },
    { runtime: 'codex', zylosDir }, { loadCore: async name => {
      if (name === 'config.js') return { readSessionMode: () => ({ mode: 'multi' }) };
      assert.equal(name, 'config-restart.js');
      return {
        observeRuntimeGroups(runtime, mode, options) {
          observations.push([runtime, mode, options, fs.readFileSync(file, 'utf8').trim()]);
          return options.afterSave ? after : before;
        },
        restartAfterConfigSave(observed, mode, { noWait, modelRuntime }) {
          assert.equal(observed, after);
          assert.equal(mode, 'multi');
          assert.equal(modelRuntime, 'codex');
          assert.equal(noWait, true);
          group.restart = { status: 'waiting', reason: 'starting', runId: 'new-run' };
          observed.waiting = 1;
        },
        waitForConfigRestart(...args) {
          background.push(args);
          return pending;
        },
        configRestartMessage: result => result.status,
      };
    } });
  assert.equal(result.ok, true);
  assert.equal(result.data, after);
  assert.equal(result.data.waiting, 1);
  assert.deepEqual(observations, [
    ['codex', 'multi', { modelRuntime: 'codex' }, 'model = "gpt-6-astra"'],
    ['codex', 'multi', { modelRuntime: 'codex', afterSave: true }, 'model = "gpt-6.1-sol-fast"'],
  ]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(background, [[group, 'multi', { modelRuntime: 'codex' }]]);
});

test('the sandbox default switch saves only strict booleans to the workspace config', async () => {
  const zylosDir = makeZylosDir();
  try {
    const configFile = path.join(zylosDir, '.zylos', 'config.json');
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify({ runtime: 'claude', memory_dream_model: 'keep' }));
    for (const enabled of ['true', 1, null, undefined]) {
      const refused = await handleAction('set-sandbox-new-components-default', enabled === undefined ? {} : { enabled }, { zylosDir });
      assert.equal(refused.ok, false);
      assert.equal(refused.error, 'invalid_sandbox_new_components_default');
      assert.equal(refused.status, 400);
    }
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).sandbox_new_components_default, undefined, 'a refused value writes nothing');
    const on = await handleAction('set-sandbox-new-components-default', { enabled: true }, { zylosDir });
    assert.deepEqual([on.ok, on.sandbox_new_components_default], [true, true]);
    const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    assert.equal(saved.sandbox_new_components_default, true);
    assert.equal(saved.memory_dream_model, 'keep', 'other settings are kept');
    const off = await handleAction('set-sandbox-new-components-default', { enabled: false }, { zylosDir });
    assert.deepEqual([off.ok, off.sandbox_new_components_default], [true, false]);
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).sandbox_new_components_default, false);
  } finally { fs.rmSync(zylosDir, { recursive: true, force: true }); }
});
