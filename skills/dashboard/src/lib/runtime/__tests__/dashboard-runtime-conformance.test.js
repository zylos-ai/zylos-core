import assert from 'node:assert/strict';
import test from 'node:test';

import { loadCoreModule } from '../../core-modules.js';
import { handleRuntimeOptions } from '../../runtime-api.js';
import { createGroupConfig } from '../../workbench/group-config.js';

import { DASHBOARD_CAPABILITIES, UNSUPPORTED } from '../contract.js';
import { describeSessionModel, getDashboardRuntime } from '../index.js';

const { getRuntime, SUPPORTED_RUNTIMES, runtimesWith } = await loadCoreModule('runtime/index.js');
const coreContract = await loadCoreModule('runtime/contract.js');

test('Dashboard runtime objects conform to the contract and registry', async () => {
  assert.equal(UNSUPPORTED, coreContract.UNSUPPORTED);
  let legacyPricingKeys = 0;
  for (const id of SUPPORTED_RUNTIMES) {
    const promise = getDashboardRuntime(id);
    assert.equal(getDashboardRuntime(id), promise);
    const runtime = await promise;
    assert.equal(runtime.id, id);
    assert.ok(Object.isFrozen(runtime));
    assert.deepEqual(Object.keys(runtime).sort(), [
      'activityVocabulary', 'collector', 'history', 'id', 'modelCatalog', 'pricing',
    ]);
    for (const [capability, { required, members }] of Object.entries(DASHBOARD_CAPABILITIES)) {
      assert.ok(Object.hasOwn(runtime, capability), `${id} lacks ${capability}`);
      const value = runtime[capability];
      assert.ok(value != null, `use UNSUPPORTED for ${id}.${capability}`);
      if (value === UNSUPPORTED) {
        assert.equal(required, false);
      } else if (members) {
        assert.ok(Object.isFrozen(value), `${id}.${capability} must be frozen`);
        for (const [member, requirement] of Object.entries(members)) {
          const label = `${id}.${capability}.${member}`;
          assert.ok(Object.hasOwn(value, member) && value[member] != null, `missing ${label}`);
          if (requirement === 'required') assert.notEqual(value[member], UNSUPPORTED, label);
        }
      } else {
        assert.equal(typeof value, 'function', `${id}.${capability} must be a class`);
      }
    }

    const hasUsage = runtimesWith('usage').includes(id);
    for (const capability of ['collector', 'history', 'pricing']) {
      assert.equal(runtime[capability] !== UNSUPPORTED, hasUsage, `${id}.${capability} must agree with usage`);
    }
    if (hasUsage) {
      assert.equal(runtime.pricing.id, id);
      if (runtime.pricing.legacyKeys !== UNSUPPORTED) legacyPricingKeys++;
    }
    const hasModelOverride = runtimesWith('modelOverride').includes(id);
    assert.equal(runtime.modelCatalog !== UNSUPPORTED, hasModelOverride);
    const { modelConfig } = (await getRuntime(id)).launch;
    assert.equal(modelConfig !== UNSUPPORTED, hasModelOverride);
  }
  assert.ok(legacyPricingKeys <= 1);
  for (const id of ['foo', 'constructor', '__proto__']) {
    await assert.rejects(getDashboardRuntime(id), { code: 'RUNTIME_UNSUPPORTED' });
  }
});

test('describing a session model returns null when the adapter has no editor', async () => {
  for (const runtime of ['claude', 'codex']) {
    assert.equal(await describeSessionModel(runtime, 'configured-model'), null, runtime);
  }
});

test('runtime options omit an unsupported editor and return null for a choices request', async () => {
  for (const runtime of ['claude', 'codex']) {
    for (const choices of [false, true]) {
      const url = new URL('http://localhost/api/instance/runtime-options');
      if (choices) url.searchParams.set('session_model_choices', '1');
      let status;
      let body;
      await handleRuntimeOptions(url, {
        writeHead(value) { status = value; },
        end(value) { body = JSON.parse(value); },
      }, { activeRuntime: runtime, zylosConfig: { zylosDir: process.env.ZYLOS_DIR }, installedVersions: {} });
      assert.equal(status, 200, runtime);
      if (choices) assert.deepEqual(body, { session_model: null }, runtime);
      else assert.equal(Object.hasOwn(body, 'session_model'), false, runtime);
    }
  }
});

test('group config rejects an object model when the adapter has no editor', async () => {
  const commands = [];
  const config = createGroupConfig({ execute: async (...args) => { commands.push(args); } });
  for (const runtime of ['claude', 'codex']) {
    const result = await config.submit('telegram:fixture', {
      kind: 'model', runtime, model: { id: 'custom', selections: ['variant'] }, effort: 'high',
    });
    assert.equal(result.ok, false, runtime);
    assert.equal(result.error.code, 'INVALID_ARGUMENT', runtime);
  }
  assert.deepEqual(commands, []);
});
