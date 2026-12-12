import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const doctorUrl = new URL('../../commands/doctor.js', import.meta.url);

function diagnose(t, setup = () => {}) {
  const root = fs.mkdtempSync(path.join(process.env.ZYLOS_DIR, 'doctor-tools-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'empty-path');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(root, '.zylos'));
  setup(root);

  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { collectDiagnostics, buildDiagnosticJson } = await import(${JSON.stringify(doctorUrl.href)});
    const diagnostics = await collectDiagnostics(new Map(), {
      resolve: () => ({ runtime: 'unknown', sessionGroup: 'test', live: { tmuxName: 'test' } }),
      sandboxCheck: () => null,
    });
    console.log(JSON.stringify(buildDiagnosticJson(diagnostics, { success: false })));
  `], {
    env: { ...process.env, HOME: root, ZYLOS_DIR: root, PM2_HOME: path.join(root, 'pm2'), PATH: bin },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(child.status, 0, child.stderr || String(child.error));
  return JSON.parse(child.stdout);
}

test('Doctor imports and reports missing tmux with no tmux on PATH', t => {
  const { issues } = diagnose(t);
  assert.equal(issues.find(issue => issue.id === 'tmux_missing')?.label, 'tmux not installed');
});

test('Doctor reports unreadable helper configuration after import', t => {
  const { issues } = diagnose(t, root => fs.writeFileSync(path.join(root, '.zylos/config.json'), '{'));
  assert.match(issues.find(issue => issue.id === 'tmux_missing')?.label, /Cannot read Core configuration/);
  assert.match(issues.find(issue => issue.id === 'pm2_missing')?.label, /Cannot read Core configuration/);
});

test('Doctor recognizes helper overrides outside PATH', t => {
  const { groups } = diagnose(t, root => {
    const tmux = path.join(root, 'configured-tmux');
    const pm2 = path.join(root, 'configured-pm2');
    fs.writeFileSync(tmux, '#!/bin/sh\ncase "$1" in -V) echo "tmux 3.4";; esac\n', { mode: 0o755 });
    fs.writeFileSync(pm2, '#!/bin/sh\ncase "$1" in --version) echo "5.4.3";; jlist) echo "[]";; esac\n', { mode: 0o755 });
    fs.writeFileSync(path.join(root, '.zylos/config.json'), JSON.stringify({ tool_path_tmux: tmux, tool_path_pm2: pm2 }));
  });
  assert.equal(groups.system.checks.tmux.version, '3.4');
  assert.equal(groups.system.checks.pm2.version, '5.4.3');
  assert.equal(groups.system.checks.tmux.ok, true);
  assert.equal(groups.system.checks.pm2.ok, true);
});
