import { spawn as spawnChild } from 'node:child_process';

export function runNativeAuth(command, args, { env, cwd } = {}) {
  return new Promise(resolve => {
    let cancelled = false;
    const child = spawnChild(command, args, { env, cwd, stdio: ['inherit', 2, 2] });
    const interrupt = () => { cancelled = true; child.kill('SIGINT'); };
    process.on('SIGINT', interrupt);
    const finish = result => {
      process.removeListener('SIGINT', interrupt);
      resolve(cancelled ? { signal: 'SIGINT' } : result);
    };
    child.once('error', error => finish({ error }));
    child.once('close', (status, signal) => finish({ status, signal }));
  });
}
