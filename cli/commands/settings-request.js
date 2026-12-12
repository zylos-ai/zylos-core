import { toolPath } from '../../skills/comm-bridge/scripts/tool-paths.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ZYLOS_DIR } from '../lib/config.js';
import { createInstanceTimezone } from '../../skills/dashboard/src/lib/instance-timezone.js';
import { createSettingsRequests, validRequestId } from '../../skills/dashboard/src/lib/settings-requests.js';

const execute = promisify(execFile);
const help = 'Usage: zylos settings-request list | approve <requestId> | decline <requestId>';

export async function settingsRequestCommand(args, { zylosDir = ZYLOS_DIR } = {}) {
  const [command, id, ...extra] = args;
  if (command === undefined || ['--help', '-h'].includes(command)) {
    console.log(help);
    return;
  }
  const decision = command === 'approve' || command === 'decline';
  if (extra.length || (decision ? !validRequestId(id) : command !== 'list' || id !== undefined)) {
    console.error(help);
    process.exitCode = 1;
    return;
  }
  const timezone = createInstanceTimezone({ zylosDir, readPm2: async () => {
    const { stdout } = await execute(toolPath('pm2'), ['jlist'], { timeout: 5000 });
    return { processes: JSON.parse(stdout) };
  } });
  const requests = createSettingsRequests({ zylosDir, timezone });
  try {
    const result = decision ? await requests.decide(id, command) : await requests.list();
    console.log(JSON.stringify(result, null, 2));
    if (result.error === 'RESTART_INCOMPLETE') {
      console.error('The time zone was saved. Restart the scheduler, activity monitor and message dispatcher if they have not picked up the change.');
    }
    if (result.status === 'failed') process.exitCode = 1;
  } catch (error) {
    console.error(error.code || 'SETTINGS_REQUEST_FAILED');
    process.exitCode = 1;
  }
}
