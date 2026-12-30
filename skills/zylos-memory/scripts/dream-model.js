import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadCoreModule } from '../../activity-monitor/scripts/core-modules.js';
import { removeOwnedTree } from '../../comm-bridge/scripts/remove-owned-tree.js';

const TIMEOUTS = { stage1: 10 * 60_000, stage2: 30 * 60_000, tidy: 60 * 60_000, condense: 20 * 60_000, repair: 10 * 60_000, ruleCleanup: 10 * 60_000 };
const OUTPUT_LIMIT = 64 * 1024 * 1024;

function diagnosticReason(reason, env) {
  if (typeof reason !== 'string') return '';
  const secrets = Object.entries(env).filter(([name, value]) => /KEY|TOKEN|SECRET|PASSWORD|AUTH|COOKIE/i.test(name)
    && typeof value === 'string' && value.length >= 8).map(([, value]) => value);
  // Header bundles can appear as individual header values in gateway errors.
  for (const [name, value] of Object.entries(env)) {
    if (!/HEADERS/i.test(name) || typeof value !== 'string') continue;
    for (const line of value.split(/\r?\n/)) {
      const header = /^[^:]+:\s*(.{8,})$/.exec(line)?.[1].trim();
      if (header) secrets.push(header);
    }
  }
  for (const secret of secrets.sort((a, b) => b.length - a.length)) {
    reason = reason.replaceAll(secret, '[redacted]');
  }
  return reason.replace(/\b(?:authorization|(?:set-)?cookie|x-api-key)\s*[:=][^\r\n]*/gi, '[redacted]')
    .replace(/\b(?:sk-[\w-]+|Bearer\s+[\w.+/=-]+)/gi, '[redacted]')
    .replace(/\s+/g, ' ').trim().slice(0, 400);
}

function describeFailure(runtime, error, stdout, stderr, code, env) {
  const description = runtime.dream.describeFailure?.({ stdout, stderr, code }) ?? {};
  const reason = diagnosticReason(description.reason || stderr.trim().split(/\r?\n/).at(-1), env);
  const message = diagnosticReason(error.message, env);
  return Object.assign(new Error(reason ? `${message}: ${reason}`.slice(0, 500) : message), {
    contextOverflow: description.contextOverflow === true,
  });
}

export async function createDreamModel(root, config, { loadCore = loadCoreModule } = {}) {
  const { DEFAULT_RUNTIME, getRuntime } = await loadCore('runtime/index.js');
  const { launchEnvironment, backgroundCredential } = await loadCore('runtime/session-command.js');
  const { dreamSettings } = await loadCore('dream-settings.js');
  const { runModel } = await loadCore('runtime/run-model.js');
  const { recordCallUsage } = await loadCore('model-call-usage.js');
  const runtime = await getRuntime(config.runtime ?? DEFAULT_RUNTIME);
  const { model, effort } = dreamSettings(config, runtime);
  const credential = backgroundCredential(root, runtime);
  const env = launchEnvironment(root, process.env, { runtimeEnv: runtime.launch.env, credential, adapter: runtime });
  const command = runtime.identity.findExecutable(env);
  if (!command) throw new Error('Configured runtime executable is unavailable');

  return async ({ stage, instructions, input, tools = false, page, schema, token, signal, reportToolStats }) => {
    signal?.throwIfAborted();
    const temporaryRoot = fs.realpathSync(os.tmpdir());
    const cwd = fs.mkdtempSync(path.join(temporaryRoot, 'zylos-dream-'));
    const toolStats = tools && path.join(cwd, 'tool-result-bytes');
    try {
      const prepared = await runtime.dream.prepare({
        instructions, input, tools, cwd, schema, root, env, model, effort, signal, credential,
        server: fileURLToPath(new URL('./memory-mcp-server.js', import.meta.url)),
        serverEnv: {
          ZYLOS_MEMORY_DREAM_ROOT: root,
          ZYLOS_MEMORY_DREAM_TOKEN: token ?? '',
          ...(page ? { ZYLOS_MEMORY_DREAM_PAGE: page } : {}),
          ...(toolStats ? { ZYLOS_MEMORY_DREAM_TOOL_STATS: toolStats } : {}),
        },
      });
      if (typeof runtime.credentials?.accountIdentity === 'function') {
        const { checkAccount } = await loadCoreModule('credentials/account.js');
        try {
          await checkAccount(runtime, credential, { cwd, accountContext: prepared.accountContext, signal: signal });
        } catch (error) {
          console.warn(error.code, error.reason, credential?.id);
          throw error;
        }
      }
      const diagnosticEnv = { ...prepared.env, ZYLOS_MEMORY_DREAM_TOKEN: token };
      let stdout;
      try {
        stdout = await runModel(command, prepared, {
          cwd, timeout: TIMEOUTS[stage], signal, outputLimit: OUTPUT_LIMIT, label: 'Dream model', captureFailure: true,
        });
      } catch (error) {
        if (!Object.hasOwn(error, 'exitCode')) throw error;
        throw describeFailure(runtime, error, error.stdout, error.stderrTail, error.exitCode, diagnosticEnv);
      }
      recordCallUsage({ runtime, stdout, caller: 'dream:' + stage, model, env });
      if (prepared.answer) return fs.readFileSync(prepared.answer, 'utf8');
      const decode = runtime.dream.decodeOutput;
      try {
        return typeof decode === 'function' ? decode(stdout) : stdout;
      } catch (error) {
        throw describeFailure(runtime, error, stdout, '', 0, diagnosticEnv);
      }
    } finally {
      if (toolStats && reportToolStats) {
        try {
          const metrics = await readToolStats(toolStats);
          reportToolStats(metrics);
          const inspect = runtime.dream.inspectToolAccess;
          if (typeof inspect === 'function') {
            const access = await inspect({ cwd, toolCalls: metrics.toolCalls });
            if (access) reportToolStats(access);
          }
        }
        catch (error) { console.error(`Dream tool stats unavailable: ${error.code ?? error.message}`); }
      }
      removeOwnedTree(temporaryRoot, cwd);
    }
  };
}

async function readToolStats(file) {
  const metrics = { toolCalls: 0, toolResultBytes: 0, maxToolResultBytes: 0 };
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return metrics;
    throw error;
  }
  try {
    for await (const line of handle.readLines({ autoClose: false })) {
      const bytes = Number(line);
      metrics.toolCalls++;
      metrics.toolResultBytes += bytes;
      metrics.maxToolResultBytes = Math.max(metrics.maxToolResultBytes, bytes);
    }
  } finally {
    await handle.close();
  }
  return metrics;
}
