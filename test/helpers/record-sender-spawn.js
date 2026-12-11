// Preload (`node --import`) for the sandbox C4 worker in tests: records every
// child process it starts and the bytes written to that child's stdin, so a test
// can assert what a component sender actually received. Other processes that
// inherit the preload are left alone.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const output = process.env.ZYLOS_TEST_SPAWN_RECORD;
if (output && process.argv[1]?.endsWith('c4-host-worker.js')) {
  const spawn = childProcess.spawn;
  childProcess.spawn = (file, args = [], options) => {
    const child = spawn(file, args, options);
    const call = { file, args, stdin: '' };
    const save = () => fs.appendFileSync(output, `${JSON.stringify(call)}\n`);
    if (child.stdin) {
      const write = child.stdin.write.bind(child.stdin);
      const end = child.stdin.end.bind(child.stdin);
      child.stdin.write = (chunk, ...rest) => { call.stdin += String(chunk); return write(chunk, ...rest); };
      child.stdin.end = (chunk, ...rest) => {
        if (chunk !== undefined && typeof chunk !== 'function') call.stdin += String(chunk);
        save();
        return end(chunk, ...rest);
      };
    } else save();
    return child;
  };
  syncBuiltinESMExports();
}
