import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkAgyInputState, input } from '../agy/input.js';

const screen = name => readFileSync(new URL(`./fixtures/agy-feedback-survey/${name}.txt`, import.meta.url), 'utf8');

test('agy recognizes the survey in two independent captures and without a footer', () => {
  for (const name of ['survey', 'survey2']) {
    assert.equal(checkAgyInputState(screen(name), 15, 39), 'indeterminate');
    assert.equal(input.dismissBeforePaste(screen(name)), 'Escape');
  }
  assert.equal(input.dismissBeforePaste(screen('survey').replace(/^\? for shortcuts.*$/m, '')), 'Escape');
});

test('agy leaves incomplete or historical survey text alone and preserves usage dismissal', () => {
  const survey = screen('survey');
  const restored = screen('after-escape');
  assert.equal(checkAgyInputState(restored, 2, 37), 'empty');
  assert.equal(input.dismissBeforePaste(restored), null);
  assert.equal(input.dismissBeforePaste(`${survey}\n${restored}`), null);
  assert.equal(input.dismissBeforePaste(survey.replace(/^\s*\[1\] Good.*$/m, '')), null);
  const usage = 'Settings: Status Config Usage\nEsc to cancel';
  assert.equal(input.dismissBeforePaste(usage), null);
  assert.equal(input.dismissOverlay(usage), 'Escape');
  assert.equal(input.dismissOverlay(survey), null);
});
