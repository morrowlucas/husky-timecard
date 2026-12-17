import assert from 'node:assert/strict';
import test from 'node:test';
import { createCloudSync, mergeTimecards } from './cloud-sync.mjs';

const quarter = { id: 'Autumn-2026', season: 'Autumn', year: 2026 };
const course = { id: 'course-a', quarterId: quarter.id, code: 'CSE 121', name: 'Programming' };
const active = { id: 'timer-a', courseId: course.id, startedAt: 1000, date: '2026-12-16' };

function session(id, courseId = course.id, method = 'manual') {
  return { id, courseId, date: '2026-12-16', seconds: 60, method, createdAt: 1000 };
}

function timecard(overrides = {}) {
  return { quarters: [quarter], courses: [course], sessions: [], active: null, ...overrides };
}

function memoryStorage() {
  const data = new Map();
  return {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key)
  };
}

function fakeServer(initial = null) {
  const user = { id: 'viewer-a', email: 'viewer@example.test' };
  let revision = initial ? '0' : null;
  let count = 0;
  let state = initial;
  const server = {
    beforePut: undefined,
    offline: false,
    get current() { return state; },
    createFetch: () => async (url, options) => {
      assert.equal(url, '/.netlify/functions/timecard');
      assert.equal(options.credentials, 'same-origin');
      if (server.offline) throw new TypeError('Offline');
      if (options.method === 'PUT') {
        assert.equal(options.headers['X-Timecard-User'], user.id);
        const put = JSON.parse(options.body);
        const beforePut = server.beforePut;
        server.beforePut = undefined;
        if (beforePut) await beforePut();
        if (revision !== put.revision) return new Response(undefined, { status: 409 });
        state = put.state;
        revision = String(++count);
      }
      return Response.json({ state, revision, user });
    }
  };
  return server;
}

function client(server, storage = memoryStorage()) {
  const statuses = [];
  const browser = createCloudSync({ fetcher: server.createFetch(), storage, locks: null, onStatus: next => statuses.push(next) });
  return { browser, statuses, storage };
}

test('merges independent additions and keeps deletions from either device', () => {
  const removedLocally = session('session-a');
  const removedRemotely = session('session-b');
  const firstAddition = session('session-c');
  const secondAddition = session('session-d');
  const base = timecard({ sessions: [removedLocally, removedRemotely] });
  const local = timecard({ sessions: [removedRemotely, firstAddition] });
  const remote = timecard({ sessions: [removedLocally, secondAddition] });
  assert.deepEqual(mergeTimecards(base, local, remote).sessions, [firstAddition, secondAddition]);
});

test('consolidates duplicate courses and reassigns both session and timer references', () => {
  const remoteCourse = { ...course, id: 'course-b', code: 'CSE121' };
  const local = timecard({ sessions: [session('manual-a')], active });
  const remote = timecard({ courses: [remoteCourse], sessions: [session('manual-b', remoteCourse.id)] });
  const merged = mergeTimecards(null, local, remote);
  assert.deepEqual(merged.courses, [remoteCourse]);
  assert.deepEqual(merged.sessions.map(entry => entry.courseId), [remoteCourse.id, remoteCourse.id]);
  assert.equal(merged.active.courseId, remoteCourse.id);
});

test('reconciles a new session with a remote course ID chosen during a prior upload', () => {
  const remoteCourse = { ...course, id: 'course-b' };
  const local = timecard({ sessions: [session('newer-session')] });
  const remote = timecard({ courses: [remoteCourse] });
  assert.equal(mergeTimecards(timecard(), local, remote).sessions[0].courseId, remoteCourse.id);
});

test('clocks out a timer once when two browsers stop it at different moments', () => {
  const firstStop = session('timer-a', course.id, 'timer');
  const laterStop = { ...firstStop, seconds: 81 };
  const merged = mergeTimecards(timecard({ active }), timecard({ sessions: [laterStop] }), timecard({ sessions: [firstStop] }));
  assert.equal(merged.active, null);
  assert.deepEqual(merged.sessions, [firstStop]);
});

test('uses the running timer from the first cloud write when two browsers clock in', () => {
  const second = { ...active, id: 'timer-b' };
  const merged = mergeTimecards(timecard(), timecard({ active: second }), timecard({ active }));
  assert.deepEqual(merged.active, active);
});

test('a second browser can clock out while the first can observe the result', async () => {
  const server = fakeServer(timecard());
  const a = client(server).browser;
  const b = client(server).browser;
  await Promise.all([a.sync(), b.sync()]);
  a.write({ ...a.read(), active, quarterId: quarter.id });
  await a.sync();
  await b.sync();
  assert.equal(b.read().active.id, active.id);
  const record = session(active.id, course.id, 'timer');
  b.write({ ...b.read(), active: null, sessions: [record] });
  await b.sync();
  await a.sync();
  assert.equal(a.read().active, null);
  assert.deepEqual(a.read().sessions, [record]);
  assert.equal(a.read().quarterId, quarter.id);
  assert.equal('quarterId' in server.current, false);
  a.clearAccount();
  b.clearAccount();
});

test('retries an optimistic conflict and keeps edits made during the upload', async () => {
  const server = fakeServer(timecard());
  const a = client(server).browser;
  const b = client(server).browser;
  await Promise.all([a.sync(), b.sync()]);
  a.write({ ...a.read(), sessions: [session('A')] });
  b.write({ ...b.read(), sessions: [session('B')] });

  server.beforePut = async () => {
    a.write({ ...a.read(), sessions: [session('A'), session('A2')] });
    await b.sync();
  };

  await a.sync();
  await a.sync();
  assert.deepEqual(server.current.sessions.map(entry => entry.id), ['A', 'A2', 'B']);
  a.clearAccount();
  b.clearAccount();
});

test('keeps offline account edits through reload and sends them after reconnecting', async () => {
  const server = fakeServer(timecard());
  const { browser, storage } = client(server);
  await browser.sync();
  server.offline = true;
  browser.write({ ...browser.read(), sessions: [session('offline-session')] });
  await browser.sync();

  const reopened = client(server, storage);
  await reopened.browser.sync();
  assert.equal(reopened.statuses.at(-1).state, 'offline');
  assert.deepEqual(reopened.browser.read().sessions, [session('offline-session')]);

  server.offline = false;
  await reopened.browser.sync();
  assert.deepEqual(server.current.sessions, [session('offline-session')]);
  browser.clearAccount();
  reopened.browser.clearAccount();
});

test('guest import is explicit, idempotent and preserves the original guest entries', async () => {
  const server = fakeServer(timecard({ sessions: [session('cloud')] }));
  const { browser, storage } = client(server);
  await browser.sync();
  const guest = timecard({ sessions: [session('guest')], quarterId: quarter.id });
  const original = JSON.stringify(guest);
  storage.setItem('husky-timecard-v1', original);
  assert.equal(await browser.importGuest(guest), true);
  assert.equal(await browser.importGuest(guest), false);
  await browser.sync();
  assert.deepEqual(server.current.sessions.map(entry => entry.id), ['cloud', 'guest']);
  assert.equal(storage.getItem('husky-timecard-v1'), original);
  browser.clearAccount();
});

test('ignores data from an in-flight request after a logout', async () => {
  let finishRequest;
  const response = new Promise(resolve => { finishRequest = resolve; });
  const statuses = [];
  const browser = createCloudSync({
    fetcher: () => response, storage: memoryStorage(), onStatus: next => statuses.push(next)
  });
  const pending = browser.sync();
  await Promise.resolve();
  browser.clearAccount();
  finishRequest(Response.json({ user: { id: 'old-account' }, revision: 'a', state: timecard() }));
  await pending;
  assert.equal(browser.user, null);
  assert.equal(browser.read(), null);
  assert.equal(statuses.at(-1).state, 'guest');
});
