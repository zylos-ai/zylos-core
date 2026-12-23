import assert from 'node:assert/strict';
import test from 'node:test';
import { createInferLimiter } from '../infer-limiter.js';

const component = { principalId: 'component:example' };
const apiKey = { principalId: '15' };

function clock() {
  let time = 10_000;
  return { ...createInferLimiter({ now: () => time }), advance: ms => { time += ms; } };
}

function rejected(limiter, caller, retryAfter) {
  assert.throws(() => limiter.acquire(caller), { code: 'rate_limited', retryAfter });
}

test('inference RPM counts admitted requests per principal and expires at the rolling window boundary', () => {
  const limiter = clock();
  limiter.acquire(component).release();
  limiter.advance(1250);
  for (let n = 1; n < 30; n++) limiter.acquire(component).release();
  rejected(limiter, component, 59);
  limiter.acquire(apiKey).release();
  limiter.advance(58_749);
  rejected(limiter, component, 1);
  limiter.advance(1);
  limiter.acquire(component).release();
  rejected(limiter, component, 2);
});

test('inference uses a reduced quota immediately and reports when enough requests will expire', () => {
  const limiter = clock();
  const approved = { ...component, inferQuota: { rpm: 60, concurrency: 2 } };
  for (let n = 0; n < 60; n++) {
    limiter.acquire(approved).release();
    limiter.advance(500);
  }
  rejected(limiter, approved, 30);
  rejected(limiter, component, 45);
  limiter.advance(44_000);
  rejected(limiter, component, 1);
  limiter.advance(1000);
  limiter.acquire(component).release();
});

test('inference applies a higher approved RPM to existing history and API keys use the default RPM', () => {
  const limiter = clock();
  const approved = { ...component, inferQuota: { rpm: 60, concurrency: 2 } };
  for (let n = 0; n < 30; n++) {
    limiter.acquire(component).release();
    limiter.acquire(apiKey).release();
  }
  rejected(limiter, component, 60);
  rejected(limiter, apiKey, 60);
  for (let n = 30; n < 60; n++) limiter.acquire(approved).release();
  rejected(limiter, approved, 60);
});

test('inference limits concurrent leases and releases each lease only once', () => {
  const limiter = clock();
  const first = limiter.acquire(component);
  const second = limiter.acquire(component);
  rejected(limiter, component, 1);
  first.release();
  const third = limiter.acquire(component);
  first.release();
  rejected(limiter, component, 1);
  second.release();
  limiter.acquire(component).release();
  third.release();
});

test('another principal triggers cleanup of expired idle entries while a live lease keeps its entry', () => {
  const limiter = clock();
  limiter.acquire(component).release();
  const live = limiter.acquire({ principalId: 'component:busy' });
  assert.equal(limiter.size(), 2);
  limiter.advance(60_000);
  limiter.acquire(apiKey).release();
  assert.equal(limiter.size(), 2);
  live.release();
  assert.equal(limiter.size(), 1);
});
