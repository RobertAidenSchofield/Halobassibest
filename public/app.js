// Phone UI. Builds the controls once per bassinet, then updates them in place from the
// live state stream, so an open picker isn't wiped out by an update.

const TONES = { 1: 'Brown Noise', 2: 'Pink Noise', 3: 'White Noise', 4: 'Heart Beat', 5: 'Stream' };
const MOTION_TIMERS = [0, 15, 30, 45, 60, 90, 120];
const LONG_TIMERS = [0, 15, 30, 60, 120, 240, 480, 600];
const LIGHTS = [['NIGHT_LIGHT', 'nightLight', 'Night light'], ['FLOOR_LIGHT', 'floorLight', 'Floor light'], ['BACK_LIGHT', 'backLight', 'Back light']];

const app = document.getElementById('app');
const statusPill = document.getElementById('status');
const toast = document.getElementById('toast');
let built = null; // which bassinets the DOM was built for
let updaters = []; // functions that refresh one control from the latest data
let latest = null;

const int = (v) => (v === true ? 1 : parseInt(v, 10) || 0);
const minutesLabel = (m) => (m === 0 ? 'No timer' : m < 60 ? `${m} min` : m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`);

function showError(message, ms = 5000) {
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(showError.timer);
  showError.timer = setTimeout(() => (toast.hidden = true), ms);
}
toast.addEventListener('click', () => (toast.hidden = true));

async function send(command) {
  try {
    const resp = await fetch('/api/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
    });
    if (resp.status === 401) return location.assign('/login');
    if (!resp.ok) showError((await resp.json().catch(() => ({}))).error || `Failed (${resp.status})`);
  } catch {
    showError("Couldn't reach the server.");
  }
  refresh(); // put the controls back to the true state if the command was refused
}

// ---------- tiny DOM helpers ----------

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  node.append(...children);
  return node;
}

function row(label, control) {
  return el('div', { class: 'row' }, el('span', {}, label), control);
}

/** b(): the bassinet's latest data. get(b) reads the control's value; set(value) sends it. */
function toggle(label, b, get, set) {
  const input = el('input', { type: 'checkbox', role: 'switch', 'aria-label': label });
  input.addEventListener('change', () => set(input.checked));
  updaters.push(() => (input.checked = Boolean(get(b()))));
  return row(label, el('label', { class: 'switch' }, input));
}

function segmented(label, options, b, get, set) {
  const buttons = options.map(([value, text]) => el('button', { type: 'button', onclick: () => set(value) }, text));
  updaters.push(() => {
    const current = get(b());
    options.forEach(([value], i) => buttons[i].classList.toggle('on', value === current));
  });
  return row(label, el('div', { class: 'seg', role: 'group', 'aria-label': label }, ...buttons));
}

function picker(label, options, b, get, set) {
  const select = el('select', { 'aria-label': label });
  select.addEventListener('change', () => set(select.value));
  updaters.push(() => {
    if (document.activeElement === select) return; // don't fight the user mid-choice
    const current = String(get(b()));
    const list = options(b());
    if (!list.some(([value]) => String(value) === current)) list.push([current, current === '' ? 'None' : labelFor(current)]);
    select.replaceChildren(...list.map(([value, text]) => el('option', { value: String(value) }, text)));
    select.value = current;
  });
  return row(label, select);
}
const labelFor = (v) => (/^\d+$/.test(v) ? minutesLabel(Number(v)) : v);

const timerOptions = (list) => () => list.map((m) => [m, minutesLabel(m)]);
const timerValue = (p) => (b) => (int(b.state[`${p}RuntimeState`]) ? int(b.state[`${p}Runtime`]) : 0);

function section(title, rows, note) {
  const card = el('div', { class: 'card' }, ...rows);
  return [el('h2', {}, title), card, ...(note ? [el('p', { class: 'note' }, note)] : [])];
}

// ---------- building one bassinet ----------

function buildBassinet(mac) {
  const b = () => latest.bassinets.find((x) => x.mac === mac);
  const control = (control, fields) => send({ action: 'control', mac, control, ...fields });
  const s = (key) => (x) => int(x.state[key]);

  // Why the controls are greyed out, when they are.
  const notice = el('div', { class: 'card notice' }, el('div', { class: 'row' }, el('span', {})));
  updaters.push(() => {
    const x = b();
    const why = x.available ? ''
      : !latest.connected ? `Not connected to HALO (${latest.status}). Controls come back when it reconnects.`
      : !x.hasState ? "Connected. Waiting for the bassinet's state from HALO…"
      : !x.online ? "HALO says the bassinet is offline. Check that it's powered on and on Wi-Fi."
      : 'Controls unavailable.';
    notice.hidden = !why;
    notice.querySelector('span').textContent = why;
  });
  const parts = [notice];

  const off = el('button', {
    class: 'danger',
    type: 'button',
    onclick: () => confirm('Turn everything off?') && send({ action: 'off', mac }),
  }, 'Turn everything off');
  parts.push(...section('Quick', [
    toggle('Soothe 2h (low)', b, (x) => x.sootheActive, (on) => {
      if (on && b().motionRunning) {
        showError('Rocking or vibration is already running. Turn it off first, then start Soothe.');
        return refresh();
      }
      send({ action: 'soothe', mac, on });
    }),
    el('div', { class: 'row' }, off),
  ], "Soothe runs the lowest rocking and vibration on the bassinet's own 2-hour timer, so it stops even if this server or your network is down. It won't start while anything is moving, so it can't extend a session. The server also sends a stop 5 minutes after the timer should have ended."));

  for (const [event, p, title] of [['MOTION', 'motion', 'Rocking'], ['VIBRATION', 'vibration', 'Vibration']]) {
    parts.push(...section(title, [
      toggle(title, b, s(`${p}State`), (on) => control(event, { on })),
      segmented('Level', [[1, 'Low'], [2, 'High']], b, (x) => (int(x.state[p]) === 2 ? 2 : 1), (level) => control(event, { level })),
      picker('Timer', timerOptions(MOTION_TIMERS), b, timerValue(p), (v) => control(event, { runtime: Number(v) })),
    ]));
  }

  parts.push(...section('Sound', [
    toggle('Sound', b, s('soundState'), (on) => control('SOUND', { on })),
    picker('Tone', () => Object.entries(TONES).map(([k, v]) => [k, v]), b, (x) => int(x.state.sound) || 1, (v) => control('SOUND', { sound: Number(v) })),
    segmented('Volume', [[1, '1'], [2, '2'], [3, '3']], b, (x) => int(x.state.volume) || 1, (volume) => control('SOUND', { volume })),
    picker('Timer', timerOptions(LONG_TIMERS), b, timerValue('sound'), (v) => control('SOUND', { runtime: Number(v) })),
  ]));

  for (const [event, p, title] of LIGHTS) {
    parts.push(...section(title, [
      toggle(title, b, s(`${p}State`), (on) => control(event, { on })),
      segmented('Brightness', [25, 50, 75, 100].map((v) => [v, `${v}%`]), b, (x) => int(x.state[`${p}Brightness`]) || 25, (brightness) => control(event, { brightness })),
      picker('Timer', timerOptions(LONG_TIMERS), b, timerValue(p), (v) => control(event, { runtime: Number(v) })),
    ]));
  }

  const sensitivity = segmented('Cry sensitivity', [1, 2, 3, 4].map((v) => [v, String(v)]), b, (x) => int(x.state.sensitivity) || 1, (v) => send({ action: 'preset', mac, sensitivity: v }));
  updaters.push(() => sensitivity.classList.toggle('disabled', !int(b().state.soothingPresetAutoModeState)));
  parts.push(...section('Soothing', [
    picker('Preset', (x) => x.presets.map((n) => [n, n]), b, (x) => x.state.soothingPresetId ?? '', (presetId) => send({ action: 'preset', mac, presetId })),
    toggle('Run preset now', b, s('soothingPresetState'), (on) => send({ action: 'preset', mac, on })),
    toggle('AutoSoothe', b, s('soothingPresetAutoModeState'), (auto) => send({ action: 'preset', mac, auto })),
    sensitivity,
  ], "Any change here sends the app's single preset command, with its side effects: with the preset off it also turns the lights and master timer off; with it on, sound, rocking and vibration follow the preset. Create and edit presets in the HALO app."));

  parts.push(...section('Master timer', [
    picker('Whole bassinet', timerOptions([0, 15, 30, 60, 90, 120]), b, (x) => (int(x.state.globalTimerState) ? int(x.state.globalRuntimeTimer) : 0), (v) => send({ action: 'master', mac, minutes: Number(v) })),
  ], 'In testing for the Home Assistant version, setting this stopped rocking within seconds instead of counting down.'));

  const wrapper = el('section', { 'data-mac': mac }, ...parts);
  updaters.push(() => wrapper.querySelectorAll('.card:not(.notice)').forEach((c) => c.classList.toggle('off', !b().available)));
  return wrapper;
}

// ---------- rendering ----------

/** What to show when the account has no bassinets (yet). */
function emptyMessage(data) {
  const text = data.loaded
    ? "HALO says this account has no bassinets. If you signed in with an invited account, make sure the invite was accepted in the HALO app, then sign out and in again."
    : `Loading your bassinets… (${data.status})`;
  return el('div', { class: 'card' }, el('div', { class: 'row' }, el('span', {}, text)));
}

const BLOCKED = "This page couldn't draw its controls. Something else running on the page, usually a browser extension, interfered. In Safari, tap aA in the address bar → Manage Extensions, and turn extensions off for this site. Then reload.";

function render(data) {
  try {
    draw(data);
  } catch (err) {
    console.error(err);
    built = null; // rebuild from scratch on the next update
    app.replaceChildren(el('div', { class: 'card' }, el('div', { class: 'row' }, el('span', {}, `${BLOCKED} (${err.message})`))));
  }
}

function draw(data) {
  latest = data;
  statusPill.textContent = data.status;
  document.getElementById('account').textContent = `${data.account ? `Signed in as ${data.account} · ` : ''}version ${data.version ?? '?'}`;
  statusPill.classList.toggle('ok', data.connected);

  const key = data.bassinets.map((x) => x.mac).join(',') || `none:${data.status}`;
  if (key !== built) {
    built = key;
    updaters = [];
    app.replaceChildren();
    if (!data.bassinets.length) app.append(emptyMessage(data));
    for (const x of data.bassinets) {
      if (data.bassinets.length > 1) app.append(el('h1', {}, x.name));
      app.append(buildBassinet(x.mac));
    }
    if (data.bassinets.length === 1) document.getElementById('title').textContent = data.bassinets[0].name;
  }
  for (const update of updaters) {
    try {
      update(); // one broken control shouldn't stop the others updating
    } catch (err) {
      console.error(err);
    }
  }
}

async function refresh() {
  const resp = await fetch('/api/state').catch(() => null);
  if (resp?.status === 401) return location.assign('/login');
  if (resp?.ok) render(await resp.json());
}

function listen() {
  const events = new EventSource('/api/events');
  events.onmessage = (e) => render(JSON.parse(e.data));
  events.onerror = () => {
    statusPill.textContent = 'Server unreachable';
    statusPill.classList.remove('ok');
    refresh(); // sends you to sign in if the session ran out; EventSource retries by itself
  };
}

// Show this page's own script errors, with where they came from so they can be traced.
// Errors from scripts that extensions inject are only logged: render() reports it if
// one of them breaks the page.
const where = (file, line, col) => (file ? ` [${file.replace(location.origin, '')}:${line}:${col}]` : ' [no source: injected or browser script]');
const firstFrame = (stack) => (stack ? ` ${String(stack).split('\n').find((l) => l.trim()) ?? ''}` : '');
window.addEventListener('error', (e) => {
  const detail = `${e.message}${where(e.filename, e.lineno, e.colno)}${firstFrame(e.error?.stack)}`;
  if (!e.filename || e.filename.startsWith(location.origin)) showError(`Page error: ${detail}`, 20000);
  else console.warn('Error from another script on the page:', detail);
});
window.addEventListener('unhandledrejection', (e) => showError(`Page error: ${e.reason?.message ?? e.reason}${firstFrame(e.reason?.stack)}`, 20000));

refresh();
listen();
