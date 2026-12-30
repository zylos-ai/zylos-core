import { element, icon } from './plain-text.js';
import { formatZoned, zonedDay } from './instance-zone.js';
import { formatDuration } from './conversation-activity.js';
import { createSandboxUi } from './components-sandbox.js';

// 「组件与技能」: installed components and skill directories of the machine being viewed (password session or admin key).
// Reading is all the page does itself; a confirmed upgrade or uninstall is handed to the agent in Origin. The page also
// carries the component sandbox controls (components-sandbox.js): always on this machine's own Dashboard, and for
// another machine once that machine's /api/sandbox/components answers through the Fleet proxy.

export const SKILL_GROUPS = ['core', 'component', 'custom', 'invalid'];
const ERROR_KEYS = {
  unknown_component: 'wb.cs.err.unknownComponent',
  component_info_failed: 'wb.cs.err.info',
  upgrade_preview_failed: 'wb.cs.err.upgradePreview',
  uninstall_preview_failed: 'wb.cs.err.uninstallPreview',
  update_check_failed: 'wb.cs.err.updateCheck',
  components_unreadable: 'wb.cs.err.unreadable',
  confirm_name_mismatch: 'wb.cs.err.confirmName',
  component_has_dependents: 'wb.cs.err.dependents',
  same_origin_required: 'wb.error.sameOriginRequired',
  authentication_required: 'wb.cs.err.auth',
  result_unknown: 'wb.cs.err.resultUnknown',
  enqueue_rejected: 'wb.cs.err.rejected',
};

/** A failed answer's message: our own words for known codes, the server's fixed sentence otherwise. */
export function componentErrorText(body, t = key => key) {
  const error = body?.error;
  const code = String((typeof error === 'object' ? error?.code : error) ?? '').toLowerCase();
  if (ERROR_KEYS[code]) return t(ERROR_KEYS[code]);
  return (typeof error === 'object' && error?.message) || t('wb.cs.err.generic');
}

/** Skills matching a search over name, summary, description and component, with per-group counts. */
export function filterSkills(items = [], query = '') {
  const q = String(query).trim().toLowerCase();
  const matches = q ? items.filter(item => [item.name, item.summary, item.description, item.component]
    .some(value => typeof value === 'string' && value.toLowerCase().includes(q))) : items;
  const counts = Object.fromEntries(SKILL_GROUPS.map(group => [group, matches.filter(item => item.group === group).length]));
  return { matches, counts };
}

/** The instruction to type before purging is exactly the component name. */
export const purgeConfirmed = (name, typed) => typeof typed === 'string' && typed.trim() === name;

export function createComponentsPage({ root, t = key => key, request, markdown = null, document = root.ownerDocument,
  now = () => Date.now(), sandbox = () => false }) {
  const node = (tag, text, cls) => element(document, tag, text, cls);
  const button = (text, cls = 'wb-btn') => { const el = node('button', text, cls); el.type = 'button'; return el; };
  // `generation` counts page visits (bumped by close()); `listRequest` counts list reads, so a newer list read drops an
  // older one without also dropping a sandbox probe still pending for this visit.
  let active = false, generation = 0, listRequest = 0, view = 'components', componentTab = 'owned', skillTab = 'core', query = '';
  let list = null, listError = null, skills = null, skillsError = null, checking = false, checkError = null;
  let selected = null, detail = null, detailError = null, detailGeneration = 0;
  // A background read that failed keeps what is shown and only says the status could not be refreshed.
  let listRefreshFailed = false, detailRefreshFailed = false;
  // The drawer's service pill and 「服务」 section while a detail is shown, so a background read can swap just those.
  let shownService = null;
  const expanded = new Set();
  let dialog = null;

  async function call(path, init) {
    let response;
    try { response = await request(path, init); }
    catch { return { ok: false, body: { error: { code: 'network', message: t('wb.cs.err.network') } } }; }
    let body = null;
    try { body = await response.json(); } catch { body = null; }
    return { ok: response.ok && body?.ok !== false, status: response.status, body };
  }
  const post = (path, body) => call(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const put = (path, body) => call(path, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  // sandbox() is 'local' for this machine, 'remote' for another machine whose key may manage it, or false.
  let sandboxOn = false;
  const encoded = name => encodeURIComponent(name);

  // View switcher labels: [full, short]. Skills is already short.
  const VIEW_LABELS = {
    components: ['wb.cs.view.components', 'wb.cs.view.componentsShort'],
    denied: ['wb.cs.sbx.view.denied', 'wb.cs.sbx.view.deniedShort'],
    skills: ['wb.cs.view.skills', 'wb.cs.view.skills'],
  };

  // ─── Layout ───
  root.classList.add('cs-root');
  const page = node('div', undefined, 'wb-page cs-page');
  const head = node('div', undefined, 'wb-page-h cs-page-h');
  const title = node('h1');
  const seg = node('div', undefined, 'wb-seg cs-view-seg'); seg.setAttribute('role', 'group');
  const segButtons = ['components', 'denied', 'skills'].map(name => {
    const el = button(undefined, ''); el.dataset.csView = name;
    // Full label on wide screens, short label at phone width (CSS shows one); the count stays whole.
    el.append(node('span', '', 'cs-view-full'), node('span', '', 'cs-view-short'), node('span', '', 'wb-n'));
    el.addEventListener('click', () => { if (view !== name) { view = name; render(); if (name === 'skills' && !skills) loadSkills(); } });
    seg.append(el); return el;
  });
  head.append(title, node('span', undefined, 'wb-grow'), seg);

  const componentsSection = node('section', undefined, 'cs-sec'); componentsSection.dataset.csSection = 'components';
  const skillsSection = node('section', undefined, 'cs-sec'); skillsSection.dataset.csSection = 'skills';
  const deniedSection = node('section', undefined, 'cs-sec'); deniedSection.dataset.csSection = 'denied';
  const networkSection = node('section', undefined, 'cs-sec cs-network-errors'); networkSection.dataset.csSection = 'network-errors';
  const supportHost = node('div', undefined, 'cs-sbx-host'); supportHost.hidden = true;
  page.append(head, supportHost, componentsSection, deniedSection, networkSection, skillsSection);

  const side = node('aside', undefined, 'cs-side'); side.hidden = true;
  side.setAttribute('role', 'dialog'); side.setAttribute('aria-modal', 'false');
  root.replaceChildren(page, side);

  // ─── Formatting ───
  const clock = value => {
    const at = new Date(value);
    if (!Number.isFinite(at.getTime())) return null;
    if (zonedDay(at) === zonedDay(now())) return t('wb.cs.todayAt', { time: formatZoned(at, undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) });
    return dateTime(at);
  };
  const dateTime = value => {
    if (value == null || value === '') return null;
    const at = new Date(value);
    if (!Number.isFinite(at.getTime())) return null;
    return formatZoned(at, undefined, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  };
  const sourceNode = source => source?.kind === 'local'
    ? Object.assign(node('span', t('wb.cs.source.local'), 'wb-tag'), { title: source.path ?? '' })
    : node('span', source?.repo ?? t('wb.cs.none'), source?.repo ? 'cs-src wb-mono' : 'cs-none');
  function servicePill(status) {
    if (status === 'online' || status === 'stopped') {
      const pill = node('span', undefined, `wb-pill wb-${status}`);
      pill.append(node('span', undefined, 'wb-dot'), node('span', t(`wb.cs.service.${status}`)));
      return pill;
    }
    return node('span', t('wb.cs.service.none'), 'cs-none');
  }
  const bold = (text, rest) => { const frag = document.createDocumentFragment(); frag.append(node('b', String(text)), rest); return frag; };
  function tabs(entries, current, onPick, label) {
    const row = node('div', undefined, 'wb-detail-tabs cs-tabs'); row.setAttribute('role', 'tablist'); row.setAttribute('aria-label', label);
    for (const [name, text, count] of entries) {
      const el = button(undefined, ''); el.setAttribute('role', 'tab'); el.dataset.csTab = name;
      el.setAttribute('aria-selected', String(name === current));
      el.append(node('span', text), node('span', String(count), 'wb-n'));
      el.addEventListener('click', () => onPick(name));
      row.append(el);
    }
    return row;
  }
  const status = (text, cls = 'cs-status') => { const el = node('p', text, cls); el.setAttribute('role', 'status'); return el; };

  // ─── Components ───
  function renderComponents() {
    const items = list?.items ?? [];
    const unowned = list?.unowned ?? { services: [], directories: [] };
    const unownedCount = (unowned.services?.length ?? 0) + (unowned.directories?.length ?? 0);
    if (!unownedCount && componentTab === 'unowned') componentTab = 'owned';
    const header = node('div', undefined, 'cs-sec-h');
    const text = node('div');
    text.append(node('h2', t('wb.cs.components.title')));
    const summary = node('p', undefined, 'cs-sum');
    if (list) {
      const updates = items.filter(item => item.updateAvailable).length;
      const checked = list.updates?.checkedAt ? clock(list.updates.checkedAt) : null;
      summary.append(bold(items.length, ` ${t('wb.cs.components.count')} · `), bold(updates, ` ${t('wb.cs.components.updates')} · `),
        node('span', checked ? t('wb.cs.components.checkedAt', { time: checked }) : t('wb.cs.components.neverChecked'), 'cs-nowrap'));
    }
    text.append(summary);
    const check = button(undefined, 'wb-btn cs-check-btn');
    check.append(icon(document, checking ? 'loader' : 'restart', 'xs'), node('span', t(checking ? 'wb.cs.checking' : 'wb.cs.check')));
    check.disabled = checking || !list; if (checking) check.setAttribute('aria-busy', 'true');
    check.addEventListener('click', checkUpdates);
    header.append(text, node('span', undefined, 'wb-grow'), check);
    const parts = [header];
    if (checkError) parts.push(status(checkError, 'cs-status cs-error'));
    const failed = list?.updates?.failed ?? [];
    if (failed.length) parts.push(status(t('wb.cs.components.checkFailed', { names: failed.join(', ') }), 'cs-status cs-warn'));
    if (listRefreshFailed && list) parts.push(status(t('wb.cs.refreshFailed'), 'cs-status cs-warn cs-refresh-failed'));
    if (listError) { parts.push(status(listError, 'cs-status cs-error')); componentsSection.replaceChildren(...parts); return; }
    if (!list) { parts.push(status(t('wb.cs.loading'))); componentsSection.replaceChildren(...parts); return; }
    const entries = [['owned', t('wb.cs.tab.owned'), items.length]];
    if (unownedCount) entries.push(['unowned', t('wb.cs.tab.unowned'), unownedCount]);
    parts.push(tabs(entries, componentTab, name => { componentTab = name; render(); }, t('wb.cs.tab.label')));
    if (componentTab === 'unowned') parts.push(renderUnowned(unowned));
    else parts.push(renderComponentList(items));
    componentsSection.replaceChildren(...parts);
  }

  function renderComponentList(items) {
    const box = node('div', undefined, 'cs-list cs-scroll'); box.setAttribute('role', 'tabpanel');
    const grid = sandboxOn ? 'cs-grid cs-grid-sbx' : 'cs-grid';
    const lh = node('div', undefined, `cs-lh ${grid}`);
    const columns = sandboxOn ? ['name', 'version', 'source', 'service', 'isolation', 'changes'] : ['name', 'version', 'source', 'service', 'changes'];
    for (const key of columns) lh.append(node('span', t(key === 'isolation' ? 'wb.cs.sbx.col' : `wb.cs.col.${key}`), `cs-lh-${key}`));
    lh.append(node('span'));
    box.append(lh);
    if (!items.length) box.append(node('p', t('wb.cs.components.empty'), 'cs-empty'));
    for (const item of items) {
      const row = button(undefined, `cs-row ${grid}`); row.dataset.component = item.name;
      row.classList.toggle('is-sel', selected === item.name);
      const name = node('span', undefined, 'cs-name');
      name.append(node('span', item.name, 'cs-nm'), node('span', item.summary || '', 'cs-desc'));
      const meta = node('span', undefined, 'cs-meta');
      const version = node('span', undefined, 'cs-ver');
      version.append(node('span', item.version ?? t('wb.cs.none'), 'wb-mono'));
      if (item.updateAvailable && item.latestVersion) version.append(node('span', `→ ${item.latestVersion}`, 'wb-default-badge'));
      const src = node('span', undefined, 'cs-srcc'); src.append(sourceNode(item.source));
      const changes = node('span', item.localChanges > 0 ? t('wb.cs.changes.count', { n: item.localChanges }) : '', 'cs-chg');
      meta.append(version, src, changes);
      const svc = node('span', undefined, 'cs-svc'); svc.append(servicePill(item.service?.status));
      const chev = icon(document, 'chev'); chev.classList.add('cs-chev');
      row.append(name, meta, svc);
      if (sandboxOn) row.append(sandboxUi.isolationCell(item.name));
      row.append(chev);
      row.addEventListener('click', () => openDetail(item.name));
      box.append(row);
    }
    return box;
  }

  function renderUnowned(unowned) {
    const box = node('div', undefined, 'cs-list cs-scroll cs-unowned'); box.setAttribute('role', 'tabpanel');
    box.append(node('p', t('wb.cs.unowned.note'), 'wb-note cs-unowned-note'));
    const cols = node('div', undefined, 'cs-unowned-cols');
    const column = (key, rows, render) => {
      const col = node('div');
      col.append(node('h4', t(key)));
      const ul = node('ul', undefined, 'cs-plain');
      if (!rows.length) ul.append(node('li', t('wb.cs.none'), 'cs-none'));
      for (const row of rows) ul.append(render(row));
      col.append(ul); return col;
    };
    cols.append(
      column('wb.cs.unowned.services', unowned.services ?? [], row => {
        const li = node('li'); li.append(node('span', row.name, 'wb-mono'), servicePill(row.status)); return li;
      }),
      column('wb.cs.unowned.directories', unowned.directories ?? [], row => {
        const li = node('li'); li.append(node('span', row.path ?? row.name, 'wb-mono')); return li;
      }));
    box.append(cols);
    return box;
  }

  // ─── Skills ───
  function renderSkills() {
    const header = node('div', undefined, 'cs-sec-h');
    const text = node('div');
    text.append(node('h2', t('wb.cs.skills.title')));
    const items = skills?.items ?? [];
    const summary = node('p', undefined, 'cs-sum');
    if (skills) summary.append(bold(items.length, ` ${t('wb.cs.skills.count')}`));
    text.append(summary);
    const search = node('label', undefined, 'wb-search cs-search');
    const input = node('input'); input.type = 'search'; input.value = query;
    input.placeholder = t('wb.cs.skills.search'); input.setAttribute('aria-label', t('wb.cs.skills.search'));
    input.addEventListener('input', () => { query = input.value; renderSkillBody(); });
    search.append(icon(document, 'search', 'xs'), input);
    header.append(text, node('span', undefined, 'wb-grow'), search);
    const body = node('div', undefined, 'cs-skill-body');
    skillsSection.replaceChildren(header, body);
    renderSkillBody();
    function renderSkillBody() {
      if (skillsError) { body.replaceChildren(status(skillsError, 'cs-status cs-error')); return; }
      if (!skills) { body.replaceChildren(status(t('wb.cs.loading'))); return; }
      const { matches, counts } = filterSkills(items, query);
      const row = tabs(SKILL_GROUPS.map(group => [group, t(`wb.cs.skills.group.${group}`), counts[group]]), skillTab,
        name => { skillTab = name; renderSkillBody(); }, t('wb.cs.skills.groups'));
      const box = node('div', undefined, 'cs-list cs-scroll'); box.setAttribute('role', 'tabpanel');
      const shown = matches.filter(item => item.group === skillTab);
      if (!shown.length) box.append(node('p', t(query.trim() ? 'wb.cs.skills.noMatch' : 'wb.cs.skills.empty'), 'cs-empty'));
      for (const item of shown) box.append(skillRow(item));
      body.replaceChildren(row, box);
    }
  }

  function skillRow(item) {
    const wrap = node('details', undefined, 'cs-skill'); wrap.dataset.skill = item.name;
    wrap.open = expanded.has(item.name);
    wrap.addEventListener('toggle', () => { if (wrap.open) expanded.add(item.name); else expanded.delete(item.name); });
    const summary = node('summary');
    const side = node('span', undefined, 'cs-skill-side');
    if (item.component) side.append(node('span', item.component, 'wb-tag'));
    if (item.version) side.append(node('span', item.version, 'cs-skill-ver wb-mono'));
    const fold = icon(document, 'chev'); fold.classList.add('cs-fold-ico');
    summary.append(node('span', item.name, 'cs-skill-nm'),
      node('span', item.group === 'invalid' ? t('wb.cs.skills.noSkillMd') : item.summary || '', 'cs-desc'), side, fold);
    const more = node('div', undefined, 'cs-skill-more');
    const kv = node('dl', undefined, 'cs-kv');
    const pair = (key, value, cls) => { kv.append(node('dt', t(key)), node('dd', value, cls)); };
    if (item.component) pair('wb.cs.skills.component', item.component);
    pair('wb.cs.skills.path', item.path, 'wb-mono');
    pair('wb.cs.skills.description', item.group === 'invalid' ? t('wb.cs.skills.noSkillMd') : item.description || t('wb.cs.none'));
    more.append(kv);
    wrap.append(summary, more);
    return wrap;
  }

  // ─── Detail ───
  function detailSection(key, rows) {
    const el = node('section', undefined, 'wb-detail-section');
    el.append(node('h3', t(key)));
    const kv = node('dl', undefined, 'cs-kv');
    for (const [label, value, cls] of rows) kv.append(node('dt', t(label)), node('dd', value ?? t('wb.cs.none'), cls));
    el.append(kv); return el;
  }
  function detailServiceSection() {
    // uptimeSince is the ISO start time of an online service (docs/api.md); only a string is parsed, so null or a
    // number never turns into a date.
    const since = detail.service?.status === 'online' && typeof detail.service.uptimeSince === 'string'
      ? Date.parse(detail.service.uptimeSince) : NaN;
    const uptime = Number.isFinite(since) ? formatDuration(now() - since, t) : null;
    const el = detailSection('wb.cs.detail.service', [['wb.cs.detail.serviceName', detail.service?.name ?? null, detail.service?.name ? 'wb-mono' : ''],
      ['wb.cs.detail.uptime', uptime ?? (detail.service?.status === 'stopped' ? t('wb.cs.service.stopped') : null)]]);
    if (detailRefreshFailed) el.append(status(t('wb.cs.refreshFailed'), 'cs-status cs-warn cs-refresh-failed'));
    return el;
  }
  // A background read changes only the service state: swap the header pill and the 「服务」 section in place, so the rest
  // of the drawer (a sandbox entry still being typed, focus, scroll) stays as it is. Anything else rebuilds the drawer.
  function renderService() {
    const shown = shownService;
    const state = detail?.service?.status;
    if (!shown || shown.name !== selected || !detail || detailError || !state || !shown.pill.parentNode || !shown.section.parentNode) {
      renderSide(); return;
    }
    const pill = servicePill(state), section = detailServiceSection();
    shown.pill.parentNode.insertBefore(pill, shown.pill); shown.pill.remove();
    shown.section.parentNode.insertBefore(section, shown.section); shown.section.remove();
    shownService = { name: selected, pill, section };
  }

  function renderSide() {
    side.hidden = !selected;
    page.classList.toggle('cs-has-side', Boolean(selected));
    shownService = null;
    if (!selected) { side.replaceChildren(); return; }
    const item = list?.items?.find(row => row.name === selected) ?? null;
    const header = node('div', undefined, 'wb-detail-header');
    const top = node('div', undefined, 'wb-d-top');
    const back = button(undefined, 'wb-icon-btn cs-side-back'); back.append(icon(document, 'back'));
    back.setAttribute('aria-label', t('wb.cs.back')); back.addEventListener('click', closeDetail);
    const close = button(undefined, 'wb-icon-btn cs-side-close'); close.append(icon(document, 'x'));
    close.setAttribute('aria-label', t('wb.close')); close.addEventListener('click', closeDetail);
    const heading = node('h2', selected, 'wb-d-title'); heading.id = 'cs-side-title';
    side.setAttribute('aria-labelledby', heading.id);
    top.append(back, heading);
    const svcStatus = detail?.service?.status ?? item?.service?.status;
    const pill = svcStatus ? servicePill(svcStatus) : null;
    if (pill) top.append(pill);
    top.append(close);
    const meta = node('div', undefined, 'wb-detail-meta');
    const version = detail?.version ?? item?.version;
    if (version) meta.append(node('span', version, 'wb-mono'));
    let latest = null;
    if (detail) {
      if (detail.update?.updateAvailable) latest = detail.update.latest;
    } else if (item?.updateAvailable) {
      latest = item.latestVersion;
    }
    if (latest) meta.append(node('span', t('wb.cs.upgradeTo', { version: latest }), 'wb-default-badge'));
    const source = detail?.source ?? item?.source;
    if (source) meta.append(sourceNode(source));
    header.append(top, meta);
    const body = node('div', undefined, 'wb-detail-body');
    const banner = sandboxOn ? sandboxUi.drawerBanner() : null;
    if (banner) body.append(banner);
    if (detailError) body.append(status(detailError, 'cs-status cs-error cs-side-status'));
    else if (!detail) body.append(status(t('wb.cs.loading'), 'cs-status cs-side-status'));
    else {
      const changes = detail.changes;
      const changeText = changes && (changes.modified || changes.added || changes.deleted)
        ? t('wb.cs.changes.detail', { modified: changes.modified, added: changes.added, deleted: changes.deleted }) : t('wb.cs.changes.none');
      const serviceSection = detailServiceSection();
      if (pill) shownService = { name: selected, pill, section: serviceSection };
      body.append(
        detailSection('wb.cs.detail.install', [['wb.cs.detail.installedAt', dateTime(detail.installedAt)], ['wb.cs.detail.upgradedAt', dateTime(detail.upgradedAt)]]),
        detailSection('wb.cs.detail.deps', [['wb.cs.detail.dependencies', detail.dependencies?.length ? detail.dependencies.join(', ') : null],
          ['wb.cs.detail.dependents', detail.dependents?.length ? detail.dependents.join(', ') : null]]),
        serviceSection,
        detailSection('wb.cs.detail.dirs', [['wb.cs.detail.skillDir', detail.skillDir, 'wb-mono'], ['wb.cs.detail.dataDir', detail.dataDir, 'wb-mono'],
          ['wb.cs.detail.changes', changeText]]));
      const sandboxSection = sandboxOn ? sandboxUi.drawerSection(selected, detail.dataDir ?? null) : null;
      if (sandboxSection) body.append(sandboxSection);
      const about = node('section', undefined, 'wb-detail-section');
      about.append(node('h3', t('wb.cs.detail.description')), node('p', detail.description || t('wb.cs.none'), 'cs-full'));
      body.append(about);
    }
    const foot = node('div', undefined, 'cs-side-foot');
    const uninstall = button(t('wb.cs.uninstall'));
    uninstall.disabled = !detail; uninstall.addEventListener('click', () => openUninstall(selected));
    const upgrade = button(undefined, 'wb-btn wb-btn-primary');
    upgrade.append(icon(document, 'up', 'xs'), node('span', latest ? t('wb.cs.upgradeTo', { version: latest }) : t('wb.cs.upgrade')));
    upgrade.disabled = !detail || !latest;
    upgrade.addEventListener('click', () => openUpgrade(selected));
    foot.append(uninstall, upgrade);
    const scroll = detail && side.querySelector('.wb-detail-body')?.scrollTop;
    const grant = document.activeElement?.dataset?.grantControl;
    side.replaceChildren(header, body, foot);
    if (scroll) body.scrollTop = scroll;
    if (grant) body.querySelector(`[data-grant-control="${grant}"]`)?.focus({ preventScroll: true });
  }

  async function openDetail(name) {
    selected = name; detail = null; detailError = null; detailRefreshFailed = false;
    if (sandboxOn) sandboxUi.openComponent(name);
    render();
    side.querySelector('.cs-side-close, .cs-side-back')?.focus?.();
    await loadDetail(name);
  }
  // In the background (after a sandbox action changed the process) a failure keeps the detail already shown.
  async function loadDetail(name, { background = false } = {}) {
    const current = ++detailGeneration;
    const answer = await call(`/api/components/${encoded(name)}`);
    if (current !== detailGeneration || selected !== name) return;
    if (answer.ok) { detail = answer.body; detailError = null; detailRefreshFailed = false; }
    else if (background && detail) detailRefreshFailed = true;
    else detailError = componentErrorText(answer.body, t);
    if (background) renderService(); else renderSide();
  }
  function closeDetail() {
    const name = selected;
    selected = null; detail = null; detailError = null; detailRefreshFailed = false; detailGeneration += 1;
    sandboxUi.closeComponent();
    render();
    root.querySelector(`.cs-row[data-component="${CSS.escape(name ?? '')}"]`)?.focus?.();
  }

  // ─── Dialogs ───
  function modal({ titleText, build, danger = false }) {
    closeDialog();
    const backdrop = node('div', undefined, 'wb-modal-bg cs-dlg-bg');
    const box = node('div', undefined, 'wb-modal cs-dlg');
    box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true');
    const heading = node('h3', titleText); heading.id = 'cs-dlg-title'; box.setAttribute('aria-labelledby', heading.id);
    const content = node('div', undefined, 'cs-dlg-body');
    const result = node('p', '', 'cs-dlg-result'); result.setAttribute('role', 'status'); result.hidden = true;
    const acts = node('div', undefined, 'wb-modal-acts');
    const cancel = button(t('btn.cancel'));
    const ok = button(undefined, danger ? 'wb-btn wb-btn-danger' : 'wb-btn wb-btn-primary'); ok.disabled = true;
    acts.append(cancel, ok);
    box.append(heading, content, result, acts);
    backdrop.append(box);
    const previous = document.activeElement;
    const keydown = event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeDialog(); } };
    cancel.addEventListener('click', () => closeDialog());
    backdrop.addEventListener('click', event => { if (event.target === backdrop) closeDialog(); });
    document.addEventListener('keydown', keydown, true);
    document.body.append(backdrop);
    dialog = { backdrop, close() { document.removeEventListener('keydown', keydown, true); backdrop.remove(); previous?.focus?.(); } };
    build({ content, ok, cancel, result, box });
    cancel.focus();
    return dialog;
  }
  // With a dialog handle, closes it only while it is still the open one.
  function closeDialog(only) { if (only && only !== dialog) return; const open = dialog; dialog = null; open?.close(); }
  const h4 = key => node('h4', t(key));
  // After the hand-over the dialog only reports that the agent has it; nothing waits for the result.
  function handedOver({ ok, cancel, result, content }, answer) {
    result.hidden = false;
    if (answer.ok) {
      result.className = 'cs-dlg-result cs-done';
      result.replaceChildren(icon(document, 'check', 'xs'), node('span', t('wb.cs.handedOver')));
      content.querySelectorAll('input, button').forEach(el => { el.disabled = true; });
      ok.hidden = true; cancel.textContent = t('wb.close');
    } else {
      result.className = 'cs-dlg-result cs-error';
      result.replaceChildren(node('span', componentErrorText(answer.body, t)));
      ok.disabled = false; ok.removeAttribute('aria-busy');
    }
  }
  const busy = ok => { ok.disabled = true; ok.setAttribute('aria-busy', 'true'); };

  function openUpgrade(name) {
    const serviceName = detail?.service?.name ?? null;
    modal({ titleText: t('wb.cs.upgradeTitle', { name }), build: async parts => {
      const { content, ok } = parts;
      ok.textContent = t('wb.cs.upgradeConfirm');
      content.append(status(t('wb.cs.loading')));
      const answer = await call(`/api/components/${encoded(name)}/upgrade-preview`);
      if (!dialog || !content.isConnected) return;
      if (!answer.ok) { content.replaceChildren(status(componentErrorText(answer.body, t), 'cs-status cs-error')); return; }
      const preview = answer.body;
      const line = node('div', undefined, 'cs-vline');
      const arrow = icon(document, 'chev'); arrow.classList.add('cs-arrow');
      line.append(node('span', preview.current ?? t('wb.cs.none'), 'wb-mono'), arrow, node('span', preview.latest ?? t('wb.cs.none'), 'wb-mono cs-to'));
      const parts2 = [line];
      if (!preview.updateAvailable) parts2.push(node('p', t('wb.cs.noUpdate'), 'cs-dlg-lead'));
      parts2.push(h4('wb.cs.changelog'));
      const log = node('div', undefined, 'cs-log');
      if (preview.changelog && markdown) log.innerHTML = markdown(preview.changelog);
      else log.textContent = preview.changelog || t('wb.cs.noChangelog');
      parts2.push(log, h4('wb.cs.localFiles'));
      const modified = preview.localChanges?.modified ?? [], added = preview.localChanges?.added ?? [];
      if (!modified.length && !added.length) parts2.push(node('p', t('wb.cs.localFiles.none'), 'cs-dlg-lead'));
      else {
        const ul = node('ul', undefined, 'cs-files');
        for (const file of modified) { const li = node('li'); li.append(node('span', t('wb.cs.localFiles.modified'), 'wb-tag'), node('span', file, 'wb-mono')); ul.append(li); }
        for (const file of added) { const li = node('li'); li.append(node('span', t('wb.cs.localFiles.added'), 'wb-tag'), node('span', file, 'wb-mono')); ul.append(li); }
        parts2.push(node('p', t('wb.cs.localFiles.note'), 'cs-dlg-lead'), ul);
      }
      parts2.push(h4('wb.cs.steps'));
      const steps = node('ol', undefined, 'cs-steps');
      const step = (text, skip = false) => { const li = node('li', text); if (skip) li.className = 'cs-skip'; steps.append(li); };
      step(t('wb.cs.step.backup'));
      if (serviceName) { const li = node('li', t('wb.cs.step.stop') + ' '); li.append(node('span', serviceName, 'wb-mono')); steps.append(li); }
      else step(t('wb.cs.step.stopNone'), true);
      step(modified.length ? t('wb.cs.step.merge') : t('wb.cs.step.mergeNone'), !modified.length);
      step(t('wb.cs.step.deps'));
      step(serviceName ? t('wb.cs.step.restart') : t('wb.cs.step.restartNone'), !serviceName);
      parts2.push(steps);
      content.replaceChildren(...parts2);
      ok.disabled = !preview.updateAvailable || !preview.latest;
      ok.addEventListener('click', async () => {
        busy(ok);
        handedOver(parts, await post(`/api/components/${encoded(name)}/upgrade`, { targetVersion: preview.latest }));
      });
    } });
  }

  function openUninstall(name) {
    modal({ titleText: t('wb.cs.uninstallTitle', { name }), danger: true, build: async parts => {
      const { content, ok } = parts;
      ok.textContent = t('wb.cs.uninstallConfirm');
      content.append(status(t('wb.cs.loading')));
      const answer = await call(`/api/components/${encoded(name)}/uninstall-preview`);
      if (!dialog || !content.isConnected) return;
      if (!answer.ok) { content.replaceChildren(status(componentErrorText(answer.body, t), 'cs-status cs-error')); return; }
      const preview = answer.body;
      const dependents = preview.dependents ?? [];
      const nodes = [node('p', dependents.length ? t('wb.cs.uninstall.leadBlocked', { version: preview.version ?? '' })
        : t('wb.cs.uninstall.lead', { version: preview.version ?? '' }), 'cs-dlg-lead')];
      if (dependents.length) {
        const warn = node('div', undefined, 'cs-purge cs-blocked');
        const line = node('div', undefined, 'cs-purge-warn');
        line.append(icon(document, 'alert', 'xs'), node('span', t('wb.cs.uninstall.dependents', { names: dependents.join(', ') })));
        warn.append(line, node('p', t('wb.cs.uninstall.noForce'), 'cs-dlg-lead'));
        nodes.push(warn);
        content.replaceChildren(...nodes);
        ok.disabled = true;
        return;
      }
      nodes.push(h4('wb.cs.uninstall.will'));
      const will = node('ul', undefined, 'cs-will');
      const willRow = (text, value) => { const li = node('li'); li.append(icon(document, 'x', 'xs'), node('span', text + ' ')); if (value) li.lastChild.append(node('span', value, 'wb-mono')); will.append(li); };
      if (preview.service) willRow(t('wb.cs.uninstall.stopService'), preview.service);
      if (preview.skillDir) willRow(t('wb.cs.uninstall.removeDir'), preview.skillDir);
      const bins = preview.bin && typeof preview.bin === 'object' ? Object.keys(preview.bin) : [];
      if (bins.length) willRow(t('wb.cs.uninstall.removeBin'), bins.join(', '));
      nodes.push(will);
      const keep = node('div', undefined, 'cs-keep');
      const keepText = node('span', t('wb.cs.uninstall.keep') + ' ');
      keepText.append(node('span', preview.dataDir ?? '', 'wb-mono'), t('wb.cs.uninstall.keepAfter'));
      keep.append(icon(document, 'check', 'xs'), keepText);
      const check = node('label', undefined, 'cs-check');
      const box = node('input'); box.type = 'checkbox'; box.id = 'cs-purge-check';
      check.append(box, node('span', t('wb.cs.uninstall.purge')));
      const purge = node('div', undefined, 'cs-purge'); purge.hidden = true;
      const warn = node('div', undefined, 'cs-purge-warn');
      warn.append(icon(document, 'alert', 'xs'), node('span', t('wb.cs.uninstall.purgeWarn', { path: preview.dataDir ?? '' })));
      const typeLabel = node('label', t('wb.cs.uninstall.typeName', { name })); typeLabel.htmlFor = 'cs-purge-name';
      const typed = node('input', undefined, 'wb-input cs-input'); typed.id = 'cs-purge-name';
      typed.autocomplete = 'off'; typed.spellcheck = false; typed.setAttribute('autocapitalize', 'off');
      purge.append(warn, typeLabel, typed);
      nodes.push(keep, check, purge);
      content.replaceChildren(...nodes);
      const sync = () => {
        keep.hidden = box.checked; purge.hidden = !box.checked;
        ok.textContent = t(box.checked ? 'wb.cs.uninstallPurgeConfirm' : 'wb.cs.uninstallConfirm');
        ok.disabled = box.checked && !purgeConfirmed(name, typed.value);
      };
      box.addEventListener('change', () => { sync(); if (box.checked) typed.focus(); });
      typed.addEventListener('input', sync);
      sync();
      ok.addEventListener('click', async () => {
        if (box.checked && !purgeConfirmed(name, typed.value)) return;
        busy(ok);
        const body = box.checked ? { purge: true, confirmName: typed.value.trim() } : { purge: false };
        handedOver(parts, await post(`/api/components/${encoded(name)}/uninstall`, body));
      });
    } });
  }

  // ─── Loading ───
  // In the background a failure keeps the list already shown; without one it is shown like a first load's failure.
  async function loadList({ background = false } = {}) {
    const visit = generation, current = ++listRequest;
    const answer = await call('/api/components');
    if (!active || visit !== generation || current !== listRequest) return;
    if (answer.ok) { list = answer.body; listError = null; listRefreshFailed = false; }
    else if (background && list) listRefreshFailed = true;
    else { listError = componentErrorText(answer.body, t); }
    // An open detail draws its own service state; rebuilding its drawer would drop what the owner is typing there.
    render({ side: !(background && detail) });
  }
  // A sandbox action may have replaced the component's process: read the list and, while it is open, its detail again.
  function processChanged(name) {
    if (!active) return;
    loadList({ background: true });
    if (selected === name) loadDetail(name, { background: true });
  }
  async function loadSkills() {
    const answer = await call('/api/skills');
    if (!active) return;
    if (answer.ok) { skills = answer.body; skillsError = null; }
    else skillsError = componentErrorText(answer.body, t);
    render();
  }
  async function checkUpdates() {
    if (checking) return;
    checking = true; checkError = null; render();
    const answer = await post('/api/components/updates/check');
    checking = false;
    if (!answer.ok) checkError = componentErrorText(answer.body, t);
    if (!active) return;
    render();
    if (answer.ok) await Promise.all([loadList(), selected && loadDetail(selected)]);
  }

  function render({ side: drawer = true } = {}) {
    title.textContent = t('wb.nav.components');
    seg.setAttribute('aria-label', t('wb.cs.view'));
    if (!sandboxOn && view === 'denied') view = 'components';
    const counts = { components: list?.items?.length, denied: sandboxOn ? sandboxUi.deniedCount() : null, skills: skills?.items?.length };
    for (const el of segButtons) {
      const name = el.dataset.csView;
      el.hidden = name === 'denied' && !sandboxOn;
      el.setAttribute('aria-pressed', String(view === name));
      const [full, short, count] = el.children;
      full.textContent = t(VIEW_LABELS[name][0]);
      short.textContent = t(VIEW_LABELS[name][1]);
      count.textContent = counts[name] == null ? '' : String(counts[name]);
    }
    supportHost.hidden = !sandboxOn || view === 'skills';
    supportHost.replaceChildren(...(supportHost.hidden ? [] : [sandboxUi.supportBar()]));
    componentsSection.hidden = view !== 'components';
    deniedSection.hidden = view !== 'denied';
    networkSection.hidden = view !== 'denied' || !sandboxUi.hasNetworkErrorsView();
    skillsSection.hidden = view !== 'skills';
    if (view === 'components') renderComponents();
    else if (view === 'denied') {
      sandboxUi.renderDenied(deniedSection);
      if (!networkSection.hidden) sandboxUi.renderNetworkErrors(networkSection);
    }
    else renderSkills();
    if (drawer) renderSide();
  }

  const sandboxUi = createSandboxUi({ document, t, call, post, put, modal, closeDialog,
    rerender: options => { if (active) render(options); }, renderSide: () => { if (active) renderSide(); },
    unavailable: () => { if (!sandboxOn) return; sandboxOn = false; if (active) render(); }, processChanged });

  // Another machine shows the sandbox controls only after its list answers; an older Dashboard (404) or a non-admin
  // registered key (403) leaves the page exactly as it was without them.
  async function probeSandbox(at) {
    const available = await sandboxUi.loadStates();
    if (!available || !active || at !== generation) return;
    sandboxOn = true;
    render();
    sandboxUi.loadSupport(); sandboxUi.loadDenied(); sandboxUi.loadNetworkErrors();
    if (selected) sandboxUi.openComponent(selected);
  }

  const keydown = event => {
    if (event.key === 'Escape' && selected && !dialog && active) { event.preventDefault(); closeDetail(); }
  };
  const relabel = () => { if (active) render(); };
  document.addEventListener('dashboard-locale-change', relabel);
  document.addEventListener('keydown', keydown);

  return {
    open() {
      if (active) return;
      active = true;
      const mode = sandbox();
      sandboxOn = mode === 'local';
      render();
      loadList();
      loadSkills();
      // Checked once per visit: the owner presses 「重新检测」 after a repair instead of the page polling.
      if (sandboxOn) { sandboxUi.loadSupport(); sandboxUi.loadStates(); sandboxUi.loadDenied(); sandboxUi.loadNetworkErrors(); }
      else if (mode === 'remote') probeSandbox(generation);
    },
    close() {
      if (!active) return;
      active = false; generation += 1; detailGeneration += 1;
      selected = null; detail = null; detailError = null; detailRefreshFailed = false; listRefreshFailed = false;
      closeDialog();
      sandboxUi.reset();
      side.hidden = true;
    },
    destroy() {
      this.close();
      document.removeEventListener('dashboard-locale-change', relabel);
      document.removeEventListener('keydown', keydown);
    },
  };
}
