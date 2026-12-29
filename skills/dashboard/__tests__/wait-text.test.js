import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { waitText } from '../public/js/wb/view-mode.js';

const t = key => key;
const strings = lang => JSON.parse(fs.readFileSync(new URL(`../public/i18n/wb.${lang}.json`, import.meta.url), 'utf8'));

test('a start refused for an unavailable engine credential points to the credential; other failures keep the generic text', () => {
  const failed = reasonCode => ({ kind: 'start_failed', count30m: 1, lastAt: '2026-01-01T00:00:00.000Z', reasonCode });
  assert.equal(waitText(failed('CREDENTIAL_UNAVAILABLE'), 'plain', t), 'wb.wait.start_failed_credential');
  for (const other of ['LAUNCH_FAILED', 'ready_timeout', 'CREDENTIAL_NOT_FOUND', null, undefined]) {
    assert.equal(waitText(failed(other), 'plain', t), 'wb.wait.start_failed', `reason ${other}`);
  }
  // Only a start failure carries this hint, whatever else names the code.
  assert.equal(waitText({ kind: 'unknown', reasonCode: 'CREDENTIAL_UNAVAILABLE' }, 'plain', t), 'wb.wait.unknown');
  // The technical view still shows the code itself.
  assert.equal(waitText(failed('CREDENTIAL_UNAVAILABLE'), 'technical', t), 'start_failed · CREDENTIAL_UNAVAILABLE');
});

test('the hint names the settings menu as the page labels it, in both languages', () => {
  for (const lang of ['zh', 'en']) {
    const text = strings(lang);
    const hint = text['wb.wait.start_failed_credential'];
    assert.equal(typeof hint, 'string', lang);
    assert.ok(hint.includes(`${text['wb.settings']} → ${text['wb.settings.section.defaults']}`), `${lang}: ${hint}`);
    assert.notEqual(hint, text['wb.wait.start_failed'], lang);
  }
});
