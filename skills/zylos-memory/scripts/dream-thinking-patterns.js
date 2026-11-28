import fs from 'node:fs';
import { resolveAllowedMemoryPath } from './self-write.js';

const reinforcedHeading = /^\*\*Reinforced \(\d{4}-\d{2}-\d{2}\)\*\*: /;
const reinforcementLabel = /^reinforc(?:ed|ement|ing)(?:\s+(?:events?|evidence|notes?|examples?|records?))?(?:\*{1,2})?\s*(?:[(:—–-]|$)/i;
const relatedLabel = /^related patterns(?:\*{1,2})?(?:\s*:\s*(?:\*{1,2})?\s*(.*)|\s*)$/i;
const relatedVerb = /^(?:connects? to|see(?: also)?|extends?|inverse of|relat(?:es|ed) to|supports?|reinforces?|contrasts? with|complements?|builds? on|depends? on|opposite of)\b/i;
const issueReference = /\b(?:issues?|prs?|pull requests?|tickets?)\s+#\d+\b/gi;
const stripMarker = line => line.trim().replace(/^(?:(?:[-*+>]|#{1,6}|\d+\.)\s+)+/, '').replace(/^\*{1,2}/, '');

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
  let entry, related = false;
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const heading = /^## (\d+)\.\s+(.+)$/.exec(line);
    if (heading) {
      entry = { title: line.slice(3), line: index + 1, reinforced: 0, malformed: 0, related: [] };
      entries.set(heading[1], entry);
      related = false;
    } else if (entry) {
      const label = stripMarker(line);
      const relatedHeading = relatedLabel.exec(label);
      if (reinforcedHeading.test(line)) {
        entry.reinforced++;
        related = false;
      } else if (reinforcementLabel.test(label)) {
        entry.malformed++;
        related = false;
      } else if (relatedHeading) {
        related = true;
        if (relatedHeading[1]) entry.related.push(relatedHeading[1]);
      } else if (/^#{1,2}\s/.test(line)) {
        entry = undefined;
      } else if (/^\s*(?:#{1,6}\s|\*\*[^*]+(?:\*\*:|:\*\*))/.test(line)) {
        related = false;
      } else if (related && label) {
        entry.related.push(label);
      }
    }
  }
  return { entries, lineCount: lines.length };
}

function formatCheck(changed, entries) {
  const findings = [
    { label: 'Reinforced header off format', count: 0, entries: [] },
    { label: 'Related reference without #N', count: 0, entries: [] },
    { label: 'dangling reference', count: 0, entries: [] },
  ];
  const titles = [...entries.values()]
    .map(({ title }) => title.replace(/^\d+\.\s+/, '').replace(/\s*[—–]\s*「.*$/, '').trim().toLowerCase())
    .filter(Boolean);
  for (const [number, entry] of changed) {
    let missingNumber = 0;
    let dangling = 0;
    for (const line of entry.related) {
      const withoutIssues = line.replace(issueReference, '');
      const text = withoutIssues.trim();
      const references = [...text.matchAll(/#(\d+)\b/g)];
      if (references.length) {
        dangling += references.filter(([, id]) => !entries.has(id)).length;
      } else if (titles.some(title => text.toLowerCase().includes(title)) ||
                 (line === withoutIssues && relatedVerb.test(text))) {
        missingNumber++;
      }
    }
    for (const [index, count] of [entry.malformed, missingNumber, dangling].entries()) {
      if (!count) continue;
      findings[index].count += count;
      findings[index].entries.push(`#${number}`);
    }
  }
  if (!findings.some(({ count }) => count)) return null;
  return 'Format check: ' + findings.map(({ label, count, entries: numbers }) =>
    `${count} ${label}${label === 'dangling reference' && count !== 1 ? 's' : ''}${numbers.length ? ` (${numbers.join(', ')})` : ''}`).join('; ');
}

export function thinkingPatternsSummary(before, after) {
  const changes = [];
  const changed = [];
  for (const [number, entry] of after) {
    const previous = before.get(number);
    if (!previous) changes.push(`Added: ${entry.title}`);
    else if (entry.reinforced > previous.reinforced) changes.push(`Reinforced: ${entry.title}`);
    else if (entry.malformed <= previous.malformed) continue;
    changed.push([number, entry]);
  }
  if (!changed.length) return null;
  const lint = formatCheck(changed, after);
  if (lint) changes.push(lint);
  return ['记忆做梦更新了你的思维模式。', 'Memory dreaming updated your thinking patterns.', ...changes].join('\n');
}
