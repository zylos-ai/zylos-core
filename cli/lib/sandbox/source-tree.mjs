import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export function sourceTreeSha256(directory) {
  const hash = createHash('sha256');
  function visit(relative) {
    const file = path.join(directory, relative);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) {
      hash.update(JSON.stringify(['directory', relative]));
      for (const name of fs.readdirSync(file).sort()) {
        if (name !== 'node_modules') visit(path.join(relative, name));
      }
    } else if (stat.isFile()) {
      const bytes = fs.readFileSync(file);
      hash.update(JSON.stringify(['file', relative, stat.mode & 0o111, bytes.length]));
      hash.update(bytes);
    } else {
      throw new Error('Hook source tree must contain only directories and regular files');
    }
  }
  visit('');
  return hash.digest('hex');
}
