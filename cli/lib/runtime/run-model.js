import { spawn } from 'node:child_process';

// Retain only selected newline-delimited records, bounding even a single
// discarded tool-output line. Work on bytes so chunk boundaries cannot split UTF-8.
function filteredOutput(prefixes, limit, append) {
  const wanted = prefixes.map(value => Buffer.from(value));
  const prefixLength = Math.max(...wanted.map(value => value.length));
  let parts = [], size = 0, discard = false, matched = false;
  function finish() {
    if (!discard && size) {
      const line = Buffer.concat(parts, size);
      const prefix = wanted.find(value => line.subarray(0, value.length).equals(value));
      if (prefix) append(line.toString('utf8'), prefix.toString('utf8'));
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
            if (!matched && size >= prefixLength) {
              const line = Buffer.concat(parts, size);
              matched = wanted.some(value => line.subarray(0, value.length).equals(value));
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

export function runModel(command, { args, env, stdin, stdoutLinePrefix, stdoutFailureLinePrefixes }, { cwd, timeout, signal, outputLimit, label, captureFailure = false }) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const detached = process.platform !== 'win32';
    const child = spawn(command, args, { env, cwd, detached, stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', captureFailure ? 'pipe' : 'ignore'] });
    let text = '', bytes = 0, failure;
    let stderr = Buffer.alloc(0);
    const failureLines = new Map();
    child.stderr?.on('data', chunk => {
      const limit = 8 * 1024;
      stderr = chunk.length >= limit ? Buffer.from(chunk.subarray(-limit))
        : Buffer.concat([stderr.subarray(Math.max(0, stderr.length + chunk.length - limit)), chunk]);
    });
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
    const filter = stdoutLinePrefix ? filteredOutput([stdoutLinePrefix], 64 * 1024, append) : null;
    const failureFilter = captureFailure && stdoutFailureLinePrefixes?.length
      ? filteredOutput(stdoutFailureLinePrefixes, 64 * 1024, (line, prefix) => {
        failureLines.delete(prefix);
        failureLines.set(prefix, line.trimEnd());
      }) : null;
    if (filter) child.stdout.on('data', chunk => {
      filter.push(chunk);
      failureFilter?.push(chunk);
    });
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
      if (!failure && (code === 0 || captureFailure)) filter?.finish();
      if (failure) reject(failure);
      else if (code !== 0) {
        const error = new Error(`${label} exited with ${terminationSignal ?? code}`);
        if (captureFailure) {
          failureFilter?.finish();
          Object.defineProperties(error, {
            exitCode: { value: code },
            stdout: { value: failureFilter ? [...failureLines.values()].join('\n') : text },
            stderrTail: { value: stderr.toString('utf8') },
          });
        }
        reject(error);
      } else resolve(text);
    });
  });
}
