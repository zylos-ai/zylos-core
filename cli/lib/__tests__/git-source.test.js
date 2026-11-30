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
