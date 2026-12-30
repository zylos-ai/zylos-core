import { writeSync } from 'node:fs';

export function writeExecResult(source) {
  writeSync(3, JSON.stringify({ source }) + '\n');
}

export function readExecResult(stream) {
  return new Promise(resolve => {
    let line = '';
    stream.setEncoding('utf8');
    stream.on('data', chunk => { if (line.length <= 128) line += chunk; });
    stream.once('error', () => resolve(undefined));
    stream.once('end', () => {
      try {
        const { source } = JSON.parse(line);
        resolve(['refused', 'upgrade', 'job', 'unknown'].includes(source) ? source : undefined);
      } catch {
        resolve(undefined);
      }
    });
  });
}
