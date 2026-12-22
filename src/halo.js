// Client for the HALO BassiNest cloud: REST login + a long-lived socket.io connection.
// Ported from api.py in costajohnt/ha-halo-bassinest (protocol from the Android app
// com.halosleep.smartnursery 1.0.7), so any HALO app or server update can break it.

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { io } from 'socket.io-client';

export const REST_URL = 'https://sleepsure.halosleep.com:7096';
export const SOCKET_URL = 'https://sleepsure.halosleep.com:7098';

// Per-control events and the field prefix each uses in payloads.
export const PREFIX = {
  MOTION: 'motion',
  VIBRATION: 'vibration',
  SOUND: 'sound',
  NIGHT_LIGHT: 'nightLight',
  FLOOR_LIGHT: 'floorLight',
  BACK_LIGHT: 'backLight',
};
const CONTROL_EVENTS = [...Object.keys(PREFIX), 'GLOBAL_RUNTIME', 'SOOTHING_PRESET', 'TURN_EVERYTHING_OFF'];

// The app's ranges (ControlFragment). Anything outside them is refused before it's sent.
export const LEVELS = { 1: 'Low', 2: 'High' };
export const TONES = { 1: 'Brown Noise', 2: 'Pink Noise', 3: 'White Noise', 4: 'Heart Beat', 5: 'Stream' };
export const VOLUMES = [1, 2, 3];
export const BRIGHTNESS = [25, 50, 75, 100];
export const SENSITIVITY = [1, 2, 3, 4];
export const MAX_RUNTIME = { motion: 120, vibration: 120, global: 120 }; // sound and lights: 600
const LIGHT_MAX_RUNTIME = 600;
const DEFAULT_RUNTIME = 30; // the app's default when no timer is set
export const SOOTHE_LEVEL = 1; // lowest rocking/vibration
export const SOOTHE_MINUTES = 120; // enforced by the bassinet itself, so it stops even if we're down

const DEFAULTS = {
  timeoutMs: 15_000,
  reconnectDelay: 1, // seconds, doubles each attempt
  reconnectMax: 60,
  holdReset: 10, // a connection that held this long was an outage, not a kick loop
  snapshotRetry: 2, // seconds, doubles while no snapshot has arrived
  // The cloud doesn't echo a command to the client that sent it, and doesn't push when a
  // bassinet timer ends, so state is re-read after every command and on a fixed interval.
  stateRefresh: 60,
  refreshAfterCommand: 1,
  backstopMs: (SOOTHE_MINUTES + 5) * 60_000, // we send a stop if the bassinet timer didn't
  backstopRetryMs: 60_000,
};

export class AuthError extends Error {}
export class ValidationError extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const int = (v) => (v === true ? 1 : Number.parseInt(v, 10) || 0);
const nz = (v) => int(v) || undefined; // Python's `value or default`

export function jwtExp(token) {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).exp | 0;
  } catch {
    return 0;
  }
}

function check(value, allowed, what) {
  if (value !== undefined && value !== null && !allowed.includes(value)) {
    throw new ValidationError(`${what} ${value} isn't one of ${allowed.join(', ')}`);
  }
  return value ?? undefined;
}

// Pushes are normally objects, but the app sends JSON strings, so accept both.
const MALFORMED = Symbol('malformed');
function loads(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return MALFORMED;
  }
}

/**
 * One HALO account. Emits 'change' whenever anything the UI shows changes.
 */
export class HaloClient extends EventEmitter {
  constructor({ email, password, clientId, restUrl = REST_URL, socketUrl = SOCKET_URL, backstopFile, log = console, ...timing }) {
    super();
    this.setMaxListeners(100); // one per open page
    Object.assign(this, { email, password, clientId, restUrl, socketUrl, backstopFile, log });
    this.t = { ...DEFAULTS, ...timing };
    this.token = null;
    this.bassinets = {}; // mac -> account bassinet
    this.states = {}; // mac -> server-confirmed state
    this.sent = {}; // mac -> fields we sent, not yet confirmed
    this.presets = {}; // mac -> preset names (the cloud identifies presets by name)
    this.defaultPreset = {}; // mac -> preset tied to the bassinet
    this.connected = false;
    this.status = 'Starting';
    this.closed = true;
    this.socket = null;
    this.delay = this.t.reconnectDelay;
    this.connectedAt = 0;
    this.snapshotSeen = false;
    this.tokenDropped = false;
    this.reconnecting = false;
    this.wake = null;
    this.locks = {}; // mac -> promise chain: start, stop and the backstop never interleave
    this.backstopTimers = {};
    this.deadlines = this.loadDeadlines(); // mac -> epoch ms; saved so a restart keeps them
  }

  // ---------- REST ----------

  async login() {
    const resp = await fetch(`${this.restUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: this.email, password: this.password }),
      signal: AbortSignal.timeout(this.t.timeoutMs),
    });
    // Outages, 5xx and 429 are retryable; only 401/403 or a missing token mean bad credentials.
    if (resp.status >= 400 && resp.status !== 401 && resp.status !== 403) {
      throw new Error(`HALO login HTTP ${resp.status}`);
    }
    let body = {};
    try {
      body = await resp.json();
    } catch {} // HTML error page from a proxy
    if (!body || typeof body !== 'object') body = {};
    if (resp.status >= 400 || !body.accessToken) throw new AuthError(body.message || `HTTP ${resp.status}`);
    this.token = body.accessToken;
    return this.token;
  }

  async validToken() {
    // No refresh endpoint exists: log in again within 5 minutes of expiry.
    if (!this.token || jwtExp(this.token) - 300 < Date.now() / 1000) await this.login();
    return this.token;
  }

  async getJSON(path) {
    const token = await this.validToken();
    const resp = await fetch(`${this.restUrl}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(this.t.timeoutMs),
    });
    if (!resp.ok) throw new Error(`HALO ${path} HTTP ${resp.status}`);
    return resp.json();
  }

  async fetchBassinets() {
    const body = await this.getJSON('/api/user/accountInformation');
    this.bassinets = Object.fromEntries((body?.account?.bassinests ?? []).filter((b) => b?.mac).map((b) => [b.mac, b]));
    this.loaded = true;
    const count = Object.keys(this.bassinets).length;
    if (count) {
      this.log.info(`HALO account has ${count} bassinet(s)`);
    } else {
      // Field names only, no values: enough to see if HALO changed the response's shape.
      this.log.warn(`HALO account has no bassinets; response fields: account=[${Object.keys(body?.account ?? {}).join(', ')}] top=[${Object.keys(body ?? {}).join(', ')}]`);
    }
    this.emit('change');
    return this.bassinets;
  }

  async fetchPresets(mac) {
    const body = await this.getJSON(`/api/soothingPresetInfo/${encodeURIComponent(mac)}`);
    const names = [...new Set((body.allPresets ?? []).map((p) => p.soothingPresetName).filter(Boolean).map(String))];
    this.presets[mac] = names;
    const assoc = body.presetAssociatedWithMac?.soothingPresetId;
    if (assoc) this.defaultPreset[mac] = String(assoc);
    return names;
  }

  // ---------- connection ----------

  /** Logs in, loads bassinets and presets, connects. Retries until it works or the login is rejected. */
  async start() {
    this.closed = false;
    while (!this.closed) {
      try {
        await this.fetchBassinets();
        for (const mac of Object.keys(this.bassinets)) {
          await this.fetchPresets(mac).catch((err) => this.log.warn(`HALO presets for a bassinet failed: ${err.message}`));
        }
        await this.connect();
        return;
      } catch (err) {
        if (err instanceof AuthError) return this.authFailed(err);
        this.setStatus(`Can't reach HALO (${err.message}), retrying`);
        this.log.warn(`HALO start failed: ${err.message}; retrying in ${this.delay}s`);
        await sleep(this.delay * 1000);
        this.delay = Math.min(this.delay * 2, this.t.reconnectMax);
      }
    }
  }

  async connect() {
    const token = await this.validToken();
    const socket = io(this.socketUrl, {
      auth: { token },
      transports: ['websocket'],
      reconnection: false, // we own reconnects: bounded backoff, and a rejected password stops them
      forceNew: true,
      timeout: this.t.timeoutMs,
    });
    this.socket = socket;
    this.registerHandlers(socket);
    await new Promise((resolve, reject) => {
      const ok = () => (cleanup(), resolve());
      const fail = (err) => (cleanup(), socket.close(), reject(Object.assign(err, { socketError: true })));
      const cleanup = () => (socket.off('connect', ok), socket.off('connect_error', fail));
      socket.on('connect', ok);
      socket.on('connect_error', fail);
    });
    if (this.closed) return socket.close();
    for (const mac of Object.keys(this.deadlines)) this.armBackstop(mac);
  }

  async stop() {
    this.closed = true;
    for (const t of Object.values(this.backstopTimers)) clearTimeout(t);
    this.backstopTimers = {};
    this.wake?.();
    this.socket?.close();
    this.emit('stopped');
  }

  setStatus(status) {
    this.status = status;
    this.emit('change');
  }

  authFailed(err) {
    this.log.error(`HALO login rejected, not retrying: ${err.message}`);
    this.setStatus('HALO rejected the login. On the account page, disconnect HALO and connect again with your current HALO password.');
  }

  async reconnect() {
    if (this.reconnecting) return;
    this.reconnecting = true;
    try {
      while (!this.closed) {
        await sleep(this.delay * 1000);
        this.delay = Math.min(this.delay * 2, this.t.reconnectMax);
        if (this.closed) return;
        try {
          await this.connect();
          if (this.connected) {
            this.log.info('HALO cloud reconnected');
            this.tokenDropped = false;
            return;
          }
        } catch (err) {
          if (err instanceof AuthError) return this.authFailed(err);
          // A token revoked before exp is refused by the socket, never by login: drop it once
          // per outage so the next try logs in fresh, without logging in on every retry.
          if (err.socketError && !this.tokenDropped) {
            this.tokenDropped = true;
            this.token = null;
          }
          this.log.warn(`HALO reconnect failed (${err.message}), retrying in ${this.delay}s`);
        }
      }
    } finally {
      this.reconnecting = false;
    }
  }

  registerHandlers(socket) {
    socket.on('connect', () => {
      this.connected = true;
      this.connectedAt = Date.now();
      this.setStatus('Connected');
      this.pollSnapshot(socket);
    });

    socket.on('disconnect', (reason) => {
      if (socket !== this.socket) return;
      this.connected = false;
      // Cached state is of unknown age after a drop: controls stay unavailable until a snapshot.
      this.states = {};
      this.sent = {};
      this.snapshotSeen = false;
      this.wake?.();
      if (this.closed || reason === 'io client disconnect') return this.setStatus('Stopped');
      if (Date.now() - this.connectedAt > this.t.holdReset * 1000) this.delay = this.t.reconnectDelay;
      this.log.warn(`HALO cloud disconnected (${reason}), reconnecting`);
      this.setStatus('Reconnecting');
      this.reconnect();
    });

    socket.on('DEVICE_SETTINGS_AND_STATES', (items) => {
      const parsed = loads(items);
      if (parsed === MALFORMED || !(parsed == null || Array.isArray(parsed))) {
        return this.log.warn('Ignoring malformed HALO snapshot'); // keep polling for a good one
      }
      this.snapshotSeen = true;
      for (const item of parsed ?? []) this.store(item);
      const unmatched = Object.keys(this.states).filter((id) => !this.bassinets[id]);
      if (unmatched.length && !this.warnedUnmatched) {
        this.warnedUnmatched = true;
        this.log.warn(`HALO snapshot has ${unmatched.length} id(s) matching no bassinet on the account`);
      }
      if (!parsed?.length) this.log.warn('HALO snapshot was empty');
      this.emit('change');
    });

    socket.on('DEVICE_SETTING_AND_STATE', (item) => {
      this.store(loads(item));
      this.emit('change');
    });

    for (const event of CONTROL_EVENTS) socket.on(event, (data) => this.merge(socket, loads(data)));
  }

  /** Ask for the full snapshot: with backoff until one arrives, then every stateRefresh s,
   *  and shortly after each command we send. */
  async pollSnapshot(socket) {
    let delay = this.t.snapshotRetry;
    while (this.connected && this.socket === socket) {
      socket.emit('DEVICE_SETTINGS_AND_STATES');
      const wait = this.snapshotSeen ? this.t.stateRefresh : delay;
      const woken = await new Promise((resolve) => {
        const timer = setTimeout(() => ((this.wake = null), resolve(false)), wait * 1000);
        this.wake = () => (clearTimeout(timer), (this.wake = null), resolve(true));
      });
      if (woken) await sleep(this.t.refreshAfterCommand * 1000);
      else if (!this.snapshotSeen) delay = Math.min(delay * 2, this.t.reconnectMax);
    }
  }

  refreshSoon() {
    this.wake?.();
  }

  /** The account's MAC for an id in a push. HALO may format it differently (case, separators). */
  macFor(id) {
    if (this.bassinets[id]) return id;
    const norm = (v) => String(v).toLowerCase().replace(/[^0-9a-f]/g, '');
    return Object.keys(this.bassinets).find((mac) => norm(mac) === norm(id)) ?? id;
  }

  store(item) {
    const id = item && typeof item === 'object' ? item.bassinest_id : null;
    if (!id) return this.log.warn('Ignoring HALO push without bassinest_id');
    const mac = this.macFor(id);
    this.states[mac] = { ...this.states[mac], ...item };
    this.confirmed(mac, item);
  }

  merge(socket, data) {
    const id = data && typeof data === 'object' ? data.mac : null;
    if (!id) return;
    const mac = this.macFor(id);
    // The app emits turnEveryThingOff; the server pushes turnEverythingOff.
    if (data.turnEverythingOff || data.turnEveryThingOff) return socket.emit('DEVICE_SETTINGS_AND_STATES');
    this.states[mac] = { ...this.states[mac], ...data };
    this.confirmed(mac, data);
    this.emit('change');
    // A preset switches other controls server-side; re-read once it has.
    if ('soothingPresetState' in data) socket.emit('DEVICE_SETTINGS_AND_STATES');
  }

  confirmed(mac, item) {
    const sent = this.sent[mac];
    if (sent) for (const key of Object.keys(item)) delete sent[key];
  }

  /** Server state with our unconfirmed writes on top, for "keep current" fields and display. */
  current(mac) {
    return { ...this.states[mac], ...this.sent[mac] };
  }

  available(mac) {
    return this.connected && Boolean(this.states[mac]?.bassinestConnected);
  }

  /** Any rocking or vibration, any level, from any source. Server-confirmed state only. */
  motionRunning(mac) {
    const s = this.states[mac] ?? {};
    return Boolean(int(s.motionState) || int(s.vibrationState));
  }

  /** What Soothe starts: both on at the low level. Plain rocking on Low is not Soothe. */
  sootheActive(mac) {
    const s = this.states[mac] ?? {};
    const active = (p) => Boolean(int(s[`${p}State`])) && (nz(s[p]) ?? SOOTHE_LEVEL) === SOOTHE_LEVEL;
    return active('motion') && active('vibration');
  }

  // ---------- commands ----------

  emitControl(event, data) {
    if (!this.connected || !this.socket) throw new Error('HALO cloud not connected');
    const payload = { eventId: Date.now(), ...data };
    // The app sends the payload as a JSON *string*, and always asks for an ack: without one
    // the cloud drops the socket on some events (seen on GLOBAL_RUNTIME and preset stop).
    this.socket.emit(event, JSON.stringify({ action: event, data: payload }), (...reply) =>
      this.log.debug?.(`HALO ack ${JSON.stringify(reply)}`),
    );
  }

  /** Emit, then remember what we sent until the server confirms it. Without this, a second
   *  write before the refresh would rebuild its "keep current" fields from stale state. */
  sendControl(event, data) {
    this.emitControl(event, data);
    this.refreshSoon();
    const sent = (this.sent[data.mac] ??= {});
    for (const [k, v] of Object.entries(data)) {
      if (!['mac', 'bassinestId', 'device_id', 'eventId'].includes(k) && !k.startsWith('previous')) sent[k] = v;
    }
    this.emit('change');
  }

  bassinet(mac) {
    const b = this.bassinets[mac];
    if (!b) throw new ValidationError('Unknown bassinet');
    return b;
  }

  /** One control with the app's full field set; undefined values keep current state.
   *  runtime is the timer in minutes, 0 turns the timer off. */
  setControl(mac, event, on, { level, runtime, brightness, sound, volume } = {}) {
    const p = PREFIX[event];
    if (!p) throw new ValidationError(`Unknown control ${event}`);
    const cap = p[0].toUpperCase() + p.slice(1);
    const state = this.current(mac);
    const motion = event === 'MOTION' || event === 'VIBRATION';
    const curOn = int(state[`${p}State`]);
    const curRs = int(state[`${p}RuntimeState`]);
    let rs = curRs;
    let rt = nz(state[`${p}Runtime`]) ?? DEFAULT_RUNTIME;
    if (runtime !== undefined && runtime !== null) {
      const limit = MAX_RUNTIME[p] ?? LIGHT_MAX_RUNTIME;
      if (!Number.isInteger(runtime) || runtime < 0 || runtime > limit) {
        throw new ValidationError(`${p} timer must be 0-${limit} minutes`);
      }
      [rs, rt] = runtime ? [1, runtime] : [0, DEFAULT_RUNTIME];
    }
    if (!rs) rt = DEFAULT_RUNTIME; // the app always sends its default when the timer is off
    const data = {
      mac,
      bassinestId: this.bassinet(mac).id,
      device_id: this.clientId,
      [`${p}State`]: on === undefined || on === null ? curOn : on ? 1 : 0,
      [`previous${cap}State`]: curOn,
      [`${p}RuntimeState`]: rs,
      [`${p}Runtime`]: rt,
      // The app sends the inverse of the new timer state for motion/vibration and the
      // tracked prior value for everything else (ControlFragment getPayloadOfControl).
      [`previous${cap}RuntimeState`]: motion ? (rs ? 0 : 1) : curRs,
    };
    if (motion) {
      data[p] = check(level, [1, 2], 'level') ?? nz(state[p]) ?? SOOTHE_LEVEL;
    } else if (event === 'SOUND') {
      data.sound = check(sound, [1, 2, 3, 4, 5], 'tone') ?? nz(state.sound) ?? 1;
      data.volume = check(volume, VOLUMES, 'volume') ?? nz(state.volume) ?? 1;
    } else {
      data[`${p}Brightness`] = check(brightness, BRIGHTNESS, 'brightness') ?? nz(state[`${p}Brightness`]) ?? 25;
    }
    this.sendControl(event, data);
  }

  /** Master timer for the whole bassinet; 0 turns it off. */
  setGlobalTimer(mac, minutes) {
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > MAX_RUNTIME.global) {
      throw new ValidationError('master timer must be 0-120 minutes');
    }
    this.bassinet(mac);
    const state = this.current(mac);
    this.sendControl('GLOBAL_RUNTIME', {
      mac,
      device_id: this.clientId,
      globalTimerState: minutes ? 1 : 0,
      previousGlobalTimerState: int(state.globalTimerState),
      globalRuntimeTimer: minutes || nz(state.globalRuntimeTimer) || DEFAULT_RUNTIME,
    });
  }

  /** Soothing preset on/off and choice, AutoSoothe, cry sensitivity: all one event.
   *  Same side effects as the app: with the preset off it also turns the lights and master
   *  timer off; with it on, sound, rocking and vibration follow the preset. */
  setPreset(mac, { on, auto, sensitivity, presetId } = {}) {
    this.bassinet(mac);
    const state = this.current(mac);
    const curOn = int(state.soothingPresetState);
    const curAuto = int(state.soothingPresetAutoModeState);
    const newOn = on === undefined ? curOn : on ? 1 : 0;
    const newAuto = auto === undefined ? curAuto : auto ? 1 : 0;
    const pid = String(presetId || state.soothingPresetId || this.defaultPreset[mac] || '');
    if (newOn && !pid) throw new ValidationError('Choose a soothing preset first');
    if (sensitivity !== undefined && !newAuto) {
      throw new ValidationError('Cry sensitivity applies to AutoSoothe; turn it on first');
    }
    this.sendControl('SOOTHING_PRESET', {
      mac,
      device_id: this.clientId,
      soothingPresetId: pid,
      soothingPresetState: newOn,
      previousSoothingPresetState: curOn,
      soothingPresetAutoModeState: newAuto,
      previousSoothingPresetAutoModeState: curAuto,
      sensitivity: check(sensitivity, SENSITIVITY, 'sensitivity') ?? nz(state.sensitivity) ?? 1,
    });
  }

  turnEverythingOff(mac) {
    this.bassinet(mac);
    this.emitControl('TURN_EVERYTHING_OFF', { turnEveryThingOff: true, mac });
    this.refreshSoon();
  }

  // ---------- Soothe 2h (low) ----------

  withLock(mac, fn) {
    const run = (this.locks[mac] ?? Promise.resolve()).then(fn);
    this.locks[mac] = run.catch(() => {});
    return run;
  }

  /** Lowest rocking + vibration on the bassinet's own 2 h timer, or both off. Never leaves
   *  half the pair on, never starts while any motion runs (so it can't extend a session),
   *  and arms our backstop stop before anything is sent. */
  soothe(mac, on) {
    return this.withLock(mac, async () => {
      this.bassinet(mac);
      if (!on) return this.stopMotion(mac);
      if (this.motionRunning(mac)) {
        throw new ValidationError('Rocking or vibration is already running. Turn it off first, then start Soothe.');
      }
      this.setDeadline(mac, Date.now() + this.t.backstopMs);
      this.armBackstop(mac);
      try {
        for (const event of ['MOTION', 'VIBRATION']) {
          this.setControl(mac, event, true, { level: SOOTHE_LEVEL, runtime: SOOTHE_MINUTES });
        }
      } catch (err) {
        try {
          this.stopMotion(mac);
        } catch {} // deadline stays set; the backstop retries the stop
        throw err;
      }
    });
  }

  /** Sends both off, trying both even if one fails. Clears the backstop on success. */
  stopMotion(mac) {
    const errors = [];
    for (const event of ['MOTION', 'VIBRATION']) {
      try {
        this.setControl(mac, event, false);
      } catch (err) {
        errors.push(err);
      }
    }
    if (errors.length) throw errors[0];
    this.setDeadline(mac, null);
  }

  armBackstop(mac) {
    clearTimeout(this.backstopTimers[mac]);
    const deadline = this.deadlines[mac];
    if (deadline === undefined || this.closed) return;
    this.backstopTimers[mac] = setTimeout(() => this.runBackstop(mac), Math.max(0, deadline - Date.now()));
  }

  runBackstop(mac) {
    return this.withLock(mac, () => {
      const deadline = this.deadlines[mac];
      if (deadline === undefined) return;
      if (deadline > Date.now()) return this.armBackstop(mac); // restarted while we waited
      const s = this.states[mac] ?? {};
      if (this.snapshotSeen && s.motionState === 0 && s.vibrationState === 0) {
        // Fresh state confirms the bassinet timer did its job. Anything less (missing keys,
        // no snapshot yet) sends the stop: a spare off is harmless.
        return this.setDeadline(mac, null);
      }
      try {
        this.stopMotion(mac);
        this.log.warn('HALO soothe backstop stopped motion the bassinet timer missed');
      } catch (err) {
        this.log.warn(`HALO soothe backstop stop failed (${err.message}), retrying`);
        clearTimeout(this.backstopTimers[mac]);
        this.backstopTimers[mac] = setTimeout(() => this.runBackstop(mac), this.t.backstopRetryMs);
      }
    });
  }

  setDeadline(mac, deadline) {
    if (deadline === null) {
      delete this.deadlines[mac];
      clearTimeout(this.backstopTimers[mac]);
      delete this.backstopTimers[mac];
      if (!Object.keys(this.deadlines).length) this.emit('idle'); // no safety stop pending
    } else {
      this.deadlines[mac] = deadline;
    }
    if (!this.backstopFile) return;
    try {
      fs.writeFileSync(this.backstopFile, JSON.stringify(this.deadlines));
    } catch (err) {
      this.log.warn(`Couldn't save the soothe backstop (${err.message}); it won't survive a restart`);
    }
  }

  loadDeadlines() {
    try {
      return this.backstopFile ? JSON.parse(fs.readFileSync(this.backstopFile, 'utf8')) : {};
    } catch {
      return {};
    }
  }

  // ---------- for the web UI ----------

  snapshot() {
    return {
      account: this.email,
      loaded: Boolean(this.loaded),
      connected: this.connected,
      status: this.status,
      bassinets: Object.values(this.bassinets).map((b) => ({
        mac: b.mac,
        name: b.device_name || 'BassiNest',
        available: this.available(b.mac),
        hasState: Boolean(this.states[b.mac]),
        online: Boolean(this.states[b.mac]?.bassinestConnected),
        state: this.current(b.mac),
        presets: this.presets[b.mac] ?? [],
        sootheActive: this.sootheActive(b.mac),
        // When the bassinet's own Soothe timer should end, if Soothe was started here.
        sootheEndsAt: this.deadlines[b.mac] ? this.deadlines[b.mac] - (this.t.backstopMs - SOOTHE_MINUTES * 60_000) : null,
        motionRunning: this.motionRunning(b.mac),
      })),
    };
  }
}
