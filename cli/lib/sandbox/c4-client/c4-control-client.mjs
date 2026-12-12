import { callHost } from './c4-client.mjs';

// The sandbox gateway queues notices at priority 3. In native single-session mode,
// origin and any group in the caller's namespace route to Origin. In multi-session
// mode, the target must be an existing, unhosted group owned by the caller.
// The caller chooses acknowledgment with --no-ack-suffix or --ack-deadline.
const MAX_ACK_DEADLINE = 3600;
const VALUES = new Set(['--content', '--priority', '--group', '--ack-deadline']);
const FLAGS = new Set(['--no-ack-suffix', '--json']);
const HOST_ONLY = new Set([
  '--available-in', '--target-run', '--expected-runtime', '--expected-session',
  '--block-queue-until-idle', '--require-idle', '--bypass-state',
]);

export const USAGE = [
  'Usage: c4-control.js enqueue --content "<text>" --group <target> [--no-ack-suffix] [--ack-deadline <seconds>] [--priority <n>] [--json]',
  '  Native single-session mode: origin or any group in your namespace routes to Origin, even if the group does not exist.',
  '  Multi-session mode: use an existing, unhosted group in your namespace.',
  '  Without --no-ack-suffix the agent acknowledges the control, which needs --ack-deadline (1-' + MAX_ACK_DEADLINE + ' seconds).',
  '  --priority is accepted and ignored: sandbox controls always use priority 3.',
  '  get, ack, expire and the other host options are not available in a sandbox.',
];

class ControlError extends Error {
  constructor(code, message, persisted = []) {
    super(message);
    this.code = code;
    this.persisted = persisted;
  }
}

const invalid = message => new ControlError('INVALID_ARGS', message);

export function parseControlArgs(argv) {
  const [command, ...args] = argv;
  if (command !== 'enqueue') {
    throw invalid(['get', 'ack', 'expire'].includes(command)
      ? `${command} is not available in a component sandbox`
      : `unknown command: ${command}`);
  }
  const seen = new Map();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (HOST_ONLY.has(flag)) throw invalid(`${flag} is not available in a component sandbox`);
    if (seen.has(flag) || (!VALUES.has(flag) && !FLAGS.has(flag))) throw invalid(`invalid or duplicate option: ${flag}`);
    if (!VALUES.has(flag)) {
      seen.set(flag, true);
      continue;
    }
    const value = args[++i];
    if (!value || value.startsWith('--')) throw invalid(`missing value for ${flag}`);
    seen.set(flag, value);
  }
  const content = seen.get('--content');
  if (!content) throw invalid('--content is required');
  const priority = seen.get('--priority');
  if (priority !== undefined && (!Number.isInteger(Number(priority)) || Number(priority) < 0)) {
    throw invalid('--priority must be an integer >= 0');
  }
  const deadline = seen.get('--ack-deadline');
  const ackDeadline = deadline === undefined ? null : Number(deadline);
  if (ackDeadline !== null && (!Number.isInteger(ackDeadline) || ackDeadline <= 0)) {
    throw invalid('--ack-deadline must be a positive integer (seconds)');
  }
  if (ackDeadline > MAX_ACK_DEADLINE) {
    throw invalid(`--ack-deadline is limited to ${MAX_ACK_DEADLINE} seconds in a component sandbox`);
  }
  const group = seen.get('--group');
  if (!group) throw invalid('--group is required in a component sandbox');
  return {
    group, content,
    ...(seen.has('--no-ack-suffix') ? { noAckSuffix: true } : {}),
    ...(ackDeadline === null ? {} : { ackDeadline }),
  };
}

function hostFailure(response) {
  if (response.status === 200) {
    const code = /\[C4\] ([A-Z_]+)/.exec(response.stderr ?? '')?.[1] ?? 'SANDBOX_RPC_FAILED';
    return new ControlError(code, 'sandbox host could not enqueue the control', null);
  }
  const code = response.code ?? 'SANDBOX_RPC_FAILED';
  return new ControlError(code, `sandbox host request failed (${response.status} ${code})`,
    response.status < 500 ? [] : null);
}

export async function runControl(argv, {
  call = callHost, stdout = text => process.stdout.write(text), stderr = text => process.stderr.write(text),
} = {}) {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    stderr(USAGE.join('\n') + '\n');
    return argv.length === 0 ? 1 : 0;
  }
  const json = argv.slice(1).includes('--json');
  try {
    const response = await call('control', { action: 'enqueue', ...parseControlArgs(argv) });
    if (response.status !== 200 || response.exitCode !== 0) throw hostFailure(response);
    let id;
    try { ({ id } = JSON.parse(response.stdout)); } catch { /* checked below */ }
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new ControlError('SANDBOX_RPC_FAILED', 'sandbox host returned no control id', null);
    }
    stdout(json ? JSON.stringify({ ok: true, data: { id } }) + '\n' : `OK: enqueued control ${id}\n`);
    return 0;
  } catch (error) {
    if (!(error instanceof ControlError)) throw error;
    if (json) {
      stdout(JSON.stringify({ ok: false, error: { code: error.code, message: error.message, persisted: error.persisted } }) + '\n');
    } else {
      stderr(`Error [${error.code}]: ${error.message}\n`);
    }
    return 1;
  }
}
