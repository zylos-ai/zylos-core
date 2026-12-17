import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [entry, legacy] = process.argv.slice(2);
const component = fs.realpathSync(process.cwd());
if (!entry || /[\\\0]/.test(entry) ||
    entry.split('/').some(part => !part || ['.', '..', 'node_modules'].includes(part))) {
  throw new Error('Component hook entry must be relative to its component');
}
const script = path.join(component, entry);
if (fs.realpathSync(script) !== script || !fs.statSync(script).isFile()) {
  throw new Error('Component hook entry must be a regular source file inside the component');
}
process.argv = [process.execPath, script];
const module = await import(pathToFileURL(script).href);
if (legacy) {
  const { context } = JSON.parse(fs.readFileSync(0, 'utf8'));
  const emit = module.emit ?? module.default;
  const text = await emit(context);
  process.stdout.write(JSON.stringify({ version: 1, text: text ?? '' }));
}
