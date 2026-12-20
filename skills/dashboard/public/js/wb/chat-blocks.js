import { parseC4Content, REGISTERED_COMPONENT_KEYS } from '../../chat-schema.js';
import { element } from './plain-text.js';
import { attachmentDisplayText } from './chat-attachments.js';
import { formatDuration } from './duration-format.js';
import { answerDisplay } from './chat-answer.js';

export { parseC4Content };
export { validateAnswer } from '../../chat-schema.js';

const interactive = new Set(['choice', 'confirmation', 'form_intent']);
const diagramIcons = new Map([
  ...['user', 'users', 'bot', 'smartphone', 'monitor', 'glasses', 'server', 'database', 'cloud', 'globe',
    'code', 'layers', 'tool', 'file', 'book', 'chart', 'key', 'lock', 'clock', 'alert', 'check', 'search', 'target'].map(name => [name, name]),
  ['network', 'wifi'], ['terminal', 'term'], ['component', 'hex'], ['settings', 'gear'], ['message', 'msg'],
]);
const deltaArrows = { up: '\u2191', down: '\u2193', flat: '\u2192' };
// A diff's side-by-side or inline choice lasts while the page is loaded. It is
// keyed by the same scope as chart series state: row IDs are local to one
// instance's database, so a key without the instance would cross instances.
const diffLayouts = new Map();
const diffLayoutKey = (scope, blockId) => {
  const parts = [scope?.authRoot, scope?.instance, scope?.conversationId, scope?.messageId, blockId];
  return parts.every(part => (typeof part === 'string' && part) || Number.isSafeInteger(part)) ? JSON.stringify(parts.map(String)) : null;
};

/** Render the validated shared protocol as inert DOM; the host owns answers. */
export function renderChatContent({ document, row, t = key => key, renderQuestion, supportsBlock, renderChart, renderAttachment, external = false, layout, showTechnicalDetails = true, stateScope = null } = {}) {
  const node = (tag, text, cls) => element(document, tag, text, cls);
  const root = node('div', undefined, 'chat-message-content');
  const reference = () => {
    const label = node('span', `${t('chat.block.reference')} ${String(row.id)}`, 'chat-block-reference');
    label.hidden = !showTechnicalDetails;
    return label;
  };
  const error = fallbackText => {
    const result = node('div', undefined, 'chat-block-error');
    result.setAttribute('role', 'note');
    if (fallbackText !== undefined) result.append(node('p', fallbackText, 'chat-invalid-fallback'));
    result.append(node('p', t(fallbackText === undefined ? 'chat.invalidContent' : 'chat.partialContent'), fallbackText === undefined ? 'chat-error' : 'chat-notice'), reference());
    return result;
  };
  const parsed = typeof row.displayContent === 'string'
    ? { kind: 'text', text: row.displayContent }
    : parseC4Content(row.content);
  if (parsed.kind === 'text') {
    const body = attachmentDisplayText(parsed.text, { external, t });
    if (body) root.append(node('p', body, 'chat-message-text'));
    for (const [attachmentIndex, attachment] of (Array.isArray(row.attachments) ? row.attachments.slice(0, 20) : []).entries()) {
      const rendered = renderAttachment?.({ attachment, attachmentIndex, row });
      if (rendered) root.append(rendered);
      else root.append(node('p', `${t(attachment.kind === 'image' ? 'chat.attachment.image' : 'chat.attachment.file')} ${attachment.name || ''}`, 'chat-block-text'));
    }
    return root;
  }
  if (parsed.kind !== 'envelope') { root.append(error(parsed.fallbackText)); return root; }
  const envelope = parsed.envelope;
  if (envelope.kind === 'answer') {
    const display = answerDisplay(envelope), card = node('section', undefined, 'chat-answer-card');
    card.append(node('p', display.question, 'chat-answer-question'), node('p', display.answer, 'chat-answer-text'));
    root.append(card);
    return root;
  }
  if (envelope.kind !== 'message' || !envelope.blocks.length) {
    root.append(node('p', envelope.fallbackText, 'chat-message-text')); return root;
  }
  const text = (parent, value, cls = 'chat-block-text') => {
    if (value !== undefined && value !== '') parent.append(node('p', value, cls));
  };
  const value = (amount, unit, format) => {
    if (amount === null) return t('chat.block.noValue');
    if (typeof amount !== 'number') return String(amount);
    if (format?.style === 'duration') return formatDuration(amount, format.maximumFractionDigits, document.documentElement?.lang || undefined);
    let number = amount;
    const options = { maximumFractionDigits: format?.maximumFractionDigits ?? 6 };
    if (format?.style === 'integer') options.maximumFractionDigits = 0;
    if (format?.style === 'percent') options.style = 'percent';
    if (format?.style === 'currency' && format.currency) {
      options.style = 'currency'; options.currency = format.currency;
      if (format.minorUnits) number /= 10 ** new Intl.NumberFormat(undefined, { style: 'currency', currency: format.currency }).resolvedOptions().maximumFractionDigits;
    }
    const formatted = new Intl.NumberFormat(undefined, options).format(number);
    return unit ? `${formatted} ${unit}` : formatted;
  };
  function chart(block) {
    const data = block.data, figure = node('figure', undefined, 'chat-chart');
    if (data.title) figure.append(node('figcaption', data.title, 'chat-block-title'));
    const series = block.type === 'time_series' ? data.series : [{ label: data.yLabel ?? '', unit: data.unit,
      points: (data.parts ?? data.points).map(point => ({ x: point.label, y: point.value, assessment: point.assessment })) }];
    if (data.xLabel || data.yLabel) text(figure, [data.xLabel, data.yLabel].filter(Boolean).join(' · '), 'chat-chart-axes');
    for (const entry of series) {
      const section = node('div', undefined, 'chat-chart-series');
      if (entry.label) text(section, entry.label, 'chat-chart-series-label');
      const table = node('table', undefined, 'chat-chart-table');
      const scale = Math.max(0, ...entry.points.map(point => Math.abs(point.y ?? 0)));
      for (const point of entry.points) {
        const tr = node('tr');
        const label = node('th', String(point.x), 'chat-chart-label'); label.setAttribute('scope', 'row');
        const graphic = node('td', undefined, 'chat-chart-graphic'); graphic.setAttribute('aria-hidden', 'true');
        if (point.y !== null) {
          const bar = node('span', undefined, 'chat-chart-bar' + (point.y < 0 ? ' negative' : ''));
          bar.style.width = `${scale === 0 ? 0 : Math.abs(point.y) / scale * 100}%`; graphic.append(bar);
        }
        const amount = node('td', value(point.y, entry.unit ?? data.yUnit, data.format), 'chat-chart-value');
        tr.append(label, graphic, amount); table.append(tr);
        if (point.assessment) {
          const assessment = node('tr'), detail = node('td', [point.assessment.label, point.assessment.detail].filter(Boolean).join(' · '));
          detail.setAttribute('colspan', '3'); assessment.append(detail); table.append(assessment);
        }
      }
      section.append(table); figure.append(section);
    }
    if (data.reference) text(figure, `${data.reference.label}: ${value(data.reference.value, data.unit, data.format)}`, 'chat-chart-baseline');
    if (data.asOf) text(figure, data.asOf, 'chat-block-asof');
    text(figure, data.summary);
    return figure;
  }
  function diagram(data) {
    const figure = node('figure', undefined, 'chat-diagram');
    if (data.title) figure.append(node('figcaption', data.title, 'chat-block-title'));
    const viewport = node('div', undefined, 'chat-diagram-viewport');
    const flow = node('ol', undefined, 'chat-diagram-flow');
    flow.dataset.direction = data.direction === 'horizontal' && data.steps.length <= 5 ? 'horizontal' : 'vertical';
    // Single-step groups reserve a second equal track for a title up to two frames wide.
    const tracks = [], stepTracks = [], groupEnds = [];
    for (const [index, step] of data.steps.entries()) {
      stepTracks.push(tracks.length + 1);
      tracks.push('minmax(0, 1fr)');
      if ((data.groups ?? []).some(group => group.from === step.id && group.to === step.id)) tracks.push('minmax(0, 1fr)');
      groupEnds.push(tracks.length + 1);
      if (index < data.steps.length - 1) tracks.push(step.link?.label ? 'fit-content(15%)' : '24px');
    }
    flow.style.setProperty('--diagram-columns', tracks.join(' '));
    for (const group of data.groups ?? []) {
      const first = data.steps.findIndex(step => step.id === group.from);
      const last = data.steps.findIndex(step => step.id === group.to);
      const region = node('li', undefined, 'chat-diagram-group');
      region.setAttribute('role', 'presentation');
      region.style.setProperty('--group-start', String(stepTracks[first]));
      region.style.setProperty('--group-end', String(groupEnds[last]));
      if (first === last) region.classList.add('chat-diagram-group-single');
      region.style.setProperty('--group-start-row', String(first * 3 + 1));
      region.style.setProperty('--group-end-row', String(last * 3 + 3));
      region.append(node('span', group.label, 'chat-diagram-group-label'));
      flow.append(region);
    }
    for (const [index, step] of data.steps.entries()) {
      const item = node('li', undefined, 'chat-diagram-step');
      const nodes = node('div', undefined, 'chat-diagram-nodes');
      nodes.style.setProperty('--step-track', String(stepTracks[index]));
      if (groupEnds[index] > stepTracks[index] + 1) {
        nodes.classList.add('chat-diagram-nodes-group-single');
        nodes.style.setProperty('--step-end-track', String(groupEnds[index]));
      }
      nodes.style.setProperty('--step-row', String(index * 3 + 2));
      nodes.style.setProperty('--node-count', String(step.nodes.length));
      for (const entry of step.nodes) {
        const box = node('div', undefined, 'chat-diagram-node');
        if (entry.highlight) box.classList.add('chat-diagram-highlight');
        const iconName = diagramIcons.get(entry.icon);
        if (iconName) {
          const icon = node('span', undefined, 'wb-ico wb-ico-' + iconName);
          icon.setAttribute('aria-hidden', 'true');
          box.append(icon);
        }
        box.append(node('span', entry.label, 'chat-diagram-label'));
        if (entry.detail) box.append(node('span', entry.detail, 'chat-diagram-detail'));
        nodes.append(box);
      }
      item.append(nodes);
      if (index < data.steps.length - 1) {
        const link = node('div', undefined, 'chat-diagram-link');
        link.dataset.arrow = step.link?.arrow ?? 'forward';
        link.style.setProperty('--link-track', String(groupEnds[index]));
        link.style.setProperty('--link-row', String(index * 3 + 3));
        const line = node('span', undefined, 'chat-diagram-line');
        line.setAttribute('aria-hidden', 'true');
        link.append(line);
        if (step.link?.label) link.append(node('span', step.link.label, 'chat-diagram-link-label'));
        item.append(link);
      }
      flow.append(item);
    }
    viewport.append(flow); figure.append(viewport);
    text(figure, data.summary, 'chat-diagram-summary');
    return figure;
  }
  // Good or bad is never inferred from direction or sign: only the sender's
  // assessment colors a value, and the arrow and number stay neutral.
  function metric(data) {
    // One rule for the current and the earlier value: a formatted duration is
    // self-contained, any other value is followed by the unit.
    const amount = number => ({ text: number === null ? '\u2014' : value(number, undefined, data.format),
      unit: number === null || (typeof number === 'number' && data.format?.style === 'duration') ? null : data.unit ?? null });
    const figure = node('figure', undefined, 'chat-metric');
    figure.append(node('figcaption', data.label, 'chat-metric-label'));
    const current = node('p', undefined, 'chat-metric-current');
    const now = amount(data.value);
    current.append(node('span', now.text, 'chat-metric-value'));
    if (now.unit) current.append(node('span', now.unit, 'chat-metric-unit'));
    if (data.assessment) {
      const badge = node('span', data.assessment.label ?? t('chat.metric.assessment.' + data.assessment.status), 'chat-metric-assessment');
      badge.dataset.status = data.assessment.status;
      current.append(badge);
    }
    figure.append(current);
    const compare = node('p', undefined, 'chat-metric-compare');
    if (data.previous) {
      const previous = node('span', undefined, 'chat-metric-previous');
      const before = amount(data.previous.value);
      previous.append(node('span', data.previous.label ?? t('chat.metric.previous'), 'chat-metric-previous-label'),
        node('span', before.unit ? `${before.text} ${before.unit}` : before.text, 'chat-metric-previous-value'));
      if (data.previous.asOf) previous.append(node('span', data.previous.asOf, 'chat-metric-asof'));
      compare.append(previous);
    }
    if (data.delta) {
      const delta = node('span', undefined, 'chat-metric-delta');
      const arrow = deltaArrows[data.delta.direction];
      const amount = new Intl.NumberFormat(undefined, { maximumFractionDigits: 6, signDisplay: arrow ? 'never' : 'exceptZero' }).format(data.delta.value);
      const unit = data.delta.unit ? (data.delta.unit === '%' ? '%' : ` ${data.delta.unit}`) : '';
      delta.append(node('span', arrow ? `${arrow} ${amount}${unit}` : `${amount}${unit}`, 'chat-metric-delta-value'));
      if (data.delta.assessment) delta.dataset.status = data.delta.assessment.status;
      if (data.delta.period) delta.append(node('span', data.delta.period, 'chat-metric-period'));
      if (data.delta.assessment?.label) delta.append(node('span', data.delta.assessment.label, 'chat-metric-delta-assessment'));
      compare.append(delta);
    }
    if (compare.childNodes.length) figure.append(compare);
    if (data.assessment?.detail) text(figure, data.assessment.detail, 'chat-metric-detail');
    if (data.description) text(figure, data.description, 'chat-metric-detail');
    if (data.asOf) text(figure, data.asOf, 'chat-block-asof');
    return figure;
  }
  // Rows are shown exactly as sent: text nodes only, wrapped, never truncated
  // or re-aligned. A wide block offers side-by-side; narrow ones are inline.
  function diff(block) {
    const data = block.data, key = diffLayoutKey(stateScope, block.id);
    const figure = node('figure', undefined, 'chat-diff');
    figure.dataset.layout = (key && diffLayouts.get(key)) ?? 'split';
    const header = node('div', undefined, 'chat-diff-header');
    const heading = node('div', undefined, 'chat-diff-heading');
    if (data.title) heading.append(node('p', data.title, 'chat-block-title'));
    const file = node('p', undefined, 'chat-diff-file');
    const change = data.change ?? 'modified';
    const badge = node('span', t('chat.diff.change.' + change), 'chat-diff-change');
    badge.dataset.change = change;
    file.append(badge, node('span', data.oldPath && data.oldPath !== data.path ? `${data.oldPath} \u2192 ${data.path}` : data.path, 'chat-diff-path'));
    let added = 0, removed = 0;
    for (const hunk of data.hunks) for (const entry of hunk.rows) {
      if (entry.op === 'add' || entry.op === 'replace') added += 1;
      if (entry.op === 'delete' || entry.op === 'replace') removed += 1;
    }
    const counts = node('span', undefined, 'chat-diff-counts');
    counts.append(node('span', `+${added}`, 'chat-diff-count-add'), node('span', `\u2212${removed}`, 'chat-diff-count-delete'));
    counts.setAttribute('aria-label', t('chat.diff.counts').replace('{added}', added).replace('{removed}', removed));
    file.append(counts);
    heading.append(file);
    header.append(heading);
    const toggle = node('span', undefined, 'wb-seg-sm chat-diff-layout');
    toggle.setAttribute('role', 'group'); toggle.setAttribute('aria-label', t('chat.diff.layout'));
    for (const layout of ['split', 'inline']) {
      const button = node('button', t('chat.diff.layout.' + layout));
      button.type = 'button'; button.dataset.layout = layout;
      button.setAttribute('aria-pressed', String(figure.dataset.layout === layout));
      button.addEventListener('click', () => {
        figure.dataset.layout = layout;
        if (key) diffLayouts.set(key, layout);
        for (const other of toggle.children) other.setAttribute('aria-pressed', String(other.dataset.layout === layout));
      });
      toggle.append(button);
    }
    header.append(toggle);
    figure.append(header);
    if (data.summary) text(figure, data.summary, 'chat-diff-summary');
    const views = { split: node('table', undefined, 'chat-diff-table chat-diff-split'), inline: node('table', undefined, 'chat-diff-table chat-diff-inline') };
    const cell = (tag, content, cls) => node(tag, content, cls);
    const number = value => cell('td', value === undefined ? '' : String(value), 'chat-diff-num');
    const line = (content, cls) => {
      const td = cell('td', undefined, 'chat-diff-text ' + cls);
      td.append(node('span', content, 'chat-diff-code'));
      return td;
    };
    const blank = () => cell('td', undefined, 'chat-diff-text chat-diff-empty');
    const inlineRow = (op, oldLine, newLine, content) => {
      const tr = node('tr', undefined, 'chat-diff-row'); tr.dataset.op = op;
      const sign = node('span', op === 'add' ? '+' : op === 'delete' ? '\u2212' : ' ', 'chat-diff-sign');
      sign.setAttribute('aria-hidden', 'true');
      const td = line(content, 'chat-diff-' + op);
      td.prepend(sign);
      tr.append(number(oldLine), number(newLine), td);
      views.inline.append(tr);
    };
    for (const hunk of data.hunks) {
      for (const [view, span] of [['split', 4], ['inline', 3]]) {
        const tr = node('tr', undefined, 'chat-diff-hunk'), td = cell('td', `@@ \u2212${hunk.oldStart} +${hunk.newStart} @@`);
        td.colSpan = span; tr.append(td); views[view].append(tr);
      }
      let oldLine = hunk.oldStart, newLine = hunk.newStart;
      for (const entry of hunk.rows) {
        const split = node('tr', undefined, 'chat-diff-row'); split.dataset.op = entry.op;
        if (entry.op === 'context') {
          split.append(number(oldLine), line(entry.text, 'chat-diff-context'), number(newLine), line(entry.text, 'chat-diff-context'));
          inlineRow('context', oldLine, newLine, entry.text);
          oldLine += 1; newLine += 1;
        } else if (entry.op === 'delete') {
          split.append(number(oldLine), line(entry.old, 'chat-diff-delete'), number(), blank());
          inlineRow('delete', oldLine, undefined, entry.old);
          oldLine += 1;
        } else if (entry.op === 'add') {
          split.append(number(), blank(), number(newLine), line(entry.new, 'chat-diff-add'));
          inlineRow('add', undefined, newLine, entry.new);
          newLine += 1;
        } else {
          split.append(number(oldLine), line(entry.old, 'chat-diff-delete'), number(newLine), line(entry.new, 'chat-diff-add'));
          inlineRow('delete', oldLine, undefined, entry.old);
          inlineRow('add', undefined, newLine, entry.new);
          oldLine += 1; newLine += 1;
        }
        views.split.append(split);
      }
    }
    for (const [name, view] of Object.entries(views)) {
      const columns = node('colgroup');
      for (const kind of name === 'split' ? ['num', 'text', 'num', 'text'] : ['num', 'num', 'text']) columns.append(node('col', undefined, 'chat-diff-col-' + kind));
      view.prepend(columns);
      const viewport = node('div', undefined, 'chat-diff-view chat-diff-view-' + name);
      viewport.append(view); figure.append(viewport);
    }
    if (data.omittedRows) text(figure, t('chat.diff.omitted').replace('{count}', new Intl.NumberFormat().format(data.omittedRows)), 'chat-diff-omitted');
    return figure;
  }
  function staticQuestion(block, { showChoiceOptions = true, showFormFields = true } = {}) {
    const part = node('div', undefined, 'chat-question-description'), data = block.data;
    if (block.type === 'choice') {
      // Only the prompt's first line is the title: a question written with
      // its background below stays readable (Howard, Dashboard 2026-11-30).
      const [first, ...rest] = String(data.prompt ?? '').trim().split('\n');
      text(part, first.trim(), 'chat-block-title'); text(part, rest.join('\n').trim());
      if (showChoiceOptions) {
        const list = node('ul', undefined, 'chat-choice-options');
        for (const option of data.options) {
          const item = node('li'); item.append(node('span', option.label)); text(item, option.description); list.append(item);
        }
        part.append(list);
      }
    } else if (block.type === 'confirmation') {
      text(part, data.title, 'chat-block-title'); text(part, data.body);
      if (data.details?.length) {
        const list = node('dl', undefined, 'chat-confirmation-details');
        for (const detail of data.details) list.append(node('dt', detail.label), node('dd', value(detail.value, detail.unit, detail.format)));
        part.append(list);
      }
    } else {
      text(part, data.title, 'chat-block-title'); text(part, data.purpose);
      const list = node('dl', undefined, 'chat-form-fields');
      for (const field of data.fields) {
        list.append(node('dt', field.label));
        const detail = node('dd');
        text(detail, field.help);
        if (field.options) text(detail, field.options.map(option => option.label).join(' · '));
        if (field.unit) text(detail, field.unit);
        list.append(detail);
      }
      if (showFormFields) part.append(list);
    }
    const state = data.state;
    if (state && state.status !== 'open') {
      text(part, t('chat.block.state.' + state.status), 'chat-question-status');
      if (state.status === 'resolved') {
        if (state.freeText !== undefined) text(part, state.freeText);
        else if (block.type === 'choice') text(part, state.selected.map(id => data.options.find(option => option.id === id)?.label ?? id).join(' · '));
        else if (block.type === 'confirmation') text(part, state.outcome === 'confirm' ? data.confirmLabel || t('chat.question.confirm') : data.cancelLabel || t('chat.question.cancel'));
        else {
          const result = node('dl', undefined, 'chat-form-fields');
          for (const field of data.fields) if (Object.hasOwn(state.values, field.key)) {
            const saved = state.values[field.key];
            const label = selected => field.options?.find(option => option.id === selected)?.label ?? String(selected);
            const shown = saved === null ? t('chat.block.noValue') : field.type === 'boolean' ? t(saved ? 'chat.block.yes' : 'chat.block.no')
              : field.type === 'single_select' ? label(saved) : Array.isArray(saved) ? saved.map(label).join(' · ') : String(saved);
            result.append(node('dt', field.label), node('dd', shown));
          }
          part.append(result);
        }
      } else if (state.reason?.text) text(part, state.reason.text);
    }
    return part;
  }
  const blockNodes = new Map();
  const unsupported = new Set(parsed.unsupportedBlocks?.map(block => block.id));
  for (const block of envelope.blocks) {
    try {
      if (unsupported.has(block.id)) {
        const part = node('section', undefined, 'chat-block chat-block-unsupported');
        part.dataset.blockId = block.id;
        text(part, block.fallbackText);
        root.append(part);
        blockNodes.set(block.id, part);
        continue;
      }
      const part = node('section', undefined, 'chat-block chat-block-' + block.type);
      part.dataset.blockId = block.id; part.dataset.blockType = block.type;
      if (block.type === 'confirmation' && block.data) part.dataset.severity = block.data.severity;
      if (block.status === 'error' || block.status === 'pending') {
        text(part, block.fallbackText);
        if (block.status === 'error') {
          if (block.reason) text(part, block.reason, 'chat-error');
          if (!block.fallbackText && !block.reason) text(part, t('chat.block.failed'), 'chat-error');
          part.append(reference());
        }
        else text(part, t('chat.block.pending'), 'chat-message-status');
      } else if ((!REGISTERED_COMPONENT_KEYS.includes(`${block.type}@${block.schemaVersion}`)
        && !(renderAttachment && block.schemaVersion === 1 && ['x-zylos.image', 'x-zylos.file'].includes(block.type))) || supportsBlock?.(block) === false) {
        text(part, block.fallbackText || envelope.fallbackText);
      } else if (block.type === 'markdown') text(part, block.data.text || block.fallbackText || envelope.fallbackText, 'chat-message-text');
      else if (['x-zylos.image', 'x-zylos.file'].includes(block.type)) {
        const attachment = (Array.isArray(row.attachments) ? row.attachments : []).find(item => item.id === block.data.attachmentId);
        const fallback = { name: block.data.nameSnapshot, kind: block.type === 'x-zylos.image' ? 'image' : 'file', available: false };
        const rendered = renderAttachment?.({ attachment: attachment || fallback, block, row });
        if (rendered) part.append(rendered);
        else text(part, block.fallbackText || envelope.fallbackText);
      }
      else if (['time_series', 'breakdown', 'category_series'].includes(block.type)) {
        const fallback = chart(block);
        part.append(renderChart?.({ block, fallback }) ?? fallback);
      }
      else if (block.type === 'diagram') part.append(diagram(block.data));
      else if (block.type === 'metric') part.append(metric(block.data));
      else if (block.type === 'diff') part.append(diff(block));
      else if (interactive.has(block.type)) {
        let question;
        if (renderQuestion && envelope.interrupt?.blockId === block.id) {
          question = renderQuestion({ envelope, block, row });
        }
        part.append(staticQuestion(block, { showChoiceOptions: question?.dataset.choiceControls !== 'true', showFormFields: question?.dataset.formControls !== 'true' }));
        if (question) part.append(question);
      } else text(part, block.fallbackText || envelope.fallbackText);
      // References are labels only: even valid URI schemes do not grant execution.
      if (block.metadata?.citations?.length) {
        const citations = node('ul', undefined, 'chat-block-citations');
        for (const citation of block.metadata.citations) citations.append(node('li', [citation.label, citation.ref, citation.url].filter(Boolean).join(' · ')));
        part.append(citations);
      }
      root.append(part);
      blockNodes.set(block.id, part);
    } catch {
      const failed = error();
      root.append(failed);
      blockNodes.set(block.id, failed);
    }
  }
  if (parsed.view && layout) layout(root, parsed.view, blockNodes);
  return root;
}
