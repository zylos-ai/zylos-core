import { componentScheduleDeclarations, formatComponentSchedules } from '../lib/component-schedule-declarations.js';
import { reconcileComponentSchedules } from '../lib/component-schedule-tasks.js';
import { formatInferenceQuotaHint, inferenceQuotaHint } from './component-access.js';
import { assertHostProvider, readProvides, registerProvider } from '../lib/providers.js';
import { toolPath } from '../../skills/comm-bridge/scripts/tool-paths.js';
import { acquireSandboxGatewayUse, ensureSandboxGateway, stopSandboxGatewayIfIdle } from '../lib/sandbox/gateway-lifecycle.js';
/**
 * zylos add - Install a component
 *
 * Check mode (--check): Preview only, no installation
 *   1. Resolve and stage the source → preview metadata and permission selections
 *
 * Terminal mode (default): Full interactive setup
 *   1. Resolve target → download → npm install → manifest → register
 *   2. Collect required config (prompt user)
 *   3. If lifecycle.hooks.configure exists, pipe config JSON to it
 *      Otherwise, write to .env for legacy components
 *   4. Run post-install hook → start PM2 service
 *   5. Print the SKILL.md next-steps, if declared
 *
 * JSON mode (--json): Mechanical installation only
 *   1. Resolve target → download → npm install → manifest → register
 *   2. Output SKILL.md metadata for Claude to handle config/hooks/service
 */

import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { removeOwnedTree } from '../../skills/comm-bridge/scripts/remove-owned-tree.js';
import path from 'node:path';
import { componentSandboxSelected } from '../lib/sandbox/component-command.js';
import { assertComponentAdmission, withComponentAdmission } from '../lib/sandbox/admission.js';
import { reloadSandboxGateway } from '../lib/sandbox/gateway-client.js';
import { grantKey } from '../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { addedPermissions, applyPermissions, describePermissionItems, formatPermissionItems, selectPermissionItems } from '../lib/sandbox/permission-items.js';
import { componentProfilePath } from '../lib/sandbox/policy.js';
import { hashUpgradeProfile, previewComponentProfile, readCaddySandboxProfile, readComponentProfile, readComponentProfileBytes, sandboxInstallEligibility, sandboxInstallNotice, formatSystemPackages } from '../lib/sandbox/profile.js';
import { ensurePrivateDirectory } from '../lib/sandbox/run-record.js';
import { assertHostSkillTarget, assertStagedSourceHash, installStagedDependencies, prepareComponentStaging, promoteStagedComponentToSandbox, removeComponentStaging } from '../lib/sandbox/staging.js';
import { probeSandboxSupport } from '../lib/sandbox/probe.js';
import { execFileSync } from 'node:child_process';
import { ZYLOS_DIR, SKILLS_DIR, COMPONENTS_DIR, BIN_DIR, getZylosConfig, readZylosConfigOrThrow } from '../lib/config.js';
import { loadComponents, updateComponentRegistry, recordedSource, resolveTarget, loadTargetRegistryInfo, outputTask, formatComponentSourceError } from '../lib/components.js';
import { acquireSource, resolveLocalPath } from '../lib/download.js';
import { isGitSourceSpecifier } from '../lib/git-source.js';
import { shellQuote } from '../lib/runtime/session-command.js';
import { sha256File, isValidSha256Hex } from '../lib/checksum.js';
import { generateManifest, saveMergeBaseline } from '../lib/manifest.js';
import { assertComponentCoreVersion } from '../lib/component-core-version.js';
import { parseSkillMd, detectComponentType } from '../lib/skill.js';
import { commandDeclarations, hostRegistrationCommands, rebuildCommandEntries } from '../lib/bin-entries.js';
import { applyCaddyRoutes, checkCaddyRouteMarkers } from '../lib/caddy.js';
import { promptYesNo, prompt, promptSecret } from '../lib/prompts.js';
import { hasConfigureHook } from '../lib/configure-hook.js';
import { runComponentSetup } from '../lib/component-setup.js';
import { readEnvFile } from '../lib/env.js';
import { registerService } from '../lib/service.js';
import { syncSessionShards } from '../lib/sync-session-shards.js';
import { bold, dim, green, red, yellow, cyan, success, error, warn, heading } from '../lib/colors.js';

function printManualCaddyRoutes(result) {
  console.log(`  ${warn('Caddy routes: manual configuration required')}`);
  console.log(`    ${dim(result.message || 'HTTP routes were not configured automatically.')}`);
  if (result.notice) console.log(`    ${warn(result.notice)}`);
  if (result.caddyBin) console.log(`    ${dim(`Binary: ${result.caddyBin}`)}`);
  if (result.caddyfile) console.log(`    ${dim(`Caddyfile: ${result.caddyfile}`)}`);
  console.log('');
  console.log('    If you use your own Caddy server, add this snippet inside your site block:');
  console.log('');
  for (const line of (result.manualConfig || '').split('\n')) {
    console.log(line);
  }
}

/**
 * Main entry: zylos add <target> [--check] [--yes] [--json] [--branch <name>]
 */
export async function addComponent(args, withUpstream = fn => fn(), { syncRuntimeHooks } = {}) {
  const skipConfirm = args.includes('--yes') || args.includes('-y');
  const jsonOutput = args.includes('--json');
  const checkOnly = args.includes('--check');
  const host = args.includes('--host');
  const sandbox = args.includes('--sandbox');
  const approvals = args.filter(arg => arg === '--approve' || arg === '--approve-sandbox');
  const approvalFlag = approvals[0];
  const approval = approvalFlag && args[args.indexOf(approvalFlag) + 1];
  const declines = args.flatMap((arg, index) => arg === '--decline' ? [args[index + 1]] : []);

  // Parse --branch <name> flag
  const branchIndex = args.indexOf('--branch');
  const branch = branchIndex !== -1 ? args[branchIndex + 1] : null;
  if (branchIndex !== -1 && !branch) {
    if (jsonOutput) {
      console.log(JSON.stringify({
        action: 'add', success: false,
        error: 'missing_branch', message: '--branch requires a branch name',
        reply: 'Error: --branch requires a branch name. Example: zylos add lark --branch feature/xxx',
      }, null, 2));
    } else {
      console.error(error('--branch requires a branch name.'));
    }
    process.exit(1);
  }

  // Parse --file <path.tar.gz> [--sha256 <hex> | --trust-file] (#707)
  // Official component delivered as a local tarball: the tarball is only the
  // transport; the component keeps its github-release identity so upgrades
  // work unchanged.
  const fileIndex = args.indexOf('--file');
  const fileArg = fileIndex !== -1 ? args[fileIndex + 1] : null;
  const sha256Index = args.indexOf('--sha256');
  const sha256Arg = sha256Index !== -1 ? args[sha256Index + 1] : null;
  const trustFile = args.includes('--trust-file');

  const fileFlagError = (code, message, details = {}) => {
    if (jsonOutput) {
      console.log(JSON.stringify({
        action: 'add', success: false, error: code, message, ...details,
        reply: `Error: ${message}`,
      }, null, 2));
    } else {
      console.error(error(message));
    }
    process.exit(1);
  };

  if (host && sandbox) fileFlagError('invalid_args', '--host and --sandbox are mutually exclusive.');
  if (approvalFlag === '--approve-sandbox' && (!sandbox || !isValidSha256Hex(approval))) {
    fileFlagError('invalid_sandbox_approval', '--approve-sandbox requires --sandbox and a preview digest.');
  }
  if (approvals.length > 1 || (approvalFlag === '--approve' && !isValidSha256Hex(approval))) {
    fileFlagError('invalid_approval', 'Pass one approval flag with a valid preview digest.');
  }
  if (declines.some(id => !id || id.startsWith('-'))) {
    fileFlagError('invalid_decline', '--decline requires a permission item ID.');
  }
  if (fileIndex !== -1 && !fileArg) {
    fileFlagError('missing_file', '--file requires a path to a .tar.gz archive');
  }
  if (sha256Index !== -1 && !sha256Arg) {
    fileFlagError('missing_sha256', '--sha256 requires a hex digest');
  }
  if (!fileArg && (sha256Arg || trustFile)) {
    fileFlagError('conflict', '--sha256 and --trust-file can only be used together with --file');
  }

  let file = null;
  let fileSha256 = null;
  if (fileArg) {
    if (branch) {
      fileFlagError('conflict', 'Cannot use both --file and --branch. Use one or the other.');
    }
    if (sha256Arg && trustFile) {
      fileFlagError('conflict', 'Use either --sha256 or --trust-file, not both.');
    }
    if (!sha256Arg && !trustFile) {
      fileFlagError('checksum_required', 'Installing from --file requires --sha256 <hex>, or --trust-file to explicitly skip verification.');
    }
    file = resolveLocalPath(fileArg);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      fileFlagError('file_not_found', `File not found: ${file}`);
    }
    if (!/\.(?:tar\.gz|tgz)$/i.test(file)) {
      fileFlagError('invalid_file', `--file requires a .tar.gz archive: ${file}`);
    }
    if (sha256Arg) {
      if (!isValidSha256Hex(sha256Arg)) {
        fileFlagError('invalid_sha256', '--sha256 must be a 64-character hex digest.');
      }
      // Verified before anything is unpacked or written — a mismatch leaves no residue
      fileSha256 = sha256Arg.toLowerCase();
      const actual = sha256File(file);
      if (actual !== fileSha256) {
        fileFlagError('checksum_mismatch', `sha256 mismatch for ${file}\n  expected: ${fileSha256}\n  actual:   ${actual}`);
      }
    }
  }

  // Find target (skip flags and their values)
  const flagsWithValues = new Set(['--branch', '--file', '--sha256', '--approve', '--approve-sandbox', '--decline']);
  const skipNext = new Set();
  const target = args.find((a, i) => {
    if (skipNext.has(i)) return false;
    if (flagsWithValues.has(a)) { skipNext.add(i + 1); return false; }
    return !a.startsWith('-');
  });

  if (!target) {
    printUsage();
    process.exit(1);
  }

  const gitTarget = isGitSourceSpecifier(target);
  if (gitTarget && file) {
    fileFlagError('conflict', '--file requires an official component name.');
    return;
  }
  const install = () => addTarget(target, { branch, file, fileSha256, gitTarget, fileFlagError, skipConfirm, jsonOutput,
    checkOnly, sandbox, host, approval, declines, syncRuntimeHooks });
  return gitTarget ? install() : withUpstream(install);
}

async function addTarget(target, { branch, file, fileSha256, gitTarget, fileFlagError, skipConfirm, jsonOutput,
  checkOnly, sandbox, host, approval, declines, syncRuntimeHooks }) {
  const resolved = await resolveTarget(target, { branch, file });
  if (gitTarget && resolved.resolutionError) {
    fileFlagError('invalid_args', resolved.resolutionError);
    return;
  }
  const installSpecifier = gitTarget ? shellQuote(resolved.installTarget) : resolved.installTarget;
  const branchTarget = gitTarget ? installSpecifier : resolved.name;
  if (['internal', 'void', 'dashboard'].includes(resolved.name)) {
    fileFlagError('reserved_name', `Component name "${resolved.name}" is reserved for a built-in channel.`);
    return;
  }

  // Validate: --branch conflicts with explicit @version in target
  // (resolved.version may be auto-populated by fetchLatestTag for registry components)
  const hasExplicitVersion = !gitTarget && target.includes('@') && !target.startsWith('http');
  if (branch && hasExplicitVersion) {
    if (jsonOutput) {
      console.log(JSON.stringify({
        action: 'add', component: target, success: false,
        error: 'conflict', message: 'Cannot specify both @version and --branch',
        reply: 'Error: cannot use both @version and --branch. Use one or the other.',
      }, null, 2));
    } else {
      console.error(error('Cannot specify both @version and --branch. Use one or the other.'));
    }
    process.exit(1);
  }

  if (branch && !gitTarget && !resolved.registryMiss && resolved.source?.type !== 'github-release') {
    if (jsonOutput) {
      console.log(JSON.stringify({
        action: 'add', component: target, success: false,
        error: 'conflict', message: '--branch requires a GitHub or Git source',
        reply: 'Error: --branch requires a GitHub or Git source.',
      }, null, 2));
    } else {
      console.error(error('--branch requires a GitHub or Git source.'));
    }
    process.exit(1);
  }

  if (resolved.registryMiss || (!gitTarget && !resolved.repo && !resolved.source)) {
    const hints = [];
    if (resolved.registryMiss) {
      hints.push('If it is on GitHub, use the full name: zylos add <owner>/<repo>');
      if (resolved.registryError) {
        hints.push(`Could not load the remote component registry (${resolved.registryError}); checked the local component list only.`);
      }
    }
    const message = resolved.resolutionError || [`Unknown component: ${target}`, ...hints].join('\n');
    if (jsonOutput) {
      console.log(JSON.stringify({
        action: 'add_check', component: target, success: false,
        error: resolved.resolutionError ? 'invalid_local_source' : 'not_found', message,
        reply: resolved.resolutionError
          ? message
          : [`Component "${target}" not found. Use "search <keyword>" to find available components.`, ...hints].join('\n'),
      }, null, 2));
    } else {
      console.error(error(message));
      if (!resolved.resolutionError) console.log(dim('Use "zylos search <keyword>" to find available components.'));
    }
    process.exit(1);
  }

  // File delivery is audit-only metadata: recorded in components.json but
  // never consulted by add/upgrade decisions.
  if (resolved.acquisition) {
    resolved.deliveredVia = {
      type: 'file',
      path: resolved.acquisition.path,
      sha256: fileSha256,
      verified: Boolean(fileSha256),
      at: new Date().toISOString(),
    };
  }

  // 2. Check if already installed
  const components = loadComponents();
  if (components[resolved.name]) {
    if (jsonOutput) {
      console.log(JSON.stringify({
        action: 'add_check', component: resolved.name, success: true,
        alreadyInstalled: true, version: components[resolved.name].version,
        reply: `${resolved.name} is already installed (v${components[resolved.name].version}). Use "upgrade ${resolved.name}" to update.`,
      }, null, 2));
    } else {
      console.log(warn(`${bold(resolved.name)} is already installed (${bold('v' + components[resolved.name].version)}).`));
      console.log(dim('Use "zylos upgrade" to update.'));
    }
    process.exit(0);
  }

  // 3. Gather component info from registry
  const regInfo = await loadTargetRegistryInfo(resolved);

  const interactiveHost = !skipConfirm && !jsonOutput && process.stdin.isTTY;
  const needsPreview = sandbox || checkOnly || approval || declines.length || interactiveHost;
  if (resolved.source) {
    // An explicit Host reinstall must clear any sandbox profile left by uninstall.
    const autoRouted = !needsPreview && (host
      ? componentSandboxSelected(ZYLOS_DIR, resolved.name)
      : probeSandboxSupport().ok);
    if (needsPreview || autoRouted) {
      return addStagedComponent(resolved, {
        branch, jsonOutput, checkOnly, skipConfirm, requestedMode: sandbox ? 'sandbox' : host ? 'host' : undefined,
        autoRouted, approval, declines, regInfo, fileFlagError, syncRuntimeHooks,
      });
    }
  }

  // 4. Check-only mode: show component info without installing
  if (checkOnly) {
    const noRelease = !resolved.source;
    const fetchFailed = noRelease && resolved.fetchError;
    if (jsonOutput) {
      const output = {
        action: 'add_check', component: resolved.name, success: !noRelease,
        alreadyInstalled: false,
        version: branch ? null : (resolved.version || null),
        branch: branch || null,
        description: regInfo.description || null,
        type: regInfo.type || null,
        repo: resolved.repo,
        source: resolved.source,
        deliveredVia: resolved.deliveredVia || null,
        isThirdParty: resolved.isThirdParty || false,
      };
      let reply = componentPreviewReply(resolved, output);
      if (fetchFailed) {
        output.error = resolved.fetchErrorCode || 'fetch_failed';
        output.message = resolved.fetchError;
        reply += `\n\nCould not check for releases: ${resolved.fetchError}`;
      } else if (noRelease) {
        output.error = 'no_release';
        output.message = `No release found for ${resolved.name}`;
        reply += `\n\nNo release found. Use "add ${branchTarget} --branch main" to install from branch.`;
      } else {
        let confirmTarget = resolved.repo && !branch && resolved.version
          ? `${resolved.name}@${resolved.version}`
          : installSpecifier;
        if (branch) confirmTarget += ` --branch ${branch}`;
        if (resolved.deliveredVia) {
          confirmTarget += ` --file ${resolved.deliveredVia.path}`;
          confirmTarget += resolved.deliveredVia.verified ? ` --sha256 ${resolved.deliveredVia.sha256}` : ' --trust-file';
        }
        reply += `\n\nReply "add ${confirmTarget} confirm" to install.`;
      }
      output.reply = reply;
      console.log(JSON.stringify(output, null, 2));
    } else {
      const versionInfo = branch ? ` (branch: ${bold(branch)})` : (resolved.version ? `@${bold(resolved.version)}` : '');
      console.log(`\n${heading('Component:')} ${bold(resolved.name)}${versionInfo}`);
      console.log(`${heading(resolved.sourceHeading)} ${dim(resolved.sourceLabel)}`);
      if (resolved.deliveredVia) {
        console.log(`${heading('File:')} ${dim(resolved.deliveredVia.path)}`);
        console.log(`${heading('Checksum:')} ${resolved.deliveredVia.verified ? green('sha256 verified') : warn('NOT VERIFIED (--trust-file)')}`);
      }
      if (resolved.isThirdParty) {
        console.log(warn('Third-party component — not verified by Zylos team.'));
      }
      if (regInfo.description) console.log(`${heading('Description:')} ${regInfo.description}`);
      if (regInfo.type) console.log(`${heading('Type:')} ${regInfo.type}`);
      if (fetchFailed) {
        console.log(`\n${error(`Could not check for releases: ${resolved.fetchError}`)}`);
      } else if (noRelease) {
        console.log(`\n${warn('No release found for this component.')}`);
        console.log(dim(`Use "zylos add ${branchTarget} --branch main" to install from a branch.`));
      } else {
        let installTarget = resolved.repo && !branch && resolved.version
          ? `${resolved.name}@${resolved.version}`
          : installSpecifier;
        if (branch) installTarget += ` --branch ${branch}`;
        if (resolved.deliveredVia) {
          installTarget += ` --file ${resolved.deliveredVia.path}`;
          installTarget += resolved.deliveredVia.verified ? ` --sha256 ${resolved.deliveredVia.sha256}` : ' --trust-file';
        }
        console.log(`\n${dim(`Run "zylos add ${installTarget} --yes" to install.`)}`);
      }
    }
    return;
  }

  // 5. Display component info (terminal only)
  if (!jsonOutput) printComponentInfo(resolved, { ...regInfo, branch, version: resolved.version });

  // 6. User confirmation (skip in JSON mode — confirmation handled at application layer)
  if (!skipConfirm && !jsonOutput) {
    console.log('');
    const confirmed = await promptYesNo('Proceed with installation? [Y/n]: ', true);
    if (!confirmed) {
      console.log(dim('Installation cancelled.'));
      return;
    }
  }

  // Check before acquiring the package or placing any installation files.
  // The check applies even when the new package declares no HTTP routes.
  const markerCheck = checkCaddyRouteMarkers(resolved.name);
  if (!markerCheck.success) {
    if (jsonOutput) {
      console.log(JSON.stringify({
        action: 'add', component: resolved.name, success: false,
        error: 'invalid_caddy_markers', message: markerCheck.error,
        reply: `Cannot install ${resolved.name}: ${markerCheck.error}`,
      }, null, 2));
    } else {
      console.error(error(`Cannot install ${resolved.name}: ${markerCheck.error}`));
    }
    process.exit(1);
  }

  // 7. Download
  const skillDir = path.join(SKILLS_DIR, resolved.name);

  if (fs.existsSync(skillDir)) {
    if (jsonOutput) {
      console.log(JSON.stringify({
        action: 'add', component: resolved.name, success: false,
        error: 'skill_dir_exists', message: `Skill directory already exists: ${skillDir}. Remove it first or use "zylos upgrade".`,
        reply: `Cannot install ${resolved.name}: skill directory already exists. Use "upgrade ${resolved.name}" instead.`,
      }, null, 2));
    } else {
      console.error(`\n${error(`Skill directory already exists: ${dim(skillDir)}`)}`);
      console.error(dim('Remove it first or use "zylos upgrade".'));
    }
    process.exit(1);
  }

  const downloadLabel = branch ? `${resolved.name} (branch: ${branch})` : resolved.name;
  if (!jsonOutput) console.log(`\n${cyan('Downloading')} ${bold(downloadLabel)}...`);

  let downloadResult;
  if (!resolved.source) {
    // No release tag found and no --branch specified
    const errType = resolved.fetchError ? (resolved.fetchErrorCode || 'fetch_failed') : 'no_release';
    const errMsg = resolved.fetchError
      ? `Could not check for releases: ${resolved.fetchError}`
      : `No release found for ${resolved.name}.`;
    if (jsonOutput) {
      console.log(JSON.stringify({
        action: 'add', component: resolved.name, success: false,
        error: errType, message: resolved.fetchError ? errMsg : `${errMsg} Use --branch to install from a branch.`,
        reply: resolved.fetchError ? errMsg : `${errMsg} Use "add ${branchTarget} --branch main" to install from the main branch.`,
      }, null, 2));
    } else {
      console.error(error(errMsg));
      if (!resolved.fetchError) console.log(dim(`Use "zylos add ${branchTarget} --branch main" to install from the main branch.`));
    }
    process.exit(1);
  }
  // Identity/transport split: acquisition (when present) says where the bytes
  // come from this once; resolved.source stays the persisted identity.
  downloadResult = await acquireSource(resolved.acquisition || resolved.source, skillDir);

  if (!downloadResult.success) {
    const message = formatComponentSourceError(downloadResult.error, downloadResult.errorCode);
    if (jsonOutput) {
      console.log(JSON.stringify({
        action: 'add', component: resolved.name, success: false,
        error: downloadResult.errorCode || 'download_failed', message: `Download failed: ${message}`,
        reply: `Failed to download ${resolved.name}: ${message}`,
      }, null, 2));
    } else {
      console.error(error(`Download failed: ${message}`));
    }
    cleanup(skillDir);
    process.exit(1);
  }

  await installAcquiredComponent(resolved, skillDir, skipConfirm, jsonOutput, branch, downloadResult, { syncRuntimeHooks, fileFlagError });
}

async function installAcquiredComponent(resolved, skillDir, skipConfirm, jsonOutput, branch, downloadResult, options) {
  if (!jsonOutput) console.log(`  ${success('Download complete.')}`);

  try {
    if (!options.stagedHost) assertComponentCoreVersion(skillDir);
    const declaration = readProvides(skillDir);
    if (declaration && componentSandboxSelected(ZYLOS_DIR, resolved.name)) {
      assertHostProvider({ provides: declaration });
    }
  } catch (err) {
    cleanup(skillDir);
    options.fileFlagError(err.code || 'INVALID_PROVIDES', err.message, err.details);
    return;
  }

  // 8. Commit the authoritative install baseline (manifest + originals)
  try {
    const manifest = generateManifest(skillDir);
    saveMergeBaseline(skillDir, skillDir, manifest);
  } catch (err) {
    if (!jsonOutput) console.log(`  ${warn(`Could not save install baseline: ${err.message}`)}`);
  }

  // 9. Detect component type and install accordingly
  const componentType = detectComponentType(skillDir);

  if (componentType === 'declarative') {
    await installDeclarative(resolved, skillDir, skipConfirm, jsonOutput, branch, downloadResult, options);
  } else {
    installAI(resolved, skillDir, branch, downloadResult);
  }
}

function printComponentInfo(resolved, { branch, version, description, type }) {
  const versionInfo = branch ? ` (branch: ${bold(branch)})` : (version ? `@${bold(version)}` : '');
  console.log(`\n${heading('Component:')} ${bold(resolved.name)}${versionInfo}`);
  console.log(`${heading(resolved.sourceHeading)} ${dim(resolved.sourceLabel)}`);

  if (resolved.deliveredVia) {
    console.log(`${heading('File:')} ${dim(resolved.deliveredVia.path)}`);
    console.log(`${heading('Checksum:')} ${resolved.deliveredVia.verified ? green('sha256 verified') : warn('NOT VERIFIED (--trust-file)')}`);
  }

  if (resolved.isThirdParty) {
    console.log(warn('Third-party component — not verified by Zylos team.'));
  }

  if (description) console.log(`${heading('Description:')} ${description}`);
  if (type) console.log(`${heading('Type:')} ${type}`);
}

function componentPreviewReply(resolved, { branch, version, description, type }) {
  const lines = [resolved.name + (branch ? ` (branch: ${branch})` : version ? ` (v${version})` : '')];
  if (description) lines.push(description);
  lines.push(`Type: ${type || 'unknown'}`, `${resolved.sourceReplyLabel}: ${resolved.sourceLabel}`);
  if (resolved.deliveredVia) {
    const { path, verified } = resolved.deliveredVia;
    lines.push(`File: ${path}`, `Checksum: ${verified ? 'sha256 verified' : 'NOT VERIFIED (--trust-file)'}`);
  }
  if (resolved.isThirdParty) lines.push('Warning: Third-party component');
  return lines.join('\n');
}

function installPermissionSummary(items, declines, sandbox) {
  const lines = [`Installation mode: ${sandbox ? 'Sandbox' : 'Host'}`];
  if (!items.length) return [...lines, 'No additional permissions requested.'].join('\n');
  lines.push('Requested permissions:', formatPermissionItems(items, declines));
  return lines.join('\n');
}

async function addStagedComponent(resolved, {
  branch, jsonOutput, checkOnly, skipConfirm, requestedMode, autoRouted, approval, declines, regInfo, fileFlagError, syncRuntimeHooks,
}) {
  const name = resolved.name;
  const skillDir = path.join(SKILLS_DIR, name);
  const profileFile = componentProfilePath(ZYLOS_DIR, name);
  let sandbox = requestedMode === 'sandbox';
  let staged, failure, releaseGateway, restoreProfile, hostPublished = false;
  try {
    staged = await prepareComponentStaging({
      root: ZYLOS_DIR, name, opId: randomUUID(), source: resolved.acquisition || resolved.source, host: true,
      finalDir: skillDir, sandboxRequested: sandbox,
    });
    if (resolved.deliveredVia?.verified && resolved.deliveredVia.sha256 !== staged.artifactSha256) {
      throw new Error('The staged archive does not match the verified checksum');
    }
    assertComponentCoreVersion(staged.directory, { skillContent: staged.skillContent });
    const preview = previewComponentProfile(ZYLOS_DIR, name, staged.directory, staged.skill);
    let install = sandboxInstallEligibility(preview.manifest);
    let providerError;
    if (install.sandboxAllowed) {
      try { assertHostProvider(staged.skill?.frontmatter); }
      catch (cause) {
        if (cause.code !== 'PROVIDER_HOST_REQUIRED') throw cause;
        providerError = cause;
        install = { sandboxAllowed: false, reason: cause.code };
      }
    }
    let configured;
    try { configured = readZylosConfigOrThrow(); }
    catch (err) {
      if (requestedMode === undefined) throw err;
      configured = {};
    }
    if (requestedMode === undefined && Object.hasOwn(configured, 'sandbox_new_components_default') && typeof configured.sandbox_new_components_default !== 'boolean') {
      throw new Error('Invalid sandbox_new_components_default in .zylos/config.json: expected boolean.');
    }
    const defaultMode = configured.sandbox_new_components_default === true && install.sandboxAllowed ? 'sandbox' : 'host';
    const mode = requestedMode ?? defaultMode;
    sandbox = mode === 'sandbox';
    if (sandbox && staged.sandboxProblem) {
      const { code, message } = staged.sandboxProblem;
      throw Object.assign(new Error(message + ' Use --host to install on the Host.'), { code });
    }
    if (sandbox && providerError) throw providerError;
    if (sandbox && !install.sandboxAllowed) {
      const { reason } = install;
      throw Object.assign(new Error(`Cannot install ${name} in a sandbox (${reason}).`), {
        code: reason, details: { reason },
      });
    }
    if (sandbox) staged = promoteStagedComponentToSandbox(ZYLOS_DIR, name, staged);
    preview.profile.enabled = sandbox;
    preview.profile.mount.persistentHome = sandbox && preview.manifest.persistentHome;
    const empty = { requests: { env: [], domains: [], publicWeb: [] }, dashboardApi: [] };
    const items = describePermissionItems(addedPermissions(empty, preview, preview.profile), { sandbox });
    const { selected } = selectPermissionItems(items, declines, { sandbox });
    const defaultInstallProfile = preview.profile;
    const { targetProfile } = applyPermissions(ZYLOS_DIR, name, defaultInstallProfile, selected);
    preview.profile = targetProfile;
    preview.dashboardApi = preview.dashboardApi.map(item => ({
      ...item,
      selected: item.selected || items.some(permission => permission.kind === 'dashboard' &&
        grantKey(permission.value) === grantKey(item) && (permission.hostDefault || selected.includes(permission))),
    }));
    const targetProfileHash = hashUpgradeProfile(targetProfile);
    const { artifactSha256, sourceTreeSha256, skillTargetSha256 } = staged;
    const approvalInputs = [artifactSha256, sourceTreeSha256, targetProfileHash];
    if (skillTargetSha256 !== null) approvalInputs.push(skillTargetSha256);
    const approvalDigest = createHash('sha256').update(JSON.stringify(approvalInputs)).digest('hex');
    const schedules = componentScheduleDeclarations(staged.skill).map(schedule => ({ ...schedule, mode }));
    const automaticHost = autoRouted && !sandbox;
    if (checkOnly || (!approval && !automaticHost && !skipConfirm)) {
      const message = 'Review the installation preview and pass its digest with --approve to confirm the selected permissions.';
      const version = branch ? null : resolved.version || staged.skill?.frontmatter?.version || readVersionFile(staged.directory);
      const metadata = {
        alreadyInstalled: false, version, branch: branch || null, mode, defaultMode,
        description: staged.skill?.frontmatter?.description || regInfo.description || null,
        type: staged.skillContent === null ? 'ai' : 'declarative', repo: resolved.repo, source: resolved.source,
        deliveredVia: resolved.deliveredVia || null, isThirdParty: Boolean(resolved.isThirdParty),
        ...preview, ...(schedules.length && { schedules }), items, install, sandboxNotice: sandboxInstallNotice(preview.manifest), artifactSha256, sourceTreeSha256, targetProfileHash, approvalDigest,
      };
      const previewOnly = checkOnly || jsonOutput || !process.stdin.isTTY;
      const packages = sandbox && metadata.sandboxNotice === 'SYSTEM_PACKAGES_DECLARED' ? formatSystemPackages(preview.manifest.systemPackages) : '';
      const systemPackagesNotice = 'Notice: declared system packages' + (packages ? ' (' + packages + ')' : '') + ' may need to be installed on the Host for sandbox use.';
      if (jsonOutput) console.log(JSON.stringify({
        action: sandbox ? 'add_sandbox_preview' : 'add_check', component: name,
        success: true, approvalRequired: true, ...metadata,
        reply: [componentPreviewReply(resolved, metadata), ...formatComponentSchedules(schedules), installPermissionSummary(items, declines, sandbox),
          ...(sandbox && metadata.sandboxNotice === 'NO_SANDBOX_SECTION' ? ['Notice: this component did not declare sandbox permissions. The sandbox defaults to denying environment variables, network domains, and public web routes.'] : []),
          ...(sandbox && metadata.sandboxNotice === 'SYSTEM_PACKAGES_DECLARED' ? [systemPackagesNotice] : []), message].join('\n\n'),
      }, null, 2));
      else {
        printComponentInfo(resolved, metadata);
        for (const line of formatComponentSchedules(schedules)) console.log(line);
        console.log(installPermissionSummary(items, declines, sandbox));
        if (sandbox && metadata.sandboxNotice === 'NO_SANDBOX_SECTION') {
          console.log('Notice: this component did not declare sandbox permissions. The sandbox defaults to denying environment variables, network domains, and public web routes.');
        } else if (sandbox && metadata.sandboxNotice === 'SYSTEM_PACKAGES_DECLARED') {
          console.log(systemPackagesNotice);
        }
        if (previewOnly) {
          console.log('Approval digest: ' + approvalDigest);
          const replacement = checkOnly ? ' in place of --check' : '';
          console.log('Run again with --approve ' + approvalDigest + replacement + ' and keep all other arguments.');
        }
      }
      if (previewOnly) return;
      if (!sandbox && selected.length) {
        console.log('Terminal confirmation uses the default Host permissions. ' + message);
      }
      const question = sandbox ? 'Approve this sandbox profile and install?' : 'Proceed with installation?';
      if (!await promptYesNo(question + ' [y/N]: ', false)) return;
    } else if (approval && approval.toLowerCase() !== approvalDigest) {
      throw Object.assign(new Error('Approval no longer matches the staged artifact and profile. Review a new preview.'),
        { code: sandbox ? 'sandbox_install_failed' : 'approval_mismatch' });
    }
    if (automaticHost && !skipConfirm && !jsonOutput &&
        !await promptYesNo('Proceed with installation? [Y/n]: ', true)) return;
    const markers = checkCaddyRouteMarkers(name);
    if (!markers.success) throw new Error(markers.error);
    assertStagedSourceHash(staged.directory, sourceTreeSha256, { hostRules: !sandbox });
    const assertNotInstalled = () => {
      assertComponentAdmission(ZYLOS_DIR, name);
      if (Object.hasOwn(loadComponents(), name) || fs.lstatSync(skillDir, { throwIfNoEntry: false })) {
        throw new Error('Component is already installed');
      }
    };
    if (!sandbox) {
      withHostInstallAdmission(name, () => {
        assertNotInstalled();
        assertHostSkillTarget(staged.directory, skillDir, skillTargetSha256);
        if ((approval && selected.length) || fs.lstatSync(profileFile, { throwIfNoEntry: false })) {
          restoreProfile = replaceInstallProfile(name, profileFile, approval ? targetProfile : defaultInstallProfile);
        }
        fs.mkdirSync(path.dirname(skillDir), { recursive: true });
        fs.renameSync(staged.directory, skillDir);
        hostPublished = true;
        fs.chmodSync(skillDir, staged.directoryMode);
      });
      const acquired = staged.downloadResult;
      removeComponentStaging(ZYLOS_DIR, name, staged.staging);
      staged = undefined;
      await installAcquiredComponent(resolved, skillDir, skipConfirm, jsonOutput, branch, acquired,
        { syncRuntimeHooks, stagedHost: true, fileFlagError });
      return;
    }

    releaseGateway = await acquireSandboxGatewayUse(ZYLOS_DIR);
    await ensureSandboxGateway(ZYLOS_DIR);
    await installStagedDependencies({
      root: ZYLOS_DIR, name, staging: staged.staging, domains: targetProfile.network.allowDomains,
    }, { stdio: jsonOutput ? ['ignore', 'ignore', 'ignore'] : 'inherit' });
    withComponentAdmission(ZYLOS_DIR, name, () => {
      assertNotInstalled();
      assertStagedSourceHash(staged.directory, sourceTreeSha256);
      restoreProfile = replaceInstallProfile(name, profileFile, targetProfile);
    });

    // Publish the profile to the gateway before making installed code visible.
    const profileStillApproved = () => {
      try { return hashUpgradeProfile(readComponentProfile(ZYLOS_DIR, name)) === targetProfileHash; }
      catch (cause) { if (cause.code === 'ENOENT') return false; throw cause; }
    };
    try {
      const reloaded = await reloadSandboxGateway(ZYLOS_DIR, 'component:' + name);
      if (reloaded.status !== 200) throw new Error('Sandbox gateway did not load the approved profile');
      withComponentAdmission(ZYLOS_DIR, name, () => {
        assertNotInstalled();
        if (!profileStillApproved()) throw new Error('The approved sandbox profile changed before installation');
        fs.mkdirSync(path.dirname(skillDir), { recursive: true });
        fs.renameSync(staged.directory, skillDir);
        try { saveMergeBaseline(skillDir, skillDir, generateManifest(skillDir)); }
        catch (cause) {
          if (!jsonOutput) console.log(warn('Could not save install baseline: ' + cause.message));
        }
      });
    } catch (cause) {
      const restored = withComponentAdmission(ZYLOS_DIR, name, () => {
        assertComponentAdmission(ZYLOS_DIR, name);
        if (!profileStillApproved() || Object.hasOwn(loadComponents(), name) || fs.existsSync(skillDir)) return false;
        return restoreProfile();
      });
      if (restored) await reloadSandboxGateway(ZYLOS_DIR, 'component:' + name);
      throw cause;
    }
    removeComponentStaging(ZYLOS_DIR, name, staged.staging);
    const acquired = staged.downloadResult;
    staged = undefined;
    await installDeclarative(resolved, skillDir, skipConfirm, jsonOutput, branch, acquired, { staged: true, syncRuntimeHooks });
  } catch (cause) {
    if (!sandbox && (hostPublished || restoreProfile)) {
      withHostInstallAdmission(name, () => {
        if (Object.hasOwn(loadComponents(), name)) return;
        if (hostPublished) cleanup(skillDir);
        restoreProfile?.();
      });
    }
    failure = cause;
  } finally {
    try {
      if (staged) removeComponentStaging(ZYLOS_DIR, name, staged.staging);
    } finally {
      if (releaseGateway) {
        releaseGateway();
        try { await stopSandboxGatewayIfIdle(ZYLOS_DIR); }
        catch { console.error('Could not reclaim the idle sandbox gateway'); }
      }
    }
  }
  if (failure) fileFlagError(failure.code || (sandbox ? 'sandbox_install_failed' : 'host_install_failed'), failure.message,
    failure.blockedDomains ? { ...failure.details, blockedDomains: failure.blockedDomains } : failure.details);
}

// Match uninstall's admission handling on hosts without Linux flock.
function withHostInstallAdmission(name, operation) {
  if (process.platform === 'linux') return withComponentAdmission(ZYLOS_DIR, name, operation);
  return operation();
}

function replaceInstallProfile(name, profileFile, profile) {
  let previous;
  try { previous = readComponentProfileBytes(ZYLOS_DIR, name); }
  catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'INVALID_SANDBOX_PROFILE') throw error;
  }
  const written = writeInstallProfile(profileFile, JSON.stringify(profile, null, 2) + '\n');
  return () => {
    const current = fs.lstatSync(profileFile, { throwIfNoEntry: false });
    if (current?.ino !== written.ino || current.dev !== written.dev) return false;
    if (previous) writeInstallProfile(profileFile, previous);
    else fs.unlinkSync(profileFile);
    return true;
  };
}

function writeInstallProfile(profileFile, contents) {
  for (const dir of ['sandbox', 'sandbox/profiles', 'sandbox/profiles/components']) {
    ensurePrivateDirectory(path.join(ZYLOS_DIR, dir));
  }
  const temporary = profileFile + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600 });
    const written = fs.lstatSync(temporary);
    fs.renameSync(temporary, profileFile);
    return written;
  } finally {
    try { fs.unlinkSync(temporary); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

/**
 * Install a declarative component (has SKILL.md).
 * Terminal mode: full interactive setup (config → hooks → service start).
 * JSON mode: mechanical install only, outputs metadata for Claude.
 */
async function installDeclarative(resolved, skillDir, skipConfirm, jsonOutput, branch, acquired,
  { staged = false, syncRuntimeHooks, stagedHost = false, fileFlagError } = {}) {
  if (!jsonOutput) console.log(`\n${heading('Installing (declarative)...')}`);

  const skill = parseSkillMd(skillDir);
  const fm = skill?.frontmatter || {};
  let schedules;
  try {
    schedules = componentScheduleDeclarations(skill);
  } catch (cause) {
    const failure = Object.assign(new Error(cause.message), { code: 'INVALID_SKILL_MD' });
    if (stagedHost || staged) throw failure;
    cleanup(skillDir);
    fileFlagError(failure.code, failure.message);
    return;
  }
  const lifecycle = fm.lifecycle || {};
  const config = fm.config || {};
  const hooks = lifecycle.hooks || {};
  const configureHook = hasConfigureHook(hooks) ? hooks.configure : null;
  const nextSteps = fm['next-steps'] || fm.nextSteps || null;

  // Resolve version: prefer resolved tag, then SKILL.md frontmatter, then package.json
  // When installing from branch, skip resolved.version (it may be auto-populated
  // by fetchLatestTag and doesn't reflect the actual branch code)
  const componentVersion = (branch ? null : resolved.version)
    || fm.version
    || readVersionFile(skillDir)
    || (() => {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(skillDir, 'package.json'), 'utf8'));
        return pkg.version;
      } catch { return null; }
    })()
    || '0.0.0';

  // Step 1: npm install
  if (!staged && lifecycle.npm) {
    const pkgJson = path.join(skillDir, 'package.json');
    if (fs.existsSync(pkgJson)) {
      if (!jsonOutput) console.log(`  ${cyan('Installing npm dependencies...')}`);
      try {
        const args = ['install', '--omit=dev'];
        if (componentSandboxSelected(ZYLOS_DIR, resolved.name)) args.push('--ignore-scripts');
        execFileSync(toolPath('npm'), args, {
          cwd: skillDir,
          stdio: jsonOutput ? 'pipe' : 'inherit',
          timeout: 300000,
        });
        if (!jsonOutput) console.log(`  ${success('npm install complete.')}`);
      } catch (err) {
        if (stagedHost) {
          throw Object.assign(new Error(`npm install failed: ${err.message}`), { code: 'npm_install_failed' });
        }
        if (jsonOutput) {
          console.log(JSON.stringify({
            action: 'add', component: resolved.name, success: false,
            error: 'npm_install_failed', message: `npm install failed: ${err.message}`,
            reply: `Failed to install ${resolved.name}: npm install failed.`,
          }, null, 2));
        } else {
          console.error(`  ${error(`npm install failed: ${err.message}`)}`);
        }
        cleanup(skillDir);
        process.exit(1);
      }
    }
  }

  // Step 2: Create data directory
  const dataDir = path.join(COMPONENTS_DIR, resolved.name);
  fs.mkdirSync(dataDir, { recursive: true });
  if (!jsonOutput) console.log(`  ${dim('Data directory:')} ${dim(dataDir)}`);

  // Step 3: Update components.json
  const componentEntry = {
    version: componentVersion,
    repo: resolved.repo,
    type: 'declarative',
    isThirdParty: resolved.isThirdParty,
    installedAt: new Date().toISOString(),
    skillDir,
    dataDir,
    source: recordedSource(resolved.source, acquired),
  };
  if (branch) componentEntry.branch = branch;
  if (resolved.deliveredVia) componentEntry.deliveredVia = resolved.deliveredVia;
  try {
    componentEntry.commandBins = (staged ? commandDeclarations(skillDir) : hostRegistrationCommands(skillDir)) ?? {};
    registerProvider(resolved.name, readProvides(skillDir), () => updateComponentRegistry({ set: { [resolved.name]: componentEntry } }));
  } catch (err) {
    cleanup(skillDir);
    throw err;
  }

  let entryError;
  try { rebuildCommandEntries(ZYLOS_DIR); }
  catch (cause) { entryError = cause; }
  if (schedules.length) {
    try {
      withHostInstallAdmission(resolved.name, () => {
        assertComponentAdmission(ZYLOS_DIR, resolved.name);
        if (Object.hasOwn(loadComponents(), resolved.name)) reconcileComponentSchedules(ZYLOS_DIR, resolved.name, schedules);
      });
    } catch (cause) {
      entryError ??= Object.assign(new Error('Component installed, but its scheduled tasks could not be created: ' + cause.message),
        { code: 'SCHEDULE_RECONCILE_FAILED' });
    }
  }
  const commands = !staged && !entryError ? Object.keys(componentEntry.commandBins) : [];
  if (!jsonOutput) {
    for (const command of commands) console.log(`  ${success(`CLI command: ${bold(command)}`)}`);
  }
  // Host hooks and services started by this install inherit the bin directory.
  if (!staged && Object.keys(componentEntry.commandBins).length) {
    const entries = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    process.env.PATH = [BIN_DIR, ...entries.filter(entry => entry !== BIN_DIR)].join(path.delimiter);
  }

  // Step 5: Apply Caddy routes (if declared)
  const httpRoutes = fm.http_routes || fm['http_routes'];
  const caddyProfile = readCaddySandboxProfile(ZYLOS_DIR, resolved.name);
  let caddyResult = null;
  if (caddyProfile?.enabled || (!staged && Array.isArray(httpRoutes) && httpRoutes.length > 0)) {
    try {
      caddyResult = applyCaddyRoutes(resolved.name, httpRoutes, { profile: caddyProfile });
    } catch (err) {
      caddyResult = { success: false, action: 'skipped', error: `Caddy route step skipped: ${err.message}`, portSource: 'default' };
    }
    if (!jsonOutput) {
      if (caddyResult.success) {
        console.log(`  ${success(`Caddy routes: ${caddyResult.action}`)}`);
      } else if (caddyResult.action === 'manual_required') {
        printManualCaddyRoutes(caddyResult);
      } else if (caddyResult.action === 'skipped') {
        console.log(`  ${warn(`Caddy routes: skipped (${caddyResult.error})`)}`);
      } else {
        console.log(`  ${error(`Caddy routes: failed (${caddyResult.error})`)}`);
      }
      if (caddyResult.notice && caddyResult.action !== 'manual_required') console.log(`  ${warn(caddyResult.notice)}`);
    }
  }

  const requiredConfig = config.required;
  const runSetup = (values, configureEmpty, stdio) => runComponentSetup({
    name: resolved.name, skillDir, dataDir, hooks, values, configureEmpty, stdio,
    ...(!jsonOutput && { log: message => console.log(`  ${message}`) }),
  });

  // JSON mode leaves setup requiring user-supplied values to the caller.
  if (jsonOutput) {
    const awaitingConfiguration = Array.isArray(requiredConfig) && requiredConfig.length > 0;
    const setupRequired = awaitingConfiguration || !staged;
    const next = `zylos component setup ${resolved.name}`;
    const { configureResult, postInstallResult } = setupRequired
      ? { configureResult: null, postInstallResult: null }
      : runSetup({}, true, 'ignore');
    const sessionShardsSync = await syncSessionShards(ZYLOS_DIR, syncRuntimeHooks);
    let reply = branch
      ? `${resolved.name} installed (branch: ${branch})`
      : `${resolved.name} installed (v${componentVersion})`;
    if (Array.isArray(requiredConfig) && requiredConfig.length > 0) {
      const names = requiredConfig.map(c => typeof c === 'string' ? c : c.name);
      reply += `\nRequired config: ${names.join(', ')}`;
    }
    if (setupRequired) {
      if (awaitingConfiguration) reply += `\nCollect the required configuration and pass it as stdin JSON to ${next}.`;
    }
    if (nextSteps) {
      reply += `\nNext: ${nextSteps}`;
    }
    if (caddyResult?.notice) reply += `\nCaddy routes: ${caddyResult.notice}`;
    const quotaHint = inferenceQuotaHint(ZYLOS_DIR, resolved.name, skillDir);
    if (sessionShardsSync.message) reply += `\n${sessionShardsSync.message}`;
    if (entryError) {
      process.exitCode = 1;
      reply += '\n' + entryError.message;
    }
    const output = {
      action: 'add',
      component: resolved.name,
      success: !entryError,
      ...(entryError && { code: entryError.code, error: entryError.message, componentCommitted: true }),
      version: componentVersion,
      branch: branch || null,
      skillDir,
      dataDir,
      awaitingConfiguration,
      ...(setupRequired && { setupRequired, next }),
      sessionShardsSync,
      ...(quotaHint && { inferQuotaHint: quotaHint }),
      skill: {
        hooks: Object.keys(hooks).length > 0 ? hooks : null,
        configure: configureHook ? {
          hook: configureHook,
          input: 'stdin_json',
          legacyEnvFallback: false,
          runAfterConfigCollection: true,
          fatalOnFailure: false,
        } : null,
        configureResult,
        ...(staged ? { postInstallResult } : {}),
        config: Object.keys(config).length > 0 ? config : null,
        service: lifecycle.service || null,
        bin: Object.keys(componentEntry.commandBins).length
          ? Object.fromEntries(Object.keys(componentEntry.commandBins).map(name => [name, path.join(BIN_DIR, name)]))
          : null,
        caddy: caddyResult,
        nextSteps,
      },
      reply,
    };
    console.log(JSON.stringify(output, null, 2));
    return;
  }

  // Terminal mode: interactive setup

  // Step 6: Collect required configuration
  const collectedEntries = {};
  if (Array.isArray(requiredConfig) && requiredConfig.length > 0) {
    console.log(`\n${heading('Configuration:')}`);
    const existing = configureHook ? null : readEnvFile();

    for (const item of requiredConfig) {
      const name = typeof item === 'string' ? item : item.name;
      const desc = typeof item === 'string' ? '' : item.description || '';
      const sensitive = typeof item === 'string' ? false : item.sensitive === true;

      const hint = desc ? ` (${desc})` : '';
      const keep = existing?.has(name) ? ' [set; leave empty to keep]' : '';
      let value;
      if (sensitive) {
        value = await promptSecret(`  ${name}${hint}${keep}: `);
      } else {
        value = await prompt(`  ${name}${hint}${keep}: `);
      }
      if (value) {
        collectedEntries[name] = value;
      }
    }

  }
  const { configureResult, env } = runSetup(collectedEntries, staged, 'inherit');
  if (env?.error || configureResult?.success === false) {
    console.log(`  ${dim('Installation will continue; the component may need manual configuration before it can run.')}`);
  }
  const sessionShardsSync = await syncSessionShards(ZYLOS_DIR, syncRuntimeHooks);
  if (sessionShardsSync.message) console.log(sessionShardsSync.message);

  // Step 8: Start service
  const service = lifecycle.service;
  if (service && service.entry) {
    console.log(`\n${heading('Starting service...')}`);
    const svcResult = registerService({
      name: resolved.name,
      entry: service.entry,
      declaredServiceName: service.name,
      skillDir,
      type: service.type || 'pm2',
    });
    if (svcResult.success) {
      console.log(`  ${success(`${bold(service.name || ('zylos-' + resolved.name))} started`)}`);
    } else {
      console.log(`  ${error(`Failed to start service: ${svcResult.error}`)}`);
      console.log(`  ${dim('You can start it manually later.')}`);
    }
  }

  console.log(`\n${success(`${bold(resolved.name)} installed successfully!`)}`);
  const quotaHint = inferenceQuotaHint(ZYLOS_DIR, resolved.name, skillDir);
  if (quotaHint) console.log(formatInferenceQuotaHint(resolved.name, quotaHint));

  if (nextSteps) {
    console.log(`\n${bold('Next:')} ${nextSteps}`);
  }

  if (commands.length) {
    console.log(`\n${dim(`Note: Run the following to use ${bold(commands.join(', '))} in this terminal:`)}`);
    console.log(dim('  export PATH="$HOME/zylos/bin:$PATH"'));
    console.log(dim('Or restart your terminal for the change to take effect.'));
  }

  if (entryError) {
    process.exitCode = 1;
    console.error(entryError.message);
  }
}

/**
 * Install an AI component (no SKILL.md — needs Claude to finish setup).
 */
function installAI(resolved, skillDir, branch, acquired) {
  console.log(`\n${heading('Installing (AI mode — Claude will complete setup)...')}`);

  // Resolve version from SKILL.md or package.json when not from a tag
  // When installing from branch, skip resolved.version (may be auto-populated by fetchLatestTag)
  const aiVersion = (branch ? null : resolved.version)
    || (() => {
      try {
        const skill = parseSkillMd(skillDir);
        return skill?.frontmatter?.version;
      } catch { return null; }
    })()
    || readVersionFile(skillDir)
    || (() => {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(skillDir, 'package.json'), 'utf8'));
        return pkg.version;
      } catch { return null; }
    })()
    || '0.0.0';

  // Update components.json with basic info
  const aiEntry = {
    version: aiVersion,
    repo: resolved.repo,
    type: 'ai',
    isThirdParty: resolved.isThirdParty,
    installedAt: new Date().toISOString(),
    skillDir,
    setupComplete: false,
    source: recordedSource(resolved.source, acquired),
    commandBins: hostRegistrationCommands(skillDir) ?? {},
  };
  if (branch) aiEntry.branch = branch;
  if (resolved.deliveredVia) aiEntry.deliveredVia = resolved.deliveredVia;
  updateComponentRegistry({ set: { [resolved.name]: aiEntry } });

  try { rebuildCommandEntries(ZYLOS_DIR); }
  catch (cause) {
    process.exitCode = 1;
    console.error(cause.message);
  }

  // Output task for Claude to read README and finish setup
  outputTask('install', {
    component: resolved.name,
    repo: resolved.repo,
    version: aiVersion,
    branch: branch || null,
    skillDir,
    dataDir: path.join(COMPONENTS_DIR, resolved.name),
    isThirdParty: resolved.isThirdParty,
    steps: [
      `Read README.md in ${skillDir} for setup instructions`,
      `Create data directory ${COMPONENTS_DIR}/${resolved.name} if needed`,
      `Install npm dependencies if package.json exists`,
      `Configure environment variables as needed`,
      `Register PM2 service if applicable`,
      `Update components.json setupComplete to true when done`,
    ],
  });
}

/**
 * Clean up a failed installation.
 */
function cleanup(dir) {
  try {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return;
    const root = fs.realpathSync(SKILLS_DIR);
    removeOwnedTree(root, path.join(root, path.relative(SKILLS_DIR, dir)));
  } catch {
    // Best effort
  }
}

function readVersionFile(skillDir) {
  try {
    return fs.readFileSync(path.join(skillDir, 'VERSION'), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

function printUsage() {
  console.log(`Usage: zylos add <target> [options]

Arguments:
  target    Component name, org/repo, Git repository URL, local directory, or .tar.gz

Options:
  --branch <name>  Install from a specific git branch (for testing)
  --file <path>    Install an official component from a local .tar.gz (offline);
                   requires --sha256 or --trust-file
  --sha256 <hex>   Verify the --file archive against this sha256 digest
  --trust-file     Skip --file checksum verification (recorded as unverified)
  --check          Preview the component and requested permissions without installing
  --sandbox        Require installation in a component sandbox
  --host           Require installation on the host
  --approve <digest>
                   Confirm the exact artifact and selected permissions from a preview
  --approve-sandbox <digest>
                   Alias for --sandbox installs
  --decline <id>   Exclude a selectable permission item (repeatable)
  --yes, -y        Skip confirmation prompts
  --json           Output in JSON format (for programmatic use)

Without --sandbox or --host, new components install in Host mode by default.
When sandbox_new_components_default is true, eligible service components use
Sandbox mode by default.

Examples:
  zylos add telegram                            Latest release tag
  zylos add telegram@0.2.0                      Specific version
  zylos add lark --branch main                  Install from branch
  zylos add lark --branch feature/new-thing     Install from PR branch
  zylos add telegram@0.2.0 --file ./zylos-telegram-0.2.0.tar.gz --sha256 <hex>
  zylos add user/my-component                   Third-party
  zylos add https://github.com/user/zylos-my-component
  zylos add ./my-component
  zylos add ./my-component.tar.gz`);
}
