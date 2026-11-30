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

/** Publish bytes without replacing a destination that another writer created. */
export function createUserInstructionFile(userPath, bytes) {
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
    try { fs.linkSync(temporary, userPath); }
    catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
  } finally {
    fs.unlinkSync(temporary);
  }
  syncDirectory(dir);
  if (created) syncDirectory(path.dirname(dir));
  return true;
}

function syncDirectory(directory) {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function relocateLegacyUserInstructions(zylosDir) {
  const { userPath } = instructionAssetPaths({ zylosDir });
  if (readUserInstructionFile(userPath) !== null) return false;
  const legacyPath = legacyUserInstructionPath(zylosDir);
  const bytes = readUserInstructionFile(legacyPath);
  if (bytes === null || !createUserInstructionFile(userPath, bytes)) return false;
  // A concurrent edit to the original still belongs to the owner.
  if (readUserInstructionFile(legacyPath)?.equals(bytes)) {
    fs.unlinkSync(legacyPath);
    syncDirectory(path.dirname(legacyPath));
  }
  return true;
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
