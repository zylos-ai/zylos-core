import fs from 'node:fs';
import path from 'node:path';
import { RestartRequestStore } from '../../skills/activity-monitor/scripts/restart-request-store.js';

export function upgradeRestartState(root, { corrupt = false } = {}) {
  const file = path.join(root, 'activity-monitor/restart-requests.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (corrupt) fs.writeFileSync(file, '{broken');
  else new RestartRequestStore({ file }).write([
    { requestId: 'upgrade-fixture', reason: 'upgrade', acceptedAt: 1, runIds: ['run-a', 'run-b'] },
  ]);
  return () => fs.unlinkSync(file);
}
