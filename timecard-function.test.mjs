import assert from 'node:assert/strict';
import test from 'node:test';
import { createTimecardHandler } from './timecard.mjs';

const origin = 'https://timecard.example';
const endpoint = origin + '/.netlify/functions/timecard';
const accountA = { id: 'account-a', email: 'a@example.com' };
const accountB = { id: 'account-b', email: 'b@example.com' };
const snapshot = {
  quarters: [{ id: 'Autumn-2026', season: 'Autumn', year: 2026 }],
  courses: [{ id: 'course-a', quarterId: 'Autumn-2026', code: 'CSE 121', name: 'Computer Programming' }],
  sessions: [],
  active: null
};

function testBackend() {
  const records = new Map();
  let revision = 0;
  const store = {
    async getWithMetadata(key) {
      return records.get(key) ?? null;
    },
    async getMetadata(key) {
      const record = records.get(key);
      return record ? { etag: record.etag } : null;
    },
    async setJSON(key, data, { onlyIfNew, onlyIfMatch }) {
      const existing = records.get(key);
      if (onlyIfNew ? existing : existing?.etag !== onlyIfMatch) return { modified: false };
      const etag = '"' + ++revision + '"';
      records.set(key, { etag, data });
      return { modified: true, etag };
    }
  };
  return user => createTimecardHandler({
    readUser: async () => user,
    openStore: () => store,
    checkOrigin: request => {
      if (request.headers.get('origin') !== origin) throw new Error('Invalid origin');
    }
  });
}

function put(account, payload, options = {}) {
  return new Request(endpoint, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Timecard-User': account.id, ...options },
    body: JSON.stringify(payload)
  });
}

test('requires authentication and sends private, non-cacheable responses', async () => {
  const handler = testBackend()(null);
  const response = await handler(new Request(endpoint));
  assert.equal(response.status, 401);
  assert.match(response.headers.get('Cache-Control'), /private, no-store/);
  assert.equal(response.headers.get('Netlify-CDN-Cache-Control'), 'no-store');
  assert.equal((await handler(put(accountA, { revision: null, state: snapshot }))).status, 401);
});

test('keeps snapshots private to the authenticated account', async () => {
  const backend = testBackend();
  const handlerA = backend(accountA);
  const handlerB = backend(accountB);
  const result = await handlerA(put(accountA, { revision: null, state: snapshot, user: accountB }));
  assert.equal(result.status, 200);
  const saved = await result.json();
  assert.deepEqual(saved.user, accountA);
  assert.deepEqual(saved.state, snapshot);
  assert.deepEqual(await (await handlerA(new Request(endpoint))).json(), saved);
  assert.deepEqual(await (await handlerB(new Request(endpoint))).json(),
    { revision: null, state: null, user: accountB });
  const wrongAccount = await handlerB(put(accountA, { revision: null, state: snapshot }));
  assert.equal(wrongAccount.status, 409);
  assert.equal((await (await handlerB(new Request(endpoint))).json()).state, null);
});

test('uses compare-and-set for creation and competing edits', async () => {
  const handler = testBackend()(accountA);
  const initial = await handler(put(accountA, { revision: null, state: snapshot }));
  assert.equal(initial.status, 200);
  const { revision } = await initial.json();
  assert.equal((await handler(put(accountA, { revision: null, state: snapshot }))).status, 409);
  assert.equal((await handler(put(accountA, { revision: '*', state: snapshot }))).status, 409);
  assert.equal((await handler(put(accountA, { revision: 'invalid', state: snapshot }))).status, 409);

  const changed = { ...snapshot, courses: [{ ...snapshot.courses[0], name: 'A new title' }] };
  const results = await Promise.all([
    handler(put(accountA, { revision, state: changed })),
    handler(put(accountA, { revision, state: snapshot }))
  ]);
  const winner = results.find(response => response.status === 200);
  assert.deepEqual(results.map(response => response.status).sort(), [200, 409]);
  assert.deepEqual(await winner.json(), await (await handler(new Request(endpoint))).json());
});

test('validates origins, media types, sizes, identifiers, and cross-record references', async () => {
  const handler = testBackend()(accountA);
  const goodPayload = { revision: null, state: snapshot };
  assert.equal((await handler(put(accountA, goodPayload, { Origin: 'https://other.example' }))).status, 403);
  assert.equal((await handler(put(accountA, goodPayload, { 'Content-Type': 'text/plain' }))).status, 415);
  assert.equal((await handler(put(accountA, goodPayload, { 'Content-Length': '2097153' }))).status, 413);
  assert.equal((await handler(put(accountA, { ...goodPayload, pad: 'x'.repeat(2097153) }))).status, 413);
  assert.equal((await handler(put(accountA, { ...goodPayload, revision: {} }))).status, 400);
  assert.equal((await handler(put(accountA, { revision: null, state: { ...snapshot, courses: [],
    active: { courseId: 'course-a', startedAt: 1797474000000 } } }))).status, 400);
  assert.equal((await handler(put(accountA, { revision: null,
    state: { ...snapshot, courses: [...snapshot.courses, ...snapshot.courses] } }))).status, 400);
  assert.equal((await handler(new Request(endpoint, { method: 'DELETE' }))).status, 405);
});

test('round-trips current and legacy timer formats and discards extra fields', async () => {
  const handler = testBackend()(accountA);
  const startedAt = 1797474000000;
  const legacyActive = { courseId: 'course-a', startedAt };
  const legacy = await handler(put(accountA, { revision: null, state: { ...snapshot, active: legacyActive } }));
  assert.equal(legacy.status, 200);
  const first = await legacy.json();
  assert.deepEqual(first.state.active, legacyActive);

  const active = { ...legacyActive, id: 'timer-1', date: '2026-12-16' };
  const response = await handler(put(accountA, {
    revision: first.revision,
    state: { ...snapshot, active: { ...active, otherProperty: 'ignored' }, quarterId: 'Autumn-2026' }
  }));
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).state, { ...snapshot, active });
});
