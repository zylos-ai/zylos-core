import { stat } from 'node:fs/promises';
import { agyCredentialPaths } from './hooks.js';
import { customModel } from './model-catalog.js';
import { dream } from './dream.js';
import { foldInferenceUsage, renderInferenceMessages } from '../infer-output.js';

export const infer = Object.freeze({
  vision: false,
  modelEfforts(model, efforts) {
    return model.startsWith(customModel + ':') ? [] : efforts;
  },
  async localSignIn({ env }) {
    if (env.GEMINI_API_KEY) return 'signed_in';
    const files = await Promise.allSettled(agyCredentialPaths(env.HOME).map(file => stat(file)));
    if (files.some(file => file.status === 'fulfilled' && file.value.isFile() && file.value.size > 0)) {
      return 'signed_in';
    }
    return files.some(file => file.status === 'rejected' && file.reason?.code !== 'ENOENT')
      ? 'unknown' : 'signed_out';
  },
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
