import { element } from './plain-text.js';
import { createFold } from './fold.js';
import { scheduledTaskText } from './conversation-folds.js';

/**
 * Internal relays are context between sessions, never user/AI replies or interactive content. A scheduled task's run
 * sent into the conversation is drawn the same way under 「定时任务」, without its marker and completion instruction
 * (Howard, Dashboard 2026-11-30).
 */
export function renderInternalMessage({ document, row, t = key => key, onOpenPeer, timeText, timeIso,
  showTechnicalDetails = false, external = false }) {
  const article = element(document, 'article', undefined, 'chat-message conversation-message conversation-internal');
  article.dataset.messageId = String(row.id);
  const spacer = element(document, 'span', undefined, 'conversation-avatar conversation-internal-spacer');
  spacer.setAttribute('aria-hidden', 'true');
  const body = element(document, 'div', undefined, 'conversation-message-body conversation-internal-body');
  const heading = element(document, 'div', undefined, 'conversation-message-meta conversation-internal-heading');
  const route = element(document, 'span', undefined, 'conversation-internal-route');
  const label = element(document, 'span', undefined, 'conversation-internal-label');
  const peerSlot = element(document, 'span', undefined, 'conversation-internal-peer-slot');
  const missing = element(document, 'span', undefined, 'conversation-internal-missing');
  const bubble = element(document, 'div', undefined, 'chat-message-content');
  const content = element(document, 'div', undefined, 'chat-message-text conversation-internal-content');
  // In the owner's conversations a relay shows whole inside its opened run; on the external page a long one folds like
  // any message there, and a new render (leaving and reopening the conversation, or leaving the page) folds it again
  // (Howard, Dashboard 2026-11-26, revised 2026-12-28).
  const foldBox = element(document, 'div');
  const text = element(document, 'div');
  foldBox.append(text);
  const fold = createFold({ document, box: foldBox, t, expandKey: 'chat.internal.expand', collapseKey: 'chat.internal.collapse' });
  content.append(foldBox, fold.toggle);
  bubble.append(content);
  const raw = element(document, 'details', undefined, 'conversation-internal-raw');
  const summary = element(document, 'summary');
  const original = element(document, 'pre');
  raw.append(summary, original);
  route.append(label, peerSlot, missing);
  heading.append(route);
  const time = timeIso ? element(document, 'time', timeText) : null;
  if (time) { time.dateTime = timeIso; heading.append(time); }
  body.append(heading, bubble, raw);
  article.append(spacer, body);
  let current, peer, navigable, badge = null;
  function update(next, { showTechnicalDetails: technical = false, external: externalTab = external } = {}) {
    current = next;
    if (foldBox.classList.contains('conversation-message-fold') !== externalTab) {
      foldBox.classList.toggle('conversation-message-fold', externalTab);
      fold.update();
    }
    article.classList.toggle('chat-in', next.direction !== 'out');
    article.classList.toggle('chat-out', next.direction === 'out');
    const scheduled = scheduledTaskText(next);
    if (scheduled !== null) {
      label.textContent = t('chat.scheduled.route');
      peerSlot.hidden = true;
      missing.hidden = true;
      // Measuring the fold lays out the whole page; redrawing an unchanged row must not pay for it on every poll.
      if (text.textContent !== scheduled) {
        text.textContent = scheduled;
        fold.update();
      }
      summary.textContent = t('chat.internal.original');
      original.textContent = next.content;
      raw.hidden = !technical;
      return;
    }
    peerSlot.hidden = false;
    const info = next.internal ?? {};
    const isOrigin = info.peerSessionGroup === 'origin';
    const canNavigate = !isOrigin && info.peerExists === true && typeof info.peerSessionGroup === 'string' && !!info.peerSessionGroup;
    if (!peer || canNavigate !== navigable) {
      navigable = canNavigate;
      peer = element(document, canNavigate ? 'button' : 'span', undefined, 'conversation-internal-peer');
      if (canNavigate) {
        peer.type = 'button';
        peer.addEventListener('click', () => {
          const latest = current.internal;
          if (latest?.peerExists === true) void onOpenPeer?.(latest.peerSessionGroup, latest.peerChannel);
        });
      }
      peerSlot.replaceChildren(peer);
    }
    label.textContent = t(externalTab
      ? next.direction === 'out' ? 'chat.external.internalSent' : 'chat.external.internalReceived'
      : next.direction === 'out' ? 'chat.internal.sent' : 'chat.internal.received');
    if (externalTab) {
      if (!badge) { badge = element(document, 'span', undefined, 'conversation-internal-badge'); route.append(badge); }
      badge.textContent = t('chat.external.internal');
    } else if (badge) { badge.remove(); badge = null; }
    peer.textContent = isOrigin ? t('wb.term.origin') : info.peerDisplayName || info.peerSessionGroup || t('chat.unnamed');
    missing.textContent = t('chat.internal.unavailable');
    missing.hidden = isOrigin || canNavigate;
    const shown = typeof info.content === 'string' ? info.content : next.content;
    if (text.textContent !== shown) {
      text.textContent = shown;
      fold.update();
    }
    summary.textContent = t('chat.internal.original');
    original.textContent = next.content;
    raw.hidden = next.direction === 'out' || (!externalTab && !technical);
  }
  update(row, { showTechnicalDetails });
  return { node: article, time, update, refold: () => fold.reset(), destroy: () => fold.destroy() };
}
