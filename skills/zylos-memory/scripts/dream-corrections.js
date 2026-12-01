import fs from 'node:fs';
import { publishReferenceFile } from './reference-index.js';
import { resolveAllowedMemoryPath } from './self-write.js';

export const CORRECTIONS_PATH = 'reference/corrections.jsonl';

function ledgerPath(root) {
  return resolveAllowedMemoryPath({ root, path: CORRECTIONS_PATH, allowed: candidate => candidate === CORRECTIONS_PATH }).target;
}

export function readCorrections(root) {
  try {
    return fs.readFileSync(ledgerPath(root), 'utf8').split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export function updateCorrections(previous, date, extracted) {
  const cutoff = new Date(date);
  cutoff.setUTCDate(cutoff.getUTCDate() - 60);
  const minimum = cutoff.toISOString().slice(0, 10);
  const records = previous.filter(record => record.date >= minimum);
  const byType = new Map();
  for (const record of records) {
    if (!byType.has(record.type)) byType.set(record.type, []);
    byType.get(record.type).push(record);
  }
  const newDates = new Set();
  const seen = new Set(records.map(({ type, date, text, source }) => JSON.stringify([type, date, text, source])));
  for (const { items } of extracted) {
    for (const item of items) {
      if (item.about !== 'agent') continue;
      const { error_type: type, text, source } = item;
      const key = JSON.stringify([type, date, text, source]);
      if (seen.has(key)) continue;
      seen.add(key);
      const group = byType.get(type) ?? [];
      if (!group.some(record => record.date === date)) newDates.add(type);
      const record = { type, date, text, source };
      group.push(record);
      byType.set(type, group);
      records.push(record);
    }
  }
  const personality_candidates = [...newDates].flatMap(type => {
    const group = byType.get(type);
    return new Set(group.map(record => record.date)).size >= 2 ? [{ type, records: group }] : [];
  });
  const absorbed = new Set(personality_candidates.map(candidate => candidate.type));
  return { records: records.filter(record => !absorbed.has(record.type)), personality_candidates };
}

export function publishCorrections(root, records) {
  const target = ledgerPath(root);
  if (!records.length && !fs.existsSync(target)) return;
  publishReferenceFile(target, records.map(record => JSON.stringify(record) + '\n').join(''));
}
