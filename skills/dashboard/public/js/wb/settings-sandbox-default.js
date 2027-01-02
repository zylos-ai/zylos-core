import { element } from './plain-text.js';
import { settingsCard } from './settings.js';

export function mountSandboxDefaultSettings(host, { t, write, writable, identity }) {
  const { ownerDocument: document } = host;
  const { card, label: cardTitle } = settingsCard(document, { icon: 'lock', id: 'settings-sandbox-default', title: t('wb.settings.sandboxDefault.title') });
  const label = element(document, 'label', undefined, 'wb-switch-l');
  const toggle = element(document, 'input', undefined, 'wb-switch');
  toggle.type = 'checkbox';
  toggle.id = 'settings-sandbox-default-toggle';
  toggle.setAttribute('role', 'switch');
  const text = element(document, 'span');
  label.append(toggle, text);
  const help = element(document, 'p', undefined, 'wb-note');
  const status = element(document, 'p', undefined, 'wb-note');
  status.setAttribute('role', 'status');
  card.append(label, help, status);
  host.append(card);

  let loaded = false, value = false, busy = false, resultKey = null, generation = 0;

  function render() {
    cardTitle.textContent = t('wb.settings.sandboxDefault.title');
    text.textContent = t('wb.settings.sandboxDefault.title');
    help.textContent = t(value ? 'wb.settings.sandboxDefault.on' : 'wb.settings.sandboxDefault.off');
    toggle.checked = value;
    toggle.disabled = !loaded || busy || !writable();
    status.textContent = resultKey ? t(resultKey) : '';
    status.hidden = !status.textContent;
  }

  function invalidate() {
    generation++;
    loaded = false;
    value = false;
    busy = false;
    resultKey = null;
    render();
  }

  toggle.addEventListener('change', async () => {
    if (!loaded || busy || !writable()) return;
    const token = ++generation;
    const target = identity?.();
    const current = () => token === generation && target === identity?.();
    const next = toggle.checked;
    busy = true;
    resultKey = null;
    render();
    try {
      const saved = await write(next);
      if (!current()) return;
      if (typeof saved?.sandbox_new_components_default !== 'boolean') {
        resultKey = 'wb.settings.saveFailed';
        return;
      }
      value = saved.sandbox_new_components_default;
      resultKey = 'wb.settings.sandboxDefault.saved';
    } catch {
      if (current()) resultKey = 'wb.settings.saveFailed';
    } finally {
      if (current()) {
        busy = false;
        render();
      }
    }
  });

  render();
  return {
    load(instance) {
      invalidate();
      if (instance && typeof instance.sandbox_new_components_default === 'boolean') {
        loaded = true;
        value = instance.sandbox_new_components_default;
      }
      render();
    },
    refreshLocks: render,
    invalidate,
  };
}
