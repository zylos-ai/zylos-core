import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sourceTreeSha256 } from './source-tree.mjs';

const [digest, entry, legacy] = process.argv.slice(2);
const component = process.cwd();
if (sourceTreeSha256(component) !== digest) {
  throw new Error('Component hook source changed after approval');
}
const script = path.join(component, entry);
process.argv = [process.execPath, script];
const module = await import(pathToFileURL(script).href);
if (legacy) {
  const { context } = JSON.parse(fs.readFileSync(0, 'utf8'));
  const emit = module.emit ?? module.default;
  const text = await emit(context);
  process.stdout.write(JSON.stringify({ version: 1, text: text ?? '' }));
}
