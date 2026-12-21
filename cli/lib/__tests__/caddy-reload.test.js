import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const original = 'original routes';
const candidate = 'updated routes';
const product = new URL('../caddy.js', import.meta.url).href;

function deploy(t, { status = 'online', laterStatus = status, otherOnline = false, failReload = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'caddy-reload-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const caddyfile = path.join(root, 'Caddyfile');
  const caddyBin = path.join(root, 'caddy');
  const pm2 = path.join(root, 'pm2');
  const calls = path.join(root, 'calls');
  const processList = path.join(root, 'processes.json');
  const laterProcessList = path.join(root, 'later-processes.json');
  const processes = caddyStatus => JSON.stringify([
    { name: 'caddy', pm2_env: { status: caddyStatus } },
    ...(otherOnline ? [{ name: 'dashboard', pm2_env: { status: 'online' } }] : []),
  ]);
  fs.writeFileSync(processList, processes(status));
  fs.writeFileSync(laterProcessList, processes(laterStatus));
  fs.mkdirSync(path.join(root, '.zylos'));
  fs.writeFileSync(path.join(root, '.zylos/config.json'), JSON.stringify({ tool_path_pm2: pm2 }));
  fs.writeFileSync(caddyfile, original);
  fs.writeFileSync(caddyBin, [
    '#!/bin/sh',
    'case "$1" in',
    '  validate) exit 0 ;;',
    '  reload)',
    '    [ "$#" -eq 5 ] && [ "$2" = --config ] && [ "$3" = "$TEST_CADDYFILE" ] &&',
    '      [ "$4" = --adapter ] && [ "$5" = caddyfile ] || exit 2',
    '    printf "caddy reload: %s\\n" "$(cat "$3")" >> "$TEST_CADDY_CALLS"',
    '    [ "$TEST_CADDY_FAIL" = false ] ;;',
    '  *) exit 2 ;;',
    'esac', '',
  ].join('\n'), { mode: 0o700 });
  fs.writeFileSync(pm2, [
    '#!/bin/sh',
    'case "$*" in',
    '  jlist)',
    '    cat "$TEST_CADDY_PROCESS_LIST"',
    '    cp "$TEST_CADDY_LATER_PROCESS_LIST" "$TEST_CADDY_PROCESS_LIST" ;;',
    '  "reload caddy") printf "pm2 reload: %s\\n" "$(cat "$TEST_CADDYFILE")" >> "$TEST_CADDY_CALLS" ;;',
    '  *) exit 2 ;;',
    'esac', '',
  ].join('\n'), { mode: 0o700 });
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', [
    'import { validateAndDeploy } from ' + JSON.stringify(product) + ';',
    'const [candidate, original, caddyfile, caddyBin] = process.argv.slice(1);',
    'console.log(JSON.stringify(validateAndDeploy(candidate, original, { caddyfile, caddyBin })));',
  ].join('\n'), candidate, original, caddyfile, caddyBin], {
    encoding: 'utf8',
    timeout: 10000,
    env: {
      ...process.env, ZYLOS_DIR: root, TEST_CADDYFILE: caddyfile, TEST_CADDY_CALLS: calls,
      TEST_CADDY_PROCESS_LIST: processList, TEST_CADDY_LATER_PROCESS_LIST: laterProcessList,
      TEST_CADDY_FAIL: String(failReload),
    },
  });
  return {
    result: JSON.parse(output),
    calls: fs.readFileSync(calls, 'utf8').trimEnd().split('\n'),
    content: fs.readFileSync(caddyfile, 'utf8'),
  };
}

test('deploy reloads an online Caddy through its admin interface', t => {
  const deployed = deploy(t);
  assert.deepEqual(deployed.result, { success: true });
  assert.deepEqual(deployed.calls, ['caddy reload: ' + candidate]);
  assert.equal(deployed.content, candidate);
});

test('a failed native reload restores the file without restarting the process', t => {
  const deployed = deploy(t, { failReload: true });
  assert.deepEqual(deployed.result, { success: false, error: 'Caddy reload failed; original Caddyfile restored.' });
  assert.deepEqual(deployed.calls, ['caddy reload: ' + candidate, 'caddy reload: ' + original]);
  assert.equal(deployed.content, original);
});

test('deploy starts a stopped Caddy through PM2', t => {
  const deployed = deploy(t, { status: 'stopped' });
  assert.deepEqual(deployed.result, { success: true });
  assert.deepEqual(deployed.calls, ['pm2 reload: ' + candidate]);
  assert.equal(deployed.content, candidate);
});

test('another online PM2 process does not prevent starting a stopped Caddy', t => {
  const deployed = deploy(t, { status: 'stopped', otherOnline: true });
  assert.deepEqual(deployed.result, { success: true });
  assert.deepEqual(deployed.calls, ['pm2 reload: ' + candidate]);
  assert.equal(deployed.content, candidate);
});

test('rollback keeps the native reload method when Caddy stops after the initial status check', t => {
  const deployed = deploy(t, { laterStatus: 'stopped', failReload: true });
  assert.deepEqual(deployed.result, { success: false, error: 'Caddy reload failed; original Caddyfile restored.' });
  assert.deepEqual(deployed.calls, ['caddy reload: ' + candidate, 'caddy reload: ' + original]);
  assert.equal(deployed.content, original);
});
