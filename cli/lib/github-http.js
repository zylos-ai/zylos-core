/** GitHub transport. Custom routes check local credential consent at every hop. */
import fs from 'node:fs';
import { removeOwnedTree } from '../../skills/comm-bridge/scripts/remove-owned-tree.js';
import { getUpstreamSnapshot } from './upstreams.js';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execFile } from 'node:child_process';

const OFFICIAL_ORIGINS = new Set([
  'https://api.github.com', 'https://raw.githubusercontent.com', 'https://github.com',
]);

const DOWNLOAD_TIMEOUTS = Object.freeze({
  speedLimit: 1024,
  speedTime: 60,
  connectTime: 30,
  totalMs: 30 * 60 * 1000,
  processGraceMs: 5000,
});

function duration(count, unit = 'second') {
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

function downloadDeadlineError(totalMs) {
  const budget = totalMs % 60000 === 0 ? duration(totalMs / 60000, 'minute') : duration(totalMs / 1000);
  return new Error(`GitHub download did not finish within ${budget}`);
}

function normalizeDownloadTimeout(error, deadline, limits) {
  const curlTimedOut = (error.status ?? error.code) === 28;
  const processTimedOut = error.code === 'ETIMEDOUT' || (error.killed && error.signal === 'SIGTERM');
  if (!curlTimedOut && !processTimedOut) return error;
  if (performance.now() >= deadline) return downloadDeadlineError(limits.totalMs);

  if (curlTimedOut) {
    const diagnostic = error.stderr?.toString() ?? '';
    if (/^curl: \(28\) Operation too slow\./im.test(diagnostic)) {
      const rate = limits.speedLimit === 1024 ? '1 KiB/s' : `${limits.speedLimit} bytes/s`;
      return new Error(`GitHub download stalled: transfer rate stayed below ${rate} for ${duration(limits.speedTime)}`);
    }
    if (/^curl: \(28\) (?:Connection time-out|(?:Connection|Resolving|Failed to connect[^\r\n]*) timed out)/im.test(diagnostic)) {
      return new Error(`Could not connect to GitHub within ${duration(limits.connectTime)}`);
    }
  }
  return new Error('GitHub download timed out');
}

export const UPSTREAM_PRIVATE_REPO_UNREACHABLE = 'upstream_private_repo_unreachable';

export class UpstreamPrivateRepoError extends Error {
  code = UPSTREAM_PRIVATE_REPO_UNREACHABLE;

  constructor(url, initialUrl, snapshot) {
    const selectedBy = {
      cli: '--upstream-config',
      environment: 'ZYLOS_UPSTREAM_CONFIG',
      saved: 'the saved upstream set selection',
    }[snapshot?.selectedBy];
    const origin = new URL(initialUrl).origin;
    const responder = new URL(url).origin;
    const route = responder === origin ? origin : `${origin} (redirected to ${responder})`;
    const selection = selectedBy ? `, selected by ${selectedBy}` : '';
    super(`GitHub upstream ${route}${selection} returned HTTP 404 without a GitHub token. `
      + 'Private repositories cannot be accessed through this upstream without host credentials. '
      + 'The requested resource may also be missing. If this host can reach GitHub directly, retry with '
      + '--upstream-config direct.');
  }
}

export function canForwardGitHubToken(url, snapshot) {
  const target = new URL(url);
  return target.protocol === 'https:' && !target.username && !target.password
    && snapshot?.trust?.forwardGitHubToken === true
    && snapshot.trust.allowedHosts?.includes(target.host) === true;
}

function validateRedirect(url, allowHttp = false) {
  const target = new URL(url);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
  if (target.username || target.password || (target.protocol !== 'https:'
      && !(allowHttp && target.protocol === 'http:' && local))) {
    throw new Error('Unsafe GitHub upstream redirect');
  }
  return target.href;
}

function* request(url, {
  token, headers = [], output, timeout = 10000, snapshot = getUpstreamSnapshot(), downloadTimeouts,
} = {}) {
  const limits = output ? { ...DOWNLOAD_TIMEOUTS, ...downloadTimeouts } : null;
  const deadline = limits ? performance.now() + limits.totalMs : null;
  const initialUrl = url;
  const direct = OFFICIAL_ORIGINS.has(new URL(url).origin);
  const temp = direct ? null : fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zylos-github-http-'));
  try {
    for (let hop = 0; hop <= 10; hop++) {
      if (limits && performance.now() >= deadline) throw downloadDeadlineError(limits.totalMs);
      if (!direct) url = validateRedirect(url, snapshot?.allowHttp);
      const sendToken = token && (direct || canForwardGitHubToken(url, snapshot));
      const lines = [...(sendToken ? [`Authorization: Bearer ${token}`] : []), ...headers];
      if (lines.some(line => /[\r\n]/.test(line))) throw new Error('Invalid GitHub request header');
      // Custom routes must retain manual redirect and credential control.
      const args = direct ? ['-fsSL'] : ['-q', '-fsS'];
      if (lines.length) args.push('-H', '@-');
      if (output) args.push('-o', output);
      const headerPath = temp && path.join(temp, 'headers');
      if (headerPath) args.push('-D', headerPath);
      let processTimeout = timeout;
      if (limits) {
        const remainingMs = Math.ceil(deadline - performance.now());
        if (remainingMs <= 0) throw downloadDeadlineError(limits.totalMs);
        args.push(
          '--speed-limit', String(limits.speedLimit),
          '--speed-time', String(limits.speedTime),
          '--connect-timeout', String(limits.connectTime),
          '--max-time', String(remainingMs / 1000),
        );
        processTimeout = remainingMs + limits.processGraceMs;
      }
      args.push(url);
      const { stdout, error } = yield {
        args,
        options: {
          encoding: 'utf8', timeout: processTimeout, stdio: ['pipe', 'pipe', 'pipe'],
          ...(lines.length ? { input: lines.join('\n') + '\n' } : {}),
        },
      };
      if (limits && error) {
        const failure = normalizeDownloadTimeout(error, deadline, limits);
        if (failure !== error) throw failure;
      }
      if (direct) {
        if (error) throw error;
        return stdout;
      }
      // Preserve transport errors. Curl exit 22 means it received an HTTP error.
      if (error && ((error.status ?? error.code) !== 22 || !fs.existsSync(headerPath))) throw error;
      // curl can prepend proxy CONNECT/interim headers. Inspect the final block.
      const blocks = fs.readFileSync(headerPath, 'utf8').trim().split(/\r?\n\r?\n/);
      const block = blocks.at(-1);
      const status = Number(block.match(/^HTTP\/\S+\s+(\d+)/)?.[1]);
      if (error) {
        if (status === 404 && !sendToken) throw new UpstreamPrivateRepoError(url, initialUrl, snapshot);
        throw error;
      }
      if (!status) throw new Error('Invalid GitHub upstream HTTP response');
      if (![301, 302, 303, 307, 308].includes(status)) return stdout;
      const location = block.match(/^location:\s*(.+)$/im)?.[1]?.trim();
      if (!location) throw new Error('GitHub upstream redirect has no Location');
      if (hop === 10) throw new Error('Too many GitHub upstream redirects');
      url = validateRedirect(new URL(location, url).href, snapshot?.allowHttp);
    }
  } finally {
    if (temp) removeOwnedTree(path.dirname(temp), temp);
  }
}

export function githubRequestSync(url, options) {
  const operation = request(url, options);
  try {
    let step = operation.next();
    while (!step.done) {
      const { args, options: execOptions } = step.value;
      let result;
      try {
        result = { stdout: execFileSync('curl', args, execOptions) };
      } catch (error) {
        result = { error };
      }
      step = operation.next(result);
    }
    return step.value;
  } finally { operation.return(); }
}

export async function githubRequestAsync(url, options) {
  const operation = request(url, options);
  try {
    let step = operation.next();
    while (!step.done) {
      const { args, options: { input, ...execOptions } } = step.value;
      const result = await new Promise(resolve => {
        const child = execFile('curl', args, execOptions, (err, stdout, stderr) => {
          if (err) { err.stdout = stdout; err.stderr = stderr; }
          resolve({ stdout, error: err });
        });
        child.stdin.on('error', () => {}); // early curl exit is reported by callback
        child.stdin.end(input);
      });
      step = operation.next(result);
    }
    return step.value;
  } finally { operation.return(); }
}
