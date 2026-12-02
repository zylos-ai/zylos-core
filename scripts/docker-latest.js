import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const number = '(?:0|[1-9][0-9]*)';
const identifier = `(?:${number}|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)`;
const versionTag = new RegExp(`^v(${number})\\.(${number})\\.(${number})` +
  `(?:-(${identifier}(?:\\.${identifier})*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`);

function parseTag(tag) {
  if (typeof tag !== 'string') return null;
  const match = versionTag.exec(tag);
  if (!match || match[0] !== tag) return null;
  return { parts: match.slice(1, 4).map(BigInt), prerelease: match[4] !== undefined };
}

function comparePrecedence(left, right) {
  // Build metadata does not affect precedence.
  for (let i = 0; i < 3; i++) {
    if (left.parts[i] !== right.parts[i]) return left.parts[i] > right.parts[i] ? 1 : -1;
  }
  return 0;
}

export function isLatestStableTag(currentTag, tags) {
  const current = parseTag(currentTag);
  if (!current || current.prerelease || !Array.isArray(tags) || !tags.includes(currentTag)) return false;
  return !tags.some(tag => {
    const candidate = parseTag(tag);
    return candidate && !candidate.prerelease && comparePrecedence(candidate, current) > 0;
  });
}

export function shouldPublishDockerImage(ref, cwd = process.cwd()) {
  if (!ref?.startsWith('refs/tags/')) return false;
  const currentTag = ref.slice('refs/tags/'.length);
  const git = args => execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000,
  });
  const output = git(['for-each-ref', '--format=%(refname:strip=2)', 'refs/tags']);
  const tags = output.split(/\r?\n/).filter(Boolean);
  if (!isLatestStableTag(currentTag, tags)) return false;

  const current = parseTag(currentTag);
  let previous;
  for (const tag of tags) {
    const version = parseTag(tag);
    if (!version || version.prerelease || comparePrecedence(version, current) >= 0) continue;
    if (!previous || comparePrecedence(version, previous.version) > 0) previous = { tag, version };
  }
  // The first stable tag publishes the baseline image.
  if (!previous) return true;
  const changed = git(['diff', '--name-only', `refs/tags/${previous.tag}`, ref, '--',
    'Dockerfile', 'docker/start.sh', 'scripts/install.sh']);
  return changed.length > 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `publish=${shouldPublishDockerImage(process.env.GITHUB_REF)}\n`);
}
