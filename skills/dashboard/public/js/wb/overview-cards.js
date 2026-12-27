import { countLabel } from '../count-label.js';
import { element, fallbackName, icon } from './plain-text.js';
import { money, systemValues } from './instance-strip.js';
import { USAGE_WARN_PCT } from './board.js';
import { formatZoned, instanceZone, zonedDay } from './instance-zone.js';

// Three summary cards above the group table: groups by state, today's cost, the host.
// Every number comes from the same snapshot and cost summary the rest of the overview reads.
const STATES = [['working', 'busy'], ['starting', 'waiting'], ['stopping', 'waiting'], ['idle', 'idle'], ['unknown', 'unknown'], ['offline', 'not_running']];

// The whole card is one button (visual standard 5.1): spans instead of headings, one spoken sentence.
function card(document, name, { title, caption, hero, heroNote, chart, footLabel, footValue, spoken, onOpen }) {
  const root = element(document, 'button', undefined, 'wb-ov-card wb-ov-' + name);
  root.type = 'button';
  root.setAttribute('aria-label', spoken);
  root.addEventListener('click', onOpen);
  const head = element(document, 'span', undefined, 'wb-ov-head');
  head.append(element(document, 'span', title, 'wb-ov-title'), icon(document, 'chev', 'xs'));
  root.append(head);
  if (caption) root.append(element(document, 'span', caption, 'wb-ov-caption'));
  const figure = element(document, 'span', undefined, 'wb-ov-hero');
  figure.append(element(document, 'span', hero, 'wb-ov-num'));
  if (heroNote) figure.append(heroNote);
  root.append(figure);
  if (chart) root.append(chart);
  const foot = element(document, 'span', undefined, 'wb-ov-foot');
  footValue.title = footValue.textContent;
  foot.append(element(document, 'span', footLabel, 'wb-ov-foot-label'), footValue);
  root.append(foot);
  // The short name above is the button's name; the chart facts and the full footer are its description.
  const said = node => node.textContent.replace(/\s+/g, ' ').trim();
  const facts = [...root.querySelectorAll('.wb-ov-legend > span, .wb-ov-meter-h')]
    .map(node => [...node.children].map(said).filter(Boolean).join(' '));
  for (const node of root.querySelectorAll('[data-fact]')) facts.push(node.dataset.fact);
  facts.push(footLabel + ': ' + said(footValue));
  const description = element(document, 'span', facts.join('; '), 'wb-vh');
  description.id = 'wb-ov-desc-' + name;
  root.setAttribute('aria-describedby', description.id);
  root.append(description);
  return root;
}

function groupsCard(document, snapshot, { t, onOpen }) {
  const counts = snapshot.counts ?? {}, groupCounts = snapshot.groupCounts;
  const running = groupCounts ? groupCounts.running?.total ?? 0 : (snapshot.rows ?? []).filter(row => row.state?.kind !== 'offline').length;
  const total = groupCounts ? running + (groupCounts.offline?.total ?? 0) : (snapshot.rows ?? []).length;
  const bar = element(document, 'span', undefined, 'wb-ov-states');
  bar.setAttribute('aria-hidden', 'true');
  const legend = element(document, 'span', undefined, 'wb-ov-legend');
  for (const [kind, tone] of STATES) {
    const count = counts[kind] ?? 0;
    if (!count) continue;
    const part = element(document, 'i', undefined, 'wb-' + tone);
    part.style.flexGrow = String(count);
    bar.append(part);
    const item = element(document, 'span', undefined, 'wb-' + tone);
    item.append(element(document, 'i', undefined, 'wb-dot'), element(document, 'span', t('wb.state.' + kind)), element(document, 'b', String(count)));
    legend.append(item);
  }
  const chart = element(document, 'span', undefined, 'wb-ov-chart');
  chart.append(bar, legend);
  // Footer: the groups named by attention items; instance-wide items (sign-in, allowance, pool) only count.
  const items = [...(snapshot.attention?.problems ?? []), ...(snapshot.attention?.reminders ?? [])];
  const rows = [...(snapshot.rows ?? []), ...(snapshot.failedRows ?? [])];
  const nameOf = key => { const row = rows.find(value => value.sessionGroup === key) ?? { sessionGroup: key }; return row.name?.displayName ?? fallbackName(row, t); };
  const names = [...new Set(items.flatMap(item => item.group !== undefined ? [item.displayName ?? nameOf(item.group)] : (item.groups ?? []).map(nameOf)))];
  const attention = names.length ? names.join(t('wb.ov.listSeparator')) : items.length ? countLabel(t, 'wb.ov.items', items.length) : '';
  return card(document, 'groups', {
    title: t('wb.board.groupsLabel'), caption: t('wb.groups.running'), hero: String(running),
    heroNote: element(document, 'span', t('wb.ov.ofTotal', { total }), 'wb-ov-note'), chart,
    spoken: t('wb.ov.groupsSpoken', { running, total }), onOpen,
    footLabel: t('wb.ov.attention'),
    footValue: element(document, 'b', attention || t('wb.ov.none'), attention ? 'wb-txt-warn' : undefined),
  });
}

const HOUR = 3600000;
const hhmm = at => formatZoned(at, 'en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
// The instance zone's UTC offset as on screen: '+08', '+05:30', '-03'.
export function zoneOffset(at = Date.now(), zone = instanceZone()) {
  let name = '';
  try { name = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'shortOffset' }).formatToParts(at).find(part => part.type === 'timeZoneName')?.value ?? ''; }
  catch { return '+00'; }
  const match = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(name);
  return match ? match[1] + match[2].padStart(2, '0') + (match[3] ? ':' + match[3] : '') : '+00';
}
// The instance's UTC offset at the start of today, so a daylight-saving change later in the day does not relabel
// "Since 00:00". Steps back whole hours while still today: the result lies in today's first hour.
export function dayStartOffset(now = Date.now(), zone = instanceZone()) {
  const day = zonedDay(now, zone);
  let start = now;
  while (zonedDay(start - HOUR, zone) === day) start -= HOUR;
  return zoneOffset(start, zone);
}
// Today's cost hour by hour. The usage series counts whole UTC hours, so the bars are the UTC hours that overlap today
// in the instance zone (25 or 23 on a daylight-saving day; a half-hour zone gets a part hour at each end).
// Read hours in the past shade, the current hour in the current shade; later hours and hours with no reading are a
// flat track. Null when the hourly read is not available.
export function hourSlots(hourly, now = Date.now()) {
  if (!hourly?.buckets) return null;
  const day = zonedDay(now), costs = new Map();
  for (const { at, cost } of hourly.buckets) costs.set(at, (costs.get(at) ?? 0) + cost);
  const overlaps = start => zonedDay(start) === day || zonedDay(start + HOUR - 1) === day;
  const current = Math.floor(now / HOUR) * HOUR;
  let first = current, last = current;
  while (overlaps(first - HOUR)) first -= HOUR;
  while (overlaps(last + HOUR)) last += HOUR;
  const slots = [];
  for (let start = first; start <= last; start += HOUR) {
    const kind = start > now ? 'later' : !costs.has(start) ? 'none' : start === current ? 'now' : 'past';
    slots.push({ start, end: start + HOUR, kind, cost: costs.get(start) ?? 0 });
  }
  return slots;
}
function hourBars(document, hourly, { t, now = Date.now() }) {
  const slots = hourSlots(hourly, now);
  if (!slots) return null;
  const read = slots.filter(slot => slot.kind === 'past' || slot.kind === 'now');
  const peak = Math.max(0, ...read.map(slot => slot.cost));
  const bars = element(document, 'span', undefined, 'wb-ov-hours');
  bars.setAttribute('aria-hidden', 'true');
  for (const slot of slots) {
    const bar = element(document, 'i', undefined, { now: 'wb-now', later: 'wb-later', none: 'wb-later' }[slot.kind]);
    if (slot.kind === 'past' || slot.kind === 'now') bar.style.height = peak > 0 ? Math.max(6, Math.round(slot.cost / peak * 100)) + '%' : '6%';
    const end = hhmm(slot.end) === '00:00' ? '24:00' : hhmm(slot.end);
    bar.title = `${hhmm(slot.start)}–${end}` + (slot.kind === 'later' ? '' : ' · ' + (slot.kind === 'none' ? t('wb.ov.noReading') : money(slot.cost)));
    bars.append(bar);
  }
  // A plain day is labelled at 00:00, 12:00 and 24:00; any other day only at its first and last hour edges.
  const axis = element(document, 'span', undefined, 'wb-ov-axis');
  axis.setAttribute('aria-hidden', 'true');
  const lastEnd = hhmm(slots.at(-1).end);
  const labels = slots.length === 24 && hhmm(slots[0].start) === '00:00' ? ['00:00', '12:00', '24:00']
    : [hhmm(slots[0].start), lastEnd === '00:00' ? '24:00' : lastEnd];
  for (const label of labels) axis.append(element(document, 'span', label));
  const chart = element(document, 'span', undefined, 'wb-ov-chart wb-ov-cost-chart');
  const currentSlot = slots.find(slot => slot.kind === 'now');
  chart.dataset.fact = currentSlot ? t('wb.ov.costThisHour', { cost: money(currentSlot.cost) }) : t('wb.ov.costThisHourUnknown');
  chart.append(bars, axis);
  return chart;
}

function costCard(document, costSummary, { t, hourly, onOpen }) {
  const today = money(costSummary?.today?.cost);
  return card(document, 'cost', {
    title: t('wb.cost'), caption: t('wb.ov.costSince', { offset: dayStartOffset() }), hero: today,
    chart: hourBars(document, hourly, { t }) ?? element(document, 'span', undefined, 'wb-ov-chart'),
    spoken: t('wb.ov.costSpoken', { cost: today }), onOpen,
    footLabel: t('wb.usage.range.7d'), footValue: element(document, 'b', money(costSummary?.sevenDay?.cost)),
  });
}

function systemCard(document, snapshot, { t, level, onOpen }) {
  const instance = snapshot.instance ?? {}, services = instance.services;
  const down = services == null ? null : services.total - services.online;
  let note = null;
  if (down != null) {
    note = element(document, 'span', undefined, 'wb-ov-note ' + (down ? 'wb-ov-warn' : 'wb-ov-ok'));
    note.append(element(document, 'i', undefined, 'wb-dot'), element(document, 'span', down ? t('wb.ov.servicesDown', { count: down }) : t('wb.inst.ok')));
  }
  const meters = element(document, 'span', undefined, 'wb-ov-chart wb-ov-meters');
  for (const value of systemValues(instance.resources ?? null, { t, readAt: snapshot.readAt })) {
    const box = element(document, 'span', undefined, 'wb-ov-meter wb-sys-' + value.name + (value.stale ? ' wb-stale' : ''));
    box.title = value.title;
    const line = element(document, 'span', undefined, 'wb-ov-meter-h');
    const high = value.pct != null && value.pct >= USAGE_WARN_PCT;
    const amount = element(document, 'b', value.amount);
    // Usage at 80% or more says so in words as well as in amber (visual standard, colour roles).
    if (high) amount.append(' ', element(document, 'span', t('wb.board.usageHigh'), 'wb-ov-high'));
    line.append(element(document, 'span', value.label), amount);
    const track = element(document, 'span', undefined, 'wb-ov-track' + (high ? ' wb-hi' : ''));
    const fill = element(document, 'i');
    fill.style.width = (value.pct ?? 0) + '%';
    track.append(fill);
    box.append(line, track);
    meters.append(box);
  }
  // Session pool: in multi mode the pool's own count; otherwise the running groups.
  const pool = instance.pool ?? {}, multi = snapshot.mode === 'multi';
  const used = multi ? pool.used : snapshot.groupCounts?.listKnown === false ? null : snapshot.groupCounts?.running?.total ?? null;
  const capacity = multi ? pool.capacity ?? null : null;
  const full = used != null && capacity != null && used >= capacity;
  const waiting = snapshot.groupCounts?.offline?.waitingSlot ?? 0;
  const poolValue = element(document, 'b', used == null ? '—' : capacity == null ? String(used) : `${used} / ${capacity}`, full ? 'wb-txt-warn' : undefined);
  if (waiting) poolValue.append(element(document, 'span', ' · ' + t(level === 'technical' ? 'wb.inst.queuedTech' : 'wb.inst.queued', { count: waiting }), 'wb-txt-warn'));
  return card(document, 'system', {
    title: t('wb.ov.system'), caption: t('wb.services'), onOpen,
    spoken: t('wb.ov.systemSpoken', { services: services == null ? t('wb.unknown') : `${services.online} / ${services.total}` }),
    hero: services == null ? '—' : `${services.online} / ${services.total}`, heroNote: note, chart: meters,
    footLabel: t(level === 'technical' ? 'wb.inst.pool' : 'wb.pool'), footValue: poolValue,
  });
}

/** Render the three cards into root; empty until the first snapshot arrives. Each card opens what it summarises. */
export function renderOverviewCards(root, snapshot, { document = root?.ownerDocument, t = key => key, costSummary = null, hourly = null, level = 'plain',
  onGroups = () => {}, onCost = () => {}, onSystem = () => {} } = {}) {
  if (!root) return;
  const focused = root.contains(document.activeElement) ? [...root.children].indexOf(document.activeElement) : -1;
  root.replaceChildren();
  if (!snapshot) return;
  root.append(groupsCard(document, snapshot, { t, onOpen: onGroups }), costCard(document, costSummary, { t, hourly, onOpen: onCost }),
    systemCard(document, snapshot, { t, level, onOpen: onSystem }));
  if (focused >= 0) root.children[focused]?.focus({ preventScroll: true });
}
