import { runUpgradeEntry } from '../../cli/lib/upgrade-entry.js';
import fs from 'node:fs';
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const result = await runUpgradeEntry(input, {
  maintenance: { discover: () => ({ candidates: [], diagnostics: [], marker: null }) },
  inspect: () => ({ zylosDir: input.zylosDir }),
  resolveNpm: () => process.execPath,
  validateNpmPrefix() {},
  begin() { throw new Error('Upgrade transaction must not begin'); },
});
console.log(JSON.stringify(result));
