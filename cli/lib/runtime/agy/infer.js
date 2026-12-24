import { dream } from './dream.js';
import { foldInferenceUsage, renderInferenceMessages } from '../infer-output.js';

export const infer = Object.freeze({
  vision: false,
  prepare({ system, messages, cwd, env, model, effort }) {
    if (messages.some(({ parts }) => parts.some(part => part.type === 'image'))) {
      throw new Error('Images are unsupported');
    }
    const prepared = dream.prepare({
      instructions: system ?? '', input: renderInferenceMessages(messages), tools: false, cwd, env, model, effort,
    });
    return {
      ...prepared,
      decode(stdout) {
        const result = JSON.parse(stdout.trimEnd().split('\n').at(-1))?.result;
        if (typeof result?.response !== 'string') throw new Error('Invalid inference output');
        const entries = dream.decodeUsage(stdout, model);
        return { text: result.response, usage: foldInferenceUsage(entries), entries };
      },
    };
  },
});
