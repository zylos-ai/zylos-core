// Model IDs and labels captured from agy models in Antigravity CLI 1.6.1.
export const releaseRows = Object.freeze([
  'gemini-4-neon-high\tGemini Neon (High)',
  'gemini-4-neon-xhigh\tGemini Neon (XHigh)',
  'gemini-4-neon-medium\tGemini Neon (Medium)',
  'gemini-4-neon-low\tGemini Neon (Low)',
  'gemini-4-carbon-medium\tGemini Carbon (Medium)',
  'gemini-4-carbon-high\tGemini Carbon (High)',
  'gemini-4-carbon-low\tGemini Carbon (Low)',
  'gemini-helium-high\tGemini Helium (High)',
  'gemini-helium-xhigh\tGemini Helium (XHigh)',
  'gemini-helium-medium\tGemini Helium (Medium)',
  'gemini-helium-low\tGemini Helium (Low)',
  'gemini-4-hydrogen-high\tGemini Hydrogen (High)',
  'gemini-4-hydrogen-xhigh\tGemini Hydrogen (XHigh)',
  'gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)',
  'gemini-4-hydrogen-low\tGemini Hydrogen (Low)',
  'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
  'gemini-pro-orchestrator\tOrchestrator (Carbon)',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
  'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
  'claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)',
  'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
  'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)',
]);

// Gemini display names reported by Antigravity CLI 1.5.x.
export const legacyRows = Object.freeze([
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
  'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
  'gemini-4-neon-low\tGemini 4 Neon (Low)',
  'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
  'gemini-4-carbon-high\tGemini 4 Carbon (High)',
  'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
  'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
  'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)',
  'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
  'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
]);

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


export const modelVariants = Object.freeze(releaseRows.map(row => {
  const [id, label] = row.split('\t');
  const { effort } = splitModel(id);
  return Object.freeze({ id, label, effort });
}));

export function loadReleaseCatalog() {
  return parseModels(releaseRows.join('\n'));
}
