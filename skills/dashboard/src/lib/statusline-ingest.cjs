#!/usr/bin/env node
// StatusLine ingest script — configured as settings.json statusLine command.
// Reads StatusLine JSON from stdin and prints a compact status display.
// Must use only Node built-ins. Must complete within 500ms.
'use strict';

setTimeout(() => process.exit(0), 500);

async function main() {
  const stdin = await readStdin();
  if (!stdin) { outputStatus(null); process.exit(0); }

  let data;
  try { data = JSON.parse(stdin); } catch { outputStatus(null); process.exit(0); }

  const ctx = await modelWindowPercent(data);
  outputStatus(data, ctx);

  process.exit(0);
}

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    let timer = setTimeout(() => resolve(chunks.join('')), 200);
    process.stdin.on('data', (c) => {
      clearTimeout(timer);
      chunks.push(c.toString());
      timer = setTimeout(() => resolve(chunks.join('')), 50);
    });
    process.stdin.on('end', () => { clearTimeout(timer); resolve(chunks.join('')); });
    process.stdin.on('error', () => { clearTimeout(timer); resolve(''); });
  });
}

async function modelWindowPercent(data) {
  try {
    const { loadCoreModule } = await import('./core-modules.js');
    // Older installations point their Claude statusLine setting directly at this script.
    const { modelWindowUsage } = await loadCoreModule('runtime/claude/context.js');
    return modelWindowUsage(data).usedPercent;
  } catch { return null; }
}

function outputStatus(data, ctx) {
  if (!data) { process.stdout.write('--\n'); return; }
  const parts = [];
  const model = data.model?.display_name || data.model?.id || '';
  if (model) parts.push(model);
  parts.push(ctx == null ? 'Context unknown' : `${Math.round(ctx)}% of model window`);
  const cost = data.cost?.total_cost_usd;
  if (cost != null) parts.push(`$${Number(cost).toFixed(4)}`);
  process.stdout.write((parts.join(' | ') || '--') + '\n');
}

try { main(); } catch { process.exit(0); }
