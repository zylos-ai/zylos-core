import { confirmDialog } from './detail.js';
import { renderKeyTable } from './settings-access.js';
import { scopeDialog } from './api-key-scope-picker.js';
import { renderDefaults } from './settings-defaults.js';

/** The executor the default-settings card gets: it runs an action only when the card says it was confirmed. */
export function confirmedRunner(run) {
  return (action, body, { confirmed = false } = {}) => (confirmed === true ? run(action, body) : Promise.resolve(false));
}

/**
 * What each key-table action sends. Revoking keeps the key listed (it can still be deleted later); deleting removes
 * it for good; rotating replaces it with a new key that is shown once. `status` names the messages for the page.
 */
export function keyActionRequest(action, name, scope) {
  const path = `/api/keys/${encodeURIComponent(name)}`;
  if (action === 'scope') return { method: 'PATCH', path, body: { scope },
    status: { running: 'fleet_manage.updating_scope', failed: 'fleet_manage.scope_update_failed', done: 'fleet_manage.scope_updated_status' } };
  if (action === 'rotate') return { method: 'POST', path: `${path}/rotate`, showsNewKey: true,
    status: { running: 'fleet_manage.rotating_key', failed: 'fleet_manage.rotate_failed', done: 'fleet_manage.key_rotated_status' } };
  if (action === 'revoke') return { method: 'DELETE', path,
    status: { running: 'fleet_manage.revoking_key', failed: 'fleet_manage.revoke_failed', done: 'fleet_manage.key_revoked_status' } };
  if (action === 'delete') return { method: 'DELETE', path: `${path}?permanent=1`,
    status: { running: 'fleet_manage.deleting_key', failed: 'fleet_manage.delete_failed', done: 'fleet_manage.key_deleted_status' } };
  return null;
}

/**
 * Whether a key with exactly this name is still on the server, read through the key list's `readPage`. A name search
 * also matches longer names, so the pages are read until the name turns up or none are left.
 */
export async function keyStillListed(readPage, name) {
  let cursor = null;
  do {
    const page = await readPage({ q: name, cursor, limit: 100 });
    if ((page.items ?? []).some(key => key.name === name)) return true;
    cursor = page.nextCursor ?? null;
  } while (cursor);
  return false;
}

/**
 * Connects the settings page and the key table to the dashboard's own confirmation dialog, and renders them.
 * Every change these components make goes through one of the confirmations built here; the components
 * themselves refuse to act when no confirmation is given, and the page code never passes one in itself.
 *
 * - `runner` is the page's action runner (`createActionRunner`): the default-settings card gets its
 *   `runConfirmed`, and only once the card has confirmed the change, so nothing is asked twice or run unasked.
 * - `engineVersion(root, runtime)` draws the chosen engine's CLI version and upgrade button inside the default engine card.
 * - `operation()` is the default-runtime switch or CLI upgrade in progress (or null); `onInstance(instance)` applies an
 *   instance read the card made itself to the page.
 * - `keyPage` is how key requests reach the server and the page: `request(method, path, body?)` resolves to
 *   `{ ok, data }`; `reload()` (reads the key page shown again after a change), `renderCreated(key | null)` (the new key shown once), `createdKey()`
 *   (the one shown now, or null), `status(text, kind)`, `busy(on)` and `errorText(code, fallback)`. The page
 *   decides nothing about which request an action makes or what its answer shows.
 * - `credentialRequest(method, path, body?)` sends one engine credential request to the viewed machine and resolves to
 *   `{ ok, data }`; the credentials card confirms its own changes through `confirmChange`.
 */
export function wireSettingsConfirmations({ document, t, runner, keyPage, remoteTarget = () => null, setBusy = () => {}, writable, onGroup, engineVersion, recheck, checkRuntimeAuth, operation, onInstance, credentialRequest }) {
  const confirm = (body, { title = t('wb.settings.confirmTitle'), ok = t('btn.confirm'), danger = true, checkbox } = {}) =>
    confirmDialog(document, { title, body, ok, cancel: t('btn.cancel'), danger, checkbox });
  // Changes to another machine (defaults, keys, hosting) name it and keep the page locked while asking.
  async function confirmChange(text, options) {
    const target = remoteTarget();
    setBusy(true);
    try { return await confirm(target ? `${text}\n${t('confirm.remote_target', { agent: target })}` : text, options); }
    finally { setBusy(false); }
  }
  const execute = confirmedRunner((action, body) => runner.runConfirmed(action, body));
  // Sends one key request. Rotating shows the new key once, and first asks before replacing a key still shown.
  async function sendKeyRequest(request, name) {
    const shown = keyPage.createdKey()?.name;
    if (request.showsNewKey && shown && !(await confirm(t('fleet_manage.replace_created_key_confirm', { name: shown }), { title: t('wb.settings.confirm.replaceShownKey'), danger: false }))) return;
    keyPage.busy(true);
    keyPage.status(t(request.status.running), 'running');
    try {
      const { ok, data } = await keyPage.request(request.method, request.path, request.body);
      if (!ok) throw new Error(keyPage.errorText(data?.error?.code, t(request.status.failed)));
      keyPage.reload();
      if (request.showsNewKey) keyPage.renderCreated({ name: data.key?.name || name, plaintext_key: data.plaintext_key });
      else if (keyPage.createdKey()?.name === name) keyPage.renderCreated(null);
      keyPage.status(t(request.status.done), 'success');
    } catch (err) {
      keyPage.status(err.message, 'error');
    } finally {
      keyPage.busy(false);
    }
  }
  const onAction = (action, name, scope) => {
    const request = keyActionRequest(action, name, scope);
    return request ? sendKeyRequest(request, name) : undefined;
  };
  const editScope = key => scopeDialog(document, { t, name: key.name, scope: key.scope });
  const keyTableOptions = () => ({ t, confirm: confirmChange, editScope, onAction, remote: Boolean(keyPage.remote?.()) });
  const defaultsOptions = (value, read) => ({ ...value, t, read, recheck, checkRuntimeAuth, writable, onGroup, version: engineVersion, confirm: confirmChange, execute, operation, onInstance, credentialRequest });
  return {
    confirm,
    /** Asks like `confirm`, naming the other machine when the change acts on one. */
    confirmChange,
    /** The key table: rotating, revoking and deleting each ask first; changing permissions opens the scope dialog. */
    renderKeyTable: (root, keys) => renderKeyTable(root, keys, keyTableOptions()),
    /** The default-settings card: it confirms all of its changes once, then runs them without asking again. The idle
     *  reclaim field goes in `sessionRoot`, inside the session mode card. */
    renderDefaults: (root, value, read, sessionRoot) => renderDefaults(root, { ...defaultsOptions(value, read), sessionRoot }),
  };
}
