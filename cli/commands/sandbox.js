import { inferenceQuotaHint } from './component-access.js';
import { ensureSandboxGateway, sandboxGatewayHealth, sandboxGatewayNeeded } from '../lib/sandbox/gateway-lifecycle.js';
import { ZYLOS_DIR } from '../lib/config.js';
import { approveSandboxUpgrade, reloadSandboxGateway, requestSandboxUpgrade, restartSandboxGateway, sandboxUpgradeStatus } from '../lib/sandbox/gateway-client.js';
import { sandboxProxyWarning } from '../lib/sandbox/upstream-proxy.js';
import { loadPolicy } from '../lib/sandbox/policy.js';
import { readDenied, readNetworkErrors, sandboxStatus, updateSandboxProfile } from '../lib/sandbox/profile-control.js';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadComponents } from '../lib/components.js';
import { readComponentHook } from '../lib/component-hook-declarations.js';
import { approveComponentHook, componentHookApprovalRequired, describeComponentHook } from '../lib/component-hook-approvals.js';
import { componentShardHook, loadComponentShardDeclarations } from '../../skills/activity-monitor/scripts/shard-registry.js';

const usage = 'Usage: zylos sandbox status | enable <name> | disable <name> | profile <name> | denied | network-errors | reload [component] | gateway restart\n' +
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
  readUpgradeStatus = sandboxUpgradeStatus } = {}) {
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
    else if (args.length === 1 && action === 'network-errors') result = await readNetworkErrors(root);
    else if (args.length === 2 && action === 'gateway' && name === 'restart') result = await restart(root);
    else if (action === 'reload' && (args.length === 1 || (args.length === 2 && component.test(name)))) {
      if (await sandboxGatewayNeeded(root)) await ensureSandboxGateway(root);
      if ((await sandboxGatewayHealth(root)).status === 200 || await sandboxGatewayNeeded(root)) {
        result = await reloadSandboxGateway(root, name === undefined ? undefined : 'component:' + name);
      } else result = { status: 200, ok: true };
    } else if (args.length === 2 && component.test(name) && action === 'profile') result = await loadPolicy(root, name);
    else if (args.length === 2 && component.test(name) && ['enable', 'disable'].includes(action)) {
      if (action === 'enable') {
        const warning = await sandboxProxyWarning(root).catch(() => null);
        if (warning) console.warn(warning);
      }
      result = await updateSandboxProfile(root, name, { enabled: action === 'enable' });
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
    console.log(JSON.stringify(result, null, 2));
    if (![200, 202, 'idle'].includes(result.status ?? result.gateway?.status ?? 200)) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
