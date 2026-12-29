import { instanceDefaults, modelObservationMatch } from './actions.js';
import { isNewerVersion } from './version-utils.js';

export function hasModelMismatch(presence, launchConfig, desired, modelMatches) {
  return presence === 'running' &&
    launchConfig?.mode === 'override' &&
    desired?.mode === 'override' &&
    launchConfig.runtime === desired.runtime &&
    launchConfig.model === desired.model &&
    launchConfig.effort === desired.effort &&
    modelMatches === false;
}

// The credential takes effect at the next start, like the engine. Compared only when the expected credential is known
// (null when unreadable or gone); a run without a credential field ran on the engine's own login.
function credentialChanged(row) {
  const expected = row.desired?.credential, launchConfig = row.launchConfig;
  if (expected == null || row.presence !== 'running' || !launchConfig) return false;
  return (Object.hasOwn(launchConfig, 'credential') ? launchConfig.credential : 'builtin') !== expected;
}

export function groupRestartState(row, modelMatches, modelChanged, otherRestartReasons, launchDefaultChanged) {
  const modelMismatch = launchDefaultChanged === undefined
    ? hasModelMismatch(row.presence, row.launchConfig, row.desired, modelMatches)
    : launchDefaultChanged === false && modelMatches === false;
  const changed = launchDefaultChanged ?? modelChanged;
  return {
    modelMismatch,
    pendingRestart: row.side === 'running' && !!(otherRestartReasons || (changed && !modelMismatch)),
  };
}

export function groupRuntimeInfo(row, { zylosDir, runtimeVersionRecord }) {
  const runtime = row.runtime ?? row.target?.runtime ?? null;
  const versions = runtimeVersionRecord(runtime);
  const runningVersion = row.runningVersion ?? null;
  const desired = row.desired ? row.desired.mode === 'override' ? row.desired : 'default' : row.target?.model;
  const { model: defaultModel, effort: defaultEffort } = instanceDefaults(runtime, zylosDir);
  const model = row.model ?? null, effort = row.effort ?? null;
  const desiredModel = typeof desired === 'object' && desired ? desired.model : defaultModel;
  const desiredEffort = typeof desired === 'object' && desired ? desired.effort : defaultEffort;
  const observedMatch = modelObservationMatch(runtime, row.modelObserved ? { model, effort } : null,
    { model: desiredModel, effort: desiredEffort });
  const singleOrigin = row.sessionGroup === null && row.target?.onlyMulti === true;
  const followsDefault = singleOrigin || (row.desired?.mode === 'default' && row.desired.runtime === runtime);
  const launchDefault = row.presence === 'running' && row.launchConfig?.mode === 'default' &&
    row.launchConfig.runtime === runtime && row.target?.runtime === runtime && followsDefault ? row.launchDefault : null;
  const launchDefaultChanged = launchDefault
    ? launchDefault.model !== defaultModel || launchDefault.effort !== defaultEffort
    : undefined;
  const modelMatches = launchDefault ? (launchDefaultChanged ? false : observedMatch ?? null) : observedMatch;
  const modelChanged = modelMatches === undefined
    ? (model && desiredModel && model !== desiredModel) || (effort && desiredEffort && effort !== desiredEffort)
    : modelMatches === false;
  return { runtime, model, effort, runningVersion, installedVersion: versions.installed, update: versions.update,
    ...(modelMatches !== undefined && { modelMatches }),
    ...groupRestartState(row, modelMatches, modelChanged,
      (runningVersion && versions.installed && isNewerVersion(versions.installed, runningVersion)) ||
      (row.desired?.runtime && runtime !== row.desired.runtime) || credentialChanged(row), launchDefaultChanged) };
}
