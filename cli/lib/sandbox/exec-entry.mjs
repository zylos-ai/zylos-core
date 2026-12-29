import fs from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { frame, readFrames, sendFrames, writeChunk, writeFrame } from './exec-protocol.mjs';

const disconnectGraceMs = 2000;

function statShare(share) {
  try { return share && fs.lstatSync(share, { bigint: true }); }
  catch { return undefined; }
}

function parseRequest(message, share, originalShare) {
  if (message?.type !== frame.request) throw new Error('Expected an execution request');
  const request = JSON.parse(message.data);
  if (!request || Object.keys(request).some(key => key !== 'argv' && key !== 'workdir') ||
      !Array.isArray(request.argv) || !request.argv[0] ||
      request.argv.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
    throw new Error('Invalid execution request');
  }
  const { argv, workdir = 'component' } = request;
  if (workdir === 'component') return { argv, cwd: '/zylos/component' };
  if (workdir === 'share') {
    const current = statShare(share);
    if (!originalShare?.isDirectory() || !current?.isDirectory() || current.nlink === 0n ||
        current.dev !== originalShare.dev || current.ino !== originalShare.ino) {
      throw new Error('The shared directory was replaced or is unavailable. Restart the component service before retrying');
    }
    return { argv, cwd: share };
  }
  throw new Error('Execution working directory is unavailable or invalid');
}

async function readInput(messages, stdin) {
  let eof = false;
  // Keep reading after EOF so transport disconnects cannot act as valid EOF.
  for await (const { type, data } of messages) {
    if (eof || (type !== frame.input && (type !== frame.eof || data.length))) {
      throw new Error('Invalid execution input');
    }
    if (type === frame.eof) {
      eof = true;
      stdin.end();
    } else {
      try { await writeChunk(stdin, data); }
      catch (error) {
        if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') throw error;
      }
    }
  }
}

export async function startExecListener(address, env, share) {
  const originalShare = statShare(share);
  let stopping = false;
  const connections = new Set();
  const active = new Set();
  const server = net.createServer({ allowHalfOpen: true }, socket => {
    connections.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => connections.delete(socket));
    const messages = readFrames(socket);
    let child, childExit, forceKill;
    let exited = false;
    const signalGroup = signal => {
      try { process.kill(-child.pid, signal); }
      catch (error) { if (error.code !== 'ESRCH') console.error('Sandbox exec:', error.message); }
    };
    const disconnect = () => {
      if (exited || !child?.pid || forceKill) return;
      signalGroup('SIGTERM');
      forceKill = setTimeout(() => signalGroup('SIGKILL'), disconnectGraceMs);
    };
    socket.once('end', disconnect);
    socket.once('close', disconnect);

    async function execute() {
      const { value } = await messages.next();
      if (stopping) {
        await writeFrame(socket, frame.stopping);
        return;
      }
      const { argv: [command, ...args], cwd } = parseRequest(value, share, originalShare);
      active.add(job);
      child = spawn(command, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      child.stdin.on('error', () => {});
      const closed = once(child, 'close');
      closed.catch(() => {});
      childExit = once(child, 'exit');
      childExit.catch(() => {});
      child.once('exit', () => {
        exited = true;
        clearTimeout(forceKill);
        signalGroup('SIGKILL');
        child.stdin.destroy();
      });
      await once(child, 'spawn');
      await writeFrame(socket, frame.started);
      const input = readInput(messages, child.stdin).catch(() => socket.destroy());
      const output = Promise.all([
        sendFrames(child.stdout, socket, frame.stdout), sendFrames(child.stderr, socket, frame.stderr),
      ]);
      await output;
      const [code, signal] = await closed;
      await writeFrame(socket, frame.exit, { code, signal });
      socket.end();
      // The caller closes the connection after the exit frame.
      input.catch(() => {});
    }

    const job = execute().catch(async error => {
      if (!child?.pid && !socket.destroyed) {
        await writeFrame(socket, frame.rejected, { message: error.message }).catch(() => {});
      } else {
        disconnect();
        await childExit?.catch(() => {});
      }
    }).finally(() => {
      active.delete(job);
      socket.end();
    });
  });
  server.listen(address);
  await once(server, 'listening');
  function close() {
    if (server.listening) server.close();
    for (const socket of connections) socket.destroy();
  }
  return {
    close,
    async stop() {
      stopping = true;
      await Promise.allSettled(active);
      close();
    },
  };
}
