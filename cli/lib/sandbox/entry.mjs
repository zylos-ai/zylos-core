import fs from 'node:fs';
import net from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';

const [command, ...args] = process.argv.slice(2);
const sockets = '/zylos/sock/';
const staging = process.env.ZYLOS_NPM_STAGING === '1';
const ports = staging ? { 'egress.sock': 18080 } : { 'egress.sock': 18080, 'dashboard.sock': 18765 };
const servers = [];
const connections = new Set();

function forward(socket, address) {
  const upstream = net.createConnection({ ...address, allowHalfOpen: true });
  for (const [source, peer] of [[socket, upstream], [upstream, socket]]) {
    connections.add(source);
    source.on('error', () => peer.destroy());
    source.on('close', () => connections.delete(source));
    source.pipe(peer);
  }
}

async function probe(path) {
  const socket = net.createConnection(path);
  try { await once(socket, 'connect', { signal: AbortSignal.timeout(2000) }); }
  finally { socket.destroy(); }
}

function closeForwarders() {
  for (const socket of connections) socket.destroy();
  for (const server of servers) server.close();
}

let readyOpen = true;
let gateOpen = true;
try {
  // The files are synthesized by the wrapper and the command has not started.
  const env = { ...JSON.parse(fs.readFileSync('/zylos/environment.json', 'utf8')), ...process.env };
  const ingressPort = Number(process.env.ZYLOS_INGRESS_PORT);
  delete env.ZYLOS_INGRESS_PORT;
  for (const name of Object.keys(ports)) await probe(sockets + name);
  if (!staging) await probe(sockets + 'host.sock');
  for (const [name, port] of Object.entries(ports)) {
    const server = net.createServer({ allowHalfOpen: true }, socket => forward(socket, { path: sockets + name }));
    servers.push(server);
    server.listen({ host: '127.0.0.1', port, exclusive: true });
    await once(server, 'listening');
  }
  if (ingressPort) {
    const server = net.createServer({ allowHalfOpen: true }, socket => forward(socket, { host: '127.0.0.1', port: ingressPort }));
    servers.push(server);
    server.listen({ fd: 8 });
    await once(server, 'listening');
  }
  fs.writeSync(4, 'R');
  fs.closeSync(4);
  readyOpen = false;

  // Keep serving loopback while waiting for the wrapper to publish running.
  const gate = Buffer.alloc(1);
  const count = await new Promise((resolve, reject) => {
    fs.read(6, gate, 0, 1, null, (error, bytesRead) => error ? reject(error) : resolve(bytesRead));
  });
  fs.closeSync(6);
  gateOpen = false;
  if (count !== 1 || gate[0] !== 65) throw new Error('Sandbox admission was cancelled');

  const child = spawn(command, args, { env, stdio: 'inherit' });
  const [code] = await once(child, 'exit');
  process.exitCode = code ?? 1;
} catch (error) {
  console.error('Sandbox entry failed:', error.message);
  process.exitCode = 1;
} finally {
  if (readyOpen) fs.closeSync(4);
  if (gateOpen) fs.closeSync(6);
  closeForwarders();
}
