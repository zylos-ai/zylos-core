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

test('Doctor JSON reports missing component command entries', t => {
  const { issues } = diagnose(t, root => {
    const skill = path.join(root, '.claude/skills/example');
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nbin: {example-cli: command}\n---\n');
    fs.writeFileSync(path.join(skill, 'command'), '');
    fs.writeFileSync(path.join(root, '.zylos/components.json'), '{"example":{"commandBins":{"example-cli":"command"}},"MyTool":{}}');
  });
  assert.deepEqual(issues.find(issue => issue.label === 'Missing component command entry: example-cli'), {
    id: 'component_command_entry', label: 'Missing component command entry: example-cli',
    hint: 'The next component operation will rebuild entries.',
  });
  assert.equal(issues.find(issue => issue.label.startsWith('Unsupported component name "MyTool"'))?.hint,
    'Reinstall the component under a supported lowercase name.');
});
