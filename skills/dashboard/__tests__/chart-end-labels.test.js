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
