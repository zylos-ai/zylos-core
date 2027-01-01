import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promptSecret } from '../lib/prompts.js';
import { addCredential, listCredentials, removeCredential, replaceCredential, setDefaultCredential, startLogin, submitLoginCode, loginStatus, cancelLogin } from '../lib/credentials/api.js';

const usage = 'Usage: zylos credential <add|list|remove|default> [runtime] [options]';

function parse(args) {
  const [action, ...rest] = args;
  const fields = {
    add: { '--name': 'name', '--kind': 'kind', '--base-url': 'baseUrl', '--replace': 'id', '--yes': 'confirmed', '--login': 'login' },
    list: {},
    remove: {},
    default: { '--yes': 'confirmed' },
  };
  if (!Object.hasOwn(fields, action)) return null;
  const positionals = [];
  const input = {};
  let json = false;
  for (let index = 0; index < rest.length; index++) {
    const argument = rest[index];
    if (!argument.startsWith('-')) {
      positionals.push(argument);
      continue;
    }
    if (argument === '--json' && !json) {
      json = true;
      continue;
    }
    const field = Object.hasOwn(fields[action], argument) ? fields[action][argument] : undefined;
    if (!field || Object.hasOwn(input, field)) return null;
    if (field === 'confirmed' || field === 'login') input[field] = true;
    else {
      const value = rest[++index];
      if (!value || value.startsWith('--')) return null;
      input[field] = value;
    }
  }
  const [runtime, id] = positionals;
  if (positionals.length > 2 || (!runtime && action !== 'list')) return null;
  if (action === 'remove' || action === 'default') {
    if (!id) return null;
    input.id = id;
  } else if (id !== undefined) return null;
  if (action === 'add') {
    if (input.login && input.kind !== undefined && input.kind !== 'login') return null;
    const login = input.login || input.kind === 'login';
    if (login) {
      if (Object.hasOwn(input, 'baseUrl') || (input.id ? input.name !== undefined : !input.name || input.confirmed)) return null;
      return { action, input: { runtime, name: input.name, replaceId: input.id, confirmed: input.confirmed, login } };
    }
    if (input.id) {
      if (['baseUrl', 'name', 'kind'].some(field => Object.hasOwn(input, field))) return null;
    } else if (!input.name || !input.kind || input.confirmed) return null;
  }
  return { action, input: { ...input, runtime } };
}

function quotaText(quota) {
  if (Array.isArray(quota?.pools)) {
    const pools = quota.pools.filter(pool => pool.fiveHour || pool.sevenDay);
    return pools.length ? pools.map(pool => pool.label + ': ' + quotaText(pool)).join(' | ') : 'unknown';
  }
  const windows = [
    ['5h', quota?.fiveHour], ['7d', quota?.sevenDay],
  ].flatMap(([label, window]) => window ? [label + ' ' + Math.round(window.usedPercent) + '%'] : []);
  return windows.length ? windows.join(' · ') : 'unknown';
}

async function loginCommand(input, io) {
  const abort = new AbortController();
  let loginId;
  let reader;
  let cancellation;
  const interrupt = () => {
    abort.abort();
    reader?.close();
    if (loginId) cancellation ??= cancelLogin({ loginId });
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const expired = { ok: false, error: { code: 'LOGIN_EXPIRED', message: 'Credential login expired' } };
  const failed = { ok: false, error: { code: 'LOGIN_FAILED', message: 'Credential login failed' } };
  try {
    const start = await startLogin(input);
    loginId = start.data?.loginId;
    if (abort.signal.aborted) return { ...failed, interrupted: true };
    if (!start.ok) return start;
    const { url, userCode, needsCode, expiresAt } = start.data;
    io.stderr.write(`Open ${url} (expires in ${Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000))} seconds).\n`);
    if (userCode) {
      const hint = start.data.userCodeHint?.en;
      io.stderr.write(`${hint ? hint + ' ' : ''}Device code ${userCode}\n`);
    }
    if (needsCode) {
      if (io.stdin.isTTY) io.stderr.write('Authorization code: ');
      reader = createInterface({ input: io.stdin, terminal: false });
      let timer;
      const code = await Promise.race([
        reader[Symbol.asyncIterator]().next().then(line => line.value),
        new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, expiresAt - Date.now())); }),
      ]).finally(() => { clearTimeout(timer); reader.close(); });
      if (abort.signal.aborted) return { ...failed, interrupted: true };
      if (Date.now() >= expiresAt) return expired;
      if (code === undefined) return failed;
      const submitted = await submitLoginCode({ loginId, code });
      if (!submitted.ok) return submitted;
    }
    while (!abort.signal.aborted) {
      const status = await loginStatus({ loginId });
      if (!status.ok) return status;
      const { state, credentialId, restart, error } = status.data;
      if (state === 'succeeded') return { ok: true, data: { id: credentialId, ...(restart && { restart }) } };
      if (state === 'expired') return expired;
      if (state === 'cancelled') return failed;
      if (state === 'failed') return { ok: false, error: { code: error.code, message: failed.error.message } };
      await delay(2000, undefined, { signal: abort.signal });
    }
  } catch {
    if (!abort.signal.aborted) return failed;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    if (loginId) await (cancellation ?? cancelLogin({ loginId }));
  }
  return { ...failed, interrupted: true };
}

export async function credentialCommand(args, { io = process, secretInput } = {}) {
  const json = args.includes('--json');
  const parsed = parse(args);
  let result;
  if (!parsed) result = { ok: false, error: { code: 'INVALID_ARGUMENT', message: usage } };
  else {
    const { action, input } = parsed;
    if (action === 'list') result = await listCredentials(input);
    else if (action === 'remove') result = await removeCredential(input);
    else if (action === 'default') result = await setDefaultCredential(input);
    else if (input.login) result = await loginCommand(input, io);
    else {
      try {
        input.secret = secretInput ? await secretInput()
          : io.stdin.isTTY ? await promptSecret('Credential: ', { output: io.stderr, mask: false })
          : fs.readFileSync(io.stdin.fd, 'utf8').replace(/\r?\n$/, '');
      } catch {
        result = { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'Cannot read credential from stdin' } };
      }
      if (!result) result = await (input.id ? replaceCredential(input) : addCredential(input));
    }
  }
  const interrupted = result.interrupted === true;
  if (interrupted) delete result.interrupted;
  if (json) io.stdout.write(JSON.stringify(result) + '\n');
  else if (result.ok && parsed.action === 'list') {
    io.stdout.write('Runtime\tID\tName\tKind\tDefault\tHealth\tUsers\tQuota\n');
    for (const item of result.data) {
      const fields = [item.runtime, item.id, item.name, item.kind, item.isDefault ? 'yes' : 'no',
        item.health.state, item.users.count, quotaText(item.quota)];
      io.stdout.write(fields.join('\t') + '\n');
    }
  }
  else if (result.ok) io.stdout.write(JSON.stringify(result.data) + '\n');
  else {
    const { code, reason, uncertain } = result.error;
    let message = result.error.message;
    if (code === 'CREDENTIAL_VERIFY_FAILED' && !parsed?.input.login) {
      const unchecked = uncertain === true || ['network', 'timeout', 'verify_error'].includes(reason);
      message = unchecked ? 'Could not verify the key right now. Try again later.' : 'The service rejected the key. Check the key and try again.';
    }
    io.stderr.write(`Error [${code}]: ${message}\n`);
    if (result.error.code === 'CONFIRMATION_REQUIRED') {
      if (result.error.affected?.length) io.stderr.write(JSON.stringify(result.error.affected) + '\n');
      io.stderr.write('Repeat with --yes to confirm the change and session restarts.\n');
    }
  }
  return interrupted ? 130 : result.ok ? 0 : 1;
}
