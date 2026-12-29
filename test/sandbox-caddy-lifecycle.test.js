import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { generateManualRouteSnippet, inspectCaddyRouteMarkers } from '../cli/lib/caddy.js';
import { startSandboxGateway } from '../cli/lib/sandbox/host-gateway.js';
import { defaultProfile } from '../skills/dashboard/public/js/wb/sandbox-profile.js';

const site = (...blocks) => `example.com {\n    respond /health 200\n${blocks.join('\n')}\n}\n`;

function sandboxCaddyFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-caddy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const directory of ['bin', 'http', 'source', '.zylos', 'sandbox/profiles/components']) {
    fs.mkdirSync(path.join(root, directory), { recursive: true, mode: 0o700 });
  }
  const name = 'example';
  const caddyfile = path.join(root, 'http/Caddyfile');
  const source = path.join(root, 'source');
  const profileFile = path.join(root, 'sandbox/profiles/components/example.json');
  const profile = { ...defaultProfile(name), enabled: true, publicWeb: { enabled: true, routes: [] } };
  fs.writeFileSync(profileFile, JSON.stringify(profile), { mode: 0o600 });
  fs.writeFileSync(path.join(source, 'SKILL.md'),
    '---\nname: example\nversion: 1.0.0\nhttp_routes:\n  - path: /example/*\n    type: reverse_proxy\n    target: 127.0.0.1:18081\n---\n');
  fs.writeFileSync(path.join(root, 'bin/caddy'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'bin/pm2'), '#!/bin/sh\nif [ "$1" = jlist ]; then echo "[]"; fi\n', { mode: 0o700 });
  // Core excludes the instance bin directory when searching PATH for helpers.
  fs.writeFileSync(path.join(root, '.zylos/config.json'),
    JSON.stringify({ tool_path_pm2: path.join(root, 'bin/pm2') }), { mode: 0o600 });
  const env = { ...process.env, ZYLOS_DIR: root };
  return { root, name, caddyfile, source, env, profile, profileFile };
}

test('installing a sandbox component does not publish a route without a grant', t => {
  const { name, caddyfile, source, env } = sandboxCaddyFixture(t);
  const original = site();
  fs.writeFileSync(caddyfile, original);
  const cli = new URL('../cli/zylos.js', import.meta.url);
  const result = spawnSync(process.execPath, ['--import', new URL('../cli/lib/__tests__/helpers/mock-sandbox-probe.js', import.meta.url).href, cli.pathname, 'add', source, '--yes', '--json'], {
    env, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const installed = JSON.parse(result.stdout);
  assert.equal(installed.success, true);
  assert.equal(installed.component, name);
  assert.equal(installed.skill.caddy.action, 'not_found');
  assert.equal(fs.readFileSync(caddyfile, 'utf8'), original);
});

function reconcileExistingRoute({ name, caddyfile, source, env }) {
  fs.writeFileSync(caddyfile, site(generateManualRouteSnippet(name, [
    { path: '/example/*', type: 'reverse_proxy', target: '127.0.0.1:18081' },
  ])));
  const module = new URL('../cli/lib/upgrade.js', import.meta.url).href;
  const result = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { step6_updateCaddyRoutes } from ${JSON.stringify(module)};
    console.log(JSON.stringify(step6_updateCaddyRoutes({ component: process.argv[1], skillDir: process.argv[2] })));
  `, name, source], { env, encoding: 'utf8', timeout: 10000 });
  return JSON.parse(result);
}

for (const invalidProfile of [false, true]) {
  test(invalidProfile ? 'upgrade keeps a Host port record without publishing routes when the sandbox profile is unreadable' :
    'upgrade keeps a Host port record without publishing sandbox routes without a grant', t => {
    const fixture = sandboxCaddyFixture(t);
    if (invalidProfile) fs.writeFileSync(fixture.profileFile, '{');
    assert.equal(reconcileExistingRoute(fixture).caddy.action, 'updated');
    const content = fs.readFileSync(fixture.caddyfile, 'utf8');
    const { blocks } = inspectCaddyRouteMarkers(content, fixture.name);
    assert.equal(blocks.length, 1);
    const lines = blocks[0].lines.join('\n');
    const record = /^\s*# zylos-host-ports (.+)$/m.exec(lines);
    assert.ok(record, 'expected a Host port record');
    assert.deepEqual(JSON.parse(record[1]), { '/example/*': 18081 });
    assert.doesNotMatch(lines, /^\s*(?:handle|redir|reverse_proxy)\b/m);
  });
}

function installPublicWebComponent({ root, name, caddyfile, source, profileFile, profile }) {
  const skillDir = path.join(root, '.claude/skills', name);
  fs.mkdirSync(path.dirname(skillDir), { recursive: true });
  fs.renameSync(source, skillDir);
  fs.writeFileSync(path.join(root, '.zylos/components.json'), JSON.stringify({ [name]: { skillDir } }));
  fs.writeFileSync(profileFile, JSON.stringify({ ...profile, publicWeb: { enabled: true, routes: ['/' + name] } }));
  const listener = path.join(root, 'sandbox/web', name + '.sock');
  fs.writeFileSync(caddyfile, site(generateManualRouteSnippet(name, [
    { path: '/example/*', type: 'reverse_proxy', target: 'unix/' + listener },
  ])));
  return listener;
}

test('uninstall closes the authorized public web listener', { timeout: 15000 }, async t => {
  const fixture = sandboxCaddyFixture(t);
  const { root, name, caddyfile, env, profileFile } = fixture;
  const listener = installPublicWebComponent(fixture);
  const gateway = await startSandboxGateway({ root });
  try {
    assert.equal(fs.lstatSync(listener).isSocket(), true);
    const cli = new URL('../cli/zylos.js', import.meta.url);
    const { stdout } = await promisify(execFile)(process.execPath, [cli.pathname, 'uninstall', name, '--yes', '--json'], {
      env, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(JSON.parse(stdout).success, true);
    const resetProfile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    assert.equal(resetProfile.enabled, true);
    assert.deepEqual(resetProfile.publicWeb, defaultProfile(name).publicWeb);
    assert.equal(inspectCaddyRouteMarkers(fs.readFileSync(caddyfile, 'utf8'), name).blocks.length, 0);
    assert.equal(fs.existsSync(listener), false);
  } finally {
    await gateway.close();
  }
});

// The idle gateway is deleted from PM2 (the fixture's PM2 lists nothing) and its socket is absent.
test('uninstall with an idle sandbox gateway records no web route reload failure', { timeout: 15000 }, async t => {
  const fixture = sandboxCaddyFixture(t);
  installPublicWebComponent(fixture);
  const cli = new URL('../cli/zylos.js', import.meta.url);
  const { stdout } = await promisify(execFile)(process.execPath, [cli.pathname, 'uninstall', fixture.name, '--yes', '--json'], {
    env: fixture.env, encoding: 'utf8', timeout: 10000,
  });
  const output = JSON.parse(stdout);
  assert.equal(output.success, true);
  assert.deepEqual(output.steps.filter(step => /reload/i.test(step.action)), []);
});

test('uninstall with an idle sandbox gateway prints no web route reload warning', { timeout: 15000 }, async t => {
  const fixture = sandboxCaddyFixture(t);
  installPublicWebComponent(fixture);
  const cli = new URL('../cli/zylos.js', import.meta.url);
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli.pathname, 'uninstall', fixture.name, '--yes'], {
    env: fixture.env, encoding: 'utf8', timeout: 10000,
  });
  assert.match(stdout, /uninstalled/);
  assert.doesNotMatch(stdout + stderr, /Could not reload sandbox web routes/);
});
