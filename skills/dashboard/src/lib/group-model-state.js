export function hasModelMismatch(presence, launchConfig, desired, modelMatches) {
  return presence === 'running' &&
    launchConfig?.mode === 'override' &&
    desired?.mode === 'override' &&
    launchConfig.runtime === desired.runtime &&
    launchConfig.model === desired.model &&
    launchConfig.effort === desired.effort &&
    modelMatches === false;
}

export function groupRestartState(row, modelMatches, modelChanged, otherRestartReasons) {
  const modelMismatch = hasModelMismatch(row.presence, row.launchConfig, row.desired, modelMatches);
  return {
    modelMismatch,
    pendingRestart: row.side === 'running' && !!(otherRestartReasons || (modelChanged && !modelMismatch)),
  };
}
