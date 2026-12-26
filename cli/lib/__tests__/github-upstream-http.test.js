import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { githubRequestSync, githubRequestAsync } from '../github-http.js';
import { githubUrl } from '../upstreams.js';
import { downloadArchive } from '../download.js';
import { downloadCaddy } from '../../commands/init.js';
import { CADDY_BIN } from '../config.js';

function fixture(t, routes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'github-upstream-test-'));
  const oldPath = process.env.PATH;
  const log = path.join(dir, 'requests');
  fs.writeFileSync(path.join(dir, 'routes.json'), JSON.stringify(routes));
  fs.writeFileSync(path.join(dir, 'curl'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const url = args.at(-1);
const input = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({url,args,input})+'\\n');
const response = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(dir, 'routes.json'))}, 'utf8'))[url];
if (!response) { console.error('UNEXPECTED NETWORK '+url); process.exit(2); }
if (response.delayMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, response.delayMs);
if (response.exit) { console.error(response.stderr); process.exit(response.exit); }
const status = response.status || 200;
if (args.includes('-D')) fs.writeFileSync(args[args.indexOf('-D')+1], 'HTTP/1.1 '+status+' Result\\r\\n'+(response.location ? 'Location: '+response.location+'\\r\\n' : '')+'\\r\\n');
if (status >= 400) { console.error('curl: (22) The requested URL returned error: '+status); process.exit(22); }
if (response.file) fs.copyFileSync(response.file, args[args.indexOf('-o')+1]);
else if (args.includes('-o')) fs.writeFileSync(args[args.indexOf('-o')+1], response.body || '');
else process.stdout.write(response.body || '');
`, { mode: 0o755 });
  process.env.PATH = dir + path.delimiter + oldPath;
  t.after(() => { process.env.PATH = oldPath; fs.rmSync(dir, { recursive: true, force: true }); });
  return () => fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
}

for (const [name, request] of [['sync', githubRequestSync], ['async', githubRequestAsync]]) {
  test(`${name}: custom auth requires local flag and exact allowed host`, async t => {
    const calls = fixture(t, { 'https://mirror.test/prefix/file': { body: 'ok' } });
    for (const trust of [undefined, { forwardGitHubToken: true, allowedHosts: [] },
      { forwardGitHubToken: false, allowedHosts: ['mirror.test'] },
      { forwardGitHubToken: true, allowedHosts: ['test'] }]) {
      assert.equal(await request('https://mirror.test/prefix/file', { token: 'secret', snapshot: { trust } }), 'ok');
    }
    assert(calls().every(call => !call.input.includes('secret') && !call.args.join(' ').includes('secret')));
    await request('https://mirror.test/prefix/file', {
      token: 'secret', snapshot: { trust: { forwardGitHubToken: true, allowedHosts: ['mirror.test'] } },
    });
    assert.match(calls().at(-1).input, /Authorization: Bearer secret/);
    assert(!calls().at(-1).args.join(' ').includes('secret'));
  });

  test(`${name}: redirects recheck each host and retain path/query`, async t => {
    const calls = fixture(t, {
      'https://mirror.test/prefix/start': { status: 302, location: '../next?q=1' },
      'https://mirror.test/next?q=1': { status: 307, location: 'https://untrusted.test/asset' },
      'https://untrusted.test/asset': { body: 'asset' },
    });
    assert.equal(await request('https://mirror.test/prefix/start', {
      token: 'secret', snapshot: { trust: { forwardGitHubToken: true, allowedHosts: ['mirror.test'] } },
    }), 'asset');
    assert.equal(calls().length, 3);
    assert.match(calls()[0].input, /secret/);
    assert.match(calls()[1].input, /secret/);
    assert.equal(calls()[2].input, '');
    assert(calls().every(call => call.args[0] === '-q' && !call.args.includes('-fsSL')));
  });

  test(`${name}: only tokenless 404s through a custom route get the private-repository diagnosis`, async t => {
    const mirror = 'https://mirror.test/file';
    const direct = 'https://api.github.com/file';
    const unavailable = 'https://mirror.test/unavailable';
    fixture(t, { [mirror]: { status: 404 }, [direct]: { status: 404 }, [unavailable]: { status: 503 } });
    const options = {
      token: 'secret',
      snapshot: { selectedBy: 'cli', trust: { forwardGitHubToken: true, allowedHosts: ['mirror.test'] } },
    };
    const invoke = (url, options) => async () => request(url, options);
    await assert.rejects(invoke(mirror, { token: 'secret', snapshot: { selectedBy: 'cli' } }), {
      code: 'upstream_private_repo_unreachable',
    });
    const generic = err => err.code !== 'upstream_private_repo_unreachable' && /returned error/.test(err.message);
    await assert.rejects(invoke(mirror, options), generic);
    await assert.rejects(invoke(direct), generic);
    await assert.rejects(invoke(unavailable), generic);
  });

  test(`${name}: public requests never acquire token; plaintext never receives token`, async t => {
    const calls = fixture(t, {
      'https://mirror.test/file': { body: 'ok' }, 'http://127.0.0.1:1234/file': { body: 'local' },
    });
    const snapshot = { allowHttp: true, trust: { forwardGitHubToken: true, allowedHosts: ['mirror.test', '127.0.0.1:1234'] } };
    await request('https://mirror.test/file', { snapshot });
    await request('http://127.0.0.1:1234/file', { token: 'secret', snapshot });
    assert(calls().every(call => call.input === ''));
  });

}

test('real custom-route curl ignores curlrc auto-follow and injected authorization', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'github-curlrc-'));
  const original = process.env.CURL_HOME;
  process.env.CURL_HOME = dir;
  fs.writeFileSync(path.join(dir, '.curlrc'), 'location\nheader = "Authorization: Bearer curlrc-secret"\n');
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization });
    if (req.url === '/start') {
      res.writeHead(302, { Location: `http://user:pass@127.0.0.1:${server.address().port}/final` });
      res.end();
    } else res.end('followed');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    if (original === undefined) delete process.env.CURL_HOME; else process.env.CURL_HOME = original;
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}/start`;
  // Positive control proves this curlrc actually enables bypass on ordinary curl.
  assert.equal((await promisify(execFile)('curl', ['-fsS', url], { timeout: 5000 })).stdout, 'followed');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].authorization, 'Bearer curlrc-secret');
  requests.length = 0;
  await assert.rejects(githubRequestAsync(url, { snapshot: { allowHttp: true } }), /Unsafe GitHub upstream redirect/);
  assert.deepEqual(requests, [{ url: '/start', authorization: undefined }]);
});

function outputPath(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'github-download-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'asset');
}

async function serveDownloads(t) {
  const worker = new Worker(new URL('./fixtures/github-download-server.js', import.meta.url));
  t.after(() => worker.terminate());
  const origin = await new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  return origin;
}

function createArchive(t, entry) {
  const archive = outputPath(t);
  const dir = path.dirname(archive);
  const file = path.join(dir, entry);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'fixture');
  return promisify(execFile)('tar', ['-czf', archive, '-C', dir, entry]).then(() => archive);
}

for (const [mode, request] of [['sync', githubRequestSync], ['async', githubRequestAsync]]) {
  test(`${mode}: download uses default curl settings`, async t => {
    const url = 'https://mirror.test/asset';
    const calls = fixture(t, { [url]: { body: 'ok' } });
    const snapshot = {};
    await request(url, { output: outputPath(t), snapshot });
    const [download] = calls();
    for (const [flag, value] of [['--speed-limit', '1024'], ['--speed-time', '60'], ['--connect-timeout', '30']]) {
      assert(download.args.includes(flag), flag);
      assert.equal(download.args[download.args.indexOf(flag) + 1], value);
    }
    assert(download.args.includes('--max-time'));
    const seconds = Number(download.args[download.args.indexOf('--max-time') + 1]);
    assert(seconds > 1799 && seconds <= 1800, `unexpected default budget: ${seconds}`);
  });

  test(`${mode}: download timeout messages discard curl details`, async t => {
    const cases = [
      ['Operation too slow. Less than 1024 bytes/sec transferred the last 60 seconds',
        'GitHub download stalled: transfer rate stayed below 1 KiB/s for 60 seconds'],
      ['Connection timed out after 30000 milliseconds', 'Could not connect to GitHub within 30 seconds'],
      ['Unclassified timeout', 'GitHub download timed out'],
    ];
    const routes = Object.fromEntries(cases.map(([diagnostic], i) => [
      `https://mirror.test/asset?private=${i}`,
      { exit: 28, stderr: `curl: (28) ${diagnostic} (private mirror URL)` },
    ]));
    fixture(t, routes);
    const output = outputPath(t);
    for (const [i, url] of Object.keys(routes).entries()) {
      await assert.rejects(async () => request(url, { output, snapshot: {} }), err => {
        assert.equal(err.message, cases[i][1]);
        assert(!err.stderr && !err.cause);
        return true;
      });
    }
  });

  for (const [name, route] of [['waiting for headers', '/headers'], ['after a partial body', '/partial']]) {
    test(`${mode}: low-speed timeout ${name}`, async t => {
      const origin = await serveDownloads(t);
      await assert.rejects(async () => request(origin + route, {
        output: outputPath(t), snapshot: { allowHttp: true },
        timeout: 2600, // Watchdog for the old implementation, which lacks download timeouts.
        downloadTimeouts: { speedTime: 1, totalMs: 4000 },
      }), {
        message: 'GitHub download stalled: transfer rate stayed below 1 KiB/s for 60 seconds',
      });
    });
  }

  for (const [name, route] of [['steady transfer', '/steady'], ['redirect chain', '/redirect/0']]) {
    test(`${mode}: total download budget covers ${name}`, async t => {
      const origin = await serveDownloads(t);
      await assert.rejects(async () => request(origin + route, {
        output: outputPath(t), snapshot: { allowHttp: true },
        timeout: 2600, // Watchdog for the old implementation, which lacks download timeouts.
        downloadTimeouts: { speedTime: 3, totalMs: 1500 },
      }), {
        message: 'GitHub download did not finish within 30 minutes',
      });
    });
  }

  test(`${mode}: expired download budget prevents the next redirect request`, async t => {
    const url = 'https://mirror.test/slow-hop';
    const next = 'https://mirror.test/next';
    const calls = fixture(t, {
      [url]: { status: 302, location: next, delayMs: 400 },
      [next]: { body: 'asset' },
    });

    await assert.rejects(async () => request(url, {
      output: outputPath(t), snapshot: {},
      downloadTimeouts: { totalMs: 200, processGraceMs: 5000 },
    }), { message: 'GitHub download did not finish within 30 minutes' });
    assert.equal(calls().length, 1);
  });

  test(`${mode}: process timeout reports the download deadline`, async t => {
    const url = 'https://mirror.test/unresponsive-curl';
    const delayMs = 60000;
    fixture(t, { [url]: { delayMs } });
    const output = outputPath(t);
    const start = performance.now();

    await assert.rejects(async () => request(url, {
      output, snapshot: {},
      downloadTimeouts: { totalMs: 200, processGraceMs: 100 },
    }), err => {
      assert.equal(err.message, 'GitHub download did not finish within 30 minutes');
      assert.equal(err.stderr, undefined);
      assert.equal(err.cause, undefined);
      return true;
    });
    assert(performance.now() - start < 5000);
  });

  test(`${mode}: API requests keep the explicit process timeout and omit download flags`, async t => {
    const origin = await serveDownloads(t);
    const start = performance.now();
    await assert.rejects(async () => request(origin + '/headers', {
      snapshot: { allowHttp: true }, timeout: 250,
    }), err => err.code === 'ETIMEDOUT' || (err.killed && err.signal === 'SIGTERM'));
    assert(performance.now() - start < 2000);
    const url = 'https://mirror.test/api';
    const calls = fixture(t, { [url]: { body: 'ok' } });
    assert.equal(await request(url, { timeout: 15000, snapshot: {} }), 'ok');
    for (const flag of ['--speed-limit', '--speed-time', '--connect-timeout', '--max-time', '-o']) {
      assert(!calls()[0].args.includes(flag), flag);
    }
  });

  test(`${mode}: steady download completes past the previous process timeout`, async t => {
    const origin = await serveDownloads(t);
    const output = outputPath(t);
    await request(origin + '/complete', {
      output, snapshot: { allowHttp: true },
      timeout: 400, // The old process timeout cuts off this otherwise healthy transfer.
      downloadTimeouts: { speedTime: 1, totalMs: 4000 },
    });
    assert.deepEqual(fs.readFileSync(output), Buffer.alloc(8192, 97));
  });

  test(`${mode}: 403 and 429 download errors retain curl HTTP status`, async t => {
    const codes = [403, 429];
    fixture(t, Object.fromEntries(codes.map(status => [`https://mirror.test/${status}`, { status }])));
    const output = outputPath(t);
    for (const status of codes) {
      await assert.rejects(async () => request(`https://mirror.test/${status}`, { output, snapshot: {} }),
        new RegExp(`returned error: ${status}`));
    }
  });
}

test('archive download falls back to authenticated tarball after public failure', async t => {
  const originalToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'fixture-token';
  t.after(() => {
    if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = originalToken;
  });
  const archive = await createArchive(t, 'repo-v1.0.0/fixture.txt');
  const publicUrl = githubUrl('archive', 'org/repo', { ref: 'v1.0.0', refType: 'tag' });
  const authUrl = githubUrl('tarball', 'org/repo', { ref: 'v1.0.0' });
  const calls = fixture(t, { [publicUrl]: { status: 404 }, [authUrl]: { file: archive } });
  const dest = outputPath(t);
  const result = downloadArchive('org/repo', '1.0.0', dest);
  assert.equal(result.success, true, result.error);
  assert.deepEqual(calls().map(({ url, input }) => [url, input.trim()]), [
    [publicUrl, ''], [authUrl, 'Authorization: Bearer fixture-token'],
  ]);
  assert.equal(fs.readFileSync(path.join(dest, 'fixture.txt'), 'utf8'), 'fixture');
});

test('init installs Caddy from the selected release asset', async t => {
  const archive = await createArchive(t, 'caddy');
  const api = githubUrl('releaseLatest', 'caddyserver/caddy');
  const platform = process.platform === 'darwin' ? 'mac' : 'linux';
  const arch = { x64: 'amd64', arm64: 'arm64', arm: 'armv7' }[process.arch] || 'amd64';
  const asset = githubUrl('releaseAsset', 'caddyserver/caddy', {
    ref: 'v2.11.9', asset: `caddy_2.11.9_${platform}_${arch}.tar.gz`,
  });
  const calls = fixture(t, { [api]: { body: '{"tag_name":"v2.11.9"}' }, [asset]: { file: archive } });
  assert.equal(fs.existsSync(CADDY_BIN), false, 'Caddy fixture destination must be empty');
  t.after(() => fs.rmSync(CADDY_BIN, { force: true }));
  assert.equal(downloadCaddy(), true);
  assert.equal(fs.readFileSync(CADDY_BIN, 'utf8'), 'fixture');
  assert.deepEqual(calls().map(({ url }) => url), [api, asset]);
  assert(!calls()[0].args.includes('--max-time'));
});
