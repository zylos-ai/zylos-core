import { dream } from './dream.js';
import { foldInferenceUsage } from '../infer-output.js';

export const infer = Object.freeze({
  vision: true,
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
