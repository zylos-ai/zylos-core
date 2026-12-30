import { spawn } from 'node:child_process';

const [script, endpoint, ...sandbox] = process.argv.slice(2);
let child;
let reason;
let stdout = Buffer.alloc(0);
let stderr = Buffer.alloc(0);
let timer;
let exitCode;
const report = () => process.stdout.write(JSON.stringify({ exitCode, reason: reason || null,
  output: stdout.toString('utf8'), stderr: [...stderr.toString('utf8')].slice(0, 200).join('') }));
try {
  child = spawn(process.execPath, sandbox.length ? sandbox : [script, endpoint], { detached: sandbox.length > 0, cwd: process.cwd(), env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
} catch (error) {
  reason = `could not start: ${error.code || 'UNKNOWN'}`;
  report();
}
if (child) {
  const killSandbox = () => { if (sandbox.length) child.kill('SIGKILL'); };
  process.on('exit', killSandbox);
  const stop = failure => {
    reason ??= failure;
    child.kill('SIGKILL');
    // A descendant retaining output pipes must not extend the query deadline.
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  };
  const seconds = sandbox.length ? 15 : 5;
  timer = setTimeout(() => stop('timed out after ' + seconds + ' s'), seconds * 1000);
  child.stdin.on('error', () => {});
  child.stdin.end();
  child.stdout.on('data', chunk => {
    if (reason) return;
    if (stdout.length + chunk.length > 4096) { stop('stdout exceeded 4096 bytes'); return; }
    stdout = Buffer.concat([stdout, chunk]);
  });
  child.stderr.on('data', chunk => {
    if (stderr.length < 800) stderr = Buffer.concat([stderr, chunk.subarray(0, 800 - stderr.length)]);
  });
  child.once('error', error => { reason ??= `could not start: ${error.code || 'UNKNOWN'}`; });
  child.once('close', code => {
    exitCode = code;
    clearTimeout(timer);
    process.off('exit', killSandbox);
    if (code !== 0) reason ??= `exit code ${code}`;
    report();
  });
}
