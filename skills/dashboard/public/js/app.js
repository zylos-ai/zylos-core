import { formatZoned, instanceZone, instanceZoneReady } from './wb/instance-zone.js';
import { readGroupSnapshot, readGroupPage, readGroupPages, displayGroupRow, groupDetailPath, instanceActionRequest } from './wb/group-data.js';
import { waitUntilDeadline } from './request-timeout.js';
import { createConversationPush } from './wb/conversation-push.js';
import { consumeDraftReset, createDraftRestoreStore, createComposeRestoreStore, createDraftAuth, draftAuthRoot, draftInstance } from './wb/chat-drafts.js';
import { createMarkdownRenderer, installCodeCopy, markdownHtml } from './markdown-config.js';
import { mountSessionHostSettings } from './wb/session-host-settings.js';
import { composeSettings, createSettingsLoader, knownGroupTotal, resetSettingsDrafts, runningRuntimeFilter } from './wb/settings.js';
import { createPricingPanel } from './wb/settings-pricing.js';
import { mountLanguageControl, mountThemeControl, renderLatency } from './wb/settings-ui.js';
import { renderCreatedKey, renderRemoteAgents } from './wb/settings-access.js';
import { createScopePicker } from './wb/api-key-scope-picker.js';
import { createPairingCard, pairingCodeFromLocation } from './wb/device-pairing-card.js';
import { restartFailures, runtimeNotFound } from './wb/settings-defaults.js';
import { keyStillListed, wireSettingsConfirmations } from './wb/settings-wiring.js';
import { coreVersion, renderBrandVersion, renderCoreUpdate, renderEngineVersion } from './wb/settings-version.js';
import { mountConversationPage } from './wb/conversation-page.js';
import { mountMobileNavigation } from './wb/mobile-navigation.js';
import { mountChatSettings } from './wb/chat-settings.js';
import { mountNoticeLanguageSettings } from './wb/settings-notice-language.js';
import { mountSandboxDefaultSettings } from './wb/settings-sandbox-default.js';
import { mountTimezoneSettings } from './wb/settings-timezone.js';
import { mountWorkbench } from './wb/shell.js';
import { watchHeader } from './wb/header-fit.js';
import { createMemoryScope, leaveMemoryConflict, memoryFileScope, memoryGroupLabel, memoryUpkeepNotice, memoryWriteMessage, saveMemoryOnce, captureMemorySave, memorySaveCurrent, memorySaveOwnerCurrent, memorySaveAppliedCurrent, applyMemorySave, applyMemoryWriteAccess, renderMemoryPreservingEditor } from './wb/memory-scope.js';
import { createRemoteAccess } from './wb/remote-access.js';
import { mountPagedList } from './wb/paged-list.js';
import { groupObservable, instanceStatusText, markCurrentTab, observeTheme, tabForPath, wbWritable } from './wb/view-mode.js';
import { observerPageUsable, observerRecoveryReason, viewedAccess, runningObserverGroups, observerGroupRow, observerGroupName, observerLeaseTarget, observerLeaseMatches, observerFrameVisible, switchObserverTarget, observerTitleKey, observerNoticeHidden, observerSizeLabel, observerFrameWide, observerReturnPage } from './wb/observer-page.js';
import { actionConfirmOptions, actionConfirmText, bindActionControls, createPageActions } from './wb/page-actions.js';
import { watchScrollHint } from './wb/scroll-hint.js';
import { mountSchedule } from './wb/schedule.js';
import { createUsagePage } from './wb/usage.js';
import { createComponentsPage } from './wb/components-page.js';
import { ObserverHistory } from './observer-history.js';
import { validAgentSize, validObserverSize } from './observer-size.js';
import { setAssetRoot, getLocale, initI18n, t, renderI18n } from './i18n.js';
import { FLEET_PAGE_SIZE, fleetIconAction, fleetSelfFromSnapshot, handleFleetClick, renderFleetPage } from './agent-fleet.js';
import { createFleetSounds } from './fleet-sounds.js';
import { refreshDashboardState } from './state-refresh.js';
import { formatActionResult, actionFailureMessage, createActionFeedback, upgradeErrorMessage } from './action-result.js';
import { copyText, fallbackName, runtimeName } from './wb/plain-text.js';
import { countLabel } from './count-label.js';
import { avatarNode, createAvatarStore } from './wb/machine-avatar.js';
import { cropAvatarDialog } from './wb/avatar-crop.js';
import { createUnreadTitle } from './unread-title.js';

const BASE_PATH = document.documentElement.dataset.basePath || '';
const ASSET_ROOT = `${BASE_PATH}/_assets`;
setAssetRoot(ASSET_ROOT);

// When served via the fleet proxy (/fleet/<name>/) this page shows a REMOTE
// agent's detail. The remote's own /api/fleet must not drive the view (its
// fleet config is unrelated to the wall the viewer came from), and the header's
// machines icon returns to the parent dashboard root instead of an in-app view.
const REMOTE_AGENT_MATCH = BASE_PATH.match(/\/fleet\/([^/]+)$/);
const REMOTE_AGENT = REMOTE_AGENT_MATCH ? decodeURIComponent(REMOTE_AGENT_MATCH[1]) : null;
const PARENT_DASHBOARD_PATH = REMOTE_AGENT ? `${BASE_PATH.slice(0, REMOTE_AGENT_MATCH.index)}/` : null;
const FORM_AUTH_ROOT = draftAuthRoot(window.location, BASE_PATH);
consumeDraftReset({ document, location: window.location, base: BASE_PATH });
const draftAuth = createDraftAuth({ authRoot: FORM_AUTH_ROOT,
  onClear: scope => chatPage?.clearDrafts?.(scope) });
const draftFetch = draftAuth.fetch;
// Always this machine's Mine conversations, also while another machine is viewed through Fleet.
const refreshUnreadTitle = createUnreadTitle({ document, fetch: draftFetch,
  url: `${PARENT_DASHBOARD_PATH ?? `${BASE_PATH}/`}api/conversations?tab=mine&limit=1` });
const draftRestoreStore = createDraftRestoreStore({ document, location: window.location, base: BASE_PATH });
const composeDraftStore = createComposeRestoreStore({ document, location: window.location, base: BASE_PATH });
const REMOTE_ACCESS = document.documentElement.dataset.remoteAccess === 'admin' ? 'admin' : 'read';

const THEMES = ['light', 'dark', 'system'];
const THEME_KEY = 'zylos-dashboard-theme';
function effortLabel(level) { return t(`effort.${level}`) || level?.charAt(0).toUpperCase() + level?.slice(1) || ''; }

const state = {
  dashboardState: null,
  fleet: null,
  fleetSelf: null,
  sourceUpdatedAt: null,
  pollTimer: null,
  fleetFallbackTimer: null,
  fleetRenderPending: false,
  eventSource: null,
  multiAgent: false,
  fleetViewActive: false,
  fleetModeInitialized: false,
  remoteAgent: null,
  remoteMachineAccess: REMOTE_AGENT ? REMOTE_ACCESS : 'read',
  navigationGeneration: 0,
  observer: {
    status: null,
    lease: null,
    ws: null,
    iframe: null,
    channel: null,
    renewTimer: null,
    opening: false,
    endpointPrefix: null,
    generation: 0,
    statusGeneration: 0,
    lifecycleGeneration: 0,
    lifecyclePending: null,
    statusRequest: null,
    sizePending: null,
    group: undefined,
    groups: null,
    selectionGeneration: 0
  },
  memory: {
    ready: false,
    selectedPath: null,
    file: null,
    git: null,
    mode: 'rendered',
    loading: false,
    error: null,
    editing: false,
    draft: '',
    draftNotice: false,
    dirty: false,
    saving: false,
    conflict: null,
    conflictRetryText: '',
    liveNotice: null,
    draftTimer: null,
    liveCheckTimer: null,
    filePaneOpen: false
  }
};

const $ = (sel) => document.querySelector(sel);

function api(path) { return `${BASE_PATH}${path}`; }

// Machine avatars are read once per machine and version; a picture that arrives redraws where it shows.
const avatars = createAvatarStore({ fetch: (url, init) => draftFetch(url, init), onChange: () => {
  const hovering = window.matchMedia('(hover: hover)').matches && $('#agent-fleet-root')?.matches(':hover');
  if (hovering) state.fleetRenderPending = true; else renderFleet();
  renderIdentityChrome();
  if (fleetManageModal?._agents) renderFleetManage(fleetManageModal._agents);
} });

// ─── In-page remote agent viewing (#203 Option B) ───
// While a remote agent is being viewed, agent-scoped data paths are re-rooted
// at the server-side proxy (/fleet/<name>/api/...). Fleet-wall data and auth
// endpoints always come from our own dashboard root. In the standalone remote
// document (REMOTE_AGENT mode) BASE_PATH already targets the remote, so
// state.remoteAgent stays null there and these helpers pass through.
function remotePrefix() {
  return state.remoteAgent ? `/fleet/${encodeURIComponent(state.remoteAgent)}` : '';
}

function agentPath(path) {
  if (!state.remoteAgent) return path;
  if (!path.startsWith('/api/') || path.startsWith('/api/fleet?')) return path;
  return `${remotePrefix()}${path}`;
}

function observerEndpoint(path) {
  return state.remoteAgent ? api(`${remotePrefix()}${path}`) : api(path);
}

// The machine being viewed and its key's access; read-only state and the observer page both come from here.
function viewedMachine() {
  return viewedAccess({ remoteAgent: state.remoteAgent, remoteAccess: state.remoteMachineAccess, pageRemoteAgent: REMOTE_AGENT });
}

const remoteAccess = createRemoteAccess({
  viewingRemote: () => viewedMachine().viewingRemote,
  chatTab: () => document.querySelector('.tab[data-tab="chat"]'),
  activeTab: () => activeTabName(),
  openTab: name => activateTab?.(name),
  onChange: () => {
    if (remoteAccess.closed()) chatPage?.blockRemote();
    workbench?.setViewDetail();
  }
});

function remoteIsReadOnly() {
  const viewed = viewedMachine();
  return viewed.viewingRemote && viewed.access !== 'admin';
}

function viewedAgentName() {
  return state.remoteAgent || REMOTE_AGENT || state.dashboardState?.agent?.name || '';
}

// ─── Theme ───
let stopTheme;
function initTheme(theme) {
  let stored;
  try { stored = localStorage.getItem(THEME_KEY); } catch {}
  const selected = THEMES.includes(theme) ? theme : THEMES.includes(stored) ? stored : 'light';
  stopTheme?.();
  stopTheme = observeTheme(selected, value => {
    document.documentElement.dataset.theme = value;
    for (const meta of document.querySelectorAll('meta[name="theme-color"][data-theme]')) {
      meta.media = meta.dataset.theme === value ? 'all' : 'not all';
    }
    usagePage?.setViewDetail();
    workbench?.setViewDetail();
  });
  try { localStorage.setItem(THEME_KEY, selected); } catch {}
  const button = document.querySelector('#wb-theme-toggle');
  if (button) {
    button.onclick = () => initTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  }
}

function tok(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return '--';
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
}

function ageSec(ts) {
  if (!ts) return null;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  return Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
}

function fmtAge(ts) {
  const a = ageSec(ts);
  if (a === null) return '--';
  if (a < 2) return t('time.just_now');
  if (a < 60) return t('time.seconds', { count: a });
  if (a < 3600) return t('time.minutes', { m: Math.floor(a / 60), s: a % 60 });
  const h = Math.floor(a / 3600);
  const m = Math.floor((a % 3600) / 60);
  return m > 0 ? t('time.hours', { h, m }) : t('time.hours_exact', { h });
}

function esc(v) {
  return String(v ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function agentFleetLabels() {
  const fleet = key => t('wb.fleet.' + key);
  return {
    ...Object.fromEntries(['title', 'subtitle', 'manage', 'shortAuth', 'shortDown', 'shortVersion', 'fixAuth', 'fixDown', 'fixVersion', 'lastSeen',
      'todayWeek', 'groups', 'host', 'rate7d', 'quotaRemaining', 'quotaUnknown', 'self', 'modeMulti', 'modeSingle', 'modeUnknown', 'refresh', 'readOnly', 'admin',
      'machine', 'running', 'condition', 'quota', 'listGroups', 'listGroupsOne', 'listWorking', 'listLastSeen', 'listProblemCount', 'listProblemCountOne',
      'listQuota', 'listToday', 'moreUnlisted',
      'pageRange', 'pagination', 'previousPage', 'nextPage', 'pool', 'empty', 'runningGroups', 'runningGroupsOne', 'allNormal', 'summaryUnavailable', 'moreProblems', 'moreProblemsOne', 'autoRestarts', 'autoRestartsOne', 'groupDuration'].map(key => [key, fleet(key)])),
    groupStates: Object.fromEntries(['busy', 'waiting', 'error', 'idle', 'unknown', 'no_response'].map(key => [key, fleet('state.' + key)])),
    problemReasons: Object.fromEntries(['auth_failed', 'start_failed', 'no_response'].map(key => [key, fleet('reason.' + key)])),
    busy: t('agent_fleet.busy'),
    idle: t('agent_fleet.idle'),
    unknown: t('value.unknown'),
    ...Object.fromEntries(['sleeping', 'waking', 'wake_overdue', 'auth_wait', 'rate_wait', 'reclaiming', 'switching'].map(key => [key, t(`agent_fleet.${key}`)])),
    stuck: t('agent_fleet.stuck'),
    offline: t('agent_fleet.offline'),
    unreachable: t('agent_fleet.unreachable'),
    versionUnsupported: t('agent_fleet.version_unsupported'),
    authFailed: t('agent_fleet.auth_failed'),
    slow: t('agent_fleet.slow'),
    degraded: t('agent_fleet.degraded'),
    stale: t('agent_fleet.stale'),
    linkLatency: t('agent_fleet.link_latency'),
    linkDegraded: t('agent_fleet.link_degraded'),
    reasonLabels: {
      timeout: t('agent_fleet.timeout'),
      conn_refused: t('agent_fleet.conn_refused'),
      bad_payload: t('agent_fleet.bad_payload'),
      stale: t('agent_fleet.stale_data')
    },
    dailyCost: t('cost.today'),
    weeklyCost: t('cost.7d'),
  };
}


// ─── Render: Info Bar ───
// The viewed machine's avatar, once its instance data has been read (null before).
function viewedMachineAvatar(size) {
  const name = viewedAgentName(), agent = state.dashboardState?.agent;
  return name && agent ? avatarNode(document, { name, color: agent.color, size,
    src: avatars.src(api(agentPath('/api/instance/avatar')), agent.avatar_version ?? null) }) : null;
}

// The header's instance name and Core version, both the viewed instance's.
function renderIdentityChrome() {
  const nameEl = $('#tab-bar-agent-name');
  if (nameEl) {
    const name = viewedAgentName();
    // A machine opened from the fleet also shows its avatar before its name.
    const avatar = viewedMachine().viewingRemote ? viewedMachineAvatar('xs') : null;
    if (avatar) {
      const text = document.createElement('span'); text.className = 'wb-brand-name'; text.textContent = name;
      nameEl.replaceChildren(avatar, text);
    } else nameEl.textContent = name;
    nameEl.hidden = !name;
  }
  // dashboardState is the viewed instance's own state (cleared while switching), like the name above.
  renderBrandVersion($('#tab-bar-core-version'), state.dashboardState?.versions);
  if (!viewedMachine().viewingRemote) localCoreVersion = coreVersion(state.dashboardState?.versions) ?? localCoreVersion;
  renderSettingsMachine();
  mobileNavigation?.sync();
}

function renderInfoBar() {
  renderIdentityChrome();
  refreshSettingsVersion();
}

// ─── Render: State ───
function syncAccessControls() {
  remoteAccess.sync();
  mobileNavigation?.sync();
}


// Native title tooltips (e.g. the context chip) need the element under the
// cursor to survive ~1s, but the wall re-renders about once per second while
// any agent is busy (#188) and renderFleet() rebuilds the grid's DOM. Freeze
// rendering while the pointer is over the grid; apply the newest payload on
// leave. Side benefit: tiles don't jump while being read.
function setFleet(payload, { force = false } = {}) {
  fleetSounds?.handleFleet(payload);
  state.fleet = payload;
  const modeChanged = state.fleetModeInitialized ? syncLiveFleetMode(payload.summary) : false;
  const hovering = window.matchMedia('(hover: hover)').matches && $('#agent-fleet-root')?.matches(':hover');
  state.fleetRenderPending = hovering && !modeChanged && !force;
  if (!state.fleetRenderPending) renderFleet();
}

let fleetAccessRequest = 0;
async function refreshViewedMachineAccess(name) {
  const request = ++fleetAccessRequest;
  try {
    const params = new URLSearchParams({ name, limit: '1' });
    const root = PARENT_DASHBOARD_PATH ?? api('/');
    const response = await draftFetch(`${root}api/fleet?${params}`, { cache: 'no-store' });
    if (!response.ok) return;
    const data = await response.json();
    if (request !== fleetAccessRequest || (state.remoteAgent ?? REMOTE_AGENT) !== name) return;
    const access = data.items[0]?.access === 'admin' ? 'admin' : 'read';
    const accessChanged = access !== state.remoteMachineAccess;
    state.remoteMachineAccess = access;
    // The address this machine reaches it at: the viewed page cannot know it from its own data.
    state.remoteMachineAddress = data.items[0]?.base_url ?? null;
    renderSettingsMachine();
    // Admin access found after Settings opened: load the keys and hosting it now allows.
    if (accessChanged && activeTabName() === 'settings') {
      settingsHosts?.refresh();
      if (!remoteIsReadOnly()) keyList?.refresh({ first: true });
    }
    refreshSettingsLocks();
    syncComponentsTab();
    if (activeTabName() === 'components' && !componentsAvailable()) activateTab?.('overview');
    syncAccessControls();
    renderObserverPage();
    renderMemory();
  } catch { /* Keep the last known access. The proxy enforces authorization. */ }
}

let fleetSounds = null;

function initFleetSounds() {
  fleetSounds = createFleetSounds({
    button: $('#fleet-sound-toggle'),
    labels: () => ({
      soundOn: t('agent_fleet.sound_on'),
      soundOff: t('agent_fleet.sound_off')
    })
  });
}

function initFleetHoverPause() {
  const root = $('#agent-fleet-root');
  if (!root) return;
  root.addEventListener('mouseleave', () => {
    if (state.fleetRenderPending) renderFleet();
    state.fleetRenderPending = false;
  });
}

const fleetLayoutStorageKey = 'zylos-dashboard-fleet-view';
let fleetLayout = 'cards';
let fleetPage = 1;
let fleetCursors = [null];
let fleetRequest = null;
let fleetPaging = false;
let fleetRefreshPending = false;
let latestFleetPush = null;

function renderFleet() {
  const container = $('#agent-fleet-root');
  if (!container) return;
  renderFleetPage(container, state.fleet, {
    t, fmtAge, basePath: BASE_PATH, labels: agentFleetLabels(), self: state.fleetSelf,
    layout: fleetLayout, page: fleetPage, avatarSrc: avatars.src
  });
  $('#fleet-layout')?.setAttribute('aria-label', t('wb.fleet.layout'));
  for (const button of document.querySelectorAll('#fleet-layout button')) {
    button.setAttribute('aria-pressed', String(button.dataset.fleetLayout === fleetLayout));
  }
  const updated = $('#fleet-updated');
  if (updated) updated.textContent = fmtAge(state.fleet?.updated_at);
  fleetSounds?.refreshLabels();
}

// Account quota metadata for this machine; group statistics are supplied by the Fleet API.
async function refreshFleetSelf() {
  try {
    state.fleetSelf = fleetSelfFromSnapshot(await readGroupSnapshot(fetchJson));
  } catch { state.fleetSelf = null; }
}

function renderAll() {
  renderI18n();
  state.observer.history?.refreshLabels();
  initFleetManageButton();
  if (settingsPage) {
    settingsPage.relabel();
    settingsNoticeLanguage?.refreshLocks();
    settingsSandboxDefault?.refreshLocks();
    for (const relabel of settingsLists) relabel();
    refreshSettingsVersion();
  }
  renderInfoBar();
  syncAccessControls();
  renderObserverPage();
  renderFleet();
  renderMemory();
}

// ─── Data fetching ───
async function fetchJson(path) {
  const r = await draftFetch(api(agentPath(path)), { cache: 'no-store' });
  if (r.status === 401) {
    window.location.href = api('/login');
    throw new Error('unauthorized');
  }
  if (!r.ok) throw new Error(`${path} ${r.status}`);
  return r.json();
}

async function fetchAgentJson(path) {
  return requestAgentJson(path, { cache: 'no-store' });
}

async function requestAgentJson(path, options = {}) {
  const r = await draftFetch(api(agentPath(path)), {
    cache: 'no-store',
    ...options,
    headers: {
      ...(options.headers || {})
    }
  });
  if (r.status === 401) {
    window.location.href = api('/login');
    throw new Error('unauthorized');
  }
  if (!r.ok) {
    let payload = {};
    try { payload = await r.json(); } catch { /* ignore non-json errors */ }
    const err = new Error(upgradeErrorMessage(payload.error, t) || `${path} ${r.status}`);
    err.status = r.status;
    err.code = payload.error?.code || null;
    err.current = payload.current || null;
    err.result = payload;
    throw err;
  }
  return r.json();
}

const memoryScopeView = createMemoryScope({
  document, root: $('#memory-scope'), chartsRoot: $('#memory-charts'), listRoot: $('#memory-tree'),
  summaryRoot: $('#memory-summary'), t,
  request: fetchAgentJson, getFile: () => state.memory.file,
  identity: () => state.remoteAgent ?? REMOTE_AGENT ?? 'local',
  onChange: () => renderMemory(), onFile: path => { state.memory.filePaneOpen = true; window.scrollTo(0, 0); return openMemoryFile(path).catch(() => {}); },
  selectedPath: () => state.memory.selectedPath,
  fileTitle: node => [node.path, fmtBytes(node.size_bytes), fmtAge(node.mtime)].filter(Boolean).join(' · '),
  sizeText: fmtBytes,
});
window.addEventListener('pagehide', () => memoryScopeView.destroy());
// The detail level can be set after the memory page first drew (on load, or from the header switch);
// redraw so the summary line, technical charts and commit details follow it.
if (window.MutationObserver) {
  new MutationObserver(() => { if (state.memory?.ready) renderMemoryPreservingEditor(renderMemory, document); })
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-detail'] });
}
// Copy buttons on Markdown code blocks: memory, components, terminal history and conversations.
installCodeCopy(document, t, copyText);
document.addEventListener('dashboard-locale-change', () => { if (state.memory?.ready) renderMemoryPreservingEditor(renderMemory, document); });

function resetMemoryState() {
  if (state.memory?.draftTimer) clearTimeout(state.memory.draftTimer);
  stopMemoryLiveCheck();
  state.memory = {
    ready: false,
    selectedPath: null,
    file: null,
    git: null,
    mode: 'rendered',
    loading: false,
    error: null,
    editing: false,
    draft: '',
    draftNotice: false,
    dirty: false,
    saving: false,
    conflict: null,
    conflictRetryText: '',
    liveNotice: null,
    draftTimer: null,
    liveCheckTimer: null,
    filePaneOpen: false
  };
}

function fmtBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n)) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function memoryStatusMessage(code) {
  const writeMessage = memoryWriteMessage(code, t);
  if (writeMessage) return writeMessage;
  if (code === 'insufficient_scope') return t('memory.error_scope');
  if (code === 'memory_file_too_large') return t('memory.error_too_large');
  if (code === 'unsupported_memory_file') return t('memory.error_unsupported');
  if (code === 'invalid_memory_path') return t('memory.error_invalid_path');
  if (code === 'memory_file_not_found') return t('memory.error_not_found');
  if (code === 'memory_conflict') return t('memory.error_conflict');
  if (code === 'memory_conflict_latest_failed') return t('memory.error_conflict_latest_failed');
  if (code === 'invalid_memory_write') return t('memory.error_invalid_write');
  return t('memory.error_generic');
}

function memoryAgentKey() {
  return state.remoteAgent || REMOTE_AGENT || 'local';
}

function memoryDraftKey(filePath = state.memory.selectedPath) {
  if (!filePath) return null;
  return `zylos.memoryDraft.${memoryAgentKey()}.${filePath}`;
}

function saveMemoryDraft() {
  const key = memoryDraftKey();
  if (!key) return;
  try {
    if (state.memory.dirty) localStorage.setItem(key, state.memory.draft || '');
    else localStorage.removeItem(key);
  } catch {
    // Draft persistence is best-effort.
  }
}

function scheduleMemoryDraftSave() {
  if (state.memory.draftTimer) clearTimeout(state.memory.draftTimer);
  state.memory.draftTimer = setTimeout(() => {
    state.memory.draftTimer = null;
    saveMemoryDraft();
  }, 500);
}

function flushMemoryDraftSave() {
  if (state.memory?.draftTimer) {
    clearTimeout(state.memory.draftTimer);
    state.memory.draftTimer = null;
    saveMemoryDraft();
  }
}

function readMemoryDraft(filePath) {
  const key = memoryDraftKey(filePath);
  if (!key) return null;
  try {
    const value = localStorage.getItem(key);
    return value == null ? null : value;
  } catch {
    return null;
  }
}

function clearMemoryDraft(filePath = state.memory.selectedPath) {
  if (state.memory?.draftTimer) {
    clearTimeout(state.memory.draftTimer);
    state.memory.draftTimer = null;
  }
  const key = memoryDraftKey(filePath);
  if (!key) return;
  try { localStorage.removeItem(key); } catch { /* best-effort */ }
}

function stopMemoryLiveCheck() {
  if (state.memory?.liveCheckTimer) {
    clearInterval(state.memory.liveCheckTimer);
    state.memory.liveCheckTimer = null;
  }
}

function startMemoryLiveCheck() {
  stopMemoryLiveCheck();
  if (!state.memory.editing || !state.memory.file || state.memory.conflict || remoteIsReadOnly()) return;
  state.memory.liveCheckTimer = setInterval(() => {
    checkMemoryLiveSha().catch(() => {});
  }, 20_000);
}

async function checkMemoryLiveSha() {
  const file = state.memory.file;
  if (!state.memory.editing || !file?.path || state.memory.conflict || state.memory.saving || document.hidden) return;
  const latest = await fetchAgentJson(`/api/memory/file?path=${encodeURIComponent(file.path)}`);
  if (isCompleteMemoryFile(latest) && latest.sha256 !== file.sha256) {
    state.memory.liveNotice = latest;
    state.memory.conflict = buildMemoryConflict(latest, state.memory.draft, state.memory.draft);
    stopMemoryLiveCheck();
    renderMemory();
  }
}

/** The default file: identity.md, else the first readable Markdown file at the memory root, else any readable one. */
function preferredMemoryPath(rows) {
  const files = (rows ?? []).filter(row => row.type === 'file' && row.renderable);
  return files.find(f => f.path === 'identity.md')?.path ||
    files.find(f => f.path?.endsWith('.md'))?.path ||
    files[0]?.path ||
    null;
}

// Feather chevrons-down-up / chevrons-up-down for the fold-all toggle.

let markdownRenderer = null;
let memoryMarkdownRenderer = null;

function renderMarkdown(text) {
  markdownRenderer ??= createMarkdownRenderer(window.markdownit, t);
  return markdownHtml(markdownRenderer, text, esc);
}

function renderMemoryMarkdown(text) {
  memoryMarkdownRenderer ??= createMarkdownRenderer(window.markdownit, t, { referenceLinks: false });
  return markdownHtml(memoryMarkdownRenderer, text, esc);
}

function isCompleteMemoryFile(value) {
  return !!value &&
    typeof value === 'object' &&
    typeof value.path === 'string' &&
    typeof value.sha256 === 'string' &&
    typeof value.text === 'string';
}

function memoryLineDiff(a, b) {
  const left = String(a || '').split('\n');
  const right = String(b || '').split('\n');
  const rows = [];
  let prefix = 0;
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) {
    rows.push({ type: 'same', text: left[prefix] });
    prefix++;
  }

  let leftEnd = left.length - 1;
  let rightEnd = right.length - 1;
  const suffix = [];
  while (leftEnd >= prefix && rightEnd >= prefix && left[leftEnd] === right[rightEnd]) {
    suffix.unshift({ type: 'same', text: left[leftEnd] });
    leftEnd--;
    rightEnd--;
  }

  const leftMid = left.slice(prefix, leftEnd + 1);
  const rightMid = right.slice(prefix, rightEnd + 1);
  if (leftMid.length * rightMid.length > 1_000_000) {
    if (leftMid.length || rightMid.length) {
      rows.push({
        type: 'summary',
        text: t('memory.diff_degraded', { mine: leftMid.length, theirs: rightMid.length })
      });
      for (const line of leftMid.slice(0, 80)) rows.push({ type: 'mine', text: line });
      for (const line of rightMid.slice(0, 80)) rows.push({ type: 'theirs', text: line });
    }
    return rows.concat(suffix);
  }

  const dp = Array.from({ length: leftMid.length + 1 }, () => Array(rightMid.length + 1).fill(0));
  for (let i = leftMid.length - 1; i >= 0; i--) {
    for (let j = rightMid.length - 1; j >= 0; j--) {
      dp[i][j] = leftMid[i] === rightMid[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < leftMid.length || j < rightMid.length) {
    if (i < leftMid.length && j < rightMid.length && leftMid[i] === rightMid[j]) {
      rows.push({ type: 'same', text: leftMid[i] });
      i++;
      j++;
    } else if (j < rightMid.length && (i >= leftMid.length || dp[i][j + 1] >= dp[i + 1][j])) {
      rows.push({ type: 'theirs', text: rightMid[j++] });
    } else if (i < leftMid.length) {
      rows.push({ type: 'mine', text: leftMid[i++] });
    }
  }
  return rows.concat(suffix);
}

function buildMemoryConflict(theirs, mine, manual = mine) {
  return {
    theirs,
    mine: String(mine || ''),
    manual: String(manual || ''),
    diff: memoryLineDiff(mine, theirs?.text || '')
  };
}

function renderMemoryConflict(conflict) {
  if (!conflict) return '';
  const diff = conflict.diff || [];
  const truncated = diff.length > 240;
  const rows = diff.slice(0, 240).map(row =>
    `<div class="memory-diff-row ${row.type}"><span>${row.type === 'same' ? ' ' : row.type === 'mine' ? '-' : row.type === 'theirs' ? '+' : '!'}</span><code>${esc(row.text)}</code></div>`
  ).join('');
  const notice = truncated ? `<div class="memory-diff-note">${esc(countLabel(t, 'memory.diff_truncated', diff.length - 240))}</div>` : '';
  return `<div class="wb-modal-bg memory-conflict-bg"><section class="memory-conflict wb-modal" id="memory-conflict" role="dialog" aria-modal="true">
    <div class="memory-conflict-head">
      <strong>${esc(t('memory.conflict_title'))}</strong>
      <span>${esc(t('memory.conflict_body'))}</span>
    </div>
    <div class="memory-diff">${rows}${notice}</div>
    <div class="memory-conflict-actions">
      <button class="wb-btn" type="button" data-memory-conflict="later">${esc(t('memory.conflict_later'))}</button>
      <span class="wb-grow"></span>
      <button class="wb-btn" type="button" data-memory-conflict="theirs">${esc(t('memory.take_theirs'))}</button>
      <button class="wb-btn" type="button" data-memory-conflict="manual">${esc(t('memory.manual_merge'))}</button>
      <button class="wb-btn wb-btn-danger" type="button" data-memory-conflict="mine">${esc(t('memory.use_mine'))}</button>
    </div>
  </section></div>`;
}

function renderMemoryContent() {
  const content = $('#memory-content');
  if (!content) return;
  const file = state.memory.file;
  if (!file) {
    content.innerHTML = `<p class="empty-state">${esc(t('memory.empty'))}</p>`;
    return;
  }
  if (state.memory.editing) {
    const conflict = renderMemoryConflict(state.memory.conflict);
    const notice = state.memory.draftNotice
      ? `<div class="memory-notice">${esc(t('memory.draft_restored'))} <button type="button" data-memory-discard-draft>${esc(t('memory.discard_draft'))}</button></div>`
      : '';
    const live = state.memory.liveNotice
      ? `<div class="memory-notice warning">${esc(t('memory.live_changed'))}</div>`
      : '';
    const retry = state.memory.error === 'memory_conflict_latest_failed'
      ? `<div class="memory-notice warning">${esc(t('memory.conflict_retry_body'))} <button type="button" data-memory-retry-conflict>${esc(t('memory.retry'))}</button></div>`
      : '';
    const upkeep = memoryUpkeepNotice(memoryScopeView.known())
      ? `<div class="memory-notice warning">${esc(t('wb.memory.upkeepConflict'))}</div>`
      : '';
    content.innerHTML = `${upkeep}${notice}${live}${retry}${conflict}<textarea class="memory-editor" id="memory-editor" spellcheck="false">${esc(state.memory.draft)}</textarea>`;
    const editor = $('#memory-editor');
    editor?.addEventListener('input', () => {
      state.memory.draft = editor.value;
      state.memory.dirty = state.memory.file ? state.memory.draft !== state.memory.file.text : true;
      state.memory.draftNotice = false;
      scheduleMemoryDraftSave();
      renderMemoryActions();
    });
    content.querySelector('[data-memory-discard-draft]')?.addEventListener('click', () => {
      clearMemoryDraft();
      state.memory.draft = state.memory.file?.text || '';
      state.memory.dirty = false;
      state.memory.draftNotice = false;
      clearMemoryDraft();
      renderMemory();
    });
    content.querySelector('[data-memory-retry-conflict]')?.addEventListener('click', () => {
      saveMemoryDraftToServer({ text: state.memory.conflictRetryText || state.memory.draft }).catch(() => {});
    });
    content.querySelectorAll('[data-memory-conflict]').forEach((btn) => {
      btn.addEventListener('click', () => resolveMemoryConflict(btn.dataset.memoryConflict).catch(() => {}));
    });
  } else if (state.memory.mode === 'raw' || !file.markdown) {
    content.innerHTML = `<pre class="memory-raw"><code>${esc(file.text)}</code></pre>`;
  } else {
    content.innerHTML = `<article class="memory-markdown">${renderMemoryMarkdown(file.text)}</article>`;
  }
}

function renderMemoryActions() {
  const file = state.memory.file;
  const editing = !!state.memory.editing;
  const editBtn = $('#memory-edit-btn');
  const saveBtn = $('#memory-save-btn');
  const resetBtn = $('#memory-reset-btn');
  if (editBtn) {
    editBtn.hidden = editing || !file || remoteIsReadOnly();
    editBtn.disabled = !file || state.memory.loading || state.memory.saving;
  }
  if (saveBtn) {
    saveBtn.hidden = !editing;
    saveBtn.disabled = state.memory.saving || !state.memory.dirty || !!state.memory.conflict;
    saveBtn.textContent = state.memory.saving ? t('memory.saving') : t('memory.save');
  }
  if (resetBtn) {
    resetBtn.hidden = !editing;
    resetBtn.disabled = state.memory.saving;
  }
  applyMemoryWriteAccess(editBtn, saveBtn, memoryScopeView.known(), file?.path);
  $('#memory-rendered-btn')?.toggleAttribute('disabled', editing);
  $('#memory-raw-btn')?.toggleAttribute('disabled', editing);
}

function renderMemory() {
  const tab = $('[data-tab="memory"]');
  const tree = $('#memory-tree');
  const title = $('#memory-file-title');
  const meta = $('#memory-meta');
  const status = $('#memory-status');
  const content = $('#memory-content');
  const renderedBtn = $('#memory-rendered-btn');
  const rawBtn = $('#memory-raw-btn');
  if (!tree || !title || !meta || !status || !content) return;

  const readOnly = remoteIsReadOnly();
  if (tab) {
    tab.disabled = readOnly;
    tab.title = readOnly ? t('memory.remote_read_only') : '';
  }
  renderedBtn?.classList.toggle('active', state.memory.mode === 'rendered');
  rawBtn?.classList.toggle('active', state.memory.mode === 'raw');
  $('#tab-memory')?.classList.toggle('memory-file-open', state.memory.filePaneOpen);
  renderMemoryActions();

  if (readOnly) {
    tree.innerHTML = '';
    title.classList.remove('wb-mono');
    title.textContent = t('memory.title');
    meta.textContent = '';
    status.textContent = t('memory.remote_read_only');
    status.hidden = false;
    content.innerHTML = '';
    renderMemoryActions();
    return;
  }

  if (state.memory.loading) {
    status.textContent = t('memory.loading');
    status.hidden = false;
  } else if (state.memory.error) {
    status.textContent = memoryStatusMessage(state.memory.error);
    status.hidden = false;
  } else {
    status.textContent = '';
    status.hidden = true;
  }

  const fold = $('#memory-fold');
  if (fold) {
    // Folds every open directory and group; with nothing open there is nothing to fold.
    fold.disabled = !memoryScopeView.anyExpanded();
    fold.innerHTML = '<i class="wb-ico wb-ico-fold" aria-hidden="true"></i>';
    fold.title = t('memory.collapse_all');
    fold.setAttribute('aria-label', fold.title);
  }

  const file = state.memory.file;
  const scopeTag = $('#memory-scope-tag');
  // Monospace marks a file path; the empty-state prompt is ordinary text.
  title.classList.toggle('wb-mono', Boolean(file));
  if (!file) {
    title.textContent = t('memory.select_file');
    meta.textContent = '';
    if (scopeTag) scopeTag.innerHTML = '';
  } else {
    title.textContent = `memory/${file.path}`;
    // Size and age for everyone; the hash and last commit belong to technical details.
    const commit = state.memory.git?.commit;
    const technical = document.documentElement.dataset.detail === 'technical';
    meta.innerHTML = [
      esc(fmtBytes(file.size_bytes)),
      esc(t('wb.memory.modified', { time: fmtAge(file.mtime) })),
      ...(technical ? [
        file.sha256 ? `<span class="wb-mono">sha ${esc(file.sha256.slice(0, 8))}</span>` : '',
        commit ? `<span class="wb-mono">${esc(commit.short_hash)} ${esc(commit.subject)}</span>` : esc(t('memory.no_commit')),
      ] : []),
    ].filter(Boolean).map(part => `<span>${part}</span>`).join('');
    if (scopeTag) {
      const scope = memoryFileScope(memoryScopeView.known(), file.path);
      if (scope.kind === 'unknown') scopeTag.innerHTML = '';
      else if (scope.kind === 'group') {
        scopeTag.innerHTML = `<button type="button" class="wb-tag wb-memory-tag" title="${esc(t('wb.schedule.openGroup'))}">${esc(t('wb.memory.scopeGroup', { name: memoryGroupLabel(scope.group, t) }))}</button>`;
        scopeTag.querySelector('button')?.addEventListener('click', () => openWorkbenchGroup(scope.group.sessionGroup));
      } else {
        scopeTag.innerHTML = `<span class="wb-tag">${esc(t(scope.kind === 'invalid' ? 'wb.memory.scopeInvalid' : 'wb.memory.scopeShared'))}</span>`;
      }
    }
  }
  renderMemoryContent();
  renderMemoryActions();
  memoryScopeView.render();
}

/** The file a link names: `/memory?file=<path>` opens it (and its folders) on loading the page. */
function memoryLinkPath() {
  if (tabForPath(window.location.pathname) !== 'memory') return null;
  return new URLSearchParams(window.location.search).get('file') || null;
}

async function loadMemoryTree({ force = false } = {}) {
  if (remoteIsReadOnly()) {
    renderMemory();
    return;
  }
  memoryScopeView.load().catch(() => {});
  if (state.memory.ready && !force) {
    renderMemory();
    return;
  }
  if (force) memoryScopeView.reload();
  state.memory.loading = true;
  state.memory.error = null;
  renderMemory();
  try {
    const linked = state.memory.ready ? null : memoryLinkPath();
    const rootList = await memoryScopeView.readRoot();
    if (rootList.error) throw Object.assign(new Error(rootList.error), { code: rootList.error });
    state.memory.ready = true;
    const selected = linked || state.memory.selectedPath || preferredMemoryPath(rootList.items);
    // A link names the file to read, so a phone shows that file rather than the list.
    if (linked) state.memory.filePaneOpen = true;
    // A link to a file that cannot be opened shows the usual failure, then the default file.
    if (selected && !(await openMemoryFile(selected)) && linked) {
      const fallback = preferredMemoryPath(rootList.items);
      if (fallback && fallback !== linked) {
        const failure = state.memory.error;
        await openMemoryFile(fallback);
        state.memory.error = failure;
      }
    }
  } catch (err) {
    state.memory.error = err.code || 'memory_browser_failed';
  } finally {
    state.memory.loading = false;
    renderMemory();
  }
}

async function openMemoryFile(filePath) {
  if (!filePath || remoteIsReadOnly()) return;
  flushMemoryDraftSave();
  stopMemoryLiveCheck();
  state.memory.selectedPath = filePath;
  state.memory.file = null;
  state.memory.git = null;
  state.memory.loading = true;
  state.memory.error = null;
  state.memory.editing = false;
  state.memory.draft = '';
  state.memory.draftNotice = false;
  state.memory.dirty = false;
  state.memory.conflict = null;
  state.memory.conflictRetryText = '';
  state.memory.liveNotice = null;
  renderMemory();
  try {
    const encoded = encodeURIComponent(filePath);
    const [file, git] = await Promise.all([
      fetchAgentJson(`/api/memory/file?path=${encoded}`),
      fetchAgentJson(`/api/memory/git?path=${encoded}`).catch(() => ({ commit: null }))
    ]);
    state.memory.file = file;
    state.memory.git = git;
    state.memory.error = null;
    memoryScopeView.revealFile(file).catch(() => {});
    // The address names a file the reader opened (or a link named), so a refresh or a copied link opens it again;
    // the default file shown on arrival is not named, so a refresh on a phone stays on the list. No history entry.
    if (state.memory.filePaneOpen && activeTabName() === 'memory' && tabForPath(window.location.pathname) === 'memory') {
      window.history.replaceState(window.history.state, '', api(`${remotePrefix()}/memory?file=${encodeURIComponent(file.path)}`));
    }
    const draft = readMemoryDraft(file.path);
    if (draft != null && draft !== file.text) {
      state.memory.editing = true;
      state.memory.draft = draft;
      state.memory.draftNotice = true;
      state.memory.dirty = true;
      startMemoryLiveCheck();
    } else if (draft != null) {
      clearMemoryDraft(file.path);
    }
    return true;
  } catch (err) {
    state.memory.error = err.code || 'memory_browser_failed';
    return false;
  } finally {
    state.memory.loading = false;
    renderMemory();
  }
}

function startMemoryEdit() {
  if (!state.memory.file || remoteIsReadOnly()) return;
  state.memory.editing = true;
  state.memory.draft = state.memory.draft || state.memory.file.text || '';
  state.memory.dirty = state.memory.draft !== state.memory.file.text;
  state.memory.conflict = null;
  state.memory.liveNotice = null;
  startMemoryLiveCheck();
  renderMemory();
}

function resetMemoryEdit() {
  if (!state.memory.file) return;
  state.memory.editing = false;
  state.memory.draft = '';
  state.memory.draftNotice = false;
  state.memory.dirty = false;
  state.memory.conflict = null;
  state.memory.conflictRetryText = '';
  state.memory.liveNotice = null;
  clearMemoryDraft();
  stopMemoryLiveCheck();
  renderMemory();
}

async function saveMemoryDraftToServer({ text = state.memory.draft, sha256 = state.memory.file?.sha256 } = {}) {
  const file = state.memory.file;
  if (!file?.path || !sha256) return;
  const captured = captureMemorySave(state.memory);
  if (!captured) return;
  flushMemoryDraftSave();
  state.memory.saving = true;
  state.memory.error = null;
  renderMemoryActions();
  try {
    const saved = await saveMemoryOnce({ request: requestAgentJson, readFile: fetchAgentJson,
      path: file.path, text, sha256, isCurrent: () => memorySaveCurrent(captured, state.memory) });
    if (!saved) return;
    if (!applyMemorySave(captured, state.memory, saved, memoryScopeView.updateFile)) return;
    saveMemoryDraft();
    const git = await fetchAgentJson(`/api/memory/git?path=${encodeURIComponent(saved.path)}`).catch(() => ({ commit: null }));
    if (!memorySaveAppliedCurrent(captured, state.memory, saved)) return;
    state.memory.git = git;
  } catch (err) {
    if (!memorySaveCurrent(captured, state.memory)) return;
    if (err.code === 'memory_conflict') {
      const latest = await fetchAgentJson(`/api/memory/file?path=${encodeURIComponent(file.path)}`).catch(() => null);
      if (!memorySaveCurrent(captured, state.memory)) return;
      if (isCompleteMemoryFile(latest)) {
        state.memory.conflict = buildMemoryConflict(latest, state.memory.draft, state.memory.draft);
        state.memory.liveNotice = latest;
        state.memory.conflictRetryText = '';
      } else {
        state.memory.conflict = null;
        state.memory.conflictRetryText = state.memory.draft;
        state.memory.error = 'memory_conflict_latest_failed';
        renderMemoryPreservingEditor(renderMemory, document);
        return;
      }
    }
    state.memory.error = err.code || 'memory_browser_failed';
    renderMemoryPreservingEditor(renderMemory, document);
  } finally {
    if (memorySaveOwnerCurrent(captured, state.memory)) {
      state.memory.saving = false;
      renderMemoryPreservingEditor(renderMemory, document);
    }
  }
}

async function resolveMemoryConflict(action) {
  const conflict = state.memory.conflict;
  if (action === 'later') {
    leaveMemoryConflict(state.memory);
    renderMemoryPreservingEditor(renderMemory, document);
    return;
  }
  if (!isCompleteMemoryFile(conflict?.theirs)) return;
  if (action === 'theirs') {
    state.memory.file = conflict.theirs;
    state.memory.draft = conflict.theirs.text;
    state.memory.dirty = false;
    state.memory.editing = false;
    state.memory.conflict = null;
    state.memory.conflictRetryText = '';
    state.memory.liveNotice = null;
    clearMemoryDraft(conflict.theirs.path);
    state.memory.git = await fetchAgentJson(`/api/memory/git?path=${encodeURIComponent(conflict.theirs.path)}`).catch(() => ({ commit: null }));
    renderMemory();
    return;
  }
  const text = action === 'manual' ? state.memory.draft : conflict.mine;
  await saveMemoryDraftToServer({ text, sha256: conflict.theirs.sha256 });
}

let remoteAccessRequest = 0;
async function refreshRemoteAccess() {
  if (!viewedMachine().viewingRemote) return;
  const target = observerTargetKey(), request = ++remoteAccessRequest;
  try {
    const settings = await fetchAgentJson('/api/settings/chat');
    if (target !== observerTargetKey() || request !== remoteAccessRequest) return;
    remoteAccess.noteState(settings);
    remoteAccess.sync();
  } catch { /* Request refusals still close the remote conversation and terminal entries. */ }
}

async function refreshState() {
  void refreshRemoteAccess();
  const previousZone = instanceZone(), zoneWasReady = instanceZoneReady();
  const data = await refreshDashboardState(state, fetchJson);
  // Time metadata corrects the visible clock immediately, even while pointer hover
  // postpones ordinary Fleet payload repaints. It can survive a newer SSE snapshot.
  if (instanceZoneReady() && (!zoneWasReady || previousZone !== instanceZone())) { renderFleet(); pairingCard?.refreshTimes(); }
  if (!data) return;
  state.sourceUpdatedAt = data.updated_at || new Date().toISOString();
  settingsDefaults?.applyInstance(state.dashboardState);
  renderInfoBar();
  syncAccessControls();
  renderObserverPage();
}

function refreshFleet({ self = true } = {}) {
  if (REMOTE_AGENT) return Promise.resolve(null);
  if (fleetPaging) return Promise.resolve(state.fleet);
  if (!fleetRequest) {
    const current = fleetPage;
    fleetRequest = Promise.all([readFleetPage(current), self && state.fleetViewActive ? refreshFleetSelf() : null])
      .then(([page]) => {
        setFleet(page, { force: current !== fleetPage });
        return page;
      }).finally(() => {
        fleetRequest = null;
        if (fleetRefreshPending) refreshPushedFleet();
      });
  }
  return fleetRequest;
}

function refreshPushedFleet() {
  if (!shouldReceiveFleetEvents()) { fleetRefreshPending = false; return; }
  fleetRefreshPending = Boolean(fleetPaging || fleetRequest);
  if (!fleetRefreshPending) void refreshFleet({ self: false }).catch(() => {});
}

async function readFleetPage(target) {
  while (true) {
    const params = new URLSearchParams({ limit: String(FLEET_PAGE_SIZE) });
    const cursor = fleetCursors[target - 1];
    if (cursor) params.set('cursor', cursor);
    try {
      const pushAtStart = latestFleetPush;
      const page = await requestAgentJson(`/api/fleet?${params}`);
      if (target > 1 && page.items.length === 0) { target--; continue; }
      fleetPage = target;
      fleetCursors.length = target;
      // A push that arrived during this read owns the newer fleet totals.
      return latestFleetPush === pushAtStart ? page : { ...page, ...latestFleetPush };
    } catch (error) {
      if (!cursor || error.code !== 'invalid_cursor') throw error;
      target = 1;
    }
  }
}

function setObserverNotice(message, status = 'idle') {
  const notice = $('#observer-notice');
  if (!notice) return;
  notice.textContent = message;
  notice.dataset.state = status;
  const frameShell = $('#observer-frame')?.parentElement;
  if (frameShell && status === 'error' && !state.observer.lease) frameShell.hidden = true;
}

// Observer page frame follows the selected group's current identity.
function observerPageAvailable(status = state.observer.status) {
  return observerPageUsable(status, viewedMachine());
}
function renderObserverPage() {
  const status = state.observer.status, available = observerPageAvailable(status), focus = state.observer.focus;
  const empty = $('#observer-empty'), main = $('#observer-main');
  if (!empty || !main) return;
  empty.hidden = available; main.hidden = !available;
  $('#observer-empty-title').textContent = t(observerRecoveryReason(status) ? 'wb.observer.recovery' : status?.state === 'installed' ? 'wb.observer.disabled' : 'wb.observer.notInstalled');
  $('#observer-empty-back').hidden = !focus;
  $('#observer-back').hidden = !focus;
  const group = state.observer.group;
  const row = observerGroupRow(state.observer.groups, group);
  const multi = status?.sessionMode === 'multi';
  const groupName = group === undefined && multi ? t('wb.observer.chooseGroup') : observerGroupName(row, group, t('wb.term.origin'), t);
  const hasTarget = status && Object.hasOwn(status, 'target') ? Boolean(status.target) : Boolean(state.originGroup?.live);
  $('#observer-title').textContent = t(observerTitleKey({ focus, hasTarget, multi }), { name: groupName });
  const target = $('#observer-target');
  target.replaceChildren();
  const run = status?.target?.runId;
  if (run) { const id = document.createElement('span'); id.className = 'wb-mono'; id.textContent = run; target.append(t('wb.observer.run') + ' ', id, ' · '); }
  if (group !== undefined || !multi) {
    const key = document.createElement('span'); key.className = 'wb-mono'; key.textContent = group ?? 'origin'; target.append(key);
  }
  const picker = $('#observer-group-picker'), select = $('#observer-group-select');
  if (picker && select) {
    picker.hidden = !multi || Boolean(focus);
    const more = $('#observer-group-more'), groups = state.observer.groups;
    if (more) {
      more.hidden = !groups?.nextCursor;
      more.disabled = Boolean(groups?.loading);
    }
    const options = [{ value: '', label: t('wb.observer.chooseGroup') }];
    const rows = runningObserverGroups(state.observer.groups);
    if (group !== undefined && !rows.some(item => (item.sessionGroup ?? 'origin') === group)) {
      options.push({ value: group, label: observerGroupName(row, group, t('wb.term.origin'), t) });
    }
    for (const item of rows) options.push({ value: item.sessionGroup ?? 'origin', label: observerGroupName(item, item.sessionGroup, t('wb.term.origin'), t) });
    const signature = JSON.stringify(options);
    if (select.dataset.options !== signature) {
      select.replaceChildren(...options.map(item => {
        const option = document.createElement('option'); option.value = item.value; option.textContent = item.label; return option;
      }));
      select.dataset.options = signature;
    }
    select.value = group ?? '';
  }
  const choose = multi && group === undefined;
  const idle = available && !choose && !hasTarget && !state.observer.historyMode;
  $('#observer-notice-history').hidden = !idle;
  const frameShell = $('#observer-frame')?.parentElement;
  if (frameShell) frameShell.hidden = !observerFrameVisible({ historyMode: state.observer.historyMode, choosing: choose, idle, lease: state.observer.lease, noticeState: $('#observer-notice')?.dataset.state });
  const noticeRow = $('.wb-o-notice');
  if (noticeRow) noticeRow.hidden = observerNoticeHidden({ historyMode: state.observer.historyMode, choosing: choose, runningCount: runningObserverGroups(state.observer.groups).length });
  if (available && !state.observer.lease && !state.observer.historyMode) {
    if (choose) setObserverNotice(t(runningObserverGroups(state.observer.groups).length ? 'wb.observer.chooseGroup' : 'wb.observer.noRunningGroups'), 'idle');
    else if (idle && !state.observer.intent) setObserverNotice(t('wb.observer.noSession'), 'idle');
  }
}

function leaveObserverFocus() {
  const key = state.observer.focus;
  state.observer.focus = null;
  if (!key) return;
  const opened = state.observer.returnPage === 'chat' ? openConversationGroup(key, { groupDetail: true }) : openWorkbenchGroup(key);
  Promise.resolve(opened).catch(() => {});
}
/** From a group's detail: observe only that group, with a way back to its detail. */
async function openObserverFor(key, view = 'live', { focus = true } = {}) {
  return switchObserverTarget(state.observer, {
    identity: () => observerEndpoint('/api/observer'),
    disconnect: () => closeObserver({ release: true }),
    apply: () => {
      state.observer.returnPage = observerReturnPage(activeTabName());
      state.observer.group = key === null ? 'origin' : key;
      state.observer.focus = focus && key !== undefined ? key ?? 'origin' : null;
      state.observer.status = state.observer.status ? { ...state.observer.status, target: null, agentSize: null } : null;
      document.querySelector(`[data-observer-view="${view === 'history' ? 'history' : 'live'}"]`)?.click();
      activateTab('observer', true);
    }
  });
}

function observerTargetKey() {
  const standaloneAgent = typeof REMOTE_AGENT === 'undefined' ? '' : REMOTE_AGENT;
  return `${state.remoteAgent || standaloneAgent || 'local'}\u0000${observerEndpoint('/api/observer')}\u0000${state.observer.group ?? ''}`;
}

function observerSessionCurrent(generation, targetKey) {
  return state.observer.generation === generation && observerTargetKey() === targetKey;
}

function setObserverSizeStatus(message, status = 'idle') {
  const el = $('#observer-size-status');
  if (!el) return;
  el.textContent = message;
  el.dataset.state = status;
}

const OBSERVER_SIZE_ERRORS = new Set(['invalid_size', 'agent_session_unavailable', 'observer_starting', 'agent_resize_failed']);

function observerSizeError(code, maxRows) {
  if (code === 'invalid_size' && Number.isInteger(maxRows)) return t('observer.size.error.rows_limit', { maxRows });
  return OBSERVER_SIZE_ERRORS.has(code) ? t(`observer.size.error.${code}`) : t('observer.size.failed', { code });
}

// Inputs are filled once per target so status refreshes never clobber edits.
// Producers without agentSize in their status predate Set size: hide it.
function renderObserverSizeForm(status = state.observer.status) {
  const form = $('#observer-size-form');
  if (!form) return;
  form.hidden = Boolean(state.observer.historyMode) || !validAgentSize(status?.agentSize);
  // Phones fold the size form behind a button that shows the current size.
  const toggle = $('#observer-size-toggle');
  if (toggle) {
    toggle.hidden = form.hidden;
    const now = $('#observer-size-now');
    if (now) now.textContent = observerSizeLabel(status?.agentSize, !form.hidden);
  }
  const apply = $('#observer-size-apply');
  if (apply) apply.disabled = remoteIsReadOnly() || Boolean(state.observer.sizePending);
  const targetKey = observerTargetKey();
  if (form.hidden || form.dataset.targetKey === targetKey) return;
  form.dataset.targetKey = targetKey;
  $('#observer-size-cols').value = String(status.agentSize.cols);
  $('#observer-size-rows').value = String(status.agentSize.rows);
  setObserverSizeStatus('');
}

async function applyObserverSize(event) {
  event.preventDefault();
  if (remoteIsReadOnly() || state.observer.sizePending) return;
  const size = {
    cols: Number($('#observer-size-cols')?.value),
    rows: Number($('#observer-size-rows')?.value)
  };
  if (!validAgentSize(size)) {
    setObserverSizeStatus(t('observer.size.error.invalid_size'), 'error');
    return;
  }
  const targetKey = observerTargetKey();
  const pending = state.observer.sizePending = { targetKey };
  renderObserverSizeForm();
  setObserverSizeStatus(t('observer.size.applying'), 'pending');
  try {
    const resp = await fetch(observerEndpoint('/api/observer/agent-size'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...size, sessionGroup: state.observer.group })
    });
    const data = await resp.json().catch(() => ({}));
    if (observerTargetKey() !== targetKey) return;
    if (!resp.ok || !validAgentSize(data.agentSize)) {
      setObserverSizeStatus(observerSizeError(data.error?.code || `http_${resp.status}`, data.maxRows), 'error');
      return;
    }
    if (state.observer.status) state.observer.status.agentSize = data.agentSize;
    setObserverSizeStatus(t('observer.size.applied', data.agentSize), 'done');
  } catch {
    if (observerTargetKey() === targetKey) setObserverSizeStatus(observerSizeError('network'), 'error');
  } finally {
    if (state.observer.sizePending === pending) state.observer.sizePending = null;
    renderObserverSizeForm();
  }
}

function syncObserverSize(size) {
  if (!validObserverSize(size)) return;
  state.observer.channel?.postMessage({ type: 'size', cols: size.cols, rows: size.rows });
}

function syncObserverMetrics(iframe, metrics) {
  if (![metrics.width, metrics.height].every(value => Number.isFinite(value) && value > 0 && value <= 20000)) return;
  iframe.style.width = `max(100%, ${Math.ceil(metrics.width)}px)`;
  iframe.style.height = `max(100%, ${Math.ceil(metrics.height)}px)`;
  const shell = iframe.parentElement;
  shell?.classList?.toggle('wb-o-wide', observerFrameWide(metrics.width, shell.clientWidth));
}

function releaseObserverLease(endpoints, lease) {
  if (!lease?.id || !endpoints?.api) return Promise.resolve();
  return fetch(`${endpoints.api}/leases/${encodeURIComponent(lease.id)}/release`, {
    method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }
  }).catch(() => {});
}

function observerRequestError(data, status) {
  remoteAccess.noteError(data?.error?.code);
  return Object.assign(new Error(data.error?.message || t('observer.connect_failed')), { code: data.error?.code, status });
}

function observerRetryable(error) {
  if ([401, 403].includes(error?.status)) return false;
  if (error?.status === 429) return true;
  return !error?.code && !error?.status ||
    ['upstream_unreachable', 'agent_session_unavailable', 'target_unavailable', 'target_size_changed', 'operation_obsolete', 'lease_not_found', 'lease_expired', 'lease_mismatch', 'pong_timeout', 'lease_invalid', 'child_failure', 'upstream_closed', 'stream_error', 'dashboard_shutdown'].includes(error?.code);
}

async function recoverObserver(error) {
  const observer = state.observer;
  const intent = observer.intent;
  if (!intent || intent.targetKey !== observerTargetKey()) return;
  const retry = observerRetryable(error);
  await closeObserver({ preserveNotice: true, preserveIntent: retry });
  if (!retry) {
    setObserverNotice(error?.code === 'auth_expired' ? t('observer.session_expired') : error?.message || t('observer.not_available'), 'error');
    return;
  }
  if (observer.intent !== intent) return;
  setObserverNotice(t(error?.code === 'lease_invalid' || ['target_unavailable', 'agent_session_unavailable'].includes(error?.code) ? 'wb.observer.sessionChanged' : ['child_failure', 'upstream_closed', 'stream_error', 'dashboard_shutdown'].includes(error?.code) ? 'wb.observer.connectionLost' : 'observer.waiting_for_agent'), 'connecting');
  const delay = [1000, 2000, 4000, 8000, 15000][Math.min(intent.attempt++, 4)];
  observer.retryTimer = setTimeout(() => {
    observer.retryTimer = null;
    if (observer.intent === intent && intent.targetKey === observerTargetKey()) openObserver().catch(() => {});
  }, delay);
}

async function closeObserver({ release = true, preserveNotice = false, preserveIntent = false } = {}) {
  const observer = state.observer;
  if (!preserveIntent) observer.history?.setActive(false);
  clearTimeout(observer.retryTimer);
  observer.retryTimer = null;
  if (!preserveIntent) observer.intent = null;
  observer.abort?.abort();
  observer.abort = null;
  observer.generation = (Number.isInteger(observer.generation) ? observer.generation : 0) + 1;
  const closingGeneration = observer.generation;
  clearInterval(observer.renewTimer);
  observer.renewTimer = null;
  const lease = observer.lease;
  const endpoints = observer.endpointPrefix;
  observer.lease = null;
  observer.endpointPrefix = null;
  observer.opening = false;
  const ws = observer.ws;
  observer.ws = null;
  try { ws?.close(1000, 'viewer_closed'); } catch {}
  try { observer.channel?.postMessage({ type: 'shutdown' }); } catch {}
  try { observer.channel?.close(); } catch {}
  observer.channel = null;
  if (observer.iframe) {
    observer.iframe.srcdoc = '';
    observer.iframe.style.width = '';
    observer.iframe.style.height = '';
  }
  observer.iframe = null;
  // Fence late acquisitions by generation; releasing a stalled network request
  // must not hold navigation or the next group selection open.
  if (release) void releaseObserverLease(endpoints, lease);
  if (!preserveNotice && observer.generation === closingGeneration) setObserverNotice(t('observer.closed'), 'idle');
}

async function renewObserverLease(generation, targetKey, lease, endpointPrefix) {
  if (!lease?.id || !endpointPrefix?.api) return;
  const resp = await fetch(`${endpointPrefix.api}/leases/${encodeURIComponent(lease.id)}/renew`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw observerRequestError(data, resp.status);
  if (!observerSessionCurrent(generation, targetKey) || state.observer.lease?.id !== lease.id) return;
  state.observer.lease = data;
}

async function openObserver() {
  const observer = state.observer;
  if (observer.historyMode || observer.opening || observer.lease) return;
  clearTimeout(observer.retryTimer);
  observer.retryTimer = null;
  if (!observer.intent) observer.intent = { targetKey: observerTargetKey(), attempt: 0 };
  const abort = typeof AbortController === 'function' ? new AbortController() : null;
  observer.abort = abort;
  const generation = observer.generation = (Number.isInteger(observer.generation) ? observer.generation : 0) + 1;
  const targetKey = observerTargetKey();
  const endpoints = {
    api: observerEndpoint('/api/observer'),
    frame: observerEndpoint('/observer/frame'),
    stream: observerEndpoint('/observer/stream')
  };
  observer.opening = true;
  setObserverNotice(t('observer.connecting'), 'connecting');
  try {
    let status = await refreshObserverStatus({ signal: abort?.signal });
    // A same-target refresh may supersede our request. Follow the current
    // request, including further supersessions, without abandoning the open.
    while (!status && observerSessionCurrent(generation, targetKey)) {
      const request = observer.statusRequest;
      if (!request || request.targetKey !== targetKey) break;
      status = await request.promise;
      if (request === observer.statusRequest) break;
      status = null;
    }
    if (!observerSessionCurrent(generation, targetKey)) return;
    if (status?.state !== 'installed' || status.desired?.enabled !== true || observerRecoveryReason(status)) {
      throw Object.assign(new Error(t(observerRecoveryReason(status) ? 'observer.recovery_hint' : 'observer.not_available')), { code: 'observer_unavailable' });
    }
    const selectedGroup = observer.group;
    const leaseTarget = observerLeaseTarget(status, selectedGroup);
    if (!leaseTarget.supported) {
      throw Object.assign(new Error(t('wb.observer.groupUnsupported')), { code: 'group_observer_unsupported' });
    }
    if ((status.sessionMode === 'multi' && observer.group === undefined) || (Object.hasOwn(status, 'target') && !status.target)) {
      if (observer.intent?.attempt > 0 && !(status.sessionMode === 'multi' && observer.group === undefined)) {
        throw Object.assign(new Error(t('wb.observer.sessionChanged')), { code: 'target_unavailable' });
      }
      observer.intent = null;
      renderObserverPage();
      return;
    }
    observer.endpointPrefix = endpoints;
    // Keep lease acquisition observable after cancellation so a late ID can be
    // released against its original target. Frame/status fetches are abortable.
    const response = await fetch(`${endpoints.api}/leases`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(leaseTarget.sessionGroup === undefined ? {} : { sessionGroup: leaseTarget.sessionGroup })
    });
    const lease = await response.json().catch(() => ({}));
    if (!response.ok) throw observerRequestError(lease, response.status);
    if (!observerSessionCurrent(generation, targetKey)) {
      void releaseObserverLease(endpoints, lease);
      return;
    }
    if (!observerLeaseMatches(status, selectedGroup, lease)) {
      void releaseObserverLease(endpoints, lease);
      throw Object.assign(new Error(t('wb.observer.groupUnsupported')), { code: 'group_observer_unsupported' });
    }
    observer.lease = lease;

    const frameResp = await fetch(endpoints.frame, { signal: abort?.signal, headers: { 'X-Observer-Lease': lease.id } });
    if (!frameResp.ok) {
      const data = await frameResp.json().catch(() => ({}));
      throw observerRequestError(data, frameResp.status);
    }
    const frameDocument = await frameResp.text();
    if (!observerSessionCurrent(generation, targetKey) || observer.lease?.id !== lease.id) return;
    const iframe = $('#observer-frame');
    observer.iframe = iframe;
    const messageChannel = new MessageChannel();
    observer.channel = messageChannel.port1;
    let frameReadyResolve;
    const frameReady = new Promise(resolve => { frameReadyResolve = resolve; });
    const frameReadyTimer = setTimeout(() => frameReadyResolve(false), 5000);
    const cancelFrameWait = () => frameReadyResolve(false);
    abort?.signal.addEventListener('abort', cancelFrameWait, { once: true });
    messageChannel.port1.onmessage = ({ data }) => {
      if (!observerSessionCurrent(generation, targetKey) || observer.lease?.id !== lease.id || observer.iframe !== iframe) return;
      if (data?.type === 'ready') { frameReadyResolve(true); setObserverNotice(t('observer.live_read_only'), 'live'); }
      else if (data?.type === 'metrics') syncObserverMetrics(iframe, data);
    };
    messageChannel.port1.start();
    iframe.onload = () => {
      if (!observerSessionCurrent(generation, targetKey) || observer.iframe !== iframe || !iframe.contentWindow) return;
      iframe.contentWindow.postMessage({ type: 'observer-init' }, '*', [messageChannel.port2]);
    };
    iframe.srcdoc = frameDocument;
    const ready = await frameReady;
    clearTimeout(frameReadyTimer);
    abort?.signal.removeEventListener('abort', cancelFrameWait);
    if (!observerSessionCurrent(generation, targetKey) || observer.lease?.id !== lease.id || observer.iframe !== iframe) return;
    if (!ready) throw new Error(t('observer.connect_failed'));

    const streamUrl = new URL(endpoints.stream, window.location.href);
    streamUrl.protocol = streamUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    // Renewal replaces the stored lease, so use its newest one-time ticket.
    const ticket = observer.lease?.ticket;
    const ws = new WebSocket(streamUrl, ['zylos-observer-v1', `lease.${lease.id}`, ...(ticket ? [`ticket.${ticket}`] : [])]);
    observer.ws = ws;
    ws.binaryType = 'arraybuffer';
    ws.onmessage = (event) => {
      if (!observerSessionCurrent(generation, targetKey) || observer.ws !== ws) return;
      if (typeof event.data === 'string') {
        try {
          const message = JSON.parse(event.data);
          if (message.type === 'size') syncObserverSize(message);
        } catch {}
        return;
      }
      if (event.data instanceof ArrayBuffer && event.data.byteLength <= 262144) {
        if (observer.intent) observer.intent.attempt = 0;
        observer.channel?.postMessage({ type: 'render', bytes: event.data }, [event.data]);
      }
    };
    ws.onerror = () => {
      if (observerSessionCurrent(generation, targetKey) && observer.ws === ws) setObserverNotice(t('observer.disconnected'), 'error');
    };
    ws.onclose = (event) => {
      if (!observerSessionCurrent(generation, targetKey) || observer.ws !== ws) return;
      const error = event.reason ? { code: event.reason } : undefined;
      // Keep the existing reconnect behavior for unknown non-auth close reasons,
      // while retaining detailed notices for the public retryable reasons.
      recoverObserver(error?.code === 'auth_expired' || observerRetryable(error) ? error : undefined).catch(() => {});
    };
    observer.renewTimer = setInterval(() => {
      renewObserverLease(generation, targetKey, lease, endpoints).catch((error) => {
        if (!observerSessionCurrent(generation, targetKey) || observer.lease?.id !== lease.id) return;
        recoverObserver(error).catch(() => {});
      });
    }, 10_000);
    renderObserverPage();
  } catch (error) {
    if (!observerSessionCurrent(generation, targetKey)) return;
    await recoverObserver(error);
  } finally {
    if (observer.generation === generation) observer.opening = false;
  }
}


function activeTabName() {
  return document.querySelector('.tab-panel.active')?.id.slice('tab-'.length) || 'overview';
}

// ─── Fleet view switch (multi-agent mode) ───
// In multi-agent mode Agent Fleet is the top-level landing view and the
// single-agent dashboard is the "agent detail" view, reached by clicking the
// self tile. In single mode only the agent dashboard exists.
const VIEW_ANIM_CLASSES = ['is-entering', 'is-leaving', 'v-enter', 'v-leave-to-fleet', 'v-leave-to-agent'];
let cancelViewTransition = null;

function prefersReducedMotion() {
  return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// Animate between the two top-level views (fleet wall ↔ agent detail). The two
// views share a grid cell (#view-stack), so a cross-fade + subtle zoom reads as
// "zoom out to the fleet" / "zoom into one agent". Falls back to an instant swap
// when animation is unavailable or unwanted (reduced motion, no stack, already
// showing the target).
function transitionView(target, { animate = true } = {}) {
  const stack = $('#view-stack');
  const fleetView = $('#fleet-view');
  const agentDetail = $('#agent-detail');
  if (!fleetView || !agentDetail) return;
  // Both directions own the same pair of views. Retire the previous transition
  // before changing either view, including an immediate or reduced-motion swap.
  if (cancelViewTransition) cancelViewTransition();
  const inEl = target === 'fleet' ? fleetView : agentDetail;
  const outEl = target === 'fleet' ? agentDetail : fleetView;

  const cleanup = () => {
    [inEl, outEl].forEach((el) => el.classList.remove(...VIEW_ANIM_CLASSES));
    if (stack) stack.classList.remove('is-animating');
  };

  const alreadyActive = !inEl.hidden && outEl.hidden;
  if (!animate || !stack || alreadyActive || prefersReducedMotion()) {
    inEl.hidden = false;
    outEl.hidden = true;
    cleanup();
    return;
  }

  const leaveClass = target === 'fleet' ? 'v-leave-to-fleet' : 'v-leave-to-agent';
  // Render both views during the transition.
  stack.classList.add('is-animating');
  inEl.classList.add('is-entering', 'v-enter');
  inEl.hidden = false;
  outEl.classList.add('is-leaving');
  outEl.hidden = false;
  // Force reflow so the v-enter start state is applied before we animate away.
  void inEl.offsetWidth;

  let done = false;
  const frame = requestAnimationFrame(() => {
    if (done) return;
    inEl.classList.remove('v-enter');
    outEl.classList.add(leaveClass);
  });

  const finish = () => {
    if (done) return;
    cancelViewTransition();
    outEl.hidden = true;
  };
  const onEnd = (e) => {
    if (e.target !== inEl) return;
    if (e.propertyName !== 'opacity' && e.propertyName !== 'transform') return;
    finish();
  };
  inEl.addEventListener('transitionend', onEnd);
  const timer = setTimeout(finish, 460); // fallback if transitionend doesn't fire
  cancelViewTransition = () => {
    done = true;
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    inEl.removeEventListener('transitionend', onEnd);
    cleanup();
    cancelViewTransition = null;
  };
}

// #222: the Memory tab pins the page frame (body becomes a fixed-height flex
// column, both memory panes scroll internally). The pin must drop whenever the
// memory tab stops being front-most — another tab, or the fleet wall sliding
// over the agent detail view.
function syncMemoryPinned() {
  const memoryTabActive = Boolean(document.querySelector('.tab[data-tab="memory"]')?.classList.contains('active'));
  document.body.classList.toggle('memory-tab-active', memoryTabActive && !state.fleetViewActive);
}

function showFleetView(opts = {}) {
  if (!state.multiAgent) return;
  if (opts.navigation !== false) state.navigationGeneration += 1;
  closeObserver({ release: true }).catch(() => {});
  state.fleetViewActive = true;
  refreshChat();
  syncMemoryPinned();
  refreshFleet().catch(() => {});
  transitionView('fleet', opts);
  scheduleFleetFallback();
  mobileNavigation?.sync();
}

function showAgentDetail(opts = {}) {
  if (opts.navigation !== false) state.navigationGeneration += 1;
  state.fleetViewActive = false;
  transitionView('agent', opts);
  refreshChat();
  clearFleetFallback();
  syncMemoryPinned();
  mobileNavigation?.sync();
}

function clearFleetFallback() {
  if (state.fleetFallbackTimer) {
    clearTimeout(state.fleetFallbackTimer);
    state.fleetFallbackTimer = null;
  }
}

function shouldReceiveFleetEvents() {
  return state.fleetViewActive && document.visibilityState !== 'hidden';
}

function scheduleFleetFallback() {
  clearFleetFallback();
  if (!shouldReceiveFleetEvents()) return;
  state.fleetFallbackTimer = setTimeout(() => {
    state.fleetFallbackTimer = null;
    refreshFleet().catch(() => {});
  }, 10_000);
}

function syncFleetSubscription() {
  if (shouldReceiveFleetEvents()) {
    scheduleFleetFallback();
  } else {
    clearFleetFallback();
  }
}

async function refreshAll() {
  await Promise.allSettled([refreshState()]);
  if (state.fleetViewActive) await Promise.allSettled([refreshFleet()]);
}

// ─── SSE ───
let chatReconnectQueued = false, sseGeneration = 0, sseAdmissionController = null;
const chatPush = createConversationPush({
  onSubscriptionChange() {
    if (chatReconnectQueued) return;
    chatReconnectQueued = true;
    queueMicrotask(() => { chatReconnectQueued = false; connectSse(); });
  },
  onStatus: (status, subscription) => chatPage?.streamStatus(status, subscription),
  onEvent: (name, data, subscription) => chatPage?.streamEvent(name, data, subscription),
  isCurrent: source => state.eventSource === source,
});
function applySse(name, data) {
  if (!data || typeof data !== 'object') return;
  // A remote agent's stream describes its own fleet; never let it clobber ours.
  if (name === 'fleet' && (state.remoteAgent || REMOTE_AGENT)) return;
  if (name === 'instance') {
    const previousState = state.dashboardState;
    // Preserve the separately read Origin details while applying instance metadata.
    const prevAgent = state.dashboardState?.agent;
    state.dashboardState = { ...previousState, ...data };
    void refreshRemoteAccess();
    if (!data.agent && prevAgent) state.dashboardState.agent = prevAgent;
    state.sourceUpdatedAt = data.updated_at || new Date().toISOString();
    workbench?.applyInstance?.(data);
    settingsDefaults?.applyInstance(state.dashboardState);
    renderInfoBar(); syncAccessControls(); renderObserverPage();
    chatPage?.groupsChanged?.();
  } else if (name === 'groups') {
    void workbench?.refresh?.(data);
    chatPage?.groupsChanged?.();
  } else if (name === 'fleet') {
    // This machine's stream sends 'fleet' when its Mine conversations change, read positions included.
    refreshUnreadTitle();
    latestFleetPush = { summary: data.summary, updated_at: data.updated_at };
    if (state.fleetModeInitialized) syncLiveFleetMode(data.summary);
    refreshPushedFleet();
    if (!document.hidden && activeTabName() === 'settings' && settingsPage?.sections.fleet.hidden === false && !machineReads) {
      void machineList?.refresh();
    }
    scheduleFleetFallback();
  }
}

function connectSse({ ordinary = false } = {}) {
  if (!window.EventSource) return;
  sseGeneration++;
  chatPush.detach();
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
  clearTimeout(state.sseReconnectTimer);
  sseAdmissionController?.abort();
  sseAdmissionController = null;

  const streamPath = api(agentPath('/api/stream'));
  const source = new EventSource(ordinary ? streamPath : chatPush.streamUrl(streamPath));
  let opened = false;
  state.eventSource = source;

  source.onopen = () => {
    if (state.eventSource !== source) return;
    opened = true;
    state.sseRetries = 0;
    refreshState().catch(() => {});
    refreshUnreadTitle();
  };

  source.onerror = async () => {
    if (state.eventSource !== source) return;
    chatPage?.streamStatus('disconnected');
    chatPush.detach();
    source.close();
    state.eventSource = null;
    clearTimeout(state.sseReconnectTimer);
    if (!opened && !ordinary && chatPush.streamUrl(streamPath) !== streamPath) {
      // EventSource does not expose the HTTP status. Only an explicit 429
      // admission response proves the chat connection limit was reached.
      // An established stream already passed admission; reconnect it directly.
      const generation = sseGeneration;
      const control = new AbortController();
      sseAdmissionController = control;
      let limited = false;
      try {
        const response = await fetch(chatPush.streamUrl(streamPath), {
          cache: 'no-store', signal: AbortSignal.any([control.signal, AbortSignal.timeout(5000)]),
        });
        limited = response.status === 429;
        await response.body?.cancel();
      } catch { /* A network error is not proof of a connection limit. */ }
      if (generation !== sseGeneration) return;
      sseAdmissionController = null;
      if (limited) {
        connectSse({ ordinary: true });
        // Keep ordinary updates live, but retry the desired chat subscription.
        state.sseReconnectTimer = setTimeout(() => connectSse(), 30_000);
        return;
      }
    }
    scheduleSseReconnect();
  };

  if (!ordinary) chatPush.attach(source);
  for (const ev of ['instance', 'groups', 'metric_update', 'fleet', 'history_changed']) {
    state.eventSource.addEventListener(ev, (e) => {
      if (state.eventSource !== source) return;
      try { applySse(ev, JSON.parse(e.data)); } catch {}
    });
  }
}

function scheduleSseReconnect() {
  const generation = sseGeneration;
  const delay = Math.min(1000 * Math.pow(2, state.sseRetries || 0), 30000);
  state.sseRetries = (state.sseRetries || 0) + 1;
  state.sseReconnectTimer = setTimeout(async () => {
    if (generation !== sseGeneration) return;
    try {
      const r = await fetch(api(agentPath('/api/instance')), { cache: 'no-store' });
      if (generation !== sseGeneration) return;
      if (r.status === 401) {
        window.location.href = api('/login');
        return;
      }
      if (!r.ok) throw new Error(r.status);
    } catch {
      if (generation !== sseGeneration) return;
      scheduleSseReconnect();
      return;
    }
    connectSse();
  }, delay);
}

// ─── Tabs ───
let usagePage = null, workbench = null, chatPage = null, mobileNavigation = null, componentsPage = null;
let activateTab;
// Components and skills: this machine, or another machine reached with its admin key. A machine reached with a read
// key has no such tab.
function componentsAvailable() {
  return !remoteIsReadOnly();
}
function syncComponentsTab() {
  const tab = document.querySelector('.tab[data-tab="components"]');
  if (tab) tab.hidden = !componentsAvailable();
}
function refreshComponents() {
  if (activeTabName() === 'components' && componentsAvailable()) return componentsPage?.open();
  componentsPage?.close();
}
function refreshChat() {
  if (activeTabName() === 'chat' && !state.fleetViewActive) return chatPage?.open();
  chatPage?.close();
}
function refreshUsage() {
  if (activeTabName() === 'trends' && !$('#agent-detail')?.hidden) return usagePage?.open();
  usagePage?.close();
}
function initTabs() {
  activateTab = (name, push = false, settingsSection) => {
    if (name === 'usage') name = 'trends';
    // A phone section opened from the list lends its entry to the next page.
    const reuseEntry = name !== 'settings' && Boolean(settingsPage?.navigation.leave());
    if (name !== 'settings') { settingsLoader?.invalidate(); settingsHosts?.invalidate(); settingsTimezone?.invalidate(); settingsNoticeLanguage?.invalidate(); settingsSandboxDefault?.invalidate(); }
    if (push) state.navigationGeneration += 1;
    if (name !== 'observer') state.observer.selectionGeneration += 1;
    if (name === 'memory' && remoteIsReadOnly()) name = 'overview';
    if (name === 'observer' && !observerPageAvailable()) name = 'overview';
    if (remoteAccess.blocks(name)) name = 'overview';
    syncComponentsTab();
    if (name === 'components' && !componentsAvailable()) name = 'overview';
    if (activeTabName() === 'observer' && name !== 'observer') closeObserver({ release: true }).catch(() => {});
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
    markCurrentTab(document.querySelectorAll('.tab'), name);
    document.querySelectorAll('.tab-panel').forEach((p) => {
      const active = p.id === `tab-${name}`;
      p.classList.toggle('active', active);
      p.hidden = !active;
    });
    syncMemoryPinned();
    refreshUsage();
    refreshComponents();
    refreshChat();
    mobileNavigation?.sync();
    if (name === 'memory') loadMemoryTree().catch(() => {});
    if (name !== 'observer') state.observer.focus = null;
    if (name === 'observer') {
      renderObserverPage();
      if (observerPageAvailable()) openObserver().catch(() => {});
      if (state.observer.historyMode) state.observer.history?.setActive(true);
    }
    if (push) {
      const prefix = remotePrefix();
      const path = name === 'overview' ? `${prefix}/` : `${prefix}/${name === 'trends' ? 'usage' : name}`;
      window.history[reuseEntry ? 'replaceState' : 'pushState']({ tab: name }, '', api(path));
    }
    if (name === 'settings') {
      refreshSettingsPage();
      settingsPage?.navigation.open(settingsSection);
    }
  };
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => activateTab(btn.dataset.tab, true));
  });
  window.addEventListener('popstate', async () => {
    // Handle conversation overlays and settings history before routing between tabs and instances.
    if (chatPage?.popstate() || settingsPage?.navigation.popstate()) return;
    const generation = ++state.navigationGeneration;
    const path = window.location.pathname;
    // In-page remote viewing only exists on the parent document; the
    // standalone remote document (REMOTE_AGENT) keeps plain tab routing.
    try {
      if (!REMOTE_AGENT) {
        const m = path.match(/\/fleet\/([^/]+)\/?(?:trends|usage|components|schedule|settings|memory|observer|chat)?$/);
        if (m) {
          await enterRemoteAgent(decodeURIComponent(m[1]), { push: false });
        } else if (state.remoteAgent) {
          await exitRemoteAgent({ push: false });
        }
      }
    } catch {
      return;
    }
    if (generation !== state.navigationGeneration) return;
    const tab = tabForPath(path);
    if (tab !== 'overview') showAgentDetail({ navigation: false });
    activateTab(tab, false);
  });
  document.addEventListener('visibilitychange', () => {
    syncFleetSubscription();
    // A backgrounded tab freezes SSE and the poll timers, so on return the
    // page may paint a pre-freeze frame (e.g. a rate-limit window that has
    // since reset) until the 10-30s fallbacks fire. Refetch now instead (#247).
    if (document.visibilityState === 'visible') { refreshAll().catch(() => {}); refreshUnreadTitle(); }
  });
  const initialTab = tabForPath(window.location.pathname);
  // A device's pairing link (…/pair?code=…) opens the pairing card in Settings with its code looked up.
  const pairing = /\/pair\/?$/.test(window.location.pathname);
  activateTab(initialTab, false, pairing ? 'account' : undefined);
  if (pairing) {
    const code = pairingCodeFromLocation(window.location);
    window.history.replaceState(window.history.state, '', api('/settings'));
    $('#settings-pair-card')?.scrollIntoView({ block: 'start' });
    if (code) pairingCard?.open(code); else pairingCard?.focus();
  }
}

function initObserverControls() {
  const historyRoot = $('#observer-history');
  if (historyRoot) {
    state.observer.history = new ObserverHistory({ root: historyRoot, endpoint: observerEndpoint, group: () => state.observer.group, t });
    document.querySelectorAll('[data-observer-view]').forEach(button => {
      button.addEventListener('click', () => {
        const historyMode = button.dataset.observerView === 'history';
        state.observer.historyMode = historyMode;
        historyRoot.hidden = !historyMode;
        $('#observer-frame').parentElement.hidden = historyMode;
        $('#observer-notice').parentElement.hidden = historyMode;
        document.querySelectorAll('[data-observer-view]').forEach(control => {
          control.setAttribute('aria-pressed', String(control === button));
        });
        state.observer.history.setActive(historyMode);
        if (historyMode) closeObserver({ preserveNotice: true }).then(() => state.observer.history.setActive(state.observer.historyMode && activeTabName() === 'observer')).catch(() => {});
        else if (activeTabName() === 'observer') openObserver().catch(() => {});
        renderObserverSizeForm();
        renderObserverPage();
      });
    });
  }
  $('#observer-group-more')?.addEventListener('click', () => loadMoreObserverGroups());
  $('#observer-group-select')?.addEventListener('change', event => {
    openObserverFor(event.target.value || undefined, 'live', { focus: Boolean(state.observer.focus) }).catch(() => {});
  });
  $('#observer-size-form')?.addEventListener('submit', (event) => { applyObserverSize(event).catch(() => {}); });
  $('#observer-size-toggle')?.addEventListener('click', (event) => {
    const open = event.currentTarget.getAttribute('aria-expanded') !== 'true';
    event.currentTarget.setAttribute('aria-expanded', String(open));
    $('#observer-size-form')?.classList.toggle('wb-o-size-open', open);
  });
  $('#observer-back')?.addEventListener('click', leaveObserverFocus);
  $('#observer-empty-back')?.addEventListener('click', leaveObserverFocus);
  $('#observer-empty-settings')?.addEventListener('click', () => openSettingsModal('machine'));
  $('#observer-notice-history')?.addEventListener('click', () => document.querySelector('[data-observer-view="history"]')?.click());

}

function initMemoryControls() {
  $('#memory-refresh')?.addEventListener('click', () => loadMemoryTree({ force: true }).catch(() => {}));
  $('#memory-edit-btn')?.addEventListener('click', startMemoryEdit);
  // Phones show the file list and the open file one at a time; this returns to the list.
  $('#memory-back')?.addEventListener('click', () => {
    state.memory.filePaneOpen = false;
    // Back on the list, the address no longer names the file, so a refresh stays on the list.
    if (tabForPath(window.location.pathname) === 'memory') window.history.replaceState(window.history.state, '', api(`${remotePrefix()}/memory`));
    renderMemory();
    window.scrollTo(0, 0);
  });
  $('#memory-save-btn')?.addEventListener('click', () => saveMemoryDraftToServer().catch(() => {}));
  $('#memory-reset-btn')?.addEventListener('click', resetMemoryEdit);
  $('#memory-fold')?.addEventListener('click', () => memoryScopeView.collapseAll());
  document.querySelectorAll('.memory-mode').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.memory.mode = btn.dataset.mode === 'raw' ? 'raw' : 'rendered';
      renderMemory();
    });
  });
}

// ─── Fleet mode init ───
// Decide landing view based on fleet size. The self record is always present,
// so length >= 2 means at least one external agent is configured.
function hasFleetWall(summary) {
  return !REMOTE_AGENT && (summary?.count ?? 0) >= 2;
}

function syncLiveFleetMode(summary) {
  const nextMultiAgent = hasFleetWall(summary);
  if (nextMultiAgent === state.multiAgent) return false;
  state.multiAgent = nextMultiAgent;
  if (nextMultiAgent) {
    showFleetView({ animate: !prefersReducedMotion() });
  } else {
    if (state.remoteAgent) exitRemoteAgent({ push: true });
    else showAgentDetail({ animate: !prefersReducedMotion() });
  }
  syncFleetSubscription();
  return true;
}

function applyFleetMode(fleet) {
  // Remote context: always the agent-detail view (the remote's own fleet
  // size is irrelevant here); the header's machines icon returns to the wall
  // the viewer drilled down from.
  state.multiAgent = hasFleetWall(fleet?.summary);
  mobileNavigation?.sync();
  const fleetView = $('#fleet-view');
  const agentDetail = $('#agent-detail');
  if (!state.multiAgent) {
    // Single mode: only the agent dashboard exists, no fleet view.
    state.fleetViewActive = false;
    if (fleetView) fleetView.hidden = true;
    if (agentDetail) agentDetail.hidden = false;
    syncFleetSubscription();
    state.fleetModeInitialized = true;
    return;
  }
  // Multi-agent mode: Agent Fleet is the landing view. The first paint shows
  // the single-agent dashboard (it is the safe default if JS/fleet fails), so
  // rather than swap instantly we briefly let it settle, then zoom out to the
  // wall — turning the unavoidable first frame into a deliberate transition.
  state.fleetViewActive = false;
  if (fleetView) fleetView.hidden = true;
  if (agentDetail) agentDetail.hidden = false;
  syncFleetSubscription();
  if (['settings', 'chat'].includes(tabForPath(window.location.pathname))) {
    state.fleetModeInitialized = true;
    return;
  }
  if (prefersReducedMotion()) {
    showFleetView({ animate: false });
  } else {
    setTimeout(() => {
      if (!['settings', 'chat'].includes(tabForPath(window.location.pathname))) showFleetView({ animate: true });
    }, 380);
  }
  state.fleetModeInitialized = true;
}

// Clear all per-agent data and incremental DOM so two agents' panels never
// mix while switching the detail view between self and a remote agent.
function resetAgentData() {
  state.originGroup = null;
  chatPage?.close();
  usagePage?.close();
  componentsPage?.close();
  closeObserver({ release: true }).catch(() => {});
  if (state.observer.history) {
    state.observer.history.session = null;
    state.observer.history.entries.clear();
    state.observer.history.fields.clear();
    state.observer.history.el('entries').replaceChildren();
    state.observer.history.el('results').replaceChildren();
    state.observer.history.el('sessions').replaceChildren();
  }
  state.observer.statusGeneration += 1;
  state.observer.lifecycleGeneration = (state.observer.lifecycleGeneration || 0) + 1;
  state.observer.lifecyclePending = null;
  state.observer.statusRequest = null;
  state.observer.status = null;
  state.observer.group = undefined;
  state.observer.groups = null;
  state.observer.focus = null;
  state.observer.selectionGeneration += 1;
  renderObserverStatus(null);
  const observerStatus = settingsModal?.querySelector('#observer-settings-status');
  if (observerStatus) {
    observerStatus.hidden = true;
    observerStatus.textContent = '';
  }
  state.dashboardState = null;
  remoteAccess.reset();
  state.sourceUpdatedAt = null;
  resetMemoryState();
  // Local-only modals must not survive a switch (e.g. browser-back into a
  // remote view while the Actions modal is open).
  closeActionsModal();
  closeSettingsModal();
  renderAll();
}

function enterRemoteAgent(name, { push = true } = {}) {
  // Single-agent dashboards have no fleet wall to come back to — never
  // activate remote viewing there, even if a stale history entry matches.
  if (!state.multiAgent) return;
  if (!name || state.remoteAgent === name) return;
  if (push) state.navigationGeneration += 1;
  state.remoteAgent = name;
  state.remoteMachineAccess = 'read';
  state.remoteMachineAddress = null;
  resetAgentData();
  syncComponentsTab();
  connectSse();
  showAgentDetail({ navigation: false });
  const targetKey = observerTargetKey();
  if (push) window.history.pushState({ remoteAgent: name }, '', api(`${remotePrefix()}/`));
  return Promise.allSettled([refreshViewedMachineAccess(name), refreshAll(), refreshObserverStatus({ quiet: true })]).then(() => {
    if (observerTargetKey() !== targetKey) return;
    if (activeTabName() === 'trends') refreshUsage();
    refreshChat();
  });
}

function exitRemoteAgent({ push = true } = {}) {
  if (push) state.navigationGeneration += 1;
  if (!state.remoteAgent) return;
  state.remoteAgent = null;
  resetAgentData();
  syncComponentsTab();
  connectSse();
  showFleetView({ navigation: false });
  if (push) window.history.pushState({ tab: 'overview' }, '', api('/'));
  return Promise.allSettled([refreshAll(), refreshObserverStatus({ quiet: true })]);
}

async function openFleetGroup(target, { list = false } = {}) {
  if (target.self) showAgentDetail();
  else {
    const entering = enterRemoteAgent(target.agent);
    const generation = state.navigationGeneration;
    await entering;
    if (generation !== state.navigationGeneration || state.remoteAgent !== target.agent) return;
  }
  document.querySelector('.tab[data-tab="overview"]')?.click();
  return list ? workbench.locateGroup(target.group) : workbench.openGroup(target.group);
}

function initFleetMode() {
  try {
    if (localStorage.getItem(fleetLayoutStorageKey) === 'list') fleetLayout = 'list';
  } catch {}
  $('#fleet-layout')?.addEventListener('click', event => {
    const layout = event.target.closest('button[data-fleet-layout]')?.dataset.fleetLayout;
    if (!layout || layout === fleetLayout) return;
    fleetLayout = layout;
    try { localStorage.setItem(fleetLayoutStorageKey, layout); } catch {}
    renderFleet();
  });
  const root = $('#agent-fleet-root');
  root?.addEventListener('click', async event => {
    const pageButton = event.target.closest('button[data-fleet-page]');
    if (pageButton) {
      if (pageButton.disabled || fleetPaging) return;
      const step = pageButton.dataset.fleetPage;
      const restoreFocus = document.activeElement === pageButton;
      fleetPaging = true;
      try {
        await fleetRequest?.catch(() => {});
        if (step === '1') {
          if (!state.fleet?.nextCursor) return;
          fleetCursors[fleetPage] = state.fleet.nextCursor;
        } else if (fleetPage === 1) return;
        const page = await readFleetPage(fleetPage + Number(step));
        setFleet(page, { force: true });
      } catch { /* Keep showing the last successful page. */ }
      finally {
        fleetPaging = false;
        if (fleetRefreshPending) refreshPushedFleet();
      }
      if (restoreFocus) {
        const next = root.querySelector(`button[data-fleet-page="${step}"]:enabled`) ??
          root.querySelector('button[data-fleet-page]:enabled');
        next?.focus();
      }
      return;
    }
    handleFleetClick(event, {
      onRefresh: () => refreshFleet().catch(() => {}),
      onSelf: () => {
        showAgentDetail();
        if (activeTabName() !== 'overview') activateTab('overview', true);
      },
      onRemote: name => {
        if (activeTabName() !== 'overview') activateTab('overview');
        return enterRemoteAgent(name);
      },
      onGroup: target => openFleetGroup(target), onProblems: target => openFleetGroup(target, { list: true }),
    });
  });
}

// The header's machines icon (fleetIconAction decides): back to the machines page from any machine's page, or
// machine settings when no other machine is configured.
function openFleetFromIcon() {
  const action = fleetIconAction({ remoteAgent: state.remoteAgent, standaloneRemote: Boolean(REMOTE_AGENT), multiAgent: state.multiAgent });
  if (action === 'exit-remote') exitRemoteAgent();
  else if (action === 'parent') window.location.href = PARENT_DASHBOARD_PATH;
  else if (action === 'fleet') showFleetView();
  else openSettingsModal('fleet');
}

async function changeLocale(locale) {
  if (locale === getLocale()) return;
  await initI18n(locale);
  renderAll();
  refreshSettingsPage();
  usagePage?.setViewDetail();
}

function initLogout() {
  $('#logout-btn').addEventListener('click', async () => {
    draftAuth.clear();
    try {
      await fetch(api('/logout'), { method: 'POST' });
    } catch { /* ignore */ }
    window.location.href = api('/login');
  });
}

// ─── Settings Modal ───
let fleetManageModal = null;

function createFleetManageModal() {
  if (fleetManageModal) return fleetManageModal;
  const overlay = document.createElement('div');
  overlay.id = 'fleet-manage-modal';
  overlay.hidden = true;
  const head = (iconName, key, extra = '') => `<div class="wb-set-card-h"><h4><i class="wb-ico wb-ico-${iconName} wb-ico-xs" aria-hidden="true"></i><span data-i18n="${key}">${esc(t(key))}</span></h4>${extra}</div>`;
  overlay.innerHTML = `
    <div class="manage-panel" data-panel="fleet">
      <div class="wb-set-card" id="settings-machine-name">
        ${head('server', 'wb.settings.fleet.name', `<span class="wb-set-card-acts"><button class="wb-btn" id="fleet-rename-open" type="button"><i class="wb-ico wb-ico-edit wb-ico-xs" aria-hidden="true"></i><span data-i18n="wb.settings.fleet.rename">${esc(t('wb.settings.fleet.rename'))}</span></button></span>`)}
        <p class="wb-note wb-note-act wb-set-locked" hidden><i class="wb-ico wb-ico-lock wb-ico-xs" aria-hidden="true"></i><span id="fleet-self-locked"></span></p>
        <div class="wb-self-machine" id="fleet-self-view"><b class="wb-self-name" id="fleet-self-label"></b></div>
        <div class="wb-set-inline fleet-self-row" id="fleet-self-edit" hidden>
          <input class="wb-input" id="fleet-self-name" type="text" autocomplete="off" maxlength="32" />
          <button class="wb-btn wb-btn-primary" id="fleet-rename-save" type="button" data-i18n="btn.save">${esc(t('btn.save'))}</button>
          <button class="wb-btn" id="fleet-rename-cancel" type="button" data-i18n="btn.cancel">${esc(t('btn.cancel'))}</button></div>
        <p class="wb-note"><span data-i18n="wb.settings.fleetNameNote">${esc(t('wb.settings.fleetNameNote'))}</span><span id="fleet-rename-hint"><span class="wb-sent-gap"> </span><span data-i18n="fleet_manage.rename_hint">${esc(t('fleet_manage.rename_hint'))}</span></span></p>
      </div>
      <div class="wb-set-card" id="settings-machine-avatar">
        ${head('user', 'wb.settings.fleet.avatarTitle', `<span class="wb-set-card-acts"><button class="wb-btn" id="fleet-avatar-open" type="button"><i class="wb-ico wb-ico-user wb-ico-xs" aria-hidden="true"></i><span></span></button></span>`)}
        <div class="wb-self-machine" id="fleet-avatar-view"><span id="fleet-self-avatar"></span>
          <small class="wb-note" id="fleet-self-avatar-none" data-i18n="wb.settings.fleet.avatarNone" hidden>${esc(t('wb.settings.fleet.avatarNone'))}</small>
          <input id="fleet-avatar-file" type="file" accept="image/*" hidden /></div>
        <p class="wb-note" data-i18n="wb.settings.fleet.avatarNote">${esc(t('wb.settings.fleet.avatarNote'))}</p>
      </div>
      <div class="wb-set-card">
        ${head('fleet', 'wb.settings.fleet.remotes', `<span class="wb-set-card-sub" id="fleet-agent-count"></span><span class="wb-set-card-acts"><button class="wb-btn" id="fleet-add-open" type="button"><i class="wb-ico wb-ico-plus wb-ico-xs" aria-hidden="true"></i><span data-i18n="wb.settings.fleet.add">${esc(t('wb.settings.fleet.add'))}</span></button></span>`)}
        <div id="fleet-agent-list"></div>
        <div class="wb-addform" id="fleet-add-form" hidden>
          <input class="wb-input" id="fleet-add-name" type="text" autocomplete="off" placeholder="${esc(t('fleet_manage.name'))}" aria-label="${esc(t('fleet_manage.name'))}" />
          <input class="wb-input" id="fleet-add-url" type="url" autocomplete="off" placeholder="${esc(t('wb.settings.fleet.urlPlaceholder'))}" aria-label="${esc(t('fleet_manage.base_url'))}" />
          <input class="wb-input" id="fleet-add-key" type="password" autocomplete="off" placeholder="${esc(t('wb.settings.fleet.keyPlaceholder'))}" aria-label="${esc(t('fleet_manage.read_key'))}" />
          <div class="wb-set-inline wb-nowrap">
            <button class="wb-btn" id="fleet-test" type="button" data-i18n="fleet_manage.test">${esc(t('fleet_manage.test'))}</button>
            <button class="wb-btn wb-btn-primary" id="fleet-add-save" type="button" data-i18n="btn.save">${esc(t('btn.save'))}</button>
            <button class="wb-btn" id="fleet-add-cancel" type="button" data-i18n="btn.cancel">${esc(t('btn.cancel'))}</button></div>
          <small class="wb-addform-hint" data-i18n="wb.settings.fleet.addHint">${esc(t('wb.settings.fleet.addHint'))}</small>
        </div>
      </div>
    </div>
    <div class="manage-panel" data-panel="keys" hidden>
      <div class="wb-set-card" id="settings-pair-card">
        ${head('smartphone', 'wb.settings.pair.title')}
        <div id="device-pair-slot"></div>
      </div>
      <div class="wb-set-card" id="settings-address-card">
        ${head('server', 'wb.settings.keys.address')}
        <div class="wb-set-inline api-key-copy-row"><span class="wb-mono wb-addr" id="api-base-url">${esc(dashboardBaseUrl())}</span>
          <button class="wb-btn" id="api-base-url-copy" type="button"><i class="wb-ico wb-ico-copy wb-ico-xs" aria-hidden="true"></i><span data-i18n="fleet_manage.copy_key">${esc(t('fleet_manage.copy_key'))}</span></button></div>
        <p class="wb-note" data-i18n="fleet_manage.base_url_hint">${esc(t('fleet_manage.base_url_hint'))}</p>
      </div>
      <div class="wb-set-card">
        ${head('plus', 'fleet_manage.create_key')}
        <p class="wb-note wb-card-lead" id="settings-keys-create-note" data-i18n="wb.settings.keys.createNote">${esc(t('wb.settings.keys.createNote'))}</p>
        <div class="wb-set-inline">
          <input class="wb-input wb-input-name" id="api-key-name" type="text" autocomplete="off" placeholder="${esc(t('wb.settings.keys.namePlaceholder'))}" aria-label="${esc(t('fleet_manage.name'))}" />
          <span id="api-key-scope-slot"></span>
          <button class="wb-btn wb-btn-primary" id="api-key-create" type="button" data-i18n="wb.settings.keys.create">${esc(t('wb.settings.keys.create'))}</button></div>
        <div id="api-key-scope-extra"></div>
        <div class="wb-once api-key-created" id="api-key-created" hidden></div>
      </div>
      <div class="wb-set-card">
        ${head('key', 'wb.settings.keys.existing', `<span class="wb-set-card-sub" id="api-key-count"></span><span class="wb-set-card-acts"><button class="wb-btn" id="api-key-purge-revoked" type="button" hidden></button></span>`)}
        <div class="wb-tscroll" id="api-key-list"></div>
      </div>
    </div>
  <div class="wb-note" id="fleet-manage-status" role="status" hidden></div>`;
  document.body.appendChild(overlay);
  fleetManageModal = overlay;
  // Handlers look nodes up through fleetManageModal: the settings page moves them out of this overlay.
  const $m = selector => fleetManageModal.querySelector(selector);
  overlay.querySelector('#fleet-rename-open').addEventListener('click', () => setFleetSelfEditing(true));
  overlay.querySelector('#fleet-rename-cancel').addEventListener('click', () => { $m('#fleet-self-name').value = $m('#fleet-self-label').textContent; setFleetSelfEditing(false); });
  overlay.querySelector('#fleet-rename-save').addEventListener('click', async () => { if (await saveFleetSelfName()) setFleetSelfEditing(false); });
  overlay.querySelector('#fleet-avatar-open').addEventListener('click', () => $m('#fleet-avatar-file').click());
  overlay.querySelector('#fleet-avatar-file').addEventListener('change', event => {
    const file = event.target.files?.[0]; event.target.value = '';
    if (file) changeLocalAvatar(file);
  });
  const addForm = open => { $m('#fleet-add-form').hidden = !open; $m('#fleet-add-open').hidden = open; if (open) $m('#fleet-add-name').focus(); };
  overlay.querySelector('#fleet-add-open').addEventListener('click', () => addForm(true));
  overlay.querySelector('#fleet-add-cancel').addEventListener('click', () => addForm(false));
  overlay.querySelector('#fleet-test').addEventListener('click', testFleetAgent);
  overlay.querySelector('#fleet-add-save').addEventListener('click', async () => { if (await saveFleetAgent()) addForm(false); });
  overlay.querySelector('#api-key-create').addEventListener('click', createApiKey);
  // Pairing is decided on this machine only: its requests never go through another machine's fleet proxy.
  pairingCard = createPairingCard(overlay.querySelector('#device-pair-slot'), {
    t,
    request: async (method, path, body) => {
      const resp = await fetch(api(path), body === undefined ? { method, cache: 'no-store' } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { ok: resp.ok, data: await resp.json().catch(() => null) };
    },
  });
  // Read / admin / custom, with the custom permission checkboxes and the admin warning under the name row.
  apiKeyScopePicker = createScopePicker(document, { t, onChange: clearApiKeyScopeHint });
  apiKeyScopePicker.seg.id = 'api-key-scope';
  overlay.querySelector('#api-key-scope-slot').replaceWith(apiKeyScopePicker.seg);
  overlay.querySelector('#api-key-scope-extra').replaceWith(apiKeyScopePicker.panel, apiKeyScopePicker.warning);
  overlay.querySelector('#api-base-url-copy').addEventListener('click', copyDashboardBaseUrl);
  overlay.querySelector('#api-key-purge-revoked').addEventListener('click', purgeRevokedApiKeys);
  return overlay;
}

function dashboardBaseUrl() {
  return `${window.location.origin}${BASE_PATH}`;
}

async function copyDashboardBaseUrl() {
  if (await copyText(dashboardBaseUrl())) {
    fleetManageStatus(t('fleet_manage.base_url_copied'), 'success', '.api-key-copy-row');
  } else {
    fleetManageStatus(t('fleet_manage.copy_failed'), 'error', '.api-key-copy-row');
  }
}

let fleetManageStatusTimer = null;

// A key or machine notice appears in the card whose button started it, right under `after` (a selector or node).
function fleetManageStatus(message, kind = '', after = null) {
  const status = fleetManageModal?.querySelector('#fleet-manage-status');
  if (!status) return;
  const anchor = typeof after === 'string' ? fleetManageModal.querySelector(after) : after;
  if (anchor && anchor.nextElementSibling !== status) anchor.after(status);
  clearTimeout(fleetManageStatusTimer);
  fleetManageStatusTimer = null;
  status.textContent = message;
  status.className = `wb-note wb-status-${kind || 'plain'}`;
  status.hidden = !message;
  // #242: success feedback auto-dismisses; errors stay until the next action.
  if (message && kind === 'success') {
    fleetManageStatusTimer = setTimeout(() => fleetManageStatus(''), 5000);
  }
}

function setFleetAddBusy(isBusy) {
  fleetManageModal?.querySelector('#fleet-test')?.toggleAttribute('disabled', isBusy);
  fleetManageModal?.querySelector('#fleet-add-save')?.toggleAttribute('disabled', isBusy);
}

function setApiKeyBusy(isBusy) {
  fleetManageModal?.querySelector('#api-key-create')?.toggleAttribute('disabled', isBusy);
  fleetManageModal?.querySelector('#api-key-purge-revoked')?.toggleAttribute('disabled', isBusy);
  fleetManageModal?.querySelectorAll('.api-key-revoke').forEach(btn => btn.toggleAttribute('disabled', isBusy));
  fleetManageModal?.querySelectorAll('.api-key-rotate').forEach(btn => btn.toggleAttribute('disabled', isBusy));
  fleetManageModal?.querySelectorAll('.api-key-delete').forEach(btn => btn.toggleAttribute('disabled', isBusy));
  fleetManageModal?.querySelectorAll('.api-key-scope').forEach(btn => btn.toggleAttribute('disabled', isBusy));
}

function fleetFormValues() {
  return {
    name: fleetManageModal.querySelector('#fleet-add-name').value.trim(),
    base_url: fleetManageModal.querySelector('#fleet-add-url').value.trim(),
    read_api_key: fleetManageModal.querySelector('#fleet-add-key').value.trim()
  };
}

let apiKeyScopePicker = null, apiKeyScopeHint = null, pairingCard = null;

/** A changed scope choice clears the 「至少勾选一项权限」 hint left by a refused create; any other message stays. */
function clearApiKeyScopeHint() {
  const status = fleetManageModal?.querySelector('#fleet-manage-status');
  if (apiKeyScopeHint && status && !status.hidden && status.textContent === apiKeyScopeHint) fleetManageStatus('');
  apiKeyScopeHint = null;
}

/** The scope to create a key with, or null while custom has no permission ticked. */
function apiKeyScope() {
  // Another machine's admin key creates read-only keys only.
  if (viewedMachine().viewingRemote) return 'read';
  return apiKeyScopePicker ? apiKeyScopePicker.value() : 'read';
}

/** Key requests go to the viewed machine: through the Fleet proxy for another machine reached with its admin key. */
const keysUrl = path => api(agentPath(path));

function apiKeyFormValues() {
  return {
    name: fleetManageModal.querySelector('#api-key-name').value.trim(),
    scope: apiKeyScope()
  };
}

function fleetManageError(code, fallback) {
  if (!code) return fallback || t('fleet_manage.save_failed');
  const key = `fleet_manage.${code}`;
  const translated = t(key);
  return translated === key ? (fallback || code) : translated;
}

// The Settings identity follows the viewed machine, including when the parent page switches in place.
let localCoreVersion = null;
let localFleetName = '';
const localFleetRow = () => state.fleet?.items?.find(agent => agent.self === true);
const settingsAvatarUrl = () => api(agentPath('/api/instance/avatar'));

function settingsMachineAvatar(remote) {
  const agent = (remote ? null : localFleetRow()) ?? state.dashboardState?.agent;
  return { color: agent?.color, version: agent ? agent.avatar_version ?? null : undefined };
}

function setFleetSelfEditing(editing) {
  fleetManageModal.querySelector('#fleet-self-edit').hidden = !editing;
  fleetManageModal.querySelector('#fleet-self-view').hidden = editing;
  fleetManageModal.querySelector('#fleet-rename-open').hidden = editing || viewedMachine().viewingRemote;
  if (editing) fleetManageModal.querySelector('#fleet-self-name').focus();
}

function renderSettingsMachine() {
  if (!settingsPage) return;
  const { viewingRemote: remote } = viewedMachine();
  const name = remote ? viewedAgentName() : localFleetName || localFleetRow()?.name || viewedAgentName();
  const address = (remote ? state.remoteMachineAddress ?? '' : dashboardBaseUrl()).replace(/^https?:\/\//, '');
  const core = remote ? coreVersion(state.dashboardState?.versions) : localCoreVersion;
  const { color, version } = settingsMachineAvatar(remote);
  const src = avatars.src(settingsAvatarUrl(), version);
  const hasAvatar = Boolean(src) || typeof version === 'string';
  const get = selector => fleetManageModal.querySelector(selector);
  const setLabel = (selector, key) => {
    const label = get(selector);
    label.dataset.i18n = key;
    label.textContent = t(key);
  };

  settingsPage.setIdentityTitle(remote);
  const fleetButton = get('[data-settings-section="fleet"]');
  fleetButton.hidden = remote;
  if (remote && !settingsPage.sections.fleet.hidden) settingsPage.select('account');
  // Another machine's keys: only with its admin key, and only its read-only keys (no scope choice, no address).
  get('.manage-panel[data-panel="keys"]').hidden = remoteIsReadOnly();
  get('#settings-address-card').hidden = remote;
  get('#settings-pair-card').hidden = remote;
  setLabel('#settings-keys-create-note', remote ? 'wb.settings.keys.createNoteRemote' : 'wb.settings.keys.createNote');
  // A key shown once, or a scope chosen, belongs to the machine it was made on.
  const keysMachine = remote ? name : '';
  if (fleetManageModal._keysMachine !== keysMachine) {
    fleetManageModal._keysMachine = keysMachine;
    renderCreatedApiKey(null);
    apiKeyScopePicker?.reset();
    // The last machine's keys are not this one's: nothing shows until this machine's list arrives.
    get('#api-key-list').replaceChildren();
    get('#api-key-count').textContent = '';
    get('#api-key-purge-revoked').hidden = true;
  }
  if (apiKeyScopePicker) apiKeyScopePicker.seg.hidden = remote;

  setLabel('#settings-machine-name h4 span', remote ? 'wb.settings.fleet.nameRemote' : 'wb.settings.fleet.name');
  setLabel('#settings-machine-avatar h4 span', remote ? 'wb.settings.fleet.avatarRemote' : 'wb.settings.fleet.avatarTitle');
  get('#fleet-self-label').textContent = name;
  if (remote || get('#fleet-self-edit').hidden) {
    setFleetSelfEditing(false);
    get('#fleet-self-name').value = remote ? '' : name;
  }
  const lock = get('#fleet-self-locked');
  lock.parentElement.hidden = !remote;
  lock.textContent = remote ? t('wb.settings.fleet.localOnly', { name }) : '';
  get('#fleet-rename-hint').hidden = remote;
  get('#fleet-avatar-open').disabled = remoteIsReadOnly();
  get('#fleet-self-avatar').replaceChildren(avatarNode(document, { name, color, src, size: 'lg' }));
  get('#fleet-self-avatar-none').hidden = hasAvatar;
  setLabel('#fleet-avatar-open span', hasAvatar ? 'wb.settings.fleet.avatarChange' : 'wb.settings.fleet.avatarUpload');

  settingsPage.identity.render({
    avatar: avatarNode(document, { name: remote ? name : name || address, color, src, size: 'md' }),
    name: remote ? name : name || address, address: remote || name ? address : '', version: core ? 'zylos v' + core : '',
  });
}

// Crop in the browser, then upload to the machine the page describes.
async function changeLocalAvatar(file) {
  if (remoteIsReadOnly()) return;
  const url = settingsAvatarUrl();
  const { viewingRemote: remote } = viewedMachine();
  const name = viewedAgentName();
  const has = typeof settingsMachineAvatar(remote).version === 'string';
  const title = remote ? (has ? 'wb.settings.fleet.avatarChange' : 'wb.settings.fleet.avatarUpload')
    : has ? 'wb.settings.fleet.avatarChangeTitle' : 'wb.settings.fleet.avatarUploadTitle';
  const blob = await cropAvatarDialog(document, { t, file, title: t(title) });
  if (!blob || url !== settingsAvatarUrl() || remoteIsReadOnly()) return;
  fleetManageStatus(t('fleet_manage.saving'), 'running', '#fleet-avatar-view');
  try {
    const resp = await fetch(url, { method: 'PUT', headers: { 'Content-Type': blob.type }, body: blob });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(fleetManageError(data.error?.code ?? data.error, t('fleet_manage.save_failed')));
    const current = url === settingsAvatarUrl();
    const row = remote ? state.fleet?.items?.find(agent => !agent.self && agent.name === name) : localFleetRow();
    if (row) row.avatar_version = data.avatar_version;
    if (current && state.dashboardState?.agent) state.dashboardState.agent.avatar_version = data.avatar_version;
    avatars.put(url, data.avatar_version, blob);
    if (!current) return;
    fleetManageStatus(t('fleet_manage.saved'), 'success', '#fleet-avatar-view');
    refreshFleet().catch(() => {});
  } catch (err) {
    if (url === settingsAvatarUrl()) fleetManageStatus(err.message, 'error', '#fleet-avatar-view');
  }
}

function remoteAvatar(agent) {
  const row = state.fleet?.items?.find(item => item.name === agent.name && item.self !== true);
  return avatarNode(document, { name: agent.name, color: row?.color, size: 'xs',
    src: avatars.src(api(`/fleet/${encodeURIComponent(agent.name)}/api/instance/avatar`), row ? row.avatar_version ?? null : undefined) });
}

function renderFleetManage(agents, data = null) {
  if (data) {
    localFleetName = data.self.name || '';
    if (Number.isSafeInteger(data.total)) fleetManageModal._agentTotal = data.total;
  }
  fleetManageModal._agents = agents;
  renderSettingsMachine();
  fleetManageModal.querySelector('#fleet-agent-count').textContent = t('wb.settings.fleet.count', { count: fleetManageModal._agentTotal ?? 0 });
  renderRemoteAgents(fleetManageModal.querySelector('#fleet-agent-list'), agents, { t,
    technical: document.documentElement.dataset.detail === 'technical', latency: (root, samples) => renderLatency(root, samples, { t }), onRemove: removeFleetAgent,
    avatar: remoteAvatar });
}

/** One page of keys from the server, with the counts of all active and revoked keys for the card header. */
function renderApiKeys(keys, { counts = { active: 0, revoked: 0 } } = {}) {
  const purgeBtn = fleetManageModal.querySelector('#api-key-purge-revoked');
  if (purgeBtn) { purgeBtn.hidden = !counts.revoked; purgeBtn.textContent = t('wb.settings.keys.purge', { count: counts.revoked }); }
  fleetManageModal.querySelector('#api-key-count').textContent = t('wb.settings.keys.counts', counts);
  const root = fleetManageModal.querySelector('#api-key-list');
  // A search that finds nothing says so below the list; "no keys yet" is only for an instance without any.
  if (!keys.length && counts.active + counts.revoked > 0) root.replaceChildren();
  else settingsWiring().renderKeyTable(root, keys);
}

function renderCreatedApiKey(createdKey) {
  const panel = fleetManageModal.querySelector('#api-key-created');
  fleetManageModal._createdKey = createdKey || null;
  renderCreatedKey(panel, createdKey, { t, onCopy: copyCreatedApiKey, onDismiss: () => renderCreatedApiKey(null) });
  if (createdKey) panel.scrollIntoView({ block: 'nearest' });
}

/** Settings confirmations share the dashboard's own dialog instead of the browser prompt. */
function settingsWiring() {
  return settingsWiring.value ??= wireSettingsConfirmations({
    document, t, runner: pageActions(),
    recheck: () => requestAgentJson('/api/instance/actions/recheck-runtime-cli', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }),
    checkRuntimeAuth: runtime => requestAgentJson('/api/instance/actions/check-runtime-auth', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ runtime }),
    }),
    setBusy: setModalBodyDisabled, remoteTarget: viewedRemoteTarget,
    keyPage: {
      request: async (method, path, body) => {
        const resp = await fetch(keysUrl(path), body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { ok: resp.ok, data: await resp.json() };
      },
      reload: () => keyList?.refresh(), renderCreated: renderCreatedApiKey, remote: () => viewedMachine().viewingRemote, createdKey: () => fleetManageModal?._createdKey ?? null,
      status: (text, kind) => fleetManageStatus(text, kind, '#api-key-list'), busy: setApiKeyBusy, errorText: fleetManageError,
    },
    writable: () => !remoteIsReadOnly(), onGroup: openWorkbenchGroup,
    // A refusal is an answer the card shows; only a lost reply rejects.
    credentialRequest: async (method, path, body) => {
      try {
        return { ok: true, data: await requestAgentJson(path, body === undefined ? { method }
          : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) };
      } catch (error) {
        if (error?.result && typeof error.result === 'object' && error.result.error) return { ok: false, data: error.result };
        throw error;
      }
    },
    operation: runtimeOperation, onInstance: current => applySse('instance', current),
    engineVersion: (root, runtime) => renderEngineVersion(root, state.dashboardState?.versions, {
      runtime, actions: engineActions, feedbackRuntime: upgradeRuntime,
      pending: inlineActions['upgrade-cc']?.pending, busy: inlineActions['upgrade-cc']?.busy, blocked: Boolean(runtimeOperation()),
      canUpgrade: !runtimeNotFound({ instance: state.dashboardState }, runtime),
      t, readOnly: remoteIsReadOnly(),
    }),
  });
}
function confirmSetting(body, options) {
  return settingsWiring().confirm(body, options);
}

async function copyCreatedApiKey() {
  const key = fleetManageModal?._createdKey?.plaintext_key || '';
  if (!key) return;
  if (await copyText(key)) {
    fleetManageStatus(t('fleet_manage.key_copied'), 'success', '#api-key-created');
  } else {
    fleetManageStatus(t('fleet_manage.copy_failed'), 'error', '#api-key-created');
  }
}

/** One page of the key list (GET /api/keys); a refused request throws an error carrying the response's code. */
function settingsListParams({ q, cursor, limit, total }) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (q) params.set('q', q);
  if (cursor) params.set('cursor', cursor);
  if (total) params.set('include', 'total');
  return params;
}

async function readApiKeys(page) {
  const resp = await fetch(keysUrl(`/api/keys?${settingsListParams(page)}`), { cache: 'no-store' });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw Object.assign(new Error(fleetManageError(data.error?.code, t('fleet_manage.keys_load_failed'))), { code: data.error?.code });
  return data;
}

async function testFleetAgent() {
  const body = fleetFormValues();
  setFleetAddBusy(true);
  fleetManageStatus(t('fleet_manage.testing'), 'running', '#fleet-add-form');
  try {
    const resp = await fetch(api('/api/fleet/agents/test'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ base_url: body.base_url, read_api_key: body.read_api_key })
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(fleetManageError(data.error?.code, data.error?.message || t('fleet_manage.test_failed')));
    if (data.reachable) {
      fleetManageStatus(t('fleet_manage.test_ok', { scope: data.scope || 'read' }), 'success', '#fleet-add-form');
    } else {
      fleetManageStatus(fleetManageError(data.error?.code || 'unreachable', data.error?.message || t('fleet_manage.test_failed')), 'error', '#fleet-add-form');
    }
  } catch (err) {
    fleetManageStatus(err.message, 'error', '#fleet-add-form');
  } finally {
    setFleetAddBusy(false);
  }
}

async function saveFleetAgent() {
  const body = fleetFormValues();
  setFleetAddBusy(true);
  fleetManageStatus(t('fleet_manage.saving'), 'running', '#fleet-add-form');
  try {
    const resp = await fetch(api('/api/fleet/agents'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(fleetManageError(data.error?.code, t('fleet_manage.save_failed')));
    fleetManageModal.querySelector('#fleet-add-name').value = '';
    fleetManageModal.querySelector('#fleet-add-url').value = '';
    fleetManageModal.querySelector('#fleet-add-key').value = '';
    await machineList?.refresh({ first: true });
    fleetManageStatus(t('fleet_manage.saved'), 'success', '#fleet-add-form');
    await refreshFleet();
    return true;
  } catch (err) {
    fleetManageStatus(err.message, 'error', '#fleet-add-form');
    return false;
  } finally {
    setFleetAddBusy(false);
  }
}

async function removeFleetAgent(name) {
  if (!(await confirmSetting(t('fleet_manage.remove_confirm', { name }), { title: t('wb.settings.confirm.removeMachine'), ok: t('wb.settings.fleet.remove'), danger: true }))) return;
  fleetManageStatus(t('fleet_manage.removing'), 'running', '#fleet-agent-list');
  try {
    const resp = await fetch(api(`/api/fleet/agents/${encodeURIComponent(name)}`), { method: 'DELETE' });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error?.message || t('fleet_manage.remove_failed'));
    await machineList?.refresh({ first: true });
    fleetManageStatus(t('fleet_manage.removed'), 'success', '#fleet-agent-list');
    await refreshFleet();
  } catch (err) {
    fleetManageStatus(err.message, 'error', '#fleet-agent-list');
  }
}

async function createApiKey() {
  const body = apiKeyFormValues();
  const pendingKeyName = fleetManageModal?._createdKey?.name;
  if (pendingKeyName && !(await confirmSetting(t('fleet_manage.replace_created_key_confirm', { name: pendingKeyName }), { title: t('wb.settings.confirm.replaceShownKey'), danger: false }))) return;
  const createRow = fleetManageModal.querySelector('#api-key-create')?.parentElement;
  if (!body.scope) {
    apiKeyScopeHint = t('wb.settings.keys.permsRequired');
    fleetManageStatus(apiKeyScopeHint, 'error', createRow);
    return;
  }
  setApiKeyBusy(true);
  fleetManageStatus(t('fleet_manage.creating_key'), 'running', createRow);
  try {
    const resp = await fetch(keysUrl('/api/keys'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(fleetManageError(data.error?.code, t('fleet_manage.key_save_failed')));
    fleetManageModal.querySelector('#api-key-name').value = '';
    apiKeyScopePicker?.reset();
    keyList?.refresh();
    renderCreatedApiKey({ name: data.key?.name || body.name, plaintext_key: data.plaintext_key });
    fleetManageStatus(t('fleet_manage.key_created_status'), 'success', createRow);
  } catch (err) {
    fleetManageStatus(err.message, 'error', createRow);
  } finally {
    setApiKeyBusy(false);
  }
}

async function purgeRevokedApiKeys() {
  if (!(await settingsWiring().confirmChange(t('fleet_manage.purge_revoked_confirm'), { title: t('wb.settings.confirm.purgeRevoked'), ok: t('wb.settings.keys.purgeOk'), danger: true }))) return;
  setApiKeyBusy(true);
  fleetManageStatus(t('fleet_manage.purging_revoked'), 'running', '#api-key-list');
  try {
    const resp = await fetch(keysUrl('/api/keys/purge-revoked'), { method: 'POST' });
    const data = await resp.json();
    if (!resp.ok) throw new Error(fleetManageError(data.error?.code, t('fleet_manage.purge_revoked_failed')));
    keyList?.refresh();
    // A new key still shown once may have been revoked elsewhere and cleared just now: stop showing it.
    const shown = fleetManageModal?._createdKey?.name;
    if (shown && data.purged > 0 && !(await keyStillListed(readApiKeys, shown).catch(() => true))) renderCreatedApiKey(null);
    fleetManageStatus(countLabel(t, 'fleet_manage.purge_revoked_status', data.purged ?? 0), 'success', '#api-key-list');
  } catch (err) {
    fleetManageStatus(err.message, 'error', '#api-key-list');
  } finally {
    setApiKeyBusy(false);
  }
}

async function saveFleetSelfName() {
  const name = fleetManageModal.querySelector('#fleet-self-name').value.trim();
  fleetManageStatus(t('fleet_manage.saving'), 'running', '#fleet-self-edit');
  try {
    const resp = await fetch(api('/api/instance/name'), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name })
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(fleetManageError(data.error?.code, t('fleet_manage.save_failed')));
    fleetManageStatus(t('fleet_manage.saved'), 'success', '#fleet-self-edit');
    await refreshState();
    await refreshFleet();
    localFleetName = name;
    renderSettingsMachine();
    return true;
  } catch (err) {
    fleetManageStatus(err.message, 'error', '#fleet-self-edit');
    return false;
  }
}

let settingsModal = null;

function createSettingsModal() {
  if (settingsModal) return settingsModal;
  const overlay = document.createElement('div');
  overlay.id = 'settings-modal';
  overlay.hidden = true;
  const head = (iconName, key, sub = '', id = '') => `<div class="wb-set-card-h"><h4><i class="wb-ico wb-ico-${iconName} wb-ico-xs" aria-hidden="true"></i><span${id ? ` id="${id}"` : ''} data-i18n="${key}">${esc(t(key))}</span></h4>${sub}<span class="wb-set-card-acts"></span></div>`;
  const priceHead = (cost) => `<thead><tr><th data-i18n="wb.settings.colModel">${esc(t('wb.settings.colModel'))}</th><th data-i18n="settings.col_input">${esc(t('settings.col_input'))}</th><th data-i18n="settings.col_output">${esc(t('settings.col_output'))}</th><th data-i18n="settings.col_cache_read">${esc(t('settings.col_cache_read'))}</th><th data-i18n="settings.col_cache_write">${esc(t('settings.col_cache_write'))}</th>${cost ? `<th data-i18n="wb.settings.col7d">${esc(t('wb.settings.col7d'))}</th>` : ''}<th></th></tr></thead>`;
  const addButton = id => `<button class="wb-btn" id="${id}" type="button"><i class="wb-ico wb-ico-plus wb-ico-xs" aria-hidden="true"></i><span data-i18n="wb.settings.addModel">${esc(t('wb.settings.addModel'))}</span></button>`;
  overlay.innerHTML = `
    <div class="wb-set-card" id="settings-model-pricing-group">
      <div class="wb-set-card-h"><h4><span id="settings-price-title"></span></h4>
        <span class="wb-set-card-sub wb-tip-anchor"><button class="wb-link-btn wb-sub-link" id="pricing-tip" type="button" data-i18n="wb.settings.howMatch">${esc(t('wb.settings.howMatch'))}</button>
        <span class="tip-popover" id="pricing-popover" hidden><span data-i18n="tip.pricing">${t('tip.pricing')}</span> <span data-i18n="settings.base_rates_note">${esc(t('settings.base_rates_note'))}</span></span></span>
        <span class="wb-set-card-sub" id="settings-price-count"></span></div>
      <div class="settings-table-scroll"><table class="wb-ptable" id="settings-price-table">${priceHead(true)}<tbody id="settings-price-rows"></tbody></table></div>
      <div class="wb-more-row" id="settings-price-more">${addButton('settings-add-model')}</div>
    </div>
    <div class="wb-set-card" id="settings-priority-pricing-group" hidden>
      ${head('clock', 'settings.priority_model_pricing', `<span class="wb-set-card-sub" data-i18n="wb.settings.prioritySub">${esc(t('wb.settings.prioritySub'))}</span>`)}
      <div class="settings-table-scroll"><table class="wb-ptable" id="settings-priority-price-table">${priceHead(false)}<tbody id="settings-priority-price-rows"></tbody></table></div>
      <div class="wb-more-row">${addButton('settings-add-priority-model')}</div>
    </div>
    <div class="wb-set-card" id="settings-fast-mode-group">
      ${head('clock', 'settings.fast_mode', `<span class="wb-set-card-sub" data-i18n="wb.settings.fastSub">${esc(t('wb.settings.fastSub'))}</span>`)}
      <label class="wb-set-inline"><span data-i18n="settings.fast_override">${esc(t('settings.fast_override'))}</span>
        <input id="settings-fast-multiplier" class="wb-input wb-input-num" type="number" min="0.1" step="0.1" /><span>×</span></label>
      <p class="wb-note" data-i18n="settings.fast_defaults_note">${esc(t('settings.fast_defaults_note'))}</p>
    </div>
    <div class="wb-set-card" id="observer-settings-group">
      ${head('term', 'wb.settings.observer.title')}
      <div class="wb-obs-state"><span class="wb-hdot" id="observer-settings-dot"></span><b id="observer-settings-state">${esc(t('status.loading'))}</b><small id="observer-settings-platform"></small></div>
      <p class="wb-note" id="observer-settings-recovery" hidden></p>
      <div class="wb-set-inline observer-settings-actions">
        <button class="wb-btn wb-btn-primary" id="observer-install" type="button" data-i18n="observer.install_enable">${esc(t('observer.install_enable'))}</button>
        <button class="wb-btn wb-btn-primary" id="observer-enable" type="button" data-i18n="observer.enable">${esc(t('observer.enable'))}</button>
        <button class="wb-btn" id="observer-disable" type="button">${esc(t('observer.disable'))}</button>
        <button class="wb-btn wb-btn-danger-text" id="observer-uninstall" type="button">${esc(t('observer.uninstall'))}</button>
      </div>
      <p class="wb-note" id="observer-settings-status" role="status" hidden></p>
      <p class="wb-note" data-i18n="wb.settings.observerNote">${esc(t('wb.settings.observerNote'))}</p>
    </div>
  <div class="wb-note" id="settings-readonly-note" hidden></div>
  <div class="wb-note" id="settings-status" role="status" hidden></div>
  <div class="wb-savebar settings-footer" hidden>
    <span id="settings-dirty"></span><span class="wb-grow"></span>
    <button class="wb-btn" id="settings-cancel" type="button" data-i18n="wb.settings.revert">${esc(t('wb.settings.revert'))}</button>
    <button class="wb-btn wb-btn-primary" id="settings-save" type="button" data-i18n="btn.save">${esc(t('btn.save'))}</button>
  </div>`;
  document.body.appendChild(overlay);
  settingsModal = overlay;

  overlay.querySelector('#settings-cancel').addEventListener('click', () => refreshSettingsPage());
  overlay.querySelector('#settings-save').addEventListener('click', saveSettings);
  overlay.querySelector('#settings-add-model').addEventListener('click', () => settingsPricing?.addRow(false));
  overlay.querySelector('#settings-add-priority-model').addEventListener('click', () => settingsPricing?.addRow(true));
  overlay.querySelector('#observer-install').addEventListener('click', () => runObserverLifecycle('install'));
  overlay.querySelector('#observer-enable').addEventListener('click', () => runObserverLifecycle('enable'));
  overlay.querySelector('#observer-disable').addEventListener('click', () => runObserverLifecycle('disable'));
  overlay.querySelector('#observer-uninstall').addEventListener('click', () => runObserverLifecycle('uninstall'));

  const pricingTip = overlay.querySelector('#pricing-tip');
  const pricingPop = overlay.querySelector('#pricing-popover');
  if (pricingTip && pricingPop) {
    pricingTip.addEventListener('click', (e) => { e.stopPropagation(); pricingPop.hidden = !pricingPop.hidden; });
    document.addEventListener('click', () => { pricingPop.hidden = true; });
  }

  return overlay;
}

function applySettingsReadOnly(readOnly) {
  if (!settingsModal) return;
  const note = settingsModal.querySelector('#settings-readonly-note');
  if (note) {
    note.textContent = t('settings.read_only_note');
    note.hidden = !readOnly;
  }
  settingsModal.querySelector('#settings-save').disabled = readOnly;
  settingsModal.querySelector('#settings-add-model').disabled = readOnly;
  settingsModal.querySelector('#settings-add-priority-model').disabled = readOnly;
  settingsModal.querySelectorAll('.settings-input, .settings-remove-btn').forEach((el) => {
    if (!el.closest('.manage-panel')) el.disabled = readOnly;
  });
  settingsModal.querySelectorAll('.observer-settings-actions button').forEach((el) => {
    el.disabled = readOnly || Boolean(state.observer.lifecyclePending);
  });
}

function observerStatusLabel(status) {
  if (!status) return t('value.unknown');
  if (observerRecoveryReason(status)) return t('observer.state_recovery');
  if (status.state === 'installed' && status.desired?.enabled) {
    const count = runningObserverGroups(state.observer.groups).length;
    return state.observer.groups && count
      ? countLabel(t, 'wb.observer.enabledRunning', count)
      : t(state.observer.groups ? 'wb.observer.enabledNone' : 'observer.state_enabled');
  }
  if (status.state === 'installed') return t('observer.state_disabled');
  if (status.state === 'not_installed') return t('observer.state_not_installed');
  if (status.state === 'unsupported' && status.artifactAvailable) return t('observer.state_unvalidated');
  if (status.state === 'unsupported') return t('observer.state_unsupported');
  if (status.state === 'failed') return t('observer.state_failed');
  return status.state || t('value.unknown');
}

function renderObserverStatus(status = state.observer.status) {
  const recoveryReason = observerRecoveryReason(status);
  const available = observerPageAvailable(status);
  renderObserverSizeForm(status);
  const stateEl = settingsModal?.querySelector('#observer-settings-state');
  const platformEl = settingsModal?.querySelector('#observer-settings-platform');
  if (stateEl) stateEl.textContent = observerStatusLabel(status);
  const dot = settingsModal?.querySelector('#observer-settings-dot');
  if (dot) dot.className = 'wb-hdot' + (available ? '' : status?.state === 'installed' && !recoveryReason ? ' warn' : ' err');
  renderObserverPage();
  const recoveryEl = settingsModal?.querySelector('#observer-settings-recovery');
  if (recoveryEl) {
    recoveryEl.hidden = !recoveryReason;
    recoveryEl.textContent = recoveryReason ? `${t(status?.desired?.removalState ? 'observer.removal_recovery_hint' : 'observer.recovery_hint')} (${recoveryReason})` : '';
  }
  if (platformEl) {
    const version = status?.version ? ` · Zellij ${status.version}` : '';
    platformEl.textContent = status?.platform ? `${status.platform}${version}` : '';
  }
  const readOnly = remoteIsReadOnly();
  const install = settingsModal?.querySelector('#observer-install');
  const enable = settingsModal?.querySelector('#observer-enable');
  const disable = settingsModal?.querySelector('#observer-disable');
  const uninstall = settingsModal?.querySelector('#observer-uninstall');
  if (install) install.hidden = Boolean(recoveryReason) || status?.state !== 'not_installed';
  if (enable) enable.hidden = Boolean(recoveryReason) || status?.state !== 'installed' || status?.desired?.enabled === true;
  if (disable) {
    disable.hidden = Boolean(status?.desired?.removalState) || (!recoveryReason && (status?.state !== 'installed' || status?.desired?.enabled !== true));
    disable.textContent = t(recoveryReason ? 'observer.retry_cleanup' : 'observer.disable');
  }
  if (uninstall) {
    uninstall.hidden = !recoveryReason && status?.state !== 'installed' && status?.state !== 'failed';
    uninstall.textContent = t(status?.desired?.removalState ? 'observer.retry_uninstall' : 'observer.uninstall');
  }
  for (const button of [install, enable, disable, uninstall]) {
    if (button) button.disabled = readOnly || Boolean(state.observer.lifecyclePending);
  }
}

async function refreshObserverStatus({ quiet = false, signal } = {}) {
  const targetKey = observerTargetKey();
  const requestGeneration = state.observer.statusGeneration =
    (Number.isInteger(state.observer.statusGeneration) ? state.observer.statusGeneration : 0) + 1;
  const query = state.observer.group === undefined ? '' : `?session_group=${encodeURIComponent(state.observer.group)}`;
  const endpoint = observerEndpoint('/api/observer/status' + query);
  const request = { targetKey, promise: null };
  state.observer.statusRequest = request;
  request.promise = (async () => {
    try {
      const [resp, groups] = await Promise.all([
        fetch(endpoint, { cache: 'no-store', signal }),
        fetch(observerEndpoint('/api/groups?side=running'), { cache: 'no-store', signal }).then(response => { if (!response.ok) throw Error('read_failed'); return response.json(); }).catch(() => null)
      ]);
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw observerRequestError(data, resp.status);
      if (state.observer.statusGeneration !== requestGeneration || observerTargetKey() !== targetKey) return null;
      state.observer.status = data;
      if (state.observer.group !== undefined && groups && !groups.items?.some(row => (row.id ?? row.sessionGroup) === state.observer.group)) {
        const selected = await fetch(observerEndpoint(groupDetailPath(state.observer.group ?? 'origin')), { cache: 'no-store', signal }).then(response => response.ok ? response.json() : null).catch(() => null);
        if (state.observer.statusGeneration !== requestGeneration || observerTargetKey() !== targetKey) return null;
        if (selected) groups.items = [...(groups.items ?? []), selected];
      }
      if (groups) groups.rows = (groups.items ?? []).map(row => displayGroupRow(row));
      state.observer.groups = groups;
      renderObserverStatus(data);
      if (data && state.observer.intent && (data.desired?.enabled !== true || observerRecoveryReason(data))) {
        await closeObserver({ preserveNotice: true });
        setObserverNotice(t(observerRecoveryReason(data) ? 'observer.recovery_hint' : 'observer.not_available'), 'error');
      }
      return data;
    } catch (error) {
      if (state.observer.statusGeneration !== requestGeneration || observerTargetKey() !== targetKey) return null;
      state.observer.status = null;
      renderObserverStatus(null);
      throw error;
    }
  })();
  try { return await request.promise; }
  catch (error) { if (!quiet) throw error; return null; }
}

async function loadMoreObserverGroups() {
  const groups = state.observer.groups, targetKey = observerTargetKey();
  if (!groups?.nextCursor || groups.loading) return;
  const current = () => state.observer.groups === groups && observerTargetKey() === targetKey;
  groups.loading = true;
  renderObserverPage();
  try {
    const next = await readGroupPage(async path => {
      const response = await fetch(observerEndpoint(path), { cache: 'no-store', signal: AbortSignal.timeout(30000) });
      const value = await response.json();
      if (!response.ok) throw observerRequestError(value, response.status);
      return value;
    }, { side: 'running', cursor: groups.nextCursor });
    if (!current()) return;
    const loaded = new Map(groups.rows.map(row => [row.sessionGroup, row]));
    for (const row of next.rows) loaded.set(row.sessionGroup, row);
    groups.rows = [...loaded.values()];
    groups.nextCursor = next.nextCursor;
  } catch (error) {
    if (!current()) return;
    if (error.code === 'invalid_cursor') await refreshObserverStatus({ quiet: true });
  } finally {
    groups.loading = false;
    if (current()) renderObserverPage();
  }
}

// Disabling and uninstalling close the open terminal view, so both ask first; only uninstalling is destructive.
// The same buttons retrying a cleanup or an uninstall already under way finish what was asked before and do not ask again.
function confirmObserverStop(action) {
  const status = state.observer.status;
  if (action === 'disable' ? observerRecoveryReason(status) : status?.desired?.removalState) return Promise.resolve(true);
  return action === 'uninstall'
    ? confirmSetting(t('wb.settings.observer.uninstallBody'), { title: t('wb.settings.observer.uninstallTitle'), ok: t('observer.uninstall'), danger: true })
    : confirmSetting(t('wb.settings.observer.disableBody'), { title: t('wb.settings.observer.disableTitle'), ok: t('observer.disable'), danger: false });
}

async function runObserverLifecycle(action) {
  if (remoteIsReadOnly()) return;
  if (['install', 'enable'].includes(action) && observerRecoveryReason(state.observer.status)) return;
  if (['disable', 'uninstall'].includes(action) && (!(await confirmObserverStop(action)) || remoteIsReadOnly())) return;
  const targetKey = observerTargetKey();
  const generation = state.observer.lifecycleGeneration = (state.observer.lifecycleGeneration || 0) + 1;
  state.observer.lifecyclePending = generation;
  const current = () => state.observer.lifecycleGeneration === generation && observerTargetKey() === targetKey;
  const method = action === 'uninstall' ? 'DELETE' : 'POST';
  const path = action === 'install' || action === 'uninstall'
    ? '/api/observer/install'
    : `/api/observer/${action}`;
  const endpoint = observerEndpoint(path);
  const statusEl = settingsModal?.querySelector('#observer-settings-status');
  const buttons = settingsModal?.querySelectorAll('.observer-settings-actions button') || [];
  buttons.forEach((button) => { button.disabled = true; });
  if (statusEl) {
    statusEl.hidden = false;
    statusEl.className = 'modal-status';
    statusEl.textContent = t('observer.working');
  }
  try {
    if (action === 'disable' || action === 'uninstall') await closeObserver({ release: true });
    if (!current()) return;
    const resp = await fetch(endpoint, { method, headers: { 'Content-Type': 'application/json' } });
    const data = await resp.json().catch(() => ({}));
    if (!current()) return;
    if (!resp.ok) throw new Error(data.error?.message || t('observer.action_failed'));
    const refreshGeneration = state.observer.statusGeneration + 1;
    const refreshed = await refreshObserverStatus({ quiet: true });
    if (!current()) return;
    if (!refreshed && state.observer.statusGeneration === refreshGeneration) {
      state.observer.status = data;
      renderObserverStatus(data);
    }
    if (statusEl) {
      statusEl.className = 'modal-status settings-status-ok';
      statusEl.textContent = t('observer.action_done');
    }
  } catch (error) {
    if (!current()) return;
    if (statusEl) statusEl.textContent = error.message;
    await refreshObserverStatus({ quiet: true });
  } finally {
    if (state.observer.lifecyclePending === generation) state.observer.lifecyclePending = null;
    renderObserverStatus();
  }
}

let settingsPage = null;
let keyList = null;
let machineList = null;
let machineReads = 0;
const settingsLists = [];
/** One of the settings page's long lists: search above, one page of rows, the pager below. */
function mountSettingsList(list, rowSelector, placeholderKey, server = null) {
  const pager = mountPagedList({ document, t, list, rows: () => [...list.querySelectorAll(rowSelector)], placeholder: t(placeholderKey), server });
  list.before(pager.search); list.after(pager.empty, pager.pager);
  settingsLists.push(() => { pager.setPlaceholder(t(placeholderKey)); pager.relabel(); });
  return pager;
}
let settingsLoader = null;
let settingsPricing = null;
let settingsDefaults = null;
let engineActions = null;
let upgradeRuntime = null;
// The runtime switch or CLI upgrade this page has sent and not yet had an answer for. Otherwise the
// server's report (instance operation_in_progress) says which one is running, wherever it was started.
let localRuntimeOperation = null;
const runtimeOperation = () => localRuntimeOperation ?? state.dashboardState?.operation_in_progress ?? null;
function refreshRuntimeOperation() { settingsDefaults?.refreshLocks(); settingsDefaults?.refreshVersion(); }
let settingsVersionRoot = null;
let settingsChat = null;
let settingsHosts = null;
let settingsTimezone = null;
let settingsNoticeLanguage = null;
let settingsSandboxDefault = null;

function initSettingsPage() {
  const root = $('#tab-settings');
  const oldSettings = createSettingsModal(), oldFleet = createFleetManageModal(), oldActions = createActionsModal();
  const controls = ['#wb-detail-toggle', '#fleet-sound-toggle', '#logout-btn'].map(selector => {
    const node = $(selector); return selector === '#wb-detail-toggle' ? node?.closest('label') : node;
  });
  settingsPage = composeSettings(root, { settings: oldSettings, fleet: oldFleet, actions: oldActions, controls, t });
  oldSettings.remove(); oldFleet.remove(); oldActions.remove();
  for (const box of root.querySelectorAll('.settings-table-scroll, #api-key-list')) watchScrollHint(box);
  // The server pages and searches the key list: there can be any number of keys.
  keyList = mountSettingsList(root.querySelector('#api-key-list'), 'tbody tr', 'wb.settings.keys.search', {
    readPage: readApiKeys, render: renderApiKeys, onError: err => fleetManageStatus(err.message, 'error', '#api-key-list'),
  });
  machineList = mountSettingsList(root.querySelector('#fleet-agent-list'), '.wb-agent-row', 'wb.settings.fleet.search', {
    async readPage(page) {
      machineReads++;
      try {
        const response = await draftFetch(api(`/api/fleet/agents?${settingsListParams(page)}`), { cache: 'no-store' });
        const data = await response.json();
        if (!response.ok) throw Object.assign(new Error(data.error?.message ?? 'read_failed'), { code: data.error?.code });
        return data;
      } finally { machineReads--; }
    },
    render: renderFleetManage,
    onError: error => fleetManageStatus(error.message, 'error', '#fleet-agent-list'),
  });
  settingsModal = root; fleetManageModal = root; actionsModal = settingsPage.actionsScope;
  // Keep these controls and their notices when the default engine card redraws.
  engineActions = oldActions.querySelector('#settings-engine-actions');
  settingsVersionRoot = settingsPage.slots.version;
  let theme = 'light'; try { theme = localStorage.getItem(THEME_KEY) || theme; } catch {}
  mountThemeControl(settingsPage.prefs.theme, { t, value: theme, onChange: initTheme });
  mountLanguageControl(settingsPage.prefs.lang, { t, value: getLocale(), onChange: changeLocale });
  const defaults = root.querySelector('#settings-defaults');
  settingsChat = mountChatSettings(settingsPage.slots.chat, { t,
    local: () => !viewedMachine().viewingRemote,
    read: () => requestAgentJson('/api/settings/chat'),
    write: body => requestAgentJson('/api/settings/chat', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  settingsHosts = mountSessionHostSettings(settingsPage.slots.hosts, { t, locale: getLocale, confirm: (body, options) => settingsWiring().confirmChange(body, options),
    // This machine, or another one reached with its admin key; an older machine that refuses them leaves them hidden.
    local: () => !remoteIsReadOnly(),
    read: page => requestAgentJson(`/api/session-hosts?${settingsListParams(page)}`),
    readChannels: () => requestAgentJson('/api/session-hosts/channels'),
    write: body => requestAgentJson('/api/session-hosts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  settingsTimezone = mountTimezoneSettings(settingsPage.slots.timezone, { t,
    read: () => requestAgentJson('/api/settings/timezone'),
    write: body => requestAgentJson('/api/settings/timezone', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    restart: body => requestAgentJson('/api/settings/timezone/actions/restart-services', { signal: AbortSignal.timeout(90_000), method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    confirm: confirmSetting, writable: () => !remoteIsReadOnly(),
    identity: observerTargetKey, target: viewedRemoteTarget, onSaved: () => refreshState().catch(() => {}),
  });
  const defaultsPath = '/api/instance/defaults';
  settingsNoticeLanguage = mountNoticeLanguageSettings(settingsPage.slots.noticeLanguage, { t,
    write: language => requestAgentJson(defaultsPath, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'notice-language', language }) }),
    writable: () => !remoteIsReadOnly(), identity: () => agentPath(defaultsPath),
  });
  settingsSandboxDefault = mountSandboxDefaultSettings(settingsPage.slots.sandboxDefault, { t,
    write: enabled => requestAgentJson(defaultsPath, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'sandbox-new-components-default', enabled }) }),
    writable: () => !remoteIsReadOnly(), identity: () => agentPath(defaultsPath),
  });
  const read = async path => { const target = observerTargetKey(); const value = await requestAgentJson(path); if (target !== observerTargetKey()) throw Error('view_changed'); return value; };
  settingsLoader = createSettingsLoader({ read, onLoad(value) {
    settingsNoticeLanguage.load(Object.values(value.metadata).find(meta => meta?.notice_language)?.notice_language);
    settingsSandboxDefault.load(value.instance);
    if (value.instance && state.dashboardState) state.dashboardState = { ...state.dashboardState, operation_in_progress: value.instance.operation_in_progress ?? null };
    settingsDefaults?.destroy();
    settingsDefaults = settingsWiring().renderDefaults(defaults, value, read, settingsPage.slots.idleReclaim);
    settingsPricing?.destroy(); settingsPricing = null;
    if (value.prices) {
      settingsPricing = createPricingPanel({ root: settingsPage.sections.pricing, host: root, groupCounts: value.groupCounts.pricing,
        data: value.prices, usage: value.usage, t, formatTokens: tok, writable: () => !remoteIsReadOnly(), onDirty: count => settingsPage.badge('pricing', count),
        write: body => requestAgentJson('/api/settings/pricing', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    } else { const status = root.querySelector('#settings-status'); status.hidden = false; status.textContent = t('wb.readFailed'); }
    refreshSettingsLocks(); refreshSettingsVersion();
  } });
  $('#wb-detail-toggle').addEventListener('change', () => {
    refreshSettingsVersion();
    if (fleetManageModal?._agents) renderFleetManage(fleetManageModal._agents);
  });
  refreshSettingsVersion();
}

// The zylos version card shows the last update check; the engine card draws its own CLI version.
let coreUpdate;
function refreshSettingsVersion() {
  if (settingsVersionRoot) renderCoreUpdate(settingsVersionRoot, coreUpdate, { t, formatTime: value => formatZoned(value, getLocale()), onUpgrade: offerCoreUpgrade });
  settingsDefaults?.refreshVersion();
}
async function refreshCoreUpdate() {
  const identity = observerTargetKey();
  coreUpdate = undefined; refreshSettingsVersion();
  let value = null;
  try { value = await fetchJson('/api/instance/core-update'); } catch {}
  if (identity !== observerTargetKey()) return;
  coreUpdate = value; refreshSettingsVersion();
}
// zylos upgrades are done by the agent itself (it can recover from a failed upgrade): the page shows what to ask
// the agent, and confirming copies it. The copy result sits just after the card's redrawn body, so refreshing the
// card keeps it; closing settings clears it (resetSettingsDrafts).
async function offerCoreUpgrade(prompt) {
  const status = settingsVersionRoot;
  if (!(await confirmSetting(prompt, { title: t('wb.settings.version.copyTitle'), ok: t('wb.settings.version.copy'), danger: false }))) return;
  const copied = await copyText(prompt);
  const note = status.parentElement.querySelector('#settings-zylos-copied') ?? Object.assign(document.createElement('p'), { id: 'settings-zylos-copied', className: 'wb-note' });
  note.setAttribute('role', 'status'); note.textContent = t(copied ? 'wb.settings.version.copied' : 'wb.settings.version.copyFailed'); status.after(note);
}
function refreshSettingsLocks() {
  if (!settingsPage) return;
  applySettingsReadOnly(remoteIsReadOnly());
  if (!settingsPricing) { for (const node of settingsModal.querySelectorAll('#settings-save, #settings-add-model, #settings-add-priority-model, #settings-fast-multiplier')) node.disabled = true; }
  for (const node of settingsPage.sections.machine.querySelectorAll('#action-mode')) node.disabled = remoteIsReadOnly();
  syncModeSegment();
  settingsDefaults?.refreshLocks();
  settingsTimezone?.refreshLocks();
  settingsNoticeLanguage?.refreshLocks();
  settingsSandboxDefault?.refreshLocks();
  refreshSettingsVersion();
}
function refreshSettingsPage() {
  closeSettingsModal();
  settingsLoader?.open();
  settingsChat?.refresh();
  settingsHosts?.refresh();
  settingsTimezone?.refresh();
  refreshObserverStatus({ quiet: true }).catch(() => {});
  refreshModeStatus().catch(() => {});
  refreshCoreUpdate();
  if (!viewedMachine().viewingRemote) machineList?.refresh({ first: true });
  renderSettingsMachine();
  if (!remoteIsReadOnly()) keyList?.refresh({ first: true });
}
function openSettingsModal(section = null) {
  showAgentDetail({ navigation: false });
  activateTab('settings', true, section);
}
function closeSettingsModal() {
  settingsLoader?.invalidate();
  fleetManageStatus('');
  settingsChat?.invalidate();
  settingsHosts?.invalidate();
  settingsTimezone?.invalidate();
  settingsNoticeLanguage?.invalidate();
  settingsSandboxDefault?.invalidate();
  settingsDefaults?.destroy(); settingsDefaults = null;
  settingsPricing?.destroy(); settingsPricing = null;
  if (settingsModal) resetSettingsDrafts(settingsModal);
}
async function saveSettings() { return settingsPricing?.save(); }

// ─── Actions Modal ───
let actionsModal = null;
let pendingManualRestart = null;
const inlineActions = {};
let actionTargetGeneration = 0;

function createActionsModal() {
  if (actionsModal) return actionsModal;
  const overlay = document.createElement('div');
  overlay.id = 'actions-modal';
  overlay.hidden = true;
  const spinner = '<i class="wb-ico wb-ico-loader wb-ico-xs wb-action-spinner" aria-hidden="true"></i>';
  const modeButton = mode => `<button type="button" data-mode="${mode}">${spinner}<span data-i18n="wb.settings.session.${mode}">${esc(t('wb.settings.session.' + mode))}</span></button>`;
  overlay.innerHTML = `
    <div class="action-field wb-fld"><label class="wb-fld-l" for="action-mode" data-i18n="actions.session_mode">${esc(t('actions.session_mode'))}</label>
      <div class="wb-seg2" id="action-mode-seg" role="group" aria-label="${esc(t('actions.session_mode'))}">${modeButton('multi')}${modeButton('single')}</div>
      <span class="wb-note wb-action-result" id="action-mode-result" role="status"></span>
      <select id="action-mode" class="wb-vh" tabindex="-1" aria-hidden="true"><option value="single">single</option><option value="multi">multi</option></select></div>
    <p id="action-mode-status" class="wb-note"></p>
    <p id="action-instance-status" class="wb-note"></p>
    <p id="action-restart-status" class="wb-note"></p>
    <div id="settings-engine-actions">
      <div class="wb-action-row">
        <button class="wb-btn" data-action="upgrade-cc" type="button"><i class="wb-ico wb-ico-up wb-ico-xs" aria-hidden="true"></i>${spinner}<span id="action-cli-label"></span></button>
        <span class="wb-note wb-action-result" id="action-upgrade-result" role="status"></span>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  actionsModal = overlay;

  inlineActions['switch-mode'] = createActionFeedback(overlay.querySelector('#action-mode-result'), syncModeSegment);
  const refreshEngine = () => settingsDefaults?.refreshVersion();
  inlineActions['upgrade-cc'] = createActionFeedback(overlay.querySelector('#action-upgrade-result'), refreshEngine);

  bindActionControls(overlay, pageActions(), {
    // The upgrade button sits in the default engine card and upgrades the engine chosen there.
    runtime: () => settingsDefaults?.selectedRuntime() ?? state.dashboardState?.default_runtime,
    onModeSettled: async () => { syncModeSegment(); await refreshModeStatus(); },
  });
  return overlay;
}

function syncModeSegment() {
  const select = actionsModal?.querySelector('#action-mode');
  if (!select) return;
  const group = actionsModal.querySelector('#action-mode-seg');
  const busy = Boolean(group.querySelector('[aria-busy="true"]'));
  group.setAttribute('aria-label', t('actions.session_mode'));
  group.querySelectorAll('button').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.mode === select.value));
    button.disabled = select.disabled || busy;
  });
}

async function refreshModeStatus() {
  const targetKey = observerTargetKey();
  if (pendingManualRestart) {
    try {
      const result = await fetchJson(`/api/groups/origin/restarts/${encodeURIComponent(pendingManualRestart.requestId)}`);
      if (observerTargetKey() !== targetKey) return;
      const text = actionsModal?.querySelector('#action-restart-status');
      const ready = result.group?.ready && result.group.runId !== pendingManualRestart.runId;
      if (text) text.textContent = t('actions.restart_progress', { submission: pendingManualRestart.submission, completion: result.completion === 'deadline_exceeded' ? 'unknown' : result.completion, ready: ready ? t('actions.ready') : t('value.unknown') });
      if (result.completion === 'done' || ready) pendingManualRestart = null;
    } catch { if (observerTargetKey() !== targetKey) return; }
  }
  const text = actionsModal?.querySelector('#action-mode-status');
  try {
    const result = await fetchJson('/api/instance');
    if (observerTargetKey() !== targetKey) return;
    const data = result;
    const status = data.session_mode;
    const mode = ['single', 'multi'].includes(status?.sessionMode) ? status.sessionMode : null;
    if (mode) { const select = actionsModal.querySelector('#action-mode'); select.value = mode; select._current = mode; syncModeSegment(); }
    // The chosen mode is already pressed above; this line only says what is not shown there.
    text.textContent = [mode ? '' : t('value.unknown'), status?.transition?.phase, status?.transition?.reason, status?.supervisor === 'unreachable' ? t('actions.supervisor_unreachable') : '', status?.blocked?.since ? t('actions.blocked_since', { time: formatZoned(status.blocked.since, getLocale()) }) : '', status?.error ? [t('wb.readFailed'), status.error.message].filter(Boolean).join(' · ') : ''].filter(Boolean).join(' · ');
  } catch (error) { if (observerTargetKey() !== targetKey) return; if (text) text.textContent = error.message; }
  const instanceText = actionsModal?.querySelector('#action-instance-status');
  try {
    const result = await fetchJson('/api/instance');
    if (observerTargetKey() !== targetKey) return;
    const origin = await fetchJson('/api/groups/origin?include=');
    const data = { ...result, origin };
    if (observerTargetKey() !== targetKey) return;
    state.originGroup = origin;
    // The line is shown only with technical details on (see wb.css), so it always carries the technical text.
    if (instanceText) instanceText.textContent = instanceStatusText(data, t);
  } catch (error) { if (observerTargetKey() !== targetKey) return; if (instanceText) instanceText.textContent = error.message; }
}

function closeActionsModal() {
  if (!actionsModal) return;
  actionTargetGeneration++;
  for (const action of Object.values(inlineActions)) action.reset();
  upgradeRuntime = null;
  setModalBodyDisabled(false);
}

function setModalBodyDisabled(disabled) {
  const body = actionsModal?.querySelector('.modal-body');
  if (!body) return;
  body.classList.toggle('modal-body-disabled', disabled);
  body.querySelectorAll('button, select, input').forEach(el => { el.disabled = disabled; });
  syncModeSegment();
  if (!disabled) syncAccessControls();
}

async function showConfirm(text, options) {
  const generation = actionTargetGeneration;
  setModalBodyDisabled(true);
  try { return await confirmSetting(text, options) && generation === actionTargetGeneration; }
  finally { setModalBodyDisabled(false); }
}

// The machine a confirmation names when another machine is being viewed, or null for this one.
function viewedRemoteTarget() {
  return state.remoteAgent || REMOTE_AGENT ? viewedAgentName() : null;
}

// The page's actions; see createPageActions. They are the only callers of the action sender below.
function pageActions() {
  return pageActions.value ??= createPageActions({
    t, send: sendAction, confirm: showConfirm, effortLabel,
    readOnly: () => Boolean(remoteIsReadOnly()), remoteTarget: viewedRemoteTarget,
    shownSession: () => ({ sessionGroup: state.originGroup?.sessionGroup, runId: state.originGroup?.live?.runId, sessionId: state.originGroup?.live?.sessionId }), runtime: () => state.dashboardState?.default_runtime,
  });
}

async function confirmRuntimeUpgrade(body, current) {
  const page = await readGroupPages(path => {
    if (!current()) throw new Error('view_changed');
    return requestAgentJson(path);
  }, { ...runningRuntimeFilter(body.runtime), pages: Infinity }).catch(() => null);
  if (!current()) return null;
  const rows = page?.rows ?? [];
  const detail = rows.length
    ? [countLabel(t, 'wb.settings.upgradeRuntimeUsers', rows.length), ...rows.map(row => row.displayName ?? fallbackName(row, t))]
    : [];
  const total = knownGroupTotal({ listKnown: page?.listKnown, total: rows.length });
  const danger = total !== 0;
  if (total === null) detail.push(t('wb.settings.cannotList'));
  if (danger) detail.push(t('wb.settings.upgradeRuntimeRecheck'));
  const accepted = await settingsWiring().confirmChange([actionConfirmText('upgrade-cc', body, { t }), ...detail].join('\n'),
    { ...actionConfirmOptions('upgrade-cc', { t, body }), danger });
  return accepted ? { runtime: body.runtime, ...(danger && { confirmed: true }) } : null;
}

// Sends a dashboard action after the page has checked access and asked when needed.
async function sendAction(action, body) {
  const targetKey = observerTargetKey();
  const upgrading = action === 'upgrade-cc';
  const operation = { 'switch-runtime': 'switch-runtime', 'upgrade-cc': 'upgrade-runtime' }[action];
  const actionRuntime = body?.runtime ?? state.dashboardState?.default_runtime;
  const inline = inlineActions[action];
  let feedback;
  if (inline) {
    if (inline.pending) return false;
    const button = upgrading
      ? engineActions.querySelector('[data-action="upgrade-cc"]')
      : actionsModal.querySelector(`#action-mode-seg [data-mode="${body?.mode === 'multi' ? 'multi' : 'single'}"]`);
    if (upgrading) upgradeRuntime = actionRuntime;
    feedback = inline.start(button);
  }
  const showResult = (message, success) => feedback?.show(message, success);
  const current = () => observerTargetKey() === targetKey && feedback?.isCurrent();
  try {
    if (upgrading) {
      feedback.show('', null, { awaitingConfirmation: true });
      const confirmedBody = await confirmRuntimeUpgrade(body, current);
      if (!current()) return false;
      if (!confirmedBody || remoteIsReadOnly()) {
        showResult('', null);
        return false;
      }
      feedback.resume();
      body = confirmedBody;
    }
    if (action === 'restart-session' && !body?.runId) {
      const origin = await fetchJson('/api/groups/origin?include=');
      if (observerTargetKey() !== targetKey || (feedback && !feedback.isCurrent())) return false;
      if (!origin.live?.runId) throw new Error(t('wb.actions.targetRequired'));
      body = { ...body, sessionGroup: origin.sessionGroup, runId: origin.live.runId, sessionId: origin.live?.sessionId };
    }
    const request = instanceActionRequest(action, body);
    const actionPath = agentPath(request.path);
    let r, result, answered = true;
    if (operation) { localRuntimeOperation = { action: operation, runtime: actionRuntime }; refreshRuntimeOperation(); }
    try {
      r = await fetch(api(actionPath), {
        method: request.method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request.body)
      });
      result = await r.json();
    } catch (error) {
      if (!operation) throw error;
      answered = false;
    } finally {
      if (operation) { localRuntimeOperation = null; refreshRuntimeOperation(); }
    }
    if (feedback && !current()) return false;
    if (answered && operation && result?.error?.code === 'operation_in_progress') {
      if (result.operation && state.dashboardState) state.dashboardState = { ...state.dashboardState, operation_in_progress: result.operation };
      refreshRuntimeOperation();
      const message = t('result.operation_in_progress');
      if (!feedback) throw Object.assign(new Error(message), { code: 'operation_in_progress' });
      feedback.show(message, null);
      return false;
    }
    // A switch or upgrade may still have run when no answer came back, when the server itself reports the
    // result unknown, or when an upgrade ends in a server error other than a known failure: it is checked,
    // never reported as failed.
    const errorCode = typeof result?.error === 'string' ? result.error : result?.error?.code;
    const relayReplyLost = r?.status === 502 && ['upstream_unreachable', 'upstream_body_error', 'secret_leak_blocked'].includes(errorCode);
    const switchReplyLost = action === 'switch-runtime' &&
      (relayReplyLost || r?.status === 504 || typeof result?.ok !== 'boolean');
    const upgradeReplyLost = upgrading && (typeof result?.ok !== 'boolean' || (r?.status >= 500
      && !['RUNTIME_UPGRADE_FAILED', 'RUNTIME_UPGRADE_TIMEOUT', 'upgrade_failed', 'deadline_exceeded'].includes(errorCode)));
    const unclear = !answered || switchReplyLost || upgradeReplyLost || (operation && result?.unknown === true);
    if (unclear) {
      if (!feedback) throw Object.assign(new Error(t('wb.settings.runtimeOperation.checking')), { code: 'result_unknown' });
      await checkRuntimeUpgrade(feedback, actionRuntime, targetKey);
      return false;
    }
    if (action === 'restart-session' && result.requestId) {
      pendingManualRestart = result.submission === 'unknown' ? { requestId: result.requestId, submission: result.submission, runId: body?.runId } : null;
      if (pendingManualRestart) refreshModeStatus();
    }
    const message = formatActionResult(result, t) || (result.ok ? t('status.done') :
      t('status.failed', { error: errorCode || t('wb.unknown') }));
    if (upgrading && result.ok) {
      const failures = await restartFailures(result.data, async id => {
        if (!current()) return id;
        try {
          const row = await requestAgentJson(groupDetailPath(id));
          return row.displayName ?? id;
        } catch { return id; }
      }, t);
      if (!current()) return false;
      const noRestarts = result.data?.groupsComplete === true && result.data.groups?.length === 0;
      showResult([message, ...(noRestarts ? [t('actions.next_start')] : []), ...failures].join('\n'), failures.length === 0);
    } else showResult(message, Boolean(result.ok));
    if (result.refreshState) await refreshState();
    if (feedback) return Boolean(result.ok);
    if (observerTargetKey() !== targetKey) return false;
    if (!result.ok) throw Object.assign(new Error(message), { code: errorCode });
    return result;
  } catch (err) {
    if (!feedback) throw err;
    showResult(actionFailureMessage(action, runtimeName(actionRuntime) || t('wb.unknown'), err, t), false);
    return false;
  }
}

// The CLI upgrade's result is unknown: refresh the installed versions, then show what the server reads now.
async function checkRuntimeUpgrade(feedback, runtime, targetKey) {
  const name = runtimeName(runtime) || t('wb.unknown');
  feedback.show(t('wb.settings.runtimeOperation.checking'), null);
  try {
    await requestAgentJson('/api/instance/actions/recheck-runtime-cli', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const current = await fetchJson('/api/instance');
    if (observerTargetKey() !== targetKey || !feedback.isCurrent()) return;
    applySse('instance', current);
    const installed = current.versions?.[runtime]?.installed;
    feedback.show(t('wb.settings.runtimeOperation.checkedVersion', { runtime: name, version: installed ? 'v' + installed : t('wb.unknown') }), null);
  } catch {
    if (observerTargetKey() === targetKey && feedback.isCurrent()) feedback.show(t('result.runtime_upgrade_unknown', { runtime: name }), null);
  }
}

function initInfoBarButtons() {
  document.addEventListener('click', e => {
    if (e.target.closest('#fleet-manage-btn')) { e.preventDefault(); openFleetFromIcon(); }
  });
}

function initFleetManageButton() {
  const btn = $('#fleet-manage-btn');
  if (!btn) return;
  btn.setAttribute('aria-label', t('fleet_manage.open'));
}

// The header switch drives the settings checkbox so every existing listener sees one change event.
function initTechButton() {
  const button = $('#wb-tech-btn'), toggle = $('#wb-detail-toggle');
  if (!button || !toggle) return;
  const sync = () => button.setAttribute('aria-pressed', String(toggle.checked));
  button.addEventListener('click', () => { toggle.checked = !toggle.checked; toggle.dispatchEvent(new Event('change', { bubbles: true })); });
  toggle.addEventListener('change', sync);
  sync();
}

// ─── Timers ───
function startTimers() {
  state.pollTimer = setInterval(refreshAll, 30_000);
  syncFleetSubscription();
}

window.addEventListener('beforeunload', () => {
  sseAdmissionController?.abort();
  clearInterval(state.pollTimer);
  clearFleetFallback();
  clearTimeout(state.sseReconnectTimer);
  sseGeneration++;
  chatPush.destroy();
  state.eventSource?.close();
  closeObserver({ release: true }).catch(() => {});
});
window.addEventListener('pagehide', () => { closeObserver({ release: true }).catch(() => {}); });

// ─── Init ───
const startup = document.documentElement.dataset;
startup.startupStep = 'theme';
initTheme();
document.querySelector('#wb-settings-btn')?.addEventListener('click', () => openSettingsModal());
window.addEventListener('pagehide', () => stopTheme?.());
// All startup requests share one budget, including language retry delays.
startup.startupStep = 'prepare';
const startupDeadline = Date.now() + 6000;
await Promise.all([
  initI18n(undefined, { deadline: startupDeadline }),
  waitUntilDeadline(refreshObserverStatus({ quiet: true }), startupDeadline),
  REMOTE_AGENT ? waitUntilDeadline(refreshViewedMachineAccess(REMOTE_AGENT), startupDeadline) : null,
]);
startup.startupStep = 'settings';
initSettingsPage();
startup.startupStep = 'tabs';
initTabs();
startup.startupStep = 'mobile';
mobileNavigation = mountMobileNavigation({ document, t,
  getView: () => ({ tab: activeTabName(), fleet: state.fleetViewActive, multiAgent: state.multiAgent }),
  onTab: name => {
    if (state.fleetViewActive) showAgentDetail({ navigation: false });
    document.querySelector(`.tab[data-tab="${name}"]`)?.click();
  },
});
startup.startupStep = 'data';
initFleetMode();
initLogout();
initInfoBarButtons();
initFleetManageButton();
initMemoryControls();
initObserverControls();
initFleetHoverPause();
initFleetSounds();
renderAll();
refreshUnreadTitle();
connectSse();
// Fetch the fleet early to choose the landing view (Agent Fleet vs single agent).
try {
  const fleet = await refreshFleet();
  applyFleetMode(fleet);
} catch {
  // Fleet unavailable — fall back to single-agent dashboard.
  applyFleetMode(null);
}
await refreshAll();
startTimers();

startup.startupStep = 'pages';
componentsPage = createComponentsPage({ root: document.querySelector('#wb-components'), t, markdown: renderMarkdown,
  request: (path, init) => draftFetch(api(agentPath(path)), init),
  sandbox: () => (!state.remoteAgent && !REMOTE_AGENT ? 'local' : remoteIsReadOnly() ? false : 'remote') });
usagePage = createUsagePage({ root: document.querySelector('#wb-usage'), t,
  identity: () => observerTargetKey(), detail: () => document.documentElement.dataset.detail ?? 'plain',
  read: async path => { const response = await draftFetch(api(agentPath(path))); if (!response.ok) throw Error('read_failed'); return response.json(); },
});
workbench = mountWorkbench({
  t, fetch: draftFetch,
  endpoint: path => api(agentPath(path)),
  identity: () => state.remoteAgent ?? REMOTE_AGENT ?? 'local',
  writable: () => wbWritable(remoteIsReadOnly),
  onMemory: openGroupMemory,
  onUsage: () => activateTab('trends', true),
  conversationAvailable: () => !remoteAccess.closed(),
  onConversation: row => row.origin === true ? openConversationGroup('origin', { channel: 'dashboard' })
    : openConversationGroup(row.sessionGroup, { channel: row.c4?.componentName }),
  observerStatus: () => state.observer.status,
  observerAvailable: observerOpenable,
  onObserve: openObserverFor,
  // The viewed instance's own Core version (a remote's comes from its state); none when it cannot be read.
  instanceInfo: () => {
    const core = coreVersion(state.dashboardState?.versions);
    return { name: viewedAgentName(), core: core ? 'core ' + core : null };
  },
});
initTechButton();
watchHeader({ header: document.querySelector('.app-header') });
// Whether the observer can be opened from a group detail, on the overview and beside the conversation alike.
function observerOpenable(status) {
  return !remoteIsReadOnly() && !remoteAccess.closed() && !observerRecoveryReason(status);
}
function openGroupMemory(key) {
  // Show the group's file list, not a file left open from before.
  state.memory.filePaneOpen = false;
  memoryScopeView.selectGroup(key);
  document.querySelector('.tab[data-tab="memory"]')?.click();
}
function openConversationGroup(key, options) {
  if (remoteAccess.blocks('chat')) return openWorkbenchGroup(key);
  document.querySelector('.tab[data-tab="chat"]')?.click();
  return chatPage?.openGroup(key, options);
}
export function openWorkbenchGroup(key) {
  document.querySelector('.tab[data-tab="overview"]')?.click();
  return workbench.openGroup(key);
}
refreshSettingsVersion();
const stopSchedule = mountSchedule({
  t, fetch: draftFetch,
  locale: getLocale,
  endpoint: path => api(agentPath(path)),
  identity: () => state.remoteAgent ?? REMOTE_AGENT ?? 'local',
  writable: () => !remoteIsReadOnly(),
  onOpenGroup: openWorkbenchGroup,
});
window.addEventListener('pagehide', stopSchedule);
chatPage = mountConversationPage({ root: document.querySelector('#wb-chat'), t,
  confirm: confirmSetting,
  onRemoteDisabled: remoteAccess.refuse,
  onStreamSubscription: subscription => chatPush.setSubscription(subscription),
  fetch: draftFetch, draftStore: draftRestoreStore, composeDrafts: composeDraftStore,
  draftScope: () => ({ authRoot: FORM_AUTH_ROOT, instance: draftInstance(FORM_AUTH_ROOT, state.remoteAgent ?? REMOTE_AGENT ?? null) }),
  endpoint: path => api(agentPath(path)),
  identity: () => state.remoteAgent ?? REMOTE_AGENT ?? 'local',
  technicalDetails: () => document.documentElement.dataset.detail === 'technical',
  // The group detail on the conversation page links out exactly as the overview's does.
  groupLinks: {
    writable: () => wbWritable(remoteIsReadOnly),
    detail: () => document.documentElement.dataset.detail === 'technical' ? 'technical' : 'plain',
    onMemory: openGroupMemory,
    onObserve: openObserverFor,
    observable: row => {
      const status = state.observer.status;
      return observerOpenable(status) && groupObservable(status, document.documentElement.dataset.detail, row);
    },
  },
});
const chatLocaleChange = () => chatPage.redraw();
document.addEventListener('dashboard-locale-change', chatLocaleChange);
document.querySelector('#wb-detail-toggle')?.addEventListener('change', chatLocaleChange);
const usageDetailChange = () => usagePage.setViewDetail();
document.querySelector('#wb-detail-toggle')?.addEventListener('change', usageDetailChange);
document.querySelector('#wb-detail-toggle')?.addEventListener('change', renderFleet);
document.addEventListener('dashboard-locale-change', usageDetailChange);
refreshUsage();
refreshComponents();
refreshChat();
window.addEventListener('pagehide', () => { workbench.destroy(); closeSettingsModal(); usagePage.destroy(); componentsPage.destroy(); chatPage.destroy();
  mobileNavigation.destroy();
  document.removeEventListener('dashboard-locale-change', chatLocaleChange);
  document.querySelector('#wb-detail-toggle')?.removeEventListener('change', chatLocaleChange);
  document.querySelector('#wb-detail-toggle')?.removeEventListener('change', usageDetailChange);
  document.querySelector('#wb-detail-toggle')?.removeEventListener('change', renderFleet);
  document.removeEventListener('dashboard-locale-change', usageDetailChange);
});
