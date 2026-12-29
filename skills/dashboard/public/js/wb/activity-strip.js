import { instantMs } from './api-time.js';
import { element } from './plain-text.js';
import { formatZoned } from './instance-zone.js';
// Coloured activity uses the same words as the state badges in the rows (busy time is when the group is Working).
export const ACTIVITY_WORDS = { busy: 'wb.state.working', waiting: 'wb.state.waiting', error: 'wb.state.error' };
const CLOCK_SECONDS = { hour: 'numeric', minute: '2-digit', second: '2-digit' };
// summary: add one visually hidden sentence with the busy, waiting and error minutes (visual standard 5.1).
export function activityStrip(document, data, { inboundUnknown = false, t = key => key, summary = false } = {}) {
  const root = element(document, 'div', undefined, 'wb-activity');
  const width = (data?.cellSeconds ?? 60) * 1000;
  for (const [index, state] of (data?.cells ?? []).entries()) {
    const start = instantMs(data.start ?? 0) + index * width;
    const bar = element(document, 'span', undefined, `wb-bucket wb-${state}`);
    bar.title = `${formatZoned(start, undefined, CLOCK_SECONDS)} – ${formatZoned(start + width, undefined, CLOCK_SECONDS)} · ${t(ACTIVITY_WORDS[state] ?? 'wb.state.' + state)}`;
    if (!inboundUnknown && data.inbound?.some(at => instantMs(at) >= start && instantMs(at) < start + width)) bar.classList.add('wb-inbound');
    root.append(bar);
  }
  if (inboundUnknown) { root.title = t('wb.inboundUnknown'); root.dataset.inbound = 'unknown'; }
  if (summary) {
    const minutes = state => Math.round((data?.cells ?? []).filter(cell => cell === state).length * width / 60000);
    const parts = ['busy', 'waiting', 'error'].map(state => [state, minutes(state)]).filter(([, count]) => count > 0)
      .map(([state, count]) => t('wb.ov.activityPart', { state: t(ACTIVITY_WORDS[state]), count }));
    root.append(element(document, 'span', parts.length ? t('wb.ov.activitySummary', { parts: parts.join(t('wb.ov.listSeparator')) })
      : t('wb.ov.activityNone'), 'wb-vh'));
  }
  return root;
}
