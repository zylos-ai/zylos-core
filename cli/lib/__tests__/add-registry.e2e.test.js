import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const CLI = path.join(import.meta.dirname, '..', '..', 'zylos.js');
const UNKNOWN = 'unknown-registry-test-component';
const FULL_NAME_HINT = 'If it is on GitHub, use the full name: zylos add <owner>/<repo>';
const REMOTE_FAILURE = 'Could not load the remote component registry';

function makeFixture(t, registryResponse) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-add-registry-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userHome = path.join(root, 'home');
  const zylosDir = path.join(userHome, 'zylos');
  const stateDir = path.join(zylosDir, '.zylos');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(stateDir, 'registry.json'), '{"components":{}}\n');
  fs.writeFileSync(path.join(stateDir, 'components.json'), '{}\n');
  fs.writeFileSync(path.join(binDir, 'curl'), `#!/bin/sh
output=
while [ "$#" -gt 0 ]; do
  arg=$1
  shift
  if [ "$arg" = -o ]; then
    output=$1
    shift
  elif [ "$arg" = https://github.com/zylos-ai/zylos-feishu/archive/refs/heads/x.tar.gz ]; then
    [ -n "$output" ] && [ -n "$FEISHU_ARCHIVE" ] || exit 99
    exec /bin/cat "$FEISHU_ARCHIVE" > "$output"
  elif [ "$arg" = https://raw.githubusercontent.com/zylos-ai/zylos-registry/main/registry.json ]; then
    if [ "$REGISTRY_REQUEST_FAILS" = 1 ]; then
      printf '%s\\n' 'fixture curl diagnostic' >&2
      exit 28
    fi
    printf '%s' "$REGISTRY_RESPONSE"
    exit 0
  fi
done
exit 99
`, { mode: 0o755 });

  // Start from an allowlist so external authentication, mirrors and proxies
  // cannot affect these checks. The child's PATH contains only fixture tools.
  const env = {
    HOME: userHome,
    ZYLOS_DIR: zylosDir,
    TMPDIR: root,
    PATH: binDir,
    REGISTRY_REQUEST_FAILS: registryResponse === undefined ? '1' : '0',
    REGISTRY_RESPONSE: registryResponse ?? '',
  };
  return { root, env };
}

function runAdd({ root, env }, target, expectedExit) {
  const result = spawnSync(process.execPath, [CLI, 'add', target, '--branch', 'x', '--check', '--json'], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, expectedExit, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  return JSON.parse(result.stdout);
}

describe('zylos add registry resolution', () => {
  it('reports an unknown short name before the branch restriction when the request fails', (t) => {
    const result = runAdd(makeFixture(t), UNKNOWN, 1);

    assert.equal(result.error, 'not_found');
    for (const field of [result.message, result.reply]) {
      assert.ok(field.includes(FULL_NAME_HINT), field);
      assert.ok(field.includes(`${REMOTE_FAILURE} (request failed)`), field);
      assert.doesNotMatch(field, /fixture curl diagnostic|raw\.githubusercontent\.com/);
    }
  });

  it('reports an invalid response for a registry body that cannot be parsed', (t) => {
    const result = runAdd(makeFixture(t, 'unparseable registry fixture'), UNKNOWN, 1);

    assert.equal(result.error, 'not_found');
    for (const field of [result.message, result.reply]) {
      assert.ok(field.includes(`${REMOTE_FAILURE} (invalid response)`), field);
      assert.doesNotMatch(field, /unparseable registry fixture/);
    }
  });

  it('omits the remote failure hint when the remote registry loads', (t) => {
    const result = runAdd(makeFixture(t, '{"components":{}}'), UNKNOWN, 1);

    assert.equal(result.error, 'not_found');
    for (const field of [result.message, result.reply]) {
      assert.ok(field.includes(FULL_NAME_HINT), field);
      assert.ok(!field.includes(REMOTE_FAILURE), field);
    }
  });

  it('keeps the branch restriction for valid and invalid local paths', (t) => {
    const fixture = makeFixture(t);
    const localDir = path.join(fixture.root, 'local-component');
    fs.mkdirSync(localDir);
    fs.writeFileSync(path.join(localDir, 'SKILL.md'), '---\nname: local-component\nversion: 1.0.0\ndescription: Local fixture\n---\n');

    for (const target of ['./local-component', './missing-component']) {
      const result = runAdd(fixture, target, 1);
      assert.equal(result.error, 'conflict', target);
      assert.equal(result.message, '--branch requires a GitHub or Git source', target);
    }
  });

  it('resolves Feishu and its branch from the bundled registry when the request fails', (t) => {
    const fixture = makeFixture(t);
    const source = path.join(fixture.root, 'zylos-feishu-x');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'SKILL.md'), '---\nname: feishu\nversion: 1.0.0\ndescription: Feishu fixture\n---\n');
    const archive = path.join(fixture.root, 'feishu.tar.gz');
    execFileSync('/usr/bin/tar', ['-czf', archive, '-C', fixture.root, path.basename(source)]);
    fixture.env.FEISHU_ARCHIVE = archive;
    fs.symlinkSync('/usr/bin/tar', path.join(fixture.env.PATH, 'tar'));
    fs.symlinkSync('/usr/bin/gzip', path.join(fixture.env.PATH, 'gzip'));

    const result = runAdd(fixture, 'feishu', 0);

    assert.equal(result.success, true);
    assert.equal(result.repo, 'zylos-ai/zylos-feishu');
    assert.equal(result.source.ref, 'x');
    assert.equal(result.source.refType, 'branch');
  });
});
