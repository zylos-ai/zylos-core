import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  applyCaddyRoutes, generateManualRouteSnippet, inspectCaddyRouteMarkers,
  removeCaddyRoutes, resolvePublicWebSelection, selectPublicWebRoutes, validateAndDeploy,
} from '../caddy.js';
import { generateManifest, saveMergeBaseline } from '../manifest.js';
import { validateComponentProfile } from '../sandbox/profile.js';
import { defaultProfile } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';

const route = (path, port, extra = {}) => ({
  path, type: 'reverse_proxy', target: `127.0.0.1:${port}`, ...extra,
});
const site = (...blocks) => `example.com {\n    respond /health 200\n${blocks.join('\n')}\n}\n`;
const block = (name, routes) => generateManualRouteSnippet(name, routes);
const routeLines = content => content.split('\n').filter(line => /^\s*(?:handle|redir|reverse_proxy)\s/.test(line)).join('\n');
const parsed = (name, content) => inspectCaddyRouteMarkers(content, name).blocks;

const webProfile = (name, routes) => ({
  ...defaultProfile(name), enabled: true, publicWeb: { enabled: true, routes },
});

test('sandbox routes only publish authorized declarations to the gateway and preserve prefix semantics', () => {
  const root = '/tmp/test-zylos';
  const legacy = site(block('web', [route('/web/allowed/*', 3000), route('/web/allowed/assets/*', 3001)]));
  const routes = [route('/web/allowed/*', 3000, { strip_prefix: '/web/allowed' }), route('/web/private/*', 3000)];
  let deployed;
  const deps = {
    root,
    isCaddyAvailable: () => true,
    readFileSync: () => legacy,
    validateAndDeploy: content => { deployed = content; return { success: true }; },
  };
  assert.equal(applyCaddyRoutes('web', routes, { ...deps, profile: webProfile('web', []) }).action, 'updated');
  assert.equal(parsed('web', deployed).length, 1);
  assert.equal(routeLines(deployed), '');
  assert.equal(applyCaddyRoutes('web', routes, { ...deps, profile: webProfile('web', ['/web/allowed']) }).success, true);
  assert.match(deployed, /reverse_proxy "unix\/\/tmp\/test-zylos\/sandbox\/web\/web\.sock"/);
  assert.match(deployed, /header_up X-Zylos-Public-Route \/web\/allowed\n/);
  assert.match(deployed, /uri strip_prefix \/web\/allowed\n/);
  assert.match(deployed, /header_up X-Forwarded-Prefix \/web\/allowed\n/);
  assert.doesNotMatch(routeLines(deployed), /127\.0\.0\.1|\/web\/private/);
  const mixedPorts = applyCaddyRoutes('web', [...routes, route('/web/allowed/assets/*', 3001)], {
    ...deps, profile: webProfile('web', ['/web/allowed']),
  });
  assert.equal(mixedPorts.action, 'updated');
  const blocks = parsed('web', deployed);
  assert.equal(blocks.length, 1);
  assert.match(blocks[0].lines.join('\n'), /# zylos-host-ports .*"\/web\/allowed\/\*":3000/);
  assert.equal(routeLines(blocks[0].lines.join('\n')), '');
  assert.match(mixedPorts.notice, /Public web routes must use the same port\./);
});

test('authorization and Caddy both reject conflicting sandbox routes', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-web-check-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'http'));
  const original = site(block('other', [route('/web/conflict/item/*', 3000)]));
  fs.writeFileSync(path.join(root, 'http/Caddyfile'), original);
  for (const [name, pathname, reason] of [
    ['web', '/', /reserved/], ['dashboard', '/dashboard/test', /reserved/],
    ['sandbox', '/sandbox', /reserved/], ['web', '/other', /must be under/],
    ['web', '/web/conflict', /overlaps/], ['web', '/web/conflict/item/assets', /overlaps/],
  ]) {
    const profile = webProfile(name, [pathname]);
    assert.throws(() => validateComponentProfile(profile, { root, name, checkPublicWeb: true }), reason);
    const result = applyCaddyRoutes(name, [route(pathname, 3000)], {
      root, profile, isCaddyAvailable: () => true,
      validateAndDeploy: () => assert.fail('Conflict reached Caddy deployment'),
    });
    assert.equal(result.action, 'not_found', pathname);
    assert.match(result.notice, reason, pathname);
  }
});

test('upgrade keeps a deployed port while regenerating all other route settings', () => {
  const old = site(block('dashboard', [route('/dashboard/*', 3471, { strip_prefix: '/dashboard' })]));
  const next = [route('/dashboard/*', 3470, { target: 'localhost:3470', strip_prefix: '/new-prefix' })];
  let deployed;
  const result = applyCaddyRoutes('dashboard', next, {
    isCaddyAvailable: () => true,
    readFileSync: () => old,
    validateAndDeploy: content => { deployed = content; return { success: true }; },
  });
  assert.equal(result.success, true);
  assert.equal(result.portSource, 'caddy');
  assert.match(deployed, /reverse_proxy localhost:3471/);
  assert.match(deployed, /uri strip_prefix \/new-prefix/);
  assert.doesNotMatch(deployed, /uri strip_prefix \/dashboard\n/);
  assert.match(deployed, /respond \/health 200/);
});

test('upgrade rejects malformed markers before stopping the service or changing files', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-805-preflight-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const skillDir = path.join(home, '.claude/skills/example');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.mkdirSync(path.join(home, 'http'));
  const skill = '---\nname: example\nversion: 1.0.0\n---\n';
  const caddy = site('    # BEGIN zylos-component:example\n    handle /example/* {\n        reverse_proxy 127.0.0.1:3471\n    }');
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), skill);
  fs.writeFileSync(path.join(home, 'http/Caddyfile'), caddy);
  const source = new URL('../upgrade.js', import.meta.url).href;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { runUpgrade } from ${JSON.stringify(source)};
    process.stdout.write(JSON.stringify(runUpgrade('example', { tempDir: '/unused' })));
  `], { env: { ...process.env, ZYLOS_DIR: home }, encoding: 'utf8' });
  const result = JSON.parse(output);
  assert.equal(result.success, false);
  assert.equal(result.failedStep, 0);
  assert.deepEqual(result.steps, []);
  assert.equal(result.rollback.performed, false);
  assert.equal(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8'), skill);
  assert.equal(fs.readFileSync(path.join(home, 'http/Caddyfile'), 'utf8'), caddy);
});

test('install and uninstall reject malformed markers before changing component files', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-805-lifecycle-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'http'));
  fs.mkdirSync(path.join(home, '.zylos'));
  const caddy = site('    # BEGIN zylos-component:example');
  fs.writeFileSync(path.join(home, 'http/Caddyfile'), caddy);
  const source = path.join(home, 'source');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'SKILL.md'), '---\nname: example\nversion: 1.0.0\n---\n');
  const cli = new URL('../../zylos.js', import.meta.url);
  const run = args => spawnSync(process.execPath, ['--import', new URL('./helpers/mock-sandbox-probe.js', import.meta.url).href, cli.pathname, ...args], {
    env: { ...process.env, ZYLOS_DIR: home }, encoding: 'utf8', timeout: 10000,
  });

  const add = run(['add', source, '--yes', '--json']);
  assert.equal(add.status, 1, add.stderr);
  assert.match(add.stdout, /invalid_caddy_markers/);
  assert.equal(fs.existsSync(path.join(home, '.claude/skills/example')), false);
  assert.equal(fs.readFileSync(path.join(home, 'http/Caddyfile'), 'utf8'), caddy);

  const skillDir = path.join(home, '.claude/skills/example');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.copyFileSync(path.join(source, 'SKILL.md'), path.join(skillDir, 'SKILL.md'));
  fs.writeFileSync(path.join(home, '.zylos/components.json'), JSON.stringify({ example: { version: '1.0.0' } }));
  const remove = run(['uninstall', 'example', '--yes', '--json']);
  assert.equal(remove.status, 1, remove.stderr);
  assert.match(remove.stdout, /Unpaired Caddy route markers/);
  assert.equal(fs.existsSync(skillDir), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.zylos/components.json'), 'utf8')), { example: { version: '1.0.0' } });
  assert.equal(fs.readFileSync(path.join(home, 'http/Caddyfile'), 'utf8'), caddy);
});

test('paired duplicate blocks merge, conflicting ports fall back, removal clears only the target', () => {
  const old = site(block('dash', [route('/dash/*', 3471)]), block('dashboard', [route('/dashboard/*', 3472)]), block('dash', [route('/dash/*', 3490)]));
  let deployed;
  const deps = {
    isCaddyAvailable: () => true,
    readFileSync: () => old,
    validateAndDeploy: content => { deployed = content; return { success: true }; },
  };
  const result = applyCaddyRoutes('dash', [route('/dash/*', 3480)], deps);
  assert.equal(result.success, true);
  assert.equal(result.portSource, 'default');
  assert.match(result.notice, /Duplicate route blocks found; merged into one/);
  assert.equal(parsed('dash', deployed).length, 1);
  assert.equal(parsed('dashboard', deployed).length, 1);
  assert.match(deployed, /reverse_proxy 127\.0\.0\.1:3480/);

  const removal = removeCaddyRoutes('dash', deps);
  assert.equal(removal.success, true);
  assert.equal(parsed('dash', deployed).length, 0);
  assert.equal(parsed('dashboard', deployed).length, 1);
  assert.match(removal.notice, /Duplicate route blocks found/);
});

test('a route generation error does not leave a running service stopped after upgrade', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-805-resume-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const installed = path.join(home, '.claude/skills/example');
  const oldSource = path.join(root, 'old');
  const nextSource = path.join(root, 'next');
  const bin = path.join(root, 'bin');
  for (const dir of [installed, oldSource, nextSource, bin]) fs.mkdirSync(dir, { recursive: true });
  const oldSkill = '---\nname: example\nversion: 1.0.0\nlifecycle:\n  service:\n    name: zylos-example\n---\n';
  const nextSkill = '---\nname: example\nversion: 2.0.0\nlifecycle:\n  service:\n    name: zylos-example\nhttp_routes:\n  - type: reverse_proxy\n    target: 127.0.0.1:3470\n---\n';
  fs.writeFileSync(path.join(installed, 'SKILL.md'), oldSkill);
  fs.writeFileSync(path.join(oldSource, 'SKILL.md'), oldSkill);
  fs.writeFileSync(path.join(nextSource, 'SKILL.md'), nextSkill);
  saveMergeBaseline(installed, oldSource, generateManifest(oldSource));
  const log = path.join(root, 'pm2.log');
  fs.writeFileSync(path.join(bin, 'pm2'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$ZYLOS_TEST_PM2_LOG"\nif [ "$1" = jlist ]; then printf '[{"name":"zylos-example","pm2_env":{"status":"online"}}]\\n'; fi\n`, { mode: 0o755 });
  const driver = new URL('../../../test/helpers/run-upgrade-driver.mjs', import.meta.url);
  const child = spawnSync(process.execPath, [driver.pathname, 'example', nextSource, '2.0.0'], {
    env: { ...process.env, ZYLOS_DIR: home, PATH: `${bin}${path.delimiter}${process.env.PATH}`, ZYLOS_TEST_PM2_LOG: log },
    encoding: 'utf8', timeout: 15000,
  });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.steps.find(s => s.name === 'caddy_routes').status, 'skipped');
  assert.equal(result.steps.find(s => s.name === 'start_service').status, 'done');
  assert.match(fs.readFileSync(log, 'utf8'), /stop zylos-example/);
  assert.match(fs.readFileSync(log, 'utf8'), /restart zylos-example/);
});

const fooRoute = '/foo/*';
const fooManifest = [route(fooRoute, 8080)];
const publicFoo = webProfile('foo', ['/foo']);
const privateFoo = { ...defaultProfile('foo'), enabled: true };
const legacyFoo = generateManualRouteSnippet('foo', [
  { ...fooManifest[0], target: '"unix//tmp/legacy/sandbox/web/foo.sock"', publicGrant: '/foo' },
], true);

function caddyFixture(t, ...blocks) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-caddy-ports-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const caddyfile = path.join(root, 'http/Caddyfile');
  fs.mkdirSync(path.dirname(caddyfile));
  fs.writeFileSync(caddyfile, site(...blocks));
  const read = () => fs.readFileSync(caddyfile, 'utf8');
  const apply = (routes, profile, overrides) => applyCaddyRoutes('foo', routes, {
    root, profile, isCaddyAvailable: () => true,
    validateAndDeploy: (next, previous) => {
      assert.equal(previous, read());
      fs.writeFileSync(caddyfile, next);
      return { success: true };
    },
    ...overrides,
  });
  return { root, caddyfile, read, apply };
}

function recordedPorts(content) {
  const [component] = parsed('foo', content);
  const comment = component?.lines.find(line => line.trimStart().startsWith('# zylos-host-ports '));
  assert.ok(comment, 'expected a Host port record');
  return JSON.parse(comment.trimStart().slice('# zylos-host-ports '.length));
}

function assertHostPort(content, pathname, port) {
  const lines = routeLines(content).split('\n').map(line => line.trim());
  const start = lines.indexOf(`handle ${pathname} {`);
  assert.notEqual(start, -1, `missing handle for ${pathname}`);
  assert.match(lines[start + 1], new RegExp(`^reverse_proxy 127\\.0\\.0\\.1:${port}(?: \\{)?$`));
}

const ingressA = '/foo/a/*';
const ingressB = '/foo/b/*';
const ingressGrants = ['/foo/a', '/foo/b'];
const ingressProfile = webProfile('foo', ingressGrants);
const ingressRoutes = [route(ingressA, 3000), route(ingressB, 3000)];
const ingressPathsAndGrants = [[ingressA, ingressGrants[0]], [ingressB, ingressGrants[1]]];
const differentManifestPorts = [route(ingressA, 3000), route(ingressB, 3001)];

function selectedPathsAndGrants(selection) {
  return selection.routes.map(({ path, publicGrant }) => [path, publicGrant]);
}

function sandboxBlock(hostPorts, routes = []) {
  return generateManualRouteSnippet('foo', routes, true, hostPorts);
}

test('public web routing prefers recorded ports and falls back for null and missing entries', () => {
  const usePort = hostPorts => selectPublicWebRoutes('foo', ingressRoutes, ingressProfile, '', hostPorts).port;
  assert.equal(usePort({ [ingressA]: 9090, [ingressB]: 9090 }), 9090);
  assert.equal(usePort({ [ingressA]: null }), 3000);
  const invalidTarget = [{ ...ingressRoutes[0], target: 'invalid' }];
  const selected = selectPublicWebRoutes('foo', invalidTarget, ingressProfile, '', { [ingressA]: 9090 });
  assert.deepEqual(selected.routes, []);
  assert.match(selected.notices.join(' '), /needs a valid port/);
});

test('public web routing rejects different actual ports with matching manifest ports', () => {
  const selected = selectPublicWebRoutes('foo', ingressRoutes, ingressProfile, '', { [ingressA]: 9090, [ingressB]: 9091 });
  assert.deepEqual(selected, { routes: [], notices: ['Public web routes must use the same port.'] });
});

test('public web routing accepts matching actual ports with different manifest ports', () => {
  const selected = selectPublicWebRoutes('foo', differentManifestPorts, ingressProfile, '', {
    [ingressA]: 9090, [ingressB]: 9090,
  });
  assert.equal(selected.port, 9090);
  assert.deepEqual(selectedPathsAndGrants(selected), ingressPathsAndGrants);
});

test('public web selection agrees with routes deployed between probe and restart', async t => {
  const legacy = sandboxBlock(undefined, [{ ...ingressRoutes[0], target: 'unix//legacy.sock', publicGrant: ingressGrants[0] }]);
  const cases = [
    { name: 'custom Host block', original: block('foo', [route(ingressA, 9090)]), port: 9090 },
    { name: 'sandbox record', original: sandboxBlock({ [ingressA]: 9090, [ingressB]: 9090 }), port: 9090 },
    { name: 'legacy socket block', original: legacy, port: 3000 },
    { name: 'null and missing records', original: sandboxBlock({ [ingressA]: null }), port: 3000 },
    { name: 'no block', port: 3000 },
    {
      name: 'mixed actual ports', original: sandboxBlock({ [ingressA]: 9090, [ingressB]: 9091 }),
      port: undefined, expected: [],
    },
    {
      name: 'matching actual ports', original: sandboxBlock({ [ingressA]: 9090, [ingressB]: 9090 }),
      routes: differentManifestPorts, port: 9090,
    },
    {
      name: 'one overlapping route', original: block('other', [route('/foo/a/child/*', 3000)]),
      port: 3000, expected: [ingressPathsAndGrants[1]], notice: /route \/foo\/a overlaps a route for other/,
    },
  ];
  for (const { name, original, routes = ingressRoutes, port, expected = ingressPathsAndGrants, notice } of cases) {
    await t.test(name, t => {
      const { root, apply, read } = caddyFixture(t, ...(original ? [original] : []));
      const probe = resolvePublicWebSelection(root, 'foo', routes, ingressProfile);
      assert.equal(probe.port, port);
      assert.deepEqual(selectedPathsAndGrants(probe), expected);
      const result = apply(routes, ingressProfile);
      assert.equal(result.success, true, result.error);
      const published = parsed('foo', read())[0].lines.join('\n');
      const publishedPathsAndGrants = [...published.matchAll(/handle (\S+) \{[^}]*header_up X-Zylos-Public-Route (\S+)/g)]
        .map(([, pathname, grant]) => [pathname, grant]);
      assert.deepEqual(publishedPathsAndGrants, expected);
      const restarted = resolvePublicWebSelection(root, 'foo', routes, ingressProfile);
      assert.equal(restarted.port, port);
      assert.deepEqual(selectedPathsAndGrants(restarted), publishedPathsAndGrants);
      if (port === undefined) {
        assert.match(result.notice, /Public web routes must use the same port/);
        assert.deepEqual(recordedPorts(read()), { [ingressA]: 9090, [ingressB]: 9091 });
        assert.doesNotMatch(published, /\bhandle\b/);
      }
      if (notice) {
        assert.match(result.notice, notice);
        assert.match(restarted.notices.join(' '), notice);
        assert.ok(!published.includes('handle ' + ingressA));
      }
    });
  }
});

test('public web selection uses manifest defaults when Caddyfile cannot supply ports', async t => {
  for (const name of ['missing file', 'unreadable file', 'unpaired markers']) {
    await t.test(name, t => {
      const { root, caddyfile, apply } = caddyFixture(t);
      if (name === 'unpaired markers') {
        fs.writeFileSync(caddyfile, site('# BEGIN zylos-component:foo\n# zylos-host-ports {"' + ingressA + '":9090}'));
      } else {
        fs.unlinkSync(caddyfile);
        if (name === 'unreadable file') fs.mkdirSync(caddyfile);
      }
      const checkDefault = () => {
        const selection = resolvePublicWebSelection(root, 'foo', ingressRoutes, ingressProfile);
        assert.equal(selection.port, 3000);
        assert.deepEqual(selectedPathsAndGrants(selection), ingressPathsAndGrants);
      };
      checkDefault();
      const result = apply(ingressRoutes, ingressProfile, { isCaddyAvailable: () => name === 'unpaired markers' });
      assert.equal(result.success, false);
      if (name === 'unpaired markers') {
        assert.match(result.error, /Unpaired Caddy route markers/);
      } else {
        assert.equal(result.action, 'manual_required');
        assert.match(result.manualConfig, /header_up X-Zylos-Public-Route \/foo\/a/);
      }
      checkDefault();
    });
  }
});

test('failed Caddy deployment leaves the Host port available for the service restart', t => {
  const { root, caddyfile, read, apply } = caddyFixture(t, block('foo', [route(ingressA, 9090)]));
  const original = read();
  const select = () => resolvePublicWebSelection(root, 'foo', ingressRoutes, ingressProfile);
  assert.equal(select().port, 9090);
  const result = apply(ingressRoutes, ingressProfile, {
    validateAndDeploy: (next, previous) => validateAndDeploy(next, previous, {
      caddyfile,
      validate: () => { throw new Error('test validation failed'); },
      reload: () => assert.fail('Caddy reloaded after validation failed'),
    }),
  });
  assert.equal(result.success, false);
  assert.match(result.error, /test validation failed/);
  assert.equal(read(), original);
  assert.equal(select().port, 9090);
});

test('restores a custom Host port after sandbox mode with public web', t => {
  const { read, apply } = caddyFixture(t, block('foo', [route(fooRoute, 9090)]));
  assert.equal(apply(fooManifest, publicFoo).success, true);
  assert.match(routeLines(read()), /reverse_proxy "unix\/.*\/foo\.sock"/);
  const result = apply(fooManifest);
  assert.equal(result.success, true);
  assertHostPort(read(), fooRoute, 9090);
  assert.equal(result.portSource, 'caddy');
  assert.equal(result.notice, undefined);
  assert.doesNotMatch(read(), /# zylos-host-ports/);
});

test('restores a custom Host port with public web disabled in the sandbox', t => {
  const { read, apply } = caddyFixture(t, block('foo', [route(fooRoute, 9090)]));
  assert.equal(apply(fooManifest, privateFoo).success, true);
  assert.equal(routeLines(read()), '');
  assert.equal(apply(fooManifest).success, true);
  assertHostPort(read(), fooRoute, 9090);
});

test('restores Host ports for both published and unpublished paths', t => {
  const exposed = '/foo/public/*';
  const privatePath = '/foo/private/*';
  const manifest = [route(exposed, 8080), route(privatePath, 8081)];
  const { read, apply } = caddyFixture(t, block('foo', [route(exposed, 9090), route(privatePath, 9091)]));
  assert.equal(apply(manifest, webProfile('foo', ['/foo/public'])).success, true);
  assert.match(routeLines(read()), /handle \/foo\/public\/\*/);
  assert.doesNotMatch(routeLines(read()), /\/foo\/private/);
  assert.equal(apply(manifest).success, true);
  assertHostPort(read(), exposed, 9090);
  assertHostPort(read(), privatePath, 9091);
});

test('keeps the Host port through sandbox route rewrites and public web toggles', t => {
  const { read, apply } = caddyFixture(t, block('foo', [route(fooRoute, 9090)]));
  const upgraded = [route(fooRoute, 8080, { strip_prefix: '/foo' })];
  assert.equal(apply(fooManifest, publicFoo).success, true);
  assert.equal(apply(upgraded, privateFoo).success, true);
  assert.equal(routeLines(read()), '');
  assert.equal(apply(upgraded, publicFoo).success, true);
  assert.match(read(), /^\s*uri strip_prefix \/foo$/m);
  assert.equal(apply(upgraded).success, true);
  assertHostPort(read(), fooRoute, 9090);
});

test('keeps the original default Host port when the manifest default changes', t => {
  const { read, apply } = caddyFixture(t, block('foo', fooManifest));
  const upgraded = [route(fooRoute, 8081)];
  assert.equal(apply(fooManifest, publicFoo).success, true);
  assert.equal(apply(upgraded, publicFoo).success, true);
  assert.equal(apply(upgraded).success, true);
  assertHostPort(read(), fooRoute, 8080);
});

test('keeps a saved custom Host port when an intermediate default matches it', t => {
  const { read, apply } = caddyFixture(t, block('foo', [route(fooRoute, 9090)]));
  const upgraded = [route(fooRoute, 8081)];
  assert.equal(apply(fooManifest, publicFoo).success, true);
  assert.equal(apply([route(fooRoute, 9090)], publicFoo).success, true);
  assert.equal(apply(upgraded, publicFoo).success, true);
  assert.equal(apply(upgraded).success, true);
  assertHostPort(read(), fooRoute, 9090);
});

test('warns only for the path with an unknown Host port', t => {
  const unknown = '/foo/unknown/*';
  const old = block('foo', [route(fooRoute, 9090), { ...route(unknown, 8080), target: 'backend' }]);
  const { read, apply } = caddyFixture(t, old);
  const manifest = [...fooManifest, route(unknown, 8080)];
  assert.equal(apply(manifest, publicFoo).success, true);
  const result = apply(manifest);
  assert.equal(result.success, true);
  assertHostPort(read(), fooRoute, 9090);
  assertHostPort(read(), unknown, 8080);
  assert.match(result.notice, /\/foo\/unknown\/\*/);
  assert.doesNotMatch(result.notice, /\/foo\/\*/);
  assert.equal(result.portSource, 'default');
});

test('records unknown Host ports when rewriting a legacy socket block', t => {
  const { read, apply } = caddyFixture(t, legacyFoo);
  assert.equal(apply(fooManifest, publicFoo).success, true);
  assert.deepEqual(recordedPorts(read()), { [fooRoute]: null });
  const result = apply(fooManifest);
  assert.equal(result.success, true);
  assertHostPort(read(), fooRoute, 8080);
  assert.match(result.notice, /Could not determine the existing port.*\/foo\/\*/);
});

const hostFoo = block('foo', [route(fooRoute, 9090)]);
const withRecord = (snippet, ...records) => snippet.replace(
  '# BEGIN zylos-component:foo',
  ['# BEGIN zylos-component:foo', ...records.map(record => `    # zylos-host-ports ${record}`)].join('\n'),
);
const savedFoo = withRecord(legacyFoo, '{"/foo/*":9090}');

for (const [description, blocks, expected] of [
  ['conflicting Host blocks', [hostFoo, block('foo', [route(fooRoute, 9091)]), savedFoo], null],
  ['multiple upstreams in a manually edited Host block', [
    withRecord(hostFoo.replace('127.0.0.1:9090', '127.0.0.1:9090 127.0.0.1:9091'), '{"/foo/*":9090}'),
  ], null],
  ['a Host block beside a legacy socket block', [hostFoo, legacyFoo], 9090],
  ['a saved port beside a legacy socket block for the same path', [savedFoo, legacyFoo], null],
  ['malformed JSON', [withRecord(legacyFoo, '{')], null],
  ['an out-of-range port', [withRecord(legacyFoo, '{"/foo/*":65536}')], null],
  ['two record lines in one block', [withRecord(savedFoo, '{"/foo/*":9090}')], null],
  ['conflicting records in two blocks', [savedFoo, withRecord(legacyFoo, '{"/foo/*":9091}')], null],
]) {
  test(`reconciles Host ports with ${description}`, t => {
    const { read, apply } = caddyFixture(t, ...blocks);
    const restore = () => {
      const result = apply(fooManifest);
      assert.equal(result.success, true);
      assertHostPort(read(), fooRoute, expected ?? 8080);
      if (expected === null) assert.match(result.notice, /Could not determine the existing port/);
      else assert.doesNotMatch(result.notice ?? '', /Could not determine the existing port/);
    };
    // Exercise both consumers of the old block data.
    restore();
    const sandbox = caddyFixture(t, ...blocks);
    assert.equal(sandbox.apply(fooManifest, publicFoo).success, true);
    assert.deepEqual(recordedPorts(sandbox.read()), { [fooRoute]: expected });
  });
}

test('includes the saved Host port in the manual sandbox snippet', t => {
  const { read, apply } = caddyFixture(t, hostFoo);
  const original = read();
  const result = apply(fooManifest, publicFoo, { isCaddyAvailable: () => false });
  assert.equal(result.action, 'manual_required');
  assert.deepEqual(recordedPorts(result.manualConfig), { [fooRoute]: 9090 });
  assert.equal(read(), original);
  assert.equal(apply(fooManifest).success, true);
  assertHostPort(read(), fooRoute, 9090);
});

test('keeps the Host port across failed Caddy validation and retry', t => {
  const { caddyfile, read, apply } = caddyFixture(t, hostFoo);
  const original = read();
  const result = apply(fooManifest, privateFoo, {
    validateAndDeploy: (next, previous) => validateAndDeploy(next, previous, {
      caddyfile,
      validate: () => { throw new Error('test validation failed'); },
      reload: () => assert.fail('Caddy reloaded after validation failed'),
    }),
  });
  assert.equal(result.success, false);
  assert.match(result.error, /test validation failed/);
  assert.equal(read(), original);
  assert.equal(apply(fooManifest, privateFoo).success, true);
  assert.equal(apply(fooManifest).success, true);
  assertHostPort(read(), fooRoute, 9090);
});

test('preserves the saved ports when sandbox reconciliation is retried', t => {
  const { read, apply } = caddyFixture(t, hostFoo);
  assert.equal(apply(fooManifest, publicFoo).success, true);
  const first = read();
  assert.equal(apply(fooManifest, publicFoo).success, true);
  assert.deepEqual(recordedPorts(read()), { [fooRoute]: 9090 });
  assert.equal(read(), first);
});

test('reconcilePublicWebRoutes restores the custom Host port on disk', t => {
  const { root, read } = caddyFixture(t, hostFoo);
  const skill = path.join(root, '.claude/skills/foo');
  const registry = path.join(root, '.zylos');
  const profiles = path.join(root, 'sandbox/profiles/components');
  const bin = path.join(root, 'bin');
  for (const dir of [skill, registry, profiles, bin]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(registry, 'components.json'), JSON.stringify({ foo: {} }));
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: foo\nhttp_routes:\n  - path: /foo/*\n    type: reverse_proxy\n    target: 127.0.0.1:8080\n---\n');
  fs.writeFileSync(path.join(bin, 'caddy'), '#!/bin/sh\n[ "$1" = validate ]\n', { mode: 0o700 });
  fs.writeFileSync(path.join(bin, 'pm2'), '#!/bin/sh\ncase "$1" in jlist) echo "[]" ;; reload) [ "$2" = caddy ] ;; *) exit 1 ;; esac\n', { mode: 0o700 });
  fs.writeFileSync(path.join(registry, 'config.json'), JSON.stringify({ tool_path_pm2: path.join(bin, 'pm2') }));
  const profile = path.join(profiles, 'foo.json');
  const reconcile = new URL('../sandbox/profile-control.js', import.meta.url).href;
  for (const next of [publicFoo, defaultProfile('foo')]) {
    fs.writeFileSync(profile, JSON.stringify(next), { mode: 0o600 });
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { reconcilePublicWebRoutes } from ${JSON.stringify(reconcile)};
      process.stdout.write(JSON.stringify(reconcilePublicWebRoutes(process.env.ZYLOS_DIR, 'foo')));
    `], { env: { ...process.env, ZYLOS_DIR: root }, encoding: 'utf8', timeout: 10000 });
    assert.equal(JSON.parse(output).success, true, output);
    if (next.enabled) assert.match(routeLines(read()), /reverse_proxy "unix\/.*\/foo\.sock"/);
  }
  assertHostPort(read(), fooRoute, 9090);
});

test('direct sandbox install with public web records an empty Host port map', t => {
  const { read, apply } = caddyFixture(t);
  assert.equal(apply(fooManifest, publicFoo).success, true);
  assert.deepEqual(recordedPorts(read()), {});
  assert.match(routeLines(read()), /reverse_proxy "unix\/.*\/foo\.sock"/);

  const result = apply(fooManifest);
  assert.equal(result.success, true);
  assertHostPort(read(), fooRoute, 8080);
  assert.equal(result.portSource, 'default');
  assert.doesNotMatch(result.notice ?? '', /Could not determine the existing port/);
});

test('direct sandbox install with no previous routes or public web leaves no block', t => {
  const { read, apply } = caddyFixture(t);
  const original = read();
  assert.equal(apply(fooManifest, privateFoo).action, 'not_found');
  assert.equal(read(), original);
});

test('inherits the single Host port for a new path when entering the sandbox', t => {
  const added = '/foo/added/*';
  const { read, apply } = caddyFixture(t, hostFoo);
  const next = [...fooManifest, route(added, 8081)];
  assert.equal(apply(next, privateFoo).success, true);
  assert.deepEqual(recordedPorts(read()), { [fooRoute]: 9090, [added]: 9090 });
  const result = apply(next);
  assert.equal(result.success, true);
  assertHostPort(read(), fooRoute, 9090);
  assertHostPort(read(), added, 9090);
  assert.equal(result.notice, undefined);
});

test('uses the manifest default for paths added in the sandbox', t => {
  const added = '/foo/added/*';
  const { read, apply } = caddyFixture(t, hostFoo);
  assert.equal(apply(fooManifest, publicFoo).success, true);
  const next = [...fooManifest, route(added, 8081)];
  assert.equal(apply(next, privateFoo).success, true);
  assert.deepEqual(recordedPorts(read()), { [fooRoute]: 9090 });
  const result = apply(next);
  assert.equal(result.success, true);
  assertHostPort(read(), fooRoute, 9090);
  assertHostPort(read(), added, 8081);
  assert.equal(result.notice, undefined);
  assert.equal(result.portSource, 'caddy');
});

test('records unknown Host ports in a manual snippet when reading Caddyfile fails', t => {
  const { read, apply } = caddyFixture(t, hostFoo);
  const original = read();
  const result = apply(fooManifest, publicFoo, {
    isCaddyAvailable: () => false,
    readFileSync: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); },
  });
  assert.equal(result.action, 'manual_required');
  assert.deepEqual(recordedPorts(result.manualConfig), { [fooRoute]: null });
  assert.match(result.notice, /Could not read Caddyfile/);
  assert.equal(read(), original);
});
