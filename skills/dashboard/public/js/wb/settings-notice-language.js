import { element } from './plain-text.js';
import { settingsCard } from './settings.js';

const key = name => 'wb.settings.noticeLanguage.' + name;

export function mountNoticeLanguageSettings(host, { t, read, write, writable, identity }) {
  const { ownerDocument: document } = host;
  const { card, label } = settingsCard(document, { icon: 'globe', id: 'settings-notice-language' });
  const select = element(document, 'select', undefined, 'wb-input wb-select');
  select.id = 'settings-notice-language-value';
  label.id = 'settings-notice-language-label';
  select.setAttribute('aria-labelledby', label.id);
  select.setAttribute('aria-describedby', 'settings-notice-language-help');
  const unset = element(document, 'option');
  unset.value = '';
  select.append(unset);
  const wrap = element(document, 'span', undefined, 'wb-select-wrap');
  wrap.append(select);
  const save = element(document, 'button', '', 'wb-btn wb-btn-primary');
  save.type = 'button';
  const row = element(document, 'div', undefined, 'wb-set-inline wb-timezone-controls');
  row.append(wrap, save);
  const help = element(document, 'p', '', 'wb-note');
  help.id = 'settings-notice-language-help';
  const status = element(document, 'p', '', 'wb-note');
  status.setAttribute('role', 'status');
  card.append(row, help, status);
  host.append(card);

  let model, busy, result, generation = 0;
  function render() {
    label.textContent = t(key('title'));
    unset.textContent = t(key('unset'));
    save.textContent = t('btn.save');
    help.textContent = t(key('help'));
    select.disabled = !model || busy || !model.writable || !writable();
    save.disabled = select.disabled || select.value === (model.language ?? '');
    status.textContent = result ? t(key(result))
      : model && (!model.writable || !writable()) ? t(key('readOnly')) : '';
    status.hidden = !status.textContent;
  }

  function apply(value) {
    model = value;
    select.replaceChildren(unset, ...value.options.map(({ code, label }) => {
      const option = element(document, 'option', label);
      option.value = code;
      return option;
    }));
    select.value = value.language ?? '';
  }

  function invalidate() {
    generation++;
    model = null;
    busy = false;
    result = null;
    select.replaceChildren(unset);
    select.value = '';
    render();
  }

  async function perform(operation, failure, success) {
    const token = ++generation, target = identity();
    const current = () => token === generation && target === identity();
    busy = true;
    result = null;
    render();
    try {
      const value = await operation();
      if (!current()) return;
      apply(value);
      result = success;
    } catch {
      if (current()) result = failure;
    } finally {
      if (current()) { busy = false; render(); }
    }
  }

  select.addEventListener('change', () => { result = null; render(); });
  save.addEventListener('click', () => {
    if (!save.disabled) void perform(() => write({ language: select.value || null }), 'saveError', 'saved');
  });
  render();
  return {
    refresh() { invalidate(); return perform(read, 'readError'); },
    invalidate,
    refreshLocks: render,
  };
}
