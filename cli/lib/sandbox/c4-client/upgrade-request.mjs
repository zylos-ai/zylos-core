import { callHostRoute } from './c4-client.mjs';
import { runUpgradeRequest } from './upgrade-request-cli.js';

process.exitCode = await runUpgradeRequest(process.argv.slice(2), async () => {
  const response = await callHostRoute('/component/upgrade-request', {});
  if (response.status !== 202 || response.ok !== true) {
    throw Object.assign(new Error('Sandbox upgrade request failed'), { code: response.code });
  }
  return response;
});
