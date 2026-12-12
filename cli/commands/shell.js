/**
 * zylos shell — CLI interactive mode
 *
 * Minimal-dependency REPL that communicates with Claude via C4.
 * Uses a Unix domain socket for real-time response delivery.
 */

import readline from 'node:readline';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { listenPrivate } from '../lib/private-socket.js';
import { bold, dim, cyan } from '../lib/colors.js';

const ZYLOS_DIR = process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos');
const C4_RECEIVE = path.join(ZYLOS_DIR, '.claude', 'skills', 'comm-bridge', 'scripts', 'c4-receive.js');
const SHELL_SOCKET_NAME = 'shell.sock';

export async function shellCommand() {
  // Clean up stale socket files from previous sessions (e.g. kill -9)
  cleanStaleSockets();

  // Verify c4-receive exists
  if (!fs.existsSync(C4_RECEIVE)) {
    console.error('Error: comm-bridge not found. Run "zylos doctor" to check your installation.');
    process.exit(1);
  }

  // Start Unix socket server to receive responses
  let pendingResolve = null;

  const server = net.createServer((conn) => {
    let data = '';
    conn.setEncoding('utf8');
    conn.on('error', () => {}); // ignore client disconnect errors
    conn.on('data', (chunk) => { data += chunk; });
    conn.on('end', () => {
      if (data && pendingResolve) {
        pendingResolve(data);
        pendingResolve = null;
      } else if (data) {
        // Response arrived without a pending prompt (e.g. proactive agent message,
        // or a late reply after the 120s timeout cleared pendingResolve).
        // Print immediately and restore the prompt so the user can keep typing.
        process.stdout.write(`\n${formatResponse(data)}\n\n`);
        rl.prompt();
      }
    });
  });

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `zylos-shell-${process.pid}-`));
  const socketPath = path.join(directory, SHELL_SOCKET_NAME);
  try {
    await listenPrivate(server, socketPath);
  } catch (err) {
    try { fs.rmdirSync(directory); } catch {}
    console.error(`Error: could not start shell server — ${err.message}`);
    process.exit(1);
  }

  // Cleanup on exit (guard against double invocation)
  let cleaned = false;
  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    server.close();
    try { fs.unlinkSync(socketPath); } catch {}
    try { fs.rmdirSync(directory); } catch {}
  }
  process.on('SIGINT', () => { cleanup(); process.exit(0); });
  process.on('SIGTERM', () => { cleanup(); process.exit(0); });
  process.on('exit', cleanup);

  // Print banner
  console.log(bold('Zylos Shell'));
  console.log(dim('Interactive mode — type your message and press Enter.'));
  console.log(dim('Commands: /quit to exit, /help for help'));
  console.log();

  // Start REPL
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: cyan('you> '),
    terminal: process.stdin.isTTY !== false,
  });

  rl.prompt();

  rl.on('line', async (line) => {
    const input = line.trim();

    if (!input) {
      rl.prompt();
      return;
    }

    // Handle local commands
    if (input === '/quit' || input === '/exit' || input === '/q') {
      console.log(dim('Goodbye.'));
      cleanup();
      process.exit(0);
    }

    if (input === '/help') {
      printHelp();
      rl.prompt();
      return;
    }

    // Send message via C4
    try {
      execFileSync('node', [
        C4_RECEIVE,
        '--channel', 'shell',
        '--endpoint', socketPath,
        '--content', input,
        '--json',
      ], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      // Parse JSON error from c4-receive if possible
      const stderr = err.stderr || '';
      const stdout = err.stdout || '';
      let errorMsg = 'Failed to send message';
      try {
        const result = JSON.parse(stdout);
        if (result.error?.message) errorMsg = result.error.message;
      } catch {
        if (stderr) errorMsg = stderr.trim();
      }
      console.log(`\n${dim('Error:')} ${errorMsg}\n`);
      rl.prompt();
      return;
    }

    // Wait for response with timeout
    process.stdout.write(dim('  thinking...'));

    try {
      const response = await waitForResponse(120000);
      // Clear "thinking..." and print response
      if (process.stdout.isTTY) {
        readline.clearLine(process.stdout, 0);
        readline.cursorTo(process.stdout, 0);
      } else {
        process.stdout.write('\n');
      }
      console.log(formatResponse(response));
    } catch {
      if (process.stdout.isTTY) {
        readline.clearLine(process.stdout, 0);
        readline.cursorTo(process.stdout, 0);
      } else {
        process.stdout.write('\n');
      }
      console.log(dim('  (no response within timeout — message is queued, check back later)'));
    }

    console.log();
    rl.prompt();
  });

  rl.on('close', () => {
    cleanup();
    process.exit(0);
  });

  function waitForResponse(timeoutMs) {
    return new Promise((resolve, reject) => {
      // Reject any previously pending promise to avoid memory leaks
      if (pendingResolve) {
        pendingResolve = null;
      }

      const timer = setTimeout(() => {
        pendingResolve = null;
        reject(new Error('timeout'));
      }, timeoutMs);

      pendingResolve = (data) => {
        clearTimeout(timer);
        resolve(data);
      };
    });
  }
}

function formatResponse(text) {
  return `${bold('zylos>')} ${text}`;
}

function cleanStaleSockets() {
  let tmpDir;
  let names;
  const uid = process.getuid();
  try {
    tmpDir = fs.realpathSync(os.tmpdir());
    const parent = fs.statSync(tmpDir);
    // A shared parent needs the sticky bit to protect entries from replacement.
    if (parent.uid !== uid && parent.uid !== 0) return;
    if ((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0) return;
    names = fs.readdirSync(tmpDir);
  } catch {
    return;
  }

  for (const name of names) {
    const directory = name.match(/^zylos-shell-([1-9]\d*)-[a-zA-Z0-9]{6}$/);
    const legacy = name.match(/^zylos-shell-([1-9]\d*)\.sock$/);
    const match = directory || legacy;
    if (!match || !processIsGone(Number(match[1]))) continue;

    const entry = path.join(tmpDir, name);
    try {
      const stat = fs.lstatSync(entry);
      if (stat.uid !== uid) continue;
      if (legacy) {
        if (stat.isSocket()) fs.unlinkSync(entry);
        continue;
      }
      if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) continue;
      const contents = fs.readdirSync(entry);
      if (contents.length > 0) {
        if (contents.length !== 1 || contents[0] !== SHELL_SOCKET_NAME) continue;
        const socket = path.join(entry, SHELL_SOCKET_NAME);
        const socketStat = fs.lstatSync(socket);
        if (!socketStat.isSocket() || socketStat.uid !== uid) continue;
        fs.unlinkSync(socket);
      }
      fs.rmdirSync(entry);
    } catch {
      // Another shell may already have removed this entry.
    }
  }
}

function processIsGone(pid) {
  if (!Number.isSafeInteger(pid) || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

function printHelp() {
  console.log(`
${bold('Zylos Shell')} — Interactive CLI

Type any message to chat with the agent.

${bold('Commands:')}
  /help       Show this help
  /quit       Exit the shell (also: /exit, /q, Ctrl+D)
`);
}
