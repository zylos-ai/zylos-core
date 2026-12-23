export async function readCatalog(load, zylosDir) {
  if (typeof load !== 'function') return {};
  try { return { catalogData: await load(zylosDir) }; }
  catch ({ code, message }) { return { catalogError: { code, message } }; }
}

export function catalogEfforts(data, model) {
  return Object.hasOwn(data.effortsByModel, model) ? data.effortsByModel[model] : null;
}

const NO_MODEL_EFFORT = 'not_applicable';

export async function checkModelAvailability(catalog, root, model, effort) {
  const editor = catalog?.sessionModel;
  const custom = editor?.describe?.(model);
  if (custom != null) {
    const { catalogData: roles, catalogError } = await readCatalog(root => editor.choices(root), root);
    if (catalogError) return { available: null, catalog_error: catalogError };
    return { available: roles !== null && effort === editor.effort &&
      custom.selections.every((variant, index) => !variant ||
        roles[index]?.models.some(model => model.variants.some(choice => choice.id === variant))) };
  }
  const { catalogData, catalogError } = await readCatalog(catalog?.loadForSave, root);
  if (catalogError) return { available: null, catalog_error: catalogError };
  if (!catalogData) return { available: null };
  const allowed = catalogEfforts(catalogData, model);
  return { available: allowed !== null &&
    (allowed.length ? allowed.includes(effort) : effort === NO_MODEL_EFFORT) };
}
