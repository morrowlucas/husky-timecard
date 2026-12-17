const ACCOUNT_MARKER = 'husky-timecard-cloud-account-v1';
const ACCOUNT_PREFIX = 'husky-timecard-cloud-v1:';
const SYNC_LOCK = 'husky-timecard-cloud-request-v1';
const ENDPOINT = '/.netlify/functions/timecard';

function emptyTimecard() {
  return { quarters: [], courses: [], sessions: [], active: null };
}

function cloudData(value) {
  if (!value) return emptyTimecard();
  const { quarters, courses, sessions, active } = value;
  return { quarters, courses, sessions, active };
}

function sameRecord(left, right) {
  if (left === right) return true;
  if (!left || !right) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => left[key] === right[key]);
}

function sorted(records) {
  return [...records].sort((left, right) => {
    if (left.id < right.id) return -1;
    if (left.id > right.id) return 1;
    return 0;
  });
}

function sameRows(left, right) {
  if (left.length !== right.length) return false;
  const other = new Map(right.map(row => [row.id, row]));
  return left.every(row => sameRecord(row, other.get(row.id)));
}

function sameTimecard(left, right) {
  return sameRows(left.quarters, right.quarters) &&
    sameRows(left.courses, right.courses) &&
    sameRows(left.sessions, right.sessions) &&
    sameRecord(left.active, right.active);
}

function mergeRows(base, local, remote) {
  const original = new Map(base.map(row => [row.id, row]));
  const edited = new Map(local.map(row => [row.id, row]));
  const merged = new Map(remote.map(row => [row.id, row]));
  for (const id of original.keys()) {
    if (!edited.has(id)) merged.delete(id);
  }
  for (const [id, row] of edited) {
    const previous = original.get(id);
    if (sameRecord(previous, row)) continue;
    // The first completed write wins when two devices produce the same new timer session.
    if (previous || !merged.has(id)) merged.set(id, row);
  }
  return sorted(merged.values());
}

function courseKey(course) {
  const code = course.code.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  return course.quarterId + ':' + code;
}

function consolidateCourses(courses, base, local, remote) {
  const remotelySaved = new Set(remote.map(course => course.id));
  const grouped = new Map();
  for (const course of courses) {
    const key = courseKey(course);
    if (!grouped.has(key) || remotelySaved.has(course.id)) grouped.set(key, course);
  }
  const aliases = new Map();
  for (const course of [...base, ...local, ...remote]) {
    const chosen = grouped.get(courseKey(course));
    if (chosen) aliases.set(course.id, chosen.id);
  }
  return { courses: sorted(grouped.values()), aliases };
}

function remapCourse(record, aliases) {
  if (!record) return record;
  const courseId = aliases.get(record.courseId);
  return courseId && courseId !== record.courseId ? { ...record, courseId } : record;
}

function timerId(active) {
  return active && (active.id || active.courseId + ':' + active.startedAt);
}

function timerConflict(base, local, remote) {
  return timerId(local) !== timerId(base) && timerId(remote) !== timerId(base) &&
    timerId(local) !== timerId(remote);
}

export function mergeTimecards(base, local, remote) {
  base = cloudData(base);
  local = cloudData(local);
  remote = cloudData(remote);
  const { courses, aliases } = consolidateCourses(
    mergeRows(base.courses, local.courses, remote.courses), base.courses, local.courses, remote.courses
  );
  const useLocalTimer = timerId(local.active) !== timerId(base.active) &&
    timerId(remote.active) === timerId(base.active);
  return {
    quarters: mergeRows(base.quarters, local.quarters, remote.quarters),
    courses,
    sessions: mergeRows(base.sessions, local.sessions, remote.sessions).map(entry => remapCourse(entry, aliases)),
    active: remapCourse(useLocalTimer ? local.active : remote.active, aliases)
  };
}

function getBrowserStorage() {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function blankEnvelope() {
  return { base: emptyTimecard(), local: emptyTimecard(), imported: false };
}

class SyncError extends Error {}

export function createCloudSync({
  onChange,
  onStatus,
  fetcher = globalThis.fetch,
  storage = getBrowserStorage(),
  locks = globalThis.navigator?.locks
}) {
  let user = null;
  let epoch = 0;
  let inFlight;
  let controller;
  let scheduled;

  function accountKey() {
    return user ? ACCOUNT_PREFIX + encodeURIComponent(user.id) : null;
  }

  function marker() {
    const raw = storage?.getItem(ACCOUNT_MARKER);
    if (!raw) return null;
    const value = JSON.parse(raw);
    return typeof value?.id === 'string' ? value : null;
  }

  function readEnvelope(key) {
    const raw = storage?.getItem(key);
    return raw ? JSON.parse(raw) : blankEnvelope();
  }

  function saveEnvelope(key, data) {
    if (!storage) throw new SyncError('Cloud sync needs access to browser storage.');
    storage.setItem(key, JSON.stringify(data));
  }

  function status(state, message) {
    onStatus?.({ state, message });
  }

  function withLock(name, work) {
    return locks ? locks.request(name, work) : Promise.resolve().then(work);
  }

  function changeAccount(next) {
    const changed = user?.id !== next?.id || user?.email !== next?.email;
    user = next;
    if (changed) onChange?.();
  }

  function clearAccount() {
    epoch++;
    controller?.abort();
    clearTimeout(scheduled);
    try {
      storage?.removeItem(ACCOUNT_MARKER);
    } finally {
      changeAccount(null);
      status('guest', '');
    }
  }

  function schedule() {
    clearTimeout(scheduled);
    scheduled = setTimeout(sync, 120);
  }

  function read() {
    const key = accountKey();
    return key ? readEnvelope(key).local : null;
  }

  function write(appState) {
    const key = accountKey();
    if (!key) throw new SyncError('The cloud account is signed out.');
    const previous = readEnvelope(key);
    const local = { ...cloudData(appState), quarterId: appState.quarterId };
    saveEnvelope(key, { ...previous, local });
    schedule();
  }

  async function importGuest(guestState) {
    const key = accountKey();
    if (!key) return false;
    const imported = await withLock(key, () => {
      if (accountKey() !== key) return false;
      const current = readEnvelope(key);
      if (current.imported) return false;
      const local = mergeTimecards(null, guestState, current.local);
      local.quarterId = current.local.quarterId || guestState.quarterId;
      saveEnvelope(key, { ...current, local, imported: true });
      return true;
    });
    if (imported && accountKey() === key) {
      onChange?.();
      schedule();
    }
    return imported;
  }

  function storageChanged(key) {
    if (key === accountKey() && key) onChange?.();
    if (key !== ACCOUNT_MARKER && key !== null) return;
    const remembered = marker();
    if (remembered?.id === user?.id) return;
    epoch++;
    controller?.abort();
    changeAccount(null);
    if (remembered) schedule();
    else status('guest', '');
  }

  async function request(method, signal, expectedUser, payload) {
    const headers = { Accept: 'application/json' };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['X-Timecard-User'] = expectedUser;
    }
    const deadline = AbortSignal.timeout?.(12_000);
    const requestSignal = deadline && AbortSignal.any ? AbortSignal.any([signal, deadline]) : signal;
    const response = await fetcher(ENDPOINT, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers,
      signal: requestSignal,
      body: payload ? JSON.stringify(payload) : undefined
    });
    if (response.status === 401) return { loggedOut: true };
    if (response.status === 409) return { conflict: true };
    if (!response.ok) throw new SyncError('Cloud sync is unavailable. Your browser copy is still saved.');
    const result = await response.json();
    if (typeof result.user?.id !== 'string') {
      throw new SyncError('The cloud service returned an invalid account.');
    }
    return result;
  }

  async function syncAccount(runEpoch, signal) {
    const isCurrent = () => runEpoch === epoch;
    if (!isCurrent()) return;
    status(user ? 'syncing' : 'checking', user ? 'Syncing…' : 'Checking sign-in…');
    for (let attempt = 0; attempt < 4; attempt++) {
      const remote = await request('GET', signal);
      if (!isCurrent()) return;
      if (remote.loggedOut) {
        clearAccount();
        return;
      }
      if (remote.conflict) continue;
      const { id, email } = remote.user;
      const remembered = marker();
      if (remembered?.id !== id || remembered?.email !== email) {
        storage?.setItem(ACCOUNT_MARKER, JSON.stringify({ id, email }));
      }
      changeAccount({ id, email });
      const key = accountKey();
      const sent = await withLock(key, () => readEnvelope(key));
      if (!isCurrent()) return;
      const candidate = mergeTimecards(sent.base, sent.local, remote.state);
      const isConflictingTimer = timerConflict(sent.base.active, sent.local.active, remote.state?.active || null);
      let confirmed = cloudData(remote.state);
      if (!sameTimecard(candidate, confirmed)) {
        const result = await request('PUT', signal, id, { revision: remote.revision, state: candidate });
        if (!isCurrent()) return;
        if (result.loggedOut) {
          clearAccount();
          return;
        }
        if (result.conflict || result.user.id !== id) continue;
        confirmed = cloudData(result.state);
      }

      const changes = await withLock(key, () => {
        if (!isCurrent()) return;
        const current = readEnvelope(key);
        const local = mergeTimecards(sent.local, current.local, confirmed);
        local.quarterId = current.local.quarterId;
        const localChanged = !sameTimecard(local, current.local);
        if (localChanged || !sameTimecard(confirmed, current.base)) {
          saveEnvelope(key, { ...current, base: confirmed, local });
        }
        return { pending: !sameTimecard(local, confirmed), localChanged };
      });
      if (!isCurrent()) return;
      if (changes?.localChanged) onChange?.();
      if (changes?.pending) {
        status('syncing', 'Syncing…');
        schedule();
      } else {
        status('synced', isConflictingTimer ? 'Another device changed the running timer first.' : 'Synced');
      }
      return;
    }
    throw new SyncError('Your changes are saved in this browser. Cloud sync will retry.');
  }

  function sync() {
    clearTimeout(scheduled);
    if (inFlight) return inFlight;
    const runEpoch = epoch;
    controller = new AbortController();
    const signal = controller.signal;
    inFlight = withLock(SYNC_LOCK, () => syncAccount(runEpoch, signal))
      .catch(error => {
        if (epoch !== runEpoch) return;
        if (!user) {
          try {
            changeAccount(marker());
          } catch {
            // Keep the guest timecard available if the browser cache cannot be read.
          }
        }
        status(error instanceof SyncError ? 'error' : 'offline',
          error instanceof SyncError ? error.message : 'Connection lost. Your browser copy is still saved.');
      })
      .finally(() => {
        inFlight = undefined;
        controller = undefined;
      });
    return inFlight;
  }

  return {
    get user() { return user; },
    get key() { return accountKey(); },
    get hasImportedGuest() { return user ? readEnvelope(accountKey()).imported : false; },
    read, write, importGuest, sync, clearAccount, storageChanged
  };
}
