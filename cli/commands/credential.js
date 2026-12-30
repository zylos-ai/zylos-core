import fs from 'node:fs';
import { promptSecret } from '../lib/prompts.js';
import { addCredential, listCredentials, removeCredential, replaceCredential, setDefaultCredential } from '../lib/credentials/api.js';

const usage = 'Usage: zylos credential <add|list|remove|default> [runtime] [options]';

function parse(args) {
  const [action, ...rest] = args;
  const fields = {
    add: { '--name': 'name', '--kind': 'kind', '--base-url': 'baseUrl', '--replace': 'id', '--yes': 'confirmed' },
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
    if (field === 'confirmed') input.confirmed = true;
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
    if (input.id) {
      if (['baseUrl', 'name', 'kind'].some(field => Object.hasOwn(input, field))) return null;
    } else if (!input.name || !input.kind || input.confirmed) return null;
  }
  return { action, input: { ...input, runtime } };
}

function quotaText(quota) {
  const windows = [
    ['5h', quota?.fiveHour], ['7d', quota?.sevenDay],
  ].flatMap(([label, window]) => window ? [label + ' ' + window.usedPercent + '%'] : []);
  if (windows.length) return windows.join(' · ');
  const pools = quota?.pools?.filter(pool => pool.fiveHour || pool.sevenDay);
  return pools?.length ? pools.map(pool => pool.label + ': ' + quotaText(pool)).join(' | ') : 'unknown';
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
    io.stderr.write(`Error [${result.error.code}]: ${result.error.message}\n`);
    if (result.error.code === 'CONFIRMATION_REQUIRED') {
      if (result.error.affected?.length) io.stderr.write(JSON.stringify(result.error.affected) + '\n');
      io.stderr.write('Repeat with --yes to confirm the change and session restarts.\n');
    }
  }
  return result.ok ? 0 : 1;
}
