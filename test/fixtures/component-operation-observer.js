import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

if (path.basename(process.argv[1] ?? '') === 'component-operation-worker.js') {
  const initialParent = process.ppid;
  const stop = performance.now() + 2_000;
  while (process.ppid === initialParent && performance.now() < stop) {
    await sleep(25);
  }
  const identityKeys = ['ZYLOS_COMPONENT', 'ZYLOS_SESSION_GROUP', 'ZYLOS_RUN_ID', 'ZYLOS_SYSTEM_SEND'];
  fs.writeFileSync(path.join(process.env.ZYLOS_DIR, 'worker-observation.json'), JSON.stringify({
    pid: process.pid, parent: process.ppid, root: process.env.ZYLOS_DIR, args: process.argv.slice(2),
    identityKeys: identityKeys.filter(key => Object.hasOwn(process.env, key)),
  }));
}
