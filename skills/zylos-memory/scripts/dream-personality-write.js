#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { measureMemoryText } from './memory-budget.js';
import { writeMemory } from './memory-write.js';
import { isMain, options, inputError, readInput, runCli } from './sync-cli.js';

export function personalityCandidate(current, body) {
  const raw = current.toString('latin1'); // String offsets remain byte offsets.
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const content = body.trim().split(/\r?\n/).join(eol);
  if (!content || /^ {0,3}#{1,2}(?:[ \t]|$)/m.test(content)) {
    throw inputError('Provide only the proposed section body');
  }
  const sections = [...raw.matchAll(/^## Personality & Behavioral Traits[ \t]*\r?$/gm)];
  if (sections.length > 1) throw inputError('Identity has multiple personality sections');
  if (!sections.length) {
    const style = /^## Communication Style[ \t]*\r?$/m.exec(raw);
    const afterStyle = style ? style.index + style[0].length : raw.length;
    const next = /^ {0,3}#{1,2}[ \t]/m.exec(raw.slice(afterStyle));
    const offset = next ? afterStyle + next.index : current.length;
    const prefix = raw.slice(0, offset);
    const spacing = !prefix || /\r?\n[ \t]*\r?\n$/.test(prefix) ? '' : prefix.endsWith('\n') ? eol : eol + eol;
    const addition = spacing + '## Personality & Behavioral Traits' + eol + eol + content + eol + (next ? eol : '');
    return Buffer.concat([current.subarray(0, offset), Buffer.from(addition), current.subarray(offset)]);
  }
  const section = sections[0];
  const start = section.index + section[0].length + (raw[section.index + section[0].length] === '\n' ? 1 : 0);
  const next = /^ {0,3}#{1,2}[ \t]/m.exec(raw.slice(start));
  const end = next ? start + next.index : current.length;
  const separator = next ? eol + eol : eol;
  const leading = start === current.length && !raw.endsWith('\n') ? eol + eol : eol;
  return Buffer.concat([current.subarray(0, start), Buffer.from(leading + content + separator), current.subarray(end)]);
}

if (isMain(import.meta.url)) {
  await runCli(async () => {
    const args = options(process.argv.slice(2), ['sha256']);
    if (args.positional.length) throw inputError('Expected only an optional --sha256 argument');
    const root = process.env.ZYLOS_DIR || path.join(process.env.HOME, 'zylos');
    const current = fs.readFileSync(path.join(root, 'memory', 'identity.md'));
    const sha256 = createHash('sha256').update(current).digest('hex');
    const content = personalityCandidate(current, readInput());
    const budget = measureMemoryText('identity.md', content.toString('utf8'));
    const changed = !content.equals(current);
    if (args.sha256 !== undefined) {
      if (args.sha256 !== sha256) throw inputError('Identity changed since preview; review the proposal again');
      if (budget.status === 'over') throw inputError('Proposed identity exceeds the startup memory limit');
      if (changed) await writeMemory({ path: 'identity.md', sha256, content });
    }
    console.log(JSON.stringify({ sha256, changed, budget, written: args.sha256 !== undefined && changed }));
  });
}
