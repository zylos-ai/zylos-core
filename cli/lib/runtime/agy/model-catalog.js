import { modelsFor, snapshot } from '../../model-catalog.js';

// Keep the built-in variant order used in the Orchestrator selector.
const variantOrder = {
  'gemini-4-carbon': ['medium', 'high', 'low'],
};
const geminiOrder = ['high', 'xhigh', 'medium', 'low'];
const effortLabels = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max' };

const buildReleaseRows = models => Object.freeze(models.flatMap(({ id, displayName, efforts }) => {
  const label = displayName ?? id;
  if (!efforts.length) return [`${id}\t${label}`];
  const order = variantOrder[id] ?? (id.startsWith('gemini-') ? geminiOrder : []);
  const sorted = [...new Set([...order, ...efforts])].filter(effort => efforts.includes(effort));
  return sorted.map(effort => `${id}-${effort}\t${label} (${effortLabels[effort]})`);
}));

export const releaseRows = buildReleaseRows(modelsFor('agy'));

export const efforts = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
export const customModel = 'orchestrator-custom';
const suffix = new RegExp(`^(.+)-(${efforts.join('|')})$`);

export function splitModel(id) {
  if (typeof id !== 'string' || !id) return { model: null, effort: null };
  if (id.startsWith(customModel + ':')) return { model: id, effort: null };
  const match = suffix.exec(id);
  return { model: match?.[1] ?? id, effort: match?.[2] ?? null };
}

export const baseModelLabel = (label, effort) => effort ? label.replace(new RegExp(`\\s*\\(${effort}\\)$`, 'i'), '') : label;

export function* modelRows(stdout) {
  for (const line of stdout.split(/\r?\n/)) {
    const [id, label] = line.split('\t');
    if (/^[a-z0-9][a-z0-9._-]*$/i.test(id) && label?.trim()) yield { id, label: label.trim() };
  }
}

export function parseModels(stdout) {
  const grouped = new Map();
  for (const { id, label } of modelRows(stdout)) {
    const { model, effort } = splitModel(id);
    const baseLabel = baseModelLabel(label, effort);
    const entry = grouped.get(model) ?? { id: model, display_name: baseLabel, efforts: new Set() };
    if (effort) entry.efforts.add(effort);
    grouped.set(model, entry);
  }
  const models = [...grouped.values()].map(({ id, display_name }) => ({ id, display_name }));
  const effortsByModel = Object.fromEntries([...grouped].map(([id, entry]) => [id, efforts.filter(value => entry.efforts.has(value))]));
  if (!models.length) throw catalogError('empty_catalog', 'Antigravity returned no models.');
  return { models, effortsByModel };
}

export function catalogError(code, message) {
  return Object.assign(new Error(message), { code });
}


const variantsFor = rows => Object.freeze(rows.map(row => {
  const [id, label] = row.split('\t');
  const { effort } = splitModel(id);
  return Object.freeze({ id, label, effort });
}));

export const modelVariants = variantsFor(releaseRows);
export const snapshotModelVariants = variantsFor(buildReleaseRows(modelsFor('agy', snapshot)));

export function currentModelVariants() {
  return variantsFor(buildReleaseRows(modelsFor('agy')));
}

export function loadReleaseCatalog() {
  return parseModels(buildReleaseRows(modelsFor('agy')).join('\n'));
}
