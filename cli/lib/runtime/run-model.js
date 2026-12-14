import { spawn } from 'node:child_process';

export function runModel(command, { args, env, stdin }, { cwd, timeout, signal, outputLimit, label }) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const detached = process.platform !== 'win32';
    const child = spawn(command, args, { env, cwd, detached, stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'] });
    let text = '', bytes = 0, failure;
    function abort(error) {
      failure ??= error;
      if (!child.pid) return;
      try { if (detached) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') failure = error; }
    }
    const onAbort = () => abort(signal.reason);
    const deadline = setTimeout(() => abort(new Error(`${label} call timed out`)), timeout);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > outputLimit) abort(new Error(`${label} exceeded the output size limit`));
      else text += chunk;
    });
    child.on('error', error => { failure ??= error; });
    child.stdin?.on('error', error => { if (error.code !== 'EPIPE') abort(error); });
    child.stdin?.end(stdin);
    child.on('close', (code, terminationSignal) => {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', onAbort);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(`${label} exited with ${terminationSignal ?? code}`));
      else resolve(text);
    });
  });
}
