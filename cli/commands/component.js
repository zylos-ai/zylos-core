import { componentScheduleDeclarations, formatComponentSchedules } from '../lib/component-schedule-declarations.js';
import { reconcileComponentSchedules, removeComponentSchedules } from '../lib/component-schedule-tasks.js';
import { assertComponentCoreVersion } from '../lib/component-core-version.js';
import { formatInferenceQuotaHint, inferenceQuotaHint } from './component-access.js';
import { registerProvider } from '../lib/providers.js';
import { toolPath } from '../../skills/comm-bridge/scripts/tool-paths.js';
import { ensureSandboxGateway, stopSandboxGatewayIfIdle } from '../lib/sandbox/gateway-lifecycle.js';
import { resetUninstalledProfile, updateSandboxProfile } from '../lib/sandbox/profile-control.js';
import { assertComponentAdmission, isComponentBusy, withComponentAdmission } from '../lib/sandbox/admission.js';
import { recordPath as componentOperationPath } from '../lib/sandbox/component-operation.js';
import { componentProfilePath } from '../lib/sandbox/policy.js';
/**
 * Component management commands
 */

import { reloadSandboxGateway, requestSandboxUpgrade } from '../lib/sandbox/gateway-client.js';
import { previewComponentProfile, readCaddySandboxProfile, readComponentProfile } from '../lib/sandbox/profile.js';
import { addedPermissions, describePermissionItems, formatPermissionItems, selectPermissionItems } from '../lib/sandbox/permission-items.js';
import { hashComponentSourceTree, readHostSkill, resolveHostSkillTarget } from '../lib/sandbox/staging.js';
import { grantKey } from '../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { authorizeHostUpgrade } from '../lib/sandbox/host-upgrade-request.js';
import { componentNodeCommand, componentSandboxSelected } from '../lib/sandbox/component-command.js';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { isValidSha256Hex } from '../lib/checksum.js';
import { removeOwnedTree } from '../../skills/comm-bridge/scripts/remove-owned-tree.js';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { ZYLOS_DIR, SKILLS_DIR, COMPONENTS_DIR, readZylosConfigOrThrow } from '../lib/config.js';
import { bold, dim, green, red, yellow, cyan, success, error, warn, heading } from '../lib/colors.js';
import { loadRegistry } from '../lib/registry.js';
import { formatComponentSourceError, isLocalPathSpecifier, loadComponents, recordedSource, resolveTarget, updateComponentRegistry } from '../lib/components.js';
import { checkForUpdates, isLocalComponentSource, getRepo, runUpgrade, downloadToTemp, readChangelog, filterChangelog, cleanupTemp } from '../lib/upgrade.js';
import { syncSessionShards } from '../lib/sync-session-shards.js';
import {
  checkForCoreUpdates,
  checkCoreTargetVersion,
  downloadCoreToTemp, readChangelog as readCoreChangelog,
  cleanupTemp as cleanupCoreTemp,
  pendingDatabaseMigrations, copyInstalledCoreToTemp,
} from '../lib/self-upgrade.js';
import { detectChanges } from '../lib/manifest.js';
import { parseSkillMd } from '../lib/skill.js';
import { commandEntryError, hostRegistrationCommands, rebuildCommandEntries } from '../lib/bin-entries.js';
import { removeCaddyRoutes, checkCaddyRouteMarkers } from '../lib/caddy.js';
import { acquireLock, releaseLock } from '../lib/lock.js';
import { fetchRawFile } from '../lib/github.js';
import { readComponentVersion } from '../lib/download.js';
import { isGitSourceSpecifier, parseGitSource } from '../lib/git-source.js';
import { promptYesNo } from '../lib/prompts.js';
import { shellQuote } from '../lib/runtime/session-command.js';
import { evaluateUpgrade } from '../lib/claude-eval.js';
import { resumeFinalize } from '../lib/upgrade-resume.js';
import { recoverBeforeUpgrade, runningUpgradeNotice } from '../lib/upgrade-discovery.js';
import { declared } from '../lib/upgrade-protection.js';
import { upgradeFailureCode, upgradeFailureMessage } from '../lib/upgrade-admission.js';
import { inspectDashboardRegistrationCleanup, cleanupDashboardRegistration } from '../lib/dashboard-registration-cleanup.js';

/**
 * Print a single upgrade step result in real time.
 * Each step result includes { step, total, name, status, message?, error? }.
 */
export function printStep(step) {
  const msg = step.message ? ` (${step.message})` : '';
  const label = `[${step.step}/${step.total}] ${step.name}${msg}`;
  if (step.status === 'done') {
    console.log(`  ${success(label)}`);
  } else if (step.status === 'skipped') {
    console.log(`  ${dim('○')} ${dim(label)}`);
  } else if (step.status === 'warning') {
    console.log(`  ${warn(label)}`);
    if (step.error) console.log(`       ${yellow(step.error)}`);
  } else {
    console.log(`  ${error(label)}`);
  }
  if (step.status === 'failed' && step.error) {
    console.log(`       ${red(step.error)}`);
  }
  if (step.name === 'caddy_routes' && step.caddy?.action === 'manual_required') {
    console.log(`       ${yellow(step.caddy.message || 'HTTP routes were not configured automatically.')}`);
    if (step.caddy.caddyBin) console.log(`       ${dim(`Binary: ${step.caddy.caddyBin}`)}`);
    if (step.caddy.caddyfile) console.log(`       ${dim(`Caddyfile: ${step.caddy.caddyfile}`)}`);
    console.log('       If you use your own Caddy server, add this snippet inside your site block:');
    for (const line of (step.caddy.manualConfig || '').split('\n')) {
      console.log(line);
    }
  }
  if (step.name === 'caddy_routes' && step.notice) {
    console.log(`       ${yellow(step.notice)}`);
  }
}

function formatUpgradeTarget(component, sourceTarget, { branch, beta, forReply = false }) {
  const target = sourceTarget ? shellQuote(sourceTarget) : component;
  if (branch) return `${target} --branch ${shellQuote(branch)}`;
  if (beta) return `${target} ${forReply ? 'beta' : '--beta'}`;
  return target;
}

function componentBranchVersionLabels({ current, latest, currentCommit, latestCommit }) {
  const from = current ?? 'unknown';
  const to = latest ?? 'unknown';
  if (current === latest && currentCommit && latestCommit && currentCommit !== latestCommit) {
    return [`${from} (${currentCommit.slice(0, 7)})`, `${to} (${latestCommit.slice(0, 7)})`];
  }
  return [from, to];
}

/**
 * Generate a pre-formatted C4 (IM channel) reply from command output.
 * Claude can use this reply directly, independent of SKILL.md version.
 */
export function formatC4Reply(type, data) {
  switch (type) {
    case 'check': {
      const { component, hasUpdate, current, latest, changelog, localChanges, evaluation, sourceTarget, branch, beta } = data;
      if (!hasUpdate) return `${component} is up to date (v${branch ? current ?? 'unknown' : current})`;
      const [from, to] = branch ? componentBranchVersionLabels(data) : [current, latest];
      let r = `${component}: ${from} -> ${to}`;
      if (data.branchNotice) r += `\n${data.branchNotice}`;
      if (changelog) r += `\n\nChangelog:\n${changelog}`;
      if (localChanges) {
        r += '\n\nLocal changes:';
        if (localChanges.modified) for (const f of localChanges.modified) r += `\n  M ${f}`;
        if (localChanges.added) for (const f of localChanges.added) r += `\n  A ${f}`;
      }
      if (evaluation) {
        r += '\n\nUpgrade analysis:';
        for (const f of evaluation.files || []) {
          r += `\n  ${f.file}: ${f.verdict} - ${f.reason}`;
        }
        r += `\nRecommendation: ${evaluation.recommendation}`;
      }
      for (const line of formatComponentSchedules(schedules ?? [])) console.log(line);
      const upgradeTarget = formatUpgradeTarget(component, sourceTarget, { branch, beta, forReply: true });
      r += `\n\nReply "upgrade ${upgradeTarget} confirm" to proceed.`;
      return r;
    }
    case 'self-check': {
      const { hasUpdate, current, latest, changelog, localChanges, branch, beta, branchNotice } = data;
      if (!hasUpdate) return `zylos-core is up to date (v${current})`;
      let r = `zylos-core: ${current} -> ${latest}`;
      if (branchNotice) r += `\n${branchNotice}`;
      if (changelog) r += `\n\nChangelog:\n${changelog}`;
      if (localChanges && localChanges.length > 0) {
        r += '\n\nLocal skill modifications:';
        for (const { skill, modified, added } of localChanges) {
          for (const f of modified) r += `\n  M ${skill}/${f}`;
          for (const f of added) r += `\n  A ${skill}/${f}`;
        }
      }
      const upgradeTarget = formatUpgradeTarget('zylos', null, { branch, beta, forReply: true });
      r += `\n\nReply "upgrade ${upgradeTarget} confirm" to proceed.`;
      return r;
    }
    case 'upgrade': {
      const { component, success, from, to, changelog, failedStep, error, rollback, mergeConflicts, mergedFiles, skill, warnings } = data;
      const syncFailure = data.sessionShardsSync?.message;
      const warningText = (warnings || []).map(warning => `\n\nWarning: ${warning}`).join('');
      if (!success) {
        const failureLabel = data.componentCommitted ? 'upgrade committed with command entry errors'
          : failedStep === 0 ? 'upgrade preflight failed' : `upgrade failed (step ${failedStep})`;
        let r = `${component} ${failureLabel}: ${error}`;
        if (rollback?.performed) {
          r += '\nRollback: ' + (rollback.steps || []).map(s => `${s.success ? 'OK' : 'FAIL'}: ${s.action}`).join(', ');
        }
        // Whether PM2 can still start the old version is not visible from the action name.
        const keepStopped = rollback?.steps?.find(s => s.action === 'keep_service_stopped' && !s.success);
        if (keepStopped) r += `\nkeep_service_stopped failed: ${keepStopped.error}`;
        if (syncFailure) r += `\n${syncFailure}`;
        return data.componentCommitted ? r + warningText : r;
      }
      let r = `${component} upgraded: ${from} -> ${to}`;
      if (changelog) r += `\n\nChangelog:\n${changelog}`;
      if (mergedFiles?.length > 0) {
        r += `\n\nAuto-merged files: ${mergedFiles.join(', ')}`;
      }
      if (mergeConflicts?.length > 0) {
        const withBackup = mergeConflicts.filter(c => c.backupPath);
        const withoutBackup = mergeConflicts.filter(c => !c.backupPath);
        if (withBackup.length > 0) {
          r += '\n\nConflict files (local backed up, new version applied):';
          for (const c of withBackup) r += `\n  ${c.file} → backup: ${c.backupPath}`;
          r += '\n\nUse Claude to review and re-merge backed-up local changes.';
        }
        if (withoutBackup.length > 0) {
          r += `\n\nOverwritten without backup (${withoutBackup.length}): ${withoutBackup.map(c => c.file).join(', ')}`;
        }
      }
      if (skill?.caddy?.notice) r += `\n\nCaddy routes: ${skill.caddy.notice}`;
      if (syncFailure) r += `\n${syncFailure}`;
      if (data.hookApprovals) r += '\n' + [data.hookApprovals.message, ...data.hookApprovals.inspect].join('\n');
      return r + warningText;
    }
    case 'check-all': {
      const { total, updatable, components } = data;
      const sections = [];
      for (const [status, label] of [['failed', 'failed'], ['skipped', 'skipped'], ['upgraded', 'upgraded'], ['pending', 'requested']]) {
        const entries = components.filter(c => c.status === status);
        if (entries.length === 0) continue;
        const details = entries.map(c => `  ${c.component}: ${c.message || c.error || (status === 'pending' ? 'zylos sandbox upgrade-status ' + c.component : `${c.from ?? c.current} -> ${c.to ?? c.latest}`)}${(c.warnings || []).map(w => `\n    Warning: ${w}`).join('')}`);
        sections.push(`${entries.length} of ${total} component(s) ${label}:\n${details.join('\n')}`);
      }
      const available = components.filter(c => c.status === 'available');
      if (available.length > 0) {
        const updates = available.map(c => `  ${c.component}: ${c.current} -> ${c.latest}`);
        sections.push(`${updatable} of ${total} component(s) have updates:\n${updates.join('\n')}\n\nUse "check <name>" to see details, or "upgrade <name>" to preview.`);
      }
      return sections.join('\n\n') || 'All components are up to date.';
    }
    case 'info': {
      const { name, version, description, type: compType, repo, service } = data;
      let r = `${name} v${version}`;
      if (description) r += `\n${description}`;
      r += `\nType: ${compType || 'unknown'}`;
      r += `\nRepo: ${repo}`;
      if (service) {
        const status = service.status || 'not running';
        r += `\nService: ${service.name} (${status})`;
      }
      return r;
    }
    case 'uninstall-check': {
      const { component, version, service, dependents, dataDir } = data;
      let r = `Uninstall ${component} (v${version})?`;
      r += `\n\nThe ${component} service will be stopped and removed.`;
      r += `\nYour data (config, logs) in ${dataDir} can be preserved.`;
      if (dependents && dependents.length > 0) {
        r += `\n\nCannot uninstall: these components depend on ${component}:`;
        for (const d of dependents) r += `\n  - ${d}`;
        r += `\nRemove them first, or use CLI with --force.`;
        return r;
      }
      r += `\n\nReply:`;
      r += `\n  "uninstall ${component} confirm" - uninstall, keep your data`;
      r += `\n  "uninstall ${component} purge" - uninstall and delete all data`;
      return r;
    }
    case 'uninstall': {
      const { component, success, steps, error } = data;
      if (!success) {
        const label = data.componentCommitted ? 'uninstalled with command entry errors' : 'uninstall failed';
        return `${component} ${label}: ${error}`;
      }
      let r = `${component} uninstalled.`;
      if (steps) {
        for (const s of steps) {
          const icon = s.success ? 'OK' : 'skipped';
          r += `\n  ${s.action}: ${icon}`;
          if (s.notice) r += ` — ${s.notice}`;
        }
      }
      if (data.sessionShardsSync?.message) r += `\n${data.sessionShardsSync.message}`;
      return r;
    }
    case 'error':
      return data.message || data.error || 'Unknown error';
    default:
      return null;
  }
}

export function formatSelfUpgradeCompletion(data) {
  const lines = [];
  if (data.completion) {
    for (const [key, label] of [['install', 'Installation'], ['dashboard', 'Dashboard'],
      ['sessionRestart', 'Session restart'], ['modeTransition', 'Mode transition']]) {
      lines.push(`${label}: ${data.completion[key] ?? 'unknown'}`);
    }
  }
  for (const item of data.dashboard?.errors || []) {
    const detail = item.message || item.location;
    lines.push(`Dashboard ${item.item || 'error'}: ${item.code || 'failed'}${detail ? ': ' + detail : ''}`);
  }
  const restart = data.sessionRestart;
  if (restart?.requestId || restart?.data?.requestId) lines.push(`Restart request: ${restart.requestId || restart.data.requestId}`);
  if (restart?.ok === false) {
    lines.push(`Session restart failed: ${restart.error?.code || 'RESTART_UNAVAILABLE'}${restart.error?.message ? ': ' + restart.error.message : ''}`);
  }
  if (data.modeStatus?.state === 'unavailable') {
    lines.push(`Mode status: unavailable${data.modeStatus.error?.message ? ': ' + data.modeStatus.error.message : ''}`);
  }
  for (const warning of data.publication?.warnings || []) {
    lines.push(`Configuration not published (${warning.targetId || 'unknown target'}): ${warning.code || 'warning'}${warning.error ? ': ' + warning.error : ''}`);
  }
  for (const warning of data.preparationWarnings || []) {
    lines.push(`Preparation warning: ${typeof warning === 'string' ? warning : warning.message || warning.code || JSON.stringify(warning)}`);
  }
  for (const warning of data.corePackageWarnings || []) {
    lines.push(`Core package location warning: ${warning.message || warning.code}`);
  }
  for (const warning of data.serviceWarnings || []) lines.push(`Service warning: ${warning}`);
  for (const warning of data.warnings || []) {
    lines.push(typeof warning === 'string' ? `Upgrade warning: ${warning}` : `Runtime warning (${warning.runtime}): ${warning.code}: ${warning.message}`);
  }
  if (data.settingsChanged) {
    lines.push('Hook settings updated.');
    if (!data.completion && !restart) lines.push('Restart the runtime to load the updated configuration.');
  }
  if (data.completion?.sessionRestart === 'manual_required' || restart?.ok === false) {
    lines.push(restart?.error?.code === 'restart_result_unknown'
      ? 'Restart submission result is unknown; inspect the request before taking further action. Do not resubmit automatically.'
      : 'Manual runtime restart required after resolving the reported restart failure.');
  }
  if (data.next) lines.push(data.next);
  if (data.recoveryError) lines.push(`Recovery journal error: ${data.recoveryError}`);
  return lines.join('\n');
}

export function parseUpgradeFinalizeOptions(args) {
  const resume = args.includes('--resume-finalize');
  const status = args.includes('--status');
  const invalid = message => { throw Object.assign(new Error(message), { code: 'INVALID_ARGS', persisted: [] }); };
  if (status && !resume) invalid('--status requires --resume-finalize.');
  if (resume) {
    const allowed = new Set(['--resume-finalize', '--status', '--json']);
    for (let i = 0; i < args.length; i++) {
      if (!allowed.has(args[i])) invalid('--resume-finalize accepts only --status and --json.');
    }
  }
  return { resume, status };
}

export function formatFinalizeResult(result) {
  const lines = [];
  if (!result.ok) lines.push(`${result.error.code}: ${result.error.message}`);
  const data = result.data;
  if (data) {
    lines.push(`Transaction: ${data.transactionId}`, `Core: ${data.core.state}`, `Dashboard: ${data.dashboard.state}`);
    for (const item of data.core.failedItems || []) lines.push(`Core failure: ${item.id}${item.targetId ? `/${item.targetId}` : ''}: ${item.code || item.message}`);
    for (const warning of data.core.warnings || []) {
      lines.push(`Warning: ${typeof warning === 'string' ? warning : [warning.targetId, warning.code, warning.error || warning.message].filter(Boolean).join(': ')}`);
    }
    for (const item of data.dashboard.errors || []) lines.push(`Dashboard failure: ${item.item || item.id}: ${item.code || item.message}`);
    const completion = formatSelfUpgradeCompletion({...data, dashboard:undefined, next:undefined});
    if(completion) lines.push(completion);
    if (data.next) lines.push(`Next: ${data.next}`);
  }
  return lines.join('\n');
}

export async function upgradeComponent(args, withUpstream = fn => fn(), { syncRuntimeHooks } = {}) {
  // Parse flags
  const checkOnly = args.includes('--check');
  const jsonOutput = args.includes('--json');
  const skipConfirm = args.includes('--yes') || args.includes('-y');
  const explicitConfirm = args.includes('confirm');
  const upgradeSelf = args.includes('--self');
  const upgradeAll = args.includes('--all');
  const skipEval = args.includes('--skip-eval');
  const beta = args.includes('--beta');
  const approvals = args.filter(arg => arg === '--approve');
  const approval = approvals.length ? args[args.indexOf('--approve') + 1] : undefined;
  const declines = args.flatMap((arg, index) => arg === '--decline' ? [args[index + 1]] : []);
  const hasTempDirFlag = args.includes('--temp-dir');
  let finalizeOptions;
  try {
    finalizeOptions = parseUpgradeFinalizeOptions(args);
  } catch (err) {
    const output = { ok: false, error: { code: err.code || 'INVALID_ARGS', message: err.message, persisted: [] } };
    if (jsonOutput) console.log(JSON.stringify(output, null, 2));
    else console.error(formatFinalizeResult(output));
    process.exit(1);
  }
  if (finalizeOptions.resume) {
    let output;
    try {
      output = await resumeFinalize(ZYLOS_DIR, { status: finalizeOptions.status });
    } catch (err) {
      output = { ok: false, error: { code: err.code || 'FINALIZE_INCOMPLETE', message: err.message, persisted: err.persisted || [] } };
      if (err.data) output.data = err.data;
    }
    if (jsonOutput) console.log(JSON.stringify(output, null, 2));
    else console.log(formatFinalizeResult(output));
    if (!output.ok) process.exit(1);
    return;
  }

  const versionIndex = args.indexOf('--version');
  const version = versionIndex === -1 ? undefined : args[versionIndex + 1];
  let versionError;
  if (args.some(arg => arg.startsWith('--version='))) {
    versionError = 'Use --version <SemVer>, for example --version 1.0.0.';
  } else if (versionIndex !== -1) {
    if (!version || version.startsWith('-')) versionError = '--version requires a full SemVer, for example --version 1.0.0.';
    else if (args.lastIndexOf('--version') !== versionIndex) versionError = '--version may only be specified once.';
    else if (!upgradeSelf || upgradeAll) versionError = '--version is supported only with --self.';
    else if (args.includes('--branch') || beta) versionError = '--version cannot be combined with --branch or --beta.';
  }
  if (versionError) {
    printUpgradeArgsFailure(versionError, jsonOutput);
    process.exitCode = 1;
    return;
  }

  if (hasTempDirFlag) {
    const msg = '--temp-dir is not supported.';
    if (jsonOutput) {
      const errOutput = { action: 'upgrade', success: false, error: msg };
      errOutput.reply = formatC4Reply('error', { message: msg });
      console.log(JSON.stringify(errOutput, null, 2));
    } else {
      console.error(`Error: ${msg}`);
    }
    process.exit(1);
  }

  // Parse --branch <name> flag
  const branchIndex = args.indexOf('--branch');
  const branch = branchIndex !== -1 ? args[branchIndex + 1] : null;
  if (branchIndex !== -1 && (!branch || branch.startsWith('-'))) {
    console.error('Error: --branch requires a branch name.');
    process.exit(1);
  }

  // --beta and --branch are mutually exclusive
  if (beta && branch) {
    console.error('Error: --beta and --branch are mutually exclusive.');
    process.exit(1);
  }

  // Parse --mode <value> flag (merge or overwrite)
  const modeIndex = args.indexOf('--mode');
  const mode = modeIndex !== -1 ? args[modeIndex + 1] : 'merge';
  if (modeIndex !== -1 && (!mode || mode.startsWith('-'))) {
    console.error('Error: --mode requires a value (merge or overwrite).');
    process.exit(1);
  }
  if (mode !== 'merge' && mode !== 'overwrite') {
    console.error(`Error: --mode must be "merge" or "overwrite", got "${mode}".`);
    process.exit(1);
  }

  // Get target component (filter out flags and flag values)
  const flagsWithValues = new Set(['--branch', '--mode', '--version', '--approve', '--decline']);
  let target = args.find((a, i) => {
    if (a.startsWith('-')) return false;
    if (a === 'confirm') return false;
    // Skip values that follow flags with arguments
    if (i > 0 && flagsWithValues.has(args[i - 1])) return false;
    return true;
  });

  const action = checkOnly ? 'check' : 'upgrade';
  const rejectPermissionFlags = (code, message) => {
    const failure = reportComponentFailure(action, target, { error: code, message }, jsonOutput);
    if (jsonOutput) console.log(JSON.stringify(failure, null, 2));
    process.exitCode = 1;
  };
  if (approvals.length && (approvals.length > 1 || !isValidSha256Hex(approval) || upgradeSelf || upgradeAll)) {
    return rejectPermissionFlags('invalid_approval', 'Pass one approval flag with a valid preview digest for a single Host component.');
  }
  if (declines.length && (upgradeSelf || upgradeAll || declines.some(id => !id || id.startsWith('-')))) {
    return rejectPermissionFlags('invalid_decline', '--decline requires a permission item ID for a single Host component.');
  }

  // Handle --self: upgrade zylos-core itself
  if (upgradeSelf) {
    if (version !== undefined && target) {
      printUpgradeArgsFailure('--version cannot be combined with a component name.', jsonOutput);
      process.exitCode = 1;
      return;
    }
    if (mode !== 'merge') {
      await upgradeSelfCore({ mode, jsonOutput });
      process.exit(1);
      return;
    }
    if (checkOnly) {
      return withUpstream(() => handleSelfCheckOnly({ jsonOutput, branch, beta, version }));
    }
    const ok = await withUpstream(() => upgradeSelfCore({ branch, beta, version, mode, jsonOutput, skipConfirm: skipConfirm || explicitConfirm }));
    if (!ok) process.exit(process.exitCode || 1);
    return;
  }

  // Handle --all: upgrade all components
  if (upgradeAll) {
    return upgradeAllComponents({ checkOnly, jsonOutput, skipConfirm, skipEval, beta, mode, withUpstream });
  }

  // Validate target
  if (!target) {
    console.error('Usage: zylos upgrade <name|git-url|local-path> [options]');
    console.error('       zylos upgrade --all');
    console.error('       zylos upgrade --self');
    console.error('       zylos upgrade --resume-finalize [--status] [--json]');
    console.log('\nOptions:');
    console.log('  --check        Check for updates only (downloads to temp for comparison)');
    console.log('  --json         Output in JSON format');
    console.log('  --yes, -y      Skip confirmation');
    console.log('  --skip-eval    Skip upgrade analysis of local changes');
    console.log('  --beta         Include prereleases (Core: within the installed major only)');
    console.log('  --version <v>  Exact SemVer target, only with --self; allows a new major, refuses downgrades');
    console.log('                 Cannot combine with --branch or --beta; e.g. --version 1.0.0');
    console.log('  --branch <b>   Upgrade from a specific branch (e.g. feat/xxx)');
    console.log('  --mode <m>     Merge mode: "merge" (default, smart three-way) or "overwrite"');
    console.log('  --approve <digest>  Apply the selected Host Dashboard permissions from a preview');
    console.log('  --decline <id>      Exclude a selectable permission item (repeatable)');
    console.log('\nExamples:');
    console.log('  zylos upgrade telegram --check --json');
    console.log('  zylos upgrade --self --check --beta');
    console.log('  zylos upgrade telegram --yes');
    console.log('  zylos upgrade ./component.tar.gz --yes');
    console.log('  zylos upgrade telegram --mode overwrite');
    process.exit(1);
  }

  let localPath;
  let gitUrl;
  if (isGitSourceSpecifier(target)) {
    try {
      ({ name: target, url: gitUrl } = parseGitSource(target));
    } catch (err) {
      const failure = reportComponentFailure(action, 'Git repository', { error: 'invalid_args', message: err.message }, jsonOutput);
      if (jsonOutput) console.log(JSON.stringify(failure, null, 2));
      process.exitCode = 1;
      return;
    }
  } else if (isLocalPathSpecifier(target)) {
    const resolved = await resolveTarget(target);
    if (resolved.resolutionError) {
      const failure = reportComponentFailure(action, resolved.name, { error: 'invalid_local_source', message: resolved.resolutionError }, jsonOutput);
      if (jsonOutput) console.log(JSON.stringify(failure, null, 2));
      process.exitCode = 1;
      return;
    }
    target = resolved.name;
    localPath = resolved.source.path;
  }

  // Verify component is installed (both in components.json and skill directory)
  if (target === 'dashboard') {
    const result = { action: 'upgrade', success: false, component: target, error: 'core_managed', message: 'Dashboard is bundled with Core; use zylos upgrade --self.' };
    if (jsonOutput) console.log(JSON.stringify(result)); else console.error(result.message);
    process.exitCode = 1;
    return;
  }
  const components = loadComponents();
  const skillDir = path.join(SKILLS_DIR, target);
  const sourceTarget = localPath || gitUrl;

  if (!Object.hasOwn(components, target)) {
    const result = {
      action: 'check',
      component: target,
      error: 'component_not_registered',
      message: sourceTarget
        ? `Component '${target}' is not installed. Install it with zylos add ${shellQuote(sourceTarget)}.`
        : `Component '${target}' is not registered in components.json`,
      reply: sourceTarget ? `Install '${target}' with zylos add ${shellQuote(sourceTarget)}.` : `Component '${target}' is not installed.`,
    };
    if (jsonOutput) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(`Error: ${result.message}`);
    }
    process.exit(1);
  }

  if (!fs.existsSync(skillDir)) {
    const result = {
      action: 'check',
      component: target,
      error: 'skill_dir_not_found',
      message: `Component directory not found: ${skillDir}`,
      reply: `Component '${target}' directory not found.`,
    };
    if (jsonOutput) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(`Error: ${result.message}`);
    }
    process.exit(1);
  }

  const run = async () => {
    if (checkOnly) {
      return handleCheckOnly(target, { jsonOutput, branch, beta, skipEval, localPath, gitUrl, approval, declines });
    }
    const result = await handleUpgradeFlow(target, {
      jsonOutput, skipConfirm: skipConfirm || explicitConfirm || Boolean(approval), skipEval, branch, beta, mode,
      localPath, gitUrl, syncRuntimeHooks, approval, declines,
    });
    if (jsonOutput) console.log(JSON.stringify(result, null, 2));
    if (!result.success) process.exitCode = 1;
  };
  if (sourceTarget || isLocalComponentSource(components[target].source) || components[target].source?.type === 'git') return run();
  return withUpstream(run);
}

function reportComponentFailure(action, component, failure, jsonOutput) {
  const result = { action, component, ...failure, success: false };
  result.reply = formatC4Reply('error', result);
  if (!jsonOutput) console.error(`Error: ${result.message || result.error}`);
  return result;
}

function hostUpgradePermissions(component, skillDir, tempDir, declines) {
  const next = tempDir && previewComponentProfile(ZYLOS_DIR, component, tempDir, readHostSkill(tempDir).skill);
  let previous;
  if (next) {
    let installedSkill = null;
    try { installedSkill = readHostSkill(skillDir).skill; }
    catch { /* A broken installed manifest is treated as having no declarations. */ }
    previous = previewComponentProfile(ZYLOS_DIR, component, skillDir, installedSkill);
  }
  const items = next ? describePermissionItems(addedPermissions(previous, next, next.profile), { sandbox: false }) : [];
  const { selectable, selected } = selectPermissionItems(items, declines, { sandbox: false });
  return { items, selected, approvalRequired: selectable.length > 0, persistentHome: next?.manifest.persistentHome === true };
}

function hostUpgradeApprovalDigest(tempDir, { items, selected }) {
  return createHash('sha256')
    .update(JSON.stringify([hashComponentSourceTree(tempDir, { hostRules: true }), items, selected.map(item => item.id)]))
    .digest('hex');
}

function hostUpgradePermissionSummary(items, declines, target) {
  return [
    'Additional permissions:',
    formatPermissionItems(items, declines),
    `To approve the selected permissions, run zylos upgrade ${target} --yes --approve <approvalDigest> with the same --decline flags used for the preview.`,
  ].join('\n');
}

function sandboxPermissionFlagError(approval) {
  return {
    error: approval ? 'invalid_approval' : 'invalid_decline',
    message: 'Use the sandbox upgrade approval workflow for a sandboxed component.',
  };
}

/**
 * Handle --check flag: check for updates only (no lock needed).
 * Also fetches changelog, detects local changes, and (unless --skip-eval) runs Claude eval for a complete preview.
 * When --branch is specified, compares the installed version and commit with the downloaded branch.
 */
async function handleCheckOnly(component, { jsonOutput, branch, beta = false, skipEval = false, localPath, gitUrl, approval, declines }) {
  const sandbox = componentSandboxSelected(ZYLOS_DIR, component);
  const sourceTarget = localPath || gitUrl;
  const failCheck = details => {
    const failure = reportComponentFailure('check', component, details, jsonOutput);
    if (jsonOutput) console.log(JSON.stringify(failure, null, 2));
    process.exitCode = 1;
  };
  const failBranchDownload = (reason, { error = 'download_failed', message } = {}) => {
    const summary = `Cannot download branch ${branch}: ${reason}. Cannot determine whether an update is available.`;
    const failure = reportComponentFailure('check', component, {
      error, branch, message: message ? `${summary}\n${message}` : summary,
    }, jsonOutput);
    if (jsonOutput) console.log(JSON.stringify(failure, null, 2));
  };
  if (sandbox && (approval || declines.length)) return failCheck(sandboxPermissionFlagError(approval));
  const installedCommit = branch ? loadComponents()[component]?.source?.commit : null;
  const result = await checkForUpdates(component, { beta, branch, localPath, gitUrl });

  if (!result.success && (!branch || result.error === 'invalid_args' || sourceTarget)) {
    const failure = reportComponentFailure('check', component, result, jsonOutput);
    if (jsonOutput) console.log(JSON.stringify(failure, null, 2));
    process.exitCode = 1;
    return;
  }

  // Enrich with changelog, local changes, and Claude eval when update is available
  let changelog = null;
  let localChanges = null;
  let evalResult = null;
  let tempDir = null;

  const skillDir = path.join(SKILLS_DIR, component);
  let branchNotice;

  // An explicit branch can have new commits without a new release.
  const shouldDownload = branch || result.hasUpdate;

  if (shouldDownload) {
    const repo = result.repo || (branch ? getRepo(component) : null);
    if (branch && !repo && !result.source) return failBranchDownload('No repo configured for component', result);
    if (repo || result.source) {
      let dlResult;
      try {
        dlResult = await downloadToTemp(repo, result.latest, branch, result.source);
      } catch (err) {
        dlResult = { success: false, error: err.message };
      }
      if (dlResult.success) {
        tempDir = dlResult.tempDir;
        if (!sandbox) {
          try {
            resolveHostSkillTarget(tempDir, tempDir, { allowExternal: false });
          } catch (error) {
            cleanupTemp(tempDir);
            return failCheck({ error: error.code ?? 'permission_preview_failed', message: error.message });
          }
        }
        try {
          assertComponentCoreVersion(tempDir);
        } catch (error) {
          cleanupTemp(tempDir);
          const compatibility = { status: 'incompatible', code: error.code, ...error.details };
          if (jsonOutput) {
            console.log(JSON.stringify({
              action: 'check', component, ...result, success: false, error: error.code, compatibility, reply: error.message,
            }, null, 2));
          } else {
            console.log(error.message);
          }
          process.exitCode = 1;
          return;
        }

        if (!sandbox) {
          try {
            hostRegistrationCommands(tempDir);
          } catch (error) {
            cleanupTemp(tempDir);
            return failCheck({ error: error.syscall ? error.code : 'INVALID_SKILL_MD', message: error.message });
          }
        }

        if (branch) {
          result.current ??= readComponentVersion(skillDir);
          result.latest = readComponentVersion(tempDir);
          result.currentCommit = typeof installedCommit === 'string' && installedCommit ? installedCommit : null;
          result.latestCommit = dlResult.source.commit;
          const versionsDiffer = result.current && result.latest && result.current !== result.latest;
          const commitsKnown = result.currentCommit && result.latestCommit;
          result.hasUpdate = Boolean(versionsDiffer || !commitsKnown || result.currentCommit !== result.latestCommit);
          if (!versionsDiffer && !commitsKnown) {
            branchNotice = 'Cannot confirm whether the installed and branch commits match. Upgrading will install the latest commit from the branch.';
            if (result.current && result.current === result.latest) branchNotice = `The versions match. ${branchNotice}`;
          }
          result.success = true;
          if (repo) result.repo = repo;
          result.branch = branch;
          delete result.error;
          delete result.message;
        }

        // Read changelog from downloaded package (more reliable than remote fetch)
        const fullChangelog = readChangelog(tempDir);
        changelog = filterChangelog(fullChangelog, result.current);
      } else if (result.source) {
        return failCheck({ error: 'download_failed', message: dlResult.error });
      } else if (branch) {
        return failBranchDownload(dlResult.error, result);
      } else {
        // Fallback: fetch changelog from remote (only for non-branch)
        try {
          const rawChangelog = fetchRawFile(result.repo, 'CHANGELOG.md', `v${result.latest}`);
          changelog = filterChangelog(rawChangelog, result.current);
        } catch {
          // CHANGELOG.md may not exist — that's fine
        }
      }
    }

    // Detect local modifications against manifest
    const changes = detectChanges(skillDir);
    if (changes && (changes.modified.length > 0 || changes.added.length > 0)) {
      localChanges = { modified: changes.modified, added: changes.added };

      // Claude eval for local changes (only when tempDir is available and --skip-eval was not given)
      if (tempDir && !skipEval) {
        try {
          evalResult = await evaluateUpgrade({
            component,
            localChanges: changes,
            tempDir,
            skillDir,
            changelog,
          });
        } catch {
          // Eval failure is non-fatal
        }
      }
    }
  }

  let schedules;
  if (tempDir) {
    try {
      schedules = componentScheduleDeclarations(readHostSkill(tempDir).skill)
        .map(schedule => ({ ...schedule, mode: sandbox ? 'sandbox' : 'host' }));
    } catch (error) {
      cleanupTemp(tempDir);
      return failCheck({ error: 'INVALID_SKILL_MD', message: error.message });
    }
  }
  let permissions;
  let permissionSummary;
  const canPreviewPermissions = !shouldDownload || tempDir !== null;
  if (!sandbox && ((jsonOutput && canPreviewPermissions) || declines.length)) {
    try {
      const { items, selected, approvalRequired } = hostUpgradePermissions(component, skillDir, tempDir, declines);
      const approvalDigest = tempDir ? hostUpgradeApprovalDigest(tempDir, { items, selected }) : null;
      if (canPreviewPermissions) permissions = { items, approvalRequired, approvalDigest };
      if (items.length) {
        const target = formatUpgradeTarget(component, sourceTarget, { branch, beta });
        permissionSummary = hostUpgradePermissionSummary(items, declines, target);
      }
    } catch (error) {
      cleanupTemp(tempDir);
      return failCheck({ error: error.code ?? 'permission_preview_failed', message: error.message });
    }
  }

  if (jsonOutput) {
    const output = { action: 'check', component, ...result };
    if (branch) output.branch = branch;
    if (changelog) output.changelog = changelog;
    if (localChanges) output.localChanges = localChanges;
    if (evalResult) output.evaluation = evalResult;
    output.reply = formatC4Reply('check', {
      component, ...result, changelog, localChanges, evaluation: evalResult, sourceTarget, branch, beta, branchNotice,
    });
    Object.assign(output, permissions);
    if (schedules?.length) {
      output.schedules = schedules;
      output.reply += '\n\n' + formatComponentSchedules(schedules).join('\n');
    }
    if (result.hasUpdate && permissionSummary) output.reply += '\n\n' + permissionSummary;
    console.log(JSON.stringify(output, null, 2));
  } else {
    if (!result.hasUpdate && !branch) {
      console.log(success(`${bold(component)} is up to date (v${result.current})`));
    } else if (result.hasUpdate) {
      const [from, to] = branch ? componentBranchVersionLabels(result) : [result.current, result.latest];
      const label = `${dim(from)} → ${bold(to)}${branch ? ` (branch: ${branch})` : ''}`;
      console.log(`${bold(component)}: ${label}`);
      if (branchNotice) console.log(branchNotice);

      if (localChanges) {
        console.log(`\n${warn('LOCAL MODIFICATIONS DETECTED:')}`);
        for (const f of localChanges.modified) console.log(`  ${yellow('M')} ${f}`);
        for (const f of localChanges.added) console.log(`  ${green('A')} ${f}`);
      }

      if (evalResult) {
        console.log(`\n${heading('Upgrade analysis:')}`);
        for (const f of evalResult.files) {
          if (f.verdict === 'safe') {
            console.log(`  ${success(`${f.file}: ${f.reason}`)}`);
          } else if (f.verdict === 'warning') {
            console.log(`  ${warn(`${f.file}: ${f.reason}`)}`);
          } else {
            console.log(`  ${error(`${f.file}: ${f.reason}`)}`);
          }
        }
        console.log(`\n${bold('Recommendation:')} ${evalResult.recommendation}`);
      }

      if (changelog) {
        console.log(`\n${heading('Changelog:')}\n${changelog}`);
      }

      const upgradeTarget = formatUpgradeTarget(component, sourceTarget, { branch, beta });
      console.log(`\n${dim(`Run "zylos upgrade ${upgradeTarget} --yes" to upgrade.`)}`);
    } else {
      console.log(success(`${bold(component)} is up to date with branch ${bold(branch)} (v${result.current ?? 'unknown'})`));
    }
  }

  cleanupTemp(tempDir);
}

/**
 * Full upgrade flow with lock-first pattern.
 * Lock wraps the entire operation: check → download → confirm → execute → cleanup.
 *
 * Returns the result for single and batch callers to render or aggregate.
 */
export function runAutomaticHostUpgrade(component) {
  return handleUpgradeFlow(component, { jsonOutput: true, skipConfirm: true, skipEval: true, automaticHost: true });
}

async function handleUpgradeFlow(component, { jsonOutput, skipConfirm, skipEval, branch, beta = false,
  mode = 'merge', localPath, gitUrl, batch = false, automaticHost = false, syncRuntimeHooks, approval, declines = [] }) {
  const failure = (error, message, action = 'upgrade') => reportComponentFailure(action, component, { error, message }, jsonOutput);
  if (!skipConfirm && !process.stdin.isTTY) {
    const message = 'Upgrade requires confirmation in a non-interactive environment. Run again with --yes.';
    return { ...failure('confirmation_required', message), requiresConfirmation: true };
  }
  try {
    if (automaticHost) authorizeHostUpgrade(component);
    else assertComponentAdmission(ZYLOS_DIR, component);
  }
  catch (error) { return failure(error.code, error.message); }

  if (!automaticHost && componentSandboxSelected(ZYLOS_DIR, component)) {
    if (approval || declines.length) {
      return reportComponentFailure('upgrade', component, sandboxPermissionFlagError(approval), jsonOutput);
    }
    if (!skipConfirm && !await promptYesNo('Proceed with sandbox upgrade? [y/N]: ', false, jsonOutput ? process.stderr : process.stdout)) {
      if (!jsonOutput) console.log('Upgrade cancelled.');
      return { action: 'upgrade', component, success: true, cancelled: true, reply: 'Upgrade cancelled.' };
    }
    const options = Object.fromEntries(Object.entries({ beta, branch, localPath, gitUrl }).filter(([, value]) => value != null));
    try { await ensureSandboxGateway(ZYLOS_DIR); }
    catch (error) { return failure('gateway_unavailable', error.message); }
    const result = await requestSandboxUpgrade(ZYLOS_DIR, component, options);
    if (result.status !== 202) return failure(result.code ?? result.error, result.code ?? result.error);
    const reply = 'Sandbox upgrade requested for ' + component + '. Check progress with zylos sandbox upgrade-status ' + component + '.';
    if (!jsonOutput) console.log(reply);
    return { ...result, action: 'upgrade', component, success: true, pending: true, reply };
  }

  const skillDir = path.join(SKILLS_DIR, component);
  let tempDir = null;

  const lockResult = acquireLock(component);
  if (!lockResult.success) {
    if (automaticHost) return failure(lockResult.code ?? 'UPGRADE_LOCK_FAILED', lockResult.error);
    return failure(lockResult.error, lockResult.error);
  }

  try {
    const check = await checkForUpdates(component, { beta, branch, localPath, gitUrl, batch });
    if (!check.success && (!branch || check.error === 'invalid_args' || localPath || gitUrl)) {
      return reportComponentFailure('check', component, check, jsonOutput);
    }

    if (!branch && check.success && !check.hasUpdate) {
      if (declines.length) return failure('invalid_decline', `Permission item cannot be declined: ${declines[0]}`);
      if (approval) return failure('approval_mismatch', 'Approval no longer matches the upgrade. Review a new preview.');
      if (!jsonOutput) console.log(success(`${bold(component)} is up to date (v${check.current})`));
      return { action: 'check', component, ...check, reply: formatC4Reply('check', { component, ...check }) };
    }

    // Acquire fresh material under the component lock.
    const repo = check.repo || (branch ? getRepo(component) : null);
    if (!repo && !check.source) return failure('No repo configured', 'No repo configured for this component');

    const downloadLabel = branch ? `${component} (branch: ${branch})` : `${component}@${check.latest}`;
    if (!jsonOutput) {
      console.log(`\n${dim('Confirm flow uses a fresh download (check artifacts are not reused).')}`);
      console.log(`Downloading ${bold(downloadLabel)}...`);
    }

    let dlResult;
    try {
      dlResult = await downloadToTemp(repo, check.latest, branch, check.source);
    } catch (err) {
      dlResult = { success: false, error: err.message };
    }
    if (!dlResult.success) {
      if (automaticHost) {
        return reportComponentFailure('upgrade', component, {
          error: dlResult.errorCode ?? 'download_failed', current: check.current, latest: check.latest,
        }, jsonOutput);
      }
      if (check.source) return failure('download_failed', dlResult.error);
      const message = formatComponentSourceError(dlResult.error, dlResult.errorCode);
      const diagnostic = dlResult.errorCode ? { error: dlResult.errorCode, message } : { error: message };
      return reportComponentFailure('upgrade', component, diagnostic, jsonOutput);
    }
    tempDir = dlResult.tempDir;
    try {
      resolveHostSkillTarget(tempDir, tempDir, { allowExternal: false });
      assertComponentCoreVersion(tempDir);
    } catch (error) {
      return reportComponentFailure('upgrade', component, {
        error: error.code, message: error.message, ...error.details,
      }, jsonOutput);
    }

    try {
      hostRegistrationCommands(tempDir);
      componentScheduleDeclarations(readHostSkill(tempDir).skill);
    } catch (error) {
      return reportComponentFailure('upgrade', component, {
        error: error.syscall ? error.code : 'INVALID_SKILL_MD',
        message: error.message,
        ...(automaticHost ? { latest: check.latest } : {}),
      }, jsonOutput);
    }

    let permissions;
    if (automaticHost || approval || declines.length || !skipConfirm) {
      try {
        permissions = hostUpgradePermissions(component, skillDir, tempDir, declines);
      } catch (error) {
        return failure(error.code ?? 'permission_preview_failed', error.message);
      }
      if (automaticHost && permissions.approvalRequired) {
        return {
          ...failure('approval_required', 'Additional Dashboard permissions require owner approval.'),
          current: check.current, latest: check.latest, items: permissions.items,
        };
      }
    }

    // 4. Show info: version diff, changelog, local changes + Claude eval
    const changes = detectChanges(skillDir);
    const fullChangelog = readChangelog(tempDir);
    const changelog = filterChangelog(fullChangelog, check.current);
    let evalResult = null;

    if (!jsonOutput) {
      console.log(`\n${bold(component)}: ${dim(check.current)} → ${bold(check.latest)}`);
      const targetVersion = check.latest || (branch ? `branch:${branch}` : 'unknown');
      const targetRef = check.source?.path || check.source?.ref || (branch ? `branch:${branch}` : `tag:v${check.latest}`);
      console.log(dim(`Target package: ${targetVersion} (${targetRef})`));

      // Show local modifications (compared to manifest)
      if (changes && (changes.modified.length > 0 || changes.added.length > 0)) {
        console.log(`\n${warn('LOCAL MODIFICATIONS DETECTED:')}`);
        for (const f of changes.modified) console.log(`  ${yellow('M')} ${f}`);
        for (const f of changes.added) console.log(`  ${green('A')} ${f}`);
      }

      // Show changelog from downloaded version (filtered to relevant versions only)
      if (changelog) {
        console.log(`\n${heading('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')}`);
        console.log(heading('CHANGELOG'));
        console.log(`${heading('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')}`);
        console.log(changelog);
        console.log(`${heading('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')}\n`);
      }
    }

    // Claude evaluation (when local changes exist and not skipped)
    if (changes && (changes.modified.length > 0 || changes.added.length > 0) && !skipEval) {
      if (!jsonOutput) {
        console.log(`\n${warn('Evaluating local modifications...')}`);
      }

      evalResult = await evaluateUpgrade({
        component,
        localChanges: changes,
        tempDir,
        skillDir,
        changelog,
      });

      if (evalResult) {
        if (!jsonOutput) {
          console.log(`\n${heading('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')}`);
          console.log(heading('Upgrade analysis:'));
          console.log(`${heading('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')}`);
          for (const f of evalResult.files) {
            if (f.verdict === 'safe') {
              console.log(`${bold(f.file)}:\n  ${success(f.reason)}\n`);
            } else if (f.verdict === 'warning') {
              console.log(`${bold(f.file)}:\n  ${warn(f.reason)}\n`);
            } else {
              console.log(`${bold(f.file)}:\n  ${error(f.reason)}\n`);
            }
          }
          console.log(`\n${bold('Recommendation:')} ${evalResult.recommendation}`);
          console.log(`${heading('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')}`);
        }
      } else if (!jsonOutput) {
        console.log(`  ${dim('(Upgrade analysis skipped)')}`);
      }
    }

    // 5. Confirmation
    if (!skipConfirm) {
      const output = jsonOutput ? process.stderr : process.stdout;
      if (permissions.items.length) {
        const target = formatUpgradeTarget(component, localPath || gitUrl, { branch, beta });
        output.write(hostUpgradePermissionSummary(permissions.items, declines, target) + '\n');
      }
      const confirmed = await promptYesNo('Proceed with upgrade? [y/N]: ', false, output);
      if (!confirmed) {
        if (!jsonOutput) console.log('Upgrade cancelled.');
        return { action: 'upgrade', component, success: true, cancelled: true, reply: 'Upgrade cancelled.' };
      }
      if (permissions.approvalRequired) output.write('Terminal confirmation uses the default Host permissions.\n');
    } else if (!jsonOutput) {
      console.log(`Upgrading ${bold(component)}...`);
    }

    try {
      if (approval && approval.toLowerCase() !== hostUpgradeApprovalDigest(tempDir, permissions)) {
        return failure('approval_mismatch', 'Approval no longer matches the downloaded upgrade and selected permissions. Review a new preview.');
      }
      const checkAdmission = () => {
        if (automaticHost) {
          authorizeHostUpgrade(component);
          return;
        }
        assertComponentAdmission(ZYLOS_DIR, component);
        if (componentSandboxSelected(ZYLOS_DIR, component)) {
          throw Object.assign(new Error('Sandbox profile changed. Retry the upgrade.'), { code: 'SANDBOX_PROFILE_CHANGED' });
        }
      };
      if (process.platform === 'linux' && /^[a-z0-9][a-z0-9._-]{0,95}$/.test(component)) withComponentAdmission(ZYLOS_DIR, component, checkAdmission);
      else checkAdmission();
    } catch (error) {
      const rejected = failure(error.code, error.message);
      return automaticHost ? { ...rejected, latest: check.latest } : rejected;
    }

    // Execute the shared upgrade pipeline and show progress in real time.
    const result = runUpgrade(component, {
      tempDir,
      newVersion: check.latest,
      mode,
      jsonOutput,
      onStep: !jsonOutput ? printStep : undefined,
    });

    if (result.success) {
      // Phase C: Cleanup
      // Update components.json
      const components = loadComponents();
      if (components[component]) {
        components[component].version = result.to || components[component].version;
        components[component].upgradedAt = new Date().toISOString();
        components[component].source = recordedSource(check.source || { type: 'github-release', repo }, dlResult.source);
        if (check.source) {
          components[component].repo = null;
          components[component].isThirdParty = true;
        }
        // `branch` names the branch the installed code came from, so it follows the recorded source: kept in step
        // after an explicit branch upgrade, removed once a release is installed.
        if (components[component].source.refType === 'branch') {
          components[component].branch = components[component].source.ref;
        } else {
          delete components[component].branch;
        }
        // An earlier file delivery no longer describes the installed bytes.
        delete components[component].deliveredVia;

        components[component].commandBins = result.commandBins;
        updateComponentRegistry({ set: { [component]: components[component] } });
      }

      delete result.commandBins;
      try {
        reconcileComponentSchedules(ZYLOS_DIR, component, componentScheduleDeclarations(readHostSkill(skillDir).skill));
      } catch (error) {
        (result.warnings ??= []).push('Component upgraded, but scheduled tasks could not be reconciled: ' + error.message);
      }

      // Clean old backups (keep only the latest)
      cleanOldBackups(skillDir);

      if (approval && permissions.selected.length) {
        const persistWarning = message => { (result.warnings ??= []).push(message); };
        try {
          const saved = await updateSandboxProfile(ZYLOS_DIR, component, profile => ({
            mount: { ...profile.mount, persistentHome: profile.mount.persistentHome || permissions.persistentHome },
            dashboardApi: [...profile.dashboardApi, ...permissions.selected.map(item => item.value)
              .filter(grant => !profile.dashboardApi.some(existing => grantKey(existing) === grantKey(grant)))],
          }));
          if (saved.status !== 200) persistWarning('Approved Dashboard permissions were saved, but the sandbox gateway could not reload them.');
        } catch (error) {
          let allSaved = false;
          try {
            const { dashboardApi } = readComponentProfile(ZYLOS_DIR, component);
            const savedKeys = new Set(dashboardApi.map(grantKey));
            allSaved = permissions.selected.every(item => savedKeys.has(grantKey(item.value)));
          } catch { /* An unreadable profile cannot confirm the grants. */ }
          if (allSaved) {
            persistWarning(`Approved Dashboard permissions were saved, but a later step failed (${error.message}). ` +
              `Check them in the Dashboard sandbox settings for ${component}.`);
          } else {
            persistWarning(`Approved Dashboard permissions were not saved and are not in effect (${error.message}). ` +
              `The upgrade itself completed. After fixing the cause, grant them from the Dashboard sandbox settings for ${component}.`);
          }
        }
      }
    }

    let entryError;
    if (result.success || result.rollback?.performed) {
      try { rebuildCommandEntries(ZYLOS_DIR); }
      catch (cause) { entryError = cause; }
    }

    if (result.success || result.rollback?.performed) {
      result.sessionShardsSync = await syncSessionShards(ZYLOS_DIR, syncRuntimeHooks, {
        upgradedComponent: result.success ? component : undefined,
      });
    }

    const quotaHint = result.success ? inferenceQuotaHint(ZYLOS_DIR, component, skillDir) : null;
    if (entryError) {
      if (result.success) {
        result.success = false;
        result.componentCommitted = true;
        result.commandEntryError = commandEntryError(entryError);
        result.code = entryError.code;
        result.error = entryError.message;
      } else {
        result.error += '\n' + entryError.message;
      }
    }

    if (jsonOutput) {
      return {
        ...result,
        ...(automaticHost && !result.success ? { latest: check.latest } : {}),
        ...(changelog ? { changelog } : {}),
        ...(evalResult ? { evaluation: evalResult } : {}),
        ...(quotaHint && { inferQuotaHint: quotaHint }),
        reply: formatC4Reply('upgrade', { component, ...result, changelog }),
      };
    }
    if (result.sessionShardsSync?.message) console.log(result.sessionShardsSync.message);
    if (result.hookApprovals) {
      console.log(result.hookApprovals.message);
      for (const command of result.hookApprovals.inspect) console.log(`  ${command}`);
    }
    if (result.success) {
      console.log(`\n${success(`${bold(component)} upgraded: ${dim(result.from)} → ${bold(result.to)}`)}`);
      if (quotaHint) console.log(formatInferenceQuotaHint(component, quotaHint));
      for (const warning of result.warnings || []) console.log(`  ${warn(warning)}`);
      if (changelog) {
        console.log(`\n${heading('Changelog:')}\n${changelog}`);
      }
    } else {
      const failureLabel = result.failedStep === 0 ? 'Upgrade preflight failed' : `Upgrade failed (step ${result.failedStep})`;
      const label = result.componentCommitted ? 'Upgrade committed with command entry errors' : failureLabel;
      console[result.componentCommitted ? 'error' : 'log'](`\n${error(`${label}: ${result.error}`)}`);

      if (result.rollback?.performed) {
        console.log(`\n${bold('Auto-rollback performed:')}`);
        for (const r of result.rollback.steps || []) {
          if (r.success) {
            console.log(`  ${success(r.action)}`);
          } else if (r.action === 'keep_service_stopped') {
            console.log(`  ${error(`${r.action}: ${r.error}`)}`);
          } else {
            console.log(`  ${error(r.action)}`);
          }
        }
      }
    }

    return result;
  } finally {
    // Always: cleanup temp + release lock
    cleanupTemp(tempDir);
    releaseLock(component);
  }
}

/**
 * Clean old .backup/ directories, keeping only the latest.
 */
function cleanOldBackups(skillDir) {
  const backupRoot = path.join(skillDir, '.backup');
  if (!fs.existsSync(backupRoot)) return;

  try {
    const entries = fs.readdirSync(backupRoot).sort();
    // Keep the last one, remove the rest
    for (let i = 0; i < entries.length - 1; i++) {
      const root = fs.realpathSync(SKILLS_DIR);
      removeOwnedTree(root, path.join(root, path.relative(SKILLS_DIR, backupRoot), entries[i]));
    }
  } catch {
    // Non-critical, ignore
  }
}

/**
 * Handle --all: upgrade all components
 */
async function upgradeAllComponents({ checkOnly, jsonOutput, skipConfirm, skipEval, beta = false, mode = 'merge', withUpstream }) {
  if (!checkOnly && !skipConfirm && !process.stdin.isTTY) {
    reportUpgradeConfirmationRequired({ action: 'upgrade_all' }, jsonOutput);
    process.exitCode = 1;
    return;
  }
  const components = loadComponents();
  const names = Object.keys(components).filter(name => name !== 'dashboard');
  const results = [];
  const action = checkOnly ? 'check_all' : 'upgrade_all';
  const needsUpstream = name => {
    const source = components[name].source;
    return !isLocalComponentSource(source) && source?.type !== 'git';
  };

  for (const component of names) {
    if (!jsonOutput) console.log(`\nChecking ${bold(component)}...`);
    const check = () => checkForUpdates(component, { beta, batch: true });
    let result;
    try {
      result = await (needsUpstream(component) ? withUpstream(check) : check());
    } catch (err) {
      result = { success: false, error: 'remote_version_failed', message: err.message };
    }
    const status = result.skipped ? 'skipped' : !result.success ? 'failed' : result.hasUpdate ? 'available' : 'current';
    results.push({ component, ...result, status });

    if (!jsonOutput && status === 'available') console.log(`  ${dim(result.current)} → ${bold(result.latest)}`);
    if (!jsonOutput && status === 'skipped') console.log(`  ${dim(`Skipped: ${result.message}`)}`);
    if (!jsonOutput && status === 'failed') console.log(`  ${warn(result.message || result.error)}`);
  }

  const updatable = results.filter(r => r.status === 'available');
  const checksFailed = results.filter(r => r.status === 'failed').length;
  let cancelled = false;
  if (updatable.length > 0) {
    if (!jsonOutput) console.log(`\n${bold(`${updatable.length}`)} component(s) have updates available.`);
    if (checkOnly) {
      if (!jsonOutput) console.log(dim('Run "zylos upgrade --all --yes" to upgrade all.'));
    } else {
      const confirmed = skipConfirm || await promptYesNo('Upgrade all components? [y/N]: ', false, jsonOutput ? process.stderr : process.stdout);
      cancelled = !confirmed;
      if (cancelled && !jsonOutput) console.log('Upgrade cancelled.');
    }
  }

  if (!checkOnly && !cancelled) {
    for (const entry of updatable) {
      const { component } = entry;
      if (!jsonOutput) console.log(`\n${heading(`─── ${component} ───`)}`);
      const upgrade = () => handleUpgradeFlow(component, { jsonOutput, skipConfirm: true, skipEval, beta, mode, batch: true });
      let result;
      try {
        result = await (needsUpstream(component) ? withUpstream(upgrade) : upgrade());
      } catch (err) {
        result = reportComponentFailure('upgrade', component, { error: err.message }, jsonOutput);
      }
      Object.assign(entry, result, {
        status: result.skipped ? 'skipped' : !result.success ? 'failed' : result.pending ? 'pending' : result.action === 'check' ? 'current' : 'upgraded',
      });
    }
  }

  const failed = results.filter(r => r.status === 'failed').length;
  const skipped = results.filter(r => r.status === 'skipped').length;
  const summary = formatC4Reply('check-all', { total: names.length, updatable: updatable.length, components: results });
  const reply = names.length === 0 ? 'No components installed.' : cancelled ? `Upgrade cancelled.\n\n${summary}` : summary;
  if (jsonOutput) {
    const output = {
      action, success: failed === 0, total: names.length, updatable: updatable.length,
      failed, skipped, components: results, reply,
    };
    if (failed) output.message = `${failed} component(s) failed`;
    if (failed && failed === checksFailed) output.error = 'component_checks_failed';
    console.log(JSON.stringify(output, null, 2));
  } else if (updatable.length === 0) {
    if (failed) console.log(`\n${warn('No remotely updatable components found; see checks above.')}`);
    else if (!skipped) console.log(names.length === 0 ? reply : `\n${success(reply)}`);
  }
  if (failed) process.exitCode = 1;
}

/**
 * Detect local modifications only in skills declared under skills/ in packageDirs.
 * @param {string[]} packageDirs - Roots of the installed and, when available, downloaded Core packages.
 * Returns array of { skill, changes } for skills with modifications.
 */
function detectCoreSkillChanges(packageDirs) {
  const results = [];
  if (!fs.existsSync(SKILLS_DIR)) return results;

  const coreSkills = new Set(packageDirs.flatMap(dir => declared(dir, { allowMissing: true })));
  for (const entry of fs.readdirSync(SKILLS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory() || !coreSkills.has(entry.name)) continue;
    const skillDir = path.join(SKILLS_DIR, entry.name);
    const changes = detectChanges(skillDir);
    if (changes && (changes.modified.length > 0 || changes.added.length > 0)) {
      results.push({ skill: entry.name, changes });
    }
  }
  return results;
}

// Already at the latest version, but present databases are older than the
// installed code: only the protected upgrade migrates them.
function pendingMigrationsText(migrations) {
  const list = migrations.map(row => `${row.source} ${row.fromVersion} → ${row.toVersion}`).join(', ');
  return `${migrations.length} database(s) need migration (${list}). Run "zylos upgrade --self --yes" to migrate them.`;
}
function pendingMigrationsReply(current, migrations) {
  return `zylos-core is up to date (v${current}), but ${pendingMigrationsText(migrations)}`;
}

/**
 * Handle --self --check: check for zylos-core updates only (no lock needed).
 * Explicit versions check only precedence and tag existence; other checks
 * download to a temp directory for file comparison by Claude.
 */
function handleSelfCheckOnly({ jsonOutput, branch, beta = false, version }) {
  const check = checkForCoreUpdates({ branch, beta, version });

  const failCheck = failure => {
    if (jsonOutput) {
      const errOutput = { action: 'check', target: 'zylos-core', ...failure };
      errOutput.reply = formatC4Reply('error', failure);
      console.log(JSON.stringify(errOutput, null, 2));
    } else {
      console.error(`Error: ${failure.message}`);
    }
    process.exit(1);
  };
  if (!check.success) return failCheck(check);

  // No newer version: the upgrade still runs when a present database is older
  // than the installed code. A deployment without its directory has none.
  const installedRoot = path.resolve(import.meta.dirname, '../..');
  let migrations = null;
  if (!check.hasUpdate && !branch) {
    try {
      migrations = fs.existsSync(ZYLOS_DIR)
        ? pendingDatabaseMigrations({ zylosDir: ZYLOS_DIR, installedRoot })
        : [];
    } catch (error) {
      const failure = { success: false, code: upgradeFailureCode(error), error: upgradeFailureMessage(error) };
      if (jsonOutput) console.log(JSON.stringify({ action: 'check', target: 'zylos-core', ...check, ...failure,
        reply: 'Database version check failed: ' + failure.error }, null, 2));
      else console.error('Error: Database version check failed: ' + failure.error);
      process.exit(1);
    }
  }
  const pending = migrations?.length ? { pendingMigrations: migrations } : {};

  if (version !== undefined) {
    const message = check.hasUpdate
      ? 'Version constraints satisfied and exact release tag found. Starting-version acceptance is determined by the target upgrade entry.'
      : migrations.length
        ? `Already at this version (SemVer precedence), but ${pendingMigrationsText(migrations)}`
        : 'Already at this version (SemVer precedence). No upgrade will run; the target tag and starting-version acceptance were not checked.';
    const reply = `zylos-core: ${check.current} -> ${check.latest}. ${message}`;
    if (jsonOutput) console.log(JSON.stringify({ action: 'check', target: 'zylos-core', ...check, ...pending, message, reply }, null, 2));
    else console.log(reply);
    return;
  }

  // When update is available (or --branch forces re-check): download to temp, read changelog, detect local changes
  let changelog = null;
  let tempDir = null;
  let branchNotice;

  // With --branch, always proceed even if versions match (user wants to install specific branch)
  if (check.hasUpdate || branch) {
    // Download new version to temp dir (for template/file comparison by Claude)
    let dlResult;
    try {
      dlResult = downloadCoreToTemp(check.latest, branch);
    } catch (err) {
      dlResult = { success: false, error: err.message };
    }
    if (dlResult.success) {
      tempDir = dlResult.tempDir;

      if (branch) {
        try {
          const pkg = JSON.parse(fs.readFileSync(path.join(tempDir, 'package.json'), 'utf8'));
          if (typeof pkg.version !== 'string' || !pkg.version.trim()) throw new Error('Missing version in package.json.');
          check.latest = pkg.version;
        } catch (error) {
          cleanupCoreTemp(tempDir);
          return failCheck({ success: false, error: 'version_not_found', branch,
            message: `Cannot read the version from branch ${branch}: ${error.message}` });
        }
        check.latestCommit = dlResult.commit;
        check.hasUpdate = true;
        if (check.current === check.latest) {
          const preview = check.latestCommit ? ` (previewed commit ${check.latestCommit.slice(0, 7)})` : '';
          branchNotice = `Cannot confirm the installed commit. Confirming the upgrade will download the selected branch again${preview}.`;
        }
      }

      // Read changelog from downloaded package (more reliable than remote fetch)
      const fullChangelog = readCoreChangelog(tempDir);
      changelog = filterChangelog(fullChangelog, check.current);
    } else if (branch) {
      return failCheck({ success: false, error: 'download_failed', branch,
        message: `Cannot download branch ${branch}: ${dlResult.error}` });
    } else {
      // Fallback: fetch changelog from remote
      try {
        const rawChangelog = fetchRawFile('zylos-ai/zylos-core', 'CHANGELOG.md', `v${check.latest}`);
        changelog = filterChangelog(rawChangelog, check.current);
      } catch {
        try {
          const rawChangelog = fetchRawFile('zylos-ai/zylos-core', 'CHANGELOG.md');
          changelog = filterChangelog(rawChangelog, check.current);
        } catch {
          // CHANGELOG.md may not exist
        }
      }
    }
  }

  // Detect local modifications to core skills
  const allLocalChanges = (check.hasUpdate || branch)
    ? detectCoreSkillChanges(tempDir ? [installedRoot, tempDir] : [installedRoot])
    : [];

  if (jsonOutput) {
    const output = { action: 'check', target: 'zylos-core', ...check };
    if (branch) output.branch = branch;
    if (changelog) output.changelog = changelog;
    const mappedChanges = allLocalChanges.length > 0
      ? allLocalChanges.map(({ skill, changes }) => ({ skill, modified: changes.modified, added: changes.added }))
      : null;
    if (mappedChanges) output.localChanges = mappedChanges;
    if (migrations?.length) {
      output.pendingMigrations = migrations;
      output.reply = pendingMigrationsReply(check.current, migrations);
    } else output.reply = formatC4Reply('self-check', { ...check, changelog, localChanges: mappedChanges, branch, beta, branchNotice });
    console.log(JSON.stringify(output, null, 2));
  } else {
    if (migrations?.length) {
      console.log(pendingMigrationsReply(check.current, migrations));
    } else if (!check.hasUpdate && !branch) {
      console.log(success(`${bold('zylos-core')} is up to date (v${check.current})`));
    } else {
      console.log(`${bold('zylos-core')}: ${dim(check.current)} → ${bold(check.latest)}`);
      if (branchNotice) console.log(branchNotice);

      if (allLocalChanges.length > 0) {
        console.log(`\n${warn('Local modifications:')}`);
        for (const { skill, changes } of allLocalChanges) {
          for (const f of changes.modified) console.log(`  ${yellow('M')} ${skill}/${f}`);
          for (const f of changes.added) console.log(`  ${green('A')} ${skill}/${f}`);
        }
      }

      if (changelog) {
        console.log(`\n${heading('Changelog:')}\n${changelog}`);
      }

      const upgradeTarget = formatUpgradeTarget('--self', null, { branch, beta });
      console.log(`\n${dim(`Run "zylos upgrade ${upgradeTarget} --yes" to upgrade.`)}`);
    }
  }

  cleanupCoreTemp(tempDir);
}

/**
 * Upgrade zylos-core itself.
 * The downloaded package owns all upgrade actions and transaction locking.
 *
 * Returns the result for single and batch callers to render or aggregate.
 */
function assertDownloadedUpgradePackage(tempDir) {
  for (const file of ['package.json', 'cli/lib/upgrade-entry.js']) {
    let stat;
    try { stat = fs.statSync(path.join(tempDir, file)); }
    catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
    if (!stat?.isFile()) throw new Error('Incomplete target package: ' + file);
  }
}

export function runDownloadedUpgrade(handoff, { spawn = spawnSync } = {}) {
  assertDownloadedUpgradePackage(handoff.tempDir);
  const script = path.join(handoff.tempDir, 'cli/lib/upgrade-entry.js');
  const child = spawn(process.execPath, [script], {
    input: JSON.stringify(handoff), stdio: ['pipe', 'inherit', 'inherit'], env: { ...process.env },
  });
  if (child.error) throw child.error;
  return child.status ?? 1;
}

function printUpgradeArgsFailure(message, jsonOutput) {
  if (jsonOutput) console.log(JSON.stringify({ success: false, code: 'INVALID_ARGS', error: message, persisted: [] }));
  else outputSelfUpgradeFailure(console, message);
}

function outputSelfUpgradeFailure(output, message, next) {
  output.error(`Error: ${message}`);
  if (next) output.error(`Next: ${next}`);
}

function reportUpgradeConfirmationRequired(context, jsonOutput, output = console) {
  const message = 'Upgrade requires confirmation in a non-interactive environment. Run again with --yes.';
  if (jsonOutput) {
    output.log(JSON.stringify({ ...context, success: false, error: 'confirmation_required', message, requiresConfirmation: true }));
  } else {
    output.error(`Error: ${message}`);
  }
}

export async function upgradeSelfCore({ branch, beta = false, version, mode = 'merge', jsonOutput = false, skipConfirm = false } = {}, deps = {}) {
  const output = deps.console ?? globalThis.console;
  const installedRoot = deps.installedRoot ?? path.resolve(import.meta.dirname, '../..');
  // Already at the target: older databases still go through the protected
  // transaction, with the installed package as its target. Returns null after
  // reporting a probe failure.
  const pendingMigrations = () => {
    try { return (deps.pendingDatabaseMigrations ?? pendingDatabaseMigrations)({ zylosDir: deps.zylosDir ?? ZYLOS_DIR, installedRoot }); }
    catch (error) {
      if (jsonOutput) output.log(JSON.stringify({success:false, code:upgradeFailureCode(error), error:upgradeFailureMessage(error), persisted:[]}));
      else outputSelfUpgradeFailure(output, 'Database version check failed: ' + upgradeFailureMessage(error));
      return null;
    }
  };
  let sameVersion = null;
  if(mode!=='merge') {
    const failure={success:false,code:'INVALID_ARGS',error:'Core self-upgrade supports only --mode merge.',persisted:[]};
    if(jsonOutput)output.log(JSON.stringify(failure));
    else outputSelfUpgradeFailure(output, failure.error);
    return false;
  }
  if (version !== undefined) {
    // Local explicit-target guard: runs before recovery or remote access.
    const local = (deps.checkCoreTargetVersion ?? checkCoreTargetVersion)(version);
    if (!local.success) {
      if (jsonOutput) output.log(JSON.stringify({success:false, code:local.error, error:local.message, persisted:[]}));
      else outputSelfUpgradeFailure(output, local.message);
      return false;
    }
    // Already at this version: the database probe below decides, after the
    // deployment check and recovery.
    if (!local.hasUpdate) sameVersion = local;
  }
  try {
    const root=deps.zylosDir ?? ZYLOS_DIR;
    if(!fs.existsSync(root))throw Object.assign(Error('Zylos deployment directory is missing. Initialize this deployment before upgrading.'),{code:'ZYLOS_NOT_INITIALIZED'});
    (deps.recoverBeforeUpgrade ?? recoverBeforeUpgrade)(root);
  } catch (error) {
    const output = deps.console ?? globalThis.console;
    if (jsonOutput) output.log(JSON.stringify({success:false, code:upgradeFailureCode(error), error:upgradeFailureMessage(error),
      persisted:error.persisted || [], recovery_required:error.recovery_required === true, ...(error.next ? {next:error.next} : {})}));
    else {
      const running = error.recovery_required && runningUpgradeNotice(deps.zylosDir ?? ZYLOS_DIR);
      outputSelfUpgradeFailure(output, running?.error || error.message, running?.next || error.next);
    }
    return false;
  }
  let check;
  try { check = sameVersion ?? (deps.checkForCoreUpdates ?? checkForCoreUpdates)({ branch, beta, version }); }
  catch (error) {
    if (jsonOutput) output.log(JSON.stringify({success:false, code:upgradeFailureCode(error), error:upgradeFailureMessage(error), persisted:[]}));
    else outputSelfUpgradeFailure(output, upgradeFailureMessage(error), error.next);
    return false;
  }
  if (!check.success) {
    const error = {code:check.code, message:check.message || check.error || 'Core version check failed.'};
    if (jsonOutput) output.log(JSON.stringify({success:false, code:upgradeFailureCode(error), error:upgradeFailureMessage(error), persisted:[]}));
    else outputSelfUpgradeFailure(output, upgradeFailureMessage(error), check.next);
    return false;
  }
  let migrations = null;
  if (!branch && !check.hasUpdate) {
    migrations = pendingMigrations();
    if (!migrations) return false;
    if (!migrations.length) {
      if (sameVersion) {
        const reply = `zylos-core is already at version ${check.current} (SemVer precedence).`;
        if (jsonOutput) output.log(JSON.stringify({ action: 'check', target: 'zylos-core', ...check, reply }));
        else output.log(reply);
      } else if (jsonOutput) output.log(JSON.stringify({ action: 'check', target: 'zylos-core', ...check }));
      else output.log('zylos-core is up to date (v' + check.current + ')');
      return true;
    }
    // JSON callers cannot answer the prompt: report what is pending instead.
    if (jsonOutput && !skipConfirm) {
      output.log(JSON.stringify({ action: 'check', target: 'zylos-core', ...check, pendingMigrations: migrations, requiresConfirmation: true,
        reply: pendingMigrationsReply(check.current, migrations) }));
      return true;
    }
  }
  if (!skipConfirm && !process.stdin.isTTY) {
    reportUpgradeConfirmationRequired({ action: 'self_upgrade', target: 'zylos-core' }, jsonOutput, output);
    return false;
  }
  let tempDir;
  try {
    const download = migrations
      ? (deps.copyInstalledCoreToTemp ?? copyInstalledCoreToTemp)(installedRoot)
      : (deps.downloadCoreToTemp ?? downloadCoreToTemp)(check.latest, branch);
    if (!download.success) throw Object.assign(new Error(download.error || download.message || 'Core download failed.'), {code:download.code});
    tempDir = download.tempDir;
    assertDownloadedUpgradePackage(tempDir);

    if (migrations && !jsonOutput) {
      output.log(`${bold('zylos-core')} is up to date (v${check.current}); these databases need migration:`);
      for (const row of migrations) output.log(`  ${row.source}: ${row.fromVersion} → ${row.toVersion}`);
    } else if (!jsonOutput) {
      const fullChangelog = (deps.readCoreChangelog ?? readCoreChangelog)(tempDir);
      const changelog = (deps.filterChangelog ?? filterChangelog)(fullChangelog, check.current);
      const localChanges = (deps.detectCoreSkillChanges ?? detectCoreSkillChanges)([installedRoot, tempDir]);

      output.log(`${bold('zylos-core')}: ${dim(check.current)} → ${bold(check.latest)}`);
      if (localChanges.length > 0) {
        output.log(`\n${warn('Local modifications:')}`);
        for (const { skill, changes } of localChanges) {
          for (const file of changes.modified) output.log(`  ${yellow('M')} ${skill}/${file}`);
          for (const file of changes.added) output.log(`  ${green('A')} ${skill}/${file}`);
        }
      }
      if (changelog) output.log(`\n${heading('Changelog:')}\n${changelog}`);
    }

    const question = migrations ? 'Migrate them now (services stop during the migration)? [y/N]: ' : 'Proceed with zylos-core upgrade? [y/N]: ';
    if (!skipConfirm && !await (deps.promptYesNo ?? promptYesNo)(question)) {
      if (!jsonOutput) output.log('Upgrade cancelled.');
      return true;
    }

    const exitCode = (deps.runDownloadedUpgrade ?? runDownloadedUpgrade)({
      schemaVersion: 1, fromVersion: check.current, tempDir, jsonOutput,
      installedRoot,
      zylosDir: deps.zylosDir ?? ZYLOS_DIR,
    });
    process.exitCode = exitCode;
    return exitCode === 0;
  } catch (error) {
    if (jsonOutput) output.log(JSON.stringify({ success: false, code: upgradeFailureCode(error), error: upgradeFailureMessage(error), persisted:[] }));
    else outputSelfUpgradeFailure(output, upgradeFailureMessage(error), error.next);
    return false;
  } finally {
    if (tempDir) (deps.cleanupCoreTemp ?? cleanupCoreTemp)(tempDir);
  }
}

export async function uninstallComponent(args, deps = {}) {
  // zylos uninstall --self → full system uninstall
  if (args.includes('--self')) {
    const hasTarget = args.some(a => !a.startsWith('-'));
    if (hasTarget) {
      console.error('Error: --self cannot be combined with a component name.');
      console.error('  To uninstall a component:  zylos uninstall <name>');
      console.error('  To uninstall zylos itself: zylos uninstall --self');
      process.exit(1);
    }
    const { selfUninstall } = await import('./self-uninstall.js');
    return selfUninstall(args);
  }

  const checkOnly = args.includes('--check');
  const jsonOutput = args.includes('--json');
  const explicitPurge = args.includes('--purge') || args.includes('purge');
  const skipConfirm = args.includes('--yes') || args.includes('-y');
  const explicitConfirm = args.includes('confirm') || args.includes('purge');
  const force = args.includes('--force');
  const target = args.find(arg => !arg.startsWith('-') && arg !== 'confirm' && arg !== 'purge');

  if (!target) {
    console.error('Usage: zylos uninstall <name> [options]');
    console.log('\nOptions:');
    console.log('  --check    Preview what will be removed');
    console.log('  --json     Output in JSON format');
    console.log('  --purge    Also remove data directory');
    console.log('  --force    Remove even if other components depend on it');
    console.log('  --yes, -y  Skip confirmation (keeps data)');
    console.log('  --self     Uninstall zylos entirely from the system');
    process.exit(1);
  }

  if (target === 'dashboard') {
    const options = { zylosDir: deps.zylosDir || ZYLOS_DIR };
    let result = inspectDashboardRegistrationCleanup(options);
    if (result.success && explicitPurge) {
      result = { success: false, error: 'purge_not_supported', message: 'Dashboard registration cleanup retains all files and data; --purge is not supported.' };
    } else if (result.success && !checkOnly) {
      const confirmed = skipConfirm || explicitConfirm || await (deps.promptYesNo || promptYesNo)('Remove standalone Dashboard registration? Built-in Dashboard, files and data will be retained. [y/N] ', false);
      result = confirmed ? cleanupDashboardRegistration(options) : { success: false, error: 'cancelled', message: 'Dashboard cleanup cancelled.' };
    }
    result = { action: checkOnly ? 'uninstall_check' : 'uninstall', component: target, ...result };
    if (jsonOutput) console.log(JSON.stringify(result));
    else {
      console[result.success ? 'log' : 'error'](result.message || 'Preview: remove standalone Dashboard registration from components.json; data and built-in Dashboard retained.');
      if (result.manualCleanup) console.log(result.manualCleanup);
    }
    if (!result.success) process.exitCode = 1;
    return result;
  }

  if (checkOnly) {
    return handleUninstallCheck(target, { jsonOutput });
  }

  try {
    assertComponentAdmission(ZYLOS_DIR, target);
    const ok = await handleRemoveFlow(target, { purge: explicitPurge, skipConfirm: skipConfirm || explicitConfirm,
      force, jsonOutput, syncRuntimeHooks: deps.syncRuntimeHooks });
    if (!ok) process.exitCode = 1;
  } catch (error) {
    if (!isComponentBusy(error.code)) throw error;
    const result = reportComponentFailure('uninstall', target, { error: error.code, message: error.message }, jsonOutput);
    if (jsonOutput) console.log(JSON.stringify(result, null, 2));
    process.exitCode = 1;
  }
}

/**
 * Find components that depend on the given target.
 */
function findDependents(target) {
  const components = loadComponents();
  const dependents = [];
  for (const name of Object.keys(components)) {
    if (name === target) continue;
    const skillDir = path.join(SKILLS_DIR, name);
    const skill = parseSkillMd(skillDir);
    const deps = skill?.frontmatter?.dependencies || [];
    if (deps.includes(target)) dependents.push(name);
  }
  return dependents;
}

/**
 * Resolve PM2 service name from SKILL.md or fallback to zylos-<name>.
 */
function resolveServiceName(name) {
  const skillDir = path.join(SKILLS_DIR, name);
  const skill = parseSkillMd(skillDir);
  return skill?.frontmatter?.lifecycle?.service?.name || `zylos-${name}`;
}

/**
 * Handle --check for uninstall: preview what will be removed.
 */
function handleUninstallCheck(target, { jsonOutput }) {
  const components = loadComponents();

  if (!components[target]) {
    const errMsg = `Component "${target}" is not installed.`;
    if (jsonOutput) {
      const output = { action: 'uninstall_check', component: target, error: 'not_installed', message: errMsg };
      output.reply = formatC4Reply('error', { message: errMsg });
      console.log(JSON.stringify(output, null, 2));
    } else {
      console.error(`Error: ${errMsg}`);
    }
    process.exit(1);
  }

  const comp = components[target];
  const skillDir = path.join(SKILLS_DIR, target);
  const dataDir = path.join(COMPONENTS_DIR, target);
  const serviceName = resolveServiceName(target);
  const dependents = findDependents(target);

  if (jsonOutput) {
    const output = {
      action: 'uninstall_check',
      component: target,
      version: comp.version,
      service: serviceName,
      skillDir,
      dataDir,
      bin: comp.commandBins ? Object.fromEntries(Object.keys(comp.commandBins).map(name => [name, path.join(ZYLOS_DIR, 'bin', name)])) : comp.bin || null,
      dependents,
    };
    output.reply = formatC4Reply('uninstall-check', {
      component: target,
      version: comp.version,
      service: serviceName,
      dependents,
      dataDir,
    });
    console.log(JSON.stringify(output, null, 2));
  } else {
    console.log(`\nUninstall ${bold(`"${target}"`)} (v${bold(comp.version)})?`);
    console.log(`\n${bold('Will remove:')}`);
    console.log(`  Service:   ${serviceName} (pm2)`);
    console.log(`  Skill dir: ${dim(skillDir)}`);
    console.log(`  Data dir:  ${dim(dataDir)} (kept)`);
    const commands = Object.keys(comp.commandBins ?? comp.bin ?? {});
    if (commands.length) console.log(`  Component commands: ${commands.join(', ')}`);

    if (dependents.length > 0) {
      console.log(`\n${warn(`These components depend on "${target}":`)}`);
      for (const d of dependents) console.log(`  - ${bold(d)}`);
    }

    console.log(`\n${dim(`Run "zylos uninstall ${target} --yes" to proceed.`)}`);
  }
}

/**
 * Remove flow: dependency check → confirm → stop PM2 → delete dirs → update components.json.
 * Returns true on success, false on failure.
 */
async function handleRemoveFlow(target, { purge, skipConfirm, force, jsonOutput, syncRuntimeHooks }) {
  const components = loadComponents();

  if (!components[target]) {
    const errMsg = `Component "${target}" is not installed.`;
    if (jsonOutput) {
      const output = { action: 'uninstall', component: target, success: false, error: errMsg };
      output.reply = formatC4Reply('error', { message: errMsg });
      console.log(JSON.stringify(output, null, 2));
    } else {
      console.error(`Error: ${errMsg}`);
    }
    return false;
  }

  const skillDir = path.join(SKILLS_DIR, target);
  const dataDir = path.join(COMPONENTS_DIR, target);

  // Check dependencies
  const dependents = findDependents(target);
  if (dependents.length > 0 && !force) {
    const errMsg = `Cannot remove "${target}" — depends: ${dependents.join(', ')}. Use --force.`;
    if (jsonOutput) {
      const output = { action: 'uninstall', component: target, success: false, error: errMsg, dependents };
      output.reply = formatC4Reply('error', { message: errMsg });
      console.log(JSON.stringify(output, null, 2));
    } else {
      console.error(`Error: Cannot remove "${target}" \u2014 the following components depend on it:`);
      for (const d of dependents) console.error(`  - ${bold(d)}`);
      console.error(`\n${dim('Use --force to remove anyway.')}`);
    }
    return false;
  }

  if (dependents.length > 0 && !jsonOutput) {
    console.log(warn(`The following components depend on "${target}":`));
    for (const d of dependents) console.log(`  - ${bold(d)}`);
    console.log('');
  }

  // Show what will be removed
  const serviceName = resolveServiceName(target);
  if (!jsonOutput) {
    console.log(`${bold(`Will remove "${target}":`)}`);
    console.log(`  Service:   ${serviceName} (pm2)`);
    console.log(`  Skill dir: ${dim(skillDir)}`);
    if (purge) {
      console.log(`  Data dir:  ${dim(dataDir)} ${red('(--purge)')}`);
    } else {
      console.log(`  Data dir:  ${dim(dataDir)} (kept)`);
    }
  }

  // Confirmation
  if (!skipConfirm) {
    const confirmed = await promptYesNo('\nProceed? [y/N]: ');
    if (!confirmed) {
      console.log('Cancelled.');
      return true; // not an error
    }

    // Ask about data directory if --purge not explicitly set
    if (!purge && fs.existsSync(dataDir)) {
      purge = await promptYesNo('Also remove data directory? [y/N]: ');
    }
  }

  // Reject unpaired route markers before the pre-uninstall hook, service stop,
  // or any file removal. A missing Caddyfile is allowed.
  const markerCheck = checkCaddyRouteMarkers(target);
  if (!markerCheck.success) {
    if (jsonOutput) {
      const output = { action: 'uninstall', component: target, success: false, error: markerCheck.error };
      output.reply = formatC4Reply('error', { message: markerCheck.error });
      console.log(JSON.stringify(output, null, 2));
    } else {
      console.error(error(markerCheck.error));
    }
    return false;
  }

  // Execute removal, collect step results
  const steps = [];

  // 0. Run pre-uninstall hook (before stopping service or removing files)
  const skillMd = parseSkillMd(skillDir);
  const hooks = skillMd?.frontmatter?.lifecycle?.hooks || {};
  if (hooks['pre-uninstall']) {
    const hookPath = path.resolve(skillDir, hooks['pre-uninstall']);
    if (fs.existsSync(hookPath)) {
      if (!jsonOutput) console.log(`  ${cyan('Running pre-uninstall hook...')}`);
      try {
        const command = componentNodeCommand(ZYLOS_DIR, target, skillDir, hookPath);
        execFileSync(command.file, command.args, {
          detached: command.args[0] !== hookPath,
          cwd: skillDir,
          stdio: jsonOutput ? 'pipe' : 'inherit',
          env: { ...process.env, ZYLOS_COMPONENT: target, ZYLOS_SKILL_DIR: skillDir, ZYLOS_DATA_DIR: dataDir },
        });
        steps.push({ action: 'Pre-uninstall hook complete', success: true });
        if (!jsonOutput) console.log(`  ${success('Pre-uninstall hook complete.')}`);
      } catch (err) {
        steps.push({ action: 'Pre-uninstall hook failed', success: false, error: err.message });
        if (!jsonOutput) console.log(`  ${warn('Pre-uninstall hook had issues (continuing anyway).')}`);
      }
    }
  }

  const { removeComponentHookApprovals } = await import('../lib/component-hook-approvals.js');
  const { removeLegacyComponentShards } = await import('../../skills/activity-monitor/scripts/shard-registry.js');
  let reloadPublicWeb = false;
  const remove = (holdsAdmission = false) => {
    assertComponentAdmission(ZYLOS_DIR, target);
    const current = loadComponents();
    const comp = current[target];
    if (!comp) return;
    removeComponentSchedules(ZYLOS_DIR, target);
    reloadPublicWeb = readCaddySandboxProfile(ZYLOS_DIR, target)?.publicWeb?.enabled === true;
    const purgeSandboxState = purge && holdsAdmission;
    if (!purgeSandboxState && resetUninstalledProfile(ZYLOS_DIR, target)) {
      steps.push({ action: 'Component profile reset', success: true });
    }
    // 1. Stop + delete PM2 service (use execFileSync to avoid shell injection)
    try {
      try { execFileSync(toolPath('pm2'), ['stop', serviceName], { stdio: 'pipe' }); } catch { /* ignore */ }
      execFileSync(toolPath('pm2'), ['delete', serviceName], { stdio: 'pipe' });
      steps.push({ action: 'PM2 service removed', success: true });
      if (!jsonOutput) console.log(`  ${success(`PM2 service "${serviceName}" removed`)}`);
    } catch {
      steps.push({ action: 'PM2 service not found', success: false });
      if (!jsonOutput) console.log(`  ${dim('○')} ${dim(`PM2 service "${serviceName}" not found (skipped)`)}`);
    }

    // 2.5. Remove Caddy routes and provider registrations
    try {
      registerProvider(target, null);
    } catch (err) {
      steps.push({ action: 'Provider registration removal failed', success: false, error: err.message });
      if (!jsonOutput) console.log(warn(`Provider registration removal failed: ${err.message}`));
    }
    let caddyResult;
    try {
      caddyResult = removeCaddyRoutes(target);
    } catch (err) {
      caddyResult = { success: false, action: 'skipped', error: `Caddy route removal skipped: ${err.message}` };
    }
    if (caddyResult.success && caddyResult.action === 'removed') {
      steps.push({ action: 'Caddy routes removed', success: true, notice: caddyResult.notice });
      if (!jsonOutput) console.log(`  ${success('Caddy routes removed')}`);
      if (!jsonOutput && caddyResult.notice) console.log(`  ${warn(caddyResult.notice)}`);
    } else if (caddyResult.action === 'not_found') {
      // No routes to remove — skip silently
    } else if (!caddyResult.success) {
      steps.push({ action: 'Caddy route removal failed', success: false, error: caddyResult.error });
      if (!jsonOutput) console.log(`  ${error(`Caddy route removal failed: ${caddyResult.error}`)}`);
    }

    // Clear executable approvals before removing the code. Reinstall must ask again.
    removeComponentHookApprovals(ZYLOS_DIR, target);
    removeLegacyComponentShards(ZYLOS_DIR, target);

    // 3. Remove skill directory
    if (fs.lstatSync(skillDir, { throwIfNoEntry: false })) {
      const root = fs.realpathSync(SKILLS_DIR);
      removeOwnedTree(root, path.join(root, path.relative(SKILLS_DIR, skillDir)));
      steps.push({ action: 'Skill directory removed', success: true });
      if (!jsonOutput) console.log(`  ${success('Skill directory removed')}`);
    } else {
      steps.push({ action: 'Skill directory not found', success: false });
      if (!jsonOutput) console.log(`  ${dim('○')} ${dim('Skill directory not found (skipped)')}`);
    }

    // 4. Remove data directory if --purge
    if (purge) {
      if (fs.lstatSync(dataDir, { throwIfNoEntry: false })) {
        const root = fs.realpathSync(COMPONENTS_DIR);
        removeOwnedTree(root, path.join(root, path.relative(COMPONENTS_DIR, dataDir)));
        steps.push({ action: 'Data directory removed', success: true });
        if (!jsonOutput) console.log(`  ${success('Data directory removed')}`);
      } else {
        steps.push({ action: 'Data directory not found', success: false });
        if (!jsonOutput) console.log(`  ${dim('○')} ${dim('Data directory not found (skipped)')}`);
      }
      if (purgeSandboxState) {
        const profileFile = componentProfilePath(ZYLOS_DIR, target);
        let removed = false;
        for (const file of [profileFile, profileFile + '.lock', componentOperationPath(ZYLOS_DIR, target)]) {
          try {
            fs.unlinkSync(file);
            removed = true;
          } catch (err) {
            if (err.code === 'ENOENT') continue;
            steps.push({ action: 'Sandbox state removal failed', success: false, error: err.message });
            if (!jsonOutput) console.log(warn(`Sandbox state removal failed: ${err.message}`));
          }
        }
        if (removed) {
          steps.push({ action: 'Sandbox state removed', success: true });
          if (!jsonOutput) console.log(`  ${success('Sandbox state removed')}`);
        }
      }
    } else {
      steps.push({ action: 'Data directory kept', success: true });
    }

    // 5. Update components.json
    updateComponentRegistry({ unset: [target] });
    steps.push({ action: 'Removed from components.json', success: true });
    if (!jsonOutput) console.log(`  ${success('Removed from components.json')}`);
  };
  if (process.platform === 'linux' && /^[a-z0-9][a-z0-9._-]{0,95}$/.test(target)) {
    withComponentAdmission(ZYLOS_DIR, target, () => remove(true));
  } else {
    remove();
  }

  let entryError;
  try { rebuildCommandEntries(ZYLOS_DIR); }
  catch (cause) {
    entryError = cause;
    steps.push({ action: 'Update component command entries', success: false, error: cause.message });
  }

  const sessionShardsSync = await syncSessionShards(ZYLOS_DIR, syncRuntimeHooks);
  if (!jsonOutput && sessionShardsSync.message) console.log(sessionShardsSync.message);

  if (reloadPublicWeb) {
    const result = await reloadSandboxGateway(ZYLOS_DIR, 'component:' + target);
    if (result.status !== 200 && result.reason !== 'GATEWAY_UNREACHABLE') {
      steps.push({ action: 'Sandbox web routes reload failed', success: false, error: result.reason });
      if (!jsonOutput) console.warn('Could not reload sandbox web routes after uninstall.');
    }
  }
  try { await stopSandboxGatewayIfIdle(ZYLOS_DIR); }
  catch { console.error('Could not reclaim the idle sandbox gateway'); }

  if (jsonOutput) {
    const output = {
      action: 'uninstall', component: target, success: !entryError, steps, sessionShardsSync,
      ...(entryError && { code: entryError.code, error: entryError.message, componentCommitted: true }),
    };
    output.reply = formatC4Reply('uninstall', output);
    console.log(JSON.stringify(output, null, 2));
  } else {
    console.log(`\n${success(`${bold(target)} uninstalled.`)}`);
    if (entryError) console.error(entryError.message);
  }

  return !entryError;
}

/**
 * Show detailed information about a component.
 */
export async function infoComponent(args) {
  const jsonOutput = args.includes('--json');
  const target = args.find(arg => !arg.startsWith('-'));

  if (!target) {
    console.error('Usage: zylos info <name> [--json]');
    process.exit(1);
  }

  if (target === 'dashboard') {
    const result = { action: 'info', success: false, component: target, error: 'core_managed',
      message: 'Dashboard is bundled with Core; use zylos upgrade --self.' };
    if (jsonOutput) console.log(JSON.stringify(result)); else console.error(result.message);
    process.exitCode = 1;
    return;
  }

  const components = loadComponents();
  if (!components[target]) {
    console.error(`Error: Component "${target}" is not installed.`);
    process.exit(1);
  }

  const comp = components[target];
  const skillDir = path.join(SKILLS_DIR, target);
  const dataDir = path.join(COMPONENTS_DIR, target);

  // Parse SKILL.md
  const skill = parseSkillMd(skillDir);
  const fm = skill?.frontmatter || {};
  const description = fm.description || '';
  const deps = fm.dependencies || [];
  const serviceName = fm.lifecycle?.service?.name || `zylos-${target}`;

  // PM2 status
  let pm2Status = null;
  try {
    const pm2Json = execFileSync(toolPath('pm2'), ['jlist'], { encoding: 'utf8' });
    const processes = JSON.parse(pm2Json);
    const proc = processes.find(p => p.name === serviceName);
    if (proc) {
      pm2Status = {
        status: proc.pm2_env?.status || 'unknown',
        pid: proc.pid,
        uptime: proc.pm2_env?.pm_uptime || null,
      };
    }
  } catch {
    // pm2 not available or no processes
  }

  // Local changes
  const changes = detectChanges(skillDir);

  if (jsonOutput) {
    const info = {
      name: target,
      version: comp.version,
      description,
      type: comp.type || 'unknown',
      repo: comp.repo,
      installedAt: comp.installedAt || null,
      upgradedAt: comp.upgradedAt || null,
      service: { name: serviceName, ...pm2Status },
      skillDir,
      dataDir,
      dependencies: deps,
      changes: changes ? {
        modified: changes.modified.length,
        added: changes.added.length,
        deleted: changes.deleted.length,
      } : null,
    };
    info.reply = formatC4Reply('info', { name: target, version: comp.version, description, type: comp.type, repo: comp.repo, service: { name: serviceName, ...pm2Status } });
    console.log(JSON.stringify(info, null, 2));
    return;
  }

  // Human-readable output
  const skillExists = fs.existsSync(skillDir);
  const statusIcon = skillExists ? green('✓') : red('✗');
  console.log(`\n${bold(target)} (v${bold(comp.version)}) ${statusIcon}\n`);

  if (description) console.log(`  Description:  ${description}`);
  console.log(`  Type:         ${comp.type || 'unknown'}`);
  console.log(`  Repo:         ${dim(comp.repo)}`);
  if (comp.installedAt) console.log(`  Installed:    ${dim(comp.installedAt)}`);
  if (comp.upgradedAt) console.log(`  Upgraded:     ${dim(comp.upgradedAt)}`);

  // Service info
  console.log('');
  if (pm2Status) {
    let uptimeStr = '';
    if (pm2Status.uptime) {
      const ms = Date.now() - pm2Status.uptime;
      const days = Math.floor(ms / 86400000);
      const hours = Math.floor((ms % 86400000) / 3600000);
      if (days > 0) uptimeStr = `, uptime ${days}d${hours}h`;
      else if (hours > 0) uptimeStr = `, uptime ${hours}h`;
    }
    console.log(`  Service:      ${serviceName} (pm2)`);
    const statusColor = (pm2Status.status === 'online' || pm2Status.status === 'running') ? green : (pm2Status.status === 'stopped' || pm2Status.status === 'errored') ? red : (s) => s;
    console.log(`  Status:       ${statusColor(pm2Status.status)} (pid ${pm2Status.pid}${uptimeStr})`);
  } else {
    console.log(`  Service:      ${serviceName} (pm2)`);
    console.log(`  Status:       ${red('not running')}`);
  }

  // Directories
  console.log('');
  console.log(`  Skill Dir:    ${dim(skillDir)}`);
  console.log(`  Data Dir:     ${dim(dataDir)}`);

  // Dependencies
  if (deps.length > 0) {
    console.log('');
    console.log(`  Dependencies: ${deps.join(', ')}`);
  }

  // Local changes
  if (changes) {
    const total = changes.modified.length + changes.added.length + changes.deleted.length;
    if (total > 0) {
      const parts = [];
      if (changes.modified.length) parts.push(`${yellow(`${changes.modified.length} modified`)}`);
      if (changes.added.length) parts.push(`${green(`${changes.added.length} added`)}`);
      if (changes.deleted.length) parts.push(`${red(`${changes.deleted.length} deleted`)}`);
      console.log(`  Local Changes: ${parts.join(', ')}`);
    }
  }

  console.log('');
}

export async function listComponents() {
  const components = loadComponents();
  const names = Object.keys(components);

  if (names.length === 0) {
    console.log('No components installed.');
    console.log(`\n${dim('Use "zylos search <keyword>" to find available components.')}`);
    console.log(dim('Use "zylos add <name>" to install a component.'));
    return;
  }

  console.log(`${heading('Installed Components')}\n${heading('====================')}\n`);

  for (const name of names) {
    const comp = components[name];
    const skillDir = path.join(SKILLS_DIR, name);
    const installed = fs.existsSync(skillDir) ? green('✓') : red('✗');

    console.log(`${installed} ${bold(name)} (v${bold(comp.version)})`);
    console.log(`  Type: ${comp.type || 'unknown'}`);
    console.log(`  Installation: ${componentSandboxSelected(ZYLOS_DIR, name) ? 'Sandbox' : 'Host'}`);
    console.log(`  Repo: ${dim(comp.repo)}`);
    console.log(`  Installed: ${dim(comp.installedAt || 'unknown')}`);
    if (comp.deliveredVia?.type === 'file' && !comp.deliveredVia.verified) {
      console.log(`  ${yellow('Delivered via file — checksum NOT verified (--trust-file)')}`);
    }
    console.log('');
  }
}

export async function searchComponents(args) {
  const keyword = args[0] || '';

  console.log(`${dim('Searching components...')}\n`);

  const registry = await loadRegistry();
  const results = [];

  for (const [name, info] of Object.entries(registry)) {
    if (!keyword ||
        name.includes(keyword) ||
        (info.description && info.description.toLowerCase().includes(keyword.toLowerCase()))) {
      results.push({ name, ...info });
    }
  }

  if (results.length === 0) {
    console.log('No components found.');
    if (keyword) {
      console.log(`\n${dim('Try searching without keyword or install directly:')}`);
      console.log(dim('  zylos add <github-url>'));
    }
    return;
  }

  console.log(`${heading('Available Components')}\n${heading('====================')}\n`);

  const installed = loadComponents();

  for (const comp of results) {
    const status = installed[comp.name] ? green('[installed]') : '';
    console.log(`${bold(comp.name)} ${status}`);
    console.log(`  ${comp.description}`);
    console.log(`  Type: ${comp.type} | Repo: ${dim(comp.repo)}`);
    console.log('');
  }

  console.log(`Found ${bold(`${results.length}`)} component(s).`);
  console.log(`\n${dim('Use "zylos add <name>" to install a component.')}`);
}
