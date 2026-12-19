import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { c4HostRoutes } from '../cli/lib/sandbox/c4-host-routes.js';

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'zylos-inbound-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const media = path.join(root, 'components/lark/media');
  mkdirSync(media, { recursive: true });
  writeFileSync(path.join(media, 'a.png'), 'attachment');
  writeFileSync(path.join(media, 'a & b.png'), 'attachment');
  const external = path.join(root, 'external');
  mkdirSync(external);
  writeFileSync(path.join(external, 'outside.png'), 'outside media');
  symlinkSync(path.join(external, 'outside.png'), path.join(media, 'link.png'));
  symlinkSync(path.join(media, 'a.png'), path.join(media, 'local-link.png'));
  symlinkSync(external, path.join(media, 'alias'));
  writeFileSync(path.join(media, 'hard.png'), 'attachment');
  linkSync(path.join(media, 'hard.png'), path.join(media, 'hard-copy.png'));
  mkdirSync(path.join(media, 'directory'));
  const route = c4HostRoutes(root).get('/c4/receive');
  async function receive(content) {
    const request = await route({
      component: 'lark',
      data: { args: ['--channel', 'lark', '--endpoint', 'example', '--content', content, '--json'] },
      admit: async (grant, action) => {
        assert.deepEqual(grant, { source: 'inbound', key: 'receive' });
        assert.equal(action, 'c4.receive');
      },
      deny: assert.fail,
    });
    const { args, endpoint } = JSON.parse(request.input);
    assert.equal(endpoint, 'example');
    assert.deepEqual(args.slice(4), ['--priority', '3', '--endpoint', 'example', '--json']);
    return args[3];
  }
  return { media, receive };
}

const body = '<current-message>Attachment</current-message>';

test('rewrites multiple inbound file and image segments using both sandbox paths and XML escaping', async t => {
  const { media, receive } = fixture(t);
  const content = body + ' ---- file: /zylos/components/lark/media/a.png\n ---- image: /zylos/data/media/a &amp; b.png  ';
  const expected = body + ' ---- file: ' + path.join(media, 'a.png') +
    '\n ---- image: ' + path.join(media, 'a &amp; b.png') + '  ';
  assert.equal(await receive(content), expected);
});

test('preserves attachment-like text in message bodies and envelopes without a closing tag', async t => {
  const { media, receive } = fixture(t);
  const marker = ' ---- file: /zylos/components/lark/media/a.png';
  const message = '<current-message>' + marker + '</current-message>';
  assert.equal(await receive(message + marker), message + ' ---- file: ' + path.join(media, 'a.png'));
  assert.equal(await receive(message + '<current-message>' + marker + '</current-message>'),
    message + '<current-message>' + marker + '</current-message>');
  assert.equal(await receive('Raw message' + marker), 'Raw message' + marker);
});

test('passes through links, directories, traversal, missing files and foreign component paths', async t => {
  const { receive } = fixture(t);
  const invalidPaths = [
    '/zylos/data/media/link.png',
    '/zylos/data/media/local-link.png',
    '/zylos/data/media/alias/outside.png',
    '/zylos/data/media/hard.png',
    '/zylos/data/media/directory',
    '/zylos/data/media/../media/a.png',
    '/zylos/data/media/&#46;&#46;/media/a.png',
    '/zylos/data/media/missing.png',
    '/zylos/components/feishu/media/a.png',
    '/tmp/a.png',
  ];
  for (const file of invalidPaths) {
    const content = body + ' ---- file: ' + file;
    assert.equal(await receive(content), content, file);
  }
});
