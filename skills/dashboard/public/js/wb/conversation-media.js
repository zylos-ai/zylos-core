// The open conversation's search and its images and files (the conversation menu's 搜索 and 图片和文件), as the phone
// App shows them: a panel beside the conversation (over it on narrow screens) whose lists put the newest at the bottom
// and read older pages as the reader scrolls up. Any result can be shown in the conversation through `onJump`.
import { element, icon } from './plain-text.js';
import { chatAttachmentURL, createChatAttachment, sizeLabel } from './chat-attachments.js';
import { quoteAuthor } from './chat-annotations.js';
import { readableText } from './chat-compose-text.js';

const QUERY_MAX = 64;

/**
 * Around the first occurrence of `query`, on one line: from the start when it comes early, else a few words before it,
 * and more after, cut with an ellipsis (the App's searchExcerpt).
 */
export function searchExcerpt(text, query) {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  const found = line.toLowerCase().indexOf(String(query ?? '').toLowerCase());
  let start = found < 48 ? 0 : found - 24;
  // Words cut in half read badly; begin at the next one when there is one.
  const space = line.indexOf(' ', start);
  if (start > 0 && space >= start && space < found) start = space + 1;
  let end = Math.min(line.length, found < 0 ? 120 : found + query.length + 96);
  // Never split a character made of two UTF-16 units.
  const low = at => at > 0 && at < line.length && (line.charCodeAt(at) & 0xFC00) === 0xDC00;
  if (low(start)) start--;
  if (low(end)) end--;
  return `${start > 0 ? '…' : ''}${line.slice(start, end)}${end < line.length ? '…' : ''}`;
}

/** An older Dashboard has no such read: it refuses the parameter or has no route. */
const unsupportedError = err => err?.status === 404
  || err?.status === 400 && (err?.code ?? err?.payload?.error?.code) === 'invalid_parameter';

/** A list read a page at a time from the newest back; `items` are newest first. */
function pagedList(read, key, onChange) {
  const list = { items: [], cursor: null, complete: false, loading: false, failed: false, unsupported: false, started: false };
  let generation = 0;
  list.reset = () => {
    generation++;
    Object.assign(list, { items: [], cursor: null, complete: false, loading: false, failed: false, unsupported: false, started: false });
  };
  list.loadOlder = async ({ retry = false } = {}) => {
    if (list.loading || list.complete || list.unsupported || list.failed && !retry) return;
    const run = generation, cursor = list.cursor;
    list.loading = true; list.failed = false; list.started = true;
    onChange();
    try {
      const data = await read(cursor);
      if (run !== generation) return;
      if (!Array.isArray(data?.items)) throw { code: 'chat_invalid_response' };
      const seen = new Set(list.items.map(key));
      list.items.push(...data.items.filter(item => !seen.has(key(item))));
      list.cursor = data.nextCursor ?? null;
      list.complete = !list.cursor;
    } catch (err) {
      if (run !== generation) return;
      if (unsupportedError(err)) list.unsupported = true;
      else list.failed = true;
    } finally {
      if (run === generation) { list.loading = false; onChange(); }
    }
  };
  return list;
}

export function createConversationMedia({ document, t = key => key, state, attachmentContext, timeText = () => '',
  onJump = () => {}, onClose = ({ hide }) => hide() } = {}) {
  const node = (tag, text, cls) => element(document, tag, text, cls);
  const button = (cls, text) => { const b = node('button', text, cls); b.type = 'button'; return b; };
  const aside = node('aside', undefined, 'wb-group-side conversation-media-side');
  aside.hidden = true;
  aside.tabIndex = -1;
  aside.setAttribute('role', 'dialog');
  // Phones: a bar with Back and the panel's name, as the group detail's.
  const bar = node('div', undefined, 'wb-group-side-bar');
  const back = button('wb-icon-btn wb-group-side-back');
  back.append(icon(document, 'back'));
  back.addEventListener('click', () => close());
  const mobileTitle = node('span', '', 'wb-group-side-mobile-title');
  bar.append(back, mobileTitle);
  const header = node('header', undefined, 'wb-detail-header conversation-media-head');
  const top = node('div', undefined, 'wb-d-top');
  const title = node('h2', '', 'wb-d-title');
  const closeButton = button('wb-icon-btn');
  closeButton.append(icon(document, 'x'));
  closeButton.addEventListener('click', () => close());
  top.append(title, closeButton);
  const tabs = node('nav', undefined, 'wb-detail-tabs');
  tabs.setAttribute('role', 'tablist');
  const tabButtons = new Map(['image', 'file'].map(kind => {
    const tab = button(undefined, '');
    tab.setAttribute('role', 'tab');
    tab.dataset.kind = kind;
    tab.addEventListener('click', () => choose(kind));
    tabs.append(tab);
    return [kind, tab];
  }));
  const queryInput = node('input', undefined, 'wb-input conversation-media-query');
  queryInput.type = 'search';
  queryInput.autocomplete = 'off';
  // The Dashboard searches at most 64 characters.
  queryInput.maxLength = QUERY_MAX;
  header.append(top, tabs, queryInput);
  const body = node('div', undefined, 'wb-detail-body conversation-media-body');
  aside.append(bar, header, body);

  let mode = null, kind = 'image', query = '', debounce = null, destroyed = false, atBottom = true;
  const lists = {
    image: pagedList(cursor => state.attachmentPage('image', cursor), item => `${item.messageId}/${item.id}`, () => draw()),
    file: pagedList(cursor => state.attachmentPage('file', cursor), item => `${item.messageId}/${item.id}`, () => draw()),
    search: pagedList(async cursor => {
      const data = await state.searchPage(query, cursor);
      // Pages list oldest to newest; this list keeps the newest first.
      return { ...data, items: [...(data?.items ?? [])].sort((a, b) => b.id - a.id) };
    }, row => row.id, () => draw()),
  };
  const current = () => lists[mode === 'search' ? 'search' : kind];
  const tiles = new Map(), files = new Map();
  let viewer = null;

  queryInput.addEventListener('input', () => {
    if (debounce !== null) clearTimeout(debounce);
    debounce = setTimeout(() => { debounce = null; search(queryInput.value); }, 300);
  });
  queryInput.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (debounce !== null) { clearTimeout(debounce); debounce = null; }
    search(queryInput.value);
  });
  body.addEventListener('scroll', () => {
    atBottom = body.scrollHeight - body.scrollTop - body.clientHeight <= 2;
    if (body.scrollTop < 160) void current()?.loadOlder();
  }, { passive: true });

  function search(text) {
    const trimmed = text.trim();
    if (trimmed === query) return;
    query = trimmed;
    lists.search.reset();
    atBottom = true;
    if (query) void lists.search.loadOlder();
    draw();
  }
  function choose(next) {
    if (kind === next && mode === 'media') return;
    kind = next;
    atBottom = true;
    if (!lists[kind].started) void lists[kind].loadOlder();
    draw();
  }
  function label() {
    const name = mode === 'search' ? t('chat.media.search') : t('chat.media.title');
    aside.setAttribute('aria-label', name);
    title.textContent = name;
    mobileTitle.textContent = name;
    back.setAttribute('aria-label', t('chat.page.backToConversation'));
    back.title = t('chat.page.backToConversation');
    closeButton.setAttribute('aria-label', t('wb.close'));
    closeButton.title = t('wb.closeEsc');
    for (const [key, tab] of tabButtons) {
      tab.textContent = t(key === 'image' ? 'chat.media.images' : 'chat.media.files');
      tab.setAttribute('aria-selected', String(key === kind));
    }
    queryInput.placeholder = t('chat.media.searchHint');
    queryInput.setAttribute('aria-label', t('chat.media.searchHint'));
  }
  /** What a list shows before its first page, or null once it has items. */
  function firstStatus(list, empty) {
    if (list.items.length) return null;
    const status = node('div', undefined, 'conversation-media-status');
    if (list.unsupported) status.append(node('p', t('chat.media.unsupported')));
    else if (list.failed) {
      const retry = button('wb-btn', t('chat.attachment.retry'));
      retry.addEventListener('click', () => { void list.loadOlder({ retry: true }); });
      status.append(node('p', t('chat.media.failed')), retry);
    } else if (!list.complete) status.append(node('p', t('chat.media.loading')));
    else status.append(node('p', empty));
    return status;
  }
  /** The row above the oldest item shown: loading, retry, or the end. */
  function olderRow(list, end) {
    const row = node('div', undefined, 'conversation-media-older');
    if (list.failed) {
      const retry = button('wb-link-btn', t('chat.page.olderRetry'));
      retry.addEventListener('click', () => { void list.loadOlder({ retry: true }); });
      row.append(retry);
    } else row.append(node('span', list.complete ? end : t('chat.media.loading')));
    return row;
  }
  function tile(item, index) {
    const key = `${item.messageId}/${item.id}`;
    let entry = tiles.get(key);
    if (!entry) {
      const url = tileURL(item);
      const tileButton = button('conversation-media-tile');
      tileButton.setAttribute('aria-label', item.name || t('chat.attachment.image'));
      if (url) {
        const image = node('img');
        image.alt = ''; image.loading = 'lazy'; image.decoding = 'async'; image.src = url;
        image.addEventListener('error', () => {
          const original = attachmentURL(item);
          if (original && image.getAttribute('src') !== original) image.src = original;
          else image.replaceWith(icon(document, 'image'));
        });
        tileButton.append(image);
      } else tileButton.append(icon(document, 'image'));
      entry = { node: tileButton, index };
      tileButton.addEventListener('click', () => openViewer(entry.index));
      tiles.set(key, entry);
    }
    entry.index = index;
    return entry.node;
  }
  function grid(list) {
    const rows = [];
    // Rows fill from the newest end, so a page of older images never moves those already shown; each row reads left
    // to right in time.
    for (let row = Math.ceil(list.items.length / 3) - 1; row >= 0; row--) {
      const line = node('div', undefined, 'conversation-media-row');
      for (let index = row * 3 + 2; index >= row * 3; index--) {
        if (index < list.items.length) line.append(tile(list.items[index], index));
      }
      rows.push(line);
    }
    return rows;
  }
  function fileRow(item) {
    const key = `${item.messageId}/${item.id}`;
    let entry = files.get(key);
    if (!entry) {
      const row = node('div', undefined, 'conversation-media-file');
      const line = node('div', undefined, 'conversation-media-file-line');
      line.append(node('span', timeText(item.timestamp), 'conversation-media-time'));
      if (Number.isSafeInteger(item.messageId)) {
        const show = button('wb-link-btn', t('chat.media.show'));
        show.dataset.action = 'mediaShow';
        show.addEventListener('click', () => onJump(item.messageId));
        line.append(show);
      }
      const card = createChatAttachment({ document, attachment: item, t, context: attachmentContext() });
      row.append(line, card.node);
      card.mount();
      entry = { node: row, card };
      files.set(key, entry);
    }
    return entry.node;
  }
  function highlighted(text) {
    const out = node('span', undefined, 'conversation-media-excerpt');
    const lower = text.toLowerCase(), needle = query.toLowerCase();
    let at = 0;
    for (let found = lower.indexOf(needle); needle && found >= 0; found = lower.indexOf(needle, at)) {
      if (found > at) out.append(text.slice(at, found));
      out.append(node('mark', text.slice(found, found + needle.length)));
      at = found + needle.length;
    }
    if (at < text.length) out.append(text.slice(at));
    return out;
  }
  function match(row) {
    const card = button('conversation-media-match');
    card.dataset.messageId = String(row.id);
    const who = quoteAuthor({ internal: row.channel === 'internal', direction: row.direction }, t);
    card.append(node('span', [who, timeText(row.timestamp ?? row.created_at)].filter(Boolean).join(' · '), 'conversation-media-match-label'),
      highlighted(searchExcerpt(readableText({ ...row, attachments: [] }), query)));
    card.addEventListener('click', () => onJump(row.id));
    return card;
  }
  function draw() {
    if (destroyed || aside.hidden) return;
    label();
    tabs.hidden = mode !== 'media';
    queryInput.hidden = mode !== 'search';
    const list = current();
    const fromBottom = body.scrollHeight - body.scrollTop;
    let children;
    if (mode === 'search' && !query) {
      const status = node('div', undefined, 'conversation-media-status');
      status.append(node('p', t('chat.media.searchEmpty')));
      children = [status];
    } else {
      const empty = mode === 'search' ? t('chat.media.noMatches') : t(kind === 'image' ? 'chat.media.noImages' : 'chat.media.noFiles');
      const status = firstStatus(list, empty);
      if (status) children = [status];
      else {
        const end = t(mode === 'search' ? 'chat.media.endMatches' : kind === 'image' ? 'chat.media.endImages' : 'chat.media.endFiles');
        const items = mode === 'search' ? [...list.items].reverse().map(match)
          : kind === 'image' ? grid(list) : [...list.items].reverse().map(fileRow);
        const content = node('div', undefined, `conversation-media-list conversation-media-${mode === 'search' ? 'matches' : kind}`);
        content.append(olderRow(list, end), ...items);
        children = [content];
      }
    }
    body.replaceChildren(...children);
    body.dataset.view = mode === 'search' ? 'search' : kind;
    // Newest at the bottom: open there, and keep what the reader looks at in place as older pages arrive above.
    body.scrollTop = atBottom ? body.scrollHeight : body.scrollHeight - fromBottom;
    // A first page that does not fill the panel reads on.
    if (body.scrollHeight <= body.clientHeight + 160 && list && !list.loading && !list.complete && list.started
      && !list.failed && !list.unsupported && (mode !== 'search' || query)) void list.loadOlder();
    if (viewer) viewer.update();
  }
  const attachmentURL = item => chatAttachmentURL(item, attachmentContext());
  // A grid tile's picture asks for the Dashboard's small preview; the viewer and saving use the original. A machine
  // without previews refuses the parameter, and the tile then loads the original.
  const tileURL = item => {
    const url = attachmentURL(item);
    return url && `${url}${url.includes('?') ? '&' : '?'}thumbnail=true`;
  };

  /** Full-window image viewer over the grid: older images to the left, newer to the right. */
  function openViewer(start) {
    closeViewer();
    const list = lists.image;
    let index = start;
    const root = node('div', undefined, 'conversation-media-viewer');
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.tabIndex = -1;
    const head = node('div', undefined, 'conversation-media-viewer-head');
    const shut = button('wb-icon-btn');
    shut.append(icon(document, 'x'));
    shut.setAttribute('aria-label', t('wb.close')); shut.title = t('wb.closeEsc');
    shut.addEventListener('click', () => closeViewer());
    const names = node('div', undefined, 'conversation-media-viewer-names');
    const name = node('span', '', 'conversation-media-viewer-name'), meta = node('span', '', 'conversation-media-viewer-meta');
    names.append(name, meta);
    head.append(shut, names);
    const stage = node('div', undefined, 'conversation-media-viewer-stage');
    const image = node('img');
    image.alt = '';
    const older = button('wb-icon-btn conversation-media-viewer-older'), newer = button('wb-icon-btn conversation-media-viewer-newer');
    older.append(icon(document, 'chev')); newer.append(icon(document, 'chev'));
    older.addEventListener('click', () => step(1));
    newer.addEventListener('click', () => step(-1));
    stage.append(older, image, newer);
    const foot = node('div', undefined, 'conversation-media-viewer-foot');
    const show = button('wb-btn', t('chat.media.show'));
    show.dataset.action = 'mediaShow';
    show.addEventListener('click', () => { const id = list.items[index]?.messageId; closeViewer(); if (Number.isSafeInteger(id)) onJump(id); });
    const save = node('a', t('chat.attachment.download'), 'wb-btn');
    foot.append(show, save);
    root.append(head, stage, foot);
    // A swipe: left shows the newer image, right the older one.
    let startX = null;
    stage.addEventListener('pointerdown', event => { startX = event.clientX; });
    stage.addEventListener('pointerup', event => {
      if (startX === null) return;
      const dx = event.clientX - startX; startX = null;
      if (Math.abs(dx) > 48) step(dx > 0 ? 1 : -1);
    });
    function step(by) {
      const next = index + by;
      if (next < 0 || next >= list.items.length) return;
      index = next;
      update();
    }
    function update() {
      const item = list.items[index];
      if (!item) return;
      const url = attachmentURL(item);
      if (url && image.getAttribute('src') !== url) image.src = url;
      image.hidden = !url;
      name.textContent = item.name || t('chat.attachment.image');
      meta.textContent = [sizeLabel(item.size), timeText(item.timestamp)].filter(Boolean).join(' · ');
      older.setAttribute('aria-label', t('chat.media.older')); older.title = t('chat.media.older');
      newer.setAttribute('aria-label', t('chat.media.newer')); newer.title = t('chat.media.newer');
      older.disabled = index >= list.items.length - 1;
      newer.disabled = index <= 0;
      show.textContent = t('chat.media.show');
      show.hidden = !Number.isSafeInteger(item.messageId);
      save.textContent = t('chat.attachment.download');
      save.hidden = !url;
      if (url) { save.href = url; save.download = item.name || ''; }
      root.setAttribute('aria-label', item.name || t('chat.attachment.image'));
      // Near the oldest image read, the next older page loads.
      if (index >= list.items.length - 3) void list.loadOlder();
    }
    viewer = { root, update, focus: () => root.focus() };
    document.body.append(root);
    update();
    root.focus();
  }
  function closeViewer() {
    if (!viewer) return;
    viewer.root.remove();
    viewer = null;
  }
  // The viewer covers the page, so its keys come first; the panel's Esc, like the group detail's, waits for a menu or
  // popover in the conversation to take it first.
  const viewerKeydown = event => {
    if (!viewer) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeViewer(); aside.focus(); }
    else if (event.key === 'ArrowLeft') viewer.root.querySelector('.conversation-media-viewer-older')?.click();
    else if (event.key === 'ArrowRight') viewer.root.querySelector('.conversation-media-viewer-newer')?.click();
  };
  const keydown = event => {
    if (event.key !== 'Escape' || event.defaultPrevented || aside.hidden) return;
    event.preventDefault();
    close();
  };
  document.addEventListener('keydown', viewerKeydown, true);
  document.addEventListener('keydown', keydown);

  function resetAll() {
    for (const list of Object.values(lists)) list.reset();
    for (const entry of files.values()) entry.card.destroy();
    files.clear();
    tiles.clear();
    query = '';
    queryInput.value = '';
    if (debounce !== null) { clearTimeout(debounce); debounce = null; }
  }
  /** Closes the panel; `focus: false` when the caller is navigating away rather than the user closing it. */
  function close({ focus = true } = {}) {
    if (aside.hidden) return;
    closeViewer();
    const hide = () => { aside.hidden = true; };
    onClose({ focus, hide });
    hide();
    mode = null;
    resetAll();
    body.replaceChildren();
  }
  return {
    element: aside,
    get open() { return !aside.hidden; },
    get mode() { return mode; },
    /** `search`, or `media` with the images shown first; the lists read afresh each time the panel opens. */
    show(next) {
      if (destroyed) return;
      if (!aside.hidden && mode === next) return;
      if (!aside.hidden) close({ focus: false });
      mode = next;
      kind = 'image';
      atBottom = true;
      aside.hidden = false;
      if (mode === 'media') void lists.image.loadOlder();
      draw();
      (mode === 'search' ? queryInput : aside).focus?.();
    },
    close,
    redraw() { draw(); },
    destroy() {
      close({ focus: false });
      destroyed = true;
      document.removeEventListener('keydown', viewerKeydown, true);
      document.removeEventListener('keydown', keydown);
    },
  };
}
