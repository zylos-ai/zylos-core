import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { ZYLOS_DIR } from '../../config.js';
import { assembleInstruction, needsRebuild } from '../assembler.mjs';

export const USER_INSTRUCTION_FILENAME = 'ZYLOS.md';

export function instructionAssetPaths({ zylosDir = ZYLOS_DIR } = {}) {
  const root = path.resolve(zylosDir);
  const instructionsDir = path.join(root, '.zylos', 'instructions');
  return {
    instructionsDir,
    markerPath: path.join(instructionsDir, 'meta.json'),
    assemblerPath: path.join(instructionsDir, 'assembler.mjs'),
    userPath: path.join(root, 'memory', USER_INSTRUCTION_FILENAME),
  };
}

export function legacyUserInstructionPath(zylosDir) {
  return path.resolve(zylosDir, USER_INSTRUCTION_FILENAME);
}

export function readUserInstructionFile(file) {
  try {
    if (!fs.lstatSync(file).isFile()) throw new Error(`Expected regular instruction file: ${file}`);
    return fs.readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** Stage complete bytes before publishing a private instruction file. */
function writeUserInstructionFile(userPath, bytes, { replace = false } = {}) {
  const dir = path.dirname(userPath);
  const created = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error(`Expected instruction directory: ${dir}`);
  const temporary = `${userPath}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      if (replace) fs.renameSync(temporary, userPath);
      else fs.linkSync(temporary, userPath);
    }
    catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
  } finally {
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  syncDirectory(dir);
  if (created) syncDirectory(path.dirname(dir));
  return true;
}

function syncDirectory(directory) {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/** Keep the root file until upgrade has published its generated instructions. */
export function relocateLegacyUserInstructions(zylosDir, { retainLegacy = false, convertedLegacy = null } = {}) {
  const legacyPath = legacyUserInstructionPath(zylosDir);
  const bytes = readUserInstructionFile(legacyPath);
  if (bytes === null) return false;
  const { userPath } = instructionAssetPaths({ zylosDir });
  const current = readUserInstructionFile(userPath);
  const changed = current === null || !bytes.equals(current);
  const needsWrite = changed && !convertedLegacy?.equals(bytes);

  if (needsWrite) {
    if (current !== null) {
      // Use the next available second when more than one backup falls in the same second.
      for (let time = Date.now(); ; time += 1000) {
        const stamp = new Date(time).toISOString().slice(0, 19).replaceAll(/[-:]/g, '').replace('T', '-');
        if (writeUserInstructionFile(`${userPath}.bak-${stamp}`, current)) break;
      }
    }
    writeUserInstructionFile(userPath, bytes, { replace: true });
  }

  if (!retainLegacy && readUserInstructionFile(legacyPath)?.equals(bytes)) {
    fs.unlinkSync(legacyPath);
    syncDirectory(path.dirname(legacyPath));
  }
  return needsWrite;
}

export function instructionPathsFor({ template, output }, { zylosDir = ZYLOS_DIR } = {}) {
  const assets = instructionAssetPaths({ zylosDir });
  return {
    ...assets,
    systemPath: path.join(assets.instructionsDir, `${template}-system.md`),
    outputPath: path.resolve(zylosDir, output),
  };
}

export function buildInstructionFor(declaration, { zylosDir = ZYLOS_DIR, force = false } = {}) {
  const paths = instructionPathsFor(declaration, { zylosDir });
  if (!fs.existsSync(paths.markerPath)) return paths.outputPath;
  if (force || needsRebuild(paths)) assembleInstruction(paths);
  return paths.outputPath;
}
