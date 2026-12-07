import { effortAfterModelChange } from '../runtime-ui.js';
import { element } from './plain-text.js';

export function renderModelRole({ document, t, select, field, label, models, variantId, disabled, onChange }) {
  const roleLabel = t(label);
  const initialModel = models.find(item => item.variants.some(variant => variant.id === variantId));
  const model = select(roleLabel, [
    { value: '', label: t('wb.config.roleDefault') },
    ...models.map(item => ({ value: item.id, label: item.label })),
    ...(variantId && !initialModel ? [{ value: variantId, label: t('wb.config.savedChoiceUnavailable') }] : []),
  ], initialModel?.id ?? variantId ?? '');
  if (variantId && !initialModel) model.selectedOptions[0].disabled = true;
  const effortLabel = t('wb.config.roleEffort', { role: roleLabel });
  const effort = select(effortLabel, [], '');
  const effortField = field(effortLabel, effort);
  model.disabled = disabled;
  const variants = () => models.find(item => item.id === model.value)?.variants ?? [];
  const setEffort = value => {
    const choices = variants().map(variant => variant.effort);
    effort.replaceChildren(...choices.map(choice => {
      const option = element(document, 'option', choice);
      option.value = choice;
      return option;
    }));
    effort.value = value;
    effortField.hidden = choices.length === 0;
    effort.disabled = disabled || !model.value;
  };
  const update = () => onChange(variants().find(variant => variant.effort === effort.value)?.id ?? '');
  const initial = initialModel?.variants.find(variant => variant.id === variantId);
  setEffort(initial?.effort ?? '');
  model.addEventListener('change', () => {
    const choices = variants().map(variant => variant.effort);
    setEffort(effortAfterModelChange(choices, effort.value, choices.includes('medium') ? 'medium' : choices[0]));
    update();
  });
  effort.addEventListener('change', update);
  const row = element(document, 'div', undefined, 'wb-cfg-controls wb-cfg-model');
  row.append(field(roleLabel, model), effortField);
  return row;
}
