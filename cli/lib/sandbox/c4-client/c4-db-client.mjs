import { callHost } from './c4-client.mjs';

// Sandbox counterpart of skills/comm-bridge/scripts/c4-db.js. A component may look up only its
// own namespace and full session group names, with the same commands and output as on the
// host. The host gateway parses the arguments again with parseDbArgs and refuses any other
// component. Every other c4-db.js command is rejected here before any host request is made.
export const USAGE = [
  'Usage: c4-db.js namespace get|ensure <own component> [--json]',
  '       c4-db.js session-group <own component> [--session-group <local group>] [--json]',
  '  Component sandbox client: only these lookups are available, for the component itself.',
  '  Other c4-db.js commands are not available in a sandbox.',
];

class DbError extends Error {
  constructor(code, message, persisted = []) {
    super(message);
    this.code = code;
    this.persisted = persisted;
  }
}

const invalid = message => new DbError('INVALID_ARGS', message);

// Accepts exactly the host grammar of the allowed commands; option errors read as on the host.
export function parseDbArgs(argv) {
  const [command, ...rest] = argv;
  let action = null;
  if (command === 'namespace') {
    action = rest.shift();
    if (action === 'register') throw invalid('namespace register is not available in a component sandbox');
    if (action !== 'get' && action !== 'ensure') throw invalid('namespace get|ensure <component>');
  } else if (command !== 'session-group') {
    throw invalid(`${command} is not available in a component sandbox`);
  }
  const positional = [];
  let json = false;
  let sessionGroup;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--json') {
      if (json) throw invalid('Duplicate option --json');
      json = true;
    } else if (arg === '--session-group' && command === 'session-group') {
      if (sessionGroup !== undefined) throw invalid('Duplicate option --session-group');
      if (rest[i + 1] === undefined || rest[i + 1].startsWith('--')) throw invalid('Missing value for --session-group');
      sessionGroup = rest[++i];
    } else if (arg.startsWith('--')) {
      throw invalid(`Unknown option ${arg}`);
    } else positional.push(arg);
  }
  if (positional.length !== 1) {
    throw invalid(command === 'namespace' ? 'namespace get|ensure <component>' : 'session-group requires a component');
  }
  return { command, action, component: positional[0], sessionGroup, json };
}

// The canonical host argv for a parsed request; the host worker runs only this.
export function dbArgs({ command, action, component, sessionGroup, json }) {
  return [command, ...(action ? [action] : []), component,
    ...(sessionGroup === undefined ? [] : ['--session-group', sessionGroup]), ...(json ? ['--json'] : [])];
}

function hostFailure(response) {
  const code = response.code ?? 'SANDBOX_RPC_FAILED';
  return new DbError(code, `sandbox host request failed (${response.status} ${code})`,
    response.status < 500 ? [] : null);
}

export async function runDb(argv, {
  call = callHost, stdout = text => process.stdout.write(text), stderr = text => process.stderr.write(text),
} = {}) {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    stdout(USAGE.join('\n') + '\n');
    return 0;
  }
  const json = argv.includes('--json');
  try {
    const request = parseDbArgs(argv);
    const response = await call('db', { args: dbArgs(request) });
    if (response.status !== 200) throw hostFailure(response);
    // The host CLI ran; replay its output and exit code unchanged.
    if (response.stdout) stdout(response.stdout);
    if (response.stderr) stderr(response.stderr);
    return response.exitCode ?? 1;
  } catch (error) {
    if (!(error instanceof DbError)) throw error;
    const detail = { code: error.code, message: error.message, persisted: error.persisted };
    if (json) stdout(JSON.stringify({ ok: false, error: detail }) + '\n');
    else stderr(`Error [${detail.code}]: ${detail.message}\n`);
    return 1;
  }
}
