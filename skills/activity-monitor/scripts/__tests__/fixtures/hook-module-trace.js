import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

let trace;
export function initialize(file) {
  trace = file;
}

export async function load(url, context, nextLoad) {
  if (url.startsWith('file:')) fs.appendFileSync(trace, fileURLToPath(url) + '\n');
  return nextLoad(url, context);
}
