import { element, icon } from './plain-text.js';
import { settingsCard } from './settings.js';

const key = name => 'wb.settings.noticeLanguage.' + name;

export function mountNoticeLanguageSettings(host, { t, write, writable, identity }) {
  const { ownerDocument: document } = host;
  const { card, label } = settingsCard(document, { icon: 'globe', id: 'settings-notice-language' });
  const select = element(document, 'select', undefined, 'wb-input wb-select');
  select.id = 'settings-notice-language-value';
  label.id = 'settings-notice-language-label';
  select.setAttribute('aria-labelledby', label.id);
  select.setAttribute('aria-describedby', 'settings-notice-language-placeholder settings-notice-language-help');
  const unset = element(document, 'option');
  unset.value = '';
  unset.disabled = true;
  unset.hidden = true;
  select.append(unset);
  const wrap = element(document, 'span', undefined, 'wb-select-wrap');
  const placeholder = element(document, 'span', '', 'wb-notice-language-placeholder');
  placeholder.id = 'settings-notice-language-placeholder';
  wrap.append(select, placeholder, icon(document, 'chev', 'xs'));
  const save = element(document, 'button', '', 'wb-btn wb-btn-primary');
  save.type = 'button';
  const row = element(document, 'div', undefined, 'wb-set-inline wb-timezone-controls wb-notice-language-controls');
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
    placeholder.hidden = !model || select.value !== '';
    placeholder.textContent = placeholder.hidden ? '' : t(key('unset'));
    save.textContent = t('btn.save');
    help.textContent = t(key('help'));
    select.disabled = !model || busy || !writable();
    save.disabled = select.disabled || !select.value || select.value === model.language;
    status.textContent = result ? t(key(result))
      : model && !writable() ? t(key('readOnly')) : '';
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

  select.addEventListener('change', () => { result = null; render(); });
  save.addEventListener('click', async () => {
    if (save.disabled) return;
    const token = ++generation, target = identity();
    const current = () => token === generation && target === identity();
    busy = true;
    result = null;
    render();
    try {
      const saved = await write(select.value);
      if (!current()) return;
      apply({ ...model, language: saved.language });
      result = 'saved';
    } catch {
      if (current()) result = 'saveError';
    } finally {
      if (current()) { busy = false; render(); }
    }
  });
  render();
  return {
    load(value) {
      invalidate();
      if (value) apply(value);
      else result = 'readError';
      render();
    },
    invalidate,
    refreshLocks: render,
  };
}
