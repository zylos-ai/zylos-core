import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { classifyClaudeAuthStatus } from '../../auth-parsers.js';
import { CLAUDE_CREDENTIAL_KEYS } from '../../config.js';
import { UNSUPPORTED } from '../contract.js';
import { dream } from './dream.js';
import { foldInferenceUsage } from '../infer-output.js';

const execFileAsync = promisify(execFile);

export const infer = Object.freeze({
  vision: true,
  modelEfforts: UNSUPPORTED,
  async localSignIn({ executable, env, execute = execFileAsync }) {
    if (CLAUDE_CREDENTIAL_KEYS.some(key => env[key])) return 'signed_in';
    try {
      const { stdout } = await execute(executable, ['auth', 'status', '--json'], {
        env, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
      });
      return classifyClaudeAuthStatus(stdout);
    } catch (error) {
      if (typeof error.code === 'number' && classifyClaudeAuthStatus(error.stdout) === 'signed_out') {
        return 'signed_out';
      }
      return 'unknown';
    }
  },
  prepare({ system, messages, env, model, effort }) {
    const prepared = dream.prepare({ instructions: system ?? '', input: '', tools: false, env, model, effort });
    const args = prepared.args.slice(0, -2);
    if (effort === undefined) args.splice(args.indexOf('--effort'), 2);
    args.push('--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose');
    const content = messages.flatMap(({ role, parts }) => {
      const blocks = parts.map(part => part.type === 'text' ? { type: 'text', text: part.text } : {
        type: 'image', source: { type: 'base64', media_type: part.media_type, data: part.data },
      });
      if (messages.length > 1 || role !== 'user') {
        blocks.unshift({ type: 'text', text: role === 'user' ? 'User:' : 'Assistant:' });
      }
      return blocks;
    });
    // The streaming CLI needs a user turn even for instructions-only requests.
    if (!content.length) content.push({ type: 'text', text: ' ' });
    return {
      args, env: prepared.env,
      stdin: JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n',
      decode(stdout) {
        let terminal;
        for (const line of stdout.trim().split('\n')) {
          const event = JSON.parse(line);
          if (event.type === 'result') terminal = { line, event };
        }
        const event = terminal?.event;
        if (event?.subtype !== 'success' || event.is_error !== false || typeof event.result !== 'string') {
          throw new Error('Invalid inference result');
        }
        const entries = dream.decodeUsage(terminal.line, model);
        const usage = foldInferenceUsage(entries, ['cache_creation_input_tokens', 'cache_read_input_tokens']);
        return { text: event.result, usage, entries };
      },
    };
  },
});
