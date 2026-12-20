// Phone UI, "Night remote" layout: a Soothe ring on top, tabs for Motion / Sound / Lights /
// More, and a Turn-everything-off bar that's always on screen. The DOM is built once per
// bassinet and then updated in place from the live state stream, so an open picker isn't
// wiped out by an update.

const TONES = [[3, 'White'], [2, 'Pink'], [1, 'Brown'], [4, 'Heartbeat'], [5, 'Stream']];
const MOTION_TIMERS = [0, 15, 30, 60, 90, 120];
const LONG_TIMERS = [0, 15, 30, 60, 120, 240, 480, 600];
const LIGHTS = [['NIGHT_LIGHT', 'nightLight', 'Night light'], ['FLOOR_LIGHT', 'floorLight', 'Floor light'], ['BACK_LIGHT', 'backLight', 'Back light']];
const TABS = [['motion', 'Motion'], ['sound', 'Sound'], ['lights', 'Lights'], ['more', 'More']];
const SOOTHE_MINUTES = 120;

const app = document.getElementById('app');
const statusEl = document.getElementById('status');
const titleEl = document.getElementById('title');
const allOff = document.getElementById('alloff');
const toast = document.getElementById('toast');
let built = null; // which bassinet the DOM was built for
let updaters = []; // functions that refresh one control from the latest data
let latest = null;
let selectedMac = load('mac');

const int = (v) => (v === true ? 1 : parseInt(v, 10) || 0);
const minutesLabel = (m) => (m === 0 ? 'No timer' : m < 60 ? `${m} min` : m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`);
const shortMinutes = (m) => (m === 0 ? 'None' : m < 60 ? `${m}m` : m % 60 ? `${Math.floor(m / 60)}h${m % 60}` : `${m / 60}h`);
const clock = (ms) => {
  const m = Math.max(0, Math.ceil(ms / 60_000));
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
};

// Remembered per browser: which tab and bassinet were open. Storage can be unavailable.
function load(key) {
  try {
    return localStorage.getItem(`halo.${key}`);
  } catch {
    return null;
  }
}
function save(key, value) {
  try {
    localStorage.setItem(`halo.${key}`, value);
  } catch {}
}

function showError(message, ms = 6000) {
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

/** A row of buttons where one is selected. get(x) returns the selected value. */
function buttons(kind, label, options, b, get, set) {
  const list = options.map(([value, text]) => el('button', { type: 'button', onclick: () => set(value) }, text));
  updaters.push(() => {
    const current = get(b());
    options.forEach(([value], i) => {
      list[i].classList.toggle('on', value === current);
      list[i].setAttribute('aria-pressed', String(value === current));
    });
  });
  return el('div', { class: kind, role: 'group', 'aria-label': label }, ...list);
}
const segmented = (...args) => buttons('seg', ...args);
const chips = (...args) => buttons('chips', ...args);

function toggleRow(label, b, get, set) {
  const input = el('input', { type: 'checkbox', role: 'switch', 'aria-label': label });
  const wrap = el('label', { class: 'switch' }, input);
  input.addEventListener('change', () => set(input.checked));
  updaters.push(() => {
    input.checked = Boolean(get(b()));
    wrap.classList.toggle('checked', input.checked);
  });
  return el('div', { class: 'row' }, el('span', {}, label), wrap);
}

function selectRow(label, options, b, get, set) {
  const select = el('select', { 'aria-label': label });
  select.addEventListener('change', () => set(select.value));
  updaters.push(() => {
    if (document.activeElement === select) return; // don't fight the user mid-choice
    const current = String(get(b()));
    const list = options(b());
    if (!list.some(([value]) => String(value) === current)) list.push([current, current === '' ? 'None' : /^\d+$/.test(current) ? minutesLabel(Number(current)) : current]);
    select.replaceChildren(...list.map(([value, text]) => el('option', { value: String(value) }, text)));
    select.value = current;
  });
  return el('div', { class: 'row' }, el('span', {}, label), select);
}

/** Card with a title and a live status line on the right. */
function card(title, b, status, ...children) {
  const statusEl = el('span', { class: 'card-status' });
  updaters.push(() => {
    const [text, on] = status(b());
    statusEl.textContent = text;
    statusEl.classList.toggle('on', on);
  });
  return el('div', { class: 'card' }, el('div', { class: 'card-head' }, el('span', { class: 'card-title' }, title), statusEl), ...children);
}

const timerOf = (x, p) => (int(x.state[`${p}RuntimeState`]) ? int(x.state[`${p}Runtime`]) : 0);
const withCurrent = (list, current) => (list.includes(current) ? list : [...list, current].sort((a, c) => a - c));

// ---------- the Soothe ring ----------

function ring(b, mac) {
  const kicker = el('span', { class: 'ring-kicker' });
  const big = el('span', { class: 'ring-big' });
  const small = el('span', { class: 'ring-small' });
  const button = el('button', { type: 'button', class: 'ring' }, el('span', { class: 'ring-inner' }, kicker, big, small));
  button.addEventListener('click', () => {
    const x = b();
    if (x.sootheActive) return send({ action: 'soothe', mac, on: false });
    if (x.motionRunning) return showError('Rocking or vibration is already running. Turn it off on the Motion tab first, then start Soothe.');
    send({ action: 'soothe', mac, on: true });
  });
  const draw = () => {
    const x = b();
    let p = 0;
    let label;
    button.classList.toggle('active', x.sootheActive);
    button.classList.toggle('busy', !x.sootheActive && x.motionRunning);
    if (x.sootheActive) {
      const left = x.sootheEndsAt ? x.sootheEndsAt - Date.now() : null;
      kicker.textContent = 'Soothing';
      big.textContent = left === null ? 'On' : clock(left);
      small.textContent = left === null ? 'low · tap to stop' : left > 0 ? 'left · tap to stop' : 'ending · tap to stop';
      p = left === null ? 100 : Math.min(100, Math.max(0, (left / (SOOTHE_MINUTES * 60_000)) * 100));
      label = `Soothing, ${left === null ? 'on' : `${clock(left)} left`}. Tap to stop.`;
    } else if (x.motionRunning) {
      kicker.textContent = 'Motion on';
      big.textContent = 'Busy';
      small.textContent = 'turn motion off to soothe';
      label = 'Rocking or vibration is running. Turn it off before starting Soothe.';
    } else {
      kicker.textContent = 'Tap to soothe';
      big.textContent = '2:00';
      small.textContent = 'hours, low';
      label = 'Start Soothe: low rocking and vibration for 2 hours.';
    }
    button.style.setProperty('--p', String(p));
    button.setAttribute('aria-label', label);
  };
  updaters.push(draw);
  clearInterval(ring.timer);
  ring.timer = setInterval(() => latest && b() && draw(), 15_000); // keep the countdown moving
  return el('div', { class: 'hero' }, button, el('p', { class: 'hero-note' }, "Low rocking + vibration · the bassinet's own 2 h timer"));
}

// ---------- building one bassinet ----------

function buildBassinet(mac) {
  const b = () => latest.bassinets.find((x) => x.mac === mac);
  const control = (control, fields) => send({ action: 'control', mac, control, ...fields });

  // Why the controls are greyed out, when they are.
  const notice = el('div', { class: 'notice', role: 'status' });
  updaters.push(() => {
    const x = b();
    const why = x.available ? ''
      : !latest.connected ? `Not connected to HALO (${latest.status}). Controls come back when it reconnects.`
      : !x.hasState ? "Connected. Waiting for the bassinet's state from HALO…"
      : !x.online ? "HALO says the bassinet is offline. Check that it's powered on and on Wi-Fi."
      : 'Controls unavailable.';
    notice.hidden = !why;
    notice.textContent = why;
  });

  // Motion
  const motion = [['MOTION', 'motion', 'Rocking'], ['VIBRATION', 'vibration', 'Vibration']].map(([event, p, title]) =>
    card(title, b, (x) => {
      if (!int(x.state[`${p}State`])) return ['Off', false];
      const t = timerOf(x, p);
      return [`${int(x.state[p]) === 2 ? 'High' : 'Low'} · ${t ? minutesLabel(t) : 'no timer'}`, true];
    },
    segmented(`${title} level`, [['off', 'Off'], [1, 'Low'], [2, 'High']], b,
      (x) => (int(x.state[`${p}State`]) ? (int(x.state[p]) === 2 ? 2 : 1) : 'off'),
      (v) => control(event, v === 'off' ? { on: false } : { on: true, level: v })),
    el('span', { class: 'label' }, 'Timer'),
    chips(`${title} timer`, MOTION_TIMERS.map((m) => [m, shortMinutes(m)]), b, (x) => timerOf(x, p), (runtime) => control(event, { runtime }))),
  );

  // Sound
  const sound = card('Sound', b, (x) => (int(x.state.soundState)
    ? [`${(TONES.find(([v]) => v === (int(x.state.sound) || 1)) ?? [, 'Sound'])[1]} · vol ${int(x.state.volume) || 1}`, true]
    : ['Off', false]),
  segmented('Volume', [['off', 'Off'], [1, '1'], [2, '2'], [3, '3']], b,
    (x) => (int(x.state.soundState) ? int(x.state.volume) || 1 : 'off'),
    (v) => control('SOUND', v === 'off' ? { on: false } : { on: true, volume: v })),
  chips('Tone', TONES, b, (x) => int(x.state.sound) || 1, (sound) => control('SOUND', { sound })),
  selectRow('Timer', (x) => withCurrent(LONG_TIMERS, timerOf(x, 'sound')).map((m) => [m, minutesLabel(m)]), b, (x) => timerOf(x, 'sound'), (v) => control('SOUND', { runtime: Number(v) })));

  // Lights
  const lights = LIGHTS.map(([event, p, title]) =>
    card(title, b, (x) => (int(x.state[`${p}State`]) ? [`${int(x.state[`${p}Brightness`]) || 25}%`, true] : ['Off', false]),
    segmented(`${title} brightness`, [['off', 'Off'], [25, '25'], [50, '50'], [75, '75'], [100, '100']], b,
      (x) => (int(x.state[`${p}State`]) ? int(x.state[`${p}Brightness`]) || 25 : 'off'),
      (v) => control(event, v === 'off' ? { on: false } : { on: true, brightness: v })),
    selectRow('Timer', (x) => withCurrent(LONG_TIMERS, timerOf(x, p)).map((m) => [m, minutesLabel(m)]), b, (x) => timerOf(x, p), (v) => control(event, { runtime: Number(v) }))),
  );

  // More: master timer, soothing presets, account
  const masterValue = (x) => (int(x.state.globalTimerState) ? int(x.state.globalRuntimeTimer) : 0);
  const master = card('Master timer', b, (x) => (masterValue(x) ? [minutesLabel(masterValue(x)), true] : ['Off', false]),
    chips('Master timer', [0, 15, 30, 60, 90, 120].map((m) => [m, m ? shortMinutes(m) : 'Off']), b, masterValue, (minutes) => send({ action: 'master', mac, minutes })),
    el('p', { class: 'note' }, 'Timer for the whole bassinet. In testing for the Home Assistant version, setting it stopped rocking within seconds instead of counting down.'));

  const sensitivity = segmented('Cry sensitivity', [1, 2, 3, 4].map((v) => [v, String(v)]), b, (x) => int(x.state.sensitivity) || 1, (v) => send({ action: 'preset', mac, sensitivity: v }));
  updaters.push(() => sensitivity.classList.toggle('disabled', !int(b().state.soothingPresetAutoModeState)));
  const soothing = card('Soothing', b, (x) => (int(x.state.soothingPresetAutoModeState) ? ['AutoSoothe on', true] : ['AutoSoothe off', false]),
    selectRow('Preset', (x) => x.presets.map((n) => [n, n]), b, (x) => x.state.soothingPresetId ?? '', (presetId) => send({ action: 'preset', mac, presetId })),
    toggleRow('Run preset now', b, (x) => int(x.state.soothingPresetState), (on) => send({ action: 'preset', mac, on })),
    toggleRow('AutoSoothe', b, (x) => int(x.state.soothingPresetAutoModeState), (auto) => send({ action: 'preset', mac, auto })),
    el('span', { class: 'label' }, 'Cry sensitivity'),
    sensitivity,
    el('p', { class: 'note' }, "Changes here send the HALO app's single preset command, with its side effects: with the preset off it also turns the lights and master timer off; with it on, sound, rocking and vibration follow the preset. Create and edit presets in the HALO app."));

  const accountLine = el('p', { class: 'note' });
  updaters.push(() => (accountLine.textContent = `${latest.account ? `Signed in as ${latest.account} · ` : ''}version ${latest.version ?? '?'}`));
  const signOut = el('form', { method: 'post', action: '/logout', onsubmit: (e) => confirm('Sign out? This server will forget your HALO login.') || e.preventDefault() },
    el('button', { class: 'link' }, 'Sign out'));
  const account = el('div', { class: 'account' }, accountLine, signOut);

  // Tabs
  const panels = {
    motion: el('div', { class: 'panel', role: 'tabpanel' }, ...motion),
    sound: el('div', { class: 'panel', role: 'tabpanel' }, sound),
    lights: el('div', { class: 'panel', role: 'tabpanel' }, ...lights),
    more: el('div', { class: 'panel', role: 'tabpanel' }, master, soothing, account),
  };
  let tab = panels[load('tab')] ? load('tab') : 'motion';
  const tabButtons = TABS.map(([id, label]) => el('button', { type: 'button', role: 'tab', id: `tab-${id}`, onclick: () => show(id) }, label));
  const show = (id) => {
    tab = id;
    save('tab', id);
    TABS.forEach(([t], i) => {
      tabButtons[i].setAttribute('aria-selected', String(t === id));
      panels[t].hidden = t !== id;
      panels[t].setAttribute('aria-labelledby', `tab-${t}`);
    });
  };
  show(tab);

  // Controls (not the account line) are disabled while the bassinet is unavailable.
  const controls = [...motion, sound, ...lights, master, soothing];
  const hero = ring(b, mac);
  updaters.push(() => {
    const off = !b().available;
    [hero, ...controls].forEach((c) => c.classList.toggle('off', off));
    allOff.disabled = off;
  });
  allOff.onclick = () => confirm('Turn everything off?') && send({ action: 'off', mac });

  return el('section', { 'data-mac': mac }, notice, hero, el('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Controls' }, ...tabButtons), ...Object.values(panels));
}

// ---------- rendering ----------

/** What to show when the account has no bassinets (yet). */
function emptyMessage(data) {
  const text = data.loaded
    ? 'HALO says this account has no bassinets. If you signed in with an invited account, make sure the invite was accepted in the HALO app, then sign out and in again.'
    : `Loading your bassinets… (${data.status})`;
  return el('div', { class: 'notice' }, text);
}

/** The header title: the bassinet's name, or a picker when the account has several. */
function drawTitle(data) {
  if (data.bassinets.length < 2) {
    titleEl.textContent = data.bassinets[0]?.name ?? 'BassiNest';
    return;
  }
  const select = el('select', { 'aria-label': 'Bassinet' }, ...data.bassinets.map((x) => el('option', { value: x.mac }, x.name)));
  select.value = selectedMac;
  select.addEventListener('change', () => {
    selectedMac = select.value;
    save('mac', selectedMac);
    render(latest);
  });
  titleEl.replaceChildren(select);
}

const BLOCKED = "This page couldn't draw its controls. Something else running on the page, usually a browser extension, interfered. In Safari, tap aA in the address bar → Manage Extensions, and turn extensions off for this site. Then reload.";

function render(data) {
  try {
    draw(data);
  } catch (err) {
    console.error(err);
    built = null; // rebuild from scratch on the next update
    app.replaceChildren(el('div', { class: 'notice' }, `${BLOCKED} (${err.message})`));
  }
}

function draw(data) {
  latest = data;
  statusEl.textContent = data.status;
  statusEl.classList.toggle('ok', data.connected);
  if (!data.bassinets.some((x) => x.mac === selectedMac)) selectedMac = data.bassinets[0]?.mac ?? null;

  const key = selectedMac ? `${selectedMac}|${data.bassinets.length}` : `none:${data.status}`;
  if (key !== built) {
    built = key;
    updaters = [];
    drawTitle(data);
    allOff.disabled = true;
    app.replaceChildren(selectedMac ? buildBassinet(selectedMac) : emptyMessage(data));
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
    statusEl.textContent = 'Server unreachable';
    statusEl.classList.remove('ok');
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
