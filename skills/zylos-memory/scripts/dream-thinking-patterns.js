import fs from 'node:fs';
import { resolveAllowedMemoryPath } from './self-write.js';

export function thinkingPatternsPath(owner) {
  if (owner === 'the owner') return null;
  const id = owner.toLowerCase().replace(/\s+/g, '-');
  return /^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u.test(id) ? `users/${id}/thinking-patterns.md` : null;
}

export function readThinkingPatterns(root, relative) {
  const entries = new Map();
  if (!relative) return { entries, lineCount: 0 };
  const target = resolveAllowedMemoryPath({ root, path: relative, allowed: candidate => candidate === relative }).target;
  let text;
  try { text = fs.readFileSync(target, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return { entries, lineCount: 0 }; throw error; }
  let entry;
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const heading = /^## (\d+)\.\s+(.+)$/.exec(line);
    if (heading) {
      entry = { title: line.slice(3), line: index + 1, reinforced: 0 };
      entries.set(heading[1], entry);
    } else if (/^#{1,2}\s/.test(line)) {
      entry = undefined;
    } else if (entry && /^\*\*Reinforced \(\d{4}-\d{2}-\d{2}\)\*\*:/.test(line)) {
      entry.reinforced++;
    }
  }
  return { entries, lineCount: lines.length };
}

export function thinkingPatternsSummary(before, after) {
  const added = [];
  const reinforced = [];
  for (const [number, entry] of after) {
    if (!before.has(number)) added.push(entry.title);
    else if (entry.reinforced > before.get(number).reinforced) reinforced.push(entry.title);
  }
  const changes = [...added.map(title => `Added: ${title}`), ...reinforced.map(title => `Reinforced: ${title}`)];
  return changes.length ? ['记忆做梦更新了你的思维模式。', 'Memory dreaming updated your thinking patterns.', ...changes].join('\n') : null;
}
