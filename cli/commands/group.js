import { assertNoUpgrade, upgradeErrorDetails } from '../lib/upgrade-block.js';
import { findRuntime } from '../lib/runtime/index.js';
import { parseSessionGroup } from '../../skills/comm-bridge/scripts/c4-session-group.js';

const usage = 'Usage: zylos group <runtime|model|credential> <get|set|reset> [options] [--yes for set/reset] | zylos group overrides [--group <group>]... | zylos group overrides [--match <text>] [--after <group>] | zylos group delete <group> [--yes] [--interrupt (include on every retry)] [--operation-id <id>] | zylos group start --group <group> [--runtime <runtime>] [--model <model> --effort <effort>] [--credential <id>] [--evict-exempt] [--ttl-exempt] [--timeout <seconds>] | zylos group stop --group <group> [--interrupt] [--timeout <seconds>] | zylos group evict-exempt clear --group <group> | zylos group ttl-exempt clear --group <group>';

export async function groupCommand(args, { run, io = process, runtimeFor = findRuntime, prepareCli } = {}) {
  const [kind, ...flags] = args;
  if (kind === 'delete') {
    const { runGroupDeletionCli } = await import('../lib/group-delete-cli.js');
    process.exitCode = await runGroupDeletionCli(['--group', flags[0] ?? '', ...flags.slice(1)], { io });
    return process.exitCode;
  }
  if (kind === 'start') {
    const { runGroupStartCli } = await import('../lib/group-start-cli.js');
    process.exitCode = await runGroupStartCli(flags, { io });
    return process.exitCode;
  }
  if (kind === 'stop') {
    const { runGroupStopCli } = await import('../lib/group-stop-cli.js');
    process.exitCode = await runGroupStopCli(flags, { io });
    return process.exitCode;
  }
  if (kind === 'evict-exempt') {
    const { runGroupEvictExemptCli } = await import('../lib/group-evict-exempt-cli.js');
    process.exitCode = await runGroupEvictExemptCli(flags, { io });
    return process.exitCode;
  }
  if (kind === 'ttl-exempt') {
    const { runGroupTtlExemptCli } = await import('../lib/group-ttl-exempt-cli.js');
    process.exitCode = await runGroupTtlExemptCli(flags, { io });
    return process.exitCode;
  }
  if (kind === 'overrides') {
    let json = false;
    const groups = [], options = {};
    let invalid = false;
    for (let i = 0; i < flags.length; i++) {
      const flag = flags[i];
      if (flag === '--json') { if (json) invalid = true; json = true; continue; }
      if (!['--group', '--match', '--after'].includes(flag)) { invalid = true; continue; }
      const value = flags[++i];
      if (value === undefined) { invalid = true; break; }
      if (flag === '--group') groups.push(value);
      else if (Object.hasOwn(options, flag.slice(2))) invalid = true;
      else options[flag.slice(2)] = value;
    }
    if (groups.length > 500 || groups.some(group => !parseSessionGroup(group)) ||
        (groups.length && Object.keys(options).length)) invalid = true;
    if (options.match !== undefined) {
      options.match = options.match.trim();
      if (!options.match || options.match.length > 64) invalid = true;
    }
    if (options.after !== undefined && !options.after.trim()) invalid = true;
    if (invalid) {
      const result = { ok: false, error: { code: 'INVALID_ARGUMENT', message: usage, persisted: [] } };
      (json ? io.stdout : io.stderr).write(json ? `${JSON.stringify(result)}\n` : `Error [${result.error.code}]: ${result.error.message}\n`);
      process.exitCode = 1;
      return 1;
    }
    try {
      const { listOverrides } = await import('../../skills/comm-bridge/scripts/c4-config-handler.js');
      const store = await import('../../skills/comm-bridge/scripts/c4-db.js');
      const data = listOverrides({ store, groups, ...options });
      io.stdout.write(json ? `${JSON.stringify({ ok: true, data })}\n` : `OK: ${JSON.stringify(data)}\n`);
      process.exitCode = 0;
      return 0;
    } catch (error) {
      const result = { ok: false, error: { code: error.code ?? 'INTERNAL_ERROR', message: error.message } };
      (json ? io.stdout : io.stderr).write(json ? `${JSON.stringify(result)}\n` : `Error [${result.error.code}]: ${error.message}\n`);
      process.exitCode = 1;
      return 1;
    }
  }
  if (!['runtime', 'model', 'credential'].includes(kind)) {
    const result = { ok: false, error: { code: 'INVALID_ARGUMENT', message: usage, persisted: [] } };
    if (args.includes('--json')) console.log(JSON.stringify(result));
    else console.error(`Error [${result.error.code}]: ${result.error.message}`);
    process.exitCode = 1;
    return;
  }
  if (kind === 'runtime' && flags[0] === 'set') {
    const { parseConfigArgs } = await import('../../skills/comm-bridge/scripts/c4-config-handler.js');
    let request;
    try { ({ request } = parseConfigArgs(kind, flags)); }
    catch { /* Let runConfigCli report the original argument error. */ }
    if (request) {
      try { assertNoUpgrade(); }
      catch (error) {
        const failure = { code: error.code, message: error.message, persisted: [], ...upgradeErrorDetails(error) };
        if (flags.includes('--json')) io.stdout.write(`${JSON.stringify({ ok: false, error: failure })}\n`);
        else io.stderr.write(`Error [${failure.code}]: ${failure.message}\n`);
        process.exitCode = 1;
        return 1;
      }
    }
    const rt = request && await runtimeFor(request.runtime);
    if (rt) {
      const { installCliOnUse } = await import('./init.js');
      const result = await installCliOnUse(rt, { prepare: prepareCli });
      if (result.attempted && !result.ok) {
        const failure = { code: 'RUNTIME_NOT_INSTALLED', message: result.message, persisted: [] };
        if (flags.includes('--json')) io.stdout.write(`${JSON.stringify({ ok: false, error: failure })}\n`);
        else io.stderr.write(`Error [${failure.code}]: ${failure.message}\n`);
        process.exitCode = 1;
        return 1;
      }
      for (const { message } of result.notices ?? []) {
        io.stderr.write(`Warning [RUNTIME_CLI_INSTALL_NOTICE]: ${message}\n`);
      }
    }
  }
  if (run === undefined) run = (await import('../../skills/comm-bridge/scripts/c4-config-handler.js')).runConfigCli;
  let exitCode;
  if (flags.includes('--json')) exitCode = await run(kind, flags, io);
  else {
    let output = '';
    exitCode = await run(kind, [...flags, '--json'], { stderr: io.stderr, stdout: { write: text => { output += text; } } });
    const result = JSON.parse(output);
    if (!result.ok) io.stderr.write(`Error [${result.error.code}]: ${result.error.message}\n`);
    else {
      const data = result.data;
      io.stdout.write(`OK: ${JSON.stringify(data)}\n`);
      if (data.restart?.status === 'not_restarted') io.stderr.write(`Saved, but the immediate switch did not run for ${data.sessionGroup ?? 'the selected group'} (${data.restart.reason}).\n`);
      else if (data.restart?.status === 'unknown') io.stderr.write(`Saved, but the immediate switch could not be verified for ${data.sessionGroup ?? 'the selected group'} (${data.restart.reason}).\n`);
      if (kind !== 'credential' && data.running === null) {
        // In native single, Origin runs and is compared like a multi group.
        if (data.sessionMode !== 'multi' && !(data.sessionMode === 'single' && data.sessionGroup === 'origin')) io.stdout.write('Applies only in multi session mode.\n');
        else if (kind === 'model' && data.runtime !== data.resolved?.runtime) io.stdout.write(`Saved configuration for ${data.runtime}; current group runtime is ${data.resolved?.runtime ?? 'unknown'}.\n`);
      }
    }
  }
  process.exitCode = exitCode;
  return exitCode;
}
