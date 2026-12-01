#!/usr/bin/env node
/** Scheduler process entry. Import daemon-dispatch.js to exercise the loop. */
import { setMaxListeners } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { getDb } from './database.js';
import { loadTimezone } from './tz.js';
import { mainLoop } from './daemon-dispatch.js';

export async function startScheduler() {
  process.env.TZ = loadTimezone();
  const db = getDb();
  const controller = new AbortController();
  const { signal } = controller;
  setMaxListeners(0, signal);
  const stop = () => controller.abort();
  const sleep = ms => delay(ms, undefined, { signal }).catch(error => {
    if (error.name !== 'AbortError') throw error;
  });
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  console.log(`[${new Date().toISOString()}] Scheduler started (TZ: ${process.env.TZ})`);
  try { await mainLoop(db, { shouldRun: () => !signal.aborted, sleep, dependencies: { signal } }); }
  finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    db.close();
  }
}

startScheduler().catch(error => {
  console.error(`Scheduler failed [${error.code || 'INTERNAL_ERROR'}]: ${error.message}`);
  process.exitCode = 1;
});
