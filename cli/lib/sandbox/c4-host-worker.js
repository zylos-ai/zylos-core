import * as database from '../../../skills/comm-bridge/scripts/c4-db.js';
import { SKILLS_DIR } from '../../../skills/comm-bridge/scripts/c4-config.js';
import { main as receive } from '../../../skills/comm-bridge/scripts/c4-receive.js';
import { sendExternal } from '../../../skills/comm-bridge/scripts/c4-send-external.js';
import { queryComponentSessionGroup } from '../../../skills/comm-bridge/scripts/c4-component-session-group.js';
import { ZYLOS_DIR } from '../config.js';
import { controlGrant, resolveControlTarget } from './c4-group-scope.js';
import { allows, loadPolicy } from './policy.js';

const [action, component] = process.argv.slice(2);
try {
  process.stdin.setEncoding('utf8');
  let body = '';
  for await (const chunk of process.stdin) body += chunk;
  const input = JSON.parse(body);
  if (action === 'receive') {
    // Use the component's routing script as the authority for its endpoint.
    if (input.endpoint !== null) {
      const { groupName } = queryComponentSessionGroup({ component, endpoint: input.endpoint });
      if (groupName !== null) input.args.push('--session-group', groupName);
    }
    await receive(input.args);
  } else if (action === 'send') {
    await sendExternal({ channel: component, endpoint: input.endpoint }, input.message, { api: database, skillsDir: SKILLS_DIR });
    console.log('[C4] Message sent via ' + component);
  } else if (action === 'control') {
    const profile = await loadPolicy(ZYLOS_DIR, component);
    const target = await resolveControlTarget(component, input.group);
    if (!target || !allows(profile, controlGrant(target))) throw new Error('Control group is unavailable');
    const createdAt = Math.floor(Date.now() / 1000);
    const record = database.insertControl(input.content, {
      sessionGroup: target.sessionGroup, priority: 3, appendAckSuffix: input.noAckSuffix !== true,
      ackDeadlineAt: input.ackDeadline ? createdAt + input.ackDeadline : null, createdAt,
    });
    console.log(JSON.stringify({ ok: true, id: record.id }));
  } else if (action === 'db') {
    // The gateway passes only an own-component lookup; the host CLI prints its usual output.
    const { runCli } = await import('../../../skills/comm-bridge/scripts/c4-public-cli.js');
    runCli('database', input.args);
  }
} catch (error) {
  console.error('[C4] ' + (error.code ?? 'SANDBOX_RPC_FAILED'));
  process.exitCode = 1;
} finally { database.close(); }
