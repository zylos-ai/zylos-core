/**
 * Session Start Injection
 *
 * Reads core memory files and prints plain text sections for hook injection.
 */

import fs from 'fs';
import { MEMORY_PARTS } from './memory-budget.js';
export { MEMORY_PARTS } from './memory-budget.js';
import path from 'path';
import { MEMORY_DIR } from './shared.js';
import { formatSection } from '../../comm-bridge/scripts/session-format.js';

function readFileSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) {
      return { ok: false, reason: 'missing' };
    }
    const content = fs.readFileSync(filePath, 'utf8');
    return { ok: true, content };
  } catch (err) {
    return { ok: false, reason: `read error: ${err.message}` };
  }
}

function section(label, filePath) {
  const result = readFileSafe(filePath);
  const content = result.ok ? (result.content || '') : `(${result.reason})`;
  return formatSection(label, content);
}

/**
 * Emit a single memory section. Used by the session-start shard orchestrator
 * so each memory file gets its own hook stdout budget instead of sharing one.
 */
export function emitMemoryPart(part) {
  const spec = MEMORY_PARTS[part];
  if (!spec) throw new Error(`unknown memory part "${part}"`);
  return section(spec.label, path.join(MEMORY_DIR, spec.file));
}

export function injectMemory() {
  const parts = [
    emitMemoryPart('identity'),
    emitMemoryPart('references')
  ];

  return `${parts.join('\n\n')}\n`;
}
