export const NO_MODEL_EFFORT = 'not_applicable';
export const visibleEffort = effort => effort === NO_MODEL_EFFORT ? null : effort;
export const modelEfforts = (meta, model) => meta?.efforts_by_model?.[model] ?? meta?.efforts_by_model?.['*'];
export const catalogMessage = (error, t) => t('wb.catalog.' + (error?.code ?? 'command_failed'));
// The running session reported a model other than the saved override it was started with.
export const mismatchText = (info, t) => info?.modelMismatch === true ? t('wb.config.mismatch', {
  observed: [info.model, visibleEffort(info.effort)].filter(Boolean).join(' · ') || t('wb.unknown'),
}) : null;

export function effortAfterModelChange(choices, draft, saved = '') {
  if (choices.includes(draft)) return draft;
  return choices.includes(saved) ? saved : '';
}

export function modelOptionState(meta) {
  const models = (meta.models || []).map(model => ({ value: model.id, label: model.display_name || model.id, selected: model.id === meta.current_model }));
  const currentIsListed = models.some(model => model.selected);
  if (meta.combined_model_effort) {
    if (meta.current_model && !currentIsListed) models.unshift({ value: meta.current_model, label: meta.current_model, selected: true, disabled: true });
    return { options: [...(!meta.current_model ? [{ value: '', labelKey: 'actions.unset', disabled: true, selected: true }] : []), ...models],
      custom: false, customValue: '' };
  }
  return {
    options: [...(meta.catalog_strict && !meta.current_model ? [{ value: '', labelKey: 'actions.unset', disabled: true, selected: true }] : []), ...models, { value: '__custom__', labelKey: 'actions.custom' }],
    custom: Boolean(meta.current_model && !currentIsListed),
    customValue: currentIsListed ? '' : meta.current_model || '',
  };
}

export function effortOptionState(meta, modelId, currentEffort = meta.current_effort, effortLabel = value => value) {
  const listed = modelEfforts(meta, modelId);
  const list = listed ?? [];
  const strict = meta.catalog_strict;
  const unavailable = strict && !list.includes(currentEffort);
  return {
    hidden: meta.combined_model_effort ? listed?.length === 0 || (!listed && !currentEffort) : !list.length && !strict,
    disabled: !list.length,
    options: [
      ...(unavailable ? [{ value: '', labelKey: currentEffort ? 'actions.effort_unavailable' : 'actions.unset', labelParams: currentEffort ? { value: effortLabel(currentEffort) } : undefined, disabled: true, selected: true }] : []),
      ...list.map(value => ({ value, selected: value === currentEffort })),
    ],
  };
}
