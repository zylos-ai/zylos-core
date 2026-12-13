import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionHostRoutes, SESSION_HOST_PATH } from '../session-host-routes.js';
import { createDisplayNames } from '../workbench/display-names.js';

test('the session host list returns each display name from its session group', async () => {
  const relationship = {
    source_group: 'telegram:source',
    target_group: 'dashboard:target',
    attached_by: 'openmax:initiator',
    attached_at: 1760000000,
  };
  const savedNames = new Map([
    [relationship.source_group, { display_name: 'Source conversation' }],
    [relationship.target_group, { display_name: 'Target conversation' }],
    [relationship.attached_by, { display_name: 'Initiating conversation' }],
  ]);
  const displayNames = createDisplayNames({
    store: { getGroupDisplayName: group => savedNames.get(group) },
    zylosDir: '/unused',
  });
  const handle = createSessionHostRoutes({
    auth: { resolveAuthContext: () => ({ scope: 'admin' }) },
    displayNames,
    loadStore: async () => ({
      listSessionHostsPage: () => ({ items: [relationship], more: false, allowlist: [] }),
    }),
  });

  async function readItem() {
    let body;
    const response = {
      apiPath: SESSION_HOST_PATH,
      writeHead: status => assert.equal(status, 200),
      end: json => { body = JSON.parse(json); },
    };
    const url = new URL(SESSION_HOST_PATH, 'http://localhost');
    assert.equal(await handle({ method: 'GET' }, response, url), true);
    return body.items[0];
  }

  const named = await readItem();
  assert.equal(named.source_group, relationship.source_group);
  assert.equal(named.target_group, relationship.target_group);
  assert.equal(named.attached_by, relationship.attached_by);
  assert.equal(named.source_display_name, 'Source conversation');
  assert.equal(named.target_display_name, 'Target conversation');
  assert.equal(named.attached_by_display_name, 'Initiating conversation');

  savedNames.delete(relationship.source_group);
  assert.deepEqual(await readItem(), { ...named, source_display_name: null });

  savedNames.delete(relationship.attached_by);
  const withoutInitiatorName = await readItem();
  assert.equal(withoutInitiatorName.attached_by_display_name, null);
  assert.equal(withoutInitiatorName.attached_by, relationship.attached_by);
});
