import assert from 'node:assert/strict';
import test from 'node:test';
import { uninstallInstruction } from '../instructions.js';

// Protects component data: the instruction handed to Origin asks for `--purge` only when the owner asked to purge and
// typed exactly the component name; every instruction forbids `--force`.
test('uninstall instruction purges only with the typed component name and never allows --force', () => {
  const components = { pages: { version: '0.19.0' } };
  const cases = [
    [{ purge: true, confirmName: 'pages' }, true],
    [{}, false],
    [{ purge: false, confirmName: 'pages' }, false],
    [{ purge: true, confirmName: 'Pages' }, false],
    [{ purge: true, confirmName: 'pages ' }, false],
    [{ purge: true }, false],
    [{ purge: 'true', confirmName: 'pages' }, false],
  ];
  for (const [choice, purges] of cases) {
    const text = uninstallInstruction(components, 'pages', choice);
    const label = JSON.stringify(choice);
    assert.equal(/--yes --purge/.test(text), purges, label);
    assert.equal(text.includes('without `--purge`'), !purges, label);
    assert.ok(text.includes('Never use `--force`; if another component depends on it, stop and report.'), label);
  }
});
