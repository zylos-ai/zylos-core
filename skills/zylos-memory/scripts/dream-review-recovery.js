import fs from 'node:fs';
import path from 'node:path';
import { durableJson } from '../../activity-monitor/scripts/runtime-generation.js';

export const PENDING_RULES = 'pending-rule-candidates.json';
export const PENDING_IDENTITY_TYPES = 'pending-identity-types.json';

const RUN_DIRECTORY = /^\d{4}-\d{2}-\d{2}(?:\.retry-[\w-]+)?$/;

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw new Error(`${path.basename(file)}: ${error.code ?? error.message}`, { cause: error });
  }
}

function validCandidate(candidate) {
  return candidate && ['text', 'source', 'destination'].every(field => typeof candidate[field] === 'string') &&
    typeof candidate.owner_stated === 'boolean' && Array.isArray(candidate.c4_ids) &&
    candidate.c4_ids.every(Number.isInteger);
}

function candidateKey({ text, source, destination, owner_stated, c4_ids }) {
  return JSON.stringify([text, source, destination, owner_stated, [...new Set(c4_ids)].sort((a, b) => a - b)]);
}

export function collectReviewBacklog(directory, currentCandidates, warnings) {
  const parent = path.dirname(directory);
  const current = path.basename(directory);
  const directories = fs.readdirSync(parent, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name !== current && RUN_DIRECTORY.test(entry.name))
    .map(entry => entry.name).sort();
  const candidates = [...currentCandidates];
  const seen = new Set(candidates.map(candidateKey));
  const consumed = [];
  const identitySources = new Map();

  for (const name of directories) {
    const source = path.join(parent, name);
    try {
      const record = readJson(path.join(source, 'run.json'));
      if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('Invalid run.json record');
      if (record.review !== 'pending') continue;
      const rules = readJson(path.join(source, PENDING_RULES), []);
      const types = readJson(path.join(source, PENDING_IDENTITY_TYPES), []);
      if (!Array.isArray(rules) || !rules.every(validCandidate)) throw new Error(`Invalid ${PENDING_RULES} candidates`);
      if (!Array.isArray(types) || !types.every(type => typeof type === 'string')) {
        throw new Error(`Invalid ${PENDING_IDENTITY_TYPES} types`);
      }
      for (const candidate of rules) {
        const key = candidateKey(candidate);
        if (seen.has(key)) continue;
        seen.add(key);
        candidates.push({ ...candidate, recoveredFrom: name });
      }
      for (const type of new Set(types)) {
        const sources = identitySources.get(type) ?? [];
        sources.push(name);
        identitySources.set(type, sources);
      }
      consumed.push(source);
    } catch (error) {
      warnings.push({
        zh: `记忆做梦未能读取轮次 ${name} 的待审候选：${error.message}`,
        en: `Memory dreaming could not read pending review candidates for ${name}: ${error.message}`,
      });
    }
  }
  return { candidates, consumed, identitySources };
}

export function markReviewDone(directory, consumed) {
  for (const source of [...consumed, directory]) {
    const file = path.join(source, 'run.json');
    const record = readJson(file);
    durableJson(file, {
      ...record,
      review: 'done',
      ...(source === directory ? {} : { recoveredBy: path.basename(directory) }),
    });
  }
}
