import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agyConfigurationPaths, agyCredentialPaths, providerSettings } from './hooks.js';
import { copyPrivateFile } from '../../private-file.js';
import { UNSUPPORTED } from '../contract.js';
import { HOOK_TIMEOUT_SECONDS } from './dream-tool-guard.js';

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const toolGuard = fileURLToPath(new URL('./dream-tool-guard.js', import.meta.url));
const toolEvidence = cwd => path.join(cwd, 'dream-tool-access.jsonl');

export const dream = Object.freeze({
  // The effort level is part of the Antigravity model name.
  defaultModel: 'Gemini 4 Hydrogen (Medium)',
  defaultEffort: UNSUPPORTED,
  decodeOutput(stdout) {
    // A single input turn produces one terminal result after the step updates.
    const output = stdout.trimEnd();
    const terminal = JSON.parse(output.slice(output.lastIndexOf('\n') + 1));
    if (terminal?.event !== 'result' || terminal.result?.status !== 'SUCCESS') {
      throw new Error('Antigravity did not return a successful dream model result');
    }
    const answer = terminal.result.structured_output ?? terminal.result.response;
    return typeof answer === 'string' ? answer : JSON.stringify(answer ?? null);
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
  prepare({ instructions, input, tools, cwd, env, server, serverEnv, schema, model }) {
    const home = path.join(fs.realpathSync(cwd), 'home');
    const config = agyConfigurationPaths(home);
    function write(file, value) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
    }
    write(path.join(cwd, 'AGENTS.md'), instructions);
    const settings = providerSettings({ trustedWorkspaces: [cwd] }, env.GEMINI_API_KEY);
    if (!env.GEMINI_API_KEY) {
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
      timeout: HOOK_TIMEOUT_SECONDS,
    }] }] } });
    write(config.mcp, { mcpServers: tools ? { dream: { command: process.execPath, args: [server], env: serverEnv } } : {} });
    const args = ['--settings', JSON.stringify(settings), '--model', model,
      '--disable-slash-commands', '--sandbox', '--output-format', 'stream-json'];
    if (schema) {
      const file = path.join(cwd, 'output-schema.json');
      write(file, schema);
      args.push('--json-schema', file);
    }
    return {
      args: [...args, '--input-format', 'stream-json', '-p', ''],
      env: { ...env, HOME: home, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
      stdin: JSON.stringify({ event: 'user', message: { role: 'user', content: input } }) + '\n',
    };
  },
});
