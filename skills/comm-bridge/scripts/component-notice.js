import { readC4Envelope } from './c4-content-schema.js';
import { renderProgramNotice } from './notice-language.js';

export function componentNotice(component, input) {
  const text = typeof input === 'string' ? input.trim() : '';
  if (!text || text.includes('\0') || readC4Envelope(text).kind !== 'text') return null;
  const source = renderProgramNotice({
    zh: `组件通知（来源：${component}）`,
    en: `Component notice from ${component}`,
  }, { legacy: ['en'] });
  return `${source}\n${text}`;
}
