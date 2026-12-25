import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// Static layout checks; no Docker needed. The product image is what users
// deploy, so the development stage must never become the default build.
const dockerfile = fs.readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');

function stages(source) {
  const result = [];
  for (const line of source.replace(/\\\n/g, ' ').split('\n')) {
    const from = /^FROM\s+(\S+)(?:\s+AS\s+(\S+))?\s*$/i.exec(line);
    if (from) result.push({ base: from[1], name: from[2], body: [] });
    else if (result.length && line.trim() && !line.trim().startsWith('#')) result.at(-1).body.push(line.trim());
  }
  return result;
}

test('the product stage uses a pinned Node.js slim base without a compiler or bubblewrap', () => {
  const [product] = stages(dockerfile);
  assert.equal(product.name, 'product');
  assert.match(product.base, /^node:\d+\.\d+\.\d+-slim$/);
  assert.doesNotMatch(product.body.join('\n'), /\b(?:gcc|g\+\+|clang|libc6-dev|build-essential)\b/);
  assert.doesNotMatch(product.body.join('\n'), /\b(?:bubblewrap|bwrap)\b/);
});

test('the product stage upgrades glibc from the archive without pinning it', () => {
  const [product] = stages(dockerfile);
  const upgrade = product.body.find(line => /--only-upgrade/.test(line));
  assert.ok(upgrade, 'product stage must upgrade glibc packages');
  assert.match(upgrade, /apt-get update\s.*apt-get install\b[^&]*--only-upgrade\s+libc6\s+libc-bin\b/);
  assert.doesNotMatch(upgrade, /\blibc(?:6|-bin)=/, 'glibc must not be pinned to a version');
});

test('the dev stage is the product stage plus a C compiler and bubblewrap', () => {
  const dev = stages(dockerfile).find(stage => stage.name === 'dev');
  assert.ok(dev, 'Dockerfile must define a dev stage');
  assert.equal(dev.base, 'product');
  const install = dev.body.find(line => line.startsWith('RUN apt-get'));
  assert.ok(install, 'dev stage must install packages with apt-get');
  for (const name of ['bubblewrap', 'gcc', 'libc6-dev']) assert.match(install, new RegExp(`\\s${name}\\s`));
  assert.equal(dev.body.at(-1), 'USER zylos', 'dev stage must drop back to the zylos user');
});

test('the product and dev stages exclude Claude Code and Codex', () => {
  const imageStages = stages(dockerfile);
  for (const name of ['product', 'dev']) {
    const stage = imageStages.find(stage => stage.name === name);
    assert.ok(stage, `Dockerfile must define a ${name} stage`);
    const body = stage.body.join('\n');
    assert.doesNotMatch(body, /@anthropic-ai\/claude-code\b/, `${name} must exclude Claude Code`);
    assert.doesNotMatch(body, /@openai\/codex\b/, `${name} must exclude Codex`);
  }
});

test('a plain build produces the product image', () => {
  const last = stages(dockerfile).at(-1);
  assert.equal(last.base, 'product');
  assert.equal(last.name, undefined);
  assert.deepEqual(last.body, []);
});
