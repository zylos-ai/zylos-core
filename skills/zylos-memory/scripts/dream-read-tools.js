import fs from 'node:fs';
import path from 'node:path';
import { resolveAllowedMemoryPath } from './self-write.js';
import { CORRECTIONS_PATH } from './dream-corrections.js';

const string = { type: 'string' };
const positive = { type: 'integer', minimum: 1 };
const tool = (name, description, properties, required) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
});

export const DREAM_READ_TOOLS = [
  tool('read_memory', 'Read up to 200 numbered lines from a file in the memory directory.', {
    path: string, start_line: positive, lines: positive,
  }, ['path']),
  tool('grep_memory', 'Find a literal phrase in memory files and return up to 100 matching lines with paths and line numbers. A cut result says so and starts with the match count of every matching file.', {
    query: string, path: string,
  }, ['query']),
  tool('glob_memory', 'List up to 100 memory files matching a path glob such as reference/**/*.md. A cut result says so.', {
    pattern: string,
  }, ['pattern']),
];

const allowed = relative => relative === '' || (relative !== CORRECTIONS_PATH &&
  relative.split('/').every(part => part && !part.startsWith('.')));
const maxMatches = 100;
const maxLine = 4000;

export function readDreamTool(root, name, input) {
  const resolve = requested => resolveAllowedMemoryPath({ root, path: requested, allowed }).target;
  const base = resolve('.');
  const relative = target => path.relative(base, target).split(path.sep).join('/');
  function* files(target) {
    if (fs.statSync(target).isFile()) { yield target; return; }
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const child = path.join(target, entry.name);
      if (!allowed(relative(child))) continue;
      if (entry.isFile()) yield child;
      else if (entry.isDirectory()) yield* files(child);
    }
  }
  const numbered = (lines, index) => `${index + 1}: ${lines[index].slice(0, maxLine)}`;
  if (name === 'read_memory') {
    const { path: requested, start_line: start = 1, lines: count = 100 } = input;
    if (![start, count].every(value => Number.isSafeInteger(value) && value > 0)) throw new Error('Invalid line range');
    const target = resolve(requested);
    if (!fs.statSync(target).isFile()) throw new Error('Expected a regular memory file');
    const lines = fs.readFileSync(target, 'utf8').split(/\r?\n/);
    return lines.slice(start - 1, start - 1 + Math.min(count, 200)).map((_, i) => numbered(lines, start - 1 + i)).join('\n');
  }
  if (name === 'glob_memory' && typeof input.pattern !== 'string') throw new Error('A glob pattern is required');
  if (name === 'grep_memory' && (typeof input.query !== 'string' || !input.query)) throw new Error('A search phrase is required');
  const results = [];
  const counts = new Map();
  let total = 0;
  for (const target of files(name === 'glob_memory' ? base : resolve(input.path ?? '.'))) {
    if (name === 'glob_memory') {
      if (!path.matchesGlob(relative(target), input.pattern)) continue;
      if (++total > maxMatches) break;
      results.push(relative(target));
    } else {
      const lines = fs.readFileSync(target, 'utf8').split(/\r?\n/);
      for (let index = 0; index < lines.length; index++) {
        if (!lines[index].toLowerCase().includes(input.query.toLowerCase())) continue;
        counts.set(relative(target), (counts.get(relative(target)) ?? 0) + 1);
        if (++total <= maxMatches) results.push(`${relative(target)}:${numbered(lines, index)}`);
      }
    }
  }
  if (total > maxMatches && name === 'glob_memory') results.push(`[stopped at ${maxMatches} files; narrow the pattern]`);
  else if (total > maxMatches) {
    // Name every matching file first, so one with many matches cannot hide the others.
    results.unshift(`[${total} matches in ${counts.size} files; matches per file:]`,
      ...[...counts].map(([file, count]) => `${file} (${count})`));
    results.push(`[stopped at ${maxMatches} matches; narrow the query or path]`);
  }
  return results.join('\n');
}
