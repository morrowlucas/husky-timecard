import { Buffer } from 'node:buffer';
import { getStore } from '@netlify/blobs';
import { getUser, verifyRequestOrigin } from '@netlify/identity';

const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const MAX_EPOCH = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
const SNAPSHOT_TOO_LARGE = Symbol('snapshot too large');
const seasons = new Set(['Winter', 'Spring', 'Summer', 'Autumn']);
const methods = new Set(['manual', 'timer']);

function json(value, status = 200, headers = {}) {
  return Response.json(value, {
    status,
    headers: {
      'Cache-Control': 'private, no-store',
      'Netlify-CDN-Cache-Control': 'no-store',
      ...headers
    }
  });
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
}

function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isTimestamp(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_EPOCH;
}

function collectRows(rows, maximum, normalize) {
  if (!Array.isArray(rows) || rows.length > maximum) return null;
  const records = new Map();
  for (const row of rows) {
    if (!isRecord(row) || !isId(row.id) || records.has(row.id)) return null;
    const normalized = normalize(row);
    if (!normalized) return null;
    records.set(row.id, normalized);
  }
  return records;
}

function normalizeSnapshot(state) {
  if (!isRecord(state)) return null;

  const quarters = collectRows(state.quarters, 500, ({ id, season, year }) => {
    if (!seasons.has(season) || !Number.isInteger(year) || year < 1900 || year > 9999
      || id !== season + '-' + year) return null;
    return { id, season, year };
  });
  if (!quarters) return null;

  const courses = collectRows(state.courses, 10000, ({ id, quarterId, code, name }) => {
    if (!quarters.has(quarterId) || typeof code !== 'string' || !code.trim() || code.length > 80
      || typeof name !== 'string' || name.length > 240) return null;
    return { id, quarterId, code, name };
  });
  if (!courses) return null;

  const sessions = collectRows(state.sessions, 50000, ({ id, courseId, date, seconds, method, createdAt }) => {
    if (!courses.has(courseId) || !isDate(date) || !Number.isSafeInteger(seconds) || seconds <= 0
      || !methods.has(method) || !isTimestamp(createdAt)) return null;
    return { id, courseId, date, seconds, method, createdAt };
  });
  if (!sessions) return null;

  let active = null;
  if (state.active !== null) {
    if (!isRecord(state.active)) return null;
    const { id, courseId, startedAt, date } = state.active;
    if (!courses.has(courseId) || !isTimestamp(startedAt) || (id !== undefined && !isId(id))
      || (date !== undefined && !isDate(date))) return null;
    active = { courseId, startedAt };
    if (id !== undefined) active.id = id;
    if (date !== undefined) active.date = date;
  }

  return {
    quarters: [...quarters.values()],
    courses: [...courses.values()],
    sessions: [...sessions.values()],
    active
  };
}

async function readPayload(request) {
  if (Number(request.headers.get('content-length')) > MAX_SNAPSHOT_BYTES) return SNAPSHOT_TOO_LARGE;
  if (!request.body) return null;

  const reader = request.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_SNAPSHOT_BYTES) {
        await reader.cancel();
        return SNAPSHOT_TOO_LARGE;
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

export function createTimecardHandler({ readUser, openStore, checkOrigin }) {
  return async request => {
    const { method } = request;
    if (method !== 'GET' && method !== 'PUT') {
      return json({ error: 'Method not allowed.' }, 405, { Allow: 'GET, PUT' });
    }

    try {
      const identity = await readUser();
      if (!identity?.id) return json({ error: 'Sign in to sync your timecard.' }, 401);
      const user = { id: identity.id, email: identity.email ?? null };
      const key = user.id;

      if (method === 'GET') {
        const record = await openStore().getWithMetadata(key, { type: 'json' });
        return json({ revision: record?.etag ?? null, state: record?.data ?? null, user });
      }
      if (request.headers.get('x-timecard-user') !== user.id) {
        return json({ error: 'The signed-in account changed. Reload before syncing.' }, 409);
      }
      try {
        checkOrigin(request);
      } catch {
        return json({ error: 'The request must come from this site.' }, 403);
      }

      const contentType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
      if (contentType !== 'application/json') return json({ error: 'Send a JSON timecard.' }, 415);

      const payload = await readPayload(request);
      if (payload === SNAPSHOT_TOO_LARGE) return json({ error: 'The timecard exceeds the sync size limit.' }, 413);
      if (!isRecord(payload)) return json({ error: 'Invalid timecard payload.' }, 400);

      const { revision } = payload;
      if (revision !== null && (typeof revision !== 'string' || !revision.length || revision.length > 256)) {
        return json({ error: 'Invalid timecard revision.' }, 400);
      }
      const state = normalizeSnapshot(payload.state);
      if (!state) return json({ error: 'Invalid timecard data.' }, 400);

      const store = openStore();
      const conflict = () => json({ error: 'The cloud timecard changed. Download it and try again.' }, 409);
      const savedRevision = revision === null ? null : await store.getMetadata(key);
      if (revision !== null && revision !== savedRevision?.etag) return conflict();
      const condition = savedRevision ? { onlyIfMatch: savedRevision.etag } : { onlyIfNew: true };
      const result = await store.setJSON(key, state, condition);
      if (!result.modified) return conflict();
      return json({ revision: result.etag, state, user });
    } catch {
      return json({ error: 'Cloud timecard storage is temporarily unavailable.' }, 503);
    }
  };
}

export default createTimecardHandler({
  readUser: getUser,
  openStore: () => getStore({ name: 'husky-timecards', consistency: 'strong' }),
  checkOrigin: verifyRequestOrigin
});
