// Model IDs and effort choices from Antigravity CLI 1.5.25.
const MODELS = [
  { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gemini-4-carbon', display_name: 'Gemini 4 Carbon', efforts: ['low', 'medium', 'high'] },
  { id: 'gemini-4-hydrogen', display_name: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gemini-pro-orchestrator-neon', display_name: 'Orchestrator (Neon)', efforts: [] },
  { id: 'gemini-pro-orchestrator', display_name: 'Orchestrator (Carbon)', efforts: [] },
  { id: 'gemini-pro-orchestrator-argon', display_name: 'Orchestrator (Argon)', efforts: [] },
  { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'] },
  { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'] },
];

export function loadReleaseCatalog() {
  return {
    models: MODELS.map(({ id, display_name }) => ({ id, display_name })),
    effortsByModel: Object.fromEntries(MODELS.map(({ id, efforts }) => [id, [...efforts]])),
  };
}
