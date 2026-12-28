import { runtimesWith } from '../../runtime-descriptors.js';
import { instantMs } from './api-time.js';
import { countLabel } from '../count-label.js';
import { element, icon } from './plain-text.js';
import { formatZoned, zonedDay } from './instance-zone.js';
// Account quota samples are passed through as each runtime reports them: Claude uses
// used_percentage (or utilization), Codex keeps its camelCase usedPercentage.
export const accountUsedPercent = usage => usage?.used_percentage ?? usage?.utilization ?? usage?.usedPercentage ?? null;
export function remainingQuotaPercent(used) {
  if (used == null || used === '' || !Number.isFinite(Number(used))) return null;
  return Math.max(0, Math.min(100, 100 - Number(used)));
}
const quotaHue = remaining => Number((remaining * 1.2).toFixed(2));
export const quotaColor = remaining => `hsl(${quotaHue(remaining)} 75% var(--wb-quota-lightness))`;
export const quotaFillColor = remaining => `hsl(${quotaHue(remaining)} var(--wb-quota-fill-saturation) var(--wb-quota-fill-lightness))`;
export function accountRuntimes(snapshot) {
  return [...new Set([snapshot.baselineRuntime,
    ...(snapshot.rows ?? []).map(row => row.launchConfig?.runtime ?? row.target?.runtime),
    ...runtimesWith('accountQuota').filter(runtime => {
      const account = snapshot.instance?.accounts?.[runtime];
      return accountUsedPercent(account) != null || account?.pools?.length;
    })
  ].filter(Boolean))];
}
const clock = at => formatZoned(at, undefined, { hour: '2-digit', minute: '2-digit' });
export function quotaRecordedTime(usage, now = Date.now()) {
  if (usage?.live !== false || !Number.isFinite(instantMs(usage.recordedAt))) return null;
  const sameDay = zonedDay(instantMs(usage.recordedAt)) === zonedDay(now);
  return formatZoned(instantMs(usage.recordedAt), undefined, { ...(sameDay ? {} : { month: '2-digit', day: '2-digit' }),
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}
export function quotaReset(usage, t, now = Date.now()) {
  const raw = usage?.resets_at ?? usage?.resetsAt;
  // Both runtime readers retain numeric reset timestamps in Unix seconds.
  const at = typeof raw === 'number' ? raw * 1000
    : typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(raw) ? Date.parse(raw) : NaN;
  if (!Number.isFinite(at) || !Number.isFinite(now) || at <= now || !Number.isFinite(new Date(at).getTime())) return null;
  const time = formatZoned(at, undefined, { ...(zonedDay(at) === zonedDay(now) ? {} : { month: '2-digit', day: '2-digit' }),
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const minutes = Math.ceil((at - now) / 60_000), days = Math.floor(minutes / 1440), hours = Math.floor(minutes % 1440 / 60);
  const parts = [[days, 'Days'], [hours, 'Hours'], [minutes % 60, 'Minutes']]
    .filter(([count]) => count > 0).map(([count, unit]) => t('wb.quotaReset' + unit, { count }));
  const duration = parts.join('\u00a0');
  return { at, time, duration, text: t('wb.quotaReset', { time, duration }) };
}
export const money = value => value == null ? '—' : '$' + Number(value).toFixed(2);
// The collector samples every 30 seconds; three missed rounds make the numbers stale rather than current.
export const SYSTEM_STALE_MS = 90_000;
const oneDecimal = bytes => (bytes / 1073741824).toFixed(1);
/** CPU, memory (used = total minus available) and disk percentages, with the details for each item's title. */
export function systemValues(system, { t = key => key, readAt } = {}) {
  // Group snapshots carry readAt; freshness uses the same snapshot clock as the sample.
  const stale = system != null && !(instantMs(readAt) - instantMs(system.sampledAt) <= SYSTEM_STALE_MS);
  const memory = system && system.mem_total_bytes > 0 && system.mem_used_bytes != null ? system.mem_used_bytes / system.mem_total_bytes * 100 : null;
  const specs = [
    ['cpu', system?.cpu_pct, system?.cpu_count > 0 ? countLabel(t, 'wb.inst.cpuCores', system.cpu_count) : '', system?.cpu_source],
    ['memory', memory, memory == null ? ''
      : t('wb.inst.memoryUsed', { used: oneDecimal(system.mem_used_bytes), total: oneDecimal(system.mem_total_bytes) }), system?.mem_source],
    ['disk', system?.disk_pct, system?.disk_free_bytes != null ? t('wb.inst.diskFree', { free: oneDecimal(system.disk_free_bytes) }) : ''],
  ];
  return specs.map(([name, value, detail, source]) => {
    const label = t('wb.host.' + name), known = !stale && typeof value === 'number' && Number.isFinite(value);
    const pct = known ? Math.round(Math.max(0, Math.min(100, value))) : null;
    const amount = pct == null ? '—' : pct + '%';
    const title = [label + ' ' + amount, ['host', 'container'].includes(source) ? t('wb.inst.resourceSource.' + source) : '', known ? detail : '',
      system == null ? t('wb.inst.systemUnknown') : stale ? t('wb.inst.systemStale', { time: clock(system.sampledAt) }) : ''].filter(Boolean).join(' · ');
    return { name, label, pct, amount, title, stale };
  });
}
/** The line under the Overview title: whether the page is live and when it last updated (instance time, with seconds).
 * Run mode and account quota live in the Host status panel; sign-in failures and rate limits stay in Needs attention.
 * The Host status button goes to hostRoot (the title row's right end) or, without one, to the end of the line. */
export function instanceStrip(root, snapshot, { document = root.ownerDocument, t = key => key, onHost = () => {}, hostOpen = false, hostRoot = null,
  error = false, lastSuccess = null } = {}) {
  // Every redraw rebuilds the line; a Host status button that had keyboard focus keeps it.
  const hostFocused = document.activeElement?.id === 'wb-host-open';
  root.replaceChildren(); hostRoot?.replaceChildren();
  const known = Number.isFinite(lastSuccess);
  const time = known ? formatZoned(lastSuccess, undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }) : '';
  // Before the first read answers there is nothing to report yet, so the line stays empty.
  if (known || error) {
    const live = element(document, 'span', undefined, 'wb-inst-item wb-ov-live' + (error ? ' wb-ov-stale' : ''));
    live.setAttribute('role', 'status');
    live.append(element(document, 'i', undefined, 'wb-ov-live-dot'),
      element(document, 'span', error ? (known ? t('wb.ov.notUpdating', { time }) : t('wb.ov.notUpdatingNever')) : t('wb.ov.live', { time })));
    root.append(live);
  }
  const host = element(document, 'button', t('wb.host.open'), 'wb-inst-more'); host.type = 'button'; host.id = 'wb-host-open'; host.setAttribute('aria-expanded', String(hostOpen)); host.addEventListener('click', onHost);
  host.prepend(icon(document, 'activity'));
  (hostRoot ?? root).append(host);
  if (hostFocused) host.focus({ preventScroll: true });
}
