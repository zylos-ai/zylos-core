import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchesObservation } from '../observation.js';

test('status line evidence compares model variants and distinguishes missing evidence from a mismatch', () => {
  const desired = { model: 'gemini-4-neon', effort: 'high' };
  assert.equal(matchesObservation({ model: 'Gemini 4 Neon (High)', effort: 'high' }, desired), true);
  assert.equal(matchesObservation({ model: 'Gemini 4 Neon (Low)', effort: 'low' }, desired), false);
  assert.equal(matchesObservation({ model: 'Gemini 4 Neon' }, desired), null);
  assert.equal(matchesObservation(null, desired), null);
  assert.equal(matchesObservation({ model: 'Gemini Pro Orchestrator' },
    { model: 'gemini-pro-orchestrator', effort: 'not_applicable' }), true);
});
