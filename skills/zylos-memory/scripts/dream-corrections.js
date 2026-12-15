import fs from 'node:fs';
import path from 'node:path';
import { publishReferenceFile } from './reference-index.js';
import { resolveAllowedMemoryPath } from './self-write.js';
import { dreamRunDirectory } from './dream-lock.js';
import { withMemoryLock } from './memory-lock.js';
import { inputError, isMain, options, readInput, runCli } from './sync-cli.js';

export const CORRECTIONS_PATH = 'reference/corrections.jsonl';
const recordKey = ({ type, date, text, source }) => JSON.stringify([type, date, text, source]);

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
    if (record.review_outcome) continue;
    if (!byType.has(record.type)) byType.set(record.type, []);
    byType.get(record.type).push(record);
  }
  const newDates = new Set();
  const seen = new Set(records.map(recordKey));
  for (const { items } of extracted) {
    for (const item of items) {
      if (item.about !== 'agent') continue;
      const { error_type: type, text, source } = item;
      const record = { type, date, text, source };
      const key = recordKey(record);
      if (seen.has(key)) continue;
      seen.add(key);
      const group = byType.get(type) ?? [];
      if (!group.some(record => record.date === date)) newDates.add(type);
      group.push(record);
      byType.set(type, group);
      records.push(record);
    }
  }
  const personality_candidates = [...newDates].flatMap(type => {
    const group = byType.get(type);
    return new Set(group.map(record => record.date)).size >= 2 ? [{ type, records: group }] : [];
  });
  return { records, personality_candidates };
}

export function publishCorrections(root, records) {
  const target = ledgerPath(root);
  if (!records.length && !fs.existsSync(target)) return;
  publishReferenceFile(target, records.map(record => JSON.stringify(record) + '\n').join(''));
}

if (isMain(import.meta.url)) {
  await runCli(async () => {
    const { outcome, positional: types } = options(process.argv.slice(2), ['outcome']);
    if (!['applied', 'rejected'].includes(outcome) || !types.length) {
      throw inputError('Expected --outcome applied|rejected and one or more candidate types, with review material on stdin');
    }
    const { personality_candidates: candidates } = JSON.parse(readInput());
    const keys = new Set();
    for (const type of types) {
      const candidate = candidates?.find(candidate => candidate.type === type);
      if (!candidate?.records?.length || candidate.records.some(record => record.type !== type)) {
        throw inputError('Selected candidate is missing from the review material or has invalid records');
      }
      for (const record of candidate.records) keys.add(recordKey(record));
    }
    const root = process.env.ZYLOS_DIR || path.join(process.env.HOME, 'zylos');
    const marked = await withMemoryLock(dreamRunDirectory(root), () => {
      let count = 0;
      const records = readCorrections(root).map(record => {
        if (record.review_outcome || !keys.has(recordKey(record))) return record;
        count++;
        return { ...record, review_outcome: outcome };
      });
      if (count) publishCorrections(root, records);
      return count;
    });
    console.log(JSON.stringify({ marked }));
  });
}
