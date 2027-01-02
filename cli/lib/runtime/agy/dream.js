import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agyConfigurationPaths, agyCredentialPaths, providerSettings } from './hooks.js';
import { fileTokenEnv, readLoginTokens } from './login.js';
import { copyPrivateFile, writePrivateFile } from '../../private-file.js';
import { modelEntry } from '../../model-catalog.js';
import { modelId, splitModel } from './models.js';

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const toolGuard = fileURLToPath(new URL('./dream-tool-guard.js', import.meta.url));
const toolEvidence = cwd => path.join(cwd, 'dream-tool-access.jsonl');

function parseResult(stdout) {
  // A single input turn produces one terminal result after the step updates.
  const output = stdout.trimEnd();
  const terminal = JSON.parse(output.slice(output.lastIndexOf('\n') + 1));
  if (terminal?.event !== 'result' || terminal.result?.status !== 'SUCCESS') {
    throw new Error('Antigravity did not return a successful dream model result');
  }
  return terminal;
}

export const dream = Object.freeze({
  defaultModel: 'gemini-helium',
  defaultEffort: 'medium',
  fallbackEfforts: Object.freeze([]),
  normalizeModel(id, catalog) {
    const { model, effort } = splitModel(id);
    // Preserve opaque custom IDs, including IDs that happen to end with an effort suffix.
    if (effort && modelEntry('agy', model, catalog)?.efforts.includes(effort)) return { model, effort };
    return { model: id, effort: null };
  },
  describeFailure({ stdout }) {
    let terminal;
    try { terminal = JSON.parse(stdout.trimEnd().split('\n').at(-1)); }
    catch { return {}; }
    if (terminal?.event !== 'result' || terminal.result?.status === 'SUCCESS') return {};
    const error = terminal.result?.error;
    return { reason: typeof error === 'string' ? error : error?.message };
  },
  decodeOutput(stdout) {
    const terminal = parseResult(stdout);
    const answer = terminal.result.structured_output ?? terminal.result.response;
    return typeof answer === 'string' ? answer : JSON.stringify(answer ?? null);
  },
  decodeUsage(stdout, model) {
    const { usage } = parseResult(stdout).result;
    if (!usage || typeof usage !== 'object') return null;
    const fields = ['input_tokens', 'output_tokens', 'thinking_tokens', 'cache_read_tokens'];
    return [{ model, usage: Object.fromEntries(fields.filter(key => Number.isSafeInteger(usage[key]) && usage[key] >= 0)
      .map(key => [key, usage[key]])) }];
  },
  async inspectToolAccess({ cwd, toolCalls }) {
    let handle;
    try { handle = await fs.promises.open(toolEvidence(cwd), 'r'); }
    catch (error) {
      if (error.code === 'ENOENT') return {};
      throw error;
    }
    const guardDenials = Object.create(null);
    let memoryAllowed = false;
    let memoryDenied = false;
    try {
      for await (const line of handle.readLines({ autoClose: false })) {
        const { reason, memoryTool, waitedMs } = JSON.parse(line);
        if (reason) {
          guardDenials[reason] = waitedMs;
          if (memoryTool) memoryDenied = true;
        } else if (memoryTool) memoryAllowed = true;
      }
    } finally {
      await handle.close();
    }
    return {
      ...(Object.keys(guardDenials).length ? { guardDenials } : {}),
      ...(memoryDenied && !memoryAllowed && toolCalls === 0 ? { allMemoryToolsDenied: true } : {}),
    };
  },
  prepare({ instructions, input, tools, cwd, env, server, serverEnv, schema, model, effort, credential }) {
    const home = path.join(fs.realpathSync(cwd), 'home');
    const config = agyConfigurationPaths(home);
    function write(file, value) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
    }
    write(path.join(cwd, 'AGENTS.md'), instructions);
    const settings = providerSettings({ trustedWorkspaces: [cwd] }, env.GEMINI_API_KEY);
    const subscription = credential?.kind === 'login';
    if (subscription) {
      const tokens = readLoginTokens(credential.dir, { read: true });
      if (!tokens.some(token => token.bytes.length > 0)) throw new Error('Subscription login files missing');
      const target = path.dirname(config.settings);
      fs.mkdirSync(target, { recursive: true, mode: 0o700 });
      const written = [];
      try {
        for (const { name, bytes } of tokens) {
          const file = path.join(target, name);
          writePrivateFile(file, bytes);
          written.push(file);
        }
      } catch (error) {
        for (const file of written) fs.unlinkSync(file);
        throw error;
      }
      settings.modelProvider = '';
    } else if (!env.GEMINI_API_KEY) {
      const source = agyCredentialPaths(env.HOME);
      const target = agyCredentialPaths(home);
      for (const [index, file] of target.entries()) {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        copyPrivateFile(source[index], file);
      }
    }
    if (tools) settings.permissions = { allow: ['mcp(dream/*)'] };
    const cliDirectory = path.dirname(config.settings);
    const descriptions = path.join(cliDirectory, 'mcp', 'dream');
    const brain = path.join(cliDirectory, 'brain');
    write(config.settings, { ...settings, userDataCollectionForceDisabled: true });
    write(config.onboarding, { consumerOnboardingComplete: true, onboardingComplete: true });
    write(config.hooks, { dreaming: { PreToolUse: [{ matcher: '.*', hooks: [{
      type: 'command',
      command: [process.execPath, toolGuard, ...(tools ? ['memory', descriptions, brain, toolEvidence(cwd)] : [])].map(quote).join(' '),
      // The input deadline starts inside the hook, after process startup.
      timeout: 30,
    }] }] } });
    write(config.mcp, { mcpServers: tools ? { dream: { command: process.execPath, args: [server], env: serverEnv } } : {} });
    const args = ['--settings', JSON.stringify(settings), '--model', modelId(model, effort),
      '--disable-slash-commands', '--sandbox', '--output-format', 'stream-json'];
    if (schema) {
      const file = path.join(cwd, 'output-schema.json');
      write(file, schema);
      args.push('--json-schema', file);
    }
    const childEnv = { ...env, HOME: home, AGY_CLI_DISABLE_AUTO_UPDATE: 'true', ...(subscription && fileTokenEnv) };
    return {
      ...(subscription && { accountContext: { dir: path.join(home, '.gemini'), env: childEnv } }),
      args: [...args, '--input-format', 'stream-json', '-p', ''],
      env: childEnv,
      stdin: JSON.stringify({ event: 'user', message: { role: 'user', content: input } }) + '\n',
    };
  },
});
