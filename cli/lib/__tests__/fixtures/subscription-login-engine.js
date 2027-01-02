import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const [dir, url, mode] = process.argv.slice(2);
if (mode === 'success') {
  process.stdout.write(url + '\n');
  fs.writeFileSync(path.join(dir, 'fixture-auth'), 'fixture');
} else {
  const reader = createInterface({ input: process.stdin });
  process.on('SIGTERM', () => {
    setTimeout(() => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'last-write'), 'fixture');
      reader.close();
      process.exit(0);
    }, 30);
  });
  reader.once('line', line => {
    process.stderr.write(line + ' CHILD_OUTPUT_SENTINEL\n');
    reader.close();
    process.stderr.write("", () => process.exit(1));
  });
  process.stdout.write(url + '\n');
}
