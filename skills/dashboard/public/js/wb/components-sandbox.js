import { copyText, element, icon } from './plain-text.js';
import { formatZoned } from './instance-zone.js';
import {
  DASHBOARD_API_FORBIDDEN, DASHBOARD_API_TIERS, canonicalGrants, deniedGrant, inferQuotaAbove, inferQuotaStatus,
  isNormalizedPath, isSensitiveMount, profileChanges, validDomain, validEnvName,
} from './sandbox-profile.js';

// The component sandbox parts of 「组件与技能」: the support bar, the isolation column, the profile section of the
// component drawer and the denied request view. The owner's password session and admin keys reach /api/sandbox/*, on
// this machine or another one through the Fleet proxy. When the machine answers 404 (its Dashboard has no sandbox
// control plane) or 403 (its registered key is not admin), `unavailable()` hides all of this without an error.

export const ISOLATION_STATES = ['unisolated', 'sandboxed', 'pending_restart', 'blocked'];
export const RELOAD_REASONS = ['GATEWAY_APPLY_FAILED', 'GATEWAY_UNREACHABLE', 'GATEWAY_RELOAD_TIMEOUT'];
const PROBE_CODES = ['BWRAP_NOT_FOUND', 'APPARMOR_BLOCKED', 'USERNS_DISABLED', 'NODE_VERSION_UNSUPPORTED', 'UNKNOWN'];
const READ_PRESET = new Set(['instance.read', 'instance.accounts', 'groups.counts', 'groups.read',
  'usage.read', 'memory.list', 'schedules.read', 'fleet.read']);
const WRITE_ACTIONS = new Set(['instance.settings', 'instance.settings.request', 'instance.ops', 'groups.control', 'groups.settings',
  'memory.write', 'schedules.write']);

/** The reload failure in a 503 answer, or null. */
export function reloadFailure(body) {
  const error = body?.error;
  if (error?.code !== 'GATEWAY_RELOAD_FAILED') return null;
  return { reason: RELOAD_REASONS.includes(error.reason) ? error.reason : 'GATEWAY_RELOAD_TIMEOUT', message: error.gateway?.message ?? null };
}

// Why a Host component cannot be switched to Sandbox, as Core reports it in the detail's `switch.reason`.
const SWITCH_REASONS = ['NOT_A_SERVICE', 'HOST_SERVICES_MISMATCH',
  'PROVIDER_HOST_REQUIRED'];
export const SWITCH_POLL_MS = 5000;
const SWITCH_PHASES = { pending: 'preparing', preparing: 'preparing', installing: 'installing', switching: 'switching' };
// Failure codes Core records on a switch that have a plain-language reason under `wb.cs.sbx.op.why.`. Core's catch-all
// `sandbox_switch_failed` adds nothing to the failed line; any other code is shown as is, so it can still be looked up.
// Refusals that mean the preview the dialog showed is out of date: the drawer reads it again for the next dialog.
const STALE_SWITCH_PREVIEW = new Set(['switch_items_changed', 'switch_tasks_changed', 'unknown_item']);
const SWITCH_FAILURES = ['npm_install_failed', 'SANDBOX_SOURCE_CHANGED', 'approval_mismatch', 'UPGRADE_IN_PROGRESS',
  'SANDBOX_SWITCH_INTERRUPTED', 'SWITCH_START_FAILED', 'PUBLIC_WEB_ROUTE_CONFLICT', 'UPGRADE_DRAIN_UNVERIFIABLE', 'SCHEDULE_RUNNING'];

/**
 * How the drawer shows the component's latest switch, read from the detail's `operation`. Core records it on the
 * machine whoever started it (this page, another browser or the agent's CLI). Null for no record or another kind.
 * `active` while the switch runs or Core is recovering it; `key` names its text under `wb.cs.sbx.op.`; `at` is when
 * a finished one ended.
 */
export function operationView(operation) {
  if (operation?.kind !== 'switch') return null;
  const view = (key, active = false) => ({ active, key, failure: null, rollback: null,
    at: active ? null : operation.finishedAt ?? operation.updatedAt ?? null });
  switch (operation.status) {
    case 'running': return view(SWITCH_PHASES[operation.phase] ?? 'preparing', true);
    case 'recovering': return view('recovering', true);
    case 'switched': return view('switched');
    case 'restart_pending': return view('restartPending');
    case 'interrupted': return view('interrupted');
    case 'failed': return { ...view(operation.rollback === 'failed' ? 'failedStuck' : 'failed'),
      failure: operation.failure ?? null, rollback: operation.rollback ?? null };
    default: return null;
  }
}
// A finished switch that leaves nothing to do is shown only by a drawer that watched it end, so a sandboxed component
// does not carry the old result forever. A failed or interrupted one stays, with its time, until the next switch.
const QUIET_RESULTS = new Set(['switched', 'restartPending']);
const FAILED_RESULTS = new Set(['failed', 'failedStuck', 'interrupted']);

const componentOf = source => (typeof source === 'string' && source.startsWith('component:') ? source.slice(10) : source ?? '');

// `processChanged(name)` tells the page that the component's PM2 process may have been replaced (a restart answered, or a
// watched switch ended), so it can read the service status again.
export function createSandboxUi({ document, t, call, post, put, modal, closeDialog, rerender, renderSide, unavailable = () => {},
  processChanged = () => {} }) {
  const node = (tag, text, cls) => element(document, tag, text, cls);
  const button = (text, cls = 'wb-btn') => { const el = node('button', text, cls); el.type = 'button'; return el; };
  const status = (text, cls = 'cs-status') => { const el = node('p', text, cls); el.setAttribute('role', 'status'); return el; };
  const encoded = name => encodeURIComponent(name);
  const errorText = body => {
    const failure = reloadFailure(body);
    if (failure) return t(`wb.cs.sbx.reload.${failure.reason}`);
    const error = body?.error;
    const code = typeof error === 'object' ? error?.code : error;
    if (code === 'switch_not_eligible') return t('wb.cs.sbx.err.switch_not_eligible', { reason: switchReasonText(error.reason) });
    if (code === 'invalid_profile') {
      const detail = error.message ?? '';
      return error.field ? t('wb.cs.sbx.err.invalid', { field: error.field, detail }) :
        t('wb.cs.sbx.err.invalidDetail', { detail });
    }
    if (code === 'UPGRADE_IN_PROGRESS' && error.phase !== undefined) return t('wb.cs.sbx.err.core_upgrading');
    if (code === 'UPGRADE_STATE_UNREADABLE') return t('result.upgrade_state_unreadable');
    if (code && t(`wb.cs.sbx.err.${code}`) !== `wb.cs.sbx.err.${code}`) return t(`wb.cs.sbx.err.${code}`);
    return (typeof error === 'object' && error?.message) || t('wb.cs.err.generic');
  };

  let support = null, supportLoading = false, supportError = false;
  let states = new Map();
  let denied = null, deniedError = null;
  let networkErrors = null, networkLoading = false, networkUnavailable = false, networkFailed = false;
  let current = null; // { name, detail, error, draft, failure, notice, busy, watched, reread }
  let switchTimer = null, watchToken = 0;
  const switchReasonText = reason => (SWITCH_REASONS.includes(reason) ? t(`wb.cs.sbx.switch.reason.${reason}`)
    : t('wb.cs.sbx.switch.reason.other', { code: reason ?? '' }));
  // Bumped by reset(), so an answer from the machine viewed before a switch is dropped.
  let epoch = 0;
  const absent = answer => answer.status === 404 || answer.status === 403;

  // ─── Support bar ───
  async function loadSupport() {
    if (supportLoading) return;
    supportLoading = true; supportError = false; rerender();
    const at = epoch;
    const answer = await call('/api/sandbox/support');
    if (at !== epoch) return;
    supportLoading = false;
    if (absent(answer)) { unavailable(); return; }
    if (answer.ok) support = answer.body; else { support = null; supportError = true; }
    rerender();
  }

  function supportBar() {
    const bar = node('div', undefined, 'cs-sbx-bar'); bar.dataset.sbxSupport = supportLoading ? 'loading' : supportError ? 'error' : support?.status ?? 'loading';
    const recheck = button(t('wb.cs.sbx.support.recheck'), 'wb-btn wb-btn-ghost cs-sbx-recheck');
    recheck.disabled = supportLoading; recheck.addEventListener('click', loadSupport);
    const line = (iconName, text, cls) => {
      const row = node('div', undefined, `cs-sbx-line ${cls}`);
      row.append(icon(document, iconName, 'xs'), node('span', text), node('span', undefined, 'wb-grow'), recheck);
      return row;
    };
    if (supportLoading || (!support && !supportError)) { bar.append(line('loader', t('wb.cs.sbx.support.checking'), 'cs-sbx-quiet')); return bar; }
    if (supportError) { bar.append(line('alert', t('wb.cs.sbx.support.failed'), 'cs-sbx-quiet cs-error')); return bar; }
    if (support.status === 'supported') {
      bar.append(line('check', t('wb.cs.sbx.support.ok', { path: support.executable ?? 'bwrap' }), 'cs-sbx-quiet cs-sbx-ok'));
      return bar;
    }
    if (support.status === 'unavailable') { bar.append(line('info', t('wb.cs.sbx.support.unavailable'), 'cs-sbx-quiet')); return bar; }
    const code = PROBE_CODES.includes(support.code) ? support.code : 'UNKNOWN';
    bar.classList.add('cs-sbx-alert'); bar.setAttribute('role', 'alert');
    const head = node('div', undefined, 'cs-sbx-alert-h');
    head.append(icon(document, 'alert', 'xs'), node('b', t('wb.cs.sbx.support.blocked')), node('span', undefined, 'wb-grow'), recheck);
    bar.append(head, node('p', t(`wb.cs.sbx.probe.${code}`, { code: support.exitCode ?? '—' }), 'cs-sbx-alert-why'));
    if (support.repair && code !== 'NODE_VERSION_UNSUPPORTED') bar.append(node('p', t('wb.cs.sbx.support.repair'), 'cs-sbx-alert-why'), commandBox(support.repair));
    if (code === 'UNKNOWN' && support.stderr) bar.append(node('pre', support.stderr, 'cs-sbx-cmd cs-sbx-stderr'));
    return bar;
  }

  function commandBox(text) {
    const box = node('div', undefined, 'cs-sbx-cmdbox');
    const pre = node('pre', text, 'cs-sbx-cmd');
    const copy = button(undefined, 'wb-btn cs-sbx-copy');
    copy.append(icon(document, 'copy', 'xs'), node('span', t('wb.cs.sbx.copy')));
    copy.addEventListener('click', async () => {
      const done = await copyText(text, document.defaultView);
      copy.lastChild.textContent = t(done ? 'wb.cs.sbx.copied' : 'wb.cs.sbx.copyFailed');
    });
    box.append(pre, copy);
    return box;
  }

  // ─── Isolation column ───
  /** Resolves true when the machine answered, which is also how another machine's page finds out it has the sandbox. */
  async function loadStates() {
    const at = epoch;
    const answer = await call('/api/sandbox/components');
    if (at !== epoch) return false;
    if (absent(answer)) { unavailable(); return false; }
    if (answer.ok) states = new Map((answer.body.items ?? []).map(item => [item.name, item]));
    // Only the list's isolation column shows these states; leave an open drawer (and anything typed there) as it is.
    rerender({ side: false });
    return answer.ok;
  }
  function isolationPill(state) {
    const known = ISOLATION_STATES.includes(state) ? state : 'unknown';
    const pill = node('span', undefined, `wb-pill cs-iso cs-iso-${known}`); pill.dataset.isolation = known;
    pill.append(node('span', undefined, 'wb-dot'), node('span', t(`wb.cs.sbx.state.${known}`)));
    return pill;
  }
  const isolationCell = name => {
    const cell = node('span', undefined, 'cs-isoc');
    const item = states.get(name);
    cell.append(item ? isolationPill(item.state) : node('span', '—', 'cs-none'));
    return cell;
  };

  // ─── Denied requests ───
  async function loadDenied() {
    const at = epoch;
    const answer = await call('/api/sandbox/denied');
    if (at !== epoch) return;
    if (absent(answer)) { unavailable(); return; }
    if (answer.ok) { denied = answer.body; deniedError = null; } else deniedError = errorText(answer.body);
    rerender();
  }
  const deniedCount = () => (denied ? denied.items?.length ?? 0 : null);
  const deniedTime = value => value == null ? '—' : formatZoned(value) || '—';

  async function loadNetworkErrors(cursor = null) {
    if (networkLoading) return;
    const at = epoch;
    networkLoading = true;
    networkFailed = false;
    rerender();
    const url = '/api/sandbox/network-errors';
    let answer = await call(cursor ? `${url}?cursor=${encoded(cursor)}` : url);
    if (at !== epoch) return;
    if (cursor && answer.body?.error?.code === 'invalid_cursor') {
      cursor = null;
      answer = await call(url);
      if (at !== epoch) return;
    }
    networkLoading = false;
    networkUnavailable = absent(answer);
    networkFailed = !answer.ok && !networkUnavailable;
    if (answer.ok) {
      const items = answer.body?.items ?? [];
      const merged = new Map((cursor ? networkErrors.items : []).map(item => [item.id, item]));
      for (const item of items) merged.set(item.id, item);
      networkErrors = { items: [...merged.values()], nextCursor: answer.body?.nextCursor ?? null };
    }
    rerender();
  }

  function renderNetworkErrors(section) {
    const prefix = 'wb.cs.sbx.network';
    const header = node('div', undefined, 'cs-sec-h');
    const refresh = button(undefined, 'wb-btn cs-check-btn');
    refresh.append(icon(document, 'restart', 'xs'), node('span', t('wb.cs.sbx.denied.refresh')));
    refresh.disabled = networkLoading;
    refresh.addEventListener('click', () => loadNetworkErrors());
    header.append(node('div'), node('span', undefined, 'wb-grow'), refresh);
    header.firstChild.append(node('h2', t(`${prefix}.title`)), node('p', t(`${prefix}.description`), 'cs-sum'));
    const parts = [header];
    if (networkFailed) parts.push(status(t(`${prefix}.failed`), 'cs-status cs-error'));
    if (networkErrors) {
      const list = node('div', undefined, 'cs-list cs-scroll');
      if (!networkErrors.items.length) list.append(node('p', t(`${prefix}.empty`), 'cs-empty'));
      for (const entry of networkErrors.items) {
        const row = node('div', undefined, 'cs-denied-row');
        row.dataset.networkError = entry.id;
        const main = node('div', undefined, 'cs-denied-main');
        const top = node('div', undefined, 'cs-denied-top');
        top.append(node('span', entry.component, 'wb-tag'), node('span', entry.domain, 'cs-denied-act wb-mono'));
        main.append(top, detailList(prefix, [
          ['code', entry.errorCode, 'wb-mono'],
          ['count', entry.count],
          ['firstSeen', deniedTime(entry.firstSeen)],
          ['lastSeen', deniedTime(entry.lastSeen)],
        ]));
        row.append(main);
        list.append(row);
      }
      parts.push(list);
      if (networkErrors.nextCursor) {
        const more = button(t(`${prefix}.more`), 'wb-btn cs-check-btn cs-network-more');
        more.disabled = networkLoading;
        more.addEventListener('click', async () => {
          await loadNetworkErrors(networkErrors.nextCursor);
          section.querySelector('.cs-network-more')?.focus();
        });
        parts.push(more);
      }
    } else if (networkLoading) parts.push(status(t('wb.cs.loading')));
    section.replaceChildren(...parts);
  }

  function actionText({ action, reasonCode }) {
    const notice = action === 'c4.control' && ['CROSS_CHANNEL_FORBIDDEN', 'RPC_NOT_ALLOWED'].includes(reasonCode);
    const key = notice ? 'wb.cs.sbx.deniedAction.c4.control.notice' : `wb.cs.sbx.deniedAction.${action}`;
    const text = t(key);
    return text === key ? t('wb.cs.sbx.deniedAction.other', { action }) : text;
  }

  function reasonText({ action, reasonCode, grantable }) {
    if (action === 'c4.control' && reasonCode === 'CROSS_CHANNEL_FORBIDDEN') {
      return t('wb.cs.sbx.deniedReason.CROSS_CHANNEL_FORBIDDEN.c4.control');
    }
    let key = `wb.cs.sbx.deniedReason.${reasonCode}`;
    if (reasonCode === 'PERMISSION_DENIED' && action === 'network.connect') key += '.network.connect';
    if (reasonCode === 'RPC_NOT_ALLOWED' && grantable) key += '.grantable';
    const text = t(key);
    return text === key ? t('wb.cs.sbx.deniedReason.other') : text;
  }

  function detailList(prefix, rows) {
    const list = node('dl', undefined, 'cs-sbx-details');
    for (const [label, value, cls] of rows) {
      list.append(node('dt', t(`${prefix}.${label}`)), node('dd', value ?? '—', cls));
    }
    return list;
  }

  function renderDenied(section) {
    const header = node('div', undefined, 'cs-sec-h');
    const text = node('div');
    text.append(node('h2', t('wb.cs.sbx.denied.title')));
    const summary = node('p', undefined, 'cs-sum');
    if (denied) summary.textContent = t('wb.cs.sbx.denied.summary', { n: denied.items?.length ?? 0 });
    text.append(summary);
    const refresh = button(undefined, 'wb-btn cs-check-btn');
    refresh.append(icon(document, 'restart', 'xs'), node('span', t('wb.cs.sbx.denied.refresh')));
    refresh.addEventListener('click', loadDenied);
    header.append(text, node('span', undefined, 'wb-grow'), refresh);
    const parts = [header];
    if (deniedError) parts.push(status(deniedError, 'cs-status cs-error'));
    else if (!denied) parts.push(status(t('wb.cs.loading')));
    else {
      const box = node('div', undefined, 'cs-list cs-scroll cs-denied');
      const items = denied.items ?? [];
      if (!items.length) box.append(node('p', t('wb.cs.sbx.denied.empty'), 'cs-empty'));
      for (const entry of items) box.append(deniedRow(entry));
      parts.push(box);
    }
    section.replaceChildren(...parts);
  }

  function deniedRow(entry) {
    const name = componentOf(entry.source);
    const rule = entry.grantable ? deniedGrant(entry, name) : null;
    const unavailable = rule?.field === 'control.hostedTargets' && !entry.currentHost;
    const row = node('div', undefined, 'cs-denied-row'); row.dataset.denied = entry.id;
    const main = node('div', undefined, 'cs-denied-main');
    const top = node('div', undefined, 'cs-denied-top');
    top.append(node('span', name, 'wb-tag'), node('span', actionText(entry), 'cs-denied-act'));
    const why = node('div', undefined, 'cs-denied-why');
    why.append(node('span', reasonText(entry)));
    if (!entry.grantable) why.append(node('span', t('wb.cs.sbx.denied.fixed'), 'cs-denied-fixed'));
    if (unavailable) why.append(node('span', t('wb.cs.sbx.err.hosted_target_unavailable'), 'cs-denied-unavailable'));
    const details = node('details', undefined, 'cs-denied-details');
    details.append(node('summary', t('wb.cs.sbx.denied.details')), detailList('wb.cs.sbx.denied', [
      ['action', entry.action, 'wb-mono'],
      ['target', entry.target, 'wb-mono'],
      ['code', entry.reasonCode, 'wb-mono'],
      ['firstSeen', deniedTime(entry.firstSeen)],
      ['lastSeen', deniedTime(entry.lastSeen)],
      ['count', entry.count],
    ]));
    main.append(top, why, details);
    row.append(main);
    if (entry.grantable) {
      const side = node('div', undefined, 'cs-denied-side');
      const review = button(t('wb.cs.sbx.denied.review'));
      review.disabled = !rule || unavailable;
      if (!rule) review.title = t('wb.cs.sbx.denied.noRule');
      review.addEventListener('click', () => openGrant(entry));
      side.append(review);
      row.append(side);
    }
    return row;
  }

  function capabilityDetails(action, domain, allChannels = false) {
    const control = WRITE_ACTIONS.has(action) || domain !== undefined;
    const details = node('div', undefined, 'cs-sbx-capability cs-sbx-note');
    const copy = domain === undefined ? `wb.cs.sbx.apiNote.${action}${allChannels ? '.all' : ''}` : 'wb.cs.sbx.grant.network';
    for (const key of ['allow', 'deny']) {
      const row = node('p');
      row.append(node('b', t(`wb.cs.sbx.capability.${control ? 'do' : 'see'}.${key}`)), ' ',
        t(`${copy}.${key}`, { domain }));
      details.append(row);
    }
    return details;
  }

  async function openGrant(entry) {
    const name = componentOf(entry.source);
    const grant = deniedGrant(entry, name);
    if (!entry.grantable || !grant) return;
    const network = grant.field === 'network.allowDomains';
    const hosted = grant.field === 'control.hostedTargets';
    const ownControl = grant.field === 'control.allowActions';
    const autoUpgrade = grant.field === 'autoUpgrade';
    if (hosted) {
      const at = epoch;
      const latest = await call('/api/sandbox/denied');
      if (at !== epoch) return;
      entry = latest.ok
        ? latest.body.items?.find(item => item.id === entry.id) ?? { ...entry, currentHost: null }
        : { ...entry, currentHost: null };
    }
    const channel = ownControl ? name : grant.value.scope?.channel;
    const scope = channel === '*' ? 'wb.cs.sbx.allChannels'
      : channel ? 'wb.cs.sbx.ownChannel' : 'wb.cs.sbx.grant.instanceScope';
    modal({ titleText: t('wb.cs.sbx.grant.title'), build: parts => {
      const { content, ok, result } = parts;
      ok.textContent = t('wb.cs.sbx.grant.confirm');
      let action;
      if (hosted) action = t('wb.cs.sbx.grant.hostedAction');
      else if (ownControl) action = t('wb.cs.sbx.control.enqueue');
      else if (autoUpgrade) action = t('wb.cs.sbx.field.autoUpgrade');
      else if (network) action = t('wb.cs.sbx.grant.domain', { value: grant.value });
      else action = t(`wb.cs.sbx.api.${grant.value.action}`);
      const targetScope = hosted ? grant.value : network ? t('wb.cs.sbx.grant.domainScope', { value: grant.value }) : t(scope);
      const nodes = [
        detailList('wb.cs.sbx.grant', [
          ['component', name],
          ['action', action],
          ['scope', targetScope],
          ['effectLabel', t('wb.cs.sbx.grant.effect')],
        ]),
      ];
      if (hosted) {
        nodes.push(node('p', entry.currentHost ? t('wb.cs.sbx.grant.hostedNote', { host: entry.currentHost })
          : t('wb.cs.sbx.err.hosted_target_unavailable'), 'cs-dlg-lead cs-sbx-hosted-note'));
      } else if (ownControl) {
        nodes.push(node('p', t('wb.cs.sbx.grant.ownControlNote'), 'cs-dlg-lead'));
      } else if (autoUpgrade) {
        nodes.push(node('p', t('wb.cs.sbx.autoUpgrade.rule'), 'cs-dlg-lead'));
      } else {
        nodes.push(network ? capabilityDetails(null, grant.value) : capabilityDetails(grant.value.action, undefined, channel === '*'));
      }
      let ack = null;
      if (grant.sensitive) {
        const warn = sensitiveWarning(autoUpgrade ? t('wb.cs.sbx.autoUpgrade.risk') : apiWarning(grant.value.action, name));
        ack = warn.ack;
        nodes.push(warn.box);
      }
      content.replaceChildren(...nodes);
      const sync = () => { ok.disabled = (hosted && !entry.currentHost) || (Boolean(ack) && !ack.checked); };
      ack?.addEventListener('change', sync); sync();
      ok.addEventListener('click', async () => {
        if (ok.disabled) return;
        ok.disabled = true; ok.setAttribute('aria-busy', 'true');
        if (ack) ack.disabled = true;
        const answer = await post(`/api/sandbox/denied/${encoded(entry.id)}/grant`,
          autoUpgrade ? { acknowledged: ack.checked } : {});
        ok.removeAttribute('aria-busy');
        if (ack) ack.disabled = false;
        if (answer.ok) { closeDialog(); await Promise.all([loadDenied(), loadStates()]); if (current?.name === componentOf(entry.source)) openComponent(current.name, { keepNotice: true }); return; }
        result.hidden = false; result.className = 'cs-dlg-result cs-error';
        result.replaceChildren(node('span', errorText(answer.body)));
        const failure = reloadFailure(answer.body);
        if (failure && current?.name === componentOf(entry.source)) { current.failure = failure; renderSide(); }
        sync();
        if (failure) ok.disabled = true;
        if (failure) loadDenied();
      });
    } });
  }

  function sensitiveWarning(text) {
    const box = node('div', undefined, 'cs-purge cs-sbx-warn');
    const line = node('div', undefined, 'cs-purge-warn');
    line.append(icon(document, 'alert', 'xs'), node('span', text));
    const label = node('label', undefined, 'cs-check');
    const ack = node('input'); ack.type = 'checkbox';
    label.append(ack, node('span', t('wb.cs.sbx.sensitive.ack')));
    box.append(line, label);
    return { box, ack };
  }

  function confirmSensitive(title, text) {
    return new Promise(resolve => {
      let answered = false;
      const done = value => { if (!answered) { answered = true; resolve(value); } };
      const dlg = modal({ titleText: title, build: ({ content, ok }) => {
        ok.textContent = t('wb.cs.sbx.sensitive.confirm');
        const warn = sensitiveWarning(text);
        content.replaceChildren(warn.box);
        warn.ack.addEventListener('change', () => { ok.disabled = !warn.ack.checked; });
        ok.addEventListener('click', () => { done(true); closeDialog(); });
      } });
      const close = dlg.close;
      dlg.close = () => { close(); done(false); };
    });
  }

  // ─── Drawer profile section ───
  const apiLabel = grant => {
    const base = t(`wb.cs.sbx.api.${grant.action}`);
    return grant.scope?.channel ? `${base} · ${grant.scope.channel}` : base;
  };
  const apiWarning = (action, name, allChannels = false) =>
    t(`wb.cs.sbx.sensitive.${action}${allChannels ? '.all' : ''}`, { name });

  async function openComponent(name, { keepNotice = false } = {}) {
    const notice = keepNotice && current?.name === name ? current.notice : null;
    const proxyWarning = keepNotice && current?.name === name ? current.proxyWarning : null;
    const failure = current?.name === name ? current.failure : null;
    stopWatch();
    current = { name, detail: null, error: null, draft: null, failure, notice, proxyWarning, busy: false, watched: false,
      reread: false };
    renderSide();
    const at = epoch;
    const answer = await call(`/api/sandbox/components/${encoded(name)}`);
    if (at !== epoch || current?.name !== name) return;
    if (answer.ok) {
      current.detail = answer.body; current.draft = structuredClone(savedOrDefault());
    } else current.error = errorText(answer.body);
    renderSide();
    watchSwitch();
  }
  function closeComponent() { stopWatch(); current = null; }

  // ─── Host to Sandbox switch, run by Core on the machine ───
  const switchView = () => operationView(current?.detail?.operation);
  const switchActive = () => Boolean(switchView()?.active);
  function stopWatch() { clearTimeout(switchTimer); switchTimer = null; watchToken += 1; }
  // While the switch runs, reads the detail every SWITCH_POLL_MS. There is no time limit: Core reports a switch whose
  // process is gone as recovering or interrupted, so the record always ends. A finished switch changed the profile,
  // so the draft restarts from the saved one. A switch Core reported as already over is read until a read succeeds
  // (`reread`): the detail still holds the profile from before the switch.
  function watchSwitch() {
    stopWatch();
    if (!switchActive() && !current.reread) return;
    current.watched = true;
    const name = current.name, at = epoch, token = watchToken;
    switchTimer = setTimeout(() => { switchTimer = null; readSwitch(name, at, token); }, SWITCH_POLL_MS);
  }
  async function readSwitch(name, at, token) {
    const answer = await call(`/api/sandbox/components/${encoded(name)}`);
    if (at !== epoch || token !== watchToken || current?.name !== name) return;
    if (answer.ok) {
      current.detail = answer.body; current.reread = false;
      const ended = !switchActive();
      if (ended) { current.draft = structuredClone(savedOrDefault()); loadStates(); }
      renderSide();
      if (ended) processChanged(name);
    }
    watchSwitch();
  }
  function operationLine(view) {
    const failed = FAILED_RESULTS.has(view.key);
    const parts = [t(`wb.cs.sbx.op.${view.key}`, { name: current.name })];
    if (SWITCH_FAILURES.includes(view.failure)) parts.push(t(`wb.cs.sbx.op.why.${view.failure}`));
    else if (SWITCH_REASONS.includes(view.failure)) parts.push(switchReasonText(view.failure));
    else if (view.failure && view.failure !== 'sandbox_switch_failed') parts.push(t('wb.cs.sbx.op.code', { code: view.failure }));
    // A Chinese sentence ends in full-width punctuation that already carries its own space; English needs one.
    let text = parts.reduce((joined, part) => (/[。！？）]$/.test(joined) ? joined + part : `${joined} ${part}`));
    // The finish time is not a sentence: it always stands apart, so 「。」 is not followed directly by 「·」.
    const time = view.at ? formatZoned(view.at) : '';
    if (time) text += ` ${t('wb.cs.sbx.op.at', { time })}`;
    const line = status(text, failed ? 'cs-status cs-error' : 'cs-status cs-sbx-notice');
    line.dataset.switchOp = view.key;
    if (view.active) line.setAttribute('aria-busy', 'true');
    return line;
  }

  // A component without a profile is edited from the default one; saving writes it as an unassigned profile.
  const savedOrDefault = () => current.detail.profile ?? current.detail.preview.profile;
  const dirty = () => Boolean(current?.draft && current.detail) &&
    Object.values(profileChanges(savedOrDefault(), current.draft)).some(list => list.length);
  // Grants a host component holds whatever the profile says; none once it is assigned to the sandbox.
  const hostDefaults = () => (current.detail.profile?.enabled ? [] : current.detail.hostDefaults ?? []);

  function drawerBanner() {
    if (!current?.failure) return null;
    const banner = node('div', undefined, 'cs-sbx-banner'); banner.setAttribute('role', 'alert');
    banner.dataset.reason = current.failure.reason;
    const head = node('div', undefined, 'cs-sbx-banner-h');
    head.append(icon(document, 'alert', 'xs'), node('b', t(`wb.cs.sbx.banner.${current.failure.reason}`)));
    banner.append(head, node('p', t(`wb.cs.sbx.bannerWhy.${current.failure.reason}`), 'cs-sbx-banner-why'));
    if (current.failure.message) banner.append(node('p', current.failure.message, 'wb-mono cs-sbx-banner-why'));
    const acts = node('div', undefined, 'cs-sbx-banner-acts');
    const retry = button(t('wb.cs.sbx.banner.retry'));
    const restart = button(t('wb.cs.sbx.banner.restartGateway'), 'wb-btn wb-btn-danger');
    retry.addEventListener('click', async () => {
      retry.disabled = true; retry.setAttribute('aria-busy', 'true');
      const name = current.name, at = epoch;
      const answer = await post('/api/sandbox/reload', { source: `component:${name}` });
      if (at !== epoch || current?.name !== name) return;
      if (answer.ok) { current.failure = null; current.notice = 'reloaded'; } else current.failure = reloadFailure(answer.body) ?? current.failure;
      renderSide(); loadStates(); loadDenied();
    });
    restart.addEventListener('click', openGatewayRestart);
    acts.append(retry, restart);
    banner.append(acts);
    return banner;
  }

  function openGatewayRestart() {
    modal({ titleText: t('wb.cs.sbx.gateway.title'), danger: true, build: ({ content, ok, result }) => {
      ok.textContent = t('wb.cs.sbx.gateway.confirm'); ok.disabled = false;
      const warn = node('div', undefined, 'cs-purge');
      const line = node('div', undefined, 'cs-purge-warn');
      line.append(icon(document, 'alert', 'xs'), node('span', t('wb.cs.sbx.gateway.warn')));
      warn.append(line);
      content.replaceChildren(node('p', t('wb.cs.sbx.gateway.lead'), 'cs-dlg-lead'), warn);
      ok.addEventListener('click', async () => {
        ok.disabled = true; ok.setAttribute('aria-busy', 'true');
        const answer = await post('/api/sandbox/gateway/restart', {});
        ok.removeAttribute('aria-busy');
        if (answer.ok) {
          closeDialog();
          if (current) { current.failure = null; current.notice = 'gatewayRestarted'; renderSide(); }
          loadStates(); loadDenied();
          return;
        }
        result.hidden = false; result.className = 'cs-dlg-result cs-error';
        result.replaceChildren(node('span', errorText(answer.body)));
        ok.disabled = false;
      });
    } });
  }

  // Save a profile and report what happened: in force now, waiting for a restart, or not confirmed by the gateway.
  async function saveProfile(profile) {
    const view = current, name = view.name;
    const endpoint = `/api/sandbox/components/${encoded(name)}`;
    current.busy = true; renderSide();
    const answer = await put(endpoint,
      { ...profile, dashboardApi: canonicalGrants(profile.dashboardApi) });
    if (current !== view) return { ...answer, stale: true };
    const detail = await call(endpoint);
    if (current !== view) return { ...answer, stale: true };
    current.busy = false;
    current.publicWebError = answer.body?.error?.field === 'publicWeb.routes' ? errorText(answer.body) : null;
    current.proxyWarning = answer.body?.proxyWarning ?? (profile.enabled ? current.proxyWarning : null);
    current.publicWebNotice = answer.body?.caddy?.error ?? answer.body?.caddy?.notice;
    const failure = reloadFailure(answer.body);
    if (answer.ok || failure) {
      current.detail = { ...current.detail, profile: answer.body.profile, isolation: answer.body.isolation ?? current.detail.isolation,
        hostDefaults: answer.body.hostDefaults ?? null };
      current.draft = structuredClone(answer.body.profile);
      current.failure = failure;
      current.notice = failure ? null : answer.body.effect === 'restart_required' ? 'savedRestart' : 'savedNow';
    } else current.notice = current.publicWebError ? null : { error: errorText(answer.body) };
    if (detail.ok) {
      current.detail = detail.body;
      if (answer.ok || failure || answer.status === 0 || answer.status >= 500) {
        current.draft = structuredClone(savedOrDefault());
      }
    }
    renderSide(); loadStates();
    return { ...answer, failure };
  }

  async function restartComponent() {
    const name = current.name, at = epoch;
    current.busy = true; renderSide();
    const answer = await post(`/api/sandbox/components/${encoded(name)}/restart`, {});
    if (at !== epoch) return answer;
    // Even a failed restart may have deleted the old process, and the owner may have opened another component meanwhile.
    processChanged(name);
    if (current?.name !== name) return answer;
    current.busy = false;
    if (answer.ok) { current.detail = { ...current.detail, isolation: answer.body.isolation ?? current.detail.isolation }; current.notice = 'restarted'; }
    else current.notice = { error: errorText(answer.body) };
    renderSide(); loadStates();
    return answer;
  }

  // One acknowledgement per distinct warning, shown while a pick carrying it is checked; OK waits for every shown one.
  // Appends the warning boxes to `nodes` and returns `lock(on)`: while locked (a request is pending) every pick,
  // acknowledgement and OK stay disabled; unlocking re-applies the rule.
  function gateOnAcks(picks, nodes, ok) {
    const warnings = new Map(picks.filter(item => item.warning).map(item => [item.warning, null]));
    let locked = false;
    const sync = () => {
      for (const [message, warn] of warnings) {
        warn.box.hidden = !picks.some(item => item.warning === message && item.box.checked);
        if (warn.box.hidden) warn.ack.checked = false;
      }
      ok.disabled = locked || [...warnings.values()].some(warn => !warn.box.hidden && !warn.ack.checked);
    };
    const lock = on => {
      locked = on;
      for (const item of picks) item.box.disabled = on;
      for (const warn of warnings.values()) warn.ack.disabled = on;
      sync();
    };
    for (const message of warnings.keys()) {
      const warn = sensitiveWarning(message);
      warnings.set(message, warn);
      nodes.push(warn.box);
      warn.ack.addEventListener('change', sync);
    }
    for (const item of picks) item.box.addEventListener('change', sync);
    sync();
    return lock;
  }

  // The switch preview's scheduled tasks: the ones the component declares, which keep running and move into the sandbox
  // with it, and the owner's tasks that run its code directly on the host, which the switch pauses if they are pending.
  function switchSchedules(name, { schedules = [], legacySchedules = [] }) {
    const nodes = [];
    const row = (list, iconName, ...parts) => {
      const li = node('li');
      const body = node('span');
      body.append(...parts);
      li.append(icon(document, iconName, 'xs'), body);
      list.append(li);
      return li;
    };
    if (schedules.length) {
      const list = node('ul', undefined, 'cs-will');
      for (const { id, cron, every, run, args = [], timeout } of schedules) {
        const when = cron != null ? t('wb.cs.sbx.switch.cron', { cron }) : t('wb.cs.sbx.switch.every', { every });
        const li = row(list, 'clock', node('span', [when, timeout ? t('wb.cs.sbx.switch.timeout', { timeout }) : null]
          .filter(Boolean).join(' · ') + ' '), node('span', [run, ...args].join(' '), 'wb-mono'));
        li.dataset.switchSchedule = id;
      }
      nodes.push(node('h4', t('wb.cs.sbx.switch.schedules')), node('p', t('wb.cs.sbx.switch.schedulesLead'), 'cs-dlg-lead'), list);
    }
    if (legacySchedules.length) {
      const list = node('ul', undefined, 'cs-will');
      for (const task of legacySchedules) {
        const title = node('span', task.name + ' ');
        // A running task blocks the switch. Once it returns to pending, Core pauses it using the existing approval
        // as long as the reviewed task details still match.
        if (!['pending', 'running'].includes(task.status)) title.append(node('span', t('wb.cs.sbx.switch.notPaused'), 'wb-tag'));
        const li = row(list, 'pause', title, node('div', task.command, 'wb-mono'));
        li.dataset.switchLegacyTask = task.id;
      }
      nodes.push(node('h4', t('wb.cs.sbx.switch.legacy')), node('p', t('wb.cs.sbx.switch.legacyLead', { name }), 'cs-dlg-lead'), list);
    }
    return nodes;
  }

  // Lists what the switch would grant, all checked. Confirming sends every listed item and the unchecked ones; Core
  // refuses the request if the list changed, otherwise starts the switch on the machine and answers at once. The
  // drawer then follows the switch (see watchSwitch).
  function openSwitch() {
    const { name, detail } = current;
    const base = detail.profile ?? detail.preview.profile;
    const items = detail.switch.items ?? [];
    const dialog = modal({ titleText: t('wb.cs.sbx.assign.title', { name }), build: ({ content, ok, result }) => {
      ok.textContent = t('wb.cs.sbx.switch.confirm'); ok.disabled = false;
      const nodes = [node('p', t('wb.cs.sbx.switch.lead', { name }), 'cs-dlg-lead'), node('h4', t('wb.cs.sbx.assign.default'))];
      if (detail.switch.notice === 'NO_SANDBOX_SECTION') nodes.push(node('div', t('wb.cs.sbx.switch.notice.NO_SANDBOX_SECTION'), 'cs-warn cs-sbx-proxy'));
      if (detail.switch.systemPackages != null) {
        const packages = detail.switch.systemPackages;
        const value = ['apt', 'pip'].flatMap(kind => Array.isArray(packages?.[kind]) && packages[kind].length ? [`${kind}: ${packages[kind].join(', ')}`] : []).join('; ');
        nodes.push(node('div', value ? t('wb.cs.sbx.switch.notice.SYSTEM_PACKAGES_DECLARED', { value }) : t('wb.cs.sbx.switch.notice.SYSTEM_PACKAGES_EMPTY'), 'cs-warn cs-sbx-proxy'));
      }
      const defaults = node('ul', undefined, 'cs-will');
      const allowed = text => { const li = node('li'); li.append(icon(document, 'check', 'xs'), node('span', text)); defaults.append(li); };
      allowed(apiLabel({ action: 'instance.read' }));
      if (base.messaging.outboundChannels.includes(name)) allowed(t('wb.cs.sbx.assign.send', { value: name }));
      nodes.push(defaults, node('h4', t('wb.cs.sbx.assign.requested')));
      nodes.push(node('p', t(items.length ? 'wb.cs.sbx.switch.requestedLead' : 'wb.cs.sbx.assign.none'), 'cs-dlg-lead'));
      const picks = items.map(item => {
        const label = item.kind === 'env' ? t('wb.cs.sbx.assign.env', { value: item.value })
          : item.kind === 'domain' ? (item.wildcard ? t('wb.cs.sbx.assign.allPublicDomains') : t('wb.cs.sbx.assign.domain', { value: item.value }))
          : item.kind === 'route' ? t('wb.cs.sbx.assign.publicWeb', { value: item.value })
          : item.kind === 'dashboard' ? apiLabel(item.value) : item.id;
        const warning = item.sensitive && item.kind === 'dashboard'
          ? apiWarning(item.value.action, name, item.value.scope?.channel === '*') : null;
        const row = node('label', undefined, 'cs-check cs-sbx-pick'); row.dataset.switchItem = item.id;
        const box = node('input'); box.type = 'checkbox'; box.checked = true;
        row.append(box, node('span', label));
        if (warning) row.append(node('span', t('wb.cs.sbx.sensitiveTag'), 'wb-tag cs-sbx-hot'));
        nodes.push(row);
        return { id: item.id, box, warning };
      });
      const lock = gateOnAcks(picks, nodes, ok);
      nodes.push(...switchSchedules(name, detail.switch));
      nodes.push(node('p', t('wb.cs.sbx.switch.home', { name }), 'cs-dlg-lead'));
      // Core's upstream proxy warning, shown before the owner confirms so the proxy can be fixed first.
      const proxyWarning = detail.switch.proxyWarning;
      if (proxyWarning) {
        // A div, not a status <p>: the modal's own `p` rule would restyle it as plain body text.
        const warn = node('div', t('wb.cs.sbx.switch.proxyWarning', { detail: proxyWarning }), 'cs-warn cs-sbx-proxy');
        warn.dataset.switchProxyWarning = '';
        nodes.push(warn);
      }
      content.replaceChildren(...nodes);
      ok.addEventListener('click', async () => {
        if (ok.disabled) return;
        lock(true); ok.setAttribute('aria-busy', 'true');
        const decline = picks.filter(item => !item.box.checked).map(item => item.id);
        const at = epoch;
        // Core refuses the switch when the scheduled tasks listed here changed after this preview.
        const answer = await post(`/api/sandbox/components/${encoded(name)}/switch`,
          { items: picks.map(item => item.id), decline, tasksDigest: detail.switch.tasksDigest });
        ok.removeAttribute('aria-busy');
        if (!answer.ok) {
          result.hidden = false; result.className = 'cs-dlg-result cs-error';
          result.replaceChildren(node('span', errorText(answer.body)));
          lock(false);
          const error = answer.body?.error;
          if (STALE_SWITCH_PREVIEW.has(typeof error === 'object' ? error?.code : error)) refreshSwitchPreview(name, at);
          return;
        }
        // Only this dialog: the owner may have closed it while the request was pending and opened another one.
        closeDialog(dialog);
        // The switch runs on the machine either way; a drawer opened since then reads it from the detail.
        if (at !== epoch || current?.name !== name || !current.detail) return;
        current.detail = { ...current.detail, operation: answer.body?.operation ?? null };
        current.notice = null;
        if (switchActive()) { renderSide(); watchSwitch(); return; }
        // Core can answer with the switch already over (or its record already gone). The profile changed with it, so
        // read the detail now; this drawer started the switch, so it shows the result.
        stopWatch();
        current.watched = true; current.reread = true;
        renderSide();
        readSwitch(name, epoch, watchToken);
      });
    } });
  }

  // After Core refused a preview that changed, reads it again so the next dialog shows and sends the current one. Only
  // the preview is replaced: the owner's unsaved edits in the drawer stay.
  async function refreshSwitchPreview(name, at) {
    const answer = await call(`/api/sandbox/components/${encoded(name)}`);
    if (at !== epoch || current?.name !== name || !current.detail || !answer.ok) return;
    current.detail = { ...current.detail, switch: answer.body?.switch ?? null };
    renderSide();
  }

  function openUnassign() {
    const { name } = current;
    const dataDir = current.dataDir ?? null;
    modal({ titleText: t('wb.cs.sbx.unassign.title', { name }), danger: true, build: ({ content, ok, result }) => {
      ok.textContent = t('wb.cs.sbx.unassign.confirm'); ok.disabled = false;
      const keep = node('div', undefined, 'cs-keep');
      const keepText = node('span', t('wb.cs.sbx.unassign.keep') + ' ');
      if (dataDir) keepText.append(node('span', dataDir, 'wb-mono'));
      keepText.append(t('wb.cs.sbx.unassign.keepAfter'));
      keep.append(icon(document, 'check', 'xs'), keepText);
      content.replaceChildren(node('p', t('wb.cs.sbx.unassign.lead', { name }), 'cs-dlg-lead'), keep,
        node('p', t('wb.cs.sbx.unassign.denied'), 'cs-dlg-lead'));
      ok.addEventListener('click', async () => {
        const changingAssignment = current.detail.profile?.enabled === true;
        ok.disabled = true; ok.setAttribute('aria-busy', 'true');
        const profile = structuredClone(current.detail.profile);
        profile.enabled = false;
        const saved = await saveProfile(profile);
        if (saved.stale) return;
        ok.removeAttribute('aria-busy');
        if (!saved.ok) {
          result.hidden = false; result.className = 'cs-dlg-result cs-error';
          result.replaceChildren(node('span', errorText(saved.body)));
          ok.disabled = Boolean(saved.failure);
          return;
        }
        closeDialog();
        if (changingAssignment && saved.body?.isolation?.state === 'pending_restart') await restartComponent();
        loadDenied();
      });
    } });
  }

  // Editable list of strings with add and remove.
  function chipList({ label, values, placeholder, valid, onAdd, onRemove, mono = true, readOnly = false, invalidKey = 'wb.cs.sbx.invalid' }) {
    const wrap = node('div', undefined, 'cs-sbx-field');
    wrap.append(node('div', label, 'cs-sbx-label'));
    const chips = node('div', undefined, 'cs-sbx-chips');
    if (!values.length) chips.append(node('span', t('wb.cs.none'), 'cs-none'));
    for (const value of values) {
      const chip = node('span', undefined, 'cs-sbx-chip');
      chip.append(node('span', value, mono ? 'wb-mono' : ''));
      if (!readOnly) {
        const x = button(undefined, 'wb-icon-btn cs-sbx-chip-x'); x.append(icon(document, 'x', 'xs'));
        x.setAttribute('aria-label', t('wb.cs.sbx.remove', { value }));
        x.disabled = current.busy;
        x.addEventListener('click', () => onRemove(value));
        chip.append(x);
      }
      chips.append(chip);
    }
    wrap.append(chips);
    if (readOnly || !onAdd) return wrap;
    const row = node('div', undefined, 'cs-sbx-add');
    const input = node('input', undefined, 'wb-input cs-input'); input.placeholder = placeholder;
    input.autocomplete = 'off'; input.spellcheck = false; input.setAttribute('autocapitalize', 'off');
    input.setAttribute('aria-label', `${label} · ${placeholder}`);
    const add = button(undefined, 'wb-btn'); add.append(icon(document, 'plus', 'xs'), node('span', t('wb.cs.sbx.add')));
    const error = node('p', '', 'cs-status cs-error cs-sbx-inline'); error.hidden = true;
    const submit = async () => {
      const value = input.value.trim();
      if (!value) return;
      if (!valid(value)) { error.textContent = t(invalidKey); error.hidden = false; return; }
      if (values.includes(value)) { input.value = ''; return; }
      if (await onAdd(value) !== false) input.value = '';
    };
    add.addEventListener('click', submit);
    input.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); submit(); } });
    input.addEventListener('input', () => { error.hidden = true; });
    row.append(input, add);
    wrap.append(row, error);
    return wrap;
  }

  function toggle(label, checked, onChange, note = null) {
    const wrap = node('label', undefined, 'cs-check cs-sbx-toggle');
    const box = node('input'); box.type = 'checkbox'; box.checked = checked; box.disabled = current.busy;
    box.addEventListener('change', () => onChange(box.checked));
    wrap.append(box, node('span', label));
    if (!note) return wrap;
    const field = node('div', undefined, 'cs-sbx-field');
    field.append(wrap, note);
    return field;
  }

  function accessPresets(draft, grants, onHost) {
    const { name } = current;
    const controls = node('div', undefined, 'cs-sbx-acts');
    for (const id of ['readOnly', 'all']) {
      const title = t(`wb.cs.sbx.preset.${id}`);
      const select = button(title);
      const additions = Object.values(DASHBOARD_API_TIERS).flat().filter(entry =>
        !entry.highSensitive && (id === 'all' || READ_PRESET.has(entry.action)) &&
        !onHost.some(item => item.action === entry.action) &&
        !grants.some(item => item.action === entry.action && (!entry.scoped || item.scope?.channel === '*')));
      select.disabled = current.busy || !additions.length;
      select.dataset.preset = id;
      select.dataset.grantControl = id;
      select.addEventListener('click', async () => {
        const sensitive = additions.filter(entry => entry.sensitive);
        if (sensitive.length) {
          const details = sensitive.map(entry => apiWarning(entry.action, name, entry.scoped));
          if (!await confirmSensitive(t('wb.cs.sbx.sensitive.apiTitle', { name: title }), details.join('\n\n'))) return;
        }
        if (current?.draft !== draft || current.busy) return;
        const extra = additions.map(({ action, scoped }) => scoped ? { action, scope: { channel: '*' } } : { action });
        draft.dashboardApi = canonicalGrants([...grants, ...extra]);
        renderSide();
      });
      controls.append(select);
    }
    return controls;
  }

  // The approved inference quota is saved on the infer.use grant; without one the Core default applies. The component's
  // own request comes from its SKILL.md and only takes effect once the owner approves it here or with the CLI.
  function inferQuota(draft, grants) {
    const { effective, source } = inferQuotaStatus(grants, []);
    const requested = current.detail.inferQuota?.requested ?? null;
    const wrap = node('div', undefined, 'cs-sbx-quota');
    wrap.dataset.quotaSource = source;
    wrap.append(node('p', t(`wb.cs.sbx.quota.${source}`, effective), 'cs-sbx-note'));
    if (requested) wrap.append(node('p', t('wb.cs.sbx.quota.requested', requested), 'cs-sbx-note'));
    const apply = quota => {
      if (current?.draft !== draft || current.busy) return;
      draft.dashboardApi = draft.dashboardApi.filter(item => item.action !== 'infer.use');
      draft.dashboardApi.push(quota ? { action: 'infer.use', quota: { ...quota } } : { action: 'infer.use' });
      renderSide();
    };
    const actions = [];
    if (inferQuotaAbove(requested, effective)) actions.push(['approve', () => apply(requested)]);
    if (source === 'approved') actions.push(['restore', () => apply(null)]);
    if (actions.length) {
      const controls = node('div', undefined, 'cs-sbx-acts');
      for (const [id, run] of actions) {
        const control = button(t(`wb.cs.sbx.quota.${id}`));
        control.dataset.quotaControl = id;
        control.disabled = current.busy;
        control.addEventListener('click', run);
        controls.append(control);
      }
      wrap.append(controls);
    }
    return wrap;
  }

  function apiTiers(draft) {
    const { name } = current;
    const wrap = node('div', undefined, 'cs-sbx-field cs-sbx-api');
    wrap.append(node('div', t('wb.cs.sbx.field.dashboardApi'), 'cs-sbx-label'));
    const grants = canonicalGrants(draft.dashboardApi);
    const last = Date.parse(current.detail.lastUsedAt ?? '');
    const time = Number.isFinite(last) ? formatZoned(new Date(last), undefined, {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }) : t('wb.cs.sbx.noRecord');
    const onHost = hostDefaults();
    wrap.append(node('p', t('wb.cs.sbx.lastUsed', { time }), 'cs-sbx-note'),
      accessPresets(draft, grants, onHost), node('p', t('wb.cs.sbx.preset.note'), 'cs-sbx-note'));
    if (!draft.enabled) wrap.append(node('p', t('wb.cs.sbx.localRisk'), 'cs-sbx-note cs-sbx-risk'));
    if (onHost.length) wrap.append(node('p', t('wb.cs.sbx.hostDefault.note'), 'cs-sbx-note'));
    for (const tier of [1, 2]) {
      const block = node('div', undefined, `cs-sbx-tier cs-sbx-tier${tier}`);
      block.append(node('div', t(`wb.cs.sbx.tier.${tier}`), 'cs-sbx-tier-h'));
      for (const entry of DASHBOARD_API_TIERS[tier]) {
        const matches = item => item.action === entry.action;
        const grant = grants.find(matches);
        const allChannels = grant?.scope?.channel === '*';
        // In force on the host whatever the profile says, ticked or not: shown as on and not editable until the
        // component is in the sandbox, since unticking it would not take it away on the host.
        const fixed = onHost.some(matches);
        const row = node('div', undefined, 'cs-sbx-api-row');
        row.dataset.action = entry.action;
        const label = node('label', undefined, 'cs-check');
        const box = node('input'); box.type = 'checkbox'; box.checked = Boolean(grant) || fixed; box.disabled = current.busy || fixed;
        box.dataset.grantControl = entry.action;
        label.append(box, node('span', t(`wb.cs.sbx.api.${entry.action}`)));
        row.append(label);
        if (fixed) row.dataset.hostDefault = 'true';
        if (fixed) row.append(node('span', t('wb.cs.sbx.hostDefault.tag'), 'wb-tag'));
        if (entry.sensitive) row.append(node('span', t(entry.highSensitive ? 'wb.cs.sbx.highTag' :
          'wb.cs.sbx.sensitiveTag'), 'wb-tag cs-sbx-hot'));
        async function change(checked, channel) {
          if (fixed || current?.draft !== draft || current.busy) return;
          const expanding = checked && (!grant || (!allChannels && channel === '*'));
          if (expanding && entry.sensitive) {
            const title = t('wb.cs.sbx.sensitive.apiTitle', { name: t(`wb.cs.sbx.api.${entry.action}`) });
            if (!await confirmSensitive(title, apiWarning(entry.action, name, channel === '*'))) {
              box.checked = Boolean(grant); return;
            }
          }
          if (current?.draft !== draft || current.busy) return;
          draft.dashboardApi = draft.dashboardApi.filter(item => !matches(item));
          if (checked) draft.dashboardApi.push(entry.scoped ? { action: entry.action, scope: { channel } } : { action: entry.action });
          renderSide();
        }
        box.addEventListener('change', () => change(box.checked, name));
        if (entry.scoped) {
          const scope = node('div', undefined, 'wb-seg cs-sbx-scope');
          scope.setAttribute('role', 'group');
          scope.setAttribute('aria-label', t(`wb.cs.sbx.api.${entry.action}`));
          for (const channel of [name, '*']) {
            const option = button(t(channel === '*' ? 'wb.cs.sbx.allChannels' : 'wb.cs.sbx.ownChannel'), '');
            option.dataset.channel = channel;
            option.dataset.grantControl = entry.action + (channel === '*' ? '-all' : '-own');
            option.setAttribute('aria-pressed', String(grant?.scope?.channel === channel));
            option.disabled = current.busy || fixed;
            option.addEventListener('click', () => change(true, channel));
            scope.append(option);
          }
          row.append(scope);
        }
        row.append(capabilityDetails(entry.action, undefined, allChannels));
        if (entry.quota && (grant || fixed)) row.append(inferQuota(draft, grants));
        block.append(row);
      }
      wrap.append(block);
    }
    const forbidden = node('div', undefined, 'cs-sbx-tier cs-sbx-tier3');
    forbidden.append(node('div', t('wb.cs.sbx.tier.3'), 'cs-sbx-tier-h'));
    const list = node('div', undefined, 'cs-sbx-chips');
    for (const pathText of DASHBOARD_API_FORBIDDEN) {
      const chip = node('span', undefined, 'cs-sbx-chip cs-sbx-chip-off');
      chip.append(icon(document, 'lock', 'xs'), node('span', pathText, 'wb-mono'));
      list.append(chip);
    }
    forbidden.append(list, node('p', t('wb.cs.sbx.tier.3note'), 'cs-sbx-note'));
    wrap.append(forbidden);
    return wrap;
  }

  function stringList(draft, pathKeys, options) {
    const [group, key] = pathKeys;
    return chipList({
      ...options,
      values: draft[group][key],
      onAdd: async value => {
        if (options.confirm && !(await options.confirm(value))) return false;
        draft[group][key] = [...draft[group][key], value]; renderSide(); return true;
      },
      onRemove: value => { draft[group][key] = draft[group][key].filter(item => item !== value); renderSide(); },
    });
  }

  function profileEditor(draft, paths) {
    const confirmMount = async value => (!isSensitiveMount(value, paths) ||
      confirmSensitive(t('wb.cs.sbx.sensitive.mountTitle'), t('wb.cs.sbx.sensitive.mount', { path: value })));
    const channel = node('div', undefined, 'cs-sbx-group'); channel.dataset.sbxGroup = 'channel';
    const channelHead = node('div', undefined, 'cs-sbx-group-h');
    channelHead.append(node('b', t('wb.cs.sbx.group.channel')), node('span', t('wb.cs.sbx.group.channelNote'), 'cs-sbx-group-note'));
    const messaging = node('div', undefined, 'cs-sbx-field');
    messaging.append(node('div', t('wb.cs.sbx.field.channels'), 'cs-sbx-label'),
      node('p', t(draft.messaging.outboundChannels.includes(current.name) ? 'wb.cs.sbx.messaging.allowed' :
        'wb.cs.sbx.messaging.disabled', { name: current.name }), 'cs-sbx-note'));
    const control = node('div', undefined, 'cs-sbx-field');
    control.append(node('div', t('wb.cs.sbx.field.control'), 'cs-sbx-label'),
      toggle(t('wb.cs.sbx.control.enqueue'), draft.control.allowActions.includes('enqueue'), checked => {
        draft.control.allowActions = draft.control.allowActions.filter(action => action !== 'enqueue');
        if (checked) draft.control.allowActions.push('enqueue');
        renderSide();
      }), node('p', t('wb.cs.sbx.control.enqueueNote'), 'cs-sbx-note'));
    control.append(chipList({
      label: t('wb.cs.sbx.control.hostedTargets'),
      values: draft.control.hostedTargets ?? [],
      onRemove: value => {
        const targets = draft.control.hostedTargets.filter(item => item !== value);
        if (targets.length) draft.control.hostedTargets = targets;
        else delete draft.control.hostedTargets;
        renderSide();
      },
    }));
    channel.append(channelHead,
      stringList(draft, ['network', 'allowDomains'], { label: t('wb.cs.sbx.field.domains'), placeholder: 'api.example.com', valid: validDomain }),
      proxyResolveToggle(draft),
      apiTiers(draft),
      messaging, control,
      toggle(t('wb.cs.sbx.field.autoUpgrade'), draft.autoUpgrade === true, value => { draft.autoUpgrade = value; renderSide(); },
        autoUpgradeNote()));
    const boundary = node('div', undefined, 'cs-sbx-group'); boundary.dataset.sbxGroup = 'boundary';
    const boundaryHead = node('div', undefined, 'cs-sbx-group-h');
    boundaryHead.append(node('b', t('wb.cs.sbx.group.boundary')), node('span', t('wb.cs.sbx.group.boundaryNote'), 'cs-sbx-group-note'));
    boundary.append(boundaryHead,
      stringList(draft, ['mount', 'extraReadOnly'], { label: t('wb.cs.sbx.field.readOnly'), placeholder: '/srv/data', valid: isNormalizedPath, confirm: confirmMount, invalidKey: 'wb.cs.sbx.invalidPath' }),
      stringList(draft, ['mount', 'extraReadWrite'], { label: t('wb.cs.sbx.field.readWrite'), placeholder: '/srv/cache', valid: isNormalizedPath, confirm: confirmMount, invalidKey: 'wb.cs.sbx.invalidPath' }),
      toggle(t('wb.cs.sbx.field.persistentHome'), draft.mount.persistentHome, value => { draft.mount.persistentHome = value; renderSide(); }),
      stringList(draft, ['env', 'allowNames'], { label: t('wb.cs.sbx.field.env'), placeholder: 'API_TOKEN', valid: validEnvName }),
      toggle(t('wb.cs.sbx.field.publicWeb'), draft.publicWeb.enabled, value => { draft.publicWeb.enabled = value; current.publicWebError = null; renderSide(); }),
      ...(draft.publicWeb.enabled ? [stringList(draft, ['publicWeb', 'routes'], { label: t('wb.cs.sbx.field.routes'), placeholder: '/' + current.name, valid: value => value === '/' || isNormalizedPath(value), invalidKey: 'wb.cs.sbx.invalidPath' })] : []),
      ...(current.publicWebError || current.publicWebNotice ? [status(current.publicWebError || current.publicWebNotice, 'cs-sbx-note cs-error')] : []),
      chipList({ label: t('wb.cs.sbx.field.hooks'), values: draft.hooks.approved, readOnly: true, valid: () => false }));
    return [channel, boundary];
  }

  // Optional profile field: written only while on, so a profile with it off stays readable by an older Core.
  function proxyResolveToggle(draft) {
    const note = node('div', undefined, 'cs-sbx-note cs-sbx-proxy');
    note.append(node('p', t('wb.cs.sbx.proxyResolve.rule')), node('p', t('wb.cs.sbx.proxyResolve.risk'), 'cs-sbx-risk'));
    return toggle(t('wb.cs.sbx.field.proxyResolve'), draft.network.proxyResolve === true, checked => {
      if (checked) draft.network.proxyResolve = true;
      else delete draft.network.proxyResolve;
      renderSide();
    }, note);
  }

  function autoUpgradeNote() {
    const note = node('div', undefined, 'cs-sbx-note cs-sbx-auto');
    note.append(node('p', t('wb.cs.sbx.autoUpgrade.rule')), node('p', t('wb.cs.sbx.autoUpgrade.risk'), 'cs-sbx-risk'));
    return note;
  }

  /** The 「沙箱档案」 section for the drawer body, or null while no component is open. */
  function drawerSection(name, dataDir) {
    if (!current || current.name !== name) return null;
    current.dataDir = dataDir;
    const section = node('section', undefined, 'wb-detail-section cs-sbx-section'); section.dataset.sbxSection = name;
    const head = node('div', undefined, 'cs-sbx-section-h');
    head.append(node('h3', t('wb.cs.sbx.title')));
    if (current.error) { section.append(head, status(current.error, 'cs-status cs-error')); return section; }
    if (!current.detail) { section.append(head, status(t('wb.cs.loading'))); return section; }
    const { detail } = current;
    const state = detail.isolation?.state ?? 'unknown';
    head.append(isolationPill(state));
    section.append(head);
    if (state === 'blocked' && detail.isolation.lastError) {
      const err = node('div', undefined, 'cs-sbx-lasterr');
      err.append(node('b', t('wb.cs.sbx.lastError')), node('pre', detail.isolation.lastError, 'cs-sbx-cmd'));
      section.append(err);
    }
    if (current.proxyWarning) section.append(status(current.proxyWarning, 'cs-status cs-warn'));
    if (current.notice) {
      const text = typeof current.notice === 'object' ? current.notice.error : t(`wb.cs.sbx.notice.${current.notice}`);
      section.append(status(text, typeof current.notice === 'object' ? 'cs-status cs-error' : 'cs-status cs-sbx-notice'));
    }
    const op = switchView();
    // Until the detail is read again after a finished switch, its profile is stale: keep every action locked.
    const active = Boolean(op?.active) || current.reread;
    if (op && (!QUIET_RESULTS.has(op.key) || current.watched)) section.append(operationLine(op));
    const acts = node('div', undefined, 'cs-sbx-acts');
    const enabled = detail.profile?.enabled === true;
    // A machine whose Dashboard predates the switch endpoint has no `switch` in its detail; it cannot be switched here.
    const outdated = !('switch' in detail);
    const blockedSwitch = !enabled && detail.switch?.eligible !== true;
    if (!enabled) {
      const assign = button(undefined, 'wb-btn wb-btn-primary');
      assign.append(icon(document, 'lock', 'xs'), node('span', t(active ? 'wb.cs.sbx.action.switching' : 'wb.cs.sbx.action.assign')));
      assign.disabled = current.busy || active || blockedSwitch;
      if (active) assign.setAttribute('aria-busy', 'true');
      assign.addEventListener('click', openSwitch); acts.append(assign);
    }
    if (state === 'pending_restart' || state === 'blocked') {
      const restart = button(undefined, 'wb-btn wb-btn-primary');
      restart.append(icon(document, 'restart', 'xs'), node('span', t(state === 'blocked' ? 'wb.cs.sbx.action.repair' : 'wb.cs.sbx.action.restart')));
      restart.disabled = current.busy || active; restart.addEventListener('click', restartComponent); acts.append(restart);
    }
    if (enabled) {
      const cancel = button(t('wb.cs.sbx.action.unassign'));
      cancel.disabled = current.busy || active; cancel.addEventListener('click', openUnassign); acts.append(cancel);
    }
    section.append(acts);
    if (blockedSwitch && !active) {
      section.append(node('p', detail.switch ? t('wb.cs.sbx.err.switch_not_eligible', { reason: switchReasonText(detail.switch.reason) })
        : t(outdated ? 'wb.cs.sbx.switch.outdated' : 'wb.cs.sbx.switch.unavailable'), 'cs-sbx-note'));
    }
    if (!enabled) section.append(node('p', t('wb.cs.sbx.hostNote'), 'cs-sbx-note'));
    section.append(...profileEditor(current.draft, detail.paths ?? {}));
    const save = node('div', undefined, 'cs-sbx-save');
    const changes = dirty() ? profileChanges(savedOrDefault(), current.draft) : { channel: [], boundary: [] };
    const hint = active ? t('wb.cs.sbx.save.switchingHint')
      : changes.boundary.length ? t('wb.cs.sbx.save.restartHint') : changes.channel.length ? t('wb.cs.sbx.save.nowHint') : '';
    const undo = button(t('wb.cs.sbx.save.undo'));
    undo.disabled = !dirty() || current.busy;
    undo.addEventListener('click', () => { current.draft = structuredClone(savedOrDefault()); renderSide(); });
    const ok = button(t('wb.cs.sbx.save.save'), 'wb-btn wb-btn-primary');
    ok.disabled = !dirty() || current.busy || active;
    if (current.busy) ok.setAttribute('aria-busy', 'true');
    ok.addEventListener('click', () => saveProfile(current.draft));
    // The two buttons stay together on the right when a long hint pushes them onto a second line.
    const buttons = node('div', undefined, 'cs-sbx-save-acts');
    buttons.append(undo, ok);
    save.append(node('span', hint, 'cs-sbx-note'), buttons);
    section.append(save);
    return section;
  }

  return {
    loadSupport, supportBar, loadStates, isolationCell, isolationPill, loadDenied, deniedCount, renderDenied,
    loadNetworkErrors, renderNetworkErrors, hasNetworkErrorsView: () => !networkUnavailable,
    openComponent, closeComponent, drawerSection, drawerBanner,
    reset() {
      epoch += 1;
      stopWatch();
      support = null; supportLoading = false; supportError = false; states = new Map(); denied = null; deniedError = null; current = null;
      networkErrors = null; networkLoading = false; networkUnavailable = false; networkFailed = false;
    },
  };
}
