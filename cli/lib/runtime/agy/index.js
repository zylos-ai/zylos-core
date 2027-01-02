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
import { prepare, buildArgs, env, helpProbe, promptPlacement, efforts, overrideHelpFlags } from './launch.js';
import { install, probeVersionSync, probeVersion, installNotice, agyCliEnv, versionSource } from './install.js';
import { UNSUPPORTED } from '../contract.js';
import { createIdentity } from '../shared/identity.js';
import { createUpgradeCli } from '../shared/upgrade-cli.js';
import { modelConfig } from './models.js';
import { validateSessionOverride as validateOverride } from './orchestrator.js';

const id = 'agy';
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
    install: options => install(identity, options),
    installNotice,
    upgradeCli: createUpgradeCli({ id, identity, timeoutMs: 300000, killSignal: 'SIGKILL', prepareEnv: agyCliEnv, timeoutIsOutcome: true }),
    latestVersion: versionSource() ?? UNSUPPORTED,
    installsToLocalBin: true,
    dailyUpgradePrompt: UNSUPPORTED,
    uninstall: UNSUPPORTED,
    postUpgradeSync: UNSUPPORTED,
    retiredProjectFiles: UNSUPPORTED,
  }),
  auth,
  credentials,
  dream,
  infer,
  health,
  launch: Object.freeze({ modelConfig, passesDefaultModel: true, validateOverride, prepare, preAccept: UNSUPPORTED, buildArgs, env, helpProbe, promptPlacement, efforts, overrideHelpFlags, checkAutonomous: UNSUPPORTED }),
  instructions,
  input,
  busy,
  context,
  usage,
  switch: sessionSwitch,
  hooks,
});
