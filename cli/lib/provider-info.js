import path from 'node:path';
import { CAPABILITIES, listProviders, readProvides } from './providers.js';
import { ZYLOS_DIR } from './config.js';
import { loadComponents, componentSkillDirectory } from './components.js';

const INFO_TTL_MS = 60_000;
const INFO_TIMEOUT_MS = 5_000;
const infoCache = new Map();

export function providerEntries(root = ZYLOS_DIR) {
  const registry = listProviders(root);
  const installed = loadComponents(path.join(root, '.zylos/components.json'));
  return Object.fromEntries(CAPABILITIES.map(capability => [capability,
    registry[capability].map(({ component }) => {
      const directory = componentSkillDirectory(root, component, installed[component]);
      let declaration;
      try { declaration = readProvides(directory); } catch { declaration = null; }
      return { component, declaration, directory };
    })]));
}

async function fetchInfo(declaration) {
  const response = await fetch(`http://${declaration.target}/v1/info`, {
    redirect: 'error', signal: AbortSignal.timeout(INFO_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error('Provider info request failed');
  const info = await response.json();
  if (info?.protocol !== 1 || declaration.capabilities.some(capability => info[capability]?.batch !== true)) {
    throw new Error('Invalid provider info');
  }
  const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string');
  const positive = value => Number.isFinite(value) && value > 0;
  if (declaration.capabilities.includes('stt') && (!strings(info.stt.input_formats) ||
      !['audio/wav', 'audio/ogg', 'audio/webm', 'audio/mp4', 'audio/mpeg'].every(format => info.stt.input_formats.includes(format)) ||
      !strings(info.stt.languages) || !positive(info.stt.max_seconds))) throw new Error('Invalid STT info');
  if (declaration.capabilities.includes('tts') && (!strings(info.tts.output_formats) ||
      !info.tts.output_formats.includes('wav') || !Array.isArray(info.tts.voices) ||
      !info.tts.voices.every(voice => typeof voice?.id === 'string' && strings(voice.languages)) ||
      !positive(info.tts.max_chars))) throw new Error('Invalid TTS info');
  if (declaration.capabilities.includes('infer')) {
    const { profiles } = info.infer;
    if (!Array.isArray(profiles) || profiles.some(profile =>
      typeof profile?.name !== 'string' || !profile.name.trim() ||
      typeof profile.vision !== 'boolean' || !['fast', 'standard', 'slow'].includes(profile.latency)) ||
      new Set(profiles.map(profile => profile.name)).size !== profiles.length) {
      throw new Error('Invalid inference info');
    }
  }
  return info;
}

/** Read the local service's runtime metadata, sharing in-flight reads and caching successful info for 60 seconds. */
export async function readProviderInfo(entry) {
  const { component, declaration, directory } = entry;
  if (!declaration) throw new Error('Provider declaration is unavailable');
  const key = `${directory}\0${component}`;
  const signature = JSON.stringify(declaration);
  const cached = infoCache.get(key);
  if (cached?.signature === signature && cached.expiresAt > Date.now()) return cached.promise;
  const record = { signature, expiresAt: Infinity, promise: null };
  record.promise = fetchInfo(declaration).then(info => {
    record.expiresAt = Date.now() + INFO_TTL_MS;
    return info;
  }, error => {
    if (infoCache.get(key) === record) infoCache.delete(key);
    throw error;
  });
  infoCache.set(key, record);
  return record.promise;
}
