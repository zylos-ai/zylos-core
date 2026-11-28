import { readZylosConfigOrThrow } from './local-config.js';

export const NOTICE_LANGUAGES = Object.freeze({ zh: '中文', en: 'English' });

export function resolveNoticeLanguage(value) {
  return typeof value === 'string' && Object.hasOwn(NOTICE_LANGUAGES, value) ? value : null;
}

// The unset rendering is specific to the notice, preserving its existing copy and spacing.
export function renderNotice(translations, { language, legacy = ['zh', 'en'], separator = '\n' } = {}) {
  const selected = resolveNoticeLanguage(language);
  const render = locale => typeof translations === 'function'
    ? translations(locale)
    : Object.hasOwn(translations, locale) ? translations[locale] : undefined;
  return (selected ? [selected] : legacy).map(locale => render(locale) ?? render('en')).join(separator);
}

export function readNoticeConfig() {
  try { return readZylosConfigOrThrow(); }
  catch { return {}; }
}

export function renderProgramNotice(translations, options) {
  return renderNotice(translations, { ...options, language: readNoticeConfig().language });
}
