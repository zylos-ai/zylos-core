#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KB_PATH = path.join(HERE, '..', 'references', 'troubleshooting.json');

export function loadKnowledgeBase(readFile = (file) => fs.readFileSync(file, 'utf8')) {
  const data = JSON.parse(readFile(KB_PATH));
  if (!data || !Array.isArray(data.entries) || data.entries.length === 0) {
    throw new Error('Invalid troubleshooting knowledge base');
  }
  return data;
}

export function scoreEntry(entry, query) {
  const text = String(query ?? '').toLowerCase().trim();
  if (!text) return 0;
  let score = 0;
  for (const keyword of entry.keywords ?? []) {
    const normalized = String(keyword).toLowerCase();
    if (normalized && text.includes(normalized)) {
      score += normalized.split(/\s+/).filter(Boolean).length;
    }
  }
  for (const word of String(entry.title).toLowerCase().split(/[^a-z0-9]+/)) {
    if (word.length >= 4 && text.includes(word)) score += 0.25;
  }
  return score;
}

export function matchEntries(knowledgeBase, query, limit = 3) {
  const ranked = knowledgeBase.entries
    .filter((entry) => entry.id !== knowledgeBase.fallback)
    .map((entry) => ({ entry, score: scoreEntry(entry, query) }))
    .filter((match) => match.score > 0)
    .sort((left, right) => right.score - left.score || left.entry.id.localeCompare(right.entry.id))
    .slice(0, limit);
  if (ranked.length > 0) return ranked;
  const fallback = knowledgeBase.entries.find((entry) => entry.id === knowledgeBase.fallback)
    ?? knowledgeBase.entries[0];
  return [{ entry: fallback, score: 0, fallback: true }];
}

export function findEntry(knowledgeBase, id) {
  return knowledgeBase.entries.find((entry) => entry.id === id) ?? null;
}

function formatEntry(entry) {
  const lines = [`${entry.title} [${entry.id}]`];
  if (entry.summary) lines.push('', entry.summary);
  lines.push('', 'Steps:');
  (entry.steps ?? []).forEach((step, index) => lines.push(`${index + 1}. ${step}`));
  if ((entry.commands ?? []).length > 0) {
    lines.push('', 'Commands:');
    for (const command of entry.commands) lines.push(`  ${command}`);
  }
  if (entry.escalate) lines.push('', `Escalate: ${entry.escalate}`);
  if (entry.see) lines.push('', `Reference: ${entry.see}`);
  return lines.join('\n');
}

function usage() {
  return [
    'Zylos support troubleshooting lookup',
    '',
    'Usage:',
    '  node support.js list [--json]',
    '  node support.js match <symptom text> [--json]',
    '  node support.js show <guide-id> [--json]',
    '',
    'Commands never contact a Zylos instance and never change the machine.',
  ].join('\n');
}

function fail(message) {
  console.error(`Error: ${message}`);
  process.exitCode = 1;
}

function run(argv) {
  const json = argv.includes('--json');
  const args = argv.filter((arg) => arg !== '--json');
  const command = args[0];
  let knowledgeBase;
  try {
    knowledgeBase = loadKnowledgeBase();
  } catch (error) {
    if (json) console.log(JSON.stringify({ ok: false, error: error.message }));
    else fail(error.message);
    return;
  }

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(usage());
    return;
  }

  if (command === 'list') {
    if (args.length > 1) return fail('list takes no arguments');
    if (json) {
      console.log(JSON.stringify({
        ok: true,
        entries: knowledgeBase.entries.map(({ id, title, summary }) => ({ id, title, summary })),
      }, null, 2));
      return;
    }
    for (const entry of knowledgeBase.entries) console.log(`${entry.id}\t${entry.title}`);
    return;
  }

  if (command === 'match' || command === 'find' || command === 'search') {
    const query = args.slice(1).join(' ').trim();
    if (!query) return fail('match requires a symptom description');
    const matches = matchEntries(knowledgeBase, query);
    if (json) {
      console.log(JSON.stringify({
        ok: true,
        query,
        matches: matches.map(({ entry, score, fallback }) => ({ score, fallback: Boolean(fallback), entry })),
      }, null, 2));
      return;
    }
    console.log(`Matches for "${query}":`);
    matches.forEach(({ entry, score, fallback }, index) => {
      console.log(`\n${index + 1}. ${fallback ? 'No specific guide matched. General triage:' : `score ${score}`}`);
      console.log(formatEntry(entry));
    });
    if (!matches[0].fallback) {
      console.log(`\nShow one guide with: node support.js show ${matches[0].entry.id}`);
    }
    return;
  }

  if (command === 'show') {
    const id = args[1];
    if (!id || args.length > 2) return fail('show requires exactly one guide id');
    const entry = findEntry(knowledgeBase, id);
    if (!entry) return fail(`unknown guide id: ${id}`);
    if (json) console.log(JSON.stringify({ ok: true, entry }, null, 2));
    else console.log(formatEntry(entry));
    return;
  }

  fail(`unknown command: ${command}\n\n${usage()}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  run(process.argv.slice(2));
}
