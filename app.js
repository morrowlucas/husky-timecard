'use strict';

const STORAGE_KEY = 'husky-timecard-v1';
const seasons = ['Winter', 'Spring', 'Summer', 'Autumn'];
const byId = id => document.getElementById(id);
const quarterSelect = byId('quarter');
const timerCourse = byId('timer-course');
const sessionCourse = byId('session-course');
const dialog = byId('entry-dialog');
const entryForm = byId('entry-form');
const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const shortDateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const dayFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
let state;
let dialogAction;

function currentQuarter(date = new Date()) {
  const month = date.getMonth();
  const season = month >= 8 ? 'Autumn' : month >= 5 ? 'Summer' : month >= 2 ? 'Spring' : 'Winter';
  return { id: season + '-' + date.getFullYear(), season, year: date.getFullYear() };
}

function readState() {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw !== null) return JSON.parse(raw);
  const quarter = currentQuarter();
  return { quarterId: quarter.id, quarters: [quarter], courses: [], sessions: [], active: null };
}

function reportStorageError() {
  document.body.dataset.storageError = '';
  const notice = byId('notice');
  notice.textContent = 'Browser storage is unavailable. Changes can only be saved when storage is accessible.';
  notice.hidden = false;
}

// Read the latest copy before each write. Where supported, serialize writes from multiple tabs.
async function changeState(update) {
  const save = () => {
    let latest;
    try {
      latest = readState();
    } catch {
      reportStorageError();
      return false;
    }
    if (update(latest) === false) {
      state = latest;
      render();
      return false;
    }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(latest));
    } catch {
      reportStorageError();
      return false;
    }
    state = latest;
    delete document.body.dataset.storageError;
    byId('notice').hidden = true;
    render();
    return true;
  };

  return navigator.locks ? navigator.locks.request(STORAGE_KEY, save) : save();
}

function element(tag, className, content) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (content !== undefined) item.textContent = content;
  return item;
}

function options(select, items, label, selected, placeholder) {
  const list = items.map(item => new Option(label(item), item.id));
  if (placeholder !== undefined) list.unshift(new Option(placeholder, ''));
  select.replaceChildren(...list);
  if (list.some(item => item.value === selected)) select.value = selected;
}

function dateKey(date) {
  const parts = [date.getFullYear(), date.getMonth() + 1, date.getDate()];
  return parts.map(part => String(part).padStart(2, '0')).join('-');
}

function dateFromKey(key) {
  return new Date(key + 'T12:00:00');
}

function quarterLabel(quarter) {
  return quarter.season + ' ' + quarter.year;
}

function duration(seconds) {
  if (seconds < 60) return seconds === 0 ? '0m' : seconds + 's';
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return [hours ? hours + 'h' : '', minutes % 60 ? minutes % 60 + 'm' : ''].filter(Boolean).join(' ');
}

function elapsed(start) {
  return Math.max(0, Math.floor((Date.now() - start) / 1000));
}

function drawTimer() {
  const seconds = state.active ? elapsed(state.active.startedAt) : 0;
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  byId('timer').textContent = parts.map(value => String(value).padStart(2, '0')).join(':');
}

function renderTimer(courses) {
  const activeCourse = state.active && state.courses.find(course => course.id === state.active.courseId);
  const status = byId('timer-status');
  status.toggleAttribute('data-active', Boolean(activeCourse));
  status.replaceChildren(element('span'), document.createTextNode(activeCourse ? 'Clocked in' : 'Ready'));
  byId('timer-label').textContent = activeCourse
    ? 'Active course · ' + quarterLabel(state.quarters.find(quarter => quarter.id === activeCourse.quarterId))
    : 'Course';
  options(timerCourse, activeCourse ? [activeCourse] : courses, course => course.code, timerCourse.value,
    activeCourse || courses.length ? undefined : 'Add a course to start');
  timerCourse.disabled = Boolean(activeCourse) || !courses.length;
  byId('clock-button').textContent = activeCourse ? 'Clock out' : 'Clock in';
  byId('clock-button').disabled = !activeCourse && !courses.length;
  drawTimer();
}

function renderWeek(sessions) {
  const today = new Date();
  const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (today.getDay() + 6) % 7);
  const days = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(monday);
    date.setDate(date.getDate() + index);
    return { date, seconds: 0 };
  });
  for (const day of days) {
    day.seconds = sessions.filter(entry => entry.date === dateKey(day.date)).reduce((sum, entry) => sum + entry.seconds, 0);
  }
  const max = Math.max(1, ...days.map(day => day.seconds));
  byId('week-range').textContent = shortDateFormat.format(monday) + ' – ' + shortDateFormat.format(days[6].date);
  byId('week-total').textContent = duration(days.reduce((sum, day) => sum + day.seconds, 0));
  byId('week-chart').replaceChildren(...days.map(day => {
    const label = dayFormat.format(day.date);
    const column = element('div', 'day');
    column.classList.toggle('today', dateKey(day.date) === dateKey(today));
    column.setAttribute('role', 'img');
    column.setAttribute('aria-label', label + ', ' + duration(day.seconds));
    column.title = label + ', ' + duration(day.seconds);
    const track = element('div', 'bar-track');
    const bar = element('div', 'bar');
    bar.style.height = (day.seconds ? Math.max(4, 100 * day.seconds / max) : 0) + '%';
    track.append(bar);
    column.append(track, element('span', null, label));
    return column;
  }));
}

function renderCourses(courses, sessions) {
  byId('course-caption').textContent = courses.length + (courses.length === 1 ? ' course' : ' courses') + ' this quarter';
  byId('add-time').disabled = !courses.length;
  const cards = courses.map(course => {
    const card = element('article', 'panel course');
    const identity = element('div');
    identity.append(element('h3', null, course.code));
    if (course.name) identity.append(element('p', null, course.name));
    const seconds = sessions.filter(entry => entry.courseId === course.id).reduce((sum, entry) => sum + entry.seconds, 0);
    card.append(identity, element('strong', null, duration(seconds)));
    return card;
  });
  byId('course-list').replaceChildren(...(cards.length ? cards : [
    element('p', 'panel empty', 'Add your first course to start tracking study time.')
  ]));
}

function renderSessions(courses, sessions) {
  options(sessionCourse, courses, course => course.code, sessionCourse.value, 'All courses');
  sessionCourse.disabled = !courses.length;
  const entries = sessions.filter(entry => !sessionCourse.value || entry.courseId === sessionCourse.value);
  entries.sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
  byId('session-caption').textContent = entries.length + (entries.length === 1 ? ' session' : ' sessions') + ' · ' +
    duration(entries.reduce((sum, entry) => sum + entry.seconds, 0)) + ' logged';
  if (!entries.length) {
    byId('session-list').replaceChildren(element('p', 'empty', sessionCourse.value
      ? 'No sessions for this course yet.' : 'Clock in or add time to log a session.'));
    return;
  }

  const wrapper = element('div', 'table-scroll');
  const table = element('table');
  const header = table.createTHead().insertRow();
  for (const title of ['Date', 'Course', 'Duration', 'Method', 'Action']) {
    const cell = element('th', null, title);
    cell.scope = 'col';
    header.append(cell);
  }

  const courseNames = new Map(courses.map(course => [course.id, course.code]));
  const body = table.createTBody();
  for (const entry of entries) {
    const row = body.insertRow();
    row.insertCell().textContent = dateFormat.format(dateFromKey(entry.date));
    row.insertCell().textContent = courseNames.get(entry.courseId);
    row.insertCell().textContent = duration(entry.seconds);
    row.insertCell().textContent = entry.method === 'timer' ? 'Timer' : 'Manual';
    const remove = element('button', 'delete-button', 'Delete');
    remove.type = 'button';
    remove.setAttribute('aria-label', 'Delete ' + courseNames.get(entry.courseId) + ' session from ' +
      dateFormat.format(dateFromKey(entry.date)));
    remove.addEventListener('click', () => openDialog('delete', entry));
    row.insertCell().append(remove);
  }
  wrapper.append(table);
  byId('session-list').replaceChildren(wrapper);
}

function render() {
  const quarters = [...state.quarters].sort((a, b) => b.year - a.year || seasons.indexOf(b.season) - seasons.indexOf(a.season));
  options(quarterSelect, quarters, quarterLabel, state.quarterId);
  byId('quarter-heading').textContent = quarterLabel(quarters.find(quarter => quarter.id === state.quarterId));
  const courses = state.courses.filter(course => course.quarterId === state.quarterId)
    .sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }));
  const ids = new Set(courses.map(course => course.id));
  const sessions = state.sessions.filter(entry => ids.has(entry.courseId));
  renderTimer(courses);
  renderWeek(sessions);
  renderCourses(courses, sessions);
  renderSessions(courses, sessions);
}

function makeSession(courseId, date, seconds, method) {
  return { id: crypto.randomUUID(), courseId, date, seconds, method, createdAt: Date.now() };
}

function formError(message) {
  const error = byId('dialog-error');
  error.textContent = message;
  error.hidden = false;
  return false;
}

function openDialog(type, entry) {
  const quarterId = state.quarterId;
  const fields = byId('dialog-fields');
  const titles = { quarter: 'Add quarter', course: 'Add course', time: 'Add study time', delete: 'Delete session' };
  byId('dialog-title').textContent = titles[type];
  byId('submit-entry').textContent = type === 'delete' ? 'Delete session' : 'Save';
  byId('dialog-error').hidden = true;
  fields.replaceChildren(byId(type + '-fields').content.cloneNode(true));

  if (type === 'quarter') {
    const quarter = currentQuarter();
    byId('season').value = quarter.season;
    byId('year').value = quarter.year;
    dialogAction = (latest, data) => {
      const season = data.get('season');
      const year = Number(data.get('year'));
      const id = season + '-' + year;
      if (!latest.quarters.some(item => item.id === id)) latest.quarters.push({ id, season, year });
      latest.quarterId = id;
    };
  }

  if (type === 'course') {
    dialogAction = (latest, data) => {
      const code = data.get('code').trim().replace(/\s+/g, ' ').toUpperCase();
      if (!code) return formError('Enter a course code.');
      if (latest.courses.some(course => course.quarterId === quarterId && course.code === code)) {
        return formError('That course code already exists in this quarter.');
      }
      latest.courses.push({ id: crypto.randomUUID(), quarterId, code, name: data.get('name').trim() });
      latest.quarterId = quarterId;
    };
  }

  if (type === 'time') {
    const today = dateKey(new Date());
    byId('date').value = today;
    byId('date').max = today;
    options(byId('entry-course'), state.courses.filter(course => course.quarterId === quarterId),
      course => course.code, timerCourse.value);
    dialogAction = (latest, data) => {
      const seconds = (Number(data.get('hours')) * 60 + Number(data.get('minutes'))) * 60;
      if (seconds <= 0) return formError('Enter at least one minute of study time.');
      latest.sessions.push(makeSession(data.get('course'), data.get('date'), seconds, 'manual'));
      latest.quarterId = quarterId;
    };
  }

  if (type === 'delete') {
    dialogAction = latest => {
      latest.sessions = latest.sessions.filter(session => session.id !== entry.id);
    };
  }

  dialog.showModal();
  (fields.querySelector('input, select') || byId('cancel-entry')).focus();
}

byId('add-quarter').addEventListener('click', () => openDialog('quarter'));
byId('add-course').addEventListener('click', () => openDialog('course'));
byId('add-time').addEventListener('click', () => openDialog('time'));
byId('cancel-entry').addEventListener('click', () => dialog.close());
dialog.querySelector('.close-button').addEventListener('click', () => dialog.close());
entryForm.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = byId('submit-entry');
  if (submit.disabled) return;
  submit.disabled = true;
  const data = new FormData(entryForm);
  const action = dialogAction;
  try {
    byId('dialog-error').hidden = true;
    if (await changeState(latest => action(latest, data))) dialog.close();
    else if ('storageError' in document.body.dataset) formError('Could not save. Check browser storage and try again.');
  } finally {
    submit.disabled = false;
  }
});

quarterSelect.addEventListener('change', async () => {
  const quarterId = quarterSelect.value;
  if (!await changeState(latest => { latest.quarterId = quarterId; })) render();
});
sessionCourse.addEventListener('change', render);
byId('timer-form').addEventListener('submit', event => {
  event.preventDefault();
  const displayedStart = state.active?.startedAt;
  const courseId = timerCourse.value;
  changeState(latest => {
    if (latest.active?.startedAt !== displayedStart) return false;
    if (!latest.active) {
      if (!courseId) return false;
      latest.active = { courseId, startedAt: Date.now() };
      return;
    }
    const { startedAt, courseId: activeCourseId } = latest.active;
    latest.sessions.push(makeSession(activeCourseId, dateKey(new Date(startedAt)), Math.max(1, elapsed(startedAt)), 'timer'));
    latest.active = null;
  });
});

function updateNavigation() {
  for (const link of document.querySelectorAll('nav a')) {
    if (link.hash === (location.hash || '#overview')) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }
}

try {
  state = readState();
} catch {
  const quarter = currentQuarter();
  state = { quarterId: quarter.id, quarters: [quarter], courses: [], sessions: [], active: null };
  reportStorageError();
}

window.addEventListener('storage', event => {
  if (event.key !== STORAGE_KEY && event.key !== null) return;
  try {
    state = readState();
    render();
  } catch {
    reportStorageError();
  }
});
window.addEventListener('hashchange', updateNavigation);
updateNavigation();
render();
setInterval(drawTimer, 1000);
