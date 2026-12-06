import fs from 'node:fs';
import os from 'node:os';
import { loadCoreModule } from '../../core-modules.js';

export const { transcript } = await loadCoreModule('runtime/agy/usage.js');

export function transcriptPath(sessionId, homeDir = os.homedir()) {
  try {
    const file = transcript.pathForSession({ home: fs.realpathSync(homeDir) }, sessionId);
    if (file && fs.realpathSync(file) === file && fs.statSync(file).isFile()) return file;
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
  return null;
}
