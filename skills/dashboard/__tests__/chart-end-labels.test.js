import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { spreadLabels } from '../public/js/wb/chart-end-labels.js';

// Resolve the browser alias to the shared source; never evaluate source text.
const browserDescriptors = new URL('../public/runtime-descriptors.js', import.meta.url).pathname;
const sourceDescriptors = new URL('../../../cli/lib/runtime/descriptors.js', import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL && new URL(specifier, context.parentURL).pathname === browserDescriptors) {
    return next(sourceDescriptors, context);
  }
  return next(specifier, context);
} });
const { conversationChartConfig } = await import('../public/js/wb/conversation-charts.js');

const gap = 15;
const bounds = { gap, top: 10, bottom: 170 };

function assertLaidOut(wanted, placed, { top, bottom } = bounds, spacing = gap) {
  assert.equal(placed.length, wanted.length);
  const order = wanted.map((y, index) => index).sort((a, b) => wanted[a] - wanted[b] || a - b);
  for (let rank = 1; rank < order.length; rank++) {
    const above = placed[order[rank - 1]], below = placed[order[rank]];
    assert.ok(below - above >= spacing - 1e-9, `labels ${order[rank - 1]} and ${order[rank]} are ${below - above}px apart`);
  }
  for (const y of placed) assert.ok(y >= top - 1e-9 && y <= bottom + 1e-9, `label at ${y} leaves [${top}, ${bottom}]`);
}

test('end labels of lines that end close together are spread apart in line order', () => {
  // Four lines ending at $134, $97, $32 and $0 on a short chart: centres 6-15px apart, as in the weekly report.
  const wanted = [137, 145, 160, 166];
  const placed = spreadLabels(wanted, bounds);
  assertLaidOut(wanted, placed);
  // The group stays centred on its lines, only pushed up by the bottom edge.
  assert.deepEqual(placed, [125, 140, 155, 170]);
});

test('end labels that do not collide keep their positions', () => {
  const wanted = [40, 90, 120, 160];
  assert.deepEqual(spreadLabels(wanted, bounds), wanted);
  assert.deepEqual(spreadLabels([], bounds), []);
  assert.deepEqual(spreadLabels([60], bounds), [60]);
});

test('a group moved by an edge is checked again against the group above it', () => {
  // [1, 2] spreads to [-6, 9], which the top edge moves to [0, 15]: now only 12px above 27.
  const edges = { gap, top: 0, bottom: 100 };
  const wanted = [1, 2, 27];
  const placed = spreadLabels(wanted, edges);
  assertLaidOut(wanted, placed, edges);
  assert.deepEqual(placed, [0, 15, 30]);
  // The same at the bottom edge.
  const low = [73, 98, 99];
  assertLaidOut(low, spreadLabels(low, edges), edges);
  assert.deepEqual(spreadLabels(low, edges), [70, 85, 100]);
  // A lone label outside the plot area is brought inside it.
  assert.deepEqual(spreadLabels([-4, 200], bounds), [10, 170]);
});

test('labels at the same height keep series order and come back in input order', () => {
  const wanted = [80, 80, 80, 20];
  const placed = spreadLabels(wanted, bounds);
  assertLaidOut(wanted, placed);
  assert.deepEqual(placed, [65, 80, 95, 20]);
});

test('labels that cannot fit a gap apart are spread evenly within the bounds', () => {
  const narrow = { gap, top: 0, bottom: 50 };
  const wanted = [49, 10, 30, 30, 0, 50];
  const placed = spreadLabels(wanted, narrow);
  assertLaidOut(wanted, placed, narrow, 10);
  assert.deepEqual(placed, [40, 10, 20, 30, 0, 50]);
  // Six lines ending at one point still fit 15px apart on a plot shorter than the shortest phone chart.
  const phone = { gap, top: 6, bottom: 140 };
  const same = [130, 130, 130, 130, 130, 130];
  assertLaidOut(same, spreadLabels(same, phone), phone);
});

function series(key, ys) {
  return { key, label: key, points: ys.map((y, index) => ({ x: index, y })) };
}

function drawEndLabels(block, { hidden = new Set(), top = 10, bottom = 170, pixel }) {
  const config = conversationChartConfig(block, { locale: 'en-US' });
  const [plugin] = config.plugins;
  const calls = [];
  const ctx = {
    save() {}, restore() {}, beginPath() {},
    moveTo(x, y) { calls.push({ op: 'moveTo', x, y, color: this.strokeStyle }); },
    lineTo(x, y) { calls.push({ op: 'lineTo', x, y, color: this.strokeStyle }); },
    stroke() { calls.push({ op: 'stroke' }); },
    fillText(text, x, y) { calls.push({ op: 'fillText', text, x, y }); },
    measureText: text => ({ width: text.length * 7 })
  };
  const chart = {
    ctx, chartArea: { top, bottom, left: 40, right: 300 }, data: config.data,
    isDatasetVisible: index => !hidden.has(index),
    getDatasetMeta: index => ({ data: config.data.datasets[index].data.map((row, at) => ({ x: 40 + at * 50, y: pixel(row.y), skip: row.y === null })) })
  };
  plugin.afterDatasetsDraw(chart, {}, config.options.plugins.conversationValues);
  return calls;
}

test('the line chart draws spread end labels with leaders in the series colour', () => {
  const block = { type: 'time_series', data: { xType: 'number', format: { style: 'currency', currency: 'USD', maximumFractionDigits: 0 },
    series: [series('a', [300, 134]), series('b', [100, 97]), series('c', [80, 32]), series('d', [20, 0]), series('e', [600, null])] } };
  const pixel = value => 170 - value * 0.25;
  const calls = drawEndLabels(block, { pixel });
  const labels = calls.filter(call => call.op === 'fillText');
  assert.deepEqual(labels.map(label => label.text), ['$134', '$97', '$32', '$0', '$600']);
  // The line without a last value is labelled at its last drawn point, which is far from the others.
  assert.equal(labels[4].x, 40 + 9);
  assert.equal(labels[4].y, pixel(600));
  for (const label of labels.slice(0, 4)) assert.equal(label.x, 90 + 9);
  const ys = labels.slice(0, 4).map(label => label.y);
  for (let index = 1; index < ys.length; index++) assert.ok(ys[index] - ys[index - 1] >= 15);
  assert.ok(ys.every(y => y >= 10 && y <= 170));

  // Each moved label is led back to its own point in its line's colour; a label that stays put has no leader.
  const colors = conversationChartConfig(block, {}).data.datasets.map(dataset => dataset.borderColor);
  const leaders = [];
  for (let index = 0; index < calls.length; index++) {
    if (calls[index].op === 'moveTo') leaders.push([calls[index], calls[index + 1]]);
  }
  const wanted = [134, 97, 32, 0].map(pixel);
  const moved = wanted.map((y, index) => Math.abs(ys[index] - y) > 1);
  assert.ok(moved.some(Boolean), 'the fixture moves labels');
  assert.equal(leaders.length, moved.filter(Boolean).length);
  for (const [from, to] of leaders) {
    const index = colors.indexOf(from.color);
    assert.ok(index >= 0 && index < 4 && moved[index], `leader colour ${from.color}`);
    assert.equal(to.color, from.color);
    assert.ok(Math.abs(Math.hypot(from.x - 90, from.y - wanted[index]) - 4.5) < 1e-9, 'starts at the point edge');
    assert.deepEqual([to.x, to.y], [90 + 7, ys[index]]);
  }
  // Lines can end at different x, so a leader may pass under another series' label: every leader is drawn before any text.
  const firstText = calls.findIndex(call => call.op === 'fillText');
  assert.ok(calls.slice(firstText).every(call => call.op === 'fillText'), 'a leader is drawn over a label');
});

test('hidden lines get no end label and leave their space to the visible ones', () => {
  const block = { type: 'time_series', data: { xType: 'number', series: [series('a', [1, 50]), series('b', [1, 49]), series('c', [1, 48])] } };
  const pixel = value => 170 - value;
  const all = drawEndLabels(block, { pixel }).filter(call => call.op === 'fillText');
  assert.deepEqual(all.map(label => label.y), [106, 121, 136]);
  const visible = drawEndLabels(block, { pixel, hidden: new Set([1]) }).filter(call => call.op === 'fillText');
  assert.deepEqual(visible.map(label => [label.text, label.y]), [['50', 113.5], ['48', 128.5]]);
});

// Real Chart.js layout on a recording canvas. Text width is estimated per character (CJK 1em, space 0.3em, other
// 0.6em), so these tests check where Chart.js and the plugin place text relative to each other, not real font metrics.
const { Chart, registerables } = await import('chart.js');
Chart.register(...registerables);

function emWidth(text, font) {
  const size = Number(/([\d.]+)px/.exec(font)[1]);
  return [...text].reduce((sum, char) => sum + size * (/[\u2e80-\u9fff\uff00-\uffef]/.test(char) ? 1 : char === ' ' ? 0.3 : 0.6), 0);
}

function recordingCanvas(width, height) {
  const texts = [], stack = [];
  let matrix = [1, 0, 0, 1, 0, 0];
  const apply = ([a, b, c, d, e, f], x, y) => [a * x + c * y + e, b * x + d * y + f];
  const multiply = ([a, b, c, d, e, f], [A, B, C, D, E, F]) => [a * A + c * B, b * A + d * B, a * C + c * D, b * C + d * D, a * E + c * F + e, b * E + d * F + f];
  const state = { font: '10px sans-serif', textAlign: 'start', textBaseline: 'alphabetic' };
  const methods = {
    save() { stack.push([matrix, { ...state }]); },
    restore() { if (stack.length) { const [saved, savedState] = stack.pop(); matrix = saved; Object.assign(state, savedState); } },
    setTransform(a, b, c, d, e, f) { matrix = [a, b, c, d, e, f]; },
    resetTransform() { matrix = [1, 0, 0, 1, 0, 0]; },
    translate(x, y) { matrix = multiply(matrix, [1, 0, 0, 1, x, y]); },
    rotate(angle) { matrix = multiply(matrix, [Math.cos(angle), Math.sin(angle), -Math.sin(angle), Math.cos(angle), 0, 0]); },
    scale(x, y) { matrix = multiply(matrix, [x, 0, 0, y, 0, 0]); },
    measureText(text) { return { width: emWidth(String(text), state.font) }; },
    createLinearGradient: () => ({ addColorStop() {} }),
    getLineDash: () => [],
    fillText(text, x, y) {
      text = String(text);
      const width = emWidth(text, state.font), size = Number(/([\d.]+)px/.exec(state.font)[1]);
      const left = state.textAlign === 'right' || state.textAlign === 'end' ? x - width : state.textAlign === 'center' ? x - width / 2 : x;
      const top = state.textBaseline === 'middle' ? y - size / 2 : state.textBaseline === 'top' ? y : state.textBaseline === 'bottom' ? y - size : y - size * 0.8;
      const corners = [[left, top], [left + width, top], [left, top + size], [left + width, top + size]].map(([px, py]) => apply(matrix, px, py));
      const xs = corners.map(point => point[0]), ys = corners.map(point => point[1]);
      texts.push({ text, font: state.font, left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) });
    }
  };
  const ctx = new Proxy(state, {
    get: (target, prop) => prop in methods ? methods[prop] : prop in target ? target[prop] : prop === 'canvas' ? canvas : () => {},
    set: (target, prop, value) => { target[prop] = value; return true; }
  });
  const canvas = { width, height, getContext: () => ctx };
  return { canvas, texts };
}

function renderChart(block, width, { height = 220, palette = {} } = {}) {
  const { canvas, texts } = recordingCanvas(width, height);
  const config = conversationChartConfig(block, { locale: 'en-US', ...palette });
  const chart = new Chart(canvas, config);
  const drawn = () => {
    texts.length = 0;
    chart.draw();
    return texts.slice();
  };
  return { chart, drawn, width };
}

const endLabelFont = text => /^600 12px/.test(text.font);
const tickFont = text => /\b11\.5px/.test(text.font);
// Text drawn within an axis's box (x-axis ticks at the plot's corners lie below it).
const inside = (text, scale) => (text.left + text.right) / 2 >= scale.left && (text.left + text.right) / 2 <= scale.right
  && (text.top + text.bottom) / 2 >= scale.top && (text.top + text.bottom) / 2 <= scale.bottom;

function twoUnits({ yLabel, spend = [120, 250, 298], runs = [10, 22, 30] } = {}) {
  const points = values => values.map((y, index) => ({ x: index * 5, y }));
  return { type: 'time_series', data: { xType: 'number', ...(yLabel ? { yLabel } : {}),
    series: [{ key: 'spend', label: '花费', unit: 'USD', points: points(spend) }, { key: 'runs', label: '次数', unit: '次', points: points(runs) }] } };
}

function assertWithinCanvas(texts, width) {
  for (const text of texts) assert.ok(text.left >= -0.5 && text.right <= width + 0.5, `"${text.text}" spans ${text.left}..${text.right} on a ${width}px canvas`);
}

for (const width of [680, 334]) {
  test(`end labels sit between the plot and the right-hand axis of a two-unit chart (${width}px)`, () => {
    const { chart, drawn } = renderChart(twoUnits(), width);
    const texts = drawn(), y1 = chart.scales.y1;
    const labels = texts.filter(endLabelFont), ticks = texts.filter(text => tickFont(text) && inside(text, y1));
    assert.deepEqual(labels.map(label => label.text).sort(), ['298 USD', '30 次']);
    assert.ok(ticks.length >= 2, 'the right-hand axis draws its ticks');
    // The fixture's lines end on the plot's right edge, the worst case for the labels.
    assert.ok(Math.abs(chart.getDatasetMeta(0).data.at(-1).x - chart.chartArea.right) < 0.5);
    const tickLeft = Math.min(...ticks.map(text => text.left));
    for (const label of labels) assert.ok(label.right + 4 <= tickLeft, `"${label.text}" ends at ${label.right}, ticks start at ${tickLeft}`);
    // The room is not taken from the canvas edge: every text, the outermost ticks included, stays on the canvas.
    assertWithinCanvas(texts, width);
    assert.equal(chart.options.layout.padding.right, 0);
    chart.destroy();
  });
}

test('a narrow two-unit chart keeps the left axis title clear of its ticks', () => {
  // 320px: the end label room no longer narrows Chart.js's cap on every y axis, so the left axis fits its title and ticks.
  const { chart, drawn } = renderChart(twoUnits({ yLabel: 'Cost' }), 320);
  const texts = drawn(), y = chart.scales.y;
  const title = texts.find(text => text.text === 'Cost · USD');
  const ticks = texts.filter(text => tickFont(text) && text !== title && inside(text, y));
  assert.ok(title, 'the left axis draws its title');
  assert.ok(ticks.length >= 2, 'the left axis draws its ticks');
  assert.ok(title.right <= Math.min(...ticks.map(text => text.left)), `title ends at ${title.right}`);
  assertWithinCanvas(texts, 320);
  chart.destroy();
});

test('axis titles of a multi-unit chart only repeat the unit when the ticks do not show it', () => {
  const titles = block => Object.entries(conversationChartConfig(block, {}).options.scales)
    .filter(([id]) => id !== 'x').map(([, scale]) => scale.title.display ? scale.title.text : null);
  assert.deepEqual(titles(twoUnits()), [null, null]);
  assert.deepEqual(titles(twoUnits({ yLabel: 'Cost' })), ['Cost · USD', 'Cost · 次']);
  const duration = twoUnits();
  duration.data.format = { style: 'duration' };
  assert.deepEqual(titles(duration), ['USD', '次']);
  // Time-series bars print the unit on their ticks the same way.
  const bars = twoUnits();
  bars.data.xType = 'category';
  for (const series of bars.data.series) series.points = series.points.map((point, index) => ({ ...point, x: `w${index}` }));
  assert.deepEqual(titles(bars), [null, null]);
  const single = { type: 'time_series', data: { xType: 'number', yLabel: 'Cost', yUnit: 'USD', series: [series('a', [1, 2])] } };
  assert.deepEqual(titles(single), ['Cost']);
});

test('a one-unit line chart keeps the end label room as right padding', () => {
  const block = { type: 'time_series', data: { xType: 'number', yUnit: 'USD', series: [series('a', [1, 298]), series('b', [1, 30])] } };
  const { chart, drawn } = renderChart(block, 334);
  const texts = drawn();
  assert.equal(chart.options.layout.padding.right, Math.ceil(emWidth('298 USD', '600 12px x') + 14));
  assert.equal(chart.scales.y1, undefined);
  assert.deepEqual(texts.filter(endLabelFont).map(label => label.text), ['298 USD', '30 USD']);
  assertWithinCanvas(texts, 334);
  chart.destroy();
});

test('the room right of the plot follows the visible end labels on every update', () => {
  const block = twoUnits({ spend: [120, 250, 12345678] });
  const { chart, drawn } = renderChart(block, 680);
  const room = () => {
    const y1 = chart.scales.y1, ticks = drawn().filter(text => tickFont(text) && inside(text, y1));
    return Math.round(Math.min(...ticks.map(text => text.left)) - y1.left - 8);
  };
  const labelRoom = text => Math.ceil(emWidth(text, '600 12px x') + 14);
  const wide = labelRoom('12,345,678 USD'), narrow = labelRoom('30 次');
  assert.equal(room(), wide);
  // Hiding the only line on the right-hand axis keeps the room there, sized for the line still shown.
  chart.setDatasetVisibility(1, false); chart.update('none');
  assert.equal(room(), wide);
  chart.setDatasetVisibility(1, true); chart.setDatasetVisibility(0, false); chart.update('none');
  assert.equal(room(), narrow);
  chart.setDatasetVisibility(0, true); chart.update('none');
  assert.equal(room(), wide);
  // A theme or language change replaces the options; the room is sized for the labels in the new language.
  const indian = labelRoom('1,23,45,678 USD');
  assert.notEqual(indian, wide);
  chart.options = conversationChartConfig(block, { locale: 'en-IN', text: '#d0d7de' }).options;
  chart.update('none');
  assert.equal(room(), indian);
  // Once no line has a last value there is no label and the room is gone.
  for (const dataset of chart.data.datasets) for (const point of dataset.data) point.y = null;
  chart.update('none');
  assert.equal(room(), 0);
  chart.destroy();
});
