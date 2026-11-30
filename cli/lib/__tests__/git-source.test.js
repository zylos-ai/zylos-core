import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isGitSourceSpecifier, parseGitSource } from '../git-source.js';

test('recognizes Git component addresses before GitHub and version parsing', () => {
  for (const url of [
    'https://gitlab.example.test/group/subgroup/zylos-demo.git',
    'git@gitlab.example.test:group/zylos-demo.git',
    'ssh://git@github.com/group/zylos-demo.git',
  ]) {
    assert.equal(isGitSourceSpecifier(url), true);
    assert.deepEqual(parseGitSource(url), { name: 'demo', url });
  }
  assert.equal(isGitSourceSpecifier('https://github.com/group/zylos-demo.git'), false);
  assert.equal(isGitSourceSpecifier('group/zylos-demo@1.0.0'), false);
});

test('requires a complete Git server address before GitHub or local source resolution', () => {
  for (const value of [
    'gitlab.example.test/group/zylos-demo',
    'git.example.test/group/zylos-demo',
    'http://gitlab.example.test/group/zylos-demo.git',
  ]) {
    assert.equal(isGitSourceSpecifier(value), true, value);
    assert.throws(() => parseGitSource(value), {
      message: 'Use a full Git repository address such as https://<host>/<path>, ssh://git@<host>/<path>, or git@<host>:<path>.',
    });
  }
  for (const value of [
    'github.com/group/zylos-demo',
    'GitHub.com/group/zylos-demo',
    'my.dir/demo.tgz',
    './my.dir/demo',
    'user@git.example.test/group/zylos-demo',
    'telegram@0.8.2',
  ]) {
    assert.equal(isGitSourceSpecifier(value), false, value);
  }
});
