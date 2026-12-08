import { ZYLOS_DIR } from '../lib/config.js';
import { approveSandboxUpgrade, reloadSandboxGateway, requestSandboxUpgrade, restartSandboxGateway, sandboxUpgradeStatus } from '../lib/sandbox/gateway-client.js';
import { loadPolicy } from '../lib/sandbox/policy.js';
import { readDenied, sandboxStatus, updateSandboxProfile } from '../lib/sandbox/profile-control.js';

const usage = 'Usage: zylos sandbox status | enable <name> | disable <name> | profile <name> | denied | reload [component] | gateway restart\n' +
  '       zylos sandbox auto-upgrade <name> on|off | upgrade <name> | upgrade-status <name> | upgrade-approve <name> <opId>';
const component = /^[a-z0-9][a-z0-9._-]{0,95}$/;

export async function sandboxCommand(args, { root = ZYLOS_DIR, restart = restartSandboxGateway } = {}) {
  const [action, name, value] = args;
  if (args.length === 0 || (args.length === 1 && ['--help', '-h'].includes(action))) {
    console.log(usage);
    return;
  }
  try {
    let result;
    if (args.length === 1 && action === 'status') result = await sandboxStatus(root);
    else if (args.length === 1 && action === 'denied') result = await readDenied(root);
    else if (args.length === 2 && action === 'gateway' && name === 'restart') result = await restart(root);
    else if (action === 'reload' && (args.length === 1 || (args.length === 2 && component.test(name)))) {
      result = await reloadSandboxGateway(root, name === undefined ? undefined : 'component:' + name);
    } else if (args.length === 2 && component.test(name) && action === 'profile') result = await loadPolicy(root, name);
    else if (args.length === 2 && component.test(name) && ['enable', 'disable'].includes(action)) {
      result = await updateSandboxProfile(root, name, { enabled: action === 'enable' });
    } else if (args.length === 3 && component.test(name) && action === 'auto-upgrade' && ['on', 'off'].includes(value)) {
      result = await updateSandboxProfile(root, name, { autoUpgrade: value === 'on' });
    } else if (args.length === 2 && component.test(name) && action === 'upgrade') {
      result = await requestSandboxUpgrade(root, name);
    } else if (args.length === 2 && component.test(name) && action === 'upgrade-status') {
      result = await sandboxUpgradeStatus(root, name);
    } else if (args.length === 3 && component.test(name) && action === 'upgrade-approve') {
      result = await approveSandboxUpgrade(root, name, value);
    } else throw new Error(usage);
    console.log(JSON.stringify(result, null, 2));
    if (![200, 202].includes(result.status ?? result.gateway?.status ?? 200)) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
