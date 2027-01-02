import { formatComponentSchedules } from '../lib/component-schedule-declarations.js';
import { componentSandboxSelected } from '../lib/sandbox/component-command.js';
import { formatPermissionItems } from '../lib/sandbox/permission-items.js';
import { executeSandboxSwitch, previewSandboxSwitch } from '../lib/sandbox/switch-to-sandbox.js';
import { inferenceQuotaHint } from './component-access.js';
import { ensureSandboxGateway, sandboxGatewayHealth, sandboxGatewayNeeded } from '../lib/sandbox/gateway-lifecycle.js';
import { ZYLOS_DIR } from '../lib/config.js';
import { upgradeErrorDetails } from '../lib/upgrade-block.js';
import { approveSandboxUpgrade, reloadSandboxGateway, requestSandboxUpgrade, restartSandboxGateway, sandboxUpgradeStatus } from '../lib/sandbox/gateway-client.js';
import { sandboxProxyWarning } from '../lib/sandbox/upstream-proxy.js';
import { loadPolicy } from '../lib/sandbox/policy.js';
import { readDenied, readNetworkErrors, sandboxStatus, updateSandboxProfile } from '../lib/sandbox/profile-control.js';
import { readComponentProfile, formatSystemPackages } from '../lib/sandbox/profile.js';
import { resolveControlTarget } from '../lib/sandbox/c4-group-scope.js';
import { lookupDeniedGrant, withGrant } from '../../skills/dashboard/public/js/wb/sandbox-profile.js';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadComponents } from '../lib/components.js';
import { readComponentHook } from '../lib/component-hook-declarations.js';
import { approveComponentHook, componentHookApprovalRequired, describeComponentHook } from '../lib/component-hook-approvals.js';
import { componentShardHook, loadComponentShardDeclarations } from '../../skills/activity-monitor/scripts/shard-registry.js';

const usage = 'Usage: zylos sandbox status | disable <name> | profile <name> | denied | grant <id> | network-errors | reload [component] | gateway restart\n' +
  '       zylos sandbox enable <name> [--approve <digest>] [--decline <id>]...\n' +
  '       zylos sandbox auto-upgrade <name> on|off | upgrade <name> | upgrade-status <name>\n' +
  '       zylos sandbox upgrade-approve <name> <opId> [--decline <id>]...\n' +
  '       zylos sandbox hooks <inspect|approve> <name> <session_start|before_send|session_start:shard> [digest [all|session-group ...]]';
const component = /^[a-z0-9][a-z0-9._-]{0,95}$/;

function manageHook(root, [action, name, event, digest, ...groups]) {
  if (!component.test(name ?? '') || !event ||
      !((action === 'inspect' && digest === undefined) || (action === 'approve' && digest))) throw new Error(usage);
  if (!Object.hasOwn(loadComponents(path.join(root, '.zylos/components.json')) ?? {}, name)) {
    throw new Error('Component is not installed');
  }
  let declaration;
  if (event.startsWith('session_start:')) {
    const shardName = event.slice('session_start:'.length);
    const { declarations } = loadComponentShardDeclarations({ zylosDir: root });
    const shard = declarations.find(shard => shard.name === shardName);
    if (shard) declaration = componentShardHook(shard, root);
  } else {
    declaration = readComponentHook(name, event, path.join(root, '.claude/skills'));
  }
  if (declaration?.component !== name) throw new Error('Component hook declaration was not found');
  if (action === 'inspect') {
    return { ...describeComponentHook(declaration), approvalRequired: componentHookApprovalRequired(root, name) };
  }
  const scope = groups.length === 1 && groups[0] === 'all' ? 'all' : groups.length ? groups : 'own_channel';
  const approval = approveComponentHook(root, declaration, digest, scope);
  if (event.startsWith('session_start')) {
    return { ...approval, message: 'Session-start approval takes effect at the next session start.' };
  }
  return approval;
}

async function grantDeniedRequest(root, id) {
  const registry = loadComponents(path.join(root, '.zylos/components.json'));
  const { entries } = await readDenied(root);
  const { error, message, entry, name, grant } = lookupDeniedGrant(entries, id, registry);
  if (error) throw new Error(`${error}: ${message}`);
  if (grant.field === 'autoUpgrade') {
    throw new Error(`grant_unsupported: To enable automatic upgrades, use zylos sandbox auto-upgrade ${name} on.`);
  }
  if (grant.field === 'control.hostedTargets') {
    const target = await resolveControlTarget(name, entry.target);
    if (target?.hostedSource !== entry.target) throw new Error('hosted_target_unavailable: The group is no longer hosted.');
  }
  const requireProfile = () => {
    try { readComponentProfile(root, name); }
    catch (error) {
      if (error.code === 'ENOENT') throw new Error('no_profile: This component has no sandbox profile.');
      throw error;
    }
  };
  requireProfile();
  const result = await updateSandboxProfile(root, name, profile => {
    requireProfile();
    const next = withGrant(profile, grant);
    const field = grant.field.split('.')[0];
    return { [field]: next[field] };
  });
  return { ...result, granted: { id, ...grant, sensitive: grant.sensitive === true } };
}

async function upgradeStatusWithQuota(root, name, readUpgradeStatus) {
  const result = await readUpgradeStatus(root, name);
  if (!['upgraded', 'restart_pending'].includes(result.phase)) return result;
  const components = loadComponents(path.join(root, '.zylos/components.json'));
  if (!Object.hasOwn(components, name)) return result;
  const skillDir = components[name]?.skillDir || path.join(root, '.claude/skills', name);
  const hint = inferenceQuotaHint(root, name, skillDir);
  return hint ? { ...result, inferQuotaHint: hint } : result;
}

export async function sandboxCommand(args, { root = ZYLOS_DIR, restart = restartSandboxGateway,
  previewSwitch = previewSandboxSwitch, executeSwitch = executeSandboxSwitch, readUpgradeStatus = sandboxUpgradeStatus,
} = {}) {
  const [action, name, value] = args;
  if (args.length === 0 || (args.length === 1 && ['--help', '-h'].includes(action))) {
    console.log(usage);
    return;
  }
  try {
    let result;
    if (action === 'hooks') result = manageHook(root, args.slice(1));
    else if (args.length === 1 && action === 'status') result = await sandboxStatus(root);
    else if (args.length === 1 && action === 'denied') result = await readDenied(root);
    else if (args.length === 2 && action === 'grant') result = await grantDeniedRequest(root, name);
    else if (args.length === 1 && action === 'network-errors') result = await readNetworkErrors(root);
    else if (args.length === 2 && action === 'gateway' && name === 'restart') result = await restart(root);
    else if (action === 'reload' && (args.length === 1 || (args.length === 2 && component.test(name)))) {
      if (await sandboxGatewayNeeded(root)) await ensureSandboxGateway(root);
      if ((await sandboxGatewayHealth(root)).status === 200 || await sandboxGatewayNeeded(root)) {
        result = await reloadSandboxGateway(root, name === undefined ? undefined : 'component:' + name);
      } else result = { status: 200, ok: true };
    } else if (args.length === 2 && component.test(name) && action === 'profile') result = await loadPolicy(root, name);
    else if (component.test(name) && action === 'enable') {
      const { values: { approve, decline = [] } } = parseArgs({
        args: args.slice(2), options: { approve: { type: 'string' }, decline: { type: 'string', multiple: true } },
      });
      const warning = await sandboxProxyWarning(root).catch(() => null);
      if (warning) console.warn(warning);
      if (args.length === 2 && componentSandboxSelected(root, name)) {
        result = await updateSandboxProfile(root, name, { enabled: true });
      } else if (approve !== undefined) {
        result = await executeSwitch(root, name, approve, decline);
      } else {
        const info = previewSwitch(root, name, { declines: decline });
        if (!info) throw Object.assign(new Error('Component is already assigned to the sandbox'), { code: 'already_sandboxed' });
        const { eligible, reason, items, currentProfileHash, targetProfileHash, approvalDigest, notice, systemPackages, schedules = [], legacySchedules = [] } = info;
        if (!eligible) throw Object.assign(new Error('Component is ineligible for sandbox switching (' + reason + ')'), { code: reason });
        result = {
          action: 'sandbox_switch_preview', component: name, approvalRequired: true, items, notice, ...(systemPackages !== undefined ? { systemPackages } : {}),
          ...(schedules.length && { schedules }), ...(legacySchedules.length && { legacySchedules }),
          install: { sandboxAllowed: eligible, reason }, currentProfileHash, targetProfileHash, approvalDigest,
          reply: [
            'Installation mode: Sandbox',
            ...(notice === 'NO_SANDBOX_SECTION' ? ['Notice: this component did not declare sandbox permissions. The sandbox defaults to denying environment variables, network domains, and public web routes.'] : []),
            ...(systemPackages !== undefined ? ['Notice: declared system packages' + (formatSystemPackages(systemPackages) ? ' (' + formatSystemPackages(systemPackages) + ')' : '') + ' may need to be installed on the Host for sandbox use.'] : []),
            ...formatComponentSchedules(schedules),
            ...legacySchedules.map(task => {
              const label = task.status === 'pending' ? 'Scheduled task to pause'
                : task.status === 'running' ? 'Running task blocks the switch'
                  : 'Scheduled task left unchanged';
              return label + ': ' + task.name + ' (' + task.id + ')';
            }),
            items.length ? 'Requested permissions:\n' + formatPermissionItems(items, decline) : 'No additional permissions requested.',
            'The component will use its own HOME in the sandbox. You may need to sign in again.',
            'Pass --approve with the preview digest and the same --decline options to confirm.',
          ].join('\n'),
        };
      }
    } else if (args.length === 2 && component.test(name) && action === 'disable') {
      result = await updateSandboxProfile(root, name, { enabled: false });
    } else if (args.length === 3 && component.test(name) && action === 'auto-upgrade' && ['on', 'off'].includes(value)) {
      result = await updateSandboxProfile(root, name, { autoUpgrade: value === 'on' });
    } else if (args.length === 2 && component.test(name) && action === 'upgrade') {
      if (await sandboxGatewayNeeded(root)) await ensureSandboxGateway(root);
      result = await requestSandboxUpgrade(root, name);
    } else if (args.length === 2 && component.test(name) && action === 'upgrade-status') {
      result = await upgradeStatusWithQuota(root, name, readUpgradeStatus);
    } else if (args.length >= 3 && component.test(name) && action === 'upgrade-approve') {
      const { values: { decline } } = parseArgs({
        args: args.slice(3), options: { decline: { type: 'string', multiple: true } },
      });
      if (decline?.length) {
        const status = await sandboxUpgradeStatus(root, name);
        if (!Array.isArray(status.approval?.items)) {
          throw new Error('Cannot verify partial approval support for this upgrade. Check upgrade-status and restart an outdated gateway with zylos sandbox gateway restart.');
        }
      }
      result = await approveSandboxUpgrade(root, name, value, decline);
    } else throw new Error(usage);
    if ((action === 'enable' || action === 'disable') && result.status === 200 &&
        !result.commandEntryError && result.alreadyInMode) {
      result.reply = result.profile.enabled
        ? 'Component is already running in the sandbox. It was not restarted.'
        : 'Component is already running on Host. It was not restarted.';
    }
    console.log(JSON.stringify(result, null, 2));
    if (result.commandEntryError || ![200, 202, 'idle', 'switched', 'restart_pending'].includes(result.status ?? result.gateway?.status ?? 200)) process.exitCode = 1;
  } catch (error) {
    if (action === 'enable' && error.code) {
      console.log(JSON.stringify({ action: 'sandbox_switch', component: name, error: error.code,
        message: error.message, ...upgradeErrorDetails(error), ...(error.rollback && { rollback: error.rollback }), ...(error.pausedTasks && { pausedTasks: error.pausedTasks }) }, null, 2));
    } else console.error(error.message);
    process.exitCode = 1;
  }
}
