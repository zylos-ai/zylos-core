import { countLabel } from '../count-label.js';
import { formatZoned, zonedDay } from './instance-zone.js';
import { element, icon, runtimeName } from './plain-text.js';
import { runLogin } from './settings-credential-login.js';
import { watchScrollHint } from './scroll-hint.js';
import { settingsCard } from './settings.js';

// The codes with which the credential routes refuse a request and change nothing. Any other failure (CREDENTIAL_ERROR,
// a relay or server error) may come after the change was made, so its result is unknown.
const REFUSALS = new Set(['INVALID_ARGUMENT', 'CREDENTIAL_NOT_FOUND', 'CREDENTIAL_NAME_TAKEN', 'CREDENTIAL_VERIFY_FAILED',
  'CREDENTIAL_RUNTIME_MISMATCH', 'IN_USE', 'CREDENTIAL_OVERRIDDEN']);
const BASE = '/api/instance/credentials';
const refusalCode = answer => answer?.ok === false && REFUSALS.has(answer.data?.error?.code) ? answer.data.error.code : null;

/**
 * The page's wording for a failed credential request: the refusal, or that the result is unknown. Storage that could
 * not be read has wording of its own, but its result stays unknown: Core also reports other failures with that code.
 */
export function credentialErrorText(answer, t = key => key) {
  const code = refusalCode(answer) ??
    (answer?.ok === false && answer.data?.error?.code === 'CREDENTIAL_UNAVAILABLE' ? 'CREDENTIAL_UNAVAILABLE' : null);
  return t(code ? 'wb.cred.error.' + code : 'wb.cred.resultUnknown');
}

/** "api.example.com" from "https://api.example.com"; the scheme adds nothing in a list. */
export function addressText(baseHost) {
  return typeof baseHost === 'string' && baseHost ? baseHost.replace(/^https?:\/\//, '') : '';
}

/** A credential's state as shown in its row; a rate limit names the time it ends when that is known. */
export function healthText(health, t = key => key, { locale, now = Date.now() } = {}) {
  const state = ['ok', 'rate_limited', 'auth_failed'].includes(health?.state) ? health.state : 'unknown';
  const until = typeof health?.until === 'string' ? Date.parse(health.until) : NaN;
  if (state === 'rate_limited' && Number.isFinite(until)) {
    const clock = { hour: '2-digit', minute: '2-digit' };
    const fields = zonedDay(until) === zonedDay(now) ? clock : { month: 'numeric', day: 'numeric', ...clock };
    const time = formatZoned(until, locale, fields);
    if (time) return t('wb.cred.health.rate_limitedUntil', { time });
  }
  return t('wb.cred.health.' + state);
}

const groupNames = (groups, t) => {
  const names = (Array.isArray(groups) ? groups : []).map(group => group?.displayName || group?.sessionGroup).filter(Boolean);
  return names.length ? names.join(t('wb.settings.listSep')) : '';
};

/** The restart outcome of a change: which groups restarted, which did not, and which are not known. */
export function restartText(restart, t = key => key) {
  if (!restart) return [];
  return [...['accepted', 'notRestarted', 'unknown'].flatMap(kind => {
    const names = groupNames(restart[kind], t);
    return names ? [t('wb.cred.result.' + kind, { groups: names })] : [];
  }), ...(restart.incomplete === true ? [t('wb.cred.result.incomplete')] : [])];
}

/**
 * The confirmation lines for the groups a change affects: those that will restart, those still starting (Core does not
 * restart a group that is still starting when the change is applied; it keeps what it started with), those that may,
 * or that some may.
 */
export function confirmRestartText(affected, t = key => key) {
  const list = Array.isArray(affected) ? affected : [];
  if (!list.length) return [t('wb.cred.confirmIncomplete')];
  const lines = { restart_needed: 'wb.cred.confirmRestart', starting: 'wb.cred.confirmStarting', unknown: 'wb.cred.confirmMaybe' };
  return Object.entries(lines).flatMap(([status, key]) => {
    const names = groupNames(list.filter(group => (lines[group?.status] ? group.status : 'unknown') === status), t);
    return names ? [t(key, { groups: names })] : [];
  });
}

const windowText = window => Number.isFinite(window?.usedPercent) ? Math.round(window.usedPercent) + '%' : null;
/** A credential's quota as shown in its row: the five-hour and seven-day use, or unknown. */
export function quotaText(quota, t = key => key) {
  if (Array.isArray(quota?.pools)) {
    const pools = quota.pools.filter(pool => windowText(pool.fiveHour) !== null || windowText(pool.sevenDay) !== null);
    return pools.length ? pools.map(pool => pool.label + ': ' + quotaText(pool, t)).join('\n') : t('wb.unknown');
  }
  const fiveHour = windowText(quota?.fiveHour), sevenDay = windowText(quota?.sevenDay);
  if (fiveHour === null && sevenDay === null) return t('wb.unknown');
  return [fiveHour === null ? null : t('wb.cred.quota.fiveHour', { value: fiveHour }),
    sevenDay === null ? null : t('wb.cred.quota.sevenDay', { value: sevenDay })].filter(Boolean).join(' · ');
}

/**
 * The credentials card of the AI settings: the chosen engine's credentials (its own login included), and, where the
 * page may write, adding (with a key or token, or by signing in to a subscription), replacing the key of, signing in
 * again to, choosing the default among and deleting them. A change that restarts
 * session groups lists them for confirmation first. Keys and tokens live only in the open dialog's field: never in
 * the page's state, its drafts or storage, and the field is emptied when the dialog closes.
 *
 * - `request(method, path, body?)` resolves to `{ ok, data }` with the route's JSON answer (a refusal is `ok:false`);
 *   it rejects when the answer is unknown. Paths are this machine's; another machine's prefix is the caller's.
 * - `confirm(text, options)` is the page's confirmation dialog; `writable()` says whether the viewed machine takes
 *   changes from this page.
 */
export function mountCredentials(root, { document = root.ownerDocument, t = key => key, request, confirm = async () => false,
  writable = () => true, runtime } = {}) {
  let view = runtime, data, loading = null, busy = false, destroyed = false, notice = null, dialog = null, shownWritable;
  let stale = false;
  const card = settingsCard(document, { icon: 'key', id: 'settings-credentials' });
  const add = element(document, 'button', undefined, 'wb-btn wb-btn-sm');
  add.type = 'button';
  add.id = 'settings-credential-add';
  add.append(icon(document, 'plus', 'xs'), element(document, 'span', t('wb.cred.add')));
  add.addEventListener('click', () => { if (!add.disabled) openForm({ mode: 'add' }); });
  card.acts.append(add);
  const body = element(document, 'div', undefined, 'wb-cred-body');
  const status = element(document, 'p', '', 'wb-note wb-action-result');
  status.setAttribute('role', 'status');
  card.card.append(body, status);
  root.append(card.card);
  // One table box for the card's life, so its scroll hint follows every redraw.
  const scroll = element(document, 'div', undefined, 'settings-table-scroll');
  const stopHint = watchScrollHint(scroll);

  async function load() {
    const current = loading = {};
    let value = null;
    try {
      const answer = await request('GET', BASE);
      value = answer?.ok === true && Array.isArray(answer.data?.items) ? answer.data : null;
    } catch { value = null; }
    if (destroyed || current !== loading) return;
    loading = null;
    // A failed refresh keeps the list shown before it, with a line above it that says so.
    if (value) { data = value; stale = false; } else if (data) stale = true;
    else data = null;
    draw();
  }

  // A name the list could not pass (too long, missing) reads as the id, so every row stays tellable apart.
  const shownName = item => item.id === 'builtin' ? t('wb.cred.builtin') : (item.name ?? item.id);
  const kindText = kind => kind ? t('wb.cred.kind.' + kind) : '';
  // The types a credential can be added as: with a key or token, or by signing in where the engine offers it.
  const engineKinds = () => (data?.engines?.[view]?.kinds ?? []).filter(kind => kind?.input === 'secret' || kind?.input === 'login');
  const items = () => (data?.items ?? []).filter(item => item.runtime === view);

  function draw() {
    if (destroyed) return;
    card.label.textContent = t('wb.cred.title', { engine: runtimeName(view) });
    shownWritable = writable();
    const canWrite = shownWritable && !busy;
    add.hidden = !writable() || !data || !engineKinds().length;
    add.disabled = !canWrite;
    status.textContent = notice?.text ?? '';
    status.hidden = !notice;
    status.classList.toggle('wb-txt-warn', notice?.ok === false);
    if (data === undefined) {
      body.replaceChildren(...[0, 1].map(() => element(document, 'div', undefined, 'wb-cred-placeholder')));
      return;
    }
    const failure = text => {
      const retry = element(document, 'button', t('wb.cred.retry'), 'wb-btn wb-btn-sm');
      retry.type = 'button';
      retry.addEventListener('click', () => { if (data === null) { data = undefined; draw(); } void load(); });
      const line = element(document, 'p', undefined, 'wb-note wb-note-act wb-cred-failure');
      line.append(element(document, 'span', text), retry);
      return line;
    };
    if (data === null) {
      body.replaceChildren(failure(t('wb.cred.loadFailed')));
      return;
    }
    const list = items();
    const table = element(document, 'table', undefined, 'wb-ktable wb-cred-table');
    const head = element(document, 'tr');
    for (const key of ['name', 'state', 'quota', 'users', '']) {
      head.append(element(document, 'th', key ? t('wb.cred.col.' + key) : ''));
    }
    const thead = element(document, 'thead'); thead.append(head);
    const rows = element(document, 'tbody');
    for (const item of list) rows.append(row(item, canWrite));
    table.append(thead, rows);
    scroll.replaceChildren(table);
    const notes = list.length ? [] : [element(document, 'p', t('wb.cred.empty'), 'wb-note')];
    if (list.some(item => item.id === 'builtin')) notes.push(element(document, 'p', t('wb.cred.builtinNote'), 'wb-note'));
    if (!writable()) notes.push(element(document, 'p', t('wb.readOnly'), 'wb-note'));
    body.replaceChildren(...(stale ? [failure(t('wb.cred.refreshFailed'))] : []), ...(list.length ? [scroll] : []), ...notes);
  }

  function row(item, canWrite) {
    const builtin = item.id === 'builtin';
    const tr = element(document, 'tr', undefined, 'wb-cred-row');
    tr.dataset.credential = item.id;
    const name = element(document, 'td');
    const label = element(document, 'b', shownName(item));
    label.title = label.textContent;
    name.append(label);
    if (item.isDefault) name.append(' ', element(document, 'span', t('wb.cred.default'), 'wb-default-badge'));
    // Type, address (host only) and the key's last four characters as details under the name; they wrap in a narrow cell.
    const facts = [kindText(item.kind), addressText(item.baseHost)].filter(Boolean)
      .map(value => element(document, 'span', value));
    if (typeof item.last4 === 'string') facts.push(element(document, 'span', '••••' + item.last4, 'wb-cred-key'));
    if (facts.length) {
      const line = element(document, 'div', undefined, 'wb-cred-facts');
      facts.forEach((fact, index) => line.append(...(index ? [' · ', fact] : [fact])));
      name.append(line);
    }
    const state = element(document, 'td', healthText(item.health, t, { locale: document.documentElement?.lang }), 'wb-cred-state');
    const quota = element(document, 'td', quotaText(item.quota, t), 'wb-cred-quota');
    quota.dataset.label = t('wb.cred.col.quota');
    const count = item.users?.count;
    const users = element(document, 'td', Number.isInteger(count) ? countLabel(t, 'wb.cred.users', count) : t('wb.unknown'), 'wb-cred-users');
    const actions = element(document, 'td', undefined, 'wb-cred-acts');
    const box = element(document, 'div', undefined, 'wb-k-acts');
    const action = (text, run, className = '') => {
      const button = element(document, 'button', t(text), 'wb-btn wb-btn-sm' + className);
      button.type = 'button';
      button.disabled = !canWrite;
      button.addEventListener('click', () => { if (!button.disabled) void run(); });
      box.append(button);
    };
    if (writable()) {
      if (!item.isDefault) action('wb.cred.setDefault', () => setDefault(item));
      if (!builtin && item.kind !== 'login') action('wb.cred.replace', () => openForm({ mode: 'replace', item }));
      if (!builtin && item.kind === 'login') action('wb.cred.login.relogin', () => openForm({ mode: 'relogin', item }));
      if (!builtin) action('wb.cred.remove', () => remove(item), ' wb-btn-danger-text');
    }
    actions.append(box);
    tr.append(name, state, quota, users, actions);
    return tr;
  }

  // One write: its result goes to the card's notice, the list is read again, and the buttons stay off meanwhile.
  async function write(run) {
    busy = true; notice = null; draw();
    try { return await run(); }
    finally {
      busy = false;
      if (!destroyed) { draw(); void load(); }
    }
  }

  // A change that restarts groups is sent once to learn which, then again after they are confirmed.
  async function confirmedRequest(method, path, payload, ask) {
    let answer = await request(method, path, payload);
    if (answer?.ok === false && answer.data?.error?.code === 'CONFIRMATION_REQUIRED') {
      if (destroyed || !(await confirm([ask.text, ...confirmRestartText(answer.data.error.affected, t)].join('\n'),
        { title: ask.title, ok: t('btn.confirm'), danger: true }))) return null;
      if (destroyed) return null;
      answer = await request(method, path, { ...payload, confirmed: true });
    }
    return answer;
  }

  function outcome(answer, done) {
    if (answer == null) return;
    if (answer.ok === true && answer.data?.ok === true) {
      notice = { text: [t(done), ...restartText(answer.data.restart, t)].join('\n'), ok: true };
    } else notice = { text: credentialErrorText(answer, t), ok: false };
  }

  function setDefault(item) {
    return write(async () => {
      try {
        const answer = await confirmedRequest('PUT', BASE + '/default', { runtime: view, id: item.id },
          { title: t('wb.cred.confirmTitle.setDefault'), text: t('wb.cred.confirmDefault', { name: shownName(item) }) });
        outcome(answer, 'wb.cred.defaultSaved');
      } catch { notice = { text: t('wb.cred.resultUnknown'), ok: false }; }
    });
  }

  async function remove(item) {
    if (!(await confirm(t('wb.cred.confirmRemove', { name: shownName(item) }), { title: t('wb.cred.confirmTitle.remove'), ok: t('wb.cred.remove'), danger: true }))) return;
    if (destroyed) return;
    await write(async () => {
      try {
        const answer = await request('DELETE', BASE + '/' + encodeURIComponent(item.id));
        const error = answer?.data?.error;
        if (answer?.ok !== true && error?.code === 'IN_USE') {
          const names = groupNames(error.references, t);
          notice = { ok: false, text: [t('wb.cred.inUse', { name: shownName(item) }),
            names ? t('wb.cred.inUseGroups', { groups: names }) : '',
            error.isDefault === true ? t('wb.cred.inUseDefault') : '', t('wb.cred.inUseHint')].filter(Boolean).join('\n') };
        } else outcome(answer, 'wb.cred.removed');
      } catch { notice = { text: t('wb.cred.resultUnknown'), ok: false }; }
    });
  }

  // Adding, replacing and signing in again share one dialog. Replacing changes only the key or token: name, type and
  // address stay. Adding by sign-in asks only for the name, then the dialog becomes the sign-in panel; signing in again
  // goes straight to the panel.
  function openForm({ mode, item }) {
    if (dialog || !writable()) return;
    const replacing = mode === 'replace';
    const relogging = mode === 'relogin';
    // The dialog belongs to the engine it was opened for, even if the page switches engines meanwhile.
    const engine = view;
    const kinds = engineKinds();
    const backdrop = element(document, 'div', undefined, 'wb-modal-bg');
    const box = element(document, 'div', undefined, 'wb-modal wb-cred-dialog');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    const title = element(document, 'h3', replacing ? t('wb.cred.replaceTitle', { name: shownName(item) })
      : relogging ? t('wb.cred.login.title', { engine: runtimeName(engine) }) : t('wb.cred.addTitle', { engine: runtimeName(engine) }));
    title.id = 'settings-credential-dialog-title';
    box.setAttribute('aria-labelledby', title.id);
    const form = element(document, 'form', undefined, 'wb-cred-form');
    const field = (text, control, note) => {
      const wrap = element(document, 'label', undefined, 'wb-cred-field');
      wrap.append(element(document, 'span', text, 'wb-fld-l'), control);
      if (note) wrap.append(element(document, 'small', note, 'wb-note'));
      form.append(wrap);
      return wrap;
    };
    const name = element(document, 'input', undefined, 'wb-input');
    name.maxLength = 64; name.autocomplete = 'off';
    const kind = element(document, 'select', undefined, 'wb-input wb-select');
    for (const entry of kinds) {
      const option = element(document, 'option', kindText(entry.kind));
      option.value = entry.kind;
      kind.append(option);
    }
    const baseUrl = element(document, 'input', undefined, 'wb-input');
    baseUrl.type = 'url'; baseUrl.autocomplete = 'off'; baseUrl.spellcheck = false; baseUrl.placeholder = 'https://';
    const secret = element(document, 'input', undefined, 'wb-input');
    secret.type = 'password'; secret.autocomplete = 'new-password'; secret.spellcheck = false;
    secret.setAttribute('autocapitalize', 'off');
    let addressField = null;
    if (replacing) {
      field(t('wb.cred.name'), element(document, 'span', shownName(item), 'wb-cred-fixed'));
      field(t('wb.cred.kindLabel'), element(document, 'span', kindText(item.kind) || '—', 'wb-cred-fixed'));
      field(t('wb.cred.address'), element(document, 'span', addressText(item.baseHost) || '—', 'wb-cred-fixed'), t('wb.cred.addressFixed'));
    } else {
      field(t('wb.cred.name'), name);
      const kindWrap = element(document, 'span', undefined, 'wb-select-wrap');
      kindWrap.append(kind, icon(document, 'chev', 'xs'));
      field(t('wb.cred.kindLabel'), kindWrap);
      addressField = field(t('wb.cred.baseUrl'), baseUrl);
    }
    const secretField = field(t('wb.cred.secret'), secret, t('wb.cred.secretNote'));
    const error = element(document, 'p', '', 'wb-note wb-txt-warn');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    const cancel = element(document, 'button', t('btn.cancel'), 'wb-btn');
    const save = element(document, 'button', t(replacing ? 'wb.cred.replace' : 'wb.cred.add'), 'wb-btn wb-btn-primary');
    cancel.type = 'button'; save.type = 'submit';
    const acts = element(document, 'div', undefined, 'wb-modal-acts');
    acts.append(cancel, save);
    form.append(error, acts);
    box.append(title, form);
    backdrop.append(box);
    let submitting = false;
    let panel = null;
    const policy = () => kinds.find(entry => entry.kind === kind.value)?.baseUrl ?? 'none';
    // A sign-in type asks for no key and no address: the engine's own sign-in makes the credential.
    const signIn = () => !replacing && kinds.find(entry => entry.kind === kind.value)?.input === 'login';
    const complete = () => signIn() ? Boolean(name.value.trim()) : Boolean(secret.value.trim()) && (replacing ||
      (Boolean(name.value.trim()) && Boolean(kind.value) && (policy() !== 'required' || Boolean(baseUrl.value.trim()))));
    const sync = () => {
      if (addressField) {
        addressField.hidden = policy() === 'none' || signIn();
        baseUrl.required = policy() === 'required' && !signIn();
      }
      secretField.hidden = signIn();
      if (signIn()) secret.value = '';
      save.textContent = t(replacing ? 'wb.cred.replace' : signIn() ? 'wb.cred.login.start' : 'wb.cred.add');
      save.disabled = submitting || !complete();
      cancel.disabled = submitting;
      for (const control of [name, kind, baseUrl, secret]) control.disabled = submitting;
      // A hidden address keeps its value but leaves form validation, which could block the submit without showing why.
      if (addressField?.hidden) baseUrl.disabled = true;
    };
    for (const control of [name, kind, baseUrl, secret]) {
      control.addEventListener('input', () => { error.hidden = true; sync(); });
      control.addEventListener('change', sync);
    }
    const previous = document.activeElement;
    const close = () => {
      if (!dialog) return;
      // The key or token leaves with the dialog; a sign-in still drawing stops without being cancelled.
      secret.value = '';
      panel?.detach();
      panel = null;
      document.removeEventListener('keydown', keydown, true);
      backdrop.remove();
      dialog = null;
      previous?.focus?.();
    };
    // Closing by the person while signing in cancels the sign-in; its end then closes the dialog.
    const dismiss = () => { if (panel) panel.cancel(); else close(); };
    // A confirmation opened over this dialog takes Escape first.
    const keydown = event => {
      if (event.key !== 'Escape' || document.body.lastElementChild !== backdrop || submitting) return;
      event.preventDefault(); event.stopPropagation(); dismiss();
    };
    cancel.addEventListener('click', () => { if (!submitting) close(); });
    // Only a press and a release both on the backdrop close the dialog: a drag between the dialog and the backdrop, either
    // way (selecting the link or the device code), does not. Its click lands on the backdrop as their common ancestor.
    let downOnBackdrop = false, upOnBackdrop = false;
    backdrop.addEventListener('pointerdown', event => { downOnBackdrop = event.target === backdrop; });
    backdrop.addEventListener('pointerup', event => { upOnBackdrop = event.target === backdrop; });
    backdrop.addEventListener('click', event => {
      if (event.target === backdrop && downOnBackdrop && upOnBackdrop && !submitting) dismiss();
    });

    // The sign-in panel takes the form's place. Its end closes the dialog and reads the list again, or, for a name
    // already taken, brings the form back with the name kept.
    const signInFinished = done => result => {
      panel = null;
      if (destroyed) { close(); return; }
      if (result.state === 'rename') {
        form.hidden = false;
        error.textContent = result.text;
        error.hidden = false;
        sync();
        name.focus?.();
        return;
      }
      close();
      if (result.state === 'succeeded') {
        notice = { text: [t(done), ...restartText(result.restart, t)].join('\n'), ok: true };
      } else if (result.state === 'close') notice = { text: result.text, ok: false };
      draw();
      if (!result.settled) { void load(); return; }
      // A cancel: the list is read once the machine has handled it, and a cancel it refused is said on the card.
      void result.settled.then(text => {
        if (destroyed) return;
        if (text) { notice = { text, ok: false }; draw(); }
        void load();
      });
    };
    const startSignIn = (start, done) => {
      form.hidden = true;
      panel = runLogin(box, {
        document, t, request, start, finish: signInFinished(done),
        confirmRestart: async answer => !destroyed && await confirm([t('wb.cred.login.confirmRelogin', { name: shownName(item) }),
          ...confirmRestartText(answer?.affected, t)].join('\n'), { title: t('wb.cred.login.confirmTitle'), ok: t('btn.confirm'), danger: true }),
      });
    };

    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (submitting || !complete()) return;
      if (signIn()) {
        error.hidden = true;
        startSignIn({ runtime: engine, name: name.value.trim() }, 'wb.cred.added');
        return;
      }
      submitting = true; error.hidden = true; sync();
      let answer;
      try {
        if (replacing) {
          answer = await confirmedRequest('PUT', BASE + '/' + encodeURIComponent(item.id), { secret: secret.value },
            { title: t('wb.cred.confirmTitle.replace'), text: t('wb.cred.confirmReplace', { name: shownName(item) }) });
        } else {
          const address = baseUrl.value.trim();
          answer = await request('POST', BASE, { runtime: engine, name: name.value.trim(), kind: kind.value, secret: secret.value,
            ...(policy() !== 'none' && address ? { baseUrl: address } : {}) });
        }
      } catch { answer = undefined; }
      submitting = false;
      if (destroyed) { close(); return; }
      if (answer === null) { sync(); return; }
      if (answer?.ok === true && answer.data?.ok === true) {
        close();
        notice = { text: [t(replacing ? 'wb.cred.replaced' : 'wb.cred.added'),
          ...(answer.data.unverified ? [t('wb.cred.unverified')] : []), ...restartText(answer.data.restart, t)].join('\n'), ok: true };
        draw();
        void load();
        return;
      }
      // A refusal keeps what was typed, so it can be corrected; an unknown result says to check first.
      error.textContent = credentialErrorText(answer, t);
      error.hidden = false;
      sync();
      if (!refusalCode(answer)) void load();
    });
    dialog = { close };
    sync();
    document.addEventListener('keydown', keydown, true);
    document.body.append(backdrop);
    if (relogging) startSignIn({ runtime: engine, replaceId: item.id }, 'wb.cred.login.relogged');
    else (replacing ? secret : name).focus?.();
  }

  draw();
  void load();
  return {
    /** Shows another engine's credentials, as the AI settings switch engines. */
    setRuntime(next) {
      if (next === view) return;
      view = next; notice = null;
      draw();
    },
    /** Redraws only when the page's write access changed, so a lock refresh does not rebuild the list under focus. */
    refreshLocks() { if (!destroyed && writable() !== shownWritable) draw(); },
    destroy() { destroyed = true; stopHint(); dialog?.close(); },
  };
}
