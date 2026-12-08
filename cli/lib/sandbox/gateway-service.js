import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'dotenv';
import { ZYLOS_DIR } from '../config.js';
import { parseUpstreamProxy } from './egress.js';
import { startSandboxGateway } from './host-gateway.js';
import { dashboardBackend } from './gateway-backends.js';

import { c4HostRoutes } from './c4-host-routes.js';
import { componentOwnsGroup } from './c4-group-scope.js';

try {
  const settings = await readFile(path.join(ZYLOS_DIR, '.env'), 'utf8').then(parse).catch(error => {
    if (error.code === 'ENOENT') return {};
    throw error;
  });
  const gateway = await startSandboxGateway({
    root: ZYLOS_DIR,
    proxy: parseUpstreamProxy(settings.PROXY ?? process.env.PROXY),
    dashboard: dashboardBackend(ZYLOS_DIR),
    hostRoutes: c4HostRoutes(ZYLOS_DIR),
    ownsGroup: componentOwnsGroup,
  });
  const stop = async () => {
    try { await gateway.close(); }
    catch { process.exitCode = 1; }
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
} catch (error) {
  // A configured proxy URL may contain credentials.
  console.error('Sandbox gateway startup failed' + (error.code ? ' (' + error.code + ')' : ''));
  process.exitCode = 1;
}
