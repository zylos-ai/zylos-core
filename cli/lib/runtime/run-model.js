import { spawn } from 'node:child_process';

// Retain only selected newline-delimited records, bounding even a single
// discarded tool-output line. Work on bytes so chunk boundaries cannot split UTF-8.
function filteredOutput(prefix, limit, append) {
  const wanted = Buffer.from(prefix);
  let parts = [], size = 0, discard = false, matched = false;
  function finish() {
    if (!discard && size >= wanted.length) {
      const line = Buffer.concat(parts, size);
      if (line.subarray(0, wanted.length).equals(wanted)) append(line.toString('utf8'));
    }
    parts = [];
    size = 0;
    discard = false;
    matched = false;
  }
  return {
    push(chunk) {
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const end = newline < 0 ? chunk.length : newline + 1;
        const part = chunk.subarray(start, end);
        if (!discard) {
          if (size + part.length > limit) {
            parts = [];
            discard = true;
          } else {
            parts.push(part);
            size += part.length;
            if (!matched && size >= wanted.length) {
              matched = Buffer.concat(parts, size).subarray(0, wanted.length).equals(wanted);
              if (!matched) {
                parts = [];
                discard = true;
              }
            }
          }
        }
        if (newline >= 0) finish();
        start = end;
      }
    },
    finish,
  };
}

export function runModel(command, { args, env, stdin, stdoutLinePrefix }, { cwd, timeout, signal, outputLimit, label }) {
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
    const append = chunk => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > outputLimit) abort(new Error(`${label} exceeded the output size limit`));
      else text += chunk;
    };
    const filter = stdoutLinePrefix ? filteredOutput(stdoutLinePrefix, 64 * 1024, append) : null;
    if (filter) child.stdout.on('data', chunk => filter.push(chunk));
    else {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', append);
    }
    child.on('error', error => { failure ??= error; });
    child.stdin?.on('error', error => { if (error.code !== 'EPIPE') abort(error); });
    child.stdin?.end(stdin);
    child.on('close', (code, terminationSignal) => {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', onAbort);
      if (!failure && code === 0) filter?.finish();
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(`${label} exited with ${terminationSignal ?? code}`));
      else resolve(text);
    });
  });
}
