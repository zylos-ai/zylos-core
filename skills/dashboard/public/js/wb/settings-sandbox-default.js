import { element } from './plain-text.js';
import { settingsCard } from './settings.js';

export function mountSandboxDefaultSettings(host, { t, write, writable, identity }) {
  const { ownerDocument: document } = host;
  const { card, label: cardTitle } = settingsCard(document, { icon: 'lock', id: 'settings-sandbox-default', title: t('wb.settings.sandboxDefault.title') });
  const label = element(document, 'label', undefined, 'wb-switch-l');
  const toggle = element(document, 'input', undefined, 'wb-switch'); toggle.type = 'checkbox';
  const text = element(document, 'span'); label.append(toggle, text);
  const help = element(document, 'p', undefined, 'wb-note');
  const status = element(document, 'p', undefined, 'wb-note'); status.setAttribute('role', 'status');
  card.append(label, help, status); host.append(card);
  let value = false, busy = false;
  const render = () => { cardTitle.textContent = t('wb.settings.sandboxDefault.title'); text.textContent = t('wb.settings.sandboxDefault.title'); help.textContent = t(value ? 'wb.settings.sandboxDefault.on' : 'wb.settings.sandboxDefault.off'); toggle.checked = value; toggle.disabled = busy || !writable(); };
  toggle.addEventListener('change', async () => { if (busy) return; const next = toggle.checked; busy = true; render(); try { const result = await write(next); value = result.sandbox_new_components_default === true; status.textContent = t('wb.settings.sandboxDefault.saved'); } catch { status.textContent = t('wb.settings.saveFailed'); } finally { busy = false; render(); } });
  render();
  return { load(instance) { value = instance?.sandbox_new_components_default === true; render(); }, refreshLocks: render, invalidate() {} };
}
