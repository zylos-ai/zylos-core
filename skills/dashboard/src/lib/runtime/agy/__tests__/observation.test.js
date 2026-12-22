import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchesObservation } from '../observation.js';

test('status line evidence compares model variants and distinguishes missing evidence from a mismatch', () => {
  const desired = { model: 'gemini-4-neon', effort: 'high' };
  assert.equal(matchesObservation({ model: 'Gemini 4 Neon (High)', effort: 'high' }, desired), true);
  assert.equal(matchesObservation({ model: 'Gemini Neon (Low)', effort: 'low' }, desired), false);
  assert.equal(matchesObservation({ model: 'Gemini Neon' }, desired), null);
  assert.equal(matchesObservation(null, desired), null);
  assert.equal(matchesObservation(null, { model: null, effort: null }), undefined);
});

test('Orchestrator labels identify their corresponding unqualified model IDs', () => {
  for (const [model, id] of [
    ['Orchestrator (Neon)', 'gemini-pro-orchestrator-neon'],
    ['Orchestrator (Carbon)', 'gemini-pro-orchestrator'],
  ]) {
    assert.equal(matchesObservation({ model }, { model: id, effort: 'not_applicable' }), true);
  }
});

test('the status line display name matches the configured model ID and effort', () => {
  const desired = { model: 'gemini-4-neon', effort: 'high' };
  assert.equal(matchesObservation({ model: 'Gemini Neon (High)' }, desired), true);
  assert.equal(matchesObservation({ model: 'Gemini Neon (Low)' }, desired), false);
});
