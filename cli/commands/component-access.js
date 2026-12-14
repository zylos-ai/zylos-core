import path from 'node:path';
import { parseArgs } from 'node:util';
import { ZYLOS_DIR } from '../lib/config.js';
import { loadComponents } from '../lib/components.js';
import { hostComponentGrants } from '../lib/sandbox/host-component.js';
import { readComponentProfile, validateSandboxName } from '../lib/sandbox/profile.js';
import { updateSandboxProfile } from '../lib/sandbox/profile-control.js';
import { canonicalGrants, dashboardApiAction, DASHBOARD_API_ACTIONS } from '../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { lastUsed } from '../../skills/dashboard/src/lib/host-audit.js';

const usage = `Usage: zylos component access <name> show
       zylos component access <name> grant <permission>... [--own-channel] [--yes]
       zylos component access <name> grant --all --yes
       zylos component access <name> revoke <permission>... | --all
Agents may run this command only at the verified owner's request.
Channel permissions cover all channels by default. Use --own-channel to limit them to this component.
Sensitive grants require --yes. Grant memory.write or schedules.write individually with --yes.
Programs able to impersonate the component process on this machine can also use its access.`;

function installed(root, name) {
  const components = loadComponents(path.join(root, '.zylos/components.json'));
  if (!Object.hasOwn(components, name)) throw new Error('Component is not installed');
  return components[name]?.skillDir || path.join(root, '.claude/skills', name);
}

function accessPatch(name, verb, args) {
  const { values: { all, yes, 'own-channel': own }, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { all: { type: 'boolean' }, yes: { type: 'boolean' }, 'own-channel': { type: 'boolean' } },
  });
  if ((all && (positionals.length || own)) || (!all && !positionals.length)) throw new Error(usage);
  if (verb === 'revoke' && (own || yes)) throw new Error(usage);
  const permissions = all ? DASHBOARD_API_ACTIONS.filter(action =>
    verb === 'revoke' || !dashboardApiAction(action).highSensitive) : positionals;
  const additions = [];
  for (const action of permissions) {
    const entry = dashboardApiAction(action);
    if (!entry) throw new Error('Unknown or forbidden component permission: ' + action);
    if (verb === 'revoke') continue;
    if (own && !entry.scoped) throw new Error('--own-channel cannot restrict ' + action);
    if (entry.highSensitive && permissions.length !== 1) throw new Error('Grant ' + action + ' individually with --yes');
    if ((entry.sensitive || entry.highSensitive) && !yes) throw new Error('Granting ' + action + ' requires --yes');
    additions.push(entry.scoped ? { action, scope: { channel: own ? name : '*' } } : { action });
  }
  return ({ dashboardApi }) => ({
    dashboardApi: canonicalGrants([...dashboardApi.filter(grant => !permissions.includes(grant.action)), ...additions]),
  });
}

export async function componentAccess(root, name, verb, args, options) {
  validateSandboxName(name);
  const skillDir = installed(root, name);
  let profile;
  if (verb === 'show' && !args.length) {
    try { profile = readComponentProfile(root, name); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  } else if (verb === 'grant' || verb === 'revoke') {
    const patch = accessPatch(name, verb, args);
    const saved = await updateSandboxProfile(root, name, current => {
      installed(root, name); // Uninstall may have won admission while we waited.
      return patch(current);
    }, options);
    if (saved.status !== 200) throw new Error('Profile saved but sandbox gateway reload failed. Check zylos sandbox status.');
    profile = saved.profile;
  } else throw new Error(usage);
  const effective = profile?.enabled ? profile : hostComponentGrants({ name, profile, skillDir }, { root });
  return { component: name, dashboardApi: canonicalGrants(effective.dashboardApi), lastUsed: lastUsed(root, name) ?? null };
}

export async function componentCommand(args) {
  if (args[0] === 'exec') {
    const { componentExec, execUsage } = await import('./component-exec.js');
    if (args.length === 2 && ['--help', '-h'].includes(args[1])) return console.log(execUsage);
    process.exitCode = await componentExec(ZYLOS_DIR, args.slice(1));
    return;
  }
  if (!args.length || args.includes('--help') || args.includes('-h')) return console.log(usage);
  const [command, name, verb, ...rest] = args;
  if (command !== 'access' || !name || !verb) throw new Error(usage);
  console.log(JSON.stringify(await componentAccess(ZYLOS_DIR, name, verb, rest), null, 2));
}
