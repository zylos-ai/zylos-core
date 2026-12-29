import { runtimeLauncherWrapsNative } from '../descriptors.js';
import { credentials } from './credentials.js';
import { dream } from './dream.js';
import { infer } from './infer.js';
import { health } from './health.js';
import { auth } from './auth.js';
import { context } from './context.js';
import { usage } from './usage.js';
import { busy } from './busy.js';
import { hooks } from './hooks.js';
import { instructions } from './instructions.js';
import { input } from './input.js';
import { sessionSwitch } from './switch.js';
import { modelConfig, prepare, buildArgs, env, helpProbe, promptPlacement, efforts, overrideHelpFlags } from './launch.js';
import { install, probeVersionSync, probeVersion, postUpgradeSync } from './install.js';
import { UNSUPPORTED } from '../contract.js';
import { createIdentity } from '../shared/identity.js';
import { createUpgradeCli } from '../shared/upgrade-cli.js';

const id = 'codex';
const identity = Object.freeze({
  ...createIdentity(id),
  launcherWrapsNative: runtimeLauncherWrapsNative(id),
});

export default Object.freeze({
  naming: Object.freeze({ defaultModel: dream.defaultModel, defaultEffort: dream.defaultEffort }),
  id,
  identity,
  install: Object.freeze({
    probeVersion: options => probeVersion(identity, options),
    probeVersionSync: options => probeVersionSync(identity, options),
    install,
    installNotice: UNSUPPORTED,
    upgradeCli: createUpgradeCli({ id, identity, timeoutMs: 60000 }),
    latestVersion: Object.freeze({ source: 'npm', package: '@openai/codex' }),
    installsToLocalBin: false,
    dailyUpgradePrompt: UNSUPPORTED,
    uninstall: Object.freeze({
      label: 'Codex CLI', detail: 'npm uninstall -g @openai/codex + remove ~/.codex/',
      npmPackage: '@openai/codex', dataDir: '.codex',
    }),
    postUpgradeSync,
    retiredProjectFiles: UNSUPPORTED,
  }),
  auth,
  credentials,
  dream,
  infer,
  health,
  launch: Object.freeze({ modelConfig, passesDefaultModel: false, validateOverride: UNSUPPORTED, prepare, preAccept: UNSUPPORTED, buildArgs, env, helpProbe, promptPlacement, efforts, overrideHelpFlags, checkAutonomous: UNSUPPORTED }),
  instructions,
  input,
  busy,
  context,
  usage,
  switch: sessionSwitch,
  hooks,
});
