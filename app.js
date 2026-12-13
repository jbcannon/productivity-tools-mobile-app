// Compass phone page. Holds no data of its own: it reads a snapshot from a private
// GitHub repo and drops requests into that repo's inbox for the PC to apply.
'use strict';

const LISTS = { daily: 'Daily', focal: 'Focal', incubator: 'Incubator' };
const LAT = 31.32, LON = -84.33;          // Newton, GA
const HOT = 100, DANGER = 103, COLD = 32; // degrees F
const store = {
  get(k, fallback) { try { return JSON.parse(localStorage.getItem(k)) ?? fallback; } catch { return fallback; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
};

let snapshot = store.get('snapshot', null);
let weather = store.get('weather', null);
let outbox = store.get('outbox', []);     // requests made here, kept until the PC confirms them
let filter = store.get('filter', 'All');
let target = 'daily';
let showLater = false;
let lastError = '';
let flushing = false;

// ---------------------------------------------------------------- page building
// Text always goes in as text, never as HTML.
function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'onclick' || k === 'onsubmit') node[k] = v;
    else if (v !== undefined && v !== null) node.setAttribute(k, v);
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
  const res = await gh('GET', 'snapshot.json', null, true);
  if (res.status === 404) throw new Error('Nothing from the PC yet. Open Compass there once.');
  if (!res.ok) throw new Error(`GitHub answered ${res.status}.`);
  snapshot = await res.json();
  store.set('snapshot', snapshot);
  // Anything the PC has confirmed can leave the outbox.
  const applied = new Map((snapshot.applied || []).map(a => [a.id, a]));
  const skipped = outbox.filter(q => applied.get(q.id)?.status === 'skipped');
  outbox = outbox.filter(q => !applied.has(q.id));
  store.set('outbox', outbox);
  if (skipped.length) {
    alert('Compass could not add:\n' + skipped.map(q => `• ${q.text} (${applied.get(q.id).note || 'skipped'})`).join('\n'));
  }
}

async function flushOutbox() {
  if (flushing) return;
  flushing = true;
  try {
    for (const q of outbox.filter(q => !q.sent)) {
      const { sent, ...request } = q;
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

function addTodo(text) {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  outbox.push({ id, type: 'add_todo', list: target, text, created: new Date().toISOString() });
  store.set('outbox', outbox);
  render();
  sync();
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
    if (kind === 'hot-d') feel = `DANGER · Heat index ${Math.round(hi)}°`;
    else if (kind === 'hot') feel = `HOT · Heat index ${Math.round(hi)}°`;
    else if (kind === 'cold') feel = `COLD · ${chilled ? 'Wind chill' : 'Low'} ${Math.round(chill)}°`;
    else if (hi >= 80) feel = `Heat index ${Math.round(hi)}°`;
    else if (chill <= 50) feel = `${chilled ? 'Wind chill' : 'Morning low'} ${Math.round(chill)}°`;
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

const asDate = iso => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d); };
const weekday = iso => asDate(iso).toLocaleDateString(undefined, { weekday: 'short' });
const today = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };
const forecast = () => (weather?.days || []).filter(d => asDate(d.date) >= today());

// ---------------------------------------------------------------- screens
function weatherStrip() {
  const days = forecast();
  if (!days.length) return null;
  return el('a', { class: 'strip', href: '#weather', 'aria-label': 'Open the full weather forecast' },
    ...days.map(d => el('span', { class: d.kind },
      el('b', {}, weekday(d.date)), el('strong', {}, `${d.high}°`),
      d.wind && !d.wind.calm ? arrow(d.wind.from, d.wind.deg) : el('small', {}, 'calm'))));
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

function pills(options, current, choose) {
  return el('div', { class: 'pills' }, ...options.map(([value, label]) =>
    el('button', { type: 'button', 'aria-pressed': String(value === current), onclick: () => { choose(value); render(); } }, label)));
}

function tasksScreen() {
  const out = [weatherStrip(), pills([['All', 'All'], ['Work', 'Work'], ['Personal', 'Personal']], filter,
    v => { filter = v; store.set('filter', v); })];
  if (!snapshot) return out;
  const tasks = snapshot.tasks.filter(t => filter === 'All' || (filter === 'Personal') === t.p);
  const day = n => { const d = today(); d.setDate(d.getDate() + n); return d; };
  const groups = [
    ['Overdue', 'overdue', tasks.filter(t => asDate(t.d) < day(0))],
    ['Next 7 days', '', tasks.filter(t => asDate(t.d) >= day(0) && asDate(t.d) < day(7))],
    ['Next 30 days', '', tasks.filter(t => asDate(t.d) >= day(7) && asDate(t.d) < day(30))],
  ];
  const later = tasks.filter(t => asDate(t.d) >= day(30));
  if (showLater) groups.push(['Later', '', later]);
  for (const [label, cls, rows] of groups) {
    if (!rows.length) continue;
    out.push(el('h2', { class: cls }, label), el('div', { class: 'card' }, ...rows.map(t => {
      const fmt = { weekday: 'short', month: 'short', day: 'numeric' };
      if (asDate(t.d).getFullYear() !== today().getFullYear()) fmt.year = 'numeric';
      return el('div', { class: 'row' }, el('div', {}, t.n),
        el('div', { class: 'meta' }, `${t.c} · ${asDate(t.d).toLocaleDateString(undefined, fmt)}`));
    })));
  }
  if (!showLater && later.length) {
    out.push(el('button', { type: 'button', class: 'more', onclick: () => { showLater = true; render(); } },
      `Show ${later.length} later tasks`));
  }
  return out;
}

function todoScreen() {
  const input = el('input', { type: 'text', id: 'newtodo', placeholder: 'Add a todo', 'aria-label': 'New todo', maxlength: '500', autocomplete: 'off' });
  const form = el('form', {
    class: 'addrow',
    onsubmit: e => { e.preventDefault(); const text = input.value.trim(); if (text) { input.value = ''; addTodo(text); } },
  }, input, el('button', { type: 'submit', class: 'primary' }, 'Add'));
  const out = [el('div', { class: 'addbox' }, form,
    pills(Object.entries(LISTS), target, v => { target = v; }),
    el('div', { class: 'meta' }, `Goes to ${LISTS[target]} the next time Compass is open.`))];
  for (const [key, label] of Object.entries(LISTS)) {
    const items = snapshot?.lists[key] || [];
    const waiting = outbox.filter(q => q.list === key);
    const rows = [];
    for (const it of items) {
      rows.push(el('div', { class: 'row' }, it.t), ...it.s.map(s => el('div', { class: 'row sub' }, s)));
    }
    for (const q of waiting) {
      rows.push(el('div', { class: 'row' }, q.text, el('div', { class: 'waiting' }, q.sent ? 'waiting for PC' : 'not sent yet')));
    }
    out.push(el('h2', {}, label), el('div', { class: 'card' },
      ...(rows.length ? rows : [el('div', { class: 'row empty' }, 'Nothing here.')])));
  }
  return out;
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
  const at = new Date(snapshot.generatedAt);
  const sameDay = at.toDateString() === new Date().toDateString();
  node.textContent = 'Updated from PC ' + at.toLocaleString([], sameDay
    ? { hour: 'numeric', minute: '2-digit' }
    : { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function render() {
  const view = document.getElementById('view');
  const setup = !settings();
  const page = setup ? 'setup' : (location.hash.slice(1) || 'tasks');
  // Keep what is being typed if a refresh lands mid-sentence.
  const typing = document.activeElement?.id;
  if (setup && typing) return;
  const draft = document.getElementById('newtodo')?.value || '';
  const scroll = view.scrollTop;
  const screens = { tasks: tasksScreen, todo: todoScreen, weather: weatherScreen, setup: setupScreen };
  view.replaceChildren(...(screens[page] || tasksScreen)().filter(Boolean));
  view.scrollTop = scroll;
  const box = document.getElementById('newtodo');
  if (box) { box.value = draft; if (typing === 'newtodo') box.focus(); }
  document.getElementById('title').textContent = { todo: 'To Do', weather: 'Weather', setup: 'Compass' }[page] || 'Tasks';
  for (const a of document.querySelectorAll('#nav a')) {
    a.toggleAttribute('aria-current', false);
    if (a.getAttribute('href') === `#${page === 'weather' ? 'tasks' : page}`) a.setAttribute('aria-current', 'page');
  }
  status();
}

document.getElementById('refresh').onclick = () => { if (weather) weather.at = 0; loadWeather(); sync(); };
addEventListener('hashchange', () => { document.getElementById('view').scrollTop = 0; render(); });
addEventListener('online', sync);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { loadWeather(); sync(); } });
setInterval(() => { if (!document.hidden) sync(); }, 60 * 1000);

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
render();
loadWeather();
sync();
