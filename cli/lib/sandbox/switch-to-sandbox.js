import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { loadComponents } from '../components.js';
import { isLocked } from '../lock.js';
import { parseSkillMd } from '../skill.js';
import { componentEcosystemServices } from '../pm2.js';
import { assertComponentAdmission, withComponentAdmission } from './admission.js';
import { acquireSandboxGatewayUse, ensureSandboxGateway, stopSandboxGatewayIfIdle } from './gateway-lifecycle.js';
import { addedPermissions, applyPermissions, describePermissionItems, selectPermissionItems } from './permission-items.js';
import { componentProfilePath } from './policy.js';
import { hashUpgradeProfile, previewComponentProfile, readComponentProfile, sandboxInstallEligibility,
  validateSandboxName } from './profile.js';
import { ensurePrivateDirectory } from './run-record.js';
import { assertStagedSourceHash, hashComponentSourceTree, installStagedDependencies,
  prepareComponentStaging, removeComponentStaging } from './staging.js';
import { commitComponentUpgrade } from './upgrade-transaction.js';

const empty = { requests: { env: [], domains: [], publicWeb: [] }, dashboardApi: [] };
const failure = (code, message) => Object.assign(new Error(message), { code });
function registration(root, name) {
  const installed = loadComponents(path.join(root, '.zylos/components.json'));
  return Object.hasOwn(installed, name) ? installed[name] : null;
}

function storedProfile(root, name) {
  try { return readComponentProfile(root, name); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export function previewSandboxSwitch(root, name, {
  declines = [], probeSupport = true, bindSource = true,
  eligibility = sandboxInstallEligibility,
} = {}) {
  root = fs.realpathSync(root);
  validateSandboxName(name);
  const installed = registration(root, name);
  if (!installed) throw failure('unknown_component', 'Component is not installed');
  const stored = storedProfile(root, name);
  if (stored?.enabled) return null;

  const directory = path.join(root, '.claude/skills', name);
  const skill = parseSkillMd(directory);
  const preview = previewComponentProfile(root, name, directory, skill);
  const service = skill?.frontmatter?.lifecycle?.service;
  const serviceName = service?.name || 'zylos-' + name;
  let { reason } = eligibility(preview.manifest, { probeSupport });
  if (!reason) {
    const names = componentEcosystemServices(path.join(root, 'pm2/ecosystem.config.cjs'), name);
    if (names.length !== 1 || names[0] !== serviceName) reason = 'HOST_SERVICES_MISMATCH';
  }
  const current = stored ?? preview.profile;
  const items = describePermissionItems(addedPermissions(empty, preview, { ...current, enabled: true }), { sandbox: true });
  const result = { eligible: !reason, reason, items };
  if (reason) return result;
  const { selected } = selectPermissionItems(items, declines, { sandbox: true });
  if (!bindSource) return result;

  const { targetProfile } = applyPermissions(root, name, current, selected);
  targetProfile.enabled = true;
  targetProfile.mount.persistentHome = true;
  const sourceTreeSha256 = hashComponentSourceTree(directory);
  const targetProfileHash = hashUpgradeProfile(targetProfile);
  const currentProfileHash = stored ? hashUpgradeProfile(stored) : null;
  const approvalDigest = createHash('sha256')
    .update(JSON.stringify([sourceTreeSha256, currentProfileHash, targetProfileHash])).digest('hex');
  return { ...result, sourceTreeSha256, currentProfileHash, targetProfileHash, approvalDigest, targetProfile, directory, stored,
    initialProfile: preview.profile, registrationHash: hashUpgradeProfile(installed), serviceName, serviceScript: service?.entry };
}

export async function executeSandboxSwitch(root, name, approval, declines = [], {
  preview = previewSandboxSwitch, acquireGateway = acquireSandboxGatewayUse, ensureGateway = ensureSandboxGateway,
  stopGateway = stopSandboxGatewayIfIdle, install = installStagedDependencies, commit = commitComponentUpgrade,
} = {}) {
  const recovery = { rollback: 'none' };
  let staging, release;
  try {
    root = fs.realpathSync(root);
    const plan = preview(root, name, { declines });
    if (!plan) throw failure('already_sandboxed', 'Component is already assigned to the sandbox');
    if (!plan.eligible) throw failure(plan.reason, 'Component is ineligible for sandbox switching (' + plan.reason + ')');
    const mismatch = () => failure('approval_mismatch', 'Switch approval does not match the current preview');
    if (approval !== plan.approvalDigest) throw mismatch();
    const check = expected => {
      assertComponentAdmission(root, name);
      if (isLocked(name).locked) throw failure('UPGRADE_IN_PROGRESS', 'Component is being upgraded');
      const current = storedProfile(root, name);
      if (hashUpgradeProfile(current ?? null) !== hashUpgradeProfile(expected ?? null) ||
          hashUpgradeProfile(registration(root, name) ?? null) !== plan.registrationHash ||
          hashComponentSourceTree(plan.directory) !== plan.sourceTreeSha256) throw mismatch();
    };

    check(plan.stored);
    release = await acquireGateway(root);
    await ensureGateway(root);
    const opId = 'switch-' + randomUUID();
    const sourceMode = fs.statSync(plan.directory).mode & 0o7777;
    staging = await prepareComponentStaging({ root, name, opId, host: false }, {
      acquire: async (_source, destination) => {
        await fs.promises.cp(plan.directory, destination, {
          recursive: true, verbatimSymlinks: true,
          filter: async source => path.basename(source) !== 'node_modules' || !(await fs.promises.lstat(source)).isDirectory(),
        });
        return { success: true };
      },
    });
    // Staging initializes the mount root to 0700 and its parent stays private.
    fs.chmodSync(staging.directory, sourceMode);
    assertStagedSourceHash(staging.directory, plan.sourceTreeSha256);
    await install({ root, name, staging: staging.staging, domains: plan.targetProfile.network.allowDomains },
      { stdio: ['ignore', 'ignore', 'ignore'] });
    assertStagedSourceHash(staging.directory, plan.sourceTreeSha256);
    withComponentAdmission(root, name, () => {
      check(plan.stored);
      if (!plan.stored) {
        for (const directory of ['sandbox', 'sandbox/profiles', 'sandbox/profiles/components']) {
          ensurePrivateDirectory(path.join(root, directory));
        }
        const file = componentProfilePath(root, name);
        const temporary = file + '.' + opId + '.tmp';
        fs.writeFileSync(temporary, JSON.stringify(plan.initialProfile) + '\n', { mode: 0o600, flag: 'wx', flush: true });
        try { fs.linkSync(temporary, file); }
        finally { fs.unlinkSync(temporary); }
      }
    });
    const result = await commit(root, name, {
      kind: 'switch', opId, stagingDir: staging.directory, targetProfile: plan.targetProfile, recovery,
      serviceName: plan.serviceName, serviceScript: plan.serviceScript,
      checkEligibility: () => {
        check(plan.stored ?? plan.initialProfile);
        assertStagedSourceHash(staging.directory, plan.sourceTreeSha256);
      },
    });
    return { component: name, action: 'sandbox_switch', status: result.status === 'upgraded' ? 'switched' : result.status,
      ...(result.caddy && { caddy: result.caddy }) };
  } catch (error) {
    error.code ||= 'sandbox_switch_failed';
    error.rollback = recovery.rollback;
    throw error;
  } finally {
    try {
      if (staging) removeComponentStaging(root, name, staging.staging);
    } finally {
      if (release) {
        release();
        try { await stopGateway(root); }
        catch { console.error('Could not reclaim the idle sandbox gateway'); }
      }
    }
  }
}
