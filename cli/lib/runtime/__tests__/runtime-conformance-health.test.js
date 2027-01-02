import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { getRuntime } from '../index.js';

const text = (id, file) => fs.readFile(new URL(`./samples/${id}/${file}`, import.meta.url), 'utf8');

for (const id of ['claude', 'codex']) {
  test(`${id} recorded idle pane contains no health failure`, async () => {
    const { health } = await getRuntime(id);
    const result = health.screen.match(await text(id, 'input/empty.txt'));
    assert.deepEqual(result, {
      rateLimit: { detected: false },
      authFailure: { detected: false },
      apiError: { detected: false },
    });
  });
}

test('Claude flags a not-logged-in session as an auth failure candidate', async () => {
  const { health } = await getRuntime('claude');
  const pane = '❯ hi\n  ⎿  Not logged in · Please run /login';
  assert.equal(health.screen.match(pane).authFailure.detected, true);
});

test('Codex recognizes rate errors from the latest turn before the composer', async () => {
  const { health } = await getRuntime('codex');
  const detect = pane => health.screen.match(pane).rateLimit.detected;
  const composer = '› Ask Codex to do anything\n\n  ? for shortcuts';
  const errors = [
    'You’ve hit your usage limit. Upgrade to Plus to continue.',
    'You’ve hit your usage limit. Visit settings to purchase more credits.',
    "You've hit your usage limit. Try again at 3:42 PM.",
    "You've hit your usage limit. Send a request to your admin.",
    'exceeded retry limit, last status: 429 Too Many\n  Requests',
    'Quota exceeded. Check your plan and billing details.',
  ];
  for (const error of errors) {
    assert.equal(detect(`› latest request\n\n■ ${error}\n\n${composer}`), true, error);
    assert.equal(detect(`› earlier request\n\n■ ${error}\n\n› latest request\n\n• Done.\n\n${composer}`), false, error);
  }
  assert.equal(detect(`› latest request\n\n• Done.\n\n› Draft\n  ${errors[2]}`), false);
  assert.equal(detect(`■ ${errors[2]}\n\n${composer}`), true);
});
