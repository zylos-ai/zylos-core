import fs from 'node:fs';
import path from 'node:path';
import { validateSandboxName } from './profile-storage.js';

function createDirectory(directory) {
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

export function componentShareDirectory(root, name) {
  validateSandboxName(name);
  const workspace = path.join(fs.realpathSync(root), 'workspace');
  createDirectory(workspace);
  let directory = fs.realpathSync(workspace);
  for (const segment of ['share', name]) {
    directory = path.join(directory, segment);
    createDirectory(directory);
    if (!fs.lstatSync(directory).isDirectory() || fs.realpathSync(directory) !== directory) {
      throw new Error('Expected a canonical component share directory at ' + directory);
    }
  }
  return directory;
}
