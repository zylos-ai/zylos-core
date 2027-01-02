import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import * as moduleApi from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const dbUrl = new URL('../c4-db.js', import.meta.url).href;
const packageRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const registerHooksRequired = { skip: typeof moduleApi.registerHooks !== 'function' && 'requires module.registerHooks' };
const fixture = `
  import assert from 'node:assert/strict';
  const db = await import(${JSON.stringify(dbUrl)});
  const pair = { sessionGroup: 'origin', runtime: 'claude', model: 'fixture', effort: 'high' };
  const overrides = () => db.listOverridesForGroups(['origin']);
  const unloaded = { code: 'MODEL_CONFIG_INVALID' };
`;

function run(t, script, preload) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c4-model-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const claude = path.join(root, 'claude-fixture');
  fs.writeFileSync(claude, "#!/bin/sh\nprintf '%s\\n' '  --model <model>' '  --effort <level>'\n", { mode: 0o700 });
  const imports = preload ? ['--import', `data:text/javascript,${encodeURIComponent(preload)}`] : [];
  const child = spawnSync(process.execPath, [...imports, '--input-type=module', '--eval', fixture + script], {
    env: { ...process.env, ZYLOS_DIR: root, ZYLOS_PACKAGE_ROOT: packageRoot, CLAUDE_BIN: claude },
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  return child.stdout;
}

test('reading the C4 database never resolves runtime adapters or the runtime factory', registerHooksRequired, t => {
  const stdout = run(t, 'assert.deepEqual(overrides(), { runtime: [], model: [], credential: [], defaultCredentials: {} }); db.close();', `
    import { registerHooks } from 'node:module';
    const urls = new Set();
    registerHooks({ resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      urls.add(resolved.url);
      return resolved;
    } });
    process.on('exit', () => console.log(JSON.stringify([...urls])));
  `);
  const runtimeUrls = JSON.parse(stdout).filter(url =>
    /\/cli\/lib\/runtime\/(?:session-command\.js$|index\.js$|(?:claude|codex|agy)\/)/.test(url));
  assert.deepEqual(runtimeUrls, []);
});

test('writing a model pair before loading validation leaves both overrides empty', t => {
  run(t, `
    assert.throws(() => db.setSessionModelConfig(pair), unloaded);
    assert.deepEqual(overrides(), { runtime: [], model: [], credential: [], defaultCredentials: {} });
    db.close();
  `);
});

test('loaded model validation accepts valid pairs and rejects invalid pairs', t => {
  run(t, `
    await db.loadModelValidation();
    assert.equal(db.setSessionModelConfig(pair).changed, true);
    const valid = overrides();
    assert.equal(valid.runtime[0].runtime, pair.runtime);
    assert.equal(valid.model[0].model, pair.model);
    assert.equal(valid.model[0].effort, pair.effort);
    assert.throws(() => db.setSessionModelConfig({ ...pair, effort: 'bogus' }), {
      code: 'MODEL_CONFIG_INVALID',
    });
    assert.deepEqual(overrides(), valid);
    db.close();
  `);
});

test('concurrent loads share a failure and a later load retries', registerHooksRequired, t => {
  run(t, `
    await Promise.all([db.loadModelValidation(), db.loadModelValidation()]);
    assert.equal(globalThis.commandLoadAttempts, 1);
    assert.throws(() => db.setSessionModelConfig(pair), { ...unloaded, cause: globalThis.loadFailure });
    assert.deepEqual(overrides(), { runtime: [], model: [], credential: [], defaultCredentials: {} });
    await db.loadModelValidation();
    assert.ok(globalThis.commandLoadAttempts > 1);
    const attempts = globalThis.commandLoadAttempts;
    await db.loadModelValidation();
    assert.equal(globalThis.commandLoadAttempts, attempts);
    assert.equal(db.setSessionModelConfig(pair).changed, true);
    db.close();
  `, `
    import { registerHooks } from 'node:module';
    globalThis.commandLoadAttempts = 0;
    globalThis.loadFailure = new Error('fixture: runtime load failed');
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (context.parentURL === ${JSON.stringify(dbUrl)} && specifier.endsWith('/runtime/session-command.js')) {
        if (++globalThis.commandLoadAttempts === 1) throw globalThis.loadFailure;
      }
      return nextResolve(specifier, context);
    } });
  `);
});
