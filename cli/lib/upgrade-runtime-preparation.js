import { DEFAULT_RUNTIME, SUPPORTED_RUNTIMES, getRuntime } from './runtime/index.js';
import { UNSUPPORTED } from './runtime/contract.js';
import { removeOwnedTree } from '../../skills/comm-bridge/scripts/remove-owned-tree.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderInstruction } from './runtime/assembler.mjs';
import { instructionAssetPaths, instructionPaths, instructionTargets, readInstructionFormatVersion, CURRENT_INSTRUCTION_FORMAT_VERSION,
  hasSplitTransactionResidue, activateMigratedSplitInstructions } from './runtime/instruction-builder.js';
import { legacyUserInstructionPath, USER_INSTRUCTION_FILENAME } from './runtime/shared/instruction-paths.js';
import { migrateClaudeMdToZylosMd } from './migrate.js';
import { loadInstructionCatalog, classifyInstructionBaseline, verifyInstructionConservation,
  createMigrationBackup, renderMigrationReport, migrationPromptPath, writeMigrationPrompt } from './instruction-migration.js';
import { removeLegacyDashboardHooks } from './upgrade-post-cutoff.js';
import { readConfigStrict } from './config-store.js';

const stagers = (await Promise.all(SUPPORTED_RUNTIMES.map(getRuntime)))
  .map(rt => rt.hooks.stage).filter(stage => stage !== UNSUPPORTED);

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..', '..');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

async function readRuntimeOverrides(ctx) {
  const file = path.join(ctx.zylosDir, 'comm-bridge/c4.db');
  try { fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  // The upgrade process also reads C4 through the package's c4-db.js; both must use the process's one driver.
  const { default: Database } = await import('../../skills/comm-bridge/scripts/sqlite-driver.js');
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 5000 });
  try {
    // Pre-multi databases have no D10 overrides. Never migrate during preparation.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='group_runtime_overrides'").get()) return [];
    const { createStore } = await import('../../skills/comm-bridge/scripts/c4-v2-store.js');
    return createStore(db).listGroupRuntimeOverrides();
  } finally { db.close(); }
}

export async function prepareUpgradeRuntimeClis(ctx, {
  prepare, exists, install,
  listRuntimeOverrides = readRuntimeOverrides } = {}) {
  const config = readConfigStrict(path.join(ctx.zylosDir, '.zylos/config.json'));
  if (config.state === 'error') throw config.error;
  const current = config.state === 'ok' ? config.config : {};
  const runtime = current.runtime ?? DEFAULT_RUNTIME;
  if (!SUPPORTED_RUNTIMES.includes(runtime)) throw Error('Unsupported preparation runtime');
  if (current.session_mode !== undefined && !['single', 'multi'].includes(current.session_mode)) throw Error('Unsupported preparation session mode');
  const required = new Set([runtime]);
  if (current.session_mode === 'multi') {
    const overrides = await listRuntimeOverrides(ctx);
    if (!Array.isArray(overrides)) throw Error('Invalid runtime overrides');
    for (const item of overrides) {
      if (!SUPPORTED_RUNTIMES.includes(item?.runtime)) throw Error('Unsupported preparation group runtime');
      required.add(item.runtime);
    }
  }
  const { prepareInitRuntimeClis, alwaysInstalledIds, installers } = await import('../commands/init.js');
  const prepareClis = prepare || prepareInitRuntimeClis;
  const result = await prepareClis({
    exists,
    runtimes: [...new Set([...alwaysInstalledIds(), ...required])],
    install: install ?? await installers(),
  });
  if (!result || !Array.isArray(result.failed) || !Array.isArray(result.completed) ||
      [...required].some(name => result.failed.some(item => item.item === `${name}.cli`) || !result.completed.includes(`${name}.cli`))) {
    throw Object.assign(Error(`Runtime CLI preparation incomplete: ${result?.failed?.map(item => `${item.item}: ${item.message}`).join('; ') || 'invalid preparation result'}`),
      { code: 'RUNTIME_PREPARATION_INCOMPLETE' });
  }
  result.warnings = result.failed.map(item => ({ code: 'RUNTIME_CLI_UNAVAILABLE',
    runtime: item.item.replace(/\.cli$/, ''), message: item.message }));
  for (const { runtime, message } of result.notices ?? []) {
    result.warnings.push({ code: 'RUNTIME_CLI_INSTALL_NOTICE', runtime, message });
  }
  return result;
}

function readRegular(file, { optional = false } = {}) {
  try {
    // Preparation must not follow a user-controlled leaf outside the instance.
    if (!fs.lstatSync(file).isFile()) throw Error(`Expected regular preparation input: ${file}`);
    return fs.readFileSync(file);
  } catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
}

/** Render target-owned assets in private scratch space; never write live configuration. */
export function prepareUpgradeRuntime(ctx, {
  packageRoot = ctx.tempDir || PACKAGE_ROOT,
  homeDir = os.homedir(),
  generatedAt = new Date(),
  stopFailureSupported,
  subagentHooksSupported,
  classifyBaseline = classifyInstructionBaseline,
  writePrompt = writeMigrationPrompt,
} = {}) {
  const zylosDir = path.resolve(ctx.zylosDir);
  const sourceRoot = path.resolve(packageRoot);
  const templatesDir = path.join(sourceRoot, 'templates');
  const config = readConfigStrict(path.join(zylosDir, '.zylos/config.json'));
  if (config.state === 'error') throw config.error;
  const runtime = config.state === 'ok' ? config.config.runtime || DEFAULT_RUNTIME : DEFAULT_RUNTIME;
  if (!SUPPORTED_RUNTIMES.includes(runtime)) throw Error('Unsupported preparation runtime');
  const replacements = [];
  const warnings = [];
  const add = (relative, content, kind = 'instructions', id) => {
    replacements.push({ path: relative, content, kind, ...(id ? { id } : {}) });
  };
  const relative = file => path.relative(zylosDir, file);
  const promptRelative = relative(migrationPromptPath({ zylosDir }));
  // Publication supports replacement bytes; an empty hook retires stale instructions.
  const clearPendingPrompt = () => {
    if (readRegular(path.join(zylosDir, promptRelative), { optional: true }) !== null) add(promptRelative, '');
  };
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zylos-upgrade-render-'));
  fs.chmodSync(scratch, 0o700);
  try {
    const version = readInstructionFormatVersion({ zylosDir });
    const assets = instructionAssetPaths({ zylosDir });
    if (version.valid && version.version > CURRENT_INSTRUCTION_FORMAT_VERSION) {
      warnings.push(`Instruction format ${version.version} is newer than this target; preserved`);
    } else {
      if (hasSplitTransactionResidue(zylosDir)) throw Error('Unresolved split instruction transaction; recover it before upgrade');
      const userRelative = relative(assets.userPath);
      const memoryUser = readRegular(assets.userPath, { optional: true });
      const legacyPath = legacyUserInstructionPath(zylosDir);
      const legacyUser = memoryUser === null ? readRegular(legacyPath, { optional: true }) : null;
      const existingUser = memoryUser ?? legacyUser;
      const userTemplate = path.join(templatesDir, USER_INSTRUCTION_FILENAME);
      if (legacyUser !== null) add(userRelative, legacyUser);

      const targets = instructionTargets({ zylosDir });
      const systems = new Map();
      for (const template of new Set(targets.map(target => target.template))) {
        const { systemPath } = targets.find(target => target.template === template);
        const content = readRegular(path.join(templatesDir, `${template}-system.md`));
        systems.set(template, content);
        add(relative(systemPath), content);
      }
      add(relative(assets.assemblerPath), readRegular(path.join(sourceRoot, 'cli/lib/runtime/assembler.mjs')));
      const markerBytes = readRegular(assets.markerPath, { optional: true });
      const fresh = existingUser === null && targets.every(target => !fs.existsSync(target.outputPath));
      if (markerBytes !== null || fresh) {
        const marker = markerBytes === null
          ? { schemaVersion: 1, activatedAt: generatedAt.toISOString() }
          : JSON.parse(markerBytes);
        if (!marker || marker.schemaVersion !== 1) throw Error('Unsupported split instruction marker');
        const user = existingUser ?? readRegular(userTemplate);
        if (existingUser === null) add(userRelative, user);
        if (markerBytes === null) marker.seedSha256 = hash(user);
        const userShadow = path.join(scratch, 'user.md');
        fs.writeFileSync(userShadow, user);
        for (const paths of targets) {
          const systemShadow = path.join(scratch, `${paths.template}-system.md`);
          fs.writeFileSync(systemShadow, systems.get(paths.template));
          const content = renderInstruction({ systemPath: systemShadow, userPath: userShadow, generatedAt })
            .replace(`system: ${systemShadow}\n`, `system: ${paths.systemPath}\n`)
            .replace(`user: ${userShadow}\n`, `user: ${paths.userPath}\n`);
          add(relative(paths.outputPath), content);
        }
        add(relative(assets.markerPath), JSON.stringify({ ...marker,
          refreshedAt: generatedAt.toISOString(), userSha256: hash(user) }, null, 2) + '\n');
        add('.zylos/instruction-format-version', `${CURRENT_INSTRUCTION_FORMAT_VERSION}\n`);
        clearPendingPrompt();
      } else {
        // The historical v0.4 migration is safe in scratch and conserves CLAUDE.md.
        let originalBytes = existingUser;
        if (originalBytes === null) {
          const oldClaude = readRegular(path.join(zylosDir, 'CLAUDE.md'), { optional: true });
          if (oldClaude !== null) {
            if (!Buffer.from(oldClaude.toString('utf8')).equals(oldClaude)) throw Error('Legacy CLAUDE.md is not valid UTF-8');
            fs.writeFileSync(path.join(scratch, 'CLAUDE.md'), oldClaude);
            migrateClaudeMdToZylosMd({ zylosDir: scratch, templatesDir });
            originalBytes = readRegular(instructionAssetPaths({ zylosDir: scratch }).userPath);
          }
        }
        // The layout migration and the legacy mixed-instruction conversion are
        // separate. Never rewrite the rules being relocated or a conflict winner.
        const autoConvert = existingUser === null;
        let analysis;
        let conservation;
        if (originalBytes !== null) {
          const original = originalBytes.toString('utf8');
          // Classification is text-based; refuse lossy decoding before attribution.
          if (!Buffer.from(original).equals(originalBytes)) throw Error('Legacy ZYLOS.md is not valid UTF-8');
          let catalog;
          try {
            catalog = loadInstructionCatalog({ catalogPath: path.join(sourceRoot, 'data/instruction-baselines/manifest.json') });
            analysis = classifyBaseline({ original, catalog });
          } catch (error) {
            warnings.push(`Automatic instruction classification unavailable: ${error.message}`);
          }
          if (analysis?.classification === 'A' && autoConvert) {
            conservation = verifyInstructionConservation({ strippedContent: analysis.strippedContent,
              userContent: '', catalog, matched: analysis.matched });
            if (!conservation.ok) throw Error(`Automatic instruction conservation refused: ${conservation.reason}`);
          }
        }
        if (analysis?.classification === 'A' && autoConvert) {
          const migrationRoot = path.join(scratch, 'migration');
          fs.mkdirSync(migrationRoot);
          const migrationUserPath = instructionAssetPaths({ zylosDir: migrationRoot }).userPath;
          fs.mkdirSync(path.dirname(migrationUserPath), { recursive: true });
          fs.writeFileSync(migrationUserPath, originalBytes);
          for (const name of ['CLAUDE.md', 'AGENTS.md']) {
            const bytes = readRegular(path.join(zylosDir, name), { optional: true });
            if (bytes !== null) fs.writeFileSync(path.join(migrationRoot, name), bytes);
          }
          const user = readRegular(userTemplate);
          const report = renderMigrationReport({ classification: 'A', matched: conservation.matched,
            candidates: analysis.candidates, managedBlocks: analysis.managedBlocks, userContent: user.toString('utf8'),
            originalSha256: hash(originalBytes), attributionBaseline: conservation.attributionBaseline,
            attribution: conservation.attribution, backupPath: '__BACKUP_PATH__' });
          const backup = createMigrationBackup({ zylosDir: migrationRoot, report, now: generatedAt });
          const backupRelative = path.relative(migrationRoot, backup.backupPath);
          const liveBackup = path.join(zylosDir, backupRelative);
          if (fs.existsSync(liveBackup)) throw Error('Instruction migration backup destination already exists');
          const migrationMeta = { classification: 'A', matchedTemplate: conservation.matched ? {
            sha256: conservation.matched.sha256, source: conservation.matched.sourceCommit } : null,
            attributionBaseline: conservation.attributionBaseline, originalSha256: hash(originalBytes),
            backupPath: liveBackup, migratedAt: generatedAt.toISOString() };
          activateMigratedSplitInstructions({ zylosDir: migrationRoot, templatesDir,
            assemblerSource: path.join(sourceRoot, 'cli/lib/runtime/assembler.mjs'),
            userContent: user.toString('utf8'), migrationMeta, now: generatedAt });
          // Publish verified originals before replacing either generated output or the marker.
          for (const name of fs.readdirSync(backup.backupPath)) {
            const bytes = readRegular(path.join(backup.backupPath, name));
            add(path.join(backupRelative, name), name === 'migration-report.md'
              ? bytes.toString('utf8').replaceAll(backup.backupPath, liveBackup) : bytes);
          }
          add(userRelative, user);
          const shadowTargets = instructionTargets({ zylosDir: migrationRoot });
          for (const name of ['CLAUDE.md', 'AGENTS.md']) {
            const shadow = shadowTargets.find(target => target.output === name);
            const live = targets.find(target => target.output === name);
            if (!shadow || !live) throw Error(`No instruction target writes ${name}`);
            add(name, readRegular(path.join(migrationRoot, name)).toString('utf8')
              .replace(`system: ${shadow.systemPath}\n`, `system: ${live.systemPath}\n`)
              .replace(`user: ${shadow.userPath}\n`, `user: ${live.userPath}\n`));
          }
          add(relative(assets.markerPath), readRegular(instructionAssetPaths({ zylosDir: migrationRoot }).markerPath));
          add('.zylos/instruction-format-version', `${CURRENT_INSTRUCTION_FORMAT_VERSION}\n`);
          clearPendingPrompt();
        } else {
          if (existingUser === null) add(userRelative, originalBytes ?? readRegular(userTemplate));
          if (analysis) {
            try {
              const prompt = writePrompt({ zylosDir: scratch, analysis,
                originalSha256: hash(originalBytes), systemTemplatePath: instructionPaths(DEFAULT_RUNTIME, { zylosDir }).systemPath });
              add(promptRelative, readRegular(prompt.filePath));
            } catch (error) {
              warnings.push(`Could not prepare instruction migration prompt: ${error.message}`);
            }
          }
          const classification = analysis ? ` (classification ${analysis.classification})` : '';
          warnings.push(`Split instruction migration is pending${classification}. Legacy generated files and user rules were preserved.`);
        }
      }
    }

    const settingsBytes = readRegular(path.join(zylosDir, '.claude/settings.json'), { optional: true });
    let settings;
    try {
      settings = settingsBytes === null ? {} : JSON.parse(settingsBytes);
      if (!settings || Array.isArray(settings) || typeof settings !== 'object' ||
          settings.hooks !== undefined && (!settings.hooks || Array.isArray(settings.hooks) || typeof settings.hooks !== 'object')) {
        throw Error('Expected settings and hooks objects');
      }
    } catch (cause) { throw Object.assign(Error('Cannot prepare Claude settings', { cause }), { code: 'SETTINGS_UNREADABLE' }); }
    settings = removeLegacyDashboardHooks(settings, zylosDir);
    const existsWithStaged = file => replacements.some(item => path.join(zylosDir, item.path) === file) || fs.existsSync(file);
    const templateSettings = JSON.parse(readRegular(path.join(templatesDir, '.claude/settings.json')));
    settings = stagers[0](settings, { zylosDir, existsSync: existsWithStaged, stopFailureSupported,
      subagentHooksSupported, templateSettings, cfg: config.state === 'ok' ? config.config : {} });
    add('.claude/settings.json', JSON.stringify(settings, null, 2) + '\n', 'claude_settings', 't02');

    // Dream launches this server in a separate runtime process.
    readRegular(path.join(sourceRoot, 'skills/zylos-memory/scripts/memory-mcp-server.js'));
    const manifest = '.zylos/runtime-env.manifest';
    if (readRegular(path.join(zylosDir, manifest), { optional: true }) === null) {
      add(manifest, readRegular(path.join(templatesDir, 'runtime-env.manifest.example')));
    }
    return { replacements, runtime, homeDir: path.resolve(homeDir), warnings };
  } finally { removeOwnedTree(path.dirname(scratch), scratch); }
}
