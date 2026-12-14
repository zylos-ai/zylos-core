const SUPPORTED = ['en', 'zh'];
export const LOCALE_STORAGE_KEY = 'zylos-dashboard-locale';

export function resolveLocale(explicit) {
  if (SUPPORTED.includes(explicit)) return explicit;
  let stored;
  try { stored = localStorage.getItem(LOCALE_STORAGE_KEY); } catch {}
  if (SUPPORTED.includes(stored)) return stored;
  return navigator.language?.startsWith('zh') ? 'zh' : 'en';
}
