#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { measureMemoryText } from './memory-budget.js';
import { writeMemory } from './memory-write.js';
import { isMain, options, inputError, readInput, runCli } from './sync-cli.js';

const PERSONALITY = 'Personality & Behavioral Traits';
const SECTIONS = ['Who I Am', 'Principles', 'Communication Style', PERSONALITY];
const OWNER_APPROVAL_SECTIONS = new Set(['Who I Am', 'Principles']);

function scanHeadings(markdown) {
  const headings = [];
  let fence;
  for (const line of markdown.matchAll(/^.*(?:\r?\n|$)/gm)) {
    const text = line[0].replace(/\r?\n$/, '');
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(text);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        fence = undefined;
      }
      continue;
    }
    if (marker && (marker[1][0] === '~' || !marker[2].includes('\x60'))) {
      fence = marker[1];
      continue;
    }
    const heading = /^ {0,3}(#{1,2})(?:[ \t]+(.*)|$)/.exec(text);
    if (heading) {
      const title = (heading[2] ?? '').replace(/(?:^|[ \t]+)#+[ \t]*$/, '').trimEnd();
      headings.push({ title, level: heading[1].length, start: line.index, end: line.index + line[0].length });
    }
  }
  return { headings, unclosedFence: Boolean(fence) };
}

export function personalityCandidate(current, body, section = PERSONALITY) {
  const order = SECTIONS.indexOf(section);
  if (order === -1) throw inputError('Unknown identity section');
  const raw = current.toString('latin1'); // String offsets remain byte offsets.
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const content = body.trim().split(/\r?\n/).join(eol);
  const proposed = scanHeadings(content);
  if (!content || proposed.headings.length || proposed.unclosedFence) {
    throw inputError('Provide only the proposed section body');
  }
  const { headings: outline } = scanHeadings(raw);
  const matches = outline.filter(heading => heading.level === 2 && heading.title === section);
  if (matches.length > 1) {
    const name = section === PERSONALITY ? 'personality' : section;
    throw inputError('Identity has multiple ' + name + ' sections');
  }
  if (!matches.length) {
    const successor = outline.find(heading => heading.level === 2 && SECTIONS.indexOf(heading.title) > order);
    const preceding = outline.findLast(heading => {
      const index = SECTIONS.indexOf(heading.title);
      return heading.level === 2 && index >= 0 && index < order;
    });
    const next = successor ?? (preceding
      ? outline[outline.indexOf(preceding) + 1]
      : outline.find(heading => heading.level === 2));
    const offset = next?.start ?? current.length;
    const prefix = raw.slice(0, offset);
    const spacing = !prefix || /\r?\n[ \t]*\r?\n$/.test(prefix) ? '' : prefix.endsWith('\n') ? eol : eol + eol;
    const addition = spacing + '## ' + section + eol + eol + content + eol + (next ? eol : '');
    return Buffer.concat([current.subarray(0, offset), Buffer.from(addition), current.subarray(offset)]);
  }
  const heading = matches[0];
  const start = heading.end;
  const next = outline[outline.indexOf(heading) + 1];
  const end = next?.start ?? current.length;
  const separator = next ? eol + eol : eol;
  const leading = start === current.length && !raw.endsWith('\n') ? eol + eol : eol;
  return Buffer.concat([current.subarray(0, start), Buffer.from(leading + content + separator), current.subarray(end)]);
}

if (isMain(import.meta.url)) {
  await runCli(async () => {
    const args = options(process.argv.slice(2), ['section', 'sha256'], ['owner-approved']);
    if (args.positional.length) throw inputError('Expected --section, --sha256 or --owner-approved options');
    const section = args.section ?? PERSONALITY;
    const requiresOwnerApproval = OWNER_APPROVAL_SECTIONS.has(section);
    const root = process.env.ZYLOS_DIR || path.join(process.env.HOME, 'zylos');
    const current = fs.readFileSync(path.join(root, 'memory', 'identity.md'));
    const sha256 = createHash('sha256').update(current).digest('hex');
    const content = personalityCandidate(current, readInput(), section);
    const budget = measureMemoryText('identity.md', content.toString('utf8'));
    const changed = !content.equals(current);
    if (args.sha256 !== undefined) {
      if (requiresOwnerApproval && !args['owner-approved']) {
        throw inputError(section + ' requires explicit owner approval');
      }
      if (args.sha256 !== sha256) throw inputError('Identity changed since preview; review the proposal again');
      if (budget.status === 'over') throw inputError('Proposed identity exceeds the startup memory limit');
      if (changed) await writeMemory({ path: 'identity.md', sha256, content });
    }
    console.log(JSON.stringify({ sha256, changed, budget, requiresOwnerApproval, written: args.sha256 !== undefined && changed }));
  });
}
