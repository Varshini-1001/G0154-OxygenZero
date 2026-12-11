/* OXYGEN ZERO (G0154). Plain JavaScript, no framework and no build step.
   Sections, in order: shared numbers, collision, player, oxygen, input, effects, platforms, hazards,
   objects, the five levels, scoring, drawing, sound, the game engine, saving, menu backdrop, icons, interface. */
(function () {
'use strict';

// ============================================================================================
// SHARED NUMBERS AND HELPERS
// ============================================================================================
// Shared numbers for the whole game. All distances are in logical pixels on a fixed 960 x 540 screen.
const W = 960, H = 540;
const TAU = Math.PI * 2;

const PAL = {
  abyss: '#07111A', ocean: '#0B2538', navy: '#123A52', cyan: '#36E5F5', red: '#FF4057',
  amber: '#FFB84D', green: '#83F28F', ice: '#EAF7FF', steel: '#718797', purple: '#7657A8',
};

const PHYS = {
  gravity: 1500, jump: 540, walk: 135, run: 220, accel: 1500, airAccel: 950, friction: 1700, maxFall: 720,
  coyote: 0.09, buffer: 0.12, wadeSpeed: 0.62, wadeJump: 0.95,
};
const PLAYER = { w: 18, h: 34, hp: 3 };

// Oxygen, in percent per second unless noted. A level's `drain` multiplies the per-second rates.
const O2 = {
  idle: 1.0,        // always
  walk: 0.8,        // added while walking
  run: 2.4,         // added while running
  interact: 1.2,    // added while working on a panel or station
  gas: 14,          // added inside toxic gas
  submerged: 5,     // added while the helmet is under water
  safe: 0.3,        // multiplier inside a safe breathing zone
  capsule: 12, tank: 30, shock: 4,
};

// Floor heights. Tier 0 is the ground; each tier is one jump (80 px) above the last.
const TIER = [504, 424, 344, 264, 184, 104];

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const ease = (t) => t * t * (3 - 2 * t);
const rgba = (hex, a) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
};
/** Deterministic 0..1 noise from an integer, for stable procedural art. */
const hash = (n) => { const s = Math.sin(n * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); };
/** True during the "on" part of a repeating on/off cycle. */
const cycleOn = (t, c) => ((t + (c.phase || 0)) % (c.on + c.off)) < c.on;
/** Seconds until the cycle next switches on (0 while on). */
const cycleWarn = (t, c) => { const p = (t + (c.phase || 0)) % (c.on + c.off); return p < c.on ? 0 : c.on + c.off - p; };

// ============================================================================================
// COLLISION DETECTION
// ============================================================================================
// Collision detection. Bodies are axis-aligned boxes { x, y, w, h } with x, y at the top-left.
const overlap = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const pointIn = (px, py, r) => px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h;

/** Move a body horizontally and stop it at solid walls. Returns the wall it hit, if any. */
function moveX(p, solids, dx) {
  if (!dx) return null;
  p.x += dx;
  let hit = null;
  for (const s of solids) {
    if (!overlap(p, s)) continue;
    p.x = dx > 0 ? s.x - p.w : s.x + s.w;
    hit = s;
  }
  return hit;
}

/**
 * Move a body vertically. Solids block from both sides; one-way platforms only catch a body
 * that was above them and is moving down. Returns { ground, head }.
 */
function moveY(p, solids, oneways, dy) {
  const prevBottom = p.y + p.h;
  p.y += dy;
  let ground = null, head = false;
  for (const s of solids) {
    if (!overlap(p, s)) continue;
    if (dy > 0) { p.y = s.y - p.h; ground = s; } else { p.y = s.y + s.h; head = true; }
  }
  if (dy >= 0) {
    for (const o of oneways) {
      if (p.x + p.w <= o.x + 1 || p.x >= o.x + o.w - 1) continue;
      const wasAbove = prevBottom <= Math.max(o.prevY ?? o.y, o.y) + 0.5;
      if (wasAbove && p.y + p.h >= o.y) { p.y = o.y - p.h; ground = o; }
    }
  }
  return { ground, head };
}

/** Top of the first static surface below a point, used to find where debris lands. */
function surfaceBelow(x, y, solids, oneways) {
  let best = Infinity;
  for (const s of solids) if (x >= s.x && x <= s.x + s.w && s.y >= y && s.y < best) best = s.y;
  for (const o of oneways) if (x >= o.x && x <= o.x + o.w && o.y >= y && o.y < best) best = o.y;
  return best;
}

// ============================================================================================
// PLAYER
// ============================================================================================
// The explorer: state, movement, jumping and the animation state the renderer draws.

function createPlayer(x, y) {
  return {
    x, y: y - PLAYER.h, w: PLAYER.w, h: PLAYER.h, vx: 0, vy: 0, face: 1,
    ground: null, coyote: 0, buffer: 0, stun: 0, invuln: 0, hp: PLAYER.hp,
    running: false, moving: false, wading: false, submerged: false,
    action: null, actionT: 0,   // 'interact' | 'repair' | 'collect' | 'victory'
    dead: false, deadT: 0, anim: 'idle', animT: 0, stepT: 0,
  };
}

/**
 * Advance the player by dt seconds.
 * world = { solids, oneways, waterY }. Returns a list of events: 'jump', 'land', 'step'.
 */
function stepPlayer(p, input, world, dt) {
  const events = [];
  p.stun = Math.max(0, p.stun - dt);
  p.invuln = Math.max(0, p.invuln - dt);
  p.coyote = Math.max(0, p.coyote - dt);
  p.buffer = Math.max(0, p.buffer - dt);
  if (p.actionT > 0) { p.actionT -= dt; if (p.actionT <= 0) p.action = null; }

  const feet = p.y + p.h;
  p.wading = feet > world.waterY + 4;
  p.submerged = p.y + 6 > world.waterY;

  const free = !p.dead && p.stun <= 0 && p.action !== 'victory';
  const dir = free ? (input.right ? 1 : 0) - (input.left ? 1 : 0) : 0;
  p.running = free && dir !== 0 && !!input.run;
  p.moving = dir !== 0;
  if (dir) p.face = dir;

  const slow = p.wading ? PHYS.wadeSpeed : 1;
  const target = dir * (p.running ? PHYS.run : PHYS.walk) * slow;
  const rate = (p.ground ? (dir ? PHYS.accel : PHYS.friction) : PHYS.airAccel) * dt;
  p.vx = p.vx < target ? Math.min(target, p.vx + rate) : Math.max(target, p.vx - rate);

  if (free && input.jumpPressed) p.buffer = PHYS.buffer;
  if (free && p.buffer > 0 && (p.ground || p.coyote > 0)) {
    p.vy = -PHYS.jump * (p.wading ? PHYS.wadeJump : 1);
    p.ground = null; p.coyote = 0; p.buffer = 0;
    events.push('jump');
  }
  if (free && !input.jump && p.vy < -210) p.vy = -210; // releasing jump early gives a short hop

  p.vy = Math.min(p.submerged ? 300 : PHYS.maxFall, p.vy + PHYS.gravity * (p.submerged ? 0.6 : 1) * dt);

  // A platform that moved under our feet carries us with it.
  const rider = p.ground && p.ground.dx !== undefined ? p.ground : null;
  if (rider) { moveX(p, world.solids, rider.dx); p.y = rider.y - p.h; }

  moveX(p, world.solids, p.vx * dt);
  p.x = clamp(p.x, 0, W - p.w);
  const wasGround = p.ground, fallSpeed = p.vy;
  const res = moveY(p, world.solids, world.oneways, p.vy * dt);
  if (res.head && p.vy < 0) p.vy = 0;
  if (res.ground) {
    if (!wasGround && fallSpeed > 260) events.push('land');
    p.vy = 0; p.ground = res.ground; p.coyote = PHYS.coyote;
  } else p.ground = null;

  if (p.ground && Math.abs(p.vx) > 40) {
    p.stepT -= dt * (Math.abs(p.vx) / PHYS.walk);
    if (p.stepT <= 0) { p.stepT = 0.34; events.push('step'); }
  }

  const prev = p.anim;
  p.anim = p.dead ? 'death' : p.stun > 0 ? 'damaged' : p.action ? p.action
    : !p.ground ? (p.vy < 0 ? 'jump' : 'fall') : Math.abs(p.vx) > 160 ? 'run' : Math.abs(p.vx) > 14 ? 'walk' : 'idle';
  p.animT = p.anim === prev ? p.animT + dt : 0;
  if (p.dead) p.deadT += dt;
  return events;
}

// ============================================================================================
// OXYGEN SYSTEM
// ============================================================================================
// The oxygen conservation mechanic: what drains oxygen, what restores it, and the warning states.

const O2_STATES = [
  { id: 'stable', min: 70, label: 'Stable' },
  { id: 'caution', min: 40, label: 'Caution' },
  { id: 'critical', min: 20, label: 'Critical' },
  { id: 'emergency', min: 0.0001, label: 'Emergency' },
  { id: 'zero', min: -Infinity, label: 'Oxygen zero' },
];
const oxygenState = (pct) => O2_STATES.find((s) => pct >= s.min);

class OxygenSystem {
  constructor(start = 100, drain = 1) {
    this.value = start; this.drain = drain;
    this.rate = 0;        // current drain in % per second (shown in the HUD)
    this.used = 0;        // total oxygen consumed this level
    this.refilled = 0;    // total oxygen restored this level
    this.gain = 0;        // seconds left on the "refill" glow
  }
  get state() { return oxygenState(this.value); }
  get empty() { return this.value <= 0; }

  /**
   * Drain oxygen for dt seconds of real game time (frame-rate independent).
   * ctx = { moving, running, working, inGas, submerged, inSafe }
   */
  update(dt, ctx) {
    let rate = O2.idle;
    if (ctx.moving) rate += ctx.running ? O2.run : O2.walk;
    if (ctx.working) rate += O2.interact;
    if (ctx.inGas) rate += O2.gas;
    if (ctx.submerged) rate += O2.submerged;
    if (ctx.inSafe) rate *= O2.safe;
    rate *= this.drain;
    this.rate = rate;
    this.gain = Math.max(0, this.gain - dt);
    this.spend(rate * dt);
  }
  spend(amount) {
    const a = Math.min(this.value, amount);
    this.value -= a; this.used += a;
  }
  /** Restore oxygen. Returns how much was actually added. */
  refill(amount) {
    const a = clamp(amount, 0, 100 - this.value);
    this.value += a; this.refilled += a; this.gain = 1.2;
    return a;
  }
  /** A breached suit vents everything at once. */
  vent() { this.used += this.value; this.value = 0; }
}

// ============================================================================================
// KEYBOARD AND TOUCH INPUT
// ============================================================================================
// Keyboard and touch input mapped to game actions.
const KEYS = {
  ArrowLeft: 'left', KeyA: 'left', ArrowRight: 'right', KeyD: 'right',
  Space: 'jump', ArrowUp: 'jump', KeyW: 'jump',
  ShiftLeft: 'run', ShiftRight: 'run', KeyE: 'interact',
};

class Input {
  constructor() {
    this.keys = {}; this.virtual = {}; this.prev = {}; this.tapped = {};
    this.state = { left: false, right: false, jump: false, run: false, interact: false, jumpPressed: false, interactPressed: false, any: false };
    this.onPause = null; this.onRestart = null; this.onFirst = null; this.attached = false;
    this.down = (e) => {
      if (e.code === 'Escape') { e.preventDefault(); this.onPause?.(); return; }
      if (e.code === 'KeyR' && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) { this.onRestart?.(); return; }
      const a = KEYS[e.code];
      if (!a) return;
      e.preventDefault();
      if (!e.repeat) { this.keys[e.code] = true; this.tapped[a] = true; this.onFirst?.(); }
    };
    this.up = (e) => { if (KEYS[e.code]) this.keys[e.code] = false; };
    this.blur = () => { this.keys = {}; this.virtual = {}; };
  }
  attach() {
    if (this.attached || typeof window === 'undefined') return;
    window.addEventListener('keydown', this.down); window.addEventListener('keyup', this.up); window.addEventListener('blur', this.blur);
    this.attached = true;
  }
  detach() {
    if (!this.attached) return;
    window.removeEventListener('keydown', this.down); window.removeEventListener('keyup', this.up); window.removeEventListener('blur', this.blur);
    this.attached = false;
  }
  /** Touch buttons (and the test bot) drive the same actions as the keyboard. */
  setVirtual(action, on) { this.virtual[action] = on; if (on) { this.tapped[action] = true; this.onFirst?.(); } }
  clear() { this.keys = {}; this.virtual = {}; this.prev = {}; this.tapped = {}; }
  /** Read the actions once per simulation step. */
  poll() {
    const s = this.state, now = {};
    for (const code in this.keys) if (this.keys[code]) now[KEYS[code]] = true;
    for (const a in this.virtual) if (this.virtual[a]) now[a] = true;
    for (const a in this.tapped) now[a] = true;      // a tap shorter than one frame still counts once
    this.tapped = {};
    s.left = !!now.left; s.right = !!now.right; s.jump = !!now.jump; s.run = !!now.run; s.interact = !!now.interact;
    s.jumpPressed = s.jump && !this.prev.jump;
    s.interactPressed = s.interact && !this.prev.interact;
    s.any = s.left || s.right || s.jump || s.interact;
    this.prev = { jump: s.jump, interact: s.interact };
    return s;
  }
}

// ============================================================================================
// PARTICLES AND SCREEN SHAKE
// ============================================================================================
// Particles, floating text and screen shake.

const MAX = 420;

class Effects {
  constructor(enabled) { this.enabled = enabled; this.list = []; this.shake = 0; this.flash = 0; this.flashColor = '#fff'; }
  add(p) { if (this.enabled && this.list.length < MAX) this.list.push({ vx: 0, vy: 0, g: 0, size: 2, life: 0.6, ...p, max: p.life ?? 0.6 }); }
  burst(x, y, n, o) {
    for (let i = 0; i < n; i++) {
      const a = (o.angle ?? 0) + (Math.random() - 0.5) * (o.spread ?? TAU), s = (o.speed ?? 80) * (0.4 + Math.random() * 0.8);
      this.add({ x: x + (Math.random() - 0.5) * (o.jitter ?? 4), y: y + (Math.random() - 0.5) * (o.jitter ?? 4), vx: Math.cos(a) * s, vy: Math.sin(a) * s,
        g: o.g ?? 0, size: (o.size ?? 2) * (0.6 + Math.random() * 0.8), life: (o.life ?? 0.5) * (0.6 + Math.random() * 0.8), color: o.color, kind: o.kind || 'dot' });
    }
  }
  text(x, y, text, color) { this.add({ x, y, vy: -34, life: 1.3, kind: 'text', text, color }); }
  kick(amount) { if (this.enabled) this.shake = Math.max(this.shake, amount); }
  tint(color, amount) { if (this.enabled) { this.flash = Math.max(this.flash, amount); this.flashColor = color; } }
  update(dt) {
    this.shake = Math.max(0, this.shake - dt * 14);
    this.flash = Math.max(0, this.flash - dt * 2.2);
    const l = this.list;
    for (let i = l.length - 1; i >= 0; i--) {
      const p = l[i];
      p.life -= dt;
      if (p.life <= 0) { l[i] = l[l.length - 1]; l.pop(); continue; }
      p.vy += p.g * dt; p.x += p.vx * dt; p.y += p.vy * dt;
      if (p.kind === 'bubble') p.x += Math.sin(p.life * 9 + p.y * 0.1) * 12 * dt;
    }
  }
}

// ============================================================================================
// MOVING PLATFORMS, MOVING WALLS, COLLAPSING PLATES
// ============================================================================================
// Things you stand on or get blocked by that change over time:
// moving platforms, the escape lift, moving walls (gates) and collapsing floor plates.

const HOLD = { platform: 0.08, gate: 0.3, lift: 0.16 };

/** 0..1 back-and-forth motion with a pause at each end. u is the position in the cycle, 0..1. */
function pingPong(u, hold) {
  const seg = (1 - 2 * hold) / 2;
  if (u < hold) return 0;
  if (u < hold + seg) return ease((u - hold) / seg);
  if (u < 2 * hold + seg) return 1;
  return 1 - ease((u - 2 * hold - seg) / seg);
}

class Platforms {
  constructor(level) {
    this.movers = (level.movers || []).map((m) => ({
      ...m, h: m.h ?? 10, ax: m.x, ay: m.y, bx: m.to[0], by: m.to[1],
      t: (m.phase || 0) * m.period, active: m.active !== false, dx: 0, dy: 0, prevY: m.y, f: 0,
    }));
    this.crumbles = (level.crumbles || []).map(([x, y, w]) => ({ x, y, w, h: 10, state: 'idle', t: 0, crumble: true }));
    for (const m of this.movers) this.place(m);
    for (const m of this.movers) { m.dx = 0; m.dy = 0; m.prevY = m.y; }
  }
  place(m) {
    const f = pingPong((m.t / m.period) % 1, HOLD[m.kind] ?? 0.1);
    const nx = lerp(m.ax, m.bx, f), ny = lerp(m.ay, m.by, f);
    m.dx = nx - m.x; m.dy = ny - m.y; m.prevY = m.y; m.x = nx; m.y = ny; m.f = f;
  }
  get(id) { return this.movers.find((m) => m.id === id); }
  activate(id) { const m = this.get(id); if (m && !m.active) { m.active = true; m.t = 0; } }

  /** Returns events: { type: 'crumble' | 'crumbleBack', x, y, w }. */
  update(dt, player) {
    const events = [];
    for (const m of this.movers) {
      if (m.active) m.t += dt;
      this.place(m);
    }
    for (const c of this.crumbles) {
      if (c.state === 'idle') { if (player.ground === c) { c.state = 'shake'; c.t = 0.5; events.push({ type: 'crack', x: c.x, y: c.y, w: c.w }); } }
      else if (c.state === 'shake') { c.t -= dt; if (c.t <= 0) { c.state = 'gone'; c.t = 3.2; events.push({ type: 'crumble', x: c.x, y: c.y, w: c.w }); } }
      else { c.t -= dt; if (c.t <= 0) { c.state = 'idle'; events.push({ type: 'crumbleBack', x: c.x, y: c.y, w: c.w }); } }
    }
    return events;
  }
  /** Gates are full solids. */
  solids() { return this.movers.filter((m) => m.kind === 'gate'); }
  /** Platforms, the lift and intact floor plates can be landed on from above. */
  oneways() { return [...this.movers.filter((m) => m.kind !== 'gate'), ...this.crumbles.filter((c) => c.state !== 'gone')]; }
}

// ============================================================================================
// HAZARDS
// ============================================================================================
// Environmental dangers: rising water, electrified water, electrical arcs, toxic gas, falling debris,
// plus the safe breathing zones that protect against them.

const WARN = 0.9;        // seconds of warning before debris falls
const DEBRIS = 22;       // size of a falling chunk

class Hazards {
  constructor(level) {
    this.water = level.water ? { ...level.water, y0: level.water.y } : null;
    this.waterY = this.water ? this.water.y : H + 60;
    this.shockWater = (level.shockWater || []).map((z) => ({ ...z }));
    this.sparks = (level.sparks || []).map((s) => ({ ...s, active: false, warn: 9 }));
    this.gas = (level.gas || []).map((g) => ({ ...g, active: true, warn: 9 }));
    this.safe = (level.safe || []).map((s) => ({ ...s, on: !s.needs }));
    this.debris = (level.debris || []).map((d) => ({ ...d, timer: d.every * (1 - (d.phase || 0)), state: 'idle', y: 0, vy: 0, landY: H, rot: 0 }));
    this.cleared = new Set();     // gas groups switched off by ventilation
    this.t = 0;
  }
  clearGas(group) { this.cleared.add(group); }
  enableSafe(id) { for (const s of this.safe) if (s.id === id) s.on = true; }

  /** world = { solids, oneways } for finding where debris lands. Returns events. */
  update(dt, world) {
    const events = [];
    this.t += dt;
    const t = this.t;
    if (this.water && t > this.water.delay && this.waterY > this.water.to) this.waterY = Math.max(this.water.to, this.waterY - this.water.rate * dt);
    for (const z of this.shockWater) { z.active = cycleOn(t, z); z.warn = cycleWarn(t, z); }
    for (const s of this.sparks) {
      const was = s.active;
      s.active = cycleOn(t, s); s.warn = cycleWarn(t, s);
      if (s.active && !was) events.push({ type: 'spark', x: s.x + s.w / 2, y: s.y + s.h / 2 });
    }
    for (const g of this.gas) {
      const was = g.active;
      g.active = !this.cleared.has(g.group) && (g.on === undefined || cycleOn(t, g));
      g.warn = g.on === undefined ? 9 : cycleWarn(t, g);
      if (g.active && !was && g.on !== undefined) events.push({ type: 'gas', x: g.x + g.w / 2, y: g.y + g.h / 2 });
    }
    for (const d of this.debris) {
      if (d.state === 'idle') {
        d.timer -= dt;
        if (d.timer <= 0) { d.state = 'warn'; d.timer = WARN; d.landY = surfaceBelow(d.x, 30, world.solids, world.oneways); events.push({ type: 'debrisWarn', x: d.x, y: d.landY }); }
      } else if (d.state === 'warn') {
        d.timer -= dt;
        if (d.timer <= 0) { d.state = 'fall'; d.y = 26; d.vy = 60; d.landY = surfaceBelow(d.x, 30, world.solids, world.oneways); }
      } else {
        d.vy += 1100 * dt; d.y += d.vy * dt; d.rot += dt * 5;
        if (d.y + DEBRIS / 2 >= d.landY) { d.state = 'idle'; d.timer = d.every - WARN; events.push({ type: 'debrisHit', x: d.x, y: d.landY }); }
      }
    }
    return events;
  }

  /** What is affecting the player right now. */
  check(p) {
    const cx = p.x + p.w / 2, cy = p.y + p.h / 2;
    const res = { inGas: false, inSafe: false, shock: false, debris: false };
    for (const s of this.safe) if (s.on && pointIn(cx, cy, s)) res.inSafe = true;
    if (!res.inSafe) for (const g of this.gas) if (g.active && pointIn(cx, cy, g)) res.inGas = true;
    for (const s of this.sparks) if (s.active && overlap(p, s)) res.shock = true;
    if (p.wading) for (const z of this.shockWater) if (z.active && cx > z.x && cx < z.x + z.w) res.shock = true;
    for (const d of this.debris) {
      if (d.state === 'fall' && overlap(p, { x: d.x - DEBRIS / 2, y: d.y - DEBRIS / 2, w: DEBRIS, h: DEBRIS })) res.debris = true;
    }
    return res;
  }
}

// ============================================================================================
// COLLECTIBLES, MACHINERY, DOORS, OBJECTIVES
// ============================================================================================
// Everything the player collects or operates: oxygen capsules and tanks, refill stations, access cards,
// doors, switches, control panels, checkpoints and the exit. Also tracks the level objectives.

const REACH_X = 26, REACH_Y = 22, DOOR_W = 12, DOOR_H = 68, STATION_TIME = 0.8;

class ObjectManager {
  constructor(level) {
    const item = ([x, y], kind) => ({ x, y, kind, taken: false });
    this.capsules = (level.capsules || []).map((c) => item(c, 'capsule'));
    this.tanks = (level.tanks || []).map((c) => item(c, 'tank'));
    this.cards = (level.cards || []).map((c) => ({ ...c, taken: false }));
    this.stations = (level.stations || []).map((s) => ({ ...s, kind: 'station', max: s.charges, progress: 0, flash: 0 }));
    this.switches = (level.switches || []).map((s) => ({ ...s, kind: 'switch', on: false }));
    this.panels = (level.panels || []).map((p) => ({ ...p, kind: 'panel', progress: 0, done: false }));
    this.doors = (level.doors || []).map((d) => ({ ...d, w: DOOR_W, h: d.h || DOOR_H, open: 0, latched: false, left: 0 }));
    this.checkpoints = (level.checkpoints || []).map(([x, y]) => ({ x, y, on: false }));
    this.exit = { ...level.exit, open: 0, ready: false };
    this.objectives = level.objectives.map((o) => ({ ...o, done: false }));
    this.inventory = new Set();
    this.pressed = {};            // switch id -> time of last press (for timed doors)
    this.target = null;           // interactable in reach
    this.working = false;         // holding E on a station or panel this step
    this.blocked = '';            // why the target cannot be used
    this.spawn = level.start;
    this.t = 0;
  }
  get panelsDone() { return this.panels.filter((p) => p.done).length; }
  get capsulesTaken() { return this.capsules.filter((c) => c.taken).length + this.tanks.filter((c) => c.taken).length; }
  get capsuleTotal() { return this.capsules.length + this.tanks.length; }
  get stationCharges() { return this.stations.reduce((n, s) => n + s.charges, 0); }
  get objective() { return this.objectives.find((o) => !o.done) || this.objectives[this.objectives.length - 1]; }
  get objectivesDone() { return this.objectives.filter((o) => o.done).length; }
  isDone(id) { return this.panels.some((p) => p.id === id && p.done) || this.switches.some((s) => s.id === id && s.on) || this.inventory.has(id); }

  /** Closed doors block movement. */
  doorSolids() { return this.doors.filter((d) => d.open < 0.7).map((d) => d.box || (d.box = { x: d.x, y: d.y - d.h, w: d.w, h: d.h })); }

  missing(panel) {
    for (const need of panel.needs || []) {
      if (this.isDone(need)) continue;
      const card = this.cards.find((c) => c.id === need);
      if (card) return `${card.name} required`;
      const other = this.panels.find((p) => p.id === need) || this.switches.find((s) => s.id === need);
      return other ? `Locked: ${other.label.toLowerCase()} first` : 'Locked';
    }
    return '';
  }

  /** Returns events for sound, particles and toasts. */
  update(dt, game) {
    const { player: p, oxygen, pad: input } = game, events = [];
    this.t += dt;
    const cx = p.x + p.w / 2, feet = p.y + p.h;
    const touching = (o, r = 16) => Math.abs(cx - o.x) < r && Math.abs(p.y + p.h / 2 - o.y) < 26;

    for (const c of this.capsules) if (!c.taken && touching(c)) { c.taken = true; events.push({ type: 'capsule', x: c.x, y: c.y, amount: oxygen.refill(O2.capsule) }); }
    for (const c of this.tanks) if (!c.taken && touching(c)) { c.taken = true; events.push({ type: 'tank', x: c.x, y: c.y, amount: oxygen.refill(O2.tank) }); }
    for (const c of this.cards) if (!c.taken && touching(c)) { c.taken = true; this.inventory.add(c.id); events.push({ type: 'card', x: c.x, y: c.y, name: c.name }); }
    this.checkpoints.forEach((c) => {
      if (!c.on && Math.abs(cx - c.x) < 18 && Math.abs(feet - c.y) < 30) {
        this.checkpoints.forEach((o) => { o.on = false; }); c.on = true; this.spawn = [c.x, c.y];
        events.push({ type: 'checkpoint', x: c.x, y: c.y });
      }
    });

    // Find what is in reach.
    let best = null, bestD = REACH_X + 1;
    const consider = (o) => {
      const d = Math.abs(cx - o.x);
      if (d < bestD && Math.abs(feet - o.y) < REACH_Y) { best = o; bestD = d; }
    };
    this.stations.forEach(consider);
    this.switches.forEach(consider);
    this.panels.forEach((o) => { if (!o.done) consider(o); });
    this.target = p.dead || p.stun > 0 ? null : best;
    this.working = false; this.blocked = '';

    const t = this.target;
    if (t && t.kind === 'switch') {
      if (input.interactPressed) {
        const first = !t.on;
        t.on = true; this.pressed[t.id] = this.t; oxygen.spend(0.5);
        p.action = 'interact'; p.actionT = 0.3;
        events.push({ type: 'switch', x: t.x, y: t.y, first, label: t.label });
      }
    } else if (t && t.kind === 'station') {
      if (t.charges <= 0) this.blocked = 'Station empty';
      else if (oxygen.value >= 99) this.blocked = 'Oxygen already full';
      else if (input.interact) {
        this.working = true; p.action = 'interact'; p.actionT = 0.15;
        t.progress += dt / STATION_TIME;
        if (t.progress >= 1) { t.progress = 0; t.charges -= 1; t.flash = 1; events.push({ type: 'station', x: t.x, y: t.y, amount: oxygen.refill(t.amount), left: t.charges }); }
      }
    } else if (t && t.kind === 'panel') {
      this.blocked = this.missing(t);
      if (this.blocked) { if (input.interactPressed) events.push({ type: 'denied', x: t.x, y: t.y, text: this.blocked }); }
      else if (input.interact) {
        this.working = true; p.action = 'repair'; p.actionT = 0.15;
        t.progress += dt / t.hold;
        if (t.progress >= 1) { t.progress = 1; t.done = true; events.push({ type: 'panel', x: t.x, y: t.y, panel: t }); }
      }
    }
    for (const s of this.stations) { if (s !== t || !this.working) s.progress = Math.max(0, s.progress - dt * 1.5); s.flash = Math.max(0, s.flash - dt * 1.5); }
    for (const pn of this.panels) if (!pn.done && (pn !== t || !this.working)) pn.progress = Math.max(0, pn.progress - dt * 0.35);

    // Doors
    for (const d of this.doors) {
      let want = d.latched;
      if (d.type === 'card' && !d.latched && this.inventory.has(d.card) && Math.abs(cx - (d.x + d.w / 2)) < 50 && Math.abs(feet - d.y) < 40) want = d.latched = true;
      if (d.type === 'switch' && !d.latched && d.switches.every((id) => this.switches.find((s) => s.id === id)?.on)) want = d.latched = true;
      if (d.type === 'timed') {
        const at = this.pressed[d.trigger];
        d.left = at === undefined ? 0 : Math.max(0, d.time - (this.t - at));
        want = d.left > 0;
      }
      const was = d.open, wasWant = d.want;
      d.want = want;
      d.open = want ? Math.min(1, d.open + dt * 3) : Math.max(0, d.open - dt * 3);
      if (want && !wasWant) events.push({ type: 'door', x: d.x, y: d.y - d.h / 2, opening: true });
      if (!want && wasWant) events.push({ type: 'door', x: d.x, y: d.y - d.h / 2, opening: false });
      if (was >= 0.7 && d.open < 0.7) {
        const box = this.doorSolids().find((b) => b.x === d.x);
        if (box && overlap(p, box)) p.x = cx < d.x + d.w / 2 ? d.x - p.w : d.x + d.w; // a closing door nudges you clear
      }
    }

    // Objectives and the exit
    for (const o of this.objectives) {
      if (o.done || o.exit) continue;
      const done = o.card ? this.inventory.has(o.card)
        : o.switches ? o.switches.every((id) => this.switches.find((s) => s.id === id)?.on)
        : o.switch ? !!this.switches.find((s) => s.id === o.switch)?.on
        : !!this.panels.find((pn) => pn.id === o.panel)?.done;
      if (done) { o.done = true; events.push({ type: 'objective', text: o.text }); }
    }
    const ready = this.objectives.every((o) => o.done || o.exit);
    if (ready && !this.exit.ready) { this.exit.ready = true; events.push({ type: 'exitOpen', x: this.exit.x, y: this.exit.y - 30 }); }
    this.exit.open = this.exit.ready ? Math.min(1, this.exit.open + dt * 2) : 0;
    if (this.exit.open >= 1 && p.ground && Math.abs(cx - this.exit.x) < 14 && Math.abs(feet - this.exit.y) < 12) {
      this.objectives.forEach((o) => { o.done = true; });
      events.push({ type: 'escaped' });
    }
    return events;
  }
}

// ============================================================================================
// LEVEL HELPERS
// ============================================================================================
// Small helpers so the level files read as layouts rather than raw numbers.

const [G, T1, T2, T3, T4, T5] = TIER;
/** Outer walls and ceiling of the single-screen room. */
const frame = () => [[0, 0, 16, H], [W - 16, 0, 16, H], [0, 0, W, 24]];
/** A stretch of ground floor from x1 to x2. */
const floor = (x1, x2) => [x1, G, x2 - x1, H - G];
/** A one-way platform from x1 to x2 at height y. */
const ledge = (x1, x2, y) => [x1, y, x2 - x1];
/** Where a pickup floats above a floor at height y. */
const on = (x, y) => [x, y - 18];

// ============================================================================================
// LEVEL 1
// ============================================================================================
// LEVEL 1 - THE BREACHED LAB (Easy). Teaches moving, jumping, oxygen, a refill station, a card and a panel.

const Level1 = {
  id: 1, name: 'The Breached Lab', difficulty: 'Easy', theme: 'lab',
  story: 'You wake on the floor of Lab 3. The oxygen plant is dead and your suit gauge is already falling.',
  blurb: 'Learn to move, refill your suit and open the lab exit.',
  par: 26, drain: 1.0, startOxygen: 64, start: [48, G],
  solids: [...frame(), floor(16, 300), floor(350, 944)],      // the gap is a damaged floor section
  oneways: [ledge(430, 600, T1), ledge(640, 800, T2)],
  sparks: [{ x: 540, y: G - 22, w: 46, h: 22, on: 0.9, off: 2.1 }],
  capsules: [on(200, G), on(515, T1), on(700, T2)],
  stations: [{ x: 640, y: G, charges: 2, amount: 40 }],
  cards: [{ id: 'lab', name: 'Emergency access card', x: 770, y: T2 - 18 }],
  panels: [{ id: 'control', x: 835, y: G, hold: 1.2, needs: ['lab'], label: 'Emergency control panel', verb: 'Activate' }],
  checkpoints: [[385, G]],
  exit: { x: 905, y: G },
  objectives: [
    { id: 'card', text: 'Find the emergency access card', card: 'lab' },
    { id: 'panel', text: 'Activate the emergency control panel', panel: 'control' },
    { id: 'exit', text: 'Reach the exit door', exit: true },
  ],
  tips: [
    { x: 30, text: 'Move with A / D or the arrow keys', touch: 'Hold the arrow buttons to move' },
    { x: 215, text: 'Jump the broken floor with Space', touch: 'Tap the jump button to clear the broken floor' },
    { x: 400, text: 'Every breath costs oxygen. Running with Shift costs the most.', touch: 'Every breath costs oxygen. Running costs the most.' },
    { x: 590, text: 'Hold E at an oxygen station to refill your suit', touch: 'Hold the hand button at an oxygen station to refill' },
  ],
  stars: [2400, 3400],
};

// ============================================================================================
// LEVEL 2
// ============================================================================================
// LEVEL 2 - FLOODED CORRIDOR (Normal). Moving platforms, rising water, two switches, a timed door and a countdown.

const Level2 = {
  id: 2, name: 'Flooded Corridor', difficulty: 'Normal', theme: 'corridor',
  story: 'The service corridor is taking on water. The far hatch will only open with both emergency switches thrown.',
  blurb: 'Ride the shifting platforms, throw two switches and beat the timed door.',
  par: 45, drain: 1.35, countdown: 75, start: [44, G],
  solids: [...frame(), floor(16, 944), [790, 24, 12, 172]],   // the last block is the frame above the timed door
  oneways: [ledge(70, 190, T1), ledge(430, 596, T2), ledge(680, 930, T1), ledge(680, 944, T3)],
  movers: [
    { id: 'shuttle', kind: 'platform', x: 210, y: T1, w: 80, to: [340, T1], period: 5 },
    { id: 'hoist', kind: 'platform', x: 600, y: T1, w: 80, to: [600, T3], period: 6 },
  ],
  water: { y: 492, to: 376, delay: 6, rate: 2.0 },
  shockWater: [{ x: 330, w: 140, on: 1.4, off: 2.2 }, { x: 760, w: 90, on: 1.2, off: 2.4, phase: 1.1 }],
  capsules: [on(460, T2), on(800, T1), [250, 388], [640, 300]],
  stations: [{ x: 730, y: T1, charges: 1, amount: 35 }],
  switches: [{ id: 'a', x: 525, y: T2, label: 'Emergency switch A' }, { id: 'b', x: 885, y: T1, label: 'Emergency switch B' }],
  doors: [{ id: 'bulkhead', type: 'timed', trigger: 'b', time: 13, x: 790, y: T3 }],
  checkpoints: [[445, T2]],
  exit: { x: 905, y: T3 },
  objectives: [
    { id: 'a', text: 'Throw emergency switch A', switch: 'a' },
    { id: 'b', text: 'Throw emergency switch B to open the timed door', switch: 'b' },
    { id: 'exit', text: 'Get through the timed door to the exit', exit: true },
  ],
  tips: [{ x: 30, text: 'The water is rising. Climb, and stay out of sparking water.', touch: 'The water is rising. Climb, and stay out of sparking water.' }],
  stars: [2250, 3200],
};

// ============================================================================================
// LEVEL 3
// ============================================================================================
// LEVEL 3 - TOXIC REACTOR (Medium). Toxic gas, safe breathing zones, ventilation controls, collapsing plates.
// The two ledges on the far right are the way back up if you drop into the right-hand gas before clearing it.

const Level3 = {
  id: 3, name: 'Toxic Reactor', difficulty: 'Medium', theme: 'reactor',
  story: 'The reactor hall is filling with coolant gas. Leaking oxygen pipes are the only places left to breathe.',
  blurb: 'Clear the gas with two ventilation controls, then repair the reactor.',
  par: 42, drain: 1.45, start: [44, G],
  solids: [...frame(), floor(16, 944), [440, T3, 80, G - T3]],   // the reactor column
  oneways: [ledge(70, 190, T1), ledge(210, 340, T2), ledge(50, 180, T3), ledge(600, 790, T3), ledge(800, 920, T1), ledge(840, 944, T2)],
  crumbles: [[180, T3, 65], [245, T3, 65], [310, T3, 65], [375, T3, 65], [520, T3, 80]],
  gas: [
    { x: 195, y: 150, w: 245, h: 194, group: 'A' },
    { x: 250, y: 410, w: 186, h: 94, group: 'A' },
    { x: 524, y: 330, w: 420, h: 174, group: 'B' },
  ],
  safe: [{ x: 36, y: 180, w: 150, h: 84 }, { x: 596, y: 180, w: 200, h: 84 }],
  sparks: [{ x: 456, y: T3 - 22, w: 48, h: 22, on: 1.0, off: 2.0 }, { x: 640, y: G - 22, w: 44, h: 22, on: 0.9, off: 1.7, phase: 0.6 }],
  capsules: [on(130, T1), on(330, T3), on(650, T3), on(860, T1)],
  tanks: [on(400, G), on(572, G)],
  stations: [{ x: 150, y: G, charges: 1, amount: 35 }],
  panels: [
    { id: 'ventA', x: 85, y: T3, hold: 1.4, label: 'Ventilation control A', verb: 'Activate', effect: { vent: 'A' } },
    { id: 'ventB', x: 705, y: T3, hold: 1.4, label: 'Ventilation control B', verb: 'Activate', effect: { vent: 'B' } },
    { id: 'reactor', x: 745, y: G, hold: 2.2, needs: ['ventB'], label: 'Reactor control system', verb: 'Repair' },
  ],
  checkpoints: [[120, T3], [650, T3]],
  exit: { x: 905, y: G },
  objectives: [
    { id: 'ventA', text: 'Activate ventilation control A', panel: 'ventA' },
    { id: 'ventB', text: 'Cross the reactor and activate ventilation control B', panel: 'ventB' },
    { id: 'reactor', text: 'Repair the reactor control system', panel: 'reactor' },
    { id: 'exit', text: 'Reach the exit door', exit: true },
  ],
  tips: [{ x: 30, text: 'Green gas burns through oxygen. Leaking oxygen pipes mark safe breathing zones.', touch: 'Green gas burns through oxygen. Leaking oxygen pipes mark safe breathing zones.' }],
  stars: [2500, 3550],
};

// ============================================================================================
// LEVEL 4
// ============================================================================================
// LEVEL 4 - THE COLLAPSING STATION (Hard). Moving walls, falling debris, rapid flooding, three stabilizers, a timed escape door.

const Level4 = {
  id: 4, name: 'The Collapsing Station', difficulty: 'Hard', theme: 'collapse',
  story: 'The hull is failing section by section. Three stabilizers will hold it together long enough to get out.',
  blurb: 'Outrun the flood, dodge debris and moving walls, and stabilize the section.',
  par: 70, drain: 1.35, countdown: 105, start: [44, G],
  solids: [
    ...frame(), floor(16, 944),
    [540, T3, 20, 172],          // lower bulkhead with the gate doorway under it
    [620, T1, 130, 12],          // walkway under the crusher
    [800, 24, 12, 92],           // frame above the timed escape door
  ],
  oneways: [
    ledge(560, 620, T1), ledge(780, 930, T2), ledge(600, 745, T3),
    ledge(240, 430, T3), ledge(50, 200, T3), ledge(150, 290, T2), ledge(300, 420, T1),
    ledge(260, 520, T4), ledge(700, 944, T4),
  ],
  crumbles: [[430, T3, 55], [485, T3, 55]],
  movers: [
    { id: 'gate', kind: 'gate', x: 540, y: 436, w: 20, h: 68, to: [540, 368], period: 4.4, phase: 0.3 },
    { id: 'crusher', kind: 'gate', x: 650, y: 356, w: 40, h: 68, to: [650, 290], period: 3.6, phase: 0.2 },
    { id: 'span', kind: 'platform', x: 520, y: T4, w: 80, to: [620, T4], period: 5 },
  ],
  water: { y: 520, to: 300, delay: 5, rate: 3.4 },
  sparks: [{ x: 300, y: T3 - 22, w: 44, h: 22, on: 1.0, off: 1.6 }, { x: 840, y: T4 - 22, w: 40, h: 22, on: 0.8, off: 1.5, phase: 0.5 }],
  debris: [{ x: 380, every: 3.4, phase: 0.2 }, { x: 755, every: 3.9, phase: 0.6 }, { x: 585, every: 4.6 }],
  capsules: [on(300, G), on(860, T2), on(160, T3), on(440, T4), [640, 150]],
  tanks: [on(175, T2)],
  stations: [{ x: 250, y: T2, charges: 2, amount: 40 }],
  switches: [{ id: 'override', x: 490, y: T4, label: 'Escape door override' }],
  doors: [{ id: 'escape', type: 'timed', trigger: 'override', time: 10, x: 800, y: T4 }],
  panels: [
    { id: 's1', x: 885, y: G, hold: 1.4, label: 'Stabilizer 1', verb: 'Activate' },
    { id: 's2', x: 85, y: T3, hold: 1.4, label: 'Stabilizer 2', verb: 'Activate' },
    { id: 's3', x: 300, y: T4, hold: 1.4, label: 'Stabilizer 3', verb: 'Activate' },
  ],
  checkpoints: [[830, T2], [340, T3], [350, T4]],
  exit: { x: 905, y: T4 },
  objectives: [
    { id: 's1', text: 'Activate stabilizer 1 before the lower deck floods', panel: 's1' },
    { id: 's2', text: 'Climb to the upper deck and activate stabilizer 2', panel: 's2' },
    { id: 's3', text: 'Activate stabilizer 3', panel: 's3' },
    { id: 'door', text: 'Throw the override and cross to the escape door', switch: 'override' },
    { id: 'exit', text: 'Get through the escape door before it seals', exit: true },
  ],
  tips: [{ x: 30, text: 'The deck is flooding fast. Time the moving wall and get to stabilizer 1.', touch: 'The deck is flooding fast. Time the moving wall and get to stabilizer 1.' }],
  stars: [2450, 3450],
};

// ============================================================================================
// LEVEL 5
// ============================================================================================
// LEVEL 5 - OXYGEN ZERO: FINAL ESCAPE (Very Hard). Every mechanic at once, ending with the escape lift.

const Level5 = {
  id: 5, name: 'Oxygen Zero: Final Escape', difficulty: 'Very Hard', theme: 'core',
  story: 'Central control. The reactor is venting, the plant is dark and the only way up is a dead elevator.',
  blurb: 'Card, reactor, oxygen generator, elevator. Then ride it out.',
  par: 100, drain: 1.3, countdown: 150, start: [60, G],
  solids: [...frame(), floor(16, 944), [780, T2, 164, 12], [780, 356, 20, 80]],   // control-room roof and door frame
  oneways: [
    ledge(50, 200, T1), ledge(210, 420, T2), ledge(40, 180, T3), ledge(330, 430, T4),
    ledge(560, 700, T1), ledge(760, 920, T3), ledge(520, 700, T5),
  ],
  crumbles: [[195, T4, 67], [262, T4, 68]],
  movers: [
    { id: 'gate', kind: 'gate', x: 780, y: 436, w: 20, h: 68, to: [780, 368], period: 4.6, phase: 0.3 },
    { id: 'shuttle', kind: 'platform', x: 610, y: T2, w: 70, to: [710, T2], period: 5.2 },
    { id: 'lift', kind: 'lift', x: 440, y: G, w: 80, to: [440, T5], period: 10, active: false },
  ],
  water: { y: 524, to: 392, delay: 35, rate: 1.6 },
  shockWater: [{ x: 600, w: 120, on: 1.2, off: 2.2 }],
  gas: [
    { x: 205, y: 250, w: 220, h: 94, group: 'R', on: 2.4, off: 4.0 },
    { x: 190, y: 100, w: 140, h: 84, group: 'R' },
  ],
  safe: [{ x: 36, y: 180, w: 150, h: 84 }, { id: 'gen', needs: true, x: 756, y: 180, w: 170, h: 84 }],
  sparks: [
    { x: 262, y: T2 - 22, w: 40, h: 22, on: 0.9, off: 1.9 },
    { x: 785, y: T3 - 22, w: 40, h: 22, on: 0.8, off: 1.6, phase: 0.7 },
  ],
  debris: [{ x: 385, every: 4.2, phase: 0.5 }, { x: 735, every: 3.6, phase: 0.1 }, { x: 250, every: 5, phase: 0.8 }],
  capsules: [on(130, T1), on(300, T2), on(655, T1), [745, 304], [480, 300], on(585, T5)],
  tanks: [on(352, T4)],
  stations: [{ x: 85, y: T3, charges: 2, amount: 40 }, { x: 595, y: T1, charges: 1, amount: 35 }],
  cards: [{ id: 'master', name: 'Master access card', x: 402, y: T4 - 18 }],
  panels: [
    { id: 'reactor', x: 385, y: T2, hold: 2.0, needs: ['master'], label: 'Reactor shutdown', verb: 'Disable', effect: { vent: 'R' } },
    { id: 'gen', x: 865, y: T3, hold: 1.8, needs: ['reactor'], label: 'Emergency oxygen generator', verb: 'Activate', effect: { refill: 45, safe: 'gen' } },
    { id: 'lift', x: 885, y: G, hold: 1.8, needs: ['gen'], label: 'Escape elevator', verb: 'Restore', effect: { mover: 'lift', finale: true } },
  ],
  checkpoints: [[120, T3], [640, T1], [830, T2]],
  exit: { x: 650, y: T5 },
  objectives: [
    { id: 'card', text: 'Collect the master access card', card: 'master' },
    { id: 'reactor', text: 'Disable the damaged reactor', panel: 'reactor' },
    { id: 'gen', text: 'Activate the emergency oxygen generator', panel: 'gen' },
    { id: 'lift', text: 'Restore the escape elevator', panel: 'lift' },
    { id: 'exit', text: 'Ride the elevator to the final escape chamber', exit: true },
  ],
  tips: [{ x: 30, text: 'Everything is failing at once. The master card is at the top of the left wing.', touch: 'Everything is failing at once. The master card is at the top of the left wing.' }],
  stars: [2850, 4000],
};

// ============================================================================================
// LEVEL LIST
// ============================================================================================
const LEVELS = [Level1, Level2, Level3, Level4, Level5];
const LEVEL_COUNT = LEVELS.length;
const getLevel = (id) => LEVELS[id - 1];
/** What menus need to know about a level, without the layout. */
const LEVEL_META = LEVELS.map((l) => ({
  id: l.id, name: l.name, difficulty: l.difficulty, blurb: l.blurb, story: l.story,
  capsules: (l.capsules || []).length + (l.tanks || []).length, countdown: l.countdown || 0, stars: l.stars,
}));

// ============================================================================================
// SCORING
// ============================================================================================
// Scoring. Conserving oxygen is worth the most, then speed, clean play and spare station charges.
const fmtTime = (s) => {
  const t = Math.max(0, Math.floor(s));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
};

/** Running score shown in the HUD while playing. */
const liveScore = ({ objectives, capsules, damage }) => Math.max(0, objectives * 200 + capsules * 100 - damage * 50);

/**
 * Final score for a completed level.
 * run = { time, par, oxygen, capsules, objectives, damage, chargesLeft }
 */
function scoreRun(run) {
  const pace = Math.min(1.4, Math.max(0, (run.par * 2 - run.time) / run.par));   // 1 at par, 0 at twice par
  const parts = {
    objectives: run.objectives * 200,
    collectibles: run.capsules * 100,
    oxygen: Math.round(run.oxygen * 20),
    time: Math.round(pace * 500),
    safety: run.damage === 0 ? 500 : Math.max(0, 300 - run.damage * 150),
    efficiency: run.chargesLeft * 150,          // refill charges you did not need
  };
  return { ...parts, total: Object.values(parts).reduce((a, b) => a + b, 0) };
}

/** One star for escaping, two and three for beating the level's score targets. */
const starsFor = (score, targets) => (score >= targets[1] ? 3 : score >= targets[0] ? 2 : 1);

// ============================================================================================
// DRAWING: THE ROOM
// ============================================================================================
// The room itself: wall plating, windows onto the ocean, machinery and the solid geometry.
// The static part is painted once per level into an offscreen canvas; only the moving details are redrawn.

const THEMES = {
  lab:      { wall: ['#103149', '#0a1c2b'], plate: '#16405a', seam: '#0a2233', accent: PAL.cyan, dark: 0.34, windows: [{ x: 500, y: 62, w: 400, h: 150, r: 26 }] },
  corridor: { wall: ['#0d2b40', '#081927'], plate: '#12384f', seam: '#07202f', accent: PAL.amber, dark: 0.4, windows: [140, 300, 460].map((x) => ({ x, y: 78, w: 70, h: 70, r: 35 })) },
  reactor:  { wall: ['#0d2c2c', '#07181b'], plate: '#11393a', seam: '#06201f', accent: PAL.green, dark: 0.46, windows: [] },
  collapse: { wall: ['#1b2233', '#0b1019'], plate: '#232d42', seam: '#0d121d', accent: PAL.red, dark: 0.44, windows: [{ x: 60, y: 60, w: 150, h: 96, r: 12 }] },
  core:     { wall: ['#191a3a', '#0a0e1f'], plate: '#232552', seam: '#0d0f26', accent: PAL.purple, dark: 0.4, windows: [{ x: 40, y: 56, w: 120, h: 96, r: 48 }, { x: 800, y: 56, w: 120, h: 96, r: 48 }] },
};

const rr = (c, x, y, w, h, r) => { c.beginPath(); c.roundRect(x, y, w, h, r); };

/** The deep ocean seen through the windows. Drawn every frame, clipped to the window shapes. */
function drawOcean(c, theme, t) {
  if (!theme.windows.length) return;
  c.save();
  c.beginPath();
  for (const w of theme.windows) c.roundRect(w.x, w.y, w.w, w.h, w.r);
  c.clip();
  const g = c.createLinearGradient(0, 40, 0, 240);
  g.addColorStop(0, '#0f4a66'); g.addColorStop(1, '#061521');
  c.fillStyle = g; c.fillRect(0, 40, W, 220);
  c.globalCompositeOperation = 'lighter';
  for (let i = 0; i < 7; i++) {                       // light shafts from the surface
    const x = (i * 150 + Math.sin(t * 0.2 + i) * 30) % W;
    const lg = c.createLinearGradient(x, 40, x - 60, 240);
    lg.addColorStop(0, 'rgba(54,229,245,0.16)'); lg.addColorStop(1, 'rgba(54,229,245,0)');
    c.fillStyle = lg; c.beginPath(); c.moveTo(x, 40); c.lineTo(x + 34, 40); c.lineTo(x - 40, 240); c.lineTo(x - 90, 240); c.fill();
  }
  c.globalCompositeOperation = 'source-over';
  for (let i = 0; i < 26; i++) {                      // drifting bubbles and marine snow
    const sp = 8 + hash(i) * 16, x = (hash(i + 40) * W + Math.sin(t * 0.7 + i) * 8) % W, y = 240 - ((t * sp + hash(i + 9) * 200) % 200);
    c.fillStyle = `rgba(234,247,255,${0.12 + hash(i + 3) * 0.3})`;
    c.beginPath(); c.arc(x, y, 0.8 + hash(i + 7) * 1.8, 0, TAU); c.fill();
  }
  for (let i = 0; i < 3; i++) {                       // slow fish silhouettes
    const dir = i % 2 ? -1 : 1, x = ((t * (10 + i * 5) * dir + i * 330) % (W + 80) + W + 80) % (W + 80) - 40, y = 96 + i * 34 + Math.sin(t * 0.6 + i) * 6;
    c.fillStyle = 'rgba(4,14,22,0.75)';
    c.beginPath(); c.ellipse(x, y, 11, 4, 0, 0, TAU); c.fill();
    c.beginPath(); c.moveTo(x - 10 * dir, y); c.lineTo(x - 18 * dir, y - 5); c.lineTo(x - 18 * dir, y + 5); c.fill();
  }
  c.restore();
}

function plating(c, th, seed) {
  const g = c.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, th.wall[0]); g.addColorStop(1, th.wall[1]);
  c.fillStyle = g; c.fillRect(0, 0, W, H);
  for (let row = 0; row < 7; row++) for (let col = 0; col < 12; col++) {       // wall plates
    const x = col * 80 + (row % 2) * 40 - 40, y = 24 + row * 74, k = hash(seed + row * 31 + col);
    c.fillStyle = rgba(th.plate, 0.25 + k * 0.4); c.fillRect(x + 1, y + 1, 78, 72);
    c.strokeStyle = rgba(th.seam, 0.9); c.lineWidth = 1; c.strokeRect(x + 0.5, y + 0.5, 79, 73);
    c.fillStyle = rgba(PAL.steel, 0.35);
    for (const [rx, ry] of [[5, 5], [73, 5], [5, 67], [73, 67]]) { c.beginPath(); c.arc(x + rx, y + ry, 1.2, 0, TAU); c.fill(); }
    if (k > 0.86) { c.fillStyle = rgba('#000000', 0.22); c.fillRect(x + 12, y + 14, 56, 3); c.fillRect(x + 12, y + 22, 40, 3); }
    if (k < 0.1) { c.strokeStyle = rgba('#000000', 0.35); c.beginPath(); c.moveTo(x + 20, y + 10); c.lineTo(x + 34, y + 30); c.lineTo(x + 28, y + 44); c.lineTo(x + 44, y + 62); c.stroke(); }
  }
}

function pipe(c, x1, y1, x2, y2, r, color, broken) {
  c.lineCap = 'butt'; c.strokeStyle = '#04090f'; c.lineWidth = r * 2 + 3; c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke();
  c.strokeStyle = color; c.lineWidth = r * 2; c.stroke();
  c.strokeStyle = 'rgba(234,247,255,0.16)'; c.lineWidth = r * 0.5; c.beginPath(); c.moveTo(x1, y1 - r * 0.4); c.lineTo(x2, y2 - r * 0.4); c.stroke();
  const len = Math.hypot(x2 - x1, y2 - y1), n = Math.floor(len / 90);
  c.fillStyle = '#2b4254';
  for (let i = 1; i <= n; i++) { const f = i / (n + 1), x = x1 + (x2 - x1) * f, y = y1 + (y2 - y1) * f; c.fillRect(x - 3, y - r - 2, 6, r * 2 + 4); }
  if (broken !== undefined) {                          // a burst section
    const x = x1 + (x2 - x1) * broken, y = y1 + (y2 - y1) * broken;
    c.fillStyle = '#04090f'; c.beginPath(); c.moveTo(x - 9, y - r - 2); c.lineTo(x + 2, y - 2); c.lineTo(x - 3, y + r + 2); c.lineTo(x + 10, y + r + 2); c.lineTo(x + 6, y); c.lineTo(x + 12, y - r - 2); c.fill();
  }
}

function monitor(c, x, y, broken) {
  c.fillStyle = '#0a1721'; rr(c, x, y, 34, 24, 3); c.fill();
  c.fillStyle = broken ? '#0d2230' : '#0f3f52'; c.fillRect(x + 3, y + 3, 28, 16);
  if (broken) { c.strokeStyle = 'rgba(234,247,255,0.5)'; c.lineWidth = 0.8; c.beginPath(); c.moveTo(x + 8, y + 4); c.lineTo(x + 16, y + 11); c.lineTo(x + 12, y + 18); c.moveTo(x + 16, y + 11); c.lineTo(x + 27, y + 8); c.stroke(); }
  c.fillStyle = '#0a1721'; c.fillRect(x + 14, y + 24, 6, 5); c.fillRect(x + 8, y + 28, 18, 3);
}

function stripes(c, x, y, w, h, a = PAL.amber) {
  c.save(); c.beginPath(); c.rect(x, y, w, h); c.clip();
  c.fillStyle = '#10161d'; c.fillRect(x, y, w, h); c.fillStyle = a;
  for (let i = -h; i < w + h; i += 14) { c.beginPath(); c.moveTo(x + i, y + h); c.lineTo(x + i + 7, y + h); c.lineTo(x + i + 7 + h, y); c.lineTo(x + i + h, y); c.fill(); }
  c.restore();
}

function decor(c, lv, th) {
  const id = lv.theme;
  if (id === 'lab') {
    pipe(c, 16, 40, 944, 40, 6, '#1d5066', 0.34); pipe(c, 16, 232, 470, 232, 4, '#23485c');
    for (const [x, b] of [[70, 0], [120, 1], [236, 0]]) monitor(c, x, 440, b);
    c.fillStyle = '#0c2433'; c.fillRect(56, 472, 230, 8); c.fillRect(64, 480, 6, 24); c.fillRect(272, 480, 6, 24);    // lab bench
    c.fillStyle = '#0e2a3b'; rr(c, 360, 380, 46, 124, 4); c.fill(); c.fillStyle = rgba(PAL.cyan, 0.25); c.fillRect(368, 390, 30, 34);   // sample cabinet
    c.fillStyle = '#0e2a3b'; rr(c, 852, 250, 60, 90, 4); c.fill(); for (let i = 0; i < 4; i++) { c.fillStyle = rgba(PAL.steel, 0.4); c.fillRect(860, 262 + i * 18, 44, 8); }
  } else if (id === 'corridor') {
    pipe(c, 16, 44, 944, 44, 7, '#1c4d61', 0.62); pipe(c, 16, 62, 944, 62, 4, '#5a4a2a');
    for (let x = 96; x < W; x += 172) {                // bulkhead ribs
      c.fillStyle = '#0a1c2a'; c.fillRect(x, 24, 16, H); c.fillStyle = rgba(PAL.steel, 0.25); c.fillRect(x + 2, 24, 3, H);
      stripes(c, x, 470, 16, 34);
    }
    stripes(c, 16, 496, W - 32, 8);
  } else if (id === 'reactor') {
    pipe(c, 16, 46, 440, 46, 8, '#1d5a4c', 0.5); pipe(c, 520, 46, 944, 46, 8, '#1d5a4c', 0.3);
    pipe(c, 250, 54, 250, 150, 6, '#1d5a4c'); pipe(c, 700, 54, 700, 290, 6, '#1d5a4c');
    c.fillStyle = '#0a1f20'; c.fillRect(428, 24, 104, 240);                       // reactor housing
    stripes(c, 428, 250, 104, 14, PAL.green);
    for (const x of [330, 600]) { c.fillStyle = '#081a1c'; c.beginPath(); c.arc(x, 110, 30, 0, TAU); c.fill(); c.strokeStyle = '#1d5a4c'; c.lineWidth = 4; c.stroke(); }   // fan housings
  } else if (id === 'collapse') {
    c.save(); c.strokeStyle = '#0a0f17'; c.lineWidth = 16; c.lineCap = 'butt';
    for (const [a, b, d, e] of [[60, 24, 250, 170], [900, 24, 700, 120], [330, 24, 420, 96]]) { c.beginPath(); c.moveTo(a, b); c.lineTo(d, e); c.stroke(); }
    c.strokeStyle = rgba(PAL.steel, 0.3); c.lineWidth = 2;
    for (const [a, b, d, e] of [[54, 24, 244, 170], [906, 24, 706, 120]]) { c.beginPath(); c.moveTo(a, b); c.lineTo(d, e); c.stroke(); }
    c.restore();
    c.strokeStyle = 'rgba(0,0,0,0.55)'; c.lineWidth = 1.6;
    for (let i = 0; i < 9; i++) { let x = 80 + hash(i * 7) * 800, y = 60 + hash(i * 3) * 360; c.beginPath(); c.moveTo(x, y); for (let k = 0; k < 5; k++) { x += (hash(i * 11 + k) - 0.5) * 50; y += 12 + hash(i + k * 5) * 22; c.lineTo(x, y); } c.stroke(); }
    pipe(c, 16, 300, 240, 300, 5, '#3a2f3f', 0.7);
    stripes(c, 16, 494, W - 32, 10, PAL.red);
  } else {
    pipe(c, 16, 42, 440, 42, 6, '#3a3470', 0.4); pipe(c, 520, 42, 944, 42, 6, '#3a3470');
    c.fillStyle = 'rgba(4,6,16,0.6)'; c.fillRect(436, 24, 88, 480);                // elevator shaft
    c.fillStyle = '#2a2c5e'; c.fillRect(436, 24, 5, 480); c.fillRect(519, 24, 5, 480);
    for (let y = 40; y < 500; y += 26) { c.fillStyle = rgba(PAL.purple, 0.25); c.fillRect(441, y, 78, 2); }
    for (let i = 0; i < 5; i++) monitor(c, 196 + i * 40, 440, i === 2);            // control desks
    c.fillStyle = '#12143a'; c.fillRect(188, 472, 208, 8);
  }
}

function geometry(c, g, th) {
  const pit = c.createLinearGradient(0, 504, 0, H);          // what shows where the floor is missing
  pit.addColorStop(0, '#04121c'); pit.addColorStop(1, '#010305');
  c.fillStyle = pit; c.fillRect(16, 504, W - 32, H - 504);
  c.fillStyle = 'rgba(54,229,245,0.14)'; for (let x = 20; x < W - 20; x += 22) c.fillRect(x, 524 + (hash(x) * 8), 12, 1.5);
  for (const s of g.staticSolids) {
    if (s.y <= 0 && s.h >= H) { c.fillStyle = '#060d14'; c.fillRect(s.x, 0, s.w, H); c.fillStyle = rgba(PAL.steel, 0.3); c.fillRect(s.x === 0 ? s.w - 2 : s.x, 0, 2, H); continue; }
    if (s.y <= 0) { c.fillStyle = '#060d14'; c.fillRect(0, 0, W, s.h); c.fillStyle = rgba(PAL.steel, 0.3); c.fillRect(0, s.h - 2, W, 2); continue; }
    const body = c.createLinearGradient(0, s.y, 0, s.y + Math.min(s.h, 60));
    body.addColorStop(0, '#2c4658'); body.addColorStop(1, '#101c27');
    c.fillStyle = body; c.fillRect(s.x, s.y, s.w, s.h);
    c.fillStyle = rgba(PAL.ice, 0.28); c.fillRect(s.x, s.y, s.w, 2);
    c.fillStyle = 'rgba(0,0,0,0.3)'; c.fillRect(s.x, s.y + 6, s.w, 2);
    c.strokeStyle = 'rgba(0,0,0,0.35)'; c.lineWidth = 1;
    for (let x = s.x + 24; x < s.x + s.w - 4; x += 48) { c.beginPath(); c.moveTo(x + 0.5, s.y + 8); c.lineTo(x + 0.5, s.y + s.h); c.stroke(); }
    if (s.w <= 24 && s.h > 60) stripes(c, s.x, s.y + s.h - 12, s.w, 12, th.accent);
    if (s.y === 504 && s.h === H - 504) for (const [edge, dir] of [[s.x, -1], [s.x + s.w, 1]]) {
      if (edge <= 16 || edge >= W - 16) continue;            // a torn edge beside a missing floor section
      c.fillStyle = '#2c4658'; c.beginPath(); c.moveTo(edge, 504); c.lineTo(edge + dir * 7, 507); c.lineTo(edge + dir * 2, 512); c.lineTo(edge + dir * 5, 520); c.lineTo(edge, 526); c.fill();
      c.fillStyle = PAL.amber; c.fillRect(edge - (dir < 0 ? 0 : 10), 504, 10, 2);
    }
  }
  for (const o of g.staticOneways) {                    // catwalks
    c.fillStyle = '#0a141d'; c.fillRect(o.x, o.y + 3, o.w, 7);
    c.fillStyle = '#3c5a6e'; c.fillRect(o.x, o.y, o.w, 4);
    c.fillStyle = rgba(PAL.ice, 0.4); c.fillRect(o.x, o.y, o.w, 1);
    c.fillStyle = '#0a141d'; for (let x = o.x + 5; x < o.x + o.w - 3; x += 9) c.fillRect(x, o.y + 1.5, 5, 1.5);
    c.strokeStyle = '#1c2f3d'; c.lineWidth = 2;
    for (const x of [o.x + 8, o.x + o.w - 8]) { c.beginPath(); c.moveTo(x, o.y + 10); c.lineTo(x + (x < o.x + o.w / 2 ? 10 : -10), o.y + 22); c.stroke(); }
  }
}

/** Build (or reuse) the static layer for the current level and canvas size. */
function staticLayer(g) {
  const key = `${g.lv.id}:${g.ctx.canvas.width}`;
  if (g.bg && g.bg.key === key) return g.bg.canvas;
  const cv = document.createElement('canvas'); cv.width = g.ctx.canvas.width; cv.height = g.ctx.canvas.height;
  const c = cv.getContext('2d'), th = THEMES[g.lv.theme];
  c.scale(g.scale, g.scale);
  plating(c, th, g.lv.id * 100);
  decor(c, g.lv, th);
  for (const w of th.windows) {                          // cut the windows out and frame them
    c.save(); c.globalCompositeOperation = 'destination-out'; rr(c, w.x, w.y, w.w, w.h, w.r); c.fill(); c.restore();
    c.strokeStyle = '#04090f'; c.lineWidth = 9; rr(c, w.x, w.y, w.w, w.h, w.r); c.stroke();
    c.strokeStyle = '#35566b'; c.lineWidth = 4; c.stroke();
    c.strokeStyle = 'rgba(234,247,255,0.55)'; c.lineWidth = 1;                    // cracked glass
    const cx = w.x + w.w * 0.72, cy = w.y + w.h * 0.4;
    for (let i = 0; i < 6; i++) { const a = hash(i + g.lv.id) * TAU, l = 14 + hash(i * 5) * Math.min(w.w, w.h) * 0.3; c.beginPath(); c.moveTo(cx, cy); c.lineTo(cx + Math.cos(a) * l * 0.5 + 3, cy + Math.sin(a) * l * 0.5); c.lineTo(cx + Math.cos(a) * l, cy + Math.sin(a) * l); c.stroke(); }
  }
  geometry(c, g, th);
  g.bg = { key, canvas: cv };
  return cv;
}

/** Moving background details: flickering lights, leaks, fans, dust. */
function drawAmbient(c, g, t) {
  const lv = g.lv, th = THEMES[lv.theme], id = lv.theme;
  const flick = (n, speed = 9) => (Math.sin(t * speed + n * 4.1) + Math.sin(t * speed * 2.7 + n) > 0.3 ? 1 : 0.25);
  c.save();
  c.globalCompositeOperation = 'lighter';
  const lamps = id === 'lab' ? [[170, 30], [470, 30]] : id === 'corridor' ? [[230, 30], [575, 30], [830, 30]] : id === 'reactor' ? [[120, 30], [840, 30]] : id === 'collapse' ? [[300, 30], [640, 30], [880, 30]] : [[250, 30], [710, 30]];
  lamps.forEach(([x, y], i) => {                         // emergency ceiling lights
    const emergency = id === 'collapse' || g.finale, on = emergency ? 0.5 + 0.5 * Math.sin(t * 5 + i * 2) : flick(i, i === 1 ? 13 : 0.6);
    const col = emergency ? PAL.red : i === 1 ? PAL.amber : th.accent;
    const lg = c.createRadialGradient(x, y, 2, x, y + 40, 190);
    lg.addColorStop(0, rgba(col, 0.3 * on)); lg.addColorStop(1, rgba(col, 0));
    c.fillStyle = lg; c.fillRect(x - 200, y, 400, 240);
    c.fillStyle = rgba(col, 0.9 * on); c.fillRect(x - 12, y - 4, 24, 5);
  });
  if (id === 'reactor') {                                // the glowing core
    const pulse = 0.6 + 0.4 * Math.sin(t * 2.2), done = g.objects.isDone('reactor');
    const cg = c.createLinearGradient(440, 0, 520, 0), col = done ? PAL.cyan : PAL.green;
    cg.addColorStop(0, rgba(col, 0)); cg.addColorStop(0.5, rgba(col, 0.5 * pulse)); cg.addColorStop(1, rgba(col, 0));
    c.fillStyle = cg; c.fillRect(440, 30, 80, 214);
    for (let i = 0; i < 6; i++) { c.fillStyle = rgba(col, 0.35); c.fillRect(448, 40 + ((i * 36 + t * 30) % 200), 64, 3); }
  }
  if (id === 'core') {
    const pulse = 0.5 + 0.5 * Math.sin(t * (g.finale ? 8 : 2));
    c.fillStyle = rgba(g.finale ? PAL.red : PAL.purple, 0.1 + 0.1 * pulse); c.fillRect(441, 24, 78, 480);
  }
  for (const [x, y] of id === 'lab' ? [[87, 451], [253, 451]] : id === 'core' ? [[213, 451], [253, 451], [333, 451], [373, 451]] : []) {   // live screens
    c.fillStyle = rgba(th.accent, 0.25 * flick(x, 5)); c.fillRect(x - 14, y - 8, 28, 16);
    c.fillStyle = rgba(th.accent, 0.6 * flick(x, 5)); for (let i = 0; i < 3; i++) c.fillRect(x - 11, y - 5 + i * 5, 8 + ((x + i * 7 + Math.floor(t * 3)) % 14), 1.5);
  }
  c.globalCompositeOperation = 'source-over';
  if (id === 'reactor') for (const x of [330, 600]) {      // ventilation fans spin up when their control is on
    const sp = g.objects.isDone(x < 440 ? 'ventA' : 'ventB') ? 9 : 0.6;
    c.save(); c.translate(x, 110); c.rotate(t * sp); c.fillStyle = '#1d5a4c';
    for (let i = 0; i < 4; i++) { c.rotate(TAU / 4); c.beginPath(); c.ellipse(13, 0, 13, 5, 0.4, 0, TAU); c.fill(); }
    c.fillStyle = '#0a2022'; c.beginPath(); c.arc(0, 0, 5, 0, TAU); c.fill(); c.restore();
  }
  const leaks = id === 'lab' ? [250, 610] : id === 'corridor' ? [600, 760, 330] : id === 'collapse' ? [130, 470, 680, 860] : id === 'core' ? [300, 620] : [];
  leaks.forEach((x, i) => {                              // water leaking from the ceiling
    c.strokeStyle = 'rgba(126,214,236,0.5)'; c.lineWidth = id === 'collapse' ? 2 : 1.2;
    const floorY = Math.min(504, g.hazards.waterY);
    for (let k = 0; k < 4; k++) { const y = 26 + ((t * (260 + k * 30) + k * 130 + i * 70) % (floorY - 26)); c.beginPath(); c.moveTo(x + Math.sin(k * 3 + i) * 2, y); c.lineTo(x + Math.sin(k * 3 + i) * 2, Math.min(floorY, y + 16)); c.stroke(); }
    c.fillStyle = 'rgba(126,214,236,0.35)'; c.beginPath(); c.ellipse(x, floorY, 6 + Math.sin(t * 9 + i) * 2, 1.6, 0, 0, TAU); c.fill();
  });
  for (let i = 0; i < 22; i++) {                           // dust drifting in the air
    const x = (hash(i * 3 + lv.id) * W + t * (4 + hash(i) * 8)) % W, y = 40 + ((hash(i * 7) * 460 + Math.sin(t * 0.5 + i) * 14) % 460);
    c.fillStyle = `rgba(234,247,255,${0.05 + hash(i * 13) * 0.14})`; c.fillRect(x, y, 1.4, 1.4);
  }
  c.restore();
}

// ============================================================================================
// DRAWING: MACHINERY, PICKUPS, HAZARDS, WATER, GAS
// ============================================================================================
// Everything in the room that changes: machinery, pickups, doors, platforms, hazards, water and gas.

const roundBox = (c, x, y, w, h, r) => { c.beginPath(); c.roundRect(x, y, w, h, r); };
const glow = (c, x, y, r, color, a) => { const g = c.createRadialGradient(x, y, 0, x, y, r); g.addColorStop(0, rgba(color, a)); g.addColorStop(1, rgba(color, 0)); c.fillStyle = g; c.fillRect(x - r, y - r, r * 2, r * 2); };
const chevrons = (c, x, y, w, h, color) => {
  c.save(); c.beginPath(); c.rect(x, y, w, h); c.clip(); c.fillStyle = '#10161d'; c.fillRect(x, y, w, h); c.fillStyle = color;
  for (let i = -h; i < w + h; i += 12) { c.beginPath(); c.moveTo(x + i, y + h); c.lineTo(x + i + 6, y + h); c.lineTo(x + i + 6 + h, y); c.lineTo(x + i + h, y); c.fill(); }
  c.restore();
};

function drawSafeZones(c, g, t) {
  for (const s of g.hazards.safe) {
    if (!s.on) continue;
    const lg = c.createLinearGradient(0, s.y, 0, s.y + s.h);
    lg.addColorStop(0, rgba(PAL.cyan, 0.2)); lg.addColorStop(1, rgba(PAL.cyan, 0.05));
    c.fillStyle = lg; roundBox(c, s.x, s.y, s.w, s.h, 8); c.fill();
    c.strokeStyle = rgba(PAL.cyan, 0.5); c.lineWidth = 1; c.setLineDash([5, 5]); c.lineDashOffset = -t * 8; c.stroke(); c.setLineDash([]);
    const px = s.x + s.w / 2;                              // the leaking oxygen pipe that makes it safe
    c.fillStyle = '#1b4d5f'; c.fillRect(s.x + 10, s.y - 2, s.w - 20, 7); c.fillStyle = '#04090f'; c.fillRect(px - 5, s.y + 3, 10, 3);
    for (let i = 0; i < 9; i++) { const k = (t * 0.7 + i / 9) % 1; c.fillStyle = rgba(PAL.ice, 0.4 * (1 - k)); c.beginPath(); c.arc(px + Math.sin(i * 2.4 + t) * (6 + k * 22), s.y + 8 + k * (s.h - 16), 1.5 + k * 3, 0, TAU); c.fill(); }
    c.fillStyle = rgba(PAL.cyan, 0.9); c.font = '600 9px "IBM Plex Sans", sans-serif'; c.textAlign = 'right'; c.fillText('SAFE AIR', s.x + s.w - 8, s.y + 18);
  }
}

function drawMachines(c, g, t) {
  const o = g.objects, blink = Math.sin(t * 6) > 0;
  for (const cp of o.checkpoints) {
    c.fillStyle = '#17222c'; c.fillRect(cp.x - 2, cp.y - 34, 4, 34);
    c.fillStyle = cp.on ? PAL.green : '#3a4a57'; c.beginPath(); c.arc(cp.x, cp.y - 36, 4, 0, TAU); c.fill();
    if (cp.on) glow(c, cp.x, cp.y - 36, 22, PAL.green, 0.5);
  }
  for (const s of o.stations) {
    const live = s.charges > 0;
    c.fillStyle = '#0c1c27'; roundBox(c, s.x - 14, s.y - 50, 28, 50, 4); c.fill();
    c.strokeStyle = live ? PAL.cyan : '#33495a'; c.lineWidth = 1.5; c.stroke();
    c.fillStyle = '#04121a'; roundBox(c, s.x - 8, s.y - 44, 16, 26, 3); c.fill();
    for (let i = 0; i < s.max; i++) {                      // one cell per charge
      const hgt = 22 / s.max - 2, y = s.y - 21 - (i + 1) * (22 / s.max) + 1;
      c.fillStyle = i < s.charges ? rgba(PAL.cyan, 0.75 + 0.2 * Math.sin(t * 3 + i)) : '#12303d'; c.fillRect(s.x - 6, y, 12, hgt);
    }
    c.fillStyle = live ? PAL.cyan : '#33495a'; c.font = '700 8px "IBM Plex Sans", sans-serif'; c.textAlign = 'center'; c.fillText('O₂', s.x, s.y - 8);
    if (live) glow(c, s.x, s.y - 30, 40 + s.flash * 30, PAL.cyan, 0.22 + s.flash * 0.5);
  }
  for (const s of o.switches) {
    c.fillStyle = '#0c1c27'; roundBox(c, s.x - 9, s.y - 40, 18, 24, 3); c.fill();
    c.strokeStyle = s.on ? PAL.green : PAL.amber; c.lineWidth = 1.5; c.stroke();
    c.strokeStyle = '#c8d6df'; c.lineWidth = 3; c.lineCap = 'round'; c.beginPath(); c.moveTo(s.x, s.y - 28); c.lineTo(s.x + (s.on ? 5 : -5), s.y - 28 + (s.on ? 8 : -9)); c.stroke(); c.lineCap = 'butt';
    c.fillStyle = s.on ? PAL.green : blink ? PAL.amber : '#5b4521'; c.beginPath(); c.arc(s.x, s.y - 46, 2.6, 0, TAU); c.fill();
    glow(c, s.x, s.y - 46, 16, s.on ? PAL.green : PAL.amber, 0.35);
  }
  for (const p of o.panels) {
    const locked = !p.done && !!o.missing(p), col = p.done ? PAL.green : locked ? PAL.red : PAL.amber;
    c.fillStyle = '#0c1c27'; c.beginPath(); c.moveTo(p.x - 17, p.y); c.lineTo(p.x - 14, p.y - 44); c.lineTo(p.x + 14, p.y - 44); c.lineTo(p.x + 17, p.y); c.fill();
    c.strokeStyle = rgba(col, 0.9); c.lineWidth = 1.5; c.stroke();
    c.fillStyle = '#04121a'; c.fillRect(p.x - 10, p.y - 39, 20, 15);
    c.fillStyle = rgba(col, p.done ? 0.9 : locked ? 0.5 : blink ? 0.9 : 0.4);
    if (p.done) { c.fillRect(p.x - 8, p.y - 37, 16, 11); c.strokeStyle = '#04121a'; c.lineWidth = 2; c.beginPath(); c.moveTo(p.x - 4, p.y - 32); c.lineTo(p.x - 1, p.y - 29); c.lineTo(p.x + 5, p.y - 35); c.stroke(); }
    else if (p.progress > 0) c.fillRect(p.x - 8, p.y - 37, 16 * p.progress, 11);
    else { c.fillRect(p.x - 8, p.y - 37, 16, 2); c.fillRect(p.x - 8, p.y - 33, 10, 2); c.fillRect(p.x - 8, p.y - 29, 13, 2); }
    for (let i = 0; i < 3; i++) { c.fillStyle = i === 0 ? col : '#33495a'; c.fillRect(p.x - 9 + i * 7, p.y - 18, 4, 3); }
    glow(c, p.x, p.y - 32, 34, col, p.done ? 0.3 : 0.18);
  }
  for (const d of o.doors) {
    const lift = d.open * (d.h - 8);
    c.fillStyle = '#060d14'; c.fillRect(d.x - 3, d.y - d.h - 4, d.w + 6, 5);
    c.save(); c.beginPath(); c.rect(d.x - 2, d.y - d.h, d.w + 4, d.h); c.clip();
    c.fillStyle = '#1e2f3d'; c.fillRect(d.x, d.y - d.h - lift, d.w, d.h);
    chevrons(c, d.x, d.y - d.h - lift + d.h - 18, d.w, 12, d.type === 'timed' ? PAL.amber : PAL.red);
    c.fillStyle = rgba(PAL.ice, 0.25); c.fillRect(d.x, d.y - d.h - lift, 2, d.h);
    c.restore();
    const col = d.want ? PAL.green : PAL.red;
    c.fillStyle = col; c.beginPath(); c.arc(d.x + d.w / 2, d.y - d.h - 9, 3, 0, TAU); c.fill(); glow(c, d.x + d.w / 2, d.y - d.h - 9, 16, col, 0.4);
    if (d.type === 'timed' && d.left > 0) {                // seconds left before it closes again
      const f = d.left / d.time, x = d.x + d.w / 2, y = d.y - d.h - 30;
      c.fillStyle = 'rgba(4,12,18,0.85)'; c.beginPath(); c.arc(x, y, 13, 0, TAU); c.fill();
      c.strokeStyle = d.left < 4 ? PAL.red : PAL.amber; c.lineWidth = 3; c.beginPath(); c.arc(x, y, 11, -TAU / 4, -TAU / 4 + TAU * f); c.stroke();
      c.fillStyle = PAL.ice; c.font = '700 12px "Big Shoulders Display", sans-serif'; c.textAlign = 'center'; c.fillText(String(Math.ceil(d.left)), x, y + 4);
    }
  }
  const e = o.exit, col = e.ready ? PAL.green : PAL.red;   // the exit hatch
  c.fillStyle = '#060d14'; roundBox(c, e.x - 22, e.y - 62, 44, 62, 6); c.fill();
  c.fillStyle = e.ready ? rgba(PAL.green, 0.25 + 0.1 * Math.sin(t * 4)) : '#0b1720'; c.fillRect(e.x - 16, e.y - 54, 32, 54);
  const slide = e.open * 15;
  c.fillStyle = '#243748'; c.fillRect(e.x - 16, e.y - 54, 16 - slide, 54); c.fillRect(e.x + slide, e.y - 54, 16 - slide, 54);
  c.fillStyle = rgba(PAL.ice, 0.2); c.fillRect(e.x - 16 + (16 - slide) - 2, e.y - 54, 2, 54); c.fillRect(e.x + slide, e.y - 54, 2, 54);
  c.strokeStyle = col; c.lineWidth = 2; roundBox(c, e.x - 22, e.y - 62, 44, 62, 6); c.stroke();
  c.fillStyle = col; c.font = '700 9px "IBM Plex Sans", sans-serif'; c.textAlign = 'center'; c.fillText('EXIT', e.x, e.y - 66);
  glow(c, e.x, e.y - 30, e.ready ? 70 : 34, col, e.ready ? 0.3 : 0.14);
}

function drawPlatforms(c, g, t) {
  for (const cr of g.platforms.crumbles) {
    if (cr.state === 'gone') { c.strokeStyle = 'rgba(113,135,151,0.22)'; c.setLineDash([4, 4]); c.strokeRect(cr.x + 0.5, cr.y + 0.5, cr.w - 1, 6); c.setLineDash([]); continue; }
    const j = cr.state === 'shake' ? Math.sin(t * 70) * 1.6 : 0;
    c.fillStyle = cr.state === 'shake' ? '#6b4a3a' : '#3d4a52'; c.fillRect(cr.x + 1, cr.y + j, cr.w - 2, 7);
    c.fillStyle = rgba(PAL.amber, 0.7); c.fillRect(cr.x + 1, cr.y + j, cr.w - 2, 1.5);
    c.strokeStyle = '#0a1016'; c.lineWidth = 1; c.beginPath();
    for (let i = 0; i < 3; i++) { const x = cr.x + 8 + hash(cr.x + i) * (cr.w - 16); c.moveTo(x, cr.y + j); c.lineTo(x + 4, cr.y + 4 + j); c.lineTo(x + 1, cr.y + 7 + j); }
    c.stroke();
  }
  for (const m of g.platforms.movers) {
    if (m.kind === 'gate') {                                // moving wall
      const closing = m.dy > 0.01, warn = closing || (m.f > 0.9 && Math.sin(t * 14) > 0);
      c.fillStyle = '#060d14'; c.fillRect(m.x + m.w / 2 - 3, m.ay - 90, 6, m.y - m.ay + 96);
      const body = c.createLinearGradient(m.x, 0, m.x + m.w, 0); body.addColorStop(0, '#34485a'); body.addColorStop(1, '#1a2733');
      c.fillStyle = body; c.fillRect(m.x, m.y, m.w, m.h);
      chevrons(c, m.x, m.y + m.h - 12, m.w, 12, PAL.amber);
      c.fillStyle = rgba(PAL.ice, 0.25); c.fillRect(m.x, m.y, 2, m.h);
      c.fillStyle = warn ? PAL.red : '#4a2a30'; c.beginPath(); c.arc(m.x + m.w / 2, m.y + 9, 3, 0, TAU); c.fill();
      if (warn) glow(c, m.x + m.w / 2, m.y + 9, 20, PAL.red, 0.5);
      continue;
    }
    const lift = m.kind === 'lift', col = lift ? (m.active ? PAL.green : PAL.red) : PAL.cyan;
    if (lift) { c.strokeStyle = rgba(PAL.steel, 0.5); c.lineWidth = 1.5; for (const x of [m.x + 6, m.x + m.w - 6]) { c.beginPath(); c.moveTo(x, 24); c.lineTo(x, m.y); c.stroke(); } }
    else { c.strokeStyle = rgba(PAL.steel, 0.28); c.lineWidth = 1; c.setLineDash([3, 5]); c.beginPath(); c.moveTo(m.ax + m.w / 2, m.ay + 5); c.lineTo(m.bx + m.w / 2, m.by + 5); c.stroke(); c.setLineDash([]); }
    c.fillStyle = '#0a141d'; roundBox(c, m.x, m.y + 3, m.w, 9, 3); c.fill();
    c.fillStyle = '#46667b'; c.fillRect(m.x, m.y, m.w, 4);
    c.fillStyle = rgba(PAL.ice, 0.5); c.fillRect(m.x, m.y, m.w, 1);
    c.fillStyle = col; c.fillRect(m.x + 4, m.y + 6, 6, 3); c.fillRect(m.x + m.w - 10, m.y + 6, 6, 3);
    glow(c, m.x + m.w / 2, m.y + 12, 30, col, 0.2);
  }
}

function drawItems(c, g, t) {
  const o = g.objects;
  o.capsules.forEach((it, i) => {
    if (it.taken) return;
    const y = it.y + Math.sin(t * 2.6 + i) * 3;
    glow(c, it.x, y, 20, PAL.cyan, 0.35);
    c.fillStyle = PAL.cyan; roundBox(c, it.x - 5, y - 8, 10, 16, 5); c.fill();
    c.fillStyle = PAL.ice; roundBox(c, it.x - 5, y - 8, 10, 6, 5); c.fill();
    c.fillStyle = 'rgba(255,255,255,0.7)'; c.fillRect(it.x - 3, y - 3, 1.5, 8);
  });
  o.tanks.forEach((it, i) => {
    if (it.taken) return;
    const y = it.y + Math.sin(t * 2 + i * 2) * 2.5;
    glow(c, it.x, y, 28, PAL.cyan, 0.4);
    c.fillStyle = '#1c8fa0'; roundBox(c, it.x - 8, y - 11, 16, 24, 6); c.fill();
    c.fillStyle = PAL.cyan; roundBox(c, it.x - 8, y - 11, 16, 10, 6); c.fill();
    c.fillStyle = '#c8d6df'; c.fillRect(it.x - 3, y - 16, 6, 5); c.fillRect(it.x - 6, y - 17, 12, 2);
    c.fillStyle = '#04121a'; c.font = '700 8px "IBM Plex Sans", sans-serif'; c.textAlign = 'center'; c.fillText('O₂', it.x, y + 8);
  });
  o.cards.forEach((it) => {
    if (it.taken) return;
    const y = it.y + Math.sin(t * 2.4) * 3, w = 18 * Math.abs(Math.cos(t * 1.6)) + 3;
    glow(c, it.x, y, 26, PAL.amber, 0.45);
    c.fillStyle = PAL.amber; roundBox(c, it.x - w / 2, y - 7, w, 14, 2); c.fill();
    c.fillStyle = '#5b3d0b'; c.fillRect(it.x - w / 2 + 2, y - 3, Math.max(0, w - 4), 2.5);
  });
}

function drawHazards(c, g, t) {
  const hz = g.hazards;
  for (const s of hz.sparks) {                              // electrical arcs between two broken contacts
    const y = s.y + s.h - 5;
    c.fillStyle = '#0a141d'; c.fillRect(s.x - 4, s.y + s.h - 9, 6, 9); c.fillRect(s.x + s.w - 2, s.y + s.h - 9, 6, 9);
    c.fillStyle = s.active || s.warn < 0.45 ? PAL.amber : '#5b4521'; c.fillRect(s.x - 3, s.y + s.h - 11, 4, 3); c.fillRect(s.x + s.w - 1, s.y + s.h - 11, 4, 3);
    if (s.active) {
      glow(c, s.x + s.w / 2, y - 4, s.w * 0.9, PAL.cyan, 0.4);
      for (let k = 0; k < 2; k++) {
        c.strokeStyle = k ? PAL.ice : rgba(PAL.cyan, 0.8); c.lineWidth = k ? 1.2 : 3; c.beginPath(); c.moveTo(s.x, y - 3);
        for (let i = 1; i < 7; i++) c.lineTo(s.x + (s.w * i) / 7, y - 3 - Math.random() * (s.h - 6));
        c.lineTo(s.x + s.w, y - 3); c.stroke();
      }
    } else if (s.warn < 0.45 && Math.random() < 0.5) { c.fillStyle = PAL.ice; c.fillRect(s.x + Math.random() * s.w, y - 4 - Math.random() * 6, 2, 2); }
  }
  for (const d of hz.debris) {
    if (d.state === 'warn') {                               // warning: dust from above and a marker where it will land
      const a = 0.5 + 0.5 * Math.sin(t * 22);
      c.fillStyle = rgba(PAL.amber, 0.25 + 0.4 * a); c.beginPath(); c.moveTo(d.x, d.landY - 20); c.lineTo(d.x + 11, d.landY - 2); c.lineTo(d.x - 11, d.landY - 2); c.fill();
      c.fillStyle = '#10161d'; c.fillRect(d.x - 1, d.landY - 14, 2, 6); c.fillRect(d.x - 1, d.landY - 6, 2, 2);
      c.fillStyle = rgba(PAL.amber, 0.2); c.fillRect(d.x - 12, 24, 24, 4);
    } else if (d.state === 'fall') {
      c.save(); c.translate(d.x, d.y); c.rotate(d.rot);
      c.fillStyle = '#56697a'; c.beginPath(); c.moveTo(-11, -7); c.lineTo(4, -11); c.lineTo(12, -2); c.lineTo(8, 10); c.lineTo(-6, 11); c.lineTo(-12, 3); c.fill();
      c.fillStyle = '#2a3743'; c.beginPath(); c.moveTo(-11, -7); c.lineTo(4, -11); c.lineTo(0, 0); c.lineTo(-12, 3); c.fill();
      c.restore();
      c.fillStyle = rgba(PAL.amber, 0.3); c.fillRect(d.x - 9, d.landY - 2, 18, 2);
    }
  }
}

function drawGas(c, g, t) {
  for (const z of g.hazards.gas) {
    const cleared = g.hazards.cleared.has(z.group);
    c.fillStyle = '#0a141d'; c.fillRect(z.x + z.w / 2 - 9, z.y - 3, 18, 6);       // the vent
    c.fillStyle = cleared ? '#33495a' : PAL.green; c.fillRect(z.x + z.w / 2 - 6, z.y + 3, 12, 2);
    if (!z.active) {
      if (!cleared && z.warn < 0.7) for (let i = 0; i < 4; i++) { c.fillStyle = rgba(PAL.green, 0.3); c.beginPath(); c.arc(z.x + z.w / 2 + Math.sin(t * 9 + i) * 8, z.y + 10 + i * 6, 3 + i, 0, TAU); c.fill(); }
      continue;
    }
    c.save(); roundBox(c, z.x, z.y, z.w, z.h, 10); c.clip();
    c.fillStyle = rgba(PAL.green, 0.13); c.fillRect(z.x, z.y, z.w, z.h);
    const n = Math.max(5, Math.round((z.w * z.h) / 2600));
    for (let i = 0; i < n; i++) {                           // slow rolling clouds
      const x = z.x + ((hash(i * 5 + z.x) * z.w + t * (8 + hash(i) * 14)) % (z.w + 60)) - 30, y = z.y + hash(i * 9 + z.y) * z.h + Math.sin(t * 0.8 + i) * 10, r = 24 + hash(i * 3) * 26;
      const cg = c.createRadialGradient(x, y, 0, x, y, r); cg.addColorStop(0, rgba(PAL.green, 0.24)); cg.addColorStop(1, rgba(PAL.green, 0));
      c.fillStyle = cg; c.fillRect(x - r, y - r, r * 2, r * 2);
    }
    c.restore();
  }
}

function drawWater(c, g, t) {
  const hz = g.hazards, y = hz.waterY;
  if (y >= H) return;
  const surf = (x) => y + Math.sin(x * 0.045 + t * 2.2) * 2 + Math.sin(x * 0.11 - t * 3.1) * 1;
  c.beginPath(); c.moveTo(16, H);
  for (let x = 16; x <= W - 16; x += 8) c.lineTo(x, surf(x));
  c.lineTo(W - 16, H); c.closePath();
  const wg = c.createLinearGradient(0, y, 0, H);
  wg.addColorStop(0, 'rgba(40,150,190,0.42)'); wg.addColorStop(1, 'rgba(8,40,70,0.72)');
  c.fillStyle = wg; c.fill();
  c.save(); c.clip();
  c.globalCompositeOperation = 'lighter';
  for (let i = 0; i < 14; i++) {                            // light wobbling through the water
    const x = ((i * 71 + Math.sin(t * 0.9 + i) * 26) % (W - 32)) + 16;
    c.fillStyle = 'rgba(54,229,245,0.05)'; c.beginPath(); c.moveTo(x, y); c.lineTo(x + 14, y); c.lineTo(x + 30 + Math.sin(t + i) * 10, H); c.lineTo(x + 6 + Math.sin(t + i) * 10, H); c.fill();
  }
  for (const z of hz.shockWater) {                          // electrified stretches
    if (z.active) {
      c.fillStyle = rgba(PAL.ice, 0.16); c.fillRect(z.x, y - 4, z.w, H - y + 4);
      c.strokeStyle = PAL.ice; c.lineWidth = 1.4;
      for (let k = 0; k < 3; k++) { c.beginPath(); let x = z.x + Math.random() * z.w * 0.3; c.moveTo(x, surf(x)); for (let i = 0; i < 5; i++) { x += z.w * 0.14; c.lineTo(x, surf(x) + (Math.random() - 0.3) * 16); } c.stroke(); }
    } else if (z.warn < 0.6) { c.fillStyle = rgba(PAL.amber, 0.12 + 0.1 * Math.sin(t * 30)); c.fillRect(z.x, y - 2, z.w, H - y + 2); }
  }
  c.restore();
  for (const z of hz.shockWater) {                          // the broken cable that feeds each stretch
    const x = z.x + z.w / 2;
    c.strokeStyle = '#0a141d'; c.lineWidth = 3; c.beginPath(); c.moveTo(x - 20, 24); c.quadraticCurveTo(x - 24, y - 60, x, Math.min(y + 6, 500)); c.stroke();
    c.fillStyle = z.active ? PAL.ice : PAL.amber; c.beginPath(); c.arc(x, Math.min(y + 6, 500), 2.5, 0, TAU); c.fill();
  }
  c.strokeStyle = 'rgba(234,247,255,0.55)'; c.lineWidth = 1.5; c.beginPath();
  for (let x = 16; x <= W - 16; x += 8) { const sy = surf(x); if (x === 16) c.moveTo(x, sy); else c.lineTo(x, sy); }
  c.stroke();
}

function drawParticles(c, g) {
  for (const p of g.effects.list) {
    const a = Math.min(1, p.life / (p.max * 0.5));
    if (p.kind === 'text') {
      c.font = '700 13px "Big Shoulders Display", sans-serif'; c.textAlign = 'center';
      c.fillStyle = `rgba(4,12,18,${0.7 * a})`; c.fillText(p.text, p.x + 1, p.y + 1);
      c.globalAlpha = a; c.fillStyle = p.color; c.fillText(p.text, p.x, p.y); c.globalAlpha = 1;
    } else if (p.kind === 'bubble') {
      c.globalAlpha = a; c.strokeStyle = p.color; c.lineWidth = 1; c.beginPath(); c.arc(p.x, p.y, p.size, 0, TAU); c.stroke(); c.globalAlpha = 1;
    } else {
      c.globalAlpha = a; c.fillStyle = p.color; c.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size); c.globalAlpha = 1;
    }
  }
}

// ============================================================================================
// DRAWING: THE EXPLORER
// ============================================================================================
// The explorer in a pressure suit, drawn from simple shapes and posed by animation state:
// idle, walk, run, jump, fall, interact, collect, repair, damaged, death, victory.

const limb = (c, x1, y1, x2, y2, w, color) => { c.strokeStyle = color; c.lineWidth = w; c.lineCap = 'round'; c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke(); };

function drawPlayer(c, g, t) {
  const p = g.player, a = p.anim, at = p.animT;
  if (p.invuln > 0 && !p.dead && Math.floor(t * 16) % 2) return;       // blink while recovering
  const state = g.oxygen.state.id;
  const visor = p.dead ? '#1c3a44' : state === 'stable' ? PAL.cyan : state === 'caution' ? '#8fd0e6' : state === 'critical' ? PAL.amber : PAL.red;
  const suit = a === 'damaged' && Math.floor(t * 20) % 2 ? '#ffd0d6' : '#d9e6ee', dark = '#5d7384', boot = '#22313c';

  let lean = 0, bob = 0, legA = 0, legB = 0, armF = 0.25, armB = -0.2, tilt = 0;
  if (a === 'idle') { bob = Math.sin(t * 2.2) * 0.8; }
  else if (a === 'walk' || a === 'run') {
    const sp = a === 'run' ? 15 : 10, amp = a === 'run' ? 0.95 : 0.6, ph = at * sp;
    legA = Math.sin(ph) * amp; legB = -legA; armF = -legA * 0.9; armB = legA * 0.9; lean = a === 'run' ? 0.22 : 0.07; bob = Math.abs(Math.sin(ph)) * (a === 'run' ? 2 : 1);
  } else if (a === 'jump') { legA = 0.5; legB = -0.25; armF = -2.2; armB = -1.9; lean = 0.08; }
  else if (a === 'fall') { legA = -0.35; legB = 0.4; armF = -2.6; armB = -2.5; }
  else if (a === 'interact') { armF = -1.45; }
  else if (a === 'repair') { armF = -1.3 + Math.sin(t * 22) * 0.25; armB = -0.9 + Math.cos(t * 17) * 0.2; lean = 0.12; }
  else if (a === 'collect') { armF = -2.7; bob = -1.5; }
  else if (a === 'damaged') { lean = -0.4; armF = -2.2 + Math.sin(t * 30) * 0.5; armB = -2.4; legA = 0.5; legB = -0.4; }
  else if (a === 'victory') { armF = -2.8 + Math.sin(t * 8) * 0.2; armB = -2.8 - Math.sin(t * 8) * 0.2; bob = -Math.abs(Math.sin(t * 6)) * 4; }
  else if (a === 'death') { tilt = clamp(p.deadT / 0.6, 0, 1) * 1.45; armF = -0.8; armB = -1.2; legA = 0.3; legB = -0.2; }

  const fx = p.x + p.w / 2, fy = p.y + p.h;
  c.save();
  c.translate(fx, fy);
  c.fillStyle = 'rgba(0,0,0,0.3)'; c.beginPath(); c.ellipse(0, 1, 10, 2.5, 0, 0, TAU); c.fill();
  c.scale(p.face, 1);
  if (tilt) { c.translate(-4, -4); c.rotate(-tilt); }
  c.rotate(lean);
  const hipY = -14 - bob;

  // legs
  for (const [ang, col] of [[legB, dark], [legA, suit]]) {
    const kx = Math.sin(ang) * 7, ky = hipY + Math.cos(ang) * 7, fx2 = kx + Math.sin(ang * 0.5) * 5 - (ang > 0 ? 0 : 1), fy2 = Math.min(0, ky + 8);
    limb(c, 0, hipY, kx, ky, 5, col); limb(c, kx, ky, fx2, fy2, 4.5, col); limb(c, fx2 - 1, fy2, fx2 + 3.5, fy2, 3.5, boot);
  }
  // air tank on the back
  c.fillStyle = '#31495a'; c.beginPath(); c.roundRect(-10, hipY - 15, 6, 15, 2.5); c.fill();
  c.fillStyle = visor; c.fillRect(-9, hipY - 12, 2, 3);
  // back arm
  limb(c, -1, hipY - 12, -1 + Math.sin(armB) * 8, hipY - 12 + Math.cos(armB) * 8, 4, dark);
  // torso
  c.fillStyle = suit; c.beginPath(); c.roundRect(-6, hipY - 16, 12, 18, 4); c.fill();
  c.fillStyle = dark; c.fillRect(-6, hipY - 3, 12, 2.5);
  c.fillStyle = visor; c.fillRect(1, hipY - 12, 3.5, 2.5);
  // helmet
  c.fillStyle = suit; c.beginPath(); c.arc(0.5, hipY - 21, 7.5, 0, TAU); c.fill();
  c.fillStyle = '#0a1a24'; c.beginPath(); c.roundRect(-0.5, hipY - 25, 8.5, 8, 3.5); c.fill();
  c.fillStyle = visor; c.beginPath(); c.roundRect(1, hipY - 23.5, 6, 5, 2.5); c.fill();
  c.fillStyle = 'rgba(255,255,255,0.7)'; c.fillRect(4.5, hipY - 22.5, 1.5, 1.5);
  c.fillStyle = dark; c.fillRect(-7.5, hipY - 22, 2.5, 5);
  // front arm
  const ex = 1 + Math.sin(armF) * 8.5, ey = hipY - 12 + Math.cos(armF) * 8.5;
  limb(c, 1, hipY - 12, ex, ey, 4.2, suit); c.fillStyle = boot; c.beginPath(); c.arc(ex, ey, 2.4, 0, TAU); c.fill();
  if (a === 'repair') { c.fillStyle = PAL.amber; c.fillRect(ex + 1, ey - 1, 5, 2); }
  c.restore();

  if (!p.dead) {                                             // helmet lamp and visor glow
    const hx = fx + p.face * 4, hy = fy - 35 - bob;
    c.save(); c.globalCompositeOperation = 'lighter';
    const gl = c.createRadialGradient(hx, hy, 0, hx, hy, 46); gl.addColorStop(0, rgba(visor, 0.3)); gl.addColorStop(1, rgba(visor, 0));
    c.fillStyle = gl; c.fillRect(hx - 46, hy - 46, 92, 92);
    const beam = c.createLinearGradient(hx, 0, hx + p.face * 130, 0); beam.addColorStop(0, 'rgba(234,247,255,0.16)'); beam.addColorStop(1, 'rgba(234,247,255,0)');
    c.fillStyle = beam; c.beginPath(); c.moveTo(hx, hy - 2); c.lineTo(hx + p.face * 130, hy - 34); c.lineTo(hx + p.face * 130, hy + 40); c.lineTo(hx, hy + 2); c.fill();
    c.restore();
  }
}

// ============================================================================================
// DRAWING: ONE FRAME
// ============================================================================================
// Draws one frame. Order: ocean through the windows, the static room, machinery, platforms, pickups,
// hazards, the player, gas and water in front, particles, lighting, then prompts and the level intro.

function wrap(c, text, x, y, maxW, lineH) {
  let line = '';
  for (const word of text.split(' ')) {
    if (c.measureText(line + word).width > maxW && line) { c.fillText(line.trim(), x, y); y += lineH; line = ''; }
    line += word + ' ';
  }
  c.fillText(line.trim(), x, y);
}

function drawPrompt(c, g, t) {
  const tg = g.objects.target;
  if (!tg || g.state !== 'play') return;
  const x = tg.x, y = tg.y - (tg.kind === 'switch' ? 62 : 70) + Math.sin(t * 5) * 1.5, blocked = !!g.objects.blocked;
  c.fillStyle = 'rgba(4,12,18,0.9)'; c.beginPath(); c.arc(x, y, 11, 0, Math.PI * 2); c.fill();
  c.strokeStyle = blocked ? PAL.red : PAL.cyan; c.lineWidth = 1.5; c.stroke();
  const prog = tg.progress || 0;
  if (prog > 0 && !tg.done) { c.strokeStyle = PAL.green; c.lineWidth = 3; c.beginPath(); c.arc(x, y, 14, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * prog); c.stroke(); }
  c.fillStyle = blocked ? PAL.red : PAL.ice; c.textAlign = 'center';
  if (g.touch && !blocked) { c.beginPath(); c.arc(x, y, 3.5, 0, Math.PI * 2); c.fill(); c.strokeStyle = PAL.ice; c.lineWidth = 1.2; c.beginPath(); c.arc(x, y, 6.5, 0, Math.PI * 2); c.stroke(); }
  else { c.font = '700 13px "Big Shoulders Display", sans-serif'; c.fillText(blocked ? '×' : 'E', x, y + 4.5); }
}

function drawIntro(c, g) {
  const t = g.stateT, lv = g.lv, out = clamp((t - 2.1) / 0.5, 0, 1), a = clamp(t / 0.35, 0, 1) * (1 - out);
  c.fillStyle = `rgba(4,10,16,${0.78 * (1 - out)})`; c.fillRect(0, 0, W, H);
  const bar = 70 * (1 - out);
  c.fillStyle = '#02060a'; c.fillRect(0, 0, W, bar); c.fillRect(0, H - bar, W, bar);
  c.globalAlpha = a; c.textAlign = 'left';
  const x = 110 + (1 - clamp(t / 0.5, 0, 1)) * 30;
  c.fillStyle = PAL.cyan; c.fillRect(x, 196, 4, 124);
  c.fillStyle = PAL.cyan; c.font = '700 20px "Big Shoulders Display", sans-serif'; c.fillText(`LEVEL 0${lv.id}   ${lv.difficulty.toUpperCase()}`, x + 20, 214);
  c.fillStyle = PAL.ice; c.font = '900 64px "Big Shoulders Display", sans-serif'; c.fillText(lv.name.toUpperCase(), x + 18, 276);
  c.fillStyle = rgba(PAL.ice, 0.8); c.font = '400 16px "IBM Plex Sans", sans-serif'; wrap(c, lv.story, x + 20, 304, 620, 22);
  if (lv.countdown) { c.fillStyle = PAL.amber; c.font = '600 14px "IBM Plex Sans", sans-serif'; c.fillText(`Section seals in ${lv.countdown} seconds`, x + 20, 356); }
  c.globalAlpha = 1;
}

function renderGame(c, g) {
  const t = g.clock, th = THEMES[g.lv.theme], fx = g.effects;
  c.setTransform(g.scale, 0, 0, g.scale, 0, 0);
  c.fillStyle = PAL.abyss; c.fillRect(0, 0, W, H);
  c.save();
  const rumble = g.finale || (g.lv.theme === 'collapse' && g.state === 'play') ? 0.6 + Math.max(0, Math.sin(t * 0.9)) * 1.2 : 0;
  const sh = fx.shake + (g.paused ? 0 : rumble);
  if (sh > 0.1 && !g.preview) c.translate((Math.random() - 0.5) * sh, (Math.random() - 0.5) * sh);

  drawOcean(c, th, t);
  c.drawImage(staticLayer(g), 0, 0, W, H);
  drawAmbient(c, g, t);
  drawSafeZones(c, g, t);
  drawMachines(c, g, t);
  drawPlatforms(c, g, t);
  drawItems(c, g, t);
  drawHazards(c, g, t);
  if (!g.preview) drawPlayer(c, g, t);
  drawGas(c, g, t);
  drawWater(c, g, t);
  drawParticles(c, g);
  c.restore();

  // Lighting: the room is dim away from the suit lamp.
  const p = g.player, lx = p.x + p.w / 2, ly = p.y + 8;
  const dark = c.createRadialGradient(lx, ly, 70, lx, ly, 520);
  dark.addColorStop(0, 'rgba(4,10,16,0)'); dark.addColorStop(1, `rgba(4,10,16,${g.preview ? 0.15 : th.dark})`);
  c.fillStyle = dark; c.fillRect(0, 0, W, H);
  if (g.status.inGas) { c.fillStyle = rgba(PAL.green, 0.1 + 0.05 * Math.sin(t * 8)); c.fillRect(0, 0, W, H); }
  if (g.finale || g.lv.theme === 'collapse') { c.fillStyle = rgba(PAL.red, 0.04 + 0.04 * Math.sin(t * 5)); c.fillRect(0, 0, W, H); }
  if (fx.flash > 0.01) { c.fillStyle = rgba(fx.flashColor, fx.flash * 0.5); c.fillRect(0, 0, W, H); }
  if (g.state === 'dying') { c.fillStyle = `rgba(4,6,10,${clamp(g.stateT / 1.8, 0, 1) * 0.8})`; c.fillRect(0, 0, W, H); }

  drawPrompt(c, g, t);
  if (g.state === 'intro') drawIntro(c, g);
}

// ============================================================================================
// SOUND
// ============================================================================================
// All sound is synthesised with the Web Audio API: one ambient scene per screen plus sound effects.
// Nothing plays until the first click, tap or key press (browsers require that, and so does the brief).

const SCENES = {
  menu:  { drone: [[55, 'sine', 0.5], [82.4, 'sine', 0.28], [110.3, 'triangle', 0.1]], cutoff: 420, bed: ['low', 300, 0.22], events: ['sonar', 'rumble', 'blip'] },
  l1:    { drone: [[49, 'sine', 0.45], [73.4, 'sine', 0.22], [147, 'triangle', 0.06]], cutoff: 380, bed: ['low', 260, 0.18], events: ['drip', 'blip', 'rumble'] },
  l2:    { drone: [[43.6, 'sine', 0.45], [65.4, 'sine', 0.25], [98, 'triangle', 0.08]], cutoff: 340, bed: ['low', 520, 0.34], events: ['bubbles', 'slosh', 'creak'] },
  l3:    { drone: [[58.3, 'sawtooth', 0.16], [58.9, 'sawtooth', 0.14], [87.3, 'sine', 0.24]], cutoff: 300, bed: ['band', 230, 0.22], events: ['beep', 'hiss', 'rumble'] },
  l4:    { drone: [[41.2, 'sawtooth', 0.18], [61.7, 'sine', 0.3], [43.7, 'sine', 0.26]], cutoff: 360, bed: ['low', 640, 0.36], events: ['crack', 'siren', 'thud', 'slosh'] },
  l5:    { drone: [[36.7, 'sawtooth', 0.2], [55, 'sine', 0.32], [110.6, 'triangle', 0.1], [164.8, 'sine', 0.06]], cutoff: 420, bed: ['low', 420, 0.26], events: ['pulse', 'beep', 'rumble', 'hiss'] },
  win:   { drone: [[65.4, 'sine', 0.4], [98, 'sine', 0.3], [130.8, 'triangle', 0.14], [164.8, 'sine', 0.1]], cutoff: 900, bed: ['low', 300, 0.12], events: ['chime'] },
};

class AudioManager {
  constructor() {
    this.ctx = null; this.settings = { music: 0.6, sfx: 0.8, musicOn: true, soundOn: true };
    this.scene = null; this.wanted = null; this.live = null; this.paused = false;
    this.oxygen = 100; this.vitals = false; this.tension = 0; this.finale = false;
    this.last = {}; this.timer = null; this.clock = {};
  }

  /** Call from a user gesture. Creates the audio context the first time. */
  unlock() {
    try {
      if (!this.ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        this.ctx = new AC();
        this.master = this.ctx.createGain(); this.master.connect(this.ctx.destination);
        this.musicBus = this.ctx.createGain(); this.musicBus.connect(this.master);
        this.sfxBus = this.ctx.createGain(); this.sfxBus.connect(this.master);
        const len = this.ctx.sampleRate * 2, buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate), d = buf.getChannelData(0);
        for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
        this.noiseBuf = buf;
        this.apply(this.settings);
        this.timer = setInterval(() => this.tick(), 100);
      }
      if (this.ctx.state === 'suspended') this.ctx.resume();
      if (this.wanted !== this.scene) this.setScene(this.wanted);
    } catch { /* audio is optional */ }
  }

  apply(settings) {
    this.settings = { ...this.settings, ...settings };
    if (!this.ctx) return;
    const s = this.settings, now = this.ctx.currentTime;
    this.musicBus.gain.setTargetAtTime(s.musicOn ? s.music * (this.paused ? 0.25 : 1) : 0, now, 0.08);
    this.sfxBus.gain.setTargetAtTime(s.soundOn ? s.sfx : 0, now, 0.05);
  }

  /** Switch ambience. The old scene is faded and stopped so two scenes never overlap. */
  setScene(name) {
    this.wanted = name;
    if (!this.ctx || name === this.scene) return;
    this.scene = name; this.clock = {}; this.finale = false; this.tension = 0;
    const ctx = this.ctx, now = ctx.currentTime;
    if (this.live) {
      const old = this.live;
      old.out.gain.cancelScheduledValues(now); old.out.gain.setTargetAtTime(0, now, 0.25);
      setTimeout(() => { old.nodes.forEach((n) => { try { n.stop(); } catch { /* already stopped */ } }); old.out.disconnect(); }, 1200);
      this.live = null;
    }
    const def = SCENES[name];
    if (!def) return;
    const out = ctx.createGain(); out.gain.value = 0; out.gain.setTargetAtTime(1, now, 0.8); out.connect(this.musicBus);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = def.cutoff; lp.connect(out);
    const nodes = [];
    for (const [f, type, g] of def.drone) {
      const o = ctx.createOscillator(), gn = ctx.createGain();
      o.type = type; o.frequency.value = f; gn.gain.value = g * 0.5;
      const lfo = ctx.createOscillator(), lg = ctx.createGain();
      lfo.frequency.value = 0.05 + Math.random() * 0.12; lg.gain.value = g * 0.2; lfo.connect(lg); lg.connect(gn.gain);
      o.connect(gn); gn.connect(lp); o.start(); lfo.start(); nodes.push(o, lfo);
    }
    const [kind, freq, level] = def.bed;
    const src = ctx.createBufferSource(); src.buffer = this.noiseBuf; src.loop = true;
    const bf = ctx.createBiquadFilter(); bf.type = kind === 'band' ? 'bandpass' : 'lowpass'; bf.frequency.value = freq; bf.Q.value = kind === 'band' ? 2.5 : 0.6;
    const bg = ctx.createGain(); bg.gain.value = level * 0.5;
    const swell = ctx.createOscillator(), sg = ctx.createGain(); swell.frequency.value = kind === 'band' ? 6.5 : 0.13; sg.gain.value = level * (kind === 'band' ? 0.12 : 0.22);
    swell.connect(sg); sg.connect(bg.gain); src.connect(bf); bf.connect(bg); bg.connect(out); src.start(); swell.start(); nodes.push(src, swell);
    this.live = { out, nodes, def };
  }

  setPaused(p) { this.paused = p; this.apply({}); }
  /** Vitals drive the breathing, heartbeat and low-oxygen alarm. Pass on=false outside gameplay. */
  setVitals(on, oxygen = 100, tension = 0) { this.vitals = on; this.oxygen = oxygen; this.tension = tension; }
  setFinale(on) { this.finale = on; }

  // ---- building blocks -------------------------------------------------------------------
  tone(freq, dur, o = {}) {
    const ctx = this.ctx; if (!ctx) return;
    const t = ctx.currentTime + (o.delay || 0), osc = ctx.createOscillator(), g = ctx.createGain();
    osc.type = o.type || 'sine'; osc.frequency.setValueAtTime(freq, t);
    if (o.to) osc.frequency.exponentialRampToValueAtTime(Math.max(20, o.to), t + dur);
    const peak = o.gain ?? 0.2;
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(peak, t + (o.attack ?? 0.008)); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(g); g.connect(o.music ? this.musicBus : this.sfxBus); osc.start(t); osc.stop(t + dur + 0.05);
  }
  noise(dur, o = {}) {
    const ctx = this.ctx; if (!ctx) return;
    const t = ctx.currentTime + (o.delay || 0), src = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
    src.buffer = this.noiseBuf; src.loop = true; src.loopStart = Math.random();
    f.type = o.filter || 'lowpass'; f.frequency.setValueAtTime(o.freq || 800, t); f.Q.value = o.q ?? 0.8;
    if (o.to) f.frequency.exponentialRampToValueAtTime(o.to, t + dur);
    const peak = o.gain ?? 0.2;
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(peak, t + (o.attack ?? 0.01)); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f); f.connect(g); g.connect(o.music ? this.musicBus : this.sfxBus); src.start(t, Math.random() * 1.5); src.stop(t + dur + 0.05);
  }

  // ---- ambience events and vitals, driven by a 100 ms timer ---------------------------------
  every(key, seconds, fn) {
    const now = this.ctx.currentTime;
    if (this.clock[key] === undefined) this.clock[key] = now + seconds * (0.3 + Math.random() * 0.7);
    if (now >= this.clock[key]) { this.clock[key] = now + seconds; fn(); }
  }
  tick() {
    if (!this.ctx || this.ctx.state !== 'running' || this.paused) return;
    const m = { music: true }, r = Math.random;
    for (const e of this.live?.def.events || []) {
      if (e === 'sonar') this.every(e, 5.5, () => { this.tone(1180, 1.6, { ...m, gain: 0.07, attack: 0.004 }); this.tone(1180, 1.2, { ...m, gain: 0.025, delay: 0.42 }); });
      else if (e === 'rumble') this.every(e, 9 + r() * 6, () => this.noise(3.2, { ...m, freq: 90, gain: 0.3, attack: 1.2 }));
      else if (e === 'blip') this.every(e, 3.4 + r() * 4, () => this.tone(620 + r() * 700, 0.07, { ...m, type: 'square', gain: 0.012 }));
      else if (e === 'drip') this.every(e, 1.8 + r() * 2.5, () => this.tone(900 + r() * 500, 0.09, { ...m, to: 420, gain: 0.04 }));
      else if (e === 'bubbles') this.every(e, 1.1 + r() * 1.6, () => { for (let i = 0; i < 4; i++) this.tone(260 + r() * 420, 0.07, { ...m, to: 700 + r() * 500, gain: 0.03, delay: i * 0.07 + r() * 0.03 }); });
      else if (e === 'slosh') this.every(e, 3 + r() * 3, () => this.noise(1.6, { ...m, freq: 500, to: 180, gain: 0.16, attack: 0.5 }));
      else if (e === 'creak') this.every(e, 6 + r() * 6, () => this.tone(92 + r() * 30, 1.1, { ...m, type: 'sawtooth', to: 70, gain: 0.05, attack: 0.3 }));
      else if (e === 'beep') this.every(e, 3.2, () => { this.tone(740, 0.12, { ...m, type: 'square', gain: 0.022 }); this.tone(740, 0.12, { ...m, type: 'square', gain: 0.022, delay: 0.2 }); });
      else if (e === 'hiss') this.every(e, 4 + r() * 4, () => this.noise(1.4, { ...m, filter: 'highpass', freq: 2600, gain: 0.05, attack: 0.3 }));
      else if (e === 'crack') this.every(e, 3.5 + r() * 4, () => { this.noise(0.5, { ...m, filter: 'bandpass', freq: 1400, q: 3, gain: 0.12, attack: 0.002 }); this.tone(70, 0.9, { ...m, type: 'sawtooth', to: 38, gain: 0.12 }); });
      else if (e === 'thud') this.every(e, 5 + r() * 5, () => { this.tone(58, 0.7, { ...m, to: 30, gain: 0.3 }); this.noise(0.35, { ...m, freq: 300, gain: 0.16 }); });
      else if (e === 'siren') this.every(e, 2.4, () => this.tone(520, 1.1, { ...m, type: 'sawtooth', to: 760, gain: 0.028, attack: 0.2 }));
      else if (e === 'pulse') this.every(e, this.finale ? 0.34 : 0.62 - this.tension * 0.2, () => this.tone(55, 0.22, { ...m, type: 'triangle', to: 44, gain: 0.3 }));
      else if (e === 'chime') this.every(e, 2.2, () => [523, 659, 784, 1047].forEach((f, i) => this.tone(f, 1.4, { ...m, gain: 0.05, delay: i * 0.16 })));
    }
    if (this.finale) this.every('finaleSiren', 1.3, () => this.tone(440, 1.1, { ...m, type: 'sawtooth', to: 1100, gain: 0.04, attack: 0.3 }));
    if (!this.vitals) return;
    // Breathing and heartbeat speed up as oxygen falls; the alarm starts below 20%.
    const need = 1 - Math.max(0, Math.min(1, this.oxygen / 100)), rush = Math.min(1, need * 1.15 + this.tension * 0.35);
    this.every('breath', 3.4 - rush * 2.5, () => {
      const len = 0.9 - rush * 0.5;
      this.noise(len, { filter: 'bandpass', freq: 700, to: 1500, q: 1.4, gain: 0.05 + rush * 0.07, attack: len * 0.5 });
      this.noise(len * 1.1, { filter: 'bandpass', freq: 1100, to: 500, q: 1.2, gain: 0.04 + rush * 0.06, attack: 0.08, delay: len + 0.08 });
    });
    this.every('heart', 1.15 - rush * 0.72, () => { this.tone(62, 0.16, { to: 40, gain: 0.16 + rush * 0.22 }); this.tone(54, 0.18, { to: 36, gain: 0.1 + rush * 0.16, delay: 0.14 }); });
    if (this.oxygen < 20) this.every('alarm', 0.62, () => this.tone(980, 0.16, { type: 'square', gain: 0.07 }));
    else if (this.oxygen < 40) this.every('warn', 2.2, () => this.tone(700, 0.14, { type: 'square', gain: 0.04 }));
  }

  // ---- sound effects -------------------------------------------------------------------------
  sfx(name) {
    if (!this.ctx || this.ctx.state !== 'running') return;
    const now = this.ctx.currentTime;
    if (this.last[name] && now - this.last[name] < 0.045) return;   // stops the same effect piling up
    this.last[name] = now;
    const T = (f, d, o) => this.tone(f, d, o), N = (d, o) => this.noise(d, o);
    switch (name) {
      case 'hover': T(1400, 0.04, { gain: 0.02 }); break;
      case 'click': T(520, 0.07, { type: 'triangle', to: 300, gain: 0.12 }); N(0.05, { filter: 'highpass', freq: 3000, gain: 0.04 }); break;
      case 'step': N(0.07, { freq: 420, gain: 0.1 }); T(95, 0.05, { gain: 0.05 }); break;
      case 'wade': N(0.22, { freq: 900, to: 300, gain: 0.1, attack: 0.04 }); break;
      case 'jump': T(210, 0.16, { type: 'triangle', to: 420, gain: 0.08 }); N(0.12, { filter: 'bandpass', freq: 900, gain: 0.04 }); break;
      case 'land': N(0.12, { freq: 260, gain: 0.16 }); T(70, 0.1, { gain: 0.1 }); break;
      case 'splash': N(0.5, { freq: 1600, to: 300, gain: 0.2, attack: 0.02 }); break;
      case 'capsule': T(880, 0.1, { gain: 0.1 }); T(1320, 0.18, { gain: 0.09, delay: 0.07 }); N(0.3, { filter: 'highpass', freq: 3000, gain: 0.04 }); break;
      case 'tank': [660, 880, 1320].forEach((f, i) => T(f, 0.2, { gain: 0.1, delay: i * 0.07 })); N(0.6, { filter: 'highpass', freq: 2200, gain: 0.07, attack: 0.1 }); break;
      case 'station': N(0.9, { filter: 'bandpass', freq: 800, to: 3200, q: 1, gain: 0.14, attack: 0.2 }); T(330, 0.8, { to: 990, gain: 0.08 }); T(1320, 0.3, { gain: 0.08, delay: 0.7 }); break;
      case 'work': T(300 + Math.random() * 500, 0.035, { type: 'square', gain: 0.03 }); N(0.03, { filter: 'highpass', freq: 4000, gain: 0.03 }); break;
      case 'card': T(988, 0.08, { type: 'square', gain: 0.05 }); T(1480, 0.2, { type: 'square', gain: 0.05, delay: 0.08 }); break;
      case 'switch': T(180, 0.09, { type: 'square', to: 90, gain: 0.12 }); T(660, 0.14, { gain: 0.08, delay: 0.06 }); break;
      case 'panel': [392, 523, 659, 784].forEach((f, i) => T(f, 0.22, { type: 'triangle', gain: 0.1, delay: i * 0.08 })); break;
      case 'denied': T(170, 0.16, { type: 'square', gain: 0.08 }); T(150, 0.2, { type: 'square', gain: 0.08, delay: 0.16 }); break;
      case 'door': N(0.5, { filter: 'bandpass', freq: 300, to: 900, q: 2, gain: 0.14, attack: 0.05 }); T(90, 0.5, { type: 'sawtooth', to: 140, gain: 0.07 }); break;
      case 'doorClose': N(0.4, { filter: 'bandpass', freq: 800, to: 250, q: 2, gain: 0.14 }); T(60, 0.25, { gain: 0.18, delay: 0.3 }); break;
      case 'exit': T(120, 0.9, { type: 'sawtooth', to: 240, gain: 0.07 }); [523, 784].forEach((f, i) => T(f, 0.4, { gain: 0.09, delay: 0.3 + i * 0.15 })); break;
      case 'spark': N(0.18, { filter: 'highpass', freq: 2400, gain: 0.1 }); T(1900, 0.12, { type: 'sawtooth', to: 300, gain: 0.04 }); break;
      case 'hurt': T(260, 0.3, { type: 'sawtooth', to: 70, gain: 0.2 }); N(0.25, { filter: 'highpass', freq: 1800, gain: 0.16 }); break;
      case 'crack': N(0.2, { filter: 'bandpass', freq: 1800, q: 3, gain: 0.12 }); break;
      case 'crumble': N(0.6, { freq: 700, to: 120, gain: 0.22 }); T(80, 0.4, { to: 40, gain: 0.14 }); break;
      case 'debrisWarn': T(140, 0.5, { type: 'sawtooth', to: 90, gain: 0.05, attack: 0.1 }); N(0.4, { filter: 'bandpass', freq: 2200, q: 4, gain: 0.05 }); break;
      case 'debris': T(62, 0.5, { to: 30, gain: 0.34 }); N(0.3, { freq: 500, gain: 0.26 }); T(870, 0.5, { type: 'triangle', gain: 0.05 }); T(1310, 0.4, { type: 'triangle', gain: 0.03 }); break;
      case 'gas': N(0.8, { filter: 'highpass', freq: 3000, gain: 0.07, attack: 0.2 }); break;
      case 'cough': N(0.12, { filter: 'bandpass', freq: 600, q: 2, gain: 0.12 }); N(0.14, { filter: 'bandpass', freq: 520, q: 2, gain: 0.1, delay: 0.16 }); break;
      case 'vent': N(1.6, { filter: 'bandpass', freq: 160, to: 520, q: 2, gain: 0.2, attack: 0.5 }); T(60, 1.6, { type: 'sawtooth', to: 130, gain: 0.06, attack: 0.5 }); break;
      case 'checkpoint': T(660, 0.12, { type: 'triangle', gain: 0.08 }); T(990, 0.2, { type: 'triangle', gain: 0.08, delay: 0.1 }); break;
      case 'objective': T(587, 0.14, { type: 'triangle', gain: 0.09 }); T(880, 0.3, { type: 'triangle', gain: 0.09, delay: 0.12 }); break;
      case 'tick': T(1040, 0.05, { type: 'square', gain: 0.05 }); break;
      case 'tickLow': T(1240, 0.07, { type: 'square', gain: 0.09 }); T(620, 0.07, { type: 'square', gain: 0.05, delay: 0.08 }); break;
      case 'reactor': T(220, 1.8, { type: 'sawtooth', to: 30, gain: 0.14 }); N(1.5, { freq: 900, to: 80, gain: 0.14 }); break;
      case 'generator': T(50, 1.8, { type: 'sawtooth', to: 180, gain: 0.12, attack: 0.4 }); N(1.6, { filter: 'bandpass', freq: 300, to: 1800, q: 1.5, gain: 0.1, attack: 0.5 }); T(880, 0.4, { gain: 0.08, delay: 1.5 }); break;
      case 'lift': T(70, 2.2, { type: 'sawtooth', to: 110, gain: 0.1, attack: 0.3 }); N(2, { filter: 'bandpass', freq: 400, q: 3, gain: 0.07, attack: 0.3 }); [659, 784, 988].forEach((f, i) => T(f, 0.25, { gain: 0.07, delay: 0.2 + i * 0.12 })); break;
      case 'intro': T(110, 1.4, { to: 55, gain: 0.2, attack: 0.3 }); T(1180, 1.2, { gain: 0.05, delay: 0.5 }); break;
      case 'win': [392, 523, 659, 784, 1047].forEach((f, i) => { T(f, 0.5, { type: 'triangle', gain: 0.12, delay: i * 0.13 }); T(f / 2, 0.6, { gain: 0.08, delay: i * 0.13 }); }); T(1319, 1.4, { gain: 0.08, delay: 0.7 }); break;
      case 'star': T(1047, 0.25, { type: 'triangle', gain: 0.1 }); T(1568, 0.4, { gain: 0.07, delay: 0.06 }); break;
      case 'gameover': T(196, 1.6, { type: 'sawtooth', to: 41, gain: 0.2 }); N(1.4, { filter: 'highpass', freq: 1500, to: 200, gain: 0.12 }); T(880, 1.8, { gain: 0.05, delay: 1.0 }); break;
      default: break;
    }
  }

  dispose() { clearInterval(this.timer); try { this.ctx?.close(); } catch { /* ignore */ } this.ctx = null; }
}

// ============================================================================================
// GAME ENGINE
// ============================================================================================
// The game loop and rules. One fixed 120 Hz simulation step keeps physics and oxygen drain
// identical at any frame rate; requestAnimationFrame only decides how often we draw.

const STEP = 1 / 120, INTRO = 2.6;
const SILENT = { sfx() {}, setVitals() {}, setFinale() {}, setScene() {}, setPaused() {}, unlock() {} };
const CAUSES = {
  oxygen: 'Your oxygen ran out.',
  suit: 'Your suit was breached and vented its oxygen.',
  countdown: 'The section sealed before you got out.',
};

class GameEngine {
  constructor(canvas, opts = {}) {
    this.canvas = canvas || null;
    this.ctx = canvas ? canvas.getContext('2d') : null;
    this.audio = opts.audio || SILENT;
    this.onEvent = opts.onEvent || (() => {});
    this.touch = !!opts.touch;
    this.input = new Input();
    this.raf = 0; this.last = 0; this.acc = 0; this.running = false; this.paused = false;
    this.scale = 1; this.clock = 0;
    this.load(opts.levelId || 1);
  }

  /** Set up (or reset) a level from its data. */
  load(levelId) {
    const lv = this.lv = getLevel(levelId);
    this.staticSolids = lv.solids.map(([x, y, w, h]) => ({ x, y, w, h }));
    this.staticOneways = (lv.oneways || []).map(([x, y, w]) => ({ x, y, w, h: 10 }));
    this.player = createPlayer(lv.start[0] - PLAYER.w / 2, lv.start[1]);
    this.oxygen = new OxygenSystem(lv.startOxygen ?? 100, lv.drain);
    this.objects = new ObjectManager(lv);
    this.platforms = new Platforms(lv);
    this.hazards = new Hazards(lv);
    this.effects = new Effects(!!this.canvas);
    this.state = 'intro'; this.stateT = 0;
    this.time = 0;                                   // survival timer, counts only while playing
    this.countdown = lv.countdown || 0;
    this.stats = { damage: 0 };
    this.status = { inGas: false, inSafe: false };
    this.finale = false; this.cause = null; this.result = null;
    this.tips = (lv.tips || []).map((t) => ({ ...t, shown: false }));
    this.hudT = 0; this.workT = 0; this.coughT = 0; this.lastTick = 99; this.wasWading = false;
    this.input.clear();
    this.audio.setFinale(false);
    this.audio.setVitals(false);
    this.emitHud();
  }

  // ---- loop --------------------------------------------------------------------------------
  start() {
    if (this.running) return;
    this.running = true; this.input.attach(); this.last = 0;
    const loop = (now) => {
      if (!this.running) return;
      this.raf = requestAnimationFrame(loop);
      const dt = this.last ? Math.min(0.1, (now - this.last) / 1000) : 0;
      this.last = now;
      this.advance(dt);
      this.render();
    };
    this.raf = requestAnimationFrame(loop);
  }
  /** Run the simulation forward by real seconds (also used by the headless tests). */
  advance(seconds) {
    this.clock += seconds;
    if (this.paused) return;
    this.acc += seconds;
    while (this.acc >= STEP) { this.acc -= STEP; this.step(STEP); }
  }
  destroy() {
    this.running = false; cancelAnimationFrame(this.raf); this.input.detach();
    this.audio.setVitals(false); this.audio.setFinale(false);
  }
  setPaused(p) {
    if (this.state === 'over' || this.state === 'done') return;
    this.paused = p; this.input.clear(); this.audio.setPaused(p);
  }
  restart() { this.paused = false; this.audio.setPaused(false); this.load(this.lv.id); this.audio.sfx('intro'); }
  resize() {
    const c = this.canvas; if (!c) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1), w = Math.max(1, Math.round(c.clientWidth * dpr));
    if (c.width !== w) { c.width = w; c.height = Math.round(w * H / W); }
    this.scale = c.width / W;
    this.render();
  }
  render() { if (this.ctx) renderGame(this.ctx, this); }

  // ---- one simulation step -------------------------------------------------------------------
  step(dt) {
    this.stateT += dt;
    this.effects.update(dt);
    if (this.state === 'intro') {
      const input = this.input.poll();
      if (this.stateT > INTRO || (this.stateT > 0.5 && input.any)) { this.state = 'play'; this.stateT = 0; }
      return;
    }
    if (this.state === 'dying') {
      this.stepWorld(dt, null);
      if (this.stateT > 1.9) { this.state = 'over'; this.audio.setVitals(false); this.onEvent('gameover', this.result); }
      return;
    }
    if (this.state === 'winning') {
      this.player.vx = 0;
      this.stepWorld(dt, null);
      if (this.stateT > 1.5) { this.state = 'done'; this.audio.setVitals(false); this.onEvent('complete', this.result); }
      return;
    }
    if (this.state !== 'play') return;

    const input = this.pad = this.input.poll(), p = this.player;
    this.time += dt;
    this.stepWorld(dt, input);
    if (this.state !== 'play') return;

    // Collecting, operating machinery, doors, objectives.
    for (const e of this.objects.update(dt, this)) this.onObject(e);
    if (this.state !== 'play') return;
    if (this.objects.working) { this.workT -= dt; if (this.workT <= 0) { this.workT = 0.16; this.audio.sfx('work'); if (this.objects.target) this.effects.burst(this.objects.target.x, this.objects.target.y - 30, 2, { color: '#FFB84D', speed: 70, life: 0.3, g: 300 }); } }

    // Hazards that hurt.
    const hz = this.status = this.hazards.check(p);
    if (hz.shock) this.hurt('shock');
    else if (hz.debris) this.hurt('debris');
    if (p.y > H + 30) this.hurt('fall', true);
    if (this.state !== 'play') return;
    if (hz.inGas) { this.coughT -= dt; if (this.coughT <= 0) { this.coughT = 1.3; this.audio.sfx('cough'); } } else this.coughT = 0;

    // The oxygen mechanic.
    this.oxygen.update(dt, { moving: p.moving, running: p.running, working: this.objects.working, inGas: hz.inGas, submerged: p.submerged, inSafe: hz.inSafe });
    if (this.oxygen.empty) { this.die('oxygen'); return; }

    if (this.lv.countdown) {
      this.countdown = Math.max(0, this.countdown - dt);
      const whole = Math.ceil(this.countdown);
      if (whole !== this.lastTick && whole <= 20) { this.lastTick = whole; this.audio.sfx(whole <= 10 ? 'tickLow' : 'tick'); }
      if (this.countdown <= 0) { this.oxygen.vent(); this.die('countdown'); return; }
    }

    for (const tip of this.tips) if (!tip.shown && p.x >= tip.x) { tip.shown = true; this.onEvent('toast', { text: this.touch ? tip.touch : tip.text, tip: true }); }
    const tension = (this.lv.countdown && this.countdown < 25 ? 1 - this.countdown / 25 : 0) + (this.finale ? 0.5 : 0);
    this.audio.setVitals(true, this.oxygen.value, Math.min(1, tension));
    this.hudT -= dt;
    if (this.hudT <= 0) { this.hudT = 0.1; this.emitHud(); }
  }

  /** Move platforms, hazards and the player. input is null once the level is decided. */
  stepWorld(dt, input) {
    const p = this.player, idle = { left: false, right: false, jump: false, run: false, interact: false, jumpPressed: false };
    for (const e of this.platforms.update(dt, p)) {
      if (e.type === 'crack') this.audio.sfx('crack');
      else if (e.type === 'crumble') { this.audio.sfx('crumble'); this.effects.burst(e.x + e.w / 2, e.y + 4, 12, { color: '#718797', speed: 90, life: 0.7, g: 600, size: 3, jitter: e.w, kind: 'chip' }); this.effects.kick(3); }
    }
    const solids = this.staticSolids.concat(this.platforms.solids(), this.objects.doorSolids());
    const oneways = this.staticOneways.concat(this.platforms.oneways());
    for (const e of this.hazards.update(dt, { solids: this.staticSolids, oneways: this.staticOneways.concat(this.platforms.crumbles.filter((c) => c.state !== 'gone')) })) this.onHazard(e);

    // A moving wall that comes down on you crushes; otherwise it shoves you clear.
    if (input) for (const g of this.platforms.solids()) {
      if (!overlap(p, g)) continue;
      if (g.dy > 0.01) { this.hurt('crush', true); break; }
      p.x = p.x + p.w / 2 < g.x + g.w / 2 ? g.x - p.w : g.x + g.w;
    }
    if (this.state === 'dying' && !p.ground) p.vx *= 0.96;
    const events = stepPlayer(p, input || idle, { solids, oneways, waterY: this.hazards.waterY }, dt);
    for (const e of events) {
      if (e === 'jump') { this.audio.sfx('jump'); this.effects.burst(p.x + p.w / 2, p.y + p.h, 4, { color: '#718797', speed: 40, life: 0.3, angle: -Math.PI / 2, spread: 2.4 }); }
      else if (e === 'land') { this.audio.sfx(p.wading ? 'splash' : 'land'); this.effects.burst(p.x + p.w / 2, p.y + p.h, 6, { color: '#718797', speed: 50, life: 0.35, angle: -Math.PI / 2, spread: 3 }); }
      else if (e === 'step') this.audio.sfx(p.wading ? 'wade' : 'step');
    }
    if (p.wading && !this.wasWading && p.vy > 120) { this.audio.sfx('splash'); this.effects.burst(p.x + p.w / 2, this.hazards.waterY, 10, { color: '#36E5F5', speed: 120, life: 0.5, angle: -Math.PI / 2, spread: 1.8, g: 500 }); }
    this.wasWading = p.wading;
    if (p.submerged && this.effects.enabled && Math.random() < dt * 6) this.effects.add({ x: p.x + p.w / 2 + p.face * 4, y: p.y + 6, vy: -40, life: 1, size: 2.2, color: '#EAF7FF', kind: 'bubble' });
  }

  // ---- reactions -------------------------------------------------------------------------------
  onHazard(e) {
    if (e.type === 'spark') { this.audio.sfx('spark'); this.effects.burst(e.x, e.y, 8, { color: '#EAF7FF', speed: 150, life: 0.3, g: 400 }); }
    else if (e.type === 'gas') this.audio.sfx('gas');
    else if (e.type === 'debrisWarn') { this.audio.sfx('debrisWarn'); this.effects.burst(e.x, 30, 8, { color: '#718797', speed: 30, life: 0.9, g: 260, jitter: 20 }); }
    else if (e.type === 'debrisHit') { this.audio.sfx('debris'); this.effects.kick(6); this.effects.burst(e.x, e.y, 14, { color: '#718797', speed: 170, life: 0.6, g: 700, angle: -Math.PI / 2, spread: 2.6, size: 3, kind: 'chip' }); }
  }

  onObject(e) {
    const p = this.player, fx = this.effects, gain = (a) => `+${Math.round(a)}% O₂`;
    const collect = () => { if (!this.objects.working) { p.action = 'collect'; p.actionT = 0.35; } };
    switch (e.type) {
      case 'capsule': case 'tank':
        this.audio.sfx(e.type); collect(); fx.text(e.x, e.y - 14, gain(e.amount), '#36E5F5');
        fx.burst(e.x, e.y, e.type === 'tank' ? 16 : 9, { color: '#36E5F5', speed: 90, life: 0.6, kind: 'bubble', g: -120 }); fx.tint('#36E5F5', 0.18); break;
      case 'station':
        this.audio.sfx('station'); collect(); fx.text(e.x, e.y - 62, gain(e.amount), '#36E5F5');
        fx.burst(e.x, e.y - 30, 22, { color: '#36E5F5', speed: 110, life: 0.8, kind: 'bubble', g: -160 }); fx.tint('#36E5F5', 0.28);
        this.onEvent('toast', { text: e.left ? `Oxygen refilled. ${e.left} charge${e.left > 1 ? 's' : ''} left in this station.` : 'Oxygen refilled. This station is now empty.' }); break;
      case 'card':
        this.audio.sfx('card'); collect(); fx.text(e.x, e.y - 14, e.name, '#FFB84D'); fx.burst(e.x, e.y, 10, { color: '#FFB84D', speed: 80, life: 0.5 }); break;
      case 'checkpoint': this.audio.sfx('checkpoint'); fx.text(e.x, e.y - 50, 'Checkpoint', '#83F28F'); break;
      case 'switch':
        this.audio.sfx('switch'); fx.burst(e.x, e.y - 28, 8, { color: '#FFB84D', speed: 90, life: 0.4 });
        if (!e.first) this.onEvent('toast', { text: `${e.label} thrown again` }); break;
      case 'denied': this.audio.sfx('denied'); this.onEvent('toast', { text: e.text, warn: true }); break;
      case 'door': this.audio.sfx(e.opening ? 'door' : 'doorClose'); break;
      case 'objective': this.audio.sfx('objective'); this.onEvent('toast', { text: `Done: ${e.text}`, good: true }); break;
      case 'exitOpen': this.audio.sfx('exit'); this.onEvent('toast', { text: 'The exit is open', good: true }); break;
      case 'panel': this.onPanel(e.panel); break;
      case 'escaped': this.win(); break;
      default: break;
    }
  }

  onPanel(panel) {
    const fx = this.effects, eff = panel.effect || {};
    this.audio.sfx(panel.id === 'reactor' ? 'reactor' : panel.id === 'gen' ? 'generator' : panel.id === 'lift' ? 'lift' : eff.vent ? 'vent' : 'panel');
    fx.burst(panel.x, panel.y - 34, 16, { color: '#83F28F', speed: 110, life: 0.6 }); fx.kick(2);
    if (eff.vent) { this.hazards.clearGas(eff.vent); this.onEvent('toast', { text: 'Ventilation running. The gas is clearing.', good: true }); }
    if (eff.refill) fx.text(panel.x, panel.y - 64, `+${Math.round(this.oxygen.refill(eff.refill))}% O₂`, '#36E5F5');
    if (eff.safe) this.hazards.enableSafe(eff.safe);
    if (eff.mover) this.platforms.activate(eff.mover);
    if (eff.finale) { this.finale = true; this.audio.setFinale(true); fx.kick(8); this.onEvent('toast', { text: 'Elevator online. Get to the shaft!', warn: true }); }
  }

  /** Take one point of damage. respawn=true also returns the player to the last checkpoint. */
  hurt(kind, respawn = false) {
    const p = this.player;
    if (this.state !== 'play' || (p.invuln > 0 && !respawn)) return;
    p.hp -= 1; this.stats.damage += 1; p.invuln = 1.6;
    this.oxygen.spend(O2.shock);
    this.audio.sfx('hurt'); this.effects.kick(7); this.effects.tint('#FF4057', 0.35);
    this.effects.burst(p.x + p.w / 2, p.y + p.h / 2, 12, { color: kind === 'shock' ? '#EAF7FF' : '#FF4057', speed: 160, life: 0.4 });
    if (p.hp <= 0) { this.oxygen.vent(); this.die('suit'); return; }
    if (respawn) {
      const [sx, sy] = this.objects.spawn;
      p.x = sx - p.w / 2; p.y = sy - p.h; p.vx = 0; p.vy = 0; p.ground = null; p.stun = 0.35;
      this.onEvent('toast', { text: kind === 'crush' ? 'Crushed by a moving wall. Back at the last checkpoint.' : 'You fell. Back at the last checkpoint.', warn: true });
    } else { p.stun = 0.6; p.vx = -p.face * 150; p.vy = -230; p.ground = null; }
  }

  die(cause) {
    if (this.state !== 'play') return;
    this.state = 'dying'; this.stateT = 0; this.cause = cause;
    this.player.dead = true; this.player.deadT = 0;
    this.audio.sfx('gameover'); this.effects.tint('#FF4057', 0.6); this.effects.kick(5);
    this.result = { levelId: this.lv.id, cause, reason: CAUSES[cause], time: this.time, score: liveScore(this.liveStats()), objectives: this.objects.objectivesDone, objectiveTotal: this.objects.objectives.length };
    this.emitHud();
  }

  win() {
    if (this.state !== 'play') return;
    this.state = 'winning'; this.stateT = 0;
    const p = this.player, o = this.objects;
    p.action = 'victory'; p.actionT = 9; p.vx = 0;
    const run = { time: this.time, par: this.lv.par, oxygen: this.oxygen.value, capsules: o.capsulesTaken, objectives: o.objectives.length, damage: this.stats.damage, chargesLeft: o.stationCharges };
    const parts = scoreRun(run);
    this.result = {
      levelId: this.lv.id, time: this.time, oxygen: this.oxygen.value, oxygenUsed: this.oxygen.used, capsules: o.capsulesTaken, capsuleTotal: o.capsuleTotal,
      damage: this.stats.damage, score: parts.total, parts, stars: starsFor(parts.total, this.lv.stars),
    };
    this.audio.sfx('win'); this.effects.tint('#36E5F5', 0.4);
    this.effects.burst(p.x + p.w / 2, p.y, 30, { color: '#36E5F5', speed: 160, life: 1, kind: 'bubble', g: -140 });
    this.emitHud();
  }

  // ---- HUD -------------------------------------------------------------------------------------
  liveStats() { return { objectives: this.objects.objectivesDone, capsules: this.objects.capsulesTaken, damage: this.stats.damage }; }
  prompt() {
    const o = this.objects, t = o.target, key = this.touch ? 'Hand button' : 'E';
    if (!t || this.state !== 'play') return null;
    if (o.blocked) return { text: o.blocked, blocked: true };
    if (t.kind === 'switch') return { text: `${key}: ${t.label.toLowerCase()}` };
    if (t.kind === 'station') return { text: `Hold ${key}: refill oxygen (${t.charges} of ${t.max} left)`, progress: t.progress };
    return { text: `Hold ${key}: ${t.verb.toLowerCase()} ${t.label.toLowerCase()}`, progress: t.progress };
  }
  emitHud() {
    const o = this.objects, ox = this.oxygen, p = this.player, hz = this.status;
    const obj = o.objective, st = ox.state;
    const low = this.lv.countdown && this.countdown <= 20 && this.state === 'play';
    this.onEvent('hud', {
      levelId: this.lv.id, name: this.lv.name, state: this.state,
      objective: obj.text, objectiveIndex: Math.min(o.objectives.length, o.objectivesDone + 1), objectiveTotal: o.objectives.length,
      oxygen: ox.value, o2: st.id, o2Label: st.label, rate: ox.rate, gain: ox.gain > 0,
      time: this.time, score: liveScore(this.liveStats()),
      capsules: o.capsulesTaken, capsuleTotal: o.capsuleTotal,
      cards: o.cards.map((c) => ({ name: c.name, have: c.taken })),
      hp: Math.max(0, p.hp), maxHp: PLAYER.hp,
      countdown: this.lv.countdown ? this.countdown : null, countdownLow: !!low,
      prompt: this.prompt(), inGas: hz.inGas, inSafe: hz.inSafe, submerged: p.submerged, finale: this.finale,
      warning: this.state !== 'play' ? null : hz.inGas ? 'Toxic gas. Oxygen is draining fast.' : p.submerged ? 'Helmet under water. Climb.' : low ? 'This section is about to seal.' : st.id === 'emergency' ? 'Oxygen emergency. Find a refill now.' : st.id === 'critical' ? 'Oxygen critical.' : null,
    });
  }
}

/** Draw a still picture of a level, for the level-select thumbnails. */
function renderPreview(canvas, levelId) {
  const g = new GameEngine(canvas, { levelId });
  g.state = 'play'; g.preview = true;
  g.scale = canvas.width / W;
  g.advance(0.6);
  g.render();
}

// ============================================================================================
// SAVED PROGRESS
// ============================================================================================
// Saved progress and settings. Everything lives in the browser's LocalStorage; if storage is blocked
// (private mode, embedded previews) the game still works and keeps progress in memory for the session.

const KEY = 'oxygen-zero:save:v1';
const DEFAULT_SETTINGS = { music: 0.6, sfx: 0.8, musicOn: true, soundOn: true };

const ACHIEVEMENTS = [
  { id: 'first-breath', name: 'First Breath', text: 'Escape the Breached Lab' },
  { id: 'deep-reserves', name: 'Deep Reserves', text: 'Finish a level with 60% oxygen or more' },
  { id: 'last-gasp', name: 'Last Gasp', text: 'Finish a level with less than 10% oxygen' },
  { id: 'untouched', name: 'Untouched', text: 'Finish a level without taking damage' },
  { id: 'scavenger', name: 'Scavenger', text: 'Collect every capsule and tank in a level' },
  { id: 'textbook', name: 'Textbook Dive', text: 'Earn three stars on a level' },
  { id: 'surfaced', name: 'Surfaced', text: 'Escape the facility' },
  { id: 'legend', name: 'Station Legend', text: 'Earn three stars on all five levels' },
];

const blank = () => ({ version: 1, started: false, unlocked: 1, lastLevel: 1, levels: {}, achievements: [], settings: { ...DEFAULT_SETTINGS } });
let memory = null;

function loadSave() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const d = JSON.parse(raw), unlocked = Math.max(1, Math.min(LEVEL_COUNT, d.unlocked || 1));
      return { ...blank(), ...d, unlocked, lastLevel: Math.max(1, Math.min(unlocked, d.lastLevel || 1)), settings: { ...DEFAULT_SETTINGS, ...(d.settings || {}) } };
    }
  } catch { /* fall through to memory */ }
  return memory || blank();
}

function persist(save) {
  memory = save;
  try { localStorage.setItem(KEY, JSON.stringify(save)); } catch { /* storage unavailable */ }
  return save;
}

/** Erase progress but keep the player's sound settings. */
const resetProgress = (save) => persist({ ...blank(), settings: save.settings });

/** Merge a completed level into the save. Returns the new save and what changed. */
function recordResult(save, r) {
  const prev = save.levels[r.levelId];
  const isBest = !prev || r.score > prev.bestScore;
  const entry = {
    completed: true,
    bestScore: Math.max(prev?.bestScore || 0, r.score),
    bestTime: prev ? Math.min(prev.bestTime, r.time) : r.time,
    bestOxygen: Math.max(prev?.bestOxygen || 0, r.oxygen),
    stars: Math.max(prev?.stars || 0, r.stars),
    capsules: Math.max(prev?.capsules || 0, r.capsules),
    capsuleTotal: r.capsuleTotal,
    plays: (prev?.plays || 0) + 1,
  };
  const levels = { ...save.levels, [r.levelId]: entry };
  const earned = new Set(save.achievements);
  const add = (id, ok) => { if (ok) earned.add(id); };
  add('first-breath', r.levelId === 1);
  add('deep-reserves', r.oxygen >= 60);
  add('last-gasp', r.oxygen < 10);
  add('untouched', r.damage === 0);
  add('scavenger', r.capsules === r.capsuleTotal);
  add('textbook', r.stars === 3);
  add('surfaced', r.levelId === LEVEL_COUNT);
  add('legend', LEVEL_META.every((l) => levels[l.id]?.stars === 3));
  const achievements = ACHIEVEMENTS.map((a) => a.id).filter((id) => earned.has(id));
  const next = persist({
    ...save, started: true, levels, achievements,
    unlocked: Math.max(save.unlocked, Math.min(LEVEL_COUNT, r.levelId + 1)),
    lastLevel: Math.min(LEVEL_COUNT, r.levelId + 1),
  });
  return { save: next, isBest, bestScore: entry.bestScore, newAchievements: achievements.filter((id) => !save.achievements.includes(id)) };
}

function totals(save) {
  const done = LEVEL_META.filter((l) => save.levels[l.id]?.completed);
  return {
    cleared: done.length,
    score: done.reduce((n, l) => n + save.levels[l.id].bestScore, 0),
    time: done.reduce((n, l) => n + save.levels[l.id].bestTime, 0),
    stars: done.reduce((n, l) => n + save.levels[l.id].stars, 0),
    capsules: done.reduce((n, l) => n + save.levels[l.id].capsules, 0),
    capsuleTotal: LEVEL_META.reduce((n, l) => n + l.capsules, 0),
  };
}

// ============================================================================================
// MENU BACKDROP
// ============================================================================================
// Animated backdrop. "menu": the research station on the seabed. "escape": the pod rising to the surface.


function station(c, w, h, t, u) {
  const bx = w * 0.7, by = h * 0.8;
  const win = (x, y, ww, hh, i) => { const on = Math.sin(t * (2 + hash(i) * 7) + i * 9) > -0.75 ? 1 : 0.15; c.fillStyle = i % 4 === 1 ? `rgba(255,184,77,${0.75 * on})` : `rgba(54,229,245,${0.7 * on})`; c.fillRect(x, y, ww, hh); };
  c.fillStyle = '#04090f';
  for (const dx of [-170, -60, 70, 180]) { c.beginPath(); c.moveTo(bx + dx * u - 5 * u, by - 20 * u); c.lineTo(bx + dx * u + 5 * u, by - 20 * u); c.lineTo(bx + dx * u + 12 * u, by + 40 * u); c.lineTo(bx + dx * u - 12 * u, by + 40 * u); c.fill(); }
  const body = c.createLinearGradient(0, by - 150 * u, 0, by);
  body.addColorStop(0, '#1d4a63'); body.addColorStop(1, '#081a27');
  c.fillStyle = body;
  c.beginPath(); c.roundRect(bx - 210 * u, by - 62 * u, 420 * u, 50 * u, 22 * u); c.fill();              // main tube
  c.beginPath(); c.arc(bx - 20 * u, by - 62 * u, 82 * u, Math.PI, 0); c.fill();                           // central dome
  c.beginPath(); c.roundRect(bx + 130 * u, by - 150 * u, 46 * u, 100 * u, 8 * u); c.fill();               // tower
  c.beginPath(); c.arc(bx - 190 * u, by - 46 * u, 40 * u, 0, TAU); c.fill();                              // end sphere
  c.strokeStyle = 'rgba(234,247,255,0.16)'; c.lineWidth = 1.5 * u;
  c.beginPath(); c.arc(bx - 20 * u, by - 62 * u, 82 * u, Math.PI, 0); c.stroke();
  c.beginPath(); c.arc(bx - 20 * u, by - 62 * u, 56 * u, Math.PI, 0); c.stroke();
  for (let i = 0; i < 9; i++) win(bx - 180 * u + i * 42 * u, by - 46 * u, 22 * u, 12 * u, i);
  for (let i = 0; i < 5; i++) win(bx - 70 * u + i * 24 * u, by - 96 * u, 14 * u, 10 * u, i + 20);
  for (let i = 0; i < 3; i++) win(bx + 141 * u, by - 136 * u + i * 26 * u, 24 * u, 10 * u, i + 40);
  c.fillStyle = 'rgba(54,229,245,0.5)'; c.beginPath(); c.arc(bx - 190 * u, by - 46 * u, 16 * u, 0, TAU); c.fill();
  c.strokeStyle = '#081a27'; c.lineWidth = 3 * u; c.beginPath(); c.moveTo(bx + 153 * u, by - 150 * u); c.lineTo(bx + 153 * u, by - 200 * u); c.stroke();
  const blink = Math.sin(t * 3) > 0.2 ? 1 : 0.15;                                                          // beacon
  c.fillStyle = `rgba(255,64,87,${blink})`; c.beginPath(); c.arc(bx + 153 * u, by - 202 * u, 4 * u, 0, TAU); c.fill();
  const bg = c.createRadialGradient(bx + 153 * u, by - 202 * u, 0, bx + 153 * u, by - 202 * u, 60 * u);
  bg.addColorStop(0, `rgba(255,64,87,${0.35 * blink})`); bg.addColorStop(1, 'rgba(255,64,87,0)');
  c.fillStyle = bg; c.fillRect(bx + 93 * u, by - 262 * u, 120 * u, 120 * u);
  for (let k = 0; k < 2; k++) {                                                                             // sonar rings
    const f = ((t + k * 2.75) % 5.5) / 5.5;
    c.strokeStyle = `rgba(54,229,245,${0.35 * (1 - f)})`; c.lineWidth = 1.5 * u; c.beginPath(); c.arc(bx + 153 * u, by - 202 * u, f * 520 * u, 0, TAU); c.stroke();
  }
  for (let i = 0; i < 12; i++) {                                                                            // air escaping a breach
    const f = (t * 0.25 + i / 12) % 1;
    c.strokeStyle = `rgba(234,247,255,${0.5 * (1 - f)})`; c.lineWidth = 1; c.beginPath(); c.arc(bx + 60 * u + Math.sin(i * 3 + t) * 14 * u * f, by - 66 * u - f * 420 * u, (2 + f * 5) * u, 0, TAU); c.stroke();
  }
}

function pod(c, w, h, t, u) {
  const x = w * 0.72 + Math.sin(t * 0.7) * 10 * u, y = h * (0.62 - 0.08 * Math.sin(t * 0.35));
  for (let i = 0; i < 26; i++) {
    const f = (t * 0.5 + i / 26) % 1;
    c.strokeStyle = `rgba(234,247,255,${0.6 * (1 - f)})`; c.lineWidth = 1; c.beginPath(); c.arc(x + Math.sin(i * 2.7) * 22 * u * f, y + 50 * u + f * h * 0.5, (2 + hash(i) * 5) * u, 0, TAU); c.stroke();
  }
  const g = c.createRadialGradient(x, y, 0, x, y, 170 * u); g.addColorStop(0, 'rgba(54,229,245,0.3)'); g.addColorStop(1, 'rgba(54,229,245,0)');
  c.fillStyle = g; c.fillRect(x - 170 * u, y - 170 * u, 340 * u, 340 * u);
  c.fillStyle = '#dbe8f0'; c.beginPath(); c.roundRect(x - 26 * u, y - 52 * u, 52 * u, 104 * u, 26 * u); c.fill();
  c.fillStyle = '#5d7384'; c.fillRect(x - 26 * u, y + 14 * u, 52 * u, 8 * u);
  c.fillStyle = '#0a1a24'; c.beginPath(); c.arc(x, y - 18 * u, 15 * u, 0, TAU); c.fill();
  c.fillStyle = '#36E5F5'; c.beginPath(); c.arc(x, y - 18 * u, 10 * u, 0, TAU); c.fill();
  c.fillStyle = '#FF4057'; c.fillRect(x - 5 * u, y + 30 * u, 10 * u, 5 * u);
}

function paint(c, w, h, t, mode) {
  const u = Math.min(w / 1100, h / 640), escape = mode === 'escape';
  const g = c.createLinearGradient(0, 0, 0, h);
  if (escape) { g.addColorStop(0, '#5fd4ea'); g.addColorStop(0.25, '#16708f'); g.addColorStop(1, '#07111A'); }
  else { g.addColorStop(0, '#0e4057'); g.addColorStop(0.55, '#0B2538'); g.addColorStop(1, '#050c13'); }
  c.fillStyle = g; c.fillRect(0, 0, w, h);
  c.save(); c.globalCompositeOperation = 'lighter';
  for (let i = 0; i < 9; i++) {                                         // light from the surface
    const x = w * (0.08 + i * 0.12) + Math.sin(t * 0.25 + i * 1.7) * 40 * u, a = (escape ? 0.2 : 0.09) * (0.6 + 0.4 * Math.sin(t * 0.5 + i));
    const lg = c.createLinearGradient(x, 0, x - 160 * u, h * 0.9); lg.addColorStop(0, `rgba(120,230,250,${a})`); lg.addColorStop(1, 'rgba(120,230,250,0)');
    c.fillStyle = lg; c.beginPath(); c.moveTo(x, 0); c.lineTo(x + 70 * u, 0); c.lineTo(x - 120 * u, h * 0.9); c.lineTo(x - 260 * u, h * 0.9); c.fill();
  }
  c.restore();
  if (!escape) {
    c.fillStyle = '#071722'; c.beginPath(); c.moveTo(0, h);                // distant ridge
    for (let x = 0; x <= w; x += 40) c.lineTo(x, h * 0.74 - Math.sin(x * 0.006) * 40 * u - hash(Math.floor(x / 40)) * 26 * u);
    c.lineTo(w, h); c.fill();
    station(c, w, h, t, u);
    c.fillStyle = '#03080d'; c.beginPath(); c.moveTo(0, h);                // seabed
    for (let x = 0; x <= w; x += 30) c.lineTo(x, h * 0.86 - Math.sin(x * 0.011 + 2) * 16 * u - hash(Math.floor(x / 30) + 50) * 10 * u);
    c.lineTo(w, h); c.fill();
  } else pod(c, w, h, t, u);
  for (let i = 0; i < 70; i++) {                                         // marine snow and bubbles
    const sp = 6 + hash(i) * 22, x = (hash(i + 100) * w + Math.sin(t * 0.4 + i) * 12) % w, y = h - ((t * sp * (escape ? -3 : 1) + hash(i + 7) * h) % h + h) % h;
    c.fillStyle = `rgba(234,247,255,${0.08 + hash(i + 3) * 0.3})`; c.beginPath(); c.arc(x, y, (0.6 + hash(i + 5) * 1.8) * Math.max(1, u), 0, TAU); c.fill();
  }
}

/** Start the animated backdrop on a canvas. Returns a function that stops it. */
function mountHero(cv, mode) {
  const c = cv.getContext('2d');
  let raf = 0, alive = true;
  const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const size = () => { const d = Math.min(1.5, window.devicePixelRatio || 1); cv.width = Math.max(1, cv.clientWidth * d); cv.height = Math.max(1, cv.clientHeight * d); if (still) paint(c, cv.width, cv.height, 2, mode); };
  const loop = (now) => { if (!alive) return; paint(c, cv.width, cv.height, now / 1000, mode); raf = requestAnimationFrame(loop); };
  const ro = new ResizeObserver(size); ro.observe(cv); size();
  if (!still) raf = requestAnimationFrame(loop);
  return () => { alive = false; cancelAnimationFrame(raf); ro.disconnect(); };
}

// ============================================================================================
// ICONS (SVG path data)
// ============================================================================================
const ICONS = {
  play: 'M8 5v14l11-7z',
  pause: 'M7 5h4v14H7zM13 5h4v14h-4z',
  sound: 'M4 9v6h4l5 4V5L8 9H4zm11.5 3a4 4 0 0 0-2-3.4v6.8a4 4 0 0 0 2-3.4zm-2-8v2.1a6.5 6.5 0 0 1 0 11.8V20a8.5 8.5 0 0 0 0-16z',
  mute: 'M4 9v6h4l5 4V5L8 9H4zm17 .4L19.6 8 17.5 10.1 15.4 8 14 9.4l2.1 2.1L14 13.6l1.4 1.4 2.1-2.1 2.1 2.1 1.4-1.4-2.1-2.1z',
  gear: 'M19.4 13a7.6 7.6 0 0 0 0-2l2-1.6-2-3.4-2.4 1a7.4 7.4 0 0 0-1.7-1L15 3.5h-4l-.4 2.5a7.4 7.4 0 0 0-1.7 1l-2.4-1-2 3.4 2 1.6a7.6 7.6 0 0 0 0 2l-2 1.6 2 3.4 2.4-1a7.4 7.4 0 0 0 1.7 1l.4 2.5h4l.4-2.5a7.4 7.4 0 0 0 1.7-1l2.4 1 2-3.4zM13 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z',
  lock: 'M17 9h-1V7a4 4 0 0 0-8 0v2H7a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2zm-7-2a2 2 0 0 1 4 0v2h-4z',
  check: 'M9.5 16.6 5.4 12.5 4 13.9l5.5 5.5L20 8.9l-1.4-1.4z',
  back: 'M20 11H7.8l4.6-4.6L11 5l-7 7 7 7 1.4-1.4L7.8 13H20z',
  left: 'M15 5 7 12l8 7z',
  right: 'M9 5l8 7-8 7z',
  jump: 'M12 4l7 8h-4v8H9v-8H5z',
  hand: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zm0 2a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13zm0 3.5a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  run: 'M13.5 5.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM9.9 19.4l1-4.4 2.1 2v6h2v-7.5l-2.1-2 .6-3a7.3 7.3 0 0 0 5.5 2.5v-2a5.3 5.3 0 0 1-4.5-2.5l-1-1.6a2 2 0 0 0-2.5-.8L5 8.3V13h2V9.6l1.8-.7-1.6 8.1-4.9-1-.4 2z',
  star: 'M12 2.5l2.9 6.2 6.6.8-4.9 4.6 1.3 6.6L12 17.4l-5.9 3.3 1.3-6.6L2.5 9.5l6.6-.8z',
  heart: 'M12 20.5l-1.3-1.2C5.5 14.6 3 12.3 3 9.2A4.7 4.7 0 0 1 7.7 4.5c1.6 0 3.2.8 4.3 2 1.1-1.2 2.7-2 4.3-2A4.7 4.7 0 0 1 21 9.2c0 3.1-2.5 5.4-7.7 10.1z',
  capsule: 'M12 2.5a5 5 0 0 0-5 5v9a5 5 0 0 0 10 0v-9a5 5 0 0 0-5-5zm-3 5a3 3 0 0 1 6 0V11H9z',
  card: 'M4 6h16a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 20 18H4a1.5 1.5 0 0 1-1.5-1.5v-9A1.5 1.5 0 0 1 4 6zm1 3v2h14V9zm1 4.5V15h5v-1.5z',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zm0 2a7 7 0 1 1 0 14 7 7 0 0 1 0-14zm-1 2.5v5.4l4 2.4 1-1.7-3-1.8V7.5z',
  trophy: 'M7 4h10v2h3v3a4 4 0 0 1-3.2 3.9A5 5 0 0 1 13 15.9V18h3v2H8v-2h3v-2.1A5 5 0 0 1 7.2 12.9 4 4 0 0 1 4 9V6h3zm0 4H6v1a2 2 0 0 0 1 1.7zm10 0v2.7A2 2 0 0 0 18 9V8z',
  full: 'M5 5h5v2H7v3H5zm9 0h5v5h-2V7h-3zM5 14h2v3h3v2H5zm12 0h2v5h-5v-2h3z',
  restart: 'M12 5V2L7.5 6 12 10V7a5 5 0 1 1-5 5H5a7 7 0 1 0 7-7z',
};

// ============================================================================================
// INTERFACE: menus, pages, HUD, pause / victory / game-over screens, touch controls.
// Plain DOM, no framework. Screens are built from HTML strings; clicks are handled by one
// delegated listener that looks up the button's data-act in the ACTIONS table.
// ============================================================================================
const root = document.getElementById('app');
const audio = new AudioManager();
const app = { save: loadSave(), screen: 'home', levelId: 1, engine: null, hero: null, overlay: null, result: null, pauseView: 'menu' };

const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
const icon = (name) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[name]}"/></svg>`;
const isTouch = () => window.matchMedia?.('(pointer: coarse)').matches || 'ontouchstart' in window;

/** Buttons. variant: cyan (main), red (restart / emergency), glass (navigation), amber (critical), green (done), icon (round). */
function button({ act, text = '', variant = 'glass', size, icon: ic, sub, label, disabled, arg, focus }) {
  const cls = `btn btn--${variant}${size ? ` btn--${size}` : ''}${sub ? ' btn--sub' : ''}`;
  const body = text ? `<span class="btn__text"><span>${esc(text)}</span>${sub ? `<small>${esc(sub)}</small>` : ''}</span>` : '';
  return `<button type="button" class="${cls}" data-act="${act}"${arg !== undefined ? ` data-arg="${esc(arg)}"` : ''}${label ? ` aria-label="${esc(label)}"` : ''}${variant === 'icon' && label ? ` title="${esc(label)}"` : ''}${disabled ? ' disabled' : ''}${focus ? ' data-focus' : ''}>${ic ? icon(ic) : ''}${body}</button>`;
}
const stars = (count, size) => `<span class="stars${size ? ` stars--${size}` : ''}" aria-label="${count} of 3 stars">${[1, 2, 3].map((n) => `<i class="${n <= count ? 'is-on' : ''}" style="animation-delay:${0.25 + n * 0.28}s">${icon('star')}</i>`).join('')}</span>`;
const page = (title, body, wide) => `<section class="page${wide ? ' page--wide' : ''}"><header class="page__head">${button({ act: 'go', arg: 'home', variant: 'icon', icon: 'back', label: 'Back to the main menu' })}<h1>${title}</h1></header>${body}</section>`;

// ---- saved progress and settings ---------------------------------------------------------------
function update(next) { app.save = next; persist(next); }
function changeSettings(patch) { update({ ...app.save, settings: { ...app.save.settings, ...patch } }); audio.apply(app.save.settings); }
const anySound = () => app.save.settings.soundOn || app.save.settings.musicOn;

// ---- menu pages ----------------------------------------------------------------------------------
function homeHtml() {
  const s = app.save, t = totals(s), resume = Math.min(s.lastLevel || 1, s.unlocked), next = LEVEL_META[resume - 1];
  const canContinue = s.started || t.cleared > 0;
  return `<section class="home">
    <div class="home__top">${soundButton()}</div>
    <div class="home__main">
      <h1 class="logo" aria-label="Oxygen Zero"><span class="logo__full">OXYGEN</span><span class="logo__empty">ZERO</span></h1>
      <p class="tagline">Every Breath Is a Countdown.</p>
      <nav class="mainmenu" aria-label="Main menu">
        ${button({ act: 'play', arg: 1, text: 'Start Survival', variant: 'cyan', size: 'lg', icon: 'play' })}
        ${button({ act: 'play', arg: resume, text: 'Continue Mission', variant: canContinue ? 'green' : 'glass', size: 'lg', disabled: !canContinue,
          sub: canContinue ? `Level 0${next.id}, ${next.name}. ${t.cleared} of ${LEVEL_COUNT} sections escaped.` : 'No mission in progress yet' })}
        <div class="mainmenu__grid">
          ${button({ act: 'go', arg: 'levels', text: 'Select Level' })}${button({ act: 'go', arg: 'howto', text: 'How to Play' })}
          ${button({ act: 'go', arg: 'records', text: 'Survival Records' })}${button({ act: 'go', arg: 'settings', text: 'Settings' })}
        </div>
      </nav>
    </div>
  </section>`;
}
const soundButton = () => button({ act: 'sound', variant: 'icon', icon: anySound() ? 'sound' : 'mute', label: anySound() ? 'Mute all sound' : 'Turn sound on' });

function levelsHtml() {
  const cards = LEVEL_META.map((l) => {
    const rec = app.save.levels[l.id], locked = l.id > app.save.unlocked;
    return `<li class="card${locked ? ' is-locked' : ''}${rec?.completed ? ' is-done' : ''}">
      <div class="card__art"><canvas class="card__thumb" width="480" height="270" data-thumb="${l.id}" aria-hidden="true"></canvas><span class="card__num">0${l.id}</span>
        ${locked ? `<span class="card__lock">${icon('lock')}</span>` : ''}${rec?.completed ? `<span class="card__done">${icon('check')}Escaped</span>` : ''}</div>
      <div class="card__body">
        <p class="card__diff">${l.difficulty}</p><h2>${l.name}</h2>
        <p class="card__blurb">${locked ? `Escape level 0${l.id - 1} to unlock this section.` : l.blurb}</p>
        <div class="card__stats">${stars(rec?.stars || 0)}<span><small>Best score</small><b>${rec ? rec.bestScore.toLocaleString() : 'None yet'}</b></span></div>
        ${button({ act: 'play', arg: l.id, variant: locked ? 'glass' : rec?.completed ? 'green' : 'cyan', disabled: locked, icon: locked ? 'lock' : 'play',
          label: locked ? `Level ${l.id} is locked` : `Play level ${l.id}, ${l.name}`, text: locked ? 'Locked' : rec?.completed ? 'Play again' : 'Play' })}
      </div></li>`;
  }).join('');
  return page('Select level', `<ul class="levels">${cards}</ul>`, true);
}

const CONTROLS = [['Move left', 'A or Left arrow'], ['Move right', 'D or Right arrow'], ['Jump', 'Space'], ['Run', 'Hold Shift'], ['Interact', 'E (hold at stations and panels)'], ['Pause', 'Esc'], ['Restart level', 'R']];

function howtoHtml() {
  const base = O2.idle, top = base + O2.gas;
  const keys = [['A', 'Left', 'Move left'], ['D', 'Right', 'Move right'], ['Space', '', 'Jump'], ['Shift', '', 'Run (hold)'], ['E', '', 'Interact'], ['Esc', '', 'Pause'], ['R', '', 'Restart level']];
  const drain = [['Standing still', base, 'stable'], ['Walking', base + O2.walk, 'stable'], ['Working on machinery', base + O2.interact, 'caution'], ['Running', base + O2.run, 'caution'], ['Helmet under water', base + O2.submerged, 'critical'], ['Inside toxic gas', top, 'emergency']];
  const hazards = [
    ['Toxic gas', 'Green clouds drain oxygen very fast. Wait for vents that pulse, or switch the gas off at a ventilation control.'],
    ['Electrical arcs', 'Broken contacts spark on a rhythm. A hit costs one health, stuns you and wastes oxygen.'],
    ['Rising water', 'Wading slows you down. With your helmet under water, oxygen drains much faster. Sparking water shocks.'],
    ['Falling debris', 'An amber marker and falling dust show where metal is about to land.'],
    ['Moving walls', 'Gates and crushers open and close on a cycle. Being caught under one costs health and sends you back to the last checkpoint.'],
    ['Collapsing plates', 'Cracked amber-edged floor plates fall half a second after you step on them.'],
  ];
  return page('How to play', `<div class="howto">
    <section><h2>Controls</h2>
      <dl class="keys keys--caps">${keys.map(([a, b, what]) => `<div><dt><kbd>${a}</kbd>${b ? `<span>or</span><kbd>${b}</kbd>` : ''}</dt><dd>${what}</dd></div>`).join('')}</dl>
      <p class="note">On a phone or tablet, use the on-screen buttons. Hold the interact button at stations and panels.</p></section>
    <section><h2>Oxygen consumption</h2>
      <p>Your suit starts each level with a set amount of oxygen and loses it every second. What you do decides how fast.</p>
      <ul class="drain">${drain.map(([label, rate, tone]) => `<li class="drain--${tone}"><span>${label}</span><i><b style="width:${Math.min(100, (rate / top) * 100)}%"></b></i><em>${rate.toFixed(1)}% per second</em></li>`).join('')}</ul>
      <p class="note">Later levels drain a little faster. Inside a safe breathing zone the drain drops to under a third.</p>
      <ul class="states"><li class="st st--stable"><b>100 to 70%</b>Stable</li><li class="st st--caution"><b>69 to 40%</b>Caution</li><li class="st st--critical"><b>39 to 20%</b>Critical</li><li class="st st--emergency"><b>19 to 1%</b>Emergency</li><li class="st st--zero"><b>0%</b>Oxygen zero</li></ul></section>
    <section><h2>Refilling</h2><ul class="plain">
      <li><b>Oxygen capsules</b> restore ${O2.capsule}% when you touch them.</li><li><b>Oxygen tanks</b> restore ${O2.tank}%.</li>
      <li><b>Oxygen stations</b> restore a large amount when you hold interact, but each has only one or two charges. Unused charges earn points.</li>
      <li><b>Safe breathing zones</b> sit under leaking oxygen pipes, marked "Safe air". Rest there to plan your next move.</li></ul></section>
    <section><h2>Hazards</h2><ul class="plain">${hazards.map(([n, d]) => `<li><b>${n}.</b> ${d}</li>`).join('')}</ul></section>
    <section><h2>Objectives</h2><p>The HUD always shows your current objective. Collect access cards, throw emergency switches, and hold interact at control panels to activate or repair them. Some doors stay open only for a few seconds after their switch is thrown. When every objective is done, the exit opens.</p></section>
    <section><h2>Winning and losing</h2>
      <p>You win a level by reaching the open exit. Escape all five to leave the facility. You lose when oxygen reaches zero. Losing all three health points breaches the suit and vents your oxygen, and in timed sections the countdown reaching zero seals you in.</p>
      <p>Your score rewards oxygen left in the tank, speed, capsules collected, avoiding damage and unused refill charges. Each level awards up to three stars.</p></section>
  </div>`, true);
}

function recordsHtml() {
  const s = app.save, t = totals(s);
  const rows = LEVEL_META.map((l) => {
    const r = s.levels[l.id];
    return `<tr class="${r ? '' : 'is-empty'}"><th>0${l.id} ${l.name}</th><td>${stars(r?.stars || 0)}</td><td>${r ? r.bestScore.toLocaleString() : 'Not escaped'}</td><td>${r ? fmtTime(r.bestTime) : '-'}</td><td>${r ? `${Math.round(r.bestOxygen)}%` : '-'}</td><td>${r ? `${r.capsules} of ${r.capsuleTotal}` : `0 of ${l.capsules}`}</td></tr>`;
  }).join('');
  const ach = ACHIEVEMENTS.map((a) => { const has = s.achievements.includes(a.id); return `<li class="${has ? 'is-won' : ''}">${icon(has ? 'trophy' : 'lock')}<div><strong>${a.name}</strong><span>${a.text}</span></div></li>`; }).join('');
  return page('Survival records', `
    <div class="summary"><div><span>Sections escaped</span><strong>${t.cleared} of ${LEVEL_COUNT}</strong></div><div><span>Total best score</span><strong>${t.score.toLocaleString()}</strong></div><div><span>Stars</span><strong>${t.stars} of ${LEVEL_COUNT * 3}</strong></div><div><span>Collectibles</span><strong>${t.capsules} of ${t.capsuleTotal}</strong></div></div>
    <div class="tablewrap"><table class="records"><thead><tr><th>Level</th><th>Rating</th><th>Best score</th><th>Best time</th><th>Most oxygen left</th><th>Collected</th></tr></thead><tbody>${rows}</tbody></table></div>
    <h2 class="page__h">Achievements</h2><ul class="achievements">${ach}</ul><p class="note">Records are saved in this browser on this device.</p>`, true);
}

/** The settings controls, shared by the Settings page and the pause menu. */
function settingsHtml(withReset) {
  const s = app.save.settings;
  const slider = (key, label, off) => `<label class="field${off ? ' is-off' : ''}"><span class="field__label">${label}</span><input type="range" min="0" max="100" step="5" value="${Math.round(s[key] * 100)}" data-setting="${key}" style="--fill:${s[key] * 100}%"${off ? ' disabled' : ''}><output>${Math.round(s[key] * 100)}</output></label>`;
  const toggle = (key, label) => `<div class="field"><span class="field__label">${label}</span><button type="button" role="switch" aria-checked="${s[key]}" aria-label="${label}" class="toggle${s[key] ? ' is-on' : ''}" data-act="toggle" data-arg="${key}"><i></i></button><output>${s[key] ? 'On' : 'Off'}</output></div>`;
  return `<div class="settings">
    <fieldset><legend>Sound</legend>${toggle('musicOn', 'Music')}${slider('music', 'Background music volume', !s.musicOn)}${toggle('soundOn', 'Sound effects')}${slider('sfx', 'Sound effects volume', !s.soundOn)}</fieldset>
    <fieldset><legend>Display</legend><div class="field"><span class="field__label">Fullscreen</span>${button({ act: 'fullscreen', icon: 'full', text: document.fullscreenElement ? 'Leave fullscreen' : 'Go fullscreen' })}</div></fieldset>
    <fieldset><legend>Controls</legend><dl class="keys">${CONTROLS.map(([a, k]) => `<div><dt>${a}</dt><dd>${k}</dd></div>`).join('')}</dl><p class="note">On a phone or tablet, on-screen buttons appear for moving, jumping, running and interacting.</p></fieldset>
    ${withReset ? `<fieldset><legend>Progress</legend><div class="field"><span class="field__label">Erase unlocked levels, scores and achievements</span>${button({ act: 'askReset', variant: 'amber', icon: 'restart', text: 'Reset progress' })}</div></fieldset>` : ''}
  </div>`;
}
const confirmResetHtml = () => `<div class="overlay overlay--top" role="alertdialog" aria-modal="true" aria-labelledby="reset-title"><div class="dialog">
  <h2 id="reset-title">Erase all progress?</h2><p>Unlocked levels, best scores, stars and achievements will be deleted from this browser. Your sound settings stay. This cannot be undone.</p>
  <div class="row">${button({ act: 'doReset', variant: 'red', text: 'Erase progress' })}${button({ act: 'cancelReset', text: 'Keep progress', focus: true })}</div></div></div>`;

// ---- screen switching ---------------------------------------------------------------------------
const PAGES = { home: homeHtml, levels: levelsHtml, howto: howtoHtml, records: recordsHtml, settings: () => page('Settings', settingsHtml(true)) };

function render() {
  if (app.engine) { app.engine.destroy(); app.engine = null; }
  if (app.hero) { app.hero(); app.hero = null; }
  app.overlay = null;
  if (app.screen === 'game') { mountGame(); return; }
  audio.setPaused(false); audio.setVitals(false); audio.setScene('menu');
  root.innerHTML = `<main class="menu menu--${app.screen}"><canvas class="hero" aria-hidden="true"></canvas><div class="menu__shade"></div><div class="menu__content">${PAGES[app.screen]()}</div></main>`;
  app.hero = mountHero(root.querySelector('.hero'), 'menu');
  paintThumbs();
}
/** Re-draw only the page content (after a settings change, for example) without restarting the backdrop. */
function refreshPage() { const c = root.querySelector('.menu__content'); if (c) { c.innerHTML = PAGES[app.screen](); paintThumbs(); } }
function paintThumbs() {
  const paint = () => root.querySelectorAll('[data-thumb]').forEach((cv) => { try { renderPreview(cv, Number(cv.dataset.thumb)); } catch { /* thumbnails are decorative */ } });
  paint();
  if (document.fonts?.ready) document.fonts.ready.then(paint);
}
function go(screen) { app.screen = screen; render(); }
function play(id) {
  const lvl = Math.max(1, Math.min(Number(id), app.save.unlocked));
  update({ ...app.save, started: true, lastLevel: lvl });         // remember the latest played level
  app.levelId = lvl; app.screen = 'game'; render();
}

// ---- the play screen -------------------------------------------------------------------------------
function mountGame() {
  const meta = LEVEL_META[app.levelId - 1], touch = isTouch();
  root.innerHTML = `<div class="stage stage--stable${touch ? ' stage--touch' : ''}">
    <header class="hud">
      <div class="hud__id"><span class="hud__level">Level 0${meta.id}</span><span class="hud__name">${meta.name}</span><p class="hud__objective"><b data-h="objN"></b><span data-h="obj"></span></p></div>
      <div class="o2 o2--stable" role="meter" aria-label="Oxygen" aria-valuemin="0" aria-valuemax="100" data-h="o2">
        <div class="o2__read"><span class="o2__num"><span data-h="pct">100</span><small>%</small></span><span class="o2__meta"><b>Oxygen</b><em data-h="state">Stable</em></span></div>
        <div class="o2__track"><div class="o2__fill" data-h="fill" style="width:100%"><i></i></div><span class="o2__mark" style="left:20%"></span><span class="o2__mark" style="left:40%"></span><span class="o2__mark" style="left:70%"></span></div>
        <span class="o2__rate" data-h="rate"></span>
      </div>
      <div class="hud__side"><div class="hud__stats">
        <span class="chip chip--count" data-h="countChip" title="Time until this section seals" hidden>${icon('clock')}<b data-h="count"></b><small>to seal</small></span>
        <span class="chip" title="Survival time"><small>Time</small><b data-h="time">0:00</b></span>
        <span class="chip" title="Score"><small>Score</small><b data-h="score">0</b></span>
        <span class="chip" title="Oxygen capsules and tanks collected">${icon('capsule')}<b data-h="caps">0</b><small data-h="capsOf"></small></span>
        <span class="chip chip--card" data-h="cardChip" hidden>${icon('card')}<b data-h="cards">0</b><small data-h="cardsOf"></small></span>
        <span class="chip chip--hp" title="Suit integrity" data-h="hp"></span>
      </div><div class="hud__buttons">${button({ act: 'pause', variant: 'icon', icon: 'pause', label: 'Pause' })}<span data-h="soundBtn">${soundButton()}</span></div></div>
    </header>
    <div class="stage__view"><div class="stage__frame">
      <canvas class="stage__canvas" aria-label="Level ${meta.id}, ${meta.name}. Game canvas"></canvas><div class="edge" aria-hidden="true"></div>
      <div class="warning" role="status" data-h="warning" hidden></div><div class="toasts" aria-live="polite" data-h="toasts"></div>
      <div class="prompt" data-h="prompt" hidden><span data-h="promptText"></span><i data-h="promptBar"><b></b></i></div>
    </div></div>
    ${touch ? `<p class="rotate">Turn your phone sideways for a bigger view.</p>
    <div class="touch" data-h="touch"><div class="touch__pad"><button type="button" class="pad" aria-label="Move left" data-hold="left">${icon('left')}</button><button type="button" class="pad" aria-label="Move right" data-hold="right">${icon('right')}</button></div>
      <div class="touch__pad touch__pad--right"><button type="button" class="pad pad--sm" aria-label="Run" aria-pressed="false" data-run>${icon('run')}</button><button type="button" class="pad pad--sm" aria-label="Interact" data-hold="interact">${icon('hand')}</button><button type="button" class="pad pad--lg" aria-label="Jump" data-hold="jump">${icon('jump')}</button></div></div>` : ''}
    <div data-h="overlay"></div>
  </div>`;
  const stage = root.firstElementChild, h = {};
  stage.querySelectorAll('[data-h]').forEach((n) => { h[n.dataset.h] = n; });
  const canvas = stage.querySelector('canvas');

  const showToast = (t) => {
    const node = document.createElement('div');
    node.className = `toast${t.good ? ' toast--good' : ''}${t.warn ? ' toast--warn' : ''}`; node.textContent = t.text;
    h.toasts.append(node);
    while (h.toasts.children.length > 3) h.toasts.firstChild.remove();
    setTimeout(() => node.remove(), t.tip ? 4200 : 2800);
  };
  const updateHud = (d) => {
    stage.className = `stage stage--${d.o2}${touch ? ' stage--touch' : ''}${d.finale ? ' stage--finale' : ''}`;
    h.objN.textContent = `Objective ${d.objectiveIndex} of ${d.objectiveTotal}`; h.obj.textContent = d.objective;
    const pct = Math.max(0, Math.min(100, d.oxygen));
    h.o2.className = `o2 o2--${d.o2}${d.gain ? ' o2--gain' : ''}`; h.o2.setAttribute('aria-valuenow', Math.round(pct));
    h.pct.textContent = Math.ceil(pct); h.state.textContent = d.inSafe ? 'Safe air' : d.o2Label; h.fill.style.width = `${pct}%`;
    h.rate.textContent = d.rate > 0.05 ? `−${d.rate.toFixed(1)}% per second` : 'Holding';
    h.countChip.hidden = d.countdown === null;
    if (d.countdown !== null) { h.count.textContent = fmtTime(Math.ceil(d.countdown)); h.countChip.classList.toggle('is-low', d.countdownLow); }
    h.time.textContent = fmtTime(d.time); h.score.textContent = d.score.toLocaleString();
    h.caps.textContent = d.capsules; h.capsOf.textContent = `of ${d.capsuleTotal}`;
    h.cardChip.hidden = !d.cards.length;
    if (d.cards.length) { const have = d.cards.filter((c) => c.have).length; h.cards.textContent = have; h.cardsOf.textContent = `of ${d.cards.length}`; h.cardChip.classList.toggle('is-have', have === d.cards.length); h.cardChip.title = d.cards.map((c) => `${c.name}: ${c.have ? 'collected' : 'not found'}`).join(', '); }
    const hp = Array.from({ length: d.maxHp }, (_, i) => `<i class="${i < d.hp ? 'is-on' : ''}">${icon('heart')}</i>`).join('');
    if (h.hp.dataset.v !== String(d.hp)) { h.hp.dataset.v = d.hp; h.hp.innerHTML = hp; h.hp.setAttribute('aria-label', `Health ${d.hp} of ${d.maxHp}`); }
    const warn = d.warning && !app.overlay;
    h.warning.hidden = !warn;
    if (warn) { h.warning.textContent = d.warning; h.warning.className = `warning warning--${d.inGas ? 'gas' : d.o2}`; }
    const pr = d.prompt && !app.overlay ? d.prompt : null;
    h.prompt.hidden = !pr;
    if (pr) { h.promptText.textContent = pr.text; h.prompt.className = `prompt${pr.blocked ? ' prompt--blocked' : ''}`; h.promptBar.hidden = !(pr.progress > 0); h.promptBar.firstChild.style.width = `${(pr.progress || 0) * 100}%`; }
    if (h.touch) h.touch.hidden = !!app.overlay;
  };

  const engine = app.engine = new GameEngine(canvas, {
    levelId: app.levelId, audio, touch,
    onEvent: (type, data) => {
      if (type === 'hud') updateHud(data);
      else if (type === 'toast') showToast(data);
      else if (type === 'complete') {
        const out = recordResult(app.save, data);
        app.save = out.save; app.result = { ...data, isBest: out.isBest, bestScore: out.bestScore, newAchievements: out.newAchievements };
        setOverlay('win');
        if (data.levelId === LEVEL_COUNT) audio.setScene('win');
        for (let i = 0; i < data.stars; i++) setTimeout(() => audio.sfx('star'), 550 + i * 280);
      } else if (type === 'gameover') { app.result = data; setOverlay('over'); }
    },
  });
  try { if (localStorage.getItem('oxygen-zero:debug')) window.__oxygen = engine; } catch { /* storage blocked */ }
  engine.input.onPause = () => ACTIONS.pause();
  engine.input.onRestart = () => { if (app.overlay !== 'win') ACTIONS.restart(); };
  engine.input.onFirst = () => audio.unlock();
  const ro = new ResizeObserver(() => engine.resize()); ro.observe(canvas);
  const destroy = engine.destroy.bind(engine);
  engine.destroy = () => { ro.disconnect(); destroy(); audio.setPaused(false); };

  // Touch buttons hold an action while pressed; Run is a switch.
  stage.querySelectorAll('[data-hold]').forEach((b) => {
    const set = (on) => (e) => { e.preventDefault(); if (on) { b.setPointerCapture?.(e.pointerId); audio.unlock(); } engine.input.setVirtual(b.dataset.hold, on); b.classList.toggle('is-down', on); };
    b.addEventListener('pointerdown', set(true)); b.addEventListener('pointerup', set(false)); b.addEventListener('pointercancel', set(false)); b.addEventListener('contextmenu', (e) => e.preventDefault());
  });
  const runBtn = stage.querySelector('[data-run]');
  runBtn?.addEventListener('pointerdown', (e) => { e.preventDefault(); const on = runBtn.getAttribute('aria-pressed') !== 'true'; runBtn.setAttribute('aria-pressed', on); runBtn.classList.toggle('is-latched', on); engine.input.setVirtual('run', on); });

  audio.setPaused(false); audio.setScene(`l${app.levelId}`); audio.sfx('intro');
  engine.resize(); engine.start();
}

/** Show or clear the pause, victory or game-over screen. */
function setOverlay(kind) {
  app.overlay = kind;
  const host = root.querySelector('[data-h="overlay"]');
  if (!host) return;
  const meta = LEVEL_META[app.levelId - 1], r = app.result;
  if (!kind) host.innerHTML = '';
  else if (kind === 'pause') {
    host.innerHTML = app.pauseView === 'settings'
      ? `<div class="overlay" role="dialog" aria-modal="true" aria-label="Settings"><div class="dialog dialog--wide"><h2>Settings</h2>${settingsHtml(false)}<div class="row">${button({ act: 'pauseView', arg: 'menu', variant: 'cyan', icon: 'back', text: 'Back to pause menu' })}</div></div></div>`
      : `<div class="overlay" role="dialog" aria-modal="true" aria-label="Paused"><div class="dialog"><h2>Paused</h2><p class="dialog__sub">Level 0${meta.id}, ${meta.name}. Your oxygen is not draining.</p>
          <div class="stack">${button({ act: 'resume', variant: 'cyan', icon: 'play', text: 'Resume', focus: true })}${button({ act: 'restart', variant: 'red', icon: 'restart', text: 'Restart Level' })}${button({ act: 'pauseView', arg: 'settings', icon: 'gear', text: 'Settings' })}${button({ act: 'go', arg: 'home', text: 'Main Menu' })}</div></div></div>`;
  } else if (kind === 'win') {
    const final = r.levelId === LEVEL_COUNT, t = totals(app.save);
    const parts = [['objectives', 'Objectives'], ['collectibles', 'Capsules and tanks'], ['oxygen', 'Oxygen conserved'], ['time', 'Pace'], ['safety', 'Damage avoided'], ['efficiency', 'Unused refill charges']];
    const names = (r.newAchievements || []).map((id) => ACHIEVEMENTS.find((a) => a.id === id)?.name || id);
    host.innerHTML = `<div class="overlay overlay--win${final ? ' overlay--final' : ''}" role="dialog" aria-modal="true" aria-label="${final ? 'You escaped' : 'Level completed'}">${final ? '<canvas class="hero" aria-hidden="true"></canvas>' : ''}
      <div class="dialog dialog--wide dialog--win">${final ? '<p class="final__kicker">The escape pod breaks the surface</p>' : ''}
        <h2 class="win__title">${final ? 'You escaped' : 'Level completed'}</h2><p class="dialog__sub">${final ? `Level 05 completed: ${meta.name}` : `Level 0${r.levelId}: ${meta.name}`}</p>${stars(r.stars, 'lg')}
        <dl class="stats"><div><dt>Score</dt><dd>${r.score.toLocaleString()}${r.isBest ? '<em>New best</em>' : ''}</dd></div><div><dt>Time taken</dt><dd>${fmtTime(r.time)}</dd></div><div><dt>Oxygen remaining</dt><dd>${Math.round(r.oxygen)}%</dd></div><div><dt>Collected</dt><dd>${r.capsules} of ${r.capsuleTotal}</dd></div></dl>
        <ul class="parts">${parts.map(([k, label]) => `<li><span>${label}</span><b>${r.parts[k].toLocaleString()}</b></li>`).join('')}<li class="parts__best"><span>Best score</span><b>${r.bestScore.toLocaleString()}</b></li></ul>
        ${final ? `<p class="final__total">Whole facility: ${t.score.toLocaleString()} points, ${t.stars} of 15 stars, ${fmtTime(t.time)} total.</p>` : ''}
        ${names.length ? `<p class="unlocks">Achievement unlocked: ${names.join(', ')}</p>` : ''}
        <div class="row">${final ? button({ act: 'go', arg: 'records', variant: 'cyan', text: 'Survival Records', focus: true }) : button({ act: 'play', arg: r.levelId + 1, variant: 'cyan', icon: 'play', text: 'Next Level', focus: true })}${button({ act: 'restart', icon: 'restart', text: 'Replay Level' })}${button({ act: 'go', arg: 'home', text: 'Main Menu' })}</div>
      </div></div>`;
    if (final) { app.hero?.(); app.hero = mountHero(host.querySelector('.hero'), 'escape'); }
  } else {
    host.innerHTML = `<div class="overlay overlay--over" role="dialog" aria-modal="true" aria-label="Oxygen zero"><div class="dialog dialog--over">
      <svg class="flatline" viewBox="0 0 300 40" aria-hidden="true"><path d="M0 20h70l8-14 10 28 9-22 7 8h196"/></svg><h2 class="over__title">Oxygen zero</h2>
      <p class="dialog__sub">${r.reason} ${meta.name}, objective ${Math.min(r.objectiveTotal, r.objectives + 1)} of ${r.objectiveTotal}.</p>
      <dl class="stats stats--two"><div><dt>Survival time</dt><dd>${fmtTime(r.time)}</dd></div><div><dt>Final score</dt><dd>${r.score.toLocaleString()}</dd></div></dl>
      <div class="row">${button({ act: 'restart', variant: 'red', icon: 'restart', text: 'Retry Level', focus: true })}${button({ act: 'go', arg: 'home', text: 'Main Menu' })}</div></div></div>`;
  }
  host.querySelector('[data-focus]')?.focus();
  const touchPad = root.querySelector('[data-h="touch"]'); if (touchPad) touchPad.hidden = !!kind;
}

// ---- what every button does ----------------------------------------------------------------------
const ACTIONS = {
  go: (screen) => go(screen),
  play: (id) => play(id),
  sound: () => { const on = !anySound(); changeSettings({ soundOn: on, musicOn: on }); const slot = root.querySelector('[data-h="soundBtn"]'); if (slot) slot.innerHTML = soundButton(); else refreshPage(); },
  toggle: (key) => { changeSettings({ [key]: !app.save.settings[key] }); refreshSettings(); },
  fullscreen: async () => { try { if (document.fullscreenElement) await document.exitFullscreen(); else await document.documentElement.requestFullscreen(); } catch { /* not available in this frame */ } refreshSettings(); },
  askReset: () => document.body.insertAdjacentHTML('beforeend', confirmResetHtml()) || document.querySelector('.overlay--top [data-focus]')?.focus(),
  cancelReset: () => document.querySelector('.overlay--top')?.remove(),
  doReset: () => { update(resetProgress(app.save)); document.querySelector('.overlay--top')?.remove(); refreshPage(); },
  pause: () => {
    const e = app.engine; if (!e) return;
    if (app.overlay === null && (e.state === 'play' || e.state === 'intro')) { e.setPaused(true); app.pauseView = 'menu'; setOverlay('pause'); }
    else if (app.overlay === 'pause') { if (app.pauseView === 'settings') { app.pauseView = 'menu'; setOverlay('pause'); } else ACTIONS.resume(); }
  },
  resume: () => { app.engine?.setPaused(false); setOverlay(null); },
  pauseView: (view) => { app.pauseView = view; setOverlay('pause'); },
  restart: () => { if (!app.engine) return; setOverlay(null); app.result = null; root.querySelector('[data-h="toasts"]').innerHTML = ''; audio.setScene(`l${app.levelId}`); app.engine.restart(); },
};
function refreshSettings() { if (app.overlay === 'pause') setOverlay('pause'); else refreshPage(); }

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]');
  if (!b || b.disabled) return;
  audio.unlock(); audio.sfx('click');
  ACTIONS[b.dataset.act]?.(b.dataset.arg);
});
document.addEventListener('mouseover', (e) => { const b = e.target.closest?.('.btn'); if (b && !b.disabled && !b.contains(e.relatedTarget)) audio.sfx('hover'); });
document.addEventListener('input', (e) => {                      // volume sliders update in place while dragged
  const key = e.target.dataset?.setting; if (!key) return;
  const v = Number(e.target.value) / 100;
  changeSettings({ [key]: v }); e.target.style.setProperty('--fill', `${v * 100}%`); e.target.nextElementSibling.textContent = Math.round(v * 100);
  if (key === 'sfx') audio.sfx('capsule');
});
// Sound may only start after the first click, tap or key press.
window.addEventListener('pointerdown', () => audio.unlock());
window.addEventListener('keydown', (e) => {
  audio.unlock();
  if (e.code !== 'Escape') return;
  const confirm = document.querySelector('.overlay--top');
  if (confirm) confirm.remove(); else if (app.screen !== 'game' && app.screen !== 'home') go('home');
});
document.addEventListener('visibilitychange', () => { if (document.hidden && app.engine && app.overlay === null) ACTIONS.pause(); });
document.addEventListener('contextmenu', (e) => { if (e.target.closest('.touch')) e.preventDefault(); });

audio.apply(app.save.settings);
render();

})();
