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
  return { media, route, receive };
}

const body = '<current-message>Attachment</current-message>';
const rejection = "---- attachment rejected: not a file in the component's media directory";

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

test('replaces rejected links, directories, traversal, missing files and foreign component paths', async t => {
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
    const output = await receive(content);
    assert.equal(output, body + ' ' + rejection, file);
    assert.ok(!output.includes(file), file);
  }
});

test('rewrites accepted attachments and marks rejected attachments in order with surrounding whitespace', async t => {
  const { media, receive } = fixture(t);
  const content = body + '\t ---- file: /zylos/data/media/a.png  \r\n\t---- image: /zylos/data/media/missing.png \t\r\n';
  const expected = body + '\t ---- file: ' + path.join(media, 'a.png') + '  \r\n\t' + rejection + ' \t\r\n';
  assert.equal(await receive(content), expected);
});

test('replaces attachment paths containing a newline with the rejection marker', async t => {
  const { media, receive } = fixture(t);
  writeFileSync(path.join(media, 'line\nbreak.png'), 'attachment');
  for (const file of ['line\nbreak.png', 'line&#10;break.png']) {
    const content = body + ' ---- image: /zylos/data/media/' + file + '  ';
    assert.equal(await receive(content), body + ' ' + rejection + '  ');
  }
});

test('forwards a --content-stdin body from the request as --content after rewriting attachments', async t => {
  const { media, route } = fixture(t);
  const content = body + ' ---- file: /zylos/data/media/a.png\n';
  const request = await route({
    component: 'lark',
    data: { args: ['--channel', 'lark', '--endpoint', 'example', '--content-stdin', '--json'], content },
    admit: async () => {},
    deny: assert.fail,
  });
  const { args, endpoint } = JSON.parse(request.input);
  assert.equal(endpoint, 'example');
  assert.deepEqual(args, ['--channel', 'lark', '--content', body + ' ---- file: ' + path.join(media, 'a.png') + '\n',
    '--priority', '3', '--endpoint', 'example', '--json']);
});

test('rejects --content-stdin without a body or combined with --content before admission', async t => {
  const { route } = fixture(t);
  const args = ['--channel', 'lark', '--endpoint', 'example', '--content-stdin'];
  for (const data of [
    { args },
    { args, content: '' },
    { args, content: ['body'] },
    { args: [...args, '--content', 'argv body'], content: 'stdin body' },
  ]) {
    await assert.rejects(route({ component: 'lark', data, admit: assert.fail, deny: assert.fail }),
      { status: 400, code: 'INVALID_ARGS' }, JSON.stringify(data));
  }
});
