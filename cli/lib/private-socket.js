import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';

export function prepareSocketDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(dir, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (stat.uid !== process.getuid()) throw new Error('Unexpected socket directory owner');
    if ((stat.mode & 0o777) !== 0o700) fs.fchmodSync(fd, (stat.mode & 0o7000) | 0o700);
    if ((fs.fstatSync(fd).mode & 0o777) !== 0o700) throw new Error('Expected private socket directory');
  } finally {
    fs.closeSync(fd);
  }
}

export async function listenPrivate(server, file) {
  prepareSocketDirectory(path.dirname(file));
  // Node binds a pathname synchronously. Restore the process mask before yielding.
  const previous = process.umask(0o177);
  try {
    server.listen(file);
  } finally {
    process.umask(previous);
  }
  await once(server, 'listening');
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isSocket() || stat.uid !== process.getuid()) throw new Error('Unexpected socket path');
    fs.chmodSync(file, 0o600);
  } catch (error) {
    server.close();
    throw error;
  }
}
