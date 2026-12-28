import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendHtml, sendJson, sendCommandJson, serveStatic } from '../../src/lib/http.js';
import { workbenchAnswer } from '../fixtures/workbench-browser-api.js';

const publicDir = path.resolve(fileURLToPath(new URL('../../public/', import.meta.url)));
const PAGES = ['/', '/index.html', '/memory', '/schedule', '/usage', '/settings'];

// The real page, stylesheets and modules, served the way the dashboard serves them, with fixed API answers
// (fixtures/workbench-browser-api.js). Dashboard actions are recorded and answered as done; nothing runs.
export async function startPage(sandbox, { timezoneSettings } = {}) {
  const actions = [], unserved = new Set(), reads = new Map();
  // Automatic naming's answer, or a promise of it to hold the reply; a case sets it before confirming.
  const naming = { answer: { ok: true, batchId: 'batch-41' } };
  let offlineHold = null;
  const now = Date.now();
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      res.apiPath = url.pathname;
      if (url.pathname.startsWith('/api/instance/actions/') && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; if (body.length > 4096) req.destroy(); });
        req.on('end', () => {
          const action = url.pathname.slice('/api/instance/actions/'.length);
          actions.push({ action: action === 'upgrade-runtime' ? 'upgrade-cc' : action, body: body ? JSON.parse(body) : null });
          sendJson(res, 200, { ok: true });
        });
        return;
      }
      if (url.pathname === '/api/groups/naming-prompt' && req.method === 'POST') {
        actions.push({ action: 'naming-prompt', body: null });
        sendCommandJson(res, 202, await naming.answer); return;
      }
      if (url.pathname === '/api/groups/naming-prompt' && req.method === 'GET') {
        sendJson(res, 200, { batchId: url.searchParams.get('batchId'), status: 'completed', results: [] }); return;
      }
      if (url.pathname === '/api/stream') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(); return; }
      if (url.pathname.startsWith('/api/')) {
        if (offlineHold && url.pathname === '/api/groups' && url.searchParams.get('side') === 'offline' && !url.searchParams.has('cursor')) { offlineHold.started(); await offlineHold.promise; }
        if (req.method === 'GET') reads.set(url.pathname, (reads.get(url.pathname) ?? 0) + 1);
        const value = req.method === 'GET'
          ? (url.pathname === '/api/settings/timezone' && timezoneSettings ? timezoneSettings : workbenchAnswer(url, now))
          : undefined;
        if (value === undefined) unserved.add(`${req.method} ${url.pathname}`);
        sendJson(res, value === undefined ? 404 : 200, value ?? { error: 'not_found' }); return;
      }
      if (PAGES.includes(url.pathname)) {
        sendHtml(res, 200, fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8')
          .replaceAll('__BASE_PATH__', '').replaceAll('__ASSET_ROOT__', '/_assets').replaceAll('__REMOTE_ACCESS__', 'admin')); return;
      }
      if (serveStatic(req, res, publicDir)) return;
      sendJson(res, 404, { error: 'not_found' });
    } catch (error) { sendJson(res, 500, { error: error.message }); }
  });
  const base = await sandbox.startHttp(server);
  return { base, actions, unserved, reads, naming, holdOffline() {
    let release, started; const promise = new Promise(resolve => { release = resolve; });
    const waiting = new Promise(resolve => { started = resolve; });
    offlineHold = { promise, started };
    return { waiting, release() { offlineHold = null; release(); } };
  } };
}
