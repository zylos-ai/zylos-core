import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isLatestStableTag, shouldPublishDockerImage } from '../scripts/docker-latest.js';

describe('latest stable version selection', () => {
  for (const [name, current, tags, expected] of [
    ['stable patch', 'v0.9.4', ['v0.9.3', 'v0.9.4'], true],
    ['beta', 'v1.0.0-beta.1', ['v0.9.4', 'v1.0.0-beta.1'], false],
    ['release candidate', 'v1.0.0-rc.2', ['v1.0.0-rc.2'], false],
    ['older release line', 'v0.9.5', ['v0.9.5', 'v1.0.0'], false],
    ['next stable patch', 'v1.0.1', ['v1.0.0', 'v1.0.1', 'v2.0.0-beta.1'], true],
    ['unrelated tags', 'v0.9.4', ['issue-520-assets', 'v0.9.4', 'v99.0', '1.0.0'], true],
    ['numeric minor order', 'v1.9.9', ['v1.10.0', 'v1.9.9'], false],
    ['numeric patch order', 'v1.0.10', ['v1.0.9', 'v1.0.10'], true],
    ['large numeric components', 'v9007199254740992.0.0', ['v9007199254740992.0.0', 'v9007199254740993.0.0'], false],
    ['build metadata tie', 'v1.0.0+linux.01', ['v1.0.0+linux.01', 'v1.0.0+other', 'v1.0.0'], true],
    ['higher stable with metadata', 'v1.0.0', ['v1.0.0', 'v1.0.1+build'], false],
    ['empty list', 'v1.0.0', [], false],
    ['current tag absent', 'v1.0.0', ['v0.9.4'], false],
    ...['1.0.0', 'v1.0', 'v01.0.0', 'v1.0.0-beta.01', 'v1.0.0+', 'v1.0.0\n'].map(tag =>
      ['invalid current ' + JSON.stringify(tag), tag, [tag], false]),
  ]) {
    test(name, () => {
      assert.equal(isLatestStableTag(current, tags), expected);
    });
  }
});

// Runtime image gate against a private Git repository. Run for workflow or
// release gate changes; skip for Docker documentation alone. No Docker or services.
test('publishes the runtime image only for the highest stable tag with runtime input changes', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docker-tags-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    ...args,
  ], { cwd: root, stdio: 'pipe', timeout: 10000 });
  const release = (tag, file, content) => {
    const destination = path.join(root, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, content);
    git('add', '--', file);
    git('commit', '--no-gpg-sign', '-m', tag);
    git('tag', '--no-sign', tag);
  };
  const publishes = tag => shouldPublishDockerImage(`refs/tags/${tag}`, root);

  git('init', '--quiet');
  release('v1.0.0', 'Dockerfile', 'FROM node:24-slim\n');
  assert.equal(publishes('v1.0.0'), true);

  release('v1.0.1', 'package.json', '{"version":"1.0.1"}\n');
  assert.equal(publishes('v1.0.1'), false);

  release('v1.0.2-rc.1', 'scripts/install.sh', 'exit 0\n');
  assert.equal(publishes('v1.0.2-rc.1'), false);
  git('tag', '--no-sign', 'v1.0.2');
  assert.equal(publishes('v1.0.2'), true);

  release('v1.0.3', 'Dockerfile', 'FROM node:24.23.0-slim\n');
  assert.equal(publishes('v1.0.3'), true);
  assert.equal(publishes('v1.0.2'), false);

  release('v1.0.4', 'docker/start.sh', '#!/bin/sh\n');
  assert.equal(publishes('v1.0.4'), true);
  assert.equal(shouldPublishDockerImage('refs/heads/main', root), false);
});
