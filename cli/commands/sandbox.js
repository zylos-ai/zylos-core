import { ZYLOS_DIR } from '../lib/config.js';
import { reloadSandboxGateway, restartSandboxGateway } from '../lib/sandbox/gateway-client.js';
import { loadPolicy } from '../lib/sandbox/policy.js';
import { readDenied, sandboxStatus, updateSandboxProfile } from '../lib/sandbox/profile-control.js';

const usage = 'Usage: zylos sandbox status | enable <name> | disable <name> | profile <name> | denied | reload [component] | gateway restart';
const component = /^[a-z0-9][a-z0-9._-]{0,95}$/;

export async function sandboxCommand(args, { root = ZYLOS_DIR, restart = restartSandboxGateway } = {}) {
  const [action, name] = args;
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
    } else throw new Error(usage);
    console.log(JSON.stringify(result, null, 2));
    if ((result.status ?? result.gateway?.status ?? 200) !== 200) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
