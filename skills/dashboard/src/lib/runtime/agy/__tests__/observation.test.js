import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchesObservation } from '../observation.js';

test('status line evidence compares model variants and distinguishes missing evidence from a mismatch', () => {
  const desired = { model: 'gemini-4-neon', effort: 'high' };
  assert.equal(matchesObservation({ model: 'Gemini 4 Neon (High)', effort: 'high' }, desired), true);
  assert.equal(matchesObservation({ model: 'Gemini 4 Neon (Low)', effort: 'low' }, desired), false);
  assert.equal(matchesObservation({ model: 'Gemini 4 Neon' }, desired), null);
  assert.equal(matchesObservation(null, desired), null);
  assert.equal(matchesObservation(null, { model: null, effort: null }), undefined);
});

test('Orchestrator labels identify their corresponding unqualified model IDs', () => {
  for (const [model, id] of [
    ['Orchestrator (Neon)', 'gemini-pro-orchestrator-neon'],
    ['Orchestrator (Carbon)', 'gemini-pro-orchestrator'],
    ['Orchestrator (Argon)', 'gemini-pro-orchestrator-argon'],
  ]) {
    assert.equal(matchesObservation({ model }, { model: id, effort: 'not_applicable' }), true);
  }
  assert.equal(matchesObservation({ model: 'Orchestrator (Argon)' },
    { model: 'gemini-pro-orchestrator-neon', effort: 'not_applicable' }), false);
});
