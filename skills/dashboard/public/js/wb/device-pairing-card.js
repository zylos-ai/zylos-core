import { formatZoned } from './instance-zone.js';
import { element, icon } from './plain-text.js';

// The code a device shows: eight letters from the RFC 8628 consonant set, displayed as XXXX-XXXX.
const CODE_LETTERS = /^[BCDFGHJKLMNPQRSTVWXZ]{8}$/;

/** The code as the server takes it (upper case, no hyphen or spaces), or null when it cannot be a pairing code. */
export function normalizeUserCode(text) {
  const code = String(text ?? '').toUpperCase().replace(/[\s-]/g, '');
  return CODE_LETTERS.test(code) ? code : null;
}

export const displayUserCode = code => (code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code);

/** The code in a `…/pair?code=…` address, or null on any other page. */
export function pairingCodeFromLocation(location) {
  if (!/\/pair\/?$/.test(location.pathname)) return null;
  return normalizeUserCode(new URLSearchParams(location.search).get('code'));
}

// Notes shown beside a permission on the approval card: what granting it means beyond its name.
const PERMISSION_NOTES = Object.freeze({
  'conversations.read': { key: 'wb.settings.pair.note.read' },
  'conversations.send': { key: 'wb.settings.pair.note.send', warn: true },
});

const ERRORS = Object.freeze({
  pairing_not_found: 'wb.settings.pair.error.notFound',
  pairing_not_pending: 'wb.settings.pair.error.notPending',
  local_cookie_required: 'wb.error.localCookieRequired',
  local_endpoint_not_proxyable: 'wb.error.localCookieRequired',
  same_origin_required: 'wb.error.sameOriginRequired',
});

const translated = (document, t, key, tag = 'span', className) => {
  const node = element(document, tag, t(key), className);
  node.dataset.i18n = key;
  return node;
};

/**
 * The 「配对设备」 card body: the owner types (or arrives with) the code a device shows, checks the device and the
 * permissions it asked for, and approves a subset or denies. `request(method, path, body?)` resolves to
 * `{ ok, data }` for this machine's own API.
 */
export function createPairingCard(root, { document = root.ownerDocument, t = key => key, request }) {
  const lead = translated(document, t, 'wb.settings.pair.lead', 'p', 'wb-note wb-card-lead');
  const input = document.createElement('input');
  input.className = 'wb-input device-pair-code';
  input.type = 'text';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.autocapitalize = 'characters';
  input.maxLength = 12;
  input.placeholder = 'BCDF-GHJK';
  input.setAttribute('aria-label', t('wb.settings.pair.code'));
  const find = translated(document, t, 'wb.settings.pair.find', 'button', 'wb-btn');
  find.type = 'button';
  const form = element(document, 'div', undefined, 'wb-set-inline');
  form.append(input, find);
  const review = element(document, 'div', undefined, 'device-pair-review');
  review.hidden = true;
  const status = element(document, 'p', undefined, 'wb-note');
  status.setAttribute('role', 'status');
  status.hidden = true;
  root.classList.add('device-pair');
  root.replaceChildren(lead, form, review, status);

  let current = null;
  let expiry = null;
  let busy = false;

  function say(key, kind = 'plain', params) {
    status.textContent = key ? t(key, params) : '';
    status.className = `wb-note wb-status-${kind}`;
    status.hidden = !key;
  }
  function errorKey(data, fallback) {
    return ERRORS[data?.error?.code] ?? fallback;
  }
  function setBusy(value) {
    busy = value;
    for (const control of root.querySelectorAll('button, input')) control.disabled = value;
    if (!value) syncApprove();
  }
  function syncApprove() {
    const approve = review.querySelector('.device-pair-approve');
    if (!approve) return;
    const any = review.querySelectorAll('.device-pair-perms input:checked').length > 0;
    approve.disabled = busy || !any;
    review.querySelector('.api-key-perms-empty').hidden = any;
  }

  function renderReview(item) {
    const facts = element(document, 'div', undefined, 'wb-kvs device-pair-facts');
    const fact = (key, value) => {
      const shown = element(document, 'b', value);
      facts.append(translated(document, t, key), shown);
      return shown;
    };
    fact('wb.settings.pair.device', item.deviceName);
    fact('wb.settings.pair.client', item.clientName);
    fact('wb.settings.pair.code', displayUserCode(item.userCode));
    expiry = fact('wb.settings.pair.expires', formatZoned(item.expiresAt));
    const check = element(document, 'p', undefined, 'wb-note wb-txt-warn device-pair-check');
    check.append(icon(document, 'alert', 'xs'), document.createTextNode(' '), translated(document, t, 'wb.settings.pair.checkScreen'));
    const parts = [facts, check];
    if (item.remoteChatAllowed === false) {
      const off = element(document, 'p', undefined, 'wb-note wb-txt-warn device-pair-remote-off');
      off.append(icon(document, 'alert', 'xs'), document.createTextNode(' '), translated(document, t, 'wb.settings.pair.remoteOff'));
      parts.push(off);
    }
    const perms = element(document, 'fieldset', undefined, 'api-key-perm-group device-pair-perms');
    perms.append(translated(document, t, 'wb.settings.pair.permissions', 'legend'));
    for (const name of item.permissions) {
      const row = element(document, 'div', undefined, 'device-pair-perm');
      const label = element(document, 'label', undefined, 'api-key-perm');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.value = name;
      box.checked = true;
      box.addEventListener('change', syncApprove);
      label.append(box, translated(document, t, 'wb.settings.keys.perm.' + name));
      row.append(label);
      const note = PERMISSION_NOTES[name];
      if (note) row.append(translated(document, t, note.key, 'p', 'wb-note device-pair-perm-note' + (note.warn ? ' wb-txt-warn' : '')));
      perms.append(row);
    }
    const empty = translated(document, t, 'wb.settings.keys.permsRequired', 'p', 'wb-note api-key-perms-empty');
    const deny = translated(document, t, 'wb.settings.pair.deny', 'button', 'wb-btn device-pair-deny');
    const approve = translated(document, t, 'wb.settings.pair.approve', 'button', 'wb-btn wb-btn-primary device-pair-approve');
    deny.type = approve.type = 'button';
    deny.addEventListener('click', () => decide('deny'));
    approve.addEventListener('click', () => decide('approve'));
    const acts = element(document, 'div', undefined, 'wb-set-inline device-pair-acts');
    acts.append(deny, approve);
    review.replaceChildren(...parts, perms, empty, acts);
    review.hidden = false;
    syncApprove();
  }

  function clearReview() {
    current = null;
    expiry = null;
    review.replaceChildren();
    review.hidden = true;
  }

  async function lookup(code = normalizeUserCode(input.value)) {
    clearReview();
    if (!code) { say('wb.settings.pair.error.format', 'error'); input.focus(); return; }
    input.value = displayUserCode(code);
    setBusy(true);
    say('wb.settings.pair.loading', 'running');
    try {
      const { ok, data } = await request('GET', `/api/device-pairing/requests/${code}`);
      if (!ok) { say(errorKey(data, 'wb.settings.pair.error.load'), 'error'); return; }
      if (data.status !== 'pending') { say('wb.settings.pair.error.notPending', 'error'); return; }
      current = data;
      say('');
      renderReview(data);
    } catch {
      say('wb.settings.pair.error.load', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function decide(action) {
    if (!current) return;
    const permissions = [...review.querySelectorAll('.device-pair-perms input:checked')].map(box => box.value);
    if (action === 'approve' && !permissions.length) return;
    setBusy(true);
    say(action === 'approve' ? 'wb.settings.pair.approving' : 'wb.settings.pair.denying', 'running');
    try {
      const { ok, data } = await request('POST', `/api/device-pairing/requests/${current.userCode}/${action}`,
        action === 'approve' ? { permissions } : {});
      if (!ok) { say(errorKey(data, 'wb.settings.pair.error.decide'), 'error'); return; }
      // A 200 that is not the server's own confirmation (a login page, another service) proves nothing was saved.
      if (data?.ok !== true) { say('wb.settings.pair.error.unknown', 'error'); return; }
      const name = current.deviceName;
      clearReview();
      input.value = '';
      say(action === 'approve' ? 'wb.settings.pair.approved' : 'wb.settings.pair.denied', 'success', { name });
    } catch {
      // The decision may have reached the server: looking the code up again shows what it holds now.
      say('wb.settings.pair.error.unknown', 'error');
    } finally {
      setBusy(false);
    }
  }

  find.addEventListener('click', () => lookup());
  input.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); lookup(); } });

  return {
    /** Fills in a code from a pairing link and looks it up. */
    open(code) { input.value = displayUserCode(code); return lookup(code); },
    focus() { input.focus(); },
    /** Rewrites the expiry once the instance time zone is known or changes (a pairing link can open before it). */
    refreshTimes() { if (current && expiry) expiry.textContent = formatZoned(current.expiresAt); },
  };
}
