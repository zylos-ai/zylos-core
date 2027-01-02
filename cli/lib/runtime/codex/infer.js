import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { classifyCodexLoginStatus } from '../../auth-parsers.js';
import { codexLoginStatusArgs } from './credentials.js';
import { dream } from './dream.js';
import { foldInferenceUsage, renderInferenceMessages } from '../infer-output.js';

const ANSWER_LIMIT = 4 * 1024 * 1024;

function readAnswer(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('Invalid inference answer file');
    const buffer = Buffer.alloc(ANSWER_LIMIT + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = fs.readSync(fd, buffer, size, buffer.length - size, null);
      if (count === 0) return buffer.toString('utf8', 0, size);
      size += count;
    }
    throw new Error('Inference answer exceeded its size limit');
  } finally {
    fs.closeSync(fd);
  }
}

const execFileAsync = promisify(execFile);

export const infer = Object.freeze({
  vision: true,
  async localSignIn({ executable, env, credential, execute = execFileAsync }) {
    const home = env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex');
    try {
      const auth = JSON.parse(await fs.promises.readFile(path.join(home, 'auth.json'), 'utf8'));
      if (auth?.auth_mode === 'apikey') {
        return auth.OPENAI_API_KEY || auth.apiKey ? 'signed_in' : 'signed_out';
      }
    } catch { /* The CLI can also use a system credential store. */ }
    try {
      const { stdout, stderr } = await execute(executable, codexLoginStatusArgs(credential), {
        env, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
      });
      const status = classifyCodexLoginStatus([stdout, stderr].join('\n'));
      if (status === 'success') return 'signed_in';
      if (status === 'failure') return 'signed_out';
    } catch (error) {
      if (typeof error.code === 'number' &&
          classifyCodexLoginStatus([error.stdout, error.stderr].join('\n')) === 'failure') {
        return 'signed_out';
      }
    }
    return 'unknown';
  },
  async prepare({ system, messages, cwd, env, model, effort, signal, credential }) {
    const { args, env: childEnv, stdin, answer } = await dream.prepare({
      instructions: system ?? '', input: renderInferenceMessages(messages), tools: false,
      cwd, env, model, effort, signal, credential,
    });
    const images = [];
    for (const { parts } of messages) {
      for (const part of parts) {
        if (part.type !== 'image') continue;
        const extension = part.media_type === 'image/png' ? 'png' : 'jpg';
        const file = path.join(cwd, `image-${part.index}.${extension}`);
        fs.writeFileSync(file, Buffer.from(part.data, 'base64'), { mode: 0o600, flag: 'wx' });
        images.push('-i', file);
      }
    }
    return {
      // Keep the stdin marker after --json so -i cannot consume it as an image.
      args: [...args.slice(0, -2), ...images, ...args.slice(-2)], env: childEnv, stdin,
      decode(stdout) {
        let completed;
        for (const line of stdout.trim().split('\n')) {
          const event = JSON.parse(line);
          if (event.type === 'turn.failed' || event.type === 'error') throw new Error('Inference turn failed');
          if (event.type === 'turn.completed') completed = line;
        }
        if (!completed) throw new Error('Missing inference completion');
        const text = readAnswer(answer);
        const entries = dream.decodeUsage(completed, model);
        return { text, usage: foldInferenceUsage(entries), entries };
      },
    };
  },
});
