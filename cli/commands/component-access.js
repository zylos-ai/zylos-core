import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ZYLOS_DIR } from '../lib/config.js';
import { componentExec, componentExecUsage } from '../lib/component-exec.js';
import { runComponentSetup } from '../lib/component-setup.js';
import { parseSkillMd } from '../lib/skill.js';
import { assertComponentAdmission } from '../lib/sandbox/admission.js';
import { componentSandboxSelected } from '../lib/sandbox/component-command.js';
import { assertNoUpgrade, upgradeErrorDetails } from '../lib/upgrade-block.js';
import { loadComponents } from '../lib/components.js';
import { hostComponentGrants } from '../lib/sandbox/host-component.js';
import { readComponentProfile, validateSandboxName } from '../lib/sandbox/profile.js';
import { updateSandboxProfile } from '../lib/sandbox/profile-control.js';
import { canonicalGrants, dashboardApiAction, DASHBOARD_API_ACTIONS,
  inferQuotaAbove, inferQuotaStatus, requestedGrants, validInferQuota } from '../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { lastUsed } from '../../skills/dashboard/src/lib/host-audit.js';

const usage = `Usage: ${componentExecUsage}
       zylos component setup <name> [--json]
       zylos component access <name> show
       zylos component access <name> grant <permission>... [--own-channel] [--yes]
       zylos component access <name> grant infer.use --rpm N --concurrency N
       zylos component access <name> grant --all --yes
       zylos component access <name> revoke <permission>... | --all
Agents may run this command only at the verified owner's request.
Channel permissions cover all channels by default. Use --own-channel to limit them to this component.
Grant infer.use without quota flags to restore its default quota.
Sensitive grants require --yes. Grant memory.write or schedules.write individually with --yes.
Programs able to impersonate the component process on this machine can also use its access.`;

function installed(root, name) {
  const components = loadComponents(path.join(root, '.zylos/components.json'));
  if (!Object.hasOwn(components, name)) throw new Error('Component is not installed');
  return components[name]?.skillDir || path.join(root, '.claude/skills', name);
}

function accessPatch(name, verb, args) {
  const { values: { all, yes, 'own-channel': own, rpm, concurrency }, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { all: { type: 'boolean' }, yes: { type: 'boolean' }, 'own-channel': { type: 'boolean' },
      rpm: { type: 'string' }, concurrency: { type: 'string' } },
  });
  if ((all && (positionals.length || own)) || (!all && !positionals.length)) throw new Error(usage);
  if (verb === 'revoke' && (own || yes)) throw new Error(usage);
  let quota;
  if (rpm !== undefined || concurrency !== undefined) {
    if (verb !== 'grant' || all || positionals.length !== 1 || !dashboardApiAction(positionals[0])?.quota ||
        !/^\d+$/.test(rpm ?? '') || !/^\d+$/.test(concurrency ?? '')) throw new Error(usage);
    quota = { rpm: Number(rpm), concurrency: Number(concurrency) };
    if (!validInferQuota(quota)) throw new Error('Inference quota is outside the allowed range.\n' + usage);
  }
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
    const grant = { action };
    if (entry.scoped) grant.scope = { channel: own ? name : '*' };
    if (quota) grant.quota = quota;
    additions.push(grant);
  }
  return ({ dashboardApi }) => {
    // Bulk grants preserve an existing approval. An explicit infer.use grant without flags resets it.
    const retain = grant => !permissions.includes(grant.action) || (verb === 'grant' && all && grant.quota);
    return { dashboardApi: canonicalGrants([...dashboardApi.filter(retain), ...additions]) };
  };
}

function inferenceQuota(name, skillDir, grants) {
  let sandbox;
  try { sandbox = parseSkillMd(skillDir, { strict: true })?.frontmatter?.sandbox; }
  catch { /* An unreadable declaration requests nothing. */ }
  return inferQuotaStatus(grants, requestedGrants(sandbox, name).dashboardApi);
}

/** The post-install or post-upgrade hint is advisory. A profile that cannot be read must not be guessed. */
export function inferenceQuotaHint(root, name, skillDir) {
  let profile;
  try { profile = readComponentProfile(root, name); }
  catch (error) { if (error.code !== 'ENOENT') return null; }
  const { effective, requested } = inferenceQuota(name, skillDir, profile?.dashboardApi ?? []);
  if (!inferQuotaAbove(requested, effective)) return null;
  const command = `zylos component access ${name} grant infer.use --rpm ${requested.rpm} --concurrency ${requested.concurrency}`;
  return { requested, effective, command };
}

export function formatInferenceQuotaHint(name, { requested, effective, command }) {
  return `${name} requests a higher inference quota (${requested.rpm} rpm, concurrency ${requested.concurrency}; ` +
    `now ${effective.rpm}/${effective.concurrency}). To approve: ${command}`;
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
  return { component: name, dashboardApi: canonicalGrants(effective.dashboardApi), lastUsed: lastUsed(root, name) ?? null,
    ...(verb === 'show' && { inferQuota: inferenceQuota(name, skillDir, effective.dashboardApi) }) };
}

function setupComponent(args) {
  const { values: { json }, positionals: [name, ...rest] } = parseArgs({
    args, allowPositionals: true, options: { json: { type: 'boolean' } },
  });
  if (!name || rest.length) throw new Error(usage);
  try {
    validateSandboxName(name);
    const input = process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8').trim();
    let values;
    try { values = input ? JSON.parse(input) : {}; }
    catch { throw new Error('Setup input must be a JSON object.'); }
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      throw new Error('Setup input must be a JSON object.');
    }
    assertNoUpgrade({ zylosDir: ZYLOS_DIR });
    assertComponentAdmission(ZYLOS_DIR, name);
    const skillDir = installed(ZYLOS_DIR, name);
    const fm = parseSkillMd(skillDir)?.frontmatter ?? {};
    const declared = new Set(['required', 'optional'].flatMap(key => {
      const fields = fm.config?.[key];
      return Array.isArray(fields) ? fields.map(field => typeof field === 'string' ? field : field?.name) : [];
    }));
    for (const [key, value] of Object.entries(values)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || !declared.has(key) || typeof value !== 'string') {
        throw new Error('Setup input must provide string values for declared configuration names.');
      }
    }

    const mode = componentSandboxSelected(ZYLOS_DIR, name) ? 'sandbox' : 'host';
    const dataDir = path.join(ZYLOS_DIR, 'components', name);
    const result = runComponentSetup({
      name, skillDir, dataDir, hooks: fm.lifecycle?.hooks ?? {}, values, configureEmpty: true,
      stdio: json ? 'ignore' : 'inherit',
      log: json ? undefined : message => console.log(message),
    });
    if (json) console.log(JSON.stringify({ action: 'setup', component: name, mode, ...result }, null, 2));
    if (result.env?.error || result.configureResult?.success === false || result.postInstallResult?.success === false) {
      process.exitCode = 1;
    }
  } catch (error) {
    if (!json) throw error;
    process.exitCode = 1;
    console.log(JSON.stringify({
      action: 'setup', component: name, success: false, error: error.code ?? 'setup_failed', message: error.message,
      ...upgradeErrorDetails(error),
    }, null, 2));
  }
}

export async function componentCommand(args) {
  if (args[0] === 'exec') {
    process.exitCode = await componentExec(ZYLOS_DIR, args.slice(1));
    return;
  }
  if (!args.length || args.includes('--help') || args.includes('-h')) return console.log(usage);
  if (args[0] === 'setup') return setupComponent(args.slice(1));
  const [command, name, verb, ...rest] = args;
  if (command !== 'access' || !name || !verb) throw new Error(usage);
  console.log(JSON.stringify(await componentAccess(ZYLOS_DIR, name, verb, rest), null, 2));
}
