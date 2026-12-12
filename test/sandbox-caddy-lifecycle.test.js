import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateManualRouteSnippet, inspectCaddyRouteMarkers } from '../cli/lib/caddy.js';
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
  fs.writeFileSync(path.join(root, 'sandbox/profiles/components/example.json'), JSON.stringify({ ...defaultProfile(name), enabled: true, publicWeb: { enabled: true, routes: [] } }), { mode: 0o600 });
  fs.writeFileSync(path.join(source, 'SKILL.md'),
    '---\nname: example\nversion: 1.0.0\nhttp_routes:\n  - path: /example/*\n    type: reverse_proxy\n    target: 127.0.0.1:18081\n---\n');
  for (const executable of ['caddy', 'pm2']) {
    fs.writeFileSync(path.join(root, 'bin', executable), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  }
  const env = { ...process.env, ZYLOS_DIR: root, PATH: path.join(root, 'bin') + path.delimiter + process.env.PATH };
  return { name, caddyfile, source, env };
}

test('installing a sandbox component does not publish a route without a grant', t => {
  const { name, caddyfile, source, env } = sandboxCaddyFixture(t);
  const original = site();
  fs.writeFileSync(caddyfile, original);
  const cli = new URL('../cli/zylos.js', import.meta.url);
  const result = spawnSync(process.execPath, [cli.pathname, 'add', source, '--yes', '--json'], {
    env, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const installed = JSON.parse(result.stdout);
  assert.equal(installed.success, true);
  assert.equal(installed.component, name);
  assert.equal(installed.skill.caddy.action, 'not_found');
  assert.equal(fs.readFileSync(caddyfile, 'utf8'), original);
});

test('upgrade route reconciliation removes a sandbox route without a grant', t => {
  const { name, caddyfile, source, env } = sandboxCaddyFixture(t);
  fs.writeFileSync(caddyfile, site(generateManualRouteSnippet(name, [
    { path: '/example/*', type: 'reverse_proxy', target: '127.0.0.1:18081' },
  ])));
  const module = new URL('../cli/lib/upgrade.js', import.meta.url).href;
  const result = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { step6_updateCaddyRoutes } from ${JSON.stringify(module)};
    console.log(JSON.stringify(step6_updateCaddyRoutes({ component: process.argv[1], skillDir: process.argv[2] })));
  `, name, source], { env, encoding: 'utf8', timeout: 10000 });
  assert.equal(JSON.parse(result).caddy.action, 'removed');
  assert.equal(inspectCaddyRouteMarkers(fs.readFileSync(caddyfile, 'utf8'), name).blocks.length, 0);
});
