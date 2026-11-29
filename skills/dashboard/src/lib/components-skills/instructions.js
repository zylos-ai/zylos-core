// Fixed English instructions Dashboard hands to Origin after the owner confirms an upgrade or uninstall. Only a
// registered component name and checked version strings are substituted; no caller text reaches the agent.

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,64})?$/;

export class InstructionInputError extends Error {
  constructor(code) { super(code); this.code = code; }
}

/** The name, when it is a component registered in components.json. */
export function registeredComponentName(components, name) {
  if (typeof name !== 'string' || !NAME.test(name) || !components || !Object.hasOwn(components, name)) {
    throw new InstructionInputError('unknown_component');
  }
  return name;
}

function version(value) {
  const text = typeof value === 'string' ? value.replace(/^v/, '') : '';
  if (!VERSION.test(text)) throw new InstructionInputError('invalid_version');
  return text;
}

const FORCE_RULE = 'Never use `--force`; if another component depends on it, stop and report.';

/** Upgrade instruction for a registered component from its installed version to the version the owner previewed. */
export function upgradeInstruction(components, name, { currentVersion, targetVersion }) {
  const component = registeredComponentName(components, name);
  const current = version(currentVersion);
  const target = version(targetVersion);
  return [
    `The owner confirmed in Dashboard: upgrade ${component} from ${current} to ${target}.`,
    '',
    'Follow the component-management skill:',
    `1. Run \`zylos upgrade ${component} --check --json --skip-eval\`. If the latest version is not ${target}, stop and ask the owner before upgrading.`,
    `2. Run \`zylos upgrade ${component} --yes --skip-eval --json\`.`,
    '3. Handle merge conflicts, new configuration items, failed post-upgrade scripts and a service that does not come back online, as the skill describes.',
    '4. Report the result to the owner in the Origin conversation.',
  ].join('\n');
}

/**
 * Uninstall instruction. Purging is written in only when `purge` is true and `confirmName` is exactly the component
 * name; every other input keeps the data directory.
 */
export function uninstallInstruction(components, name, { purge = false, confirmName = null } = {}) {
  const component = registeredComponentName(components, name);
  const purging = purge === true && confirmName === component;
  return [
    `The owner confirmed in Dashboard: uninstall ${component}.`,
    '',
    purging
      ? `The owner typed the component name to confirm purging: run with \`--purge\`: \`zylos uninstall ${component} --yes --purge --json\`.`
      : `Keep the data directory: run \`zylos uninstall ${component} --yes --json\` without \`--purge\`.`,
    FORCE_RULE,
    'Follow the component-management skill and report the result to the owner in the Origin conversation.',
  ].join('\n');
}
