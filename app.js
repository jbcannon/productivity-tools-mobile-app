// Compass phone page. Holds no data of its own: it reads a snapshot from a private
// GitHub repo and drops requests into that repo's inbox for the PC to apply.
'use strict';

const LAT = 31.32, LON = -84.33;          // Newton, GA
const HOT = 100, DANGER = 103, COLD = 32; // degrees F
const HOLD_MS = 6000;                     // how long a check-off can be undone before it is sent
const store = {
  get(k, fallback) { try { return JSON.parse(localStorage.getItem(k)) ?? fallback; } catch { return fallback; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
};

let snapshot = store.get('snapshot', null);
let weather = store.get('weather', null);
let outbox = store.get('outbox', []);     // requests made here, kept until the PC confirms them
let filter = store.get('filter', 'All');
let paperView = 'new';
let adding = null;                        // which + button has its form open
const draft = { type: '', text: '', date: '' };   // type '' is a Daily to-do
let showLater = false;
let openRow = null;                       // the task or paper currently expanded
let pcSeen = null;
let lastError = '';
let flushing = false;
const form = { day: 0, hours: 1, project: null, other: '', note: '', goal: true, extra: false, words: '', slides: '', code: '' };

// ---------------------------------------------------------------- page building
// Text always goes in as text, never as HTML.
function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) node[k] = v;
    else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v === true ? '' : v);
  }
  node.append(...kids.filter(k => k !== null && k !== undefined && k !== false));
  return node;
}
function svg(tag, attrs, ...kids) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  node.append(...kids);
  return node;
}
// Triangle points where the wind is going; the letters say where it comes from.
function arrow(from, deg) {
  return svg('svg', { viewBox: '-7 -4 62 62', class: 'arrow', role: 'img', 'aria-label': `Wind from ${from}` },
    svg('path', { d: 'M24 0 L48 46 L24 37 L0 46 Z', transform: `rotate(${(deg + 180) % 360} 24 27)` }),
    svg('text', { x: 24, y: 32, 'text-anchor': 'middle' }, from));
}
// Only ordinary web links become links.
function link(url, props, ...kids) {
  return /^https?:\/\//i.test(url || '') ? el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', ...props }, ...kids)
    : el('span', props, ...kids);
}

// ---------------------------------------------------------------- GitHub
const settings = () => store.get('settings', null);

async function gh(method, path, body, raw) {
  const s = settings();
  const res = await fetch(`https://api.github.com/repos/${s.repo}/contents/${path}`, {
    method, cache: 'no-store',
    headers: {
      Authorization: `Bearer ${s.token}`,
      Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 || res.status === 403) throw new Error('GitHub refused the key. It may have expired.');
  return res;
}

const b64 = text => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

async function loadSnapshot() {
  const [res, alive] = await Promise.all([gh('GET', 'snapshot.json', null, true), gh('GET', 'alive.json', null, true)]);
  if (res.status === 404) throw new Error('Nothing from the PC yet. Open Compass there once.');
  if (!res.ok) throw new Error(`GitHub answered ${res.status}.`);
  snapshot = await res.json();
  store.set('snapshot', snapshot);
  const beat = alive.ok ? (await alive.json()).at : null;
  pcSeen = beat && beat > snapshot.generatedAt ? beat : snapshot.generatedAt;
  // Anything the PC has confirmed can leave the outbox.
  const applied = new Map((snapshot.applied || []).map(a => [a.id, a]));
  const skipped = outbox.filter(q => applied.get(q.id)?.status === 'skipped');
  outbox = outbox.filter(q => !applied.has(q.id));
  store.set('outbox', outbox);
  if (skipped.length) {
    alert('Compass could not do this:\n' + skipped.map(q => `• ${q.label} (${applied.get(q.id).note || 'skipped'})`).join('\n'));
  }
}

async function flushOutbox() {
  if (flushing) return;
  flushing = true;
  try {
    for (const q of [...outbox]) {
      if (q.sent || Date.now() < (q.holdUntil || 0) || !outbox.includes(q)) continue;
      const { sent, holdUntil, label, ...request } = q;
      const res = await gh('PUT', `inbox/${q.id}.json`, { message: 'Phone request', content: b64(JSON.stringify(request)) });
      // 422 means this request is already there, which is fine.
      if (!res.ok && res.status !== 422) throw new Error(`GitHub answered ${res.status}.`);
      q.sent = true;
      store.set('outbox', outbox);
    }
  } finally {
    flushing = false;
  }
}

async function sync() {
  if (!settings()) return;
  try {
    await flushOutbox();
    await loadSnapshot();
    lastError = '';
  } catch (e) {
    lastError = e instanceof TypeError ? 'No connection. Showing the last copy.' : e.message;
  }
  render();
}

// Queue a request. `hold` leaves time to undo before it is sent.
function send(type, fields, label, hold = false) {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  outbox.push({ id, type, ...fields, label, created: new Date().toISOString(), holdUntil: hold ? Date.now() + HOLD_MS : 0 });
  store.set('outbox', outbox);
  if (hold) setTimeout(() => { sync(); render(); }, HOLD_MS + 100);
  render();
  sync();
}

function cancel(q) {
  outbox = outbox.filter(x => x !== q);
  store.set('outbox', outbox);
  render();
}

const pending = (type, match = {}) =>
  outbox.find(q => q.type === type && Object.entries(match).every(([k, v]) => q[k] === v));

// What to show under something with a request in flight.
function progress(q) {
  if (Date.now() < (q.holdUntil || 0)) {
    return el('button', { type: 'button', class: 'undo', onclick: e => { e.stopPropagation(); cancel(q); } }, 'Undo');
  }
  return el('div', { class: 'waiting' }, q.sent ? 'waiting for PC' : 'not sent yet');
}

function checkbox(q, label, check) {
  return el('input', { type: 'checkbox', class: 'check', checked: !!q, disabled: !!q, 'aria-label': `Done: ${label}`, onchange: check });
}

// ---------------------------------------------------------------- weather
function heatIndex(t, rh) {   // National Weather Service formula
  const simple = 0.5 * (t + 61 + (t - 68) * 1.2 + rh * 0.094);
  if ((simple + t) / 2 < 80) return simple;
  let v = -42.379 + 2.04901523 * t + 10.14333127 * rh - 0.22475541 * t * rh - 0.00683783 * t * t
    - 0.05481717 * rh * rh + 0.00122874 * t * t * rh + 0.00085282 * t * rh * rh - 0.00000199 * t * t * rh * rh;
  if (rh < 13 && t >= 80 && t <= 112) v -= ((13 - rh) / 4) * Math.sqrt((17 - Math.abs(t - 95)) / 17);
  else if (rh > 85 && t >= 80 && t <= 87) v += ((rh - 85) / 10) * ((87 - t) / 5);
  return v;
}
function windChill(t, mph) {  // National Weather Service formula
  if (t > 50 || mph <= 3) return t;
  const p = mph ** 0.16;
  return 35.74 + 0.6215 * t - 35.75 * p + 0.4275 * t * p;
}
const DIRS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

function buildWeather(data) {
  const h = data.hourly;
  return data.daily.time.map((date, i) => {
    let hi = -999, chill = 999, air = 999, chilled = false, u = 0, v = 0, speed = 0, n = 0;
    h.time.forEach((t, j) => {
      if (!t.startsWith(date)) return;
      const hour = +t.slice(11, 13), temp = h.temperature_2m[j], mph = h.wind_speed_10m[j];
      if (temp === null || mph === null) return;
      if (hour >= 7 && hour <= 17) {                // crews are out
        hi = Math.max(hi, heatIndex(temp, h.relative_humidity_2m[j]));
        const c = windChill(temp, mph);
        if (c < chill) { chill = c; chilled = c < temp; }
        air = Math.min(air, temp);
      }
      if (hour >= 16 && hour <= 21) {               // evening wind for hunting
        const rad = h.wind_direction_10m[j] * Math.PI / 180;
        u += mph * Math.sin(rad); v += mph * Math.cos(rad); speed += mph; n++;
      }
    });
    hi = Math.round(hi); chill = Math.round(chill);   // flag the number that is shown
    const kind = hi >= DANGER ? 'hot-d' : hi >= HOT ? 'hot' : chill <= COLD ? 'cold' : '';
    let feel = 'Comfortable';
    if (kind === 'hot-d') feel = `DANGER · Heat index ${hi}°`;
    else if (kind === 'hot') feel = `HOT · Heat index ${hi}°`;
    else if (kind === 'cold') feel = `COLD · ${chilled ? 'Wind chill' : 'Low'} ${chill}°`;
    else if (hi >= 80) feel = `Heat index ${hi}°`;
    else if (chill <= 50) feel = `${chilled ? 'Wind chill' : 'Morning low'} ${chill}°`;
    const dir = (Math.atan2(u, v) * 180 / Math.PI + 360) % 360;
    const avg = n ? speed / n : 0;
    const shifting = speed > 0 && Math.hypot(u, v) / speed < 0.5;
    return {
      date, kind, feel,
      high: Math.round(data.daily.temperature_2m_max[i]),
      low: Math.round(data.daily.temperature_2m_min[i]),
      rain: Math.round(data.daily.precipitation_probability_max[i] || 0),
      wind: n ? { deg: dir, from: DIRS[Math.round(dir / 45) % 8], mph: Math.round(avg), calm: avg < 1.5, shifting } : null,
    };
  });
}

async function loadWeather() {
  if (weather && Date.now() - weather.at < 30 * 60 * 1000) return;
  const q = new URLSearchParams({
    latitude: LAT, longitude: LON, forecast_days: '7', timezone: 'America/New_York',
    temperature_unit: 'fahrenheit', wind_speed_unit: 'mph',
    hourly: 'temperature_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m',
    daily: 'temperature_2m_max,temperature_2m_min,precipitation_probability_max',
  });
  try {
    const res = await fetch(`https://api.open-meteo.com/v1/forecast?${q}`);
    if (!res.ok) return;
    weather = { at: Date.now(), days: buildWeather(await res.json()) };
    store.set('weather', weather);
    render();
  } catch { /* keep the last forecast */ }
}

// ---------------------------------------------------------------- dates
const asDate = iso => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d); };
const isoDate = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const weekday = iso => asDate(iso).toLocaleDateString(undefined, { weekday: 'short' });
const today = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };
const daysFromToday = n => { const d = today(); d.setDate(d.getDate() + n); return d; };
const nice = iso => {
  const fmt = { weekday: 'short', month: 'short', day: 'numeric' };
  if (asDate(iso).getFullYear() !== today().getFullYear()) fmt.year = 'numeric';
  return asDate(iso).toLocaleDateString(undefined, fmt);
};
const forecast = () => (weather?.days || []).filter(d => asDate(d.date) >= today());

// ---------------------------------------------------------------- shared pieces
function weatherStrip() {
  const days = forecast();
  if (!days.length) return null;
  return el('a', { class: 'strip', href: '#weather', 'aria-label': 'Open the full weather forecast' },
    ...days.map(d => el('span', { class: d.kind },
      el('b', {}, weekday(d.date)), el('strong', {}, `${d.high}°`),
      d.wind && !d.wind.calm ? arrow(d.wind.from, d.wind.deg) : el('small', {}, 'calm'))));
}

function pills(options, current, choose, extra = '') {
  return el('div', { class: `pills ${extra}` }, ...options.map(([value, label]) =>
    el('button', { type: 'button', 'aria-pressed': String(value === current), onclick: () => { choose(value); render(); } }, label)));
}

// One checkable Daily to-do.
function todoRow(list, text) {
  const q = pending('complete_todo', { list, text, parent: '' });
  return el('div', { class: 'row line' },
    checkbox(q, text, () => send('complete_todo', { list, text, parent: '' }, text, true)),
    el('div', { class: `body ${q ? 'struck' : ''}` }, text),
    q ? progress(q) : null);
}
const waitingAdds = list => outbox.filter(q => q.type === 'add_todo' && q.list === list)
  .map(q => el('div', { class: 'row line' }, el('div', { class: 'body' }, q.text), progress(q)));

const empty = text => el('div', { class: 'row empty' }, text);

// ---------------------------------------------------------------- adding
const nextMonday = () => daysFromToday((8 - today().getDay()) % 7 || 7);   // as the PC defaults it

function openAdd(where) {
  adding = adding === where ? null : where;
  if (adding) {
    const last = store.get('lastProject', 'ADMIN');
    draft.type = where === 'daily' ? '' : (snapshot.projects || []).some(p => p.c === last) ? last : 'ADMIN';
    draft.date = isoDate(nextMonday());
  }
  render();
  document.getElementById('add-text')?.focus();
}

const heading = (label, where) => el('div', { class: 'head' }, el('h2', {}, label),
  el('button', { type: 'button', class: 'plus', 'aria-label': `Add to ${label}`, 'aria-expanded': String(adding === where), onclick: () => openAdd(where) }, '+'));

function closeAdd() { adding = null; draft.text = ''; }

function addForm() {
  const projects = snapshot.projects || [];
  const option = (value, label) => el('option', { value, selected: value === draft.type }, label);
  const group = (label, personal) => el('optgroup', { label },
    ...projects.filter(p => p.p === personal).map(p => option(p.c, `${p.i} ${p.c}`.trim())));
  const type = el('select', { id: 'add-type', 'aria-label': 'Type of task', onchange: e => { draft.type = e.target.value; e.target.blur(); render(); } },
    option('', 'Daily to-do'), group('Work', false), group('Personal', true));
  const text = el('input', { type: 'text', id: 'add-text', value: draft.text, placeholder: 'What needs doing?', 'aria-label': 'Task', maxlength: '300', autocomplete: 'off',
    oninput: e => { draft.text = e.target.value; } });

  const days = [[isoDate(today()), 'Today'], [isoDate(daysFromToday(1)), 'Tomorrow']];
  if (isoDate(nextMonday()) !== days[1][0]) days.push([isoDate(nextMonday()), 'Next Mon']);
  const due = draft.type ? [
    pills(days, draft.date, v => { draft.date = v; }),
    el('input', { type: 'date', id: 'add-date', value: draft.date, 'aria-label': 'Due date', onchange: e => { draft.date = e.target.value; e.target.blur(); render(); } }),
  ] : [];

  const submit = e => {
    e.preventDefault();
    const name = draft.text.trim().replace(/\s+/g, ' ');
    if (!name) { text.focus(); return; }
    if (draft.type && !draft.date) return;
    closeAdd();
    if (!draft.type) { send('add_todo', { list: 'daily', text: name }, name); return; }
    store.set('lastProject', draft.type);
    send('add_task', { c: draft.type, n: name.replaceAll('"', "'"), d: draft.date }, name);
  };
  return el('form', { class: 'box stack', onsubmit: submit }, type, text, ...due,
    el('div', { class: 'two' },
      el('button', { type: 'button', onclick: () => { closeAdd(); render(); } }, 'Cancel'),
      el('button', { type: 'submit', class: 'primary' }, 'Add')));
}

// ---------------------------------------------------------------- screens
function taskRow(t) {
  const ref = { c: t.c, n: t.n, d: t.d };
  const key = `task|${t.c}|${t.n}|${t.d}`;
  const done = pending('complete_task', ref);
  const moved = pending('move_task', ref);
  const open = openRow === key;
  const move = to => { openRow = null; send('move_task', { ...ref, to }, t.n); };
  const picker = el('input', { type: 'date', value: t.d, 'aria-label': 'New date' });
  return el('div', { class: 'row' },
    el('div', { class: 'line' },
      checkbox(done, t.n, () => send('complete_task', ref, t.n, true)),
      el('button', { type: 'button', class: 'body plain', 'aria-expanded': String(open), onclick: () => { openRow = open ? null : key; render(); } },
        el('span', { class: done ? 'struck' : '' }, t.n),
        el('span', { class: 'meta' }, `${t.c} · ${nice(t.d)}${moved ? ` → ${nice(moved.to)}` : ''}`)),
      done ? progress(done) : moved ? progress(moved) : null),
    open && !done && !moved ? el('div', { class: 'detail' },
      t.x ? el('div', { class: 'meta' }, t.x) : null,
      el('div', { class: 'moves' },
        el('button', { type: 'button', onclick: () => { const d = asDate(t.d) < today() ? today() : asDate(t.d); d.setDate(d.getDate() + 7); move(isoDate(d)); } }, '+1 week'),
        picker,
        el('button', { type: 'button', onclick: () => { if (picker.value && picker.value !== t.d) move(picker.value); } }, 'Move'))) : null);
}

function tasksScreen() {
  const out = [weatherStrip()];
  if (!snapshot) return out;
  const daily = [...(snapshot.lists.daily || []).map(it => todoRow('daily', it.t)), ...waitingAdds('daily')];
  out.push(heading('Daily to-do', 'daily'), adding === 'daily' ? addForm() : null,
    el('div', { class: 'card' }, ...(daily.length ? daily : [empty('Nothing here. Tap + to add.')])));
  out.push(heading('Timeline tasks', 'task'), adding === 'task' ? addForm() : null);
  const waiting = outbox.filter(q => q.type === 'add_task').map(q => el('div', { class: 'row line' },
    el('div', { class: 'body' }, el('div', {}, q.n), el('div', { class: 'meta' }, `${q.c} · ${nice(q.d)}`)), progress(q)));
  if (waiting.length) out.push(el('div', { class: 'card' }, ...waiting));
  out.push(pills([['All', 'All'], ['Work', 'Work'], ['Personal', 'Personal']], filter,
    v => { filter = v; store.set('filter', v); }));
  const tasks = snapshot.tasks.filter(t => filter === 'All' || (filter === 'Personal') === t.p);
  const groups = [
    ['Overdue', 'overdue', tasks.filter(t => asDate(t.d) < today())],
    ['Next 7 days', '', tasks.filter(t => asDate(t.d) >= today() && asDate(t.d) < daysFromToday(7))],
    ['Next 30 days', '', tasks.filter(t => asDate(t.d) >= daysFromToday(7) && asDate(t.d) < daysFromToday(30))],
  ];
  const later = tasks.filter(t => asDate(t.d) >= daysFromToday(30));
  if (showLater) groups.push(['Later', '', later]);
  for (const [label, cls, rows] of groups) {
    if (rows.length) out.push(el('h2', { class: cls }, label), el('div', { class: 'card' }, ...rows.map(taskRow)));
  }
  if (!showLater && later.length) {
    out.push(el('button', { type: 'button', class: 'more', onclick: () => { showLater = true; render(); } },
      `Show ${later.length} later tasks`));
  }
  return out;
}

function logScreen() {
  const log = snapshot?.log;
  if (!log) return [el('p', { class: 'empty' }, 'Waiting for the PC to send your log.')];
  const monday = daysFromToday(-((today().getDay() + 6) % 7));
  const waiting = outbox.filter(q => q.type === 'add_log');
  const all = [...log.entries, ...waiting.map(q => ({ d: q.date, h: q.hours, p: q.project, x: q.description, g: q.goal, q }))];
  const week = all.filter(e => asDate(e.d) >= monday);
  const hours = week.reduce((sum, e) => sum + (parseFloat(e.h) || 0), 0);
  const project = form.project ?? log.projects[0] ?? 'Other';

  const field = (name, props) => el('input', { id: `log-${name}`, value: form[name], oninput: e => { form[name] = e.target.value; }, ...props });
  const step = by => () => { form.hours = Math.min(12, Math.max(0.5, form.hours + by)); render(); };
  const save = () => {
    const name = project === 'Other' ? form.other.trim() : project;
    send('add_log', {
      date: isoDate(daysFromToday(-form.day)), hours: String(form.hours), project: name, description: form.note.trim(),
      goal: form.goal, words: form.words, slides: form.slides, code: form.code,
    }, `${name || 'Writing'} ${form.hours} h`);
    Object.assign(form, { note: '', other: '', words: '', slides: '', code: '', hours: 1 });
    render();
  };

  return [
    el('p', { class: 'hint' }, `This week: ${hours} h over ${new Set(week.map(e => e.d)).size} day(s)`),
    el('div', { class: 'box stack' },
      pills([[0, 'Today'], [1, 'Yesterday']], form.day, v => { form.day = v; }),
      el('div', { class: 'stepper' }, el('b', {}, 'Hours'),
        el('button', { type: 'button', 'aria-label': 'Fewer hours', onclick: step(-0.5) }, '−'),
        el('strong', {}, String(form.hours)),
        el('button', { type: 'button', 'aria-label': 'More hours', onclick: step(0.5) }, '+')),
      pills([...log.projects, 'Other'].map(p => [p, p]), project, v => { form.project = v; }, 'wrap'),
      project === 'Other' ? field('other', { placeholder: 'Project name', 'aria-label': 'Project name', maxlength: '60' }) : null,
      field('note', { placeholder: 'What did you work on?', 'aria-label': 'What did you work on', maxlength: '300' }),
      el('button', { type: 'button', class: form.goal ? 'goal on' : 'goal', 'aria-pressed': String(form.goal), onclick: () => { form.goal = !form.goal; render(); } },
        form.goal ? '✓ Goal met' : 'Goal not met'),
      el('button', { type: 'button', class: 'link', onclick: () => { form.extra = !form.extra; render(); } },
        form.extra ? 'Hide words, slides and code' : 'Add words, slides or code'),
      form.extra ? el('div', { class: 'three' }, ...['words', 'slides', 'code'].map(n =>
        field(n, { type: 'number', inputmode: 'numeric', min: '0', placeholder: n[0].toUpperCase() + n.slice(1), 'aria-label': n }))) : null,
      el('button', { type: 'button', class: 'primary', onclick: save }, 'Save entry')),
    el('h2', {}, 'Recent'),
    el('div', { class: 'card' }, ...(all.length ? all.sort((a, b) => b.d.localeCompare(a.d)).slice(0, 10).map(e =>
      el('div', { class: 'row line' },
        el('div', { class: 'body' }, el('div', {}, `${e.p || 'No project'} · ${e.h || '?'} h`),
          el('div', { class: 'meta' }, [nice(e.d), e.x, e.g ? 'goal met' : ''].filter(Boolean).join(' · '))),
        e.q ? progress(e.q) : null)) : [empty('No entries yet.')])),
  ];
}

const byline = p => [p.a, p.y, p.j].filter(Boolean).join(' · ');

function suggestionCard(p) {
  const added = pending('queue_paper', { paper: p.id });
  const gone = pending('dismiss_paper', { paper: p.id });
  const q = added || gone;
  return el('article', { class: 'box stack' },
    el('div', { class: 'meta' }, byline(p)),
    link(p.l, { class: 'ptitle' }, `${p.t} ↗`),
    p.summary ? el('div', { class: 'summary' }, p.summary) : null,
    p.why ? el('div', { class: 'why' }, p.why) : null,
    q ? el('div', { class: 'line' }, el('div', { class: 'body' }, added ? 'Adding to your queue' : 'Dismissed'), progress(q))
      : el('div', { class: 'two' },
        el('button', { type: 'button', class: 'green', onclick: () => send('queue_paper', { paper: p.id }, p.t) }, '+ Queue'),
        el('button', { type: 'button', onclick: () => send('dismiss_paper', { paper: p.id }, p.t, true) }, 'Not for me')));
}

function queueRow(p) {
  const key = `paper|${p.k}`;
  const q = pending('read_paper', { key: p.k });
  const open = openRow === key;
  return el('div', { class: 'row' },
    el('div', { class: 'line' },
      el('button', { type: 'button', class: 'body plain', 'aria-expanded': String(open), onclick: () => { openRow = open ? null : key; render(); } },
        el('span', { class: q ? 'struck' : '' }, p.t), el('span', { class: 'meta' }, byline(p))),
      q ? progress(q) : link(p.l, { class: 'openbtn' }, 'Open ↗')),
    open ? el('div', { class: 'detail' },
      el('div', { class: 'summary' }, p.abstract || 'No abstract saved.'),
      p.notes ? el('div', { class: 'why' }, `Notes: ${p.notes}`) : null,
      p.hasNotes ? el('div', { class: 'meta' }, 'Has notes, so finish it on the PC to send them to Zotero.')
        : !q ? el('button', { type: 'button', onclick: () => { openRow = null; send('read_paper', { key: p.k }, p.t, true); } }, 'Mark as read') : null) : null);
}

// Asks the PC to run the same search as Discover's "Refresh now".
function paperFinder(data) {
  const q = pending('refresh_papers');
  if (q) return el('div', { class: 'box line' }, el('div', { class: 'body' }, 'Asking the PC for new papers'), progress(q));
  if (data.finding) return el('p', { class: 'hint' }, 'The PC is looking for new papers. This takes a few minutes.');
  return el('div', { class: 'stack' },
    el('button', { type: 'button', class: 'primary', onclick: () => send('refresh_papers', {}, 'Get new papers') }, 'Get new papers'),
    data.checked ? el('p', { class: 'hint' }, `Last checked ${nice(data.checked)}`) : null);
}

function papersScreen() {
  const data = snapshot?.papers;
  if (!data) return [el('p', { class: 'empty' }, 'Waiting for the PC to send your papers.')];
  const count = data.queue.reduce((n, g) => n + g.items.length, 0);
  const out = [pills([['new', `Suggestions (${data.suggestions.length})`], ['queue', `My queue (${count})`]], paperView, v => { paperView = v; })];
  if (paperView === 'new') {
    out.push(paperFinder(data));
    out.push(...(data.suggestions.length ? data.suggestions.map(suggestionCard) : [el('p', { class: 'empty' }, 'No suggestions right now.')]));
  } else {
    for (const g of data.queue) out.push(el('h2', {}, g.name), el('div', { class: 'card' }, ...g.items.map(queueRow)));
  }
  return out;
}

// Just enough markdown for a recipe. Text goes in as text, never as HTML.
function inline(text) {
  return text.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/).filter(Boolean).map(part =>
    part.startsWith('**') && part.length > 4 ? el('b', {}, part.slice(2, -2))
      : part.startsWith('*') && part.length > 2 && part.endsWith('*') ? el('i', {}, part.slice(1, -1)) : part);
}
function markdown(md) {
  const out = [];
  let list = null;
  for (const raw of md.split(/\r?\n/)) {
    const line = raw.trim();
    const item = line.match(/^(?:([-*])|\d+\.)\s+(.*)$/);
    if (item) {
      const tag = item[1] ? 'ul' : 'ol';
      if (list?.tagName.toLowerCase() !== tag) { list = el(tag); out.push(list); }
      list.append(el('li', {}, ...inline(item[2])));
      continue;
    }
    list = null;
    if (!line) continue;
    const head = line.match(/^(#{1,6})\s+(.*)$/);
    out.push(head ? el(out.length ? 'h3' : 'h2', {}, ...inline(head[2])) : el('p', {}, ...inline(line)));
  }
  return out;
}

// Adjustments made while cooking. Unsent text is kept on the phone until added.
function recipeNotes(r) {
  const key = `note|${r.f}`;
  const waiting = outbox.filter(q => q.type === 'recipe_note' && q.file === r.f);
  const rows = [...(r.notes || []).map(n => el('div', { class: 'row' }, n)),
    ...waiting.map(q => el('div', { class: 'row line' }, el('div', { class: 'body' }, q.text), progress(q)))];
  const box = el('textarea', { id: 'recipe-note', rows: '3', maxlength: '500', 'aria-label': 'New note',
    placeholder: 'Adjustment or note', oninput: e => store.set(key, e.target.value) });
  box.value = store.get(key, '');
  return el('div', { class: 'stack' },
    rows.length ? el('div', { class: 'card' }, ...rows) : null, box,
    el('button', { type: 'button', class: 'primary', onclick: () => {
      const text = box.value.trim().replace(/\s+/g, ' ');
      if (!text) { box.focus(); return; }
      store.set(key, '');
      box.value = '';
      box.blur();
      send('recipe_note', { file: r.f, text }, text);
    } }, 'Add note'));
}

function recipeScreen() {
  const all = snapshot?.recipes;
  if (!all) return [el('p', { class: 'empty' }, 'Waiting for the PC to send your recipe.')];
  // Once deleted here, show next week's at once, even before the PC catches up.
  const q = all[0] && pending('delete_recipe', { file: all[0].f });
  const shown = q ? all[1] : all[0];
  const out = [];
  if (q) out.push(el('div', { class: 'box line' }, el('div', { class: 'body' }, `Deleting ${all[0].t}`), progress(q)));
  if (!shown) {
    out.push(el('p', { class: 'empty' }, 'No recipe planned yet.'));
    return out;
  }
  out.push(el('article', { class: 'box recipe' }, ...markdown(shown.md)));
  out.push(el('h2', {}, 'My notes'), recipeNotes(shown));
  if (!q) {
    out.push(el('p', { class: 'hint' }, all[1] ? `Next: ${all[1].t}` : 'Nothing planned after this one.'),
      el('button', { type: 'button', class: 'more', onclick: () => {
        if (confirm(`Are you sure? Delete "${shown.t}" and load the next one?`)) send('delete_recipe', { file: shown.f }, shown.t);
      } }, 'Delete and load next'));
  }
  return out;
}

function weatherScreen() {
  const days = forecast();
  if (!days.length) return [el('p', { class: 'empty' }, 'No forecast yet. Check your connection.')];
  return [
    el('p', { class: 'hint' }, 'Temperatures: high and low. Feel: worst between 7 AM and 5 PM. Wind: 4 to 9 PM.'),
    ...days.map(d => el('div', { class: `day ${d.kind}` },
      el('div', {}, el('b', {}, weekday(d.date)), el('div', { class: 'meta' }, `Rain ${d.rain}%`)),
      el('div', {}, el('div', { class: 'temps' }, `${d.high}° / ${d.low}°`), el('div', { class: 'feel' }, d.feel)),
      el('div', { class: 'wind' },
        d.wind && !d.wind.calm ? arrow(d.wind.from, d.wind.deg) : null,
        !d.wind ? '' : d.wind.calm ? 'calm' : `${d.wind.mph} mph${d.wind.shifting ? ' · shifting' : ''}`))),
    el('p', { class: 'hint' }, 'The triangle points where the wind is going, which is where your scent drifts. The letters inside say where it comes from. North is up.'),
  ];
}

function setupScreen() {
  const repo = el('input', { id: 'repo', value: 'jbcannon/productivity-tools-mobile', autocomplete: 'off', autocapitalize: 'off' });
  const token = el('input', { id: 'token', type: 'password', autocomplete: 'off' });
  return [el('form', {
    class: 'setup',
    onsubmit: e => {
      e.preventDefault();
      if (!token.value.trim()) return;
      store.set('settings', { repo: repo.value.trim(), token: token.value.trim() });
      location.hash = '#tasks';
      render();
      sync();
    },
  },
    el('p', {}, 'Paste the GitHub access key once. It stays on this phone only.'),
    el('label', { for: 'repo' }, 'Repository'), repo,
    el('label', { for: 'token' }, 'Access key'), token,
    el('button', { type: 'submit', class: 'primary' }, 'Connect'))];
}

function status() {
  const node = document.getElementById('status');
  node.className = lastError ? 'bad' : '';
  if (lastError) { node.textContent = lastError; return; }
  if (!snapshot) { node.textContent = settings() ? 'Loading…' : ''; return; }
  const at = new Date(pcSeen || snapshot.generatedAt);
  const sameDay = at.toDateString() === new Date().toDateString();
  node.textContent = 'PC last synced ' + at.toLocaleString([], sameDay
    ? { hour: 'numeric', minute: '2-digit' }
    : { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

const SCREENS = {
  tasks: [tasksScreen, 'Tasks'], log: [logScreen, 'Writing Log'],
  papers: [papersScreen, 'Papers'], recipe: [recipeScreen, 'Recipe'], weather: [weatherScreen, 'Weather'], setup: [setupScreen, 'Compass'],
};

function render() {
  const view = document.getElementById('view');
  const setup = !settings();
  const page = setup ? 'setup' : (SCREENS[location.hash.slice(1)] ? location.hash.slice(1) : 'tasks');
  // Don't rebuild the screen under someone's fingers while a field has focus.
  const active = document.activeElement;
  const typing = (active?.tagName === 'INPUT' && active.type !== 'checkbox') || active?.tagName === 'TEXTAREA' ? active.id : '';
  if (setup && typing) return;
  if (active?.type === 'date' || active?.tagName === 'SELECT') return;
  const scroll = view.scrollTop;
  view.replaceChildren(...SCREENS[page][0]().filter(Boolean));
  view.scrollTop = scroll;
  if (typing) {
    const field = document.getElementById(typing);
    field?.focus();
    if (field?.type === 'text' || field?.type === 'textarea') field.setSelectionRange(field.value.length, field.value.length);
  }
  document.getElementById('title').textContent = SCREENS[page][1];
  for (const a of document.querySelectorAll('#nav a')) {
    a.removeAttribute('aria-current');
    if (a.getAttribute('href') === `#${page === 'weather' ? 'tasks' : page}`) a.setAttribute('aria-current', 'page');
  }
  status();
}

document.getElementById('refresh').onclick = () => { if (weather) weather.at = 0; loadWeather(); sync(); };
addEventListener('hashchange', () => { openRow = null; document.getElementById('view').scrollTop = 0; render(); });
addEventListener('online', sync);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { loadWeather(); sync(); } });
setInterval(() => { if (!document.hidden) sync(); }, 60 * 1000);

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
render();
loadWeather();
sync();
