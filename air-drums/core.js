// Air Drums – pure logic: hit detection, tempo, quantize, MIDI.
// No DOM here, so it can be tested in Node.

export const DRUMS = [
  { id: 'crash', name: 'קראש',        note: 49, color: '#ffd166', zone: true },
  { id: 'ride',  name: 'רייד',        note: 51, color: '#f4a261', zone: true },
  { id: 'hhc',   name: 'היי-האט',     note: 42, color: '#2ec4d6', zone: true },
  { id: 'hho',   name: 'היי-האט פתוח', note: 46, color: '#48cae4' },
  { id: 'tom1',  name: 'טום 1',       note: 48, color: '#8b6cff', zone: true },
  { id: 'tom2',  name: 'טום 2',       note: 45, color: '#b388ff', zone: true },
  { id: 'snare', name: 'סנר',         note: 38, color: '#ff7a1a', zone: true },
  { id: 'floor', name: 'טום רצפה',    note: 43, color: '#c77dff', zone: true },
  { id: 'hhp',   name: 'פדל היי-האט', note: 44, color: '#5be35b' },
  { id: 'kick',  name: 'בס',          note: 36, color: '#ff3b30' },
];
export const DRUM = Object.fromEntries(DRUMS.map(d => [d.id, d]));

// Zone centres in body units: u = toward the player's right, v = down from the
// shoulder line; 1 unit = shoulder width. Classification is nearest centre.
export const DEFAULT_ZONES = {
  crash: { u: -0.95, v: 0.15 },
  ride:  { u: 0.95,  v: 0.40 },
  hhc:   { u: -0.80, v: 1.00 },
  tom1:  { u: -0.10, v: 0.70 },
  tom2:  { u: 0.45,  v: 0.75 },
  snare: { u: -0.25, v: 1.35 },
  floor: { u: 0.85,  v: 1.45 },
};

// MediaPipe pose indices
const L_SH = 11, R_SH = 12;
const HAND = { L: [15, 17, 19], R: [16, 18, 20] };
const FOOT = { L: [29, 31], R: [30, 32] };

// lm: Float32Array(33*3) of [x px, y px, visibility]
function avgPoint(lm, idx) {
  let x = 0, y = 0, vis = 1;
  for (const i of idx) { x += lm[i * 3]; y += lm[i * 3 + 1]; vis = Math.min(vis, lm[i * 3 + 2]); }
  return { x: x / idx.length, y: y / idx.length, vis };
}

// Body frame from shoulders. "down" is the perpendicular to the shoulder line that
// points down the image; "right" is the player's right for a player facing the
// camera in an unmirrored image (= image left). flip mirrors it.
export function rawBodyFrame(lm) {
  const lx = lm[L_SH * 3], ly = lm[L_SH * 3 + 1], lv = lm[L_SH * 3 + 2];
  const rx = lm[R_SH * 3], ry = lm[R_SH * 3 + 1], rv = lm[R_SH * 3 + 2];
  if (lv < 0.3 || rv < 0.3) return null;
  const dx = rx - lx, dy = ry - ly, sw = Math.hypot(dx, dy);
  if (sw < 4) return null;
  return { cx: (lx + rx) / 2, cy: (ly + ry) / 2, sw, ax: dx / sw, ay: dy / sw };
}

export class BodyFrame {
  constructor() { this.f = null; this.t = null; }
  update(t, lm) {
    const r = rawBodyFrame(lm);
    if (!r) return this.f;
    if (!this.f || t - this.t > 1) { this.f = { ...r }; this.t = t; return this.f; }
    const a = 1 - Math.exp(-Math.max(0, t - this.t) / 0.4);
    for (const k of ['cx', 'cy', 'sw', 'ax', 'ay']) this.f[k] += a * (r[k] - this.f[k]);
    const n = Math.hypot(this.f.ax, this.f.ay) || 1; this.f.ax /= n; this.f.ay /= n;
    this.t = t;
    return this.f;
  }
}

// unit vectors in image px space
export function axes(f, flip) {
  let dx = -f.ay, dy = f.ax;           // a perpendicular of the shoulder line
  if (dy < 0) { dx = -dx; dy = -dy; }  // make it point down the image
  let rx = -dy, ry = dx;               // down (0,1) -> right (-1,0)
  if (flip) { rx = -rx; ry = -ry; }
  return { dx, dy, rx, ry };
}
export function toBody(f, flip, x, y) {
  const a = axes(f, flip), px = x - f.cx, py = y - f.cy;
  return { u: (px * a.rx + py * a.ry) / f.sw, v: (px * a.dx + py * a.dy) / f.sw };
}
export function fromBody(f, flip, u, v) {
  const a = axes(f, flip);
  return { x: f.cx + (u * a.rx + v * a.dx) * f.sw, y: f.cy + (u * a.ry + v * a.dy) * f.sw };
}

export function classifyZone(zones, u, v) {
  let best = 'snare', bd = Infinity;
  for (const [id, z] of Object.entries(zones)) {
    const d = (z.u - u) ** 2 + (z.v - v) ** 2;
    if (d < bd) { bd = d; best = id; }
  }
  return best;
}

// One limb: fires when a fast downward stroke suddenly decelerates.
// params: on = downward speed that arms a stroke (units/s), depth = minimum stroke
// length, release = fire when speed drops below this share of the peak.
const HAND_P = { on: 2.6, depth: 0.08, release: 0.25 };
const FOOT_P = { on: 0.9, depth: 0.04, release: 0.25 };
export class Tracker {
  constructor(isFoot, params) {
    this.isFoot = isFoot; this.P = params || (isFoot ? FOOT_P : HAND_P);
    this.lastHit = -1; this.reset();
  }
  reset() { this.t = null; this.p = 0; this.vel = 0; this.armed = false; this.top = Infinity; }
  feed(t, v, sens, u = 0) {
    if (this.t === null) { this.t = t; this.p = v; this.vel = 0; this.top = v; return null; }
    const dt = t - this.t;
    if (dt <= 0) return null;
    if (dt > 0.25) { this.reset(); this.t = t; this.p = v; this.top = v; return null; }
    const np = this.p + (1 - Math.exp(-dt / 0.012)) * (v - this.p);
    const raw = (np - this.p) / dt;
    this.vel += (1 - Math.exp(-dt / 0.01)) * (raw - this.vel);
    this.p = np; this.t = t;
    const on = this.P.on / sens;
    if (!this.armed) {
      // highest point of the hand lately (smaller v = higher), slowly forgotten
      this.top = Math.min(np, this.top + dt * 0.5);
      if (this.vel > on && t - this.lastHit > 0.07) {
        this.armed = true; this.armT = t; this.peak = this.vel; this.low = np; this.lowT = t; this.lowU = u;
      }
      return null;
    }
    if (this.vel > this.peak) this.peak = this.vel;
    if (np > this.low) { this.low = np; this.lowT = t; this.lowU = u; }
    if (t - this.armT > 0.6) { this.armed = false; return null; }
    if (this.vel < this.peak * this.P.release) {
      this.armed = false;
      const depth = this.low - this.top;
      this.top = np;
      if (depth < this.P.depth) return null;
      this.lastHit = this.lowT;
      const x = Math.min(1, Math.max(0, (this.peak - on) / (on * 2)));
      return { t: this.lowT, u: this.lowU, v: this.low, vel: Math.round(45 + 82 * x) };
    }
    return null;
  }
}

// cfg: { handSens, footSens, feet, flip, zones }
export class Detector {
  constructor(cfg) {
    this.cfg = cfg;
    this.body = new BodyFrame();
    this.tr = { LH: new Tracker(false), RH: new Tracker(false), LF: new Tracker(true, cfg.footP), RF: new Tracker(true, cfg.footP) };
    this.pos = {};
  }
  feed(t, lm) {
    const out = [];
    const f = this.body.update(t, lm);
    if (!f) return out;
    const c = this.cfg;
    const limbs = [['LH', HAND.L], ['RH', HAND.R]];
    if (c.feet) limbs.push(['LF', FOOT.L], ['RF', FOOT.R]);
    for (const [key, idx] of limbs) {
      const p = avgPoint(lm, idx);
      const tr = this.tr[key];
      if (p.vis < (key[1] === 'F' && c.footVis ? c.footVis : 0.35)) { tr.reset(); delete this.pos[key]; continue; }
      const b = toBody(f, c.flip, p.x, p.y);
      this.pos[key] = { ...b, x: p.x, y: p.y };
      const isFoot = key[1] === 'F';
      const h = tr.feed(t, b.v, isFoot ? c.footSens : c.handSens, b.u);
      if (!h) continue;
      let drum;
      if (isFoot) {
        // whichever foot is on the player's right side plays the kick
        const other = this.pos[key === 'LF' ? 'RF' : 'LF'];
        const rightMost = other ? h.u >= other.u : key === 'RF';
        drum = rightMost ? 'kick' : 'hhp';
      } else {
        drum = classifyZone(c.zones, h.u, h.v);
      }
      out.push({ t: h.t, vel: h.vel, drum, limb: key, u: h.u, v: h.v });
    }
    return out;
  }
}

export function detectHits(frames, cfg) {
  const d = new Detector(cfg), hits = [];
  for (const fr of frames) hits.push(...d.feed(fr.t, fr.lm));
  return hits;
}

// ---------- audio ----------
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}

// Spectral-flux onset envelope. Returns { env, hop } (hop in seconds).
export function onsetEnvelope(samples, sr) {
  const N = 1024, H = Math.round(sr * 0.01);
  const frames = Math.max(0, Math.floor((samples.length - N) / H));
  const env = new Float32Array(frames);
  const win = new Float32Array(N).map((_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
  let prev = new Float32Array(N / 2);
  const re = new Float32Array(N), im = new Float32Array(N);
  for (let f = 0; f < frames; f++) {
    const o = f * H;
    for (let i = 0; i < N; i++) { re[i] = samples[o + i] * win[i]; im[i] = 0; }
    fft(re, im);
    let flux = 0;
    const cur = new Float32Array(N / 2);
    for (let k = 1; k < N / 2; k++) {
      cur[k] = Math.log1p(100 * Math.hypot(re[k], im[k]));
      const d = cur[k] - prev[k];
      if (d > 0) flux += d;
    }
    env[f] = flux; prev = cur;
  }
  return { env, hop: H / sr };
}

export function pickOnsets(env, hop) {
  const out = [], w = Math.round(0.15 / hop), m = Math.round(0.05 / hop);
  let gmean = 0; for (const x of env) gmean += x; gmean /= env.length || 1;
  for (let i = 1; i < env.length - 1; i++) {
    let s = 0, c = 0, isMax = true;
    for (let j = Math.max(0, i - w); j <= Math.min(env.length - 1, i + w); j++) {
      s += env[j]; c++;
      if (Math.abs(j - i) <= m && env[j] > env[i]) isMax = false;
    }
    if (isMax && env[i] > (s / c) * 1.4 && env[i] > gmean * 1.2) out.push({ t: i * hop, s: env[i] });
  }
  return out;
}

export function snapToOnsets(hits, onsets, win = 0.07) {
  if (!onsets || !onsets.length) return hits;
  return hits.map(h => {
    let best = null;
    for (const o of onsets) {
      if (Math.abs(o.t - h.t) <= win && (!best || o.s > best.s)) best = o;
    }
    return best ? { ...h, t: best.t } : h;
  });
}

// ---------- tempo & grid ----------
export function estimateTempo(hits, audioEnv) {
  if (hits.length < 4 && !audioEnv) return null;
  const res = 0.01;
  let end = 0;
  for (const h of hits) end = Math.max(end, h.t);
  if (audioEnv) end = Math.max(end, audioEnv.env.length * audioEnv.hop);
  const n = Math.ceil(end / res) + 10;
  const env = new Float32Array(n);
  for (const h of hits) {
    const c = h.t / res, w = h.drum === 'kick' || h.drum === 'snare' ? 1.5 : 1;
    for (let j = Math.floor(c) - 4; j <= Math.ceil(c) + 4; j++) {
      if (j >= 0 && j < n) env[j] += w * Math.exp(-0.5 * ((j - c) / 1.5) ** 2);
    }
  }
  if (audioEnv && hits.length < 8) {
    const a = audioEnv.env; let mx = 0; for (const x of a) mx = Math.max(mx, x);
    if (mx > 0) for (let i = 0; i < a.length; i++) {
      const j = Math.round(i * audioEnv.hop / res); if (j < n) env[j] += 0.7 * a[i] / mx;
    }
  }
  let mean = 0; for (const x of env) mean += x; mean /= n;
  for (let i = 0; i < n; i++) env[i] -= mean;
  const acCache = new Map();
  const ac = lag => {
    const L = Math.round(lag); if (L >= n) return 0;
    if (acCache.has(L)) return acCache.get(L);
    let s = 0; for (let i = 0; i + L < n; i++) s += env[i] * env[i + L];
    s /= (n - L); acCache.set(L, s); return s;
  };
  let best = 120, bs = -Infinity;
  for (let bpm = 60; bpm <= 200; bpm += 0.5) {
    const lag = 60 / bpm / res;
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 110) / 0.9) ** 2);
    const s = (ac(lag) + 0.5 * ac(2 * lag) + 0.25 * ac(lag / 2)) * prior;
    if (s > bs) { bs = s; best = bpm; }
  }
  return Math.round(best);
}

// Time of grid step 0 (bar 1, beat 1): beat phase from a weighted circular
// mean, placed on the last beat at or before the first hit.
export function gridOrigin(hits, bpm, div) {
  if (!hits.length) return 0;
  const beat = 60 / bpm, step = beat / div;
  let s = 0, c = 0;
  for (const h of hits) {
    const w = (h.vel / 127) * (h.drum === 'kick' ? 2 : h.drum === 'snare' ? 1.5 : 1);
    // phase relative to the step grid first, so off-beat notes still count
    const a = 2 * Math.PI * h.t / step;
    s += w * Math.sin(a); c += w * Math.cos(a);
  }
  const stepPhase = ((Math.atan2(s, c) / (2 * Math.PI)) * step + step) % step;
  // choose which step within the beat is the beat: the one most hit by kicks/snares/any
  const counts = new Float32Array(div);
  for (const h of hits) {
    const k = Math.round((h.t - stepPhase) / step);
    const w = h.drum === 'kick' ? 3 : h.drum === 'snare' ? 2 : 1;
    counts[((k % div) + div) % div] += w;
  }
  let bi = 0; for (let i = 1; i < div; i++) if (counts[i] > counts[bi]) bi = i;
  const beatPhase = stepPhase + bi * step;
  const t0 = Math.min(...hits.map(h => h.t));
  return beatPhase + beat * Math.floor((t0 + step * 0.5 - beatPhase) / beat);
}

// notes: [{ drum, k, vel, off }] (off = seconds from the grid step)
export function quantize(hits, { bpm, div, origin, shift = 0 }) {
  const step = 60 / bpm / div;
  const map = new Map();
  for (const h of hits) {
    const k0 = Math.round((h.t - origin) / step);
    const k = k0 + shift;
    if (k < 0) continue;
    const key = h.drum + ':' + k;
    const n = { drum: h.drum, k, vel: h.vel, off: h.t - (origin + k0 * step) };
    const prev = map.get(key);
    if (!prev || prev.vel < n.vel) map.set(key, n);
  }
  return [...map.values()].sort((a, b) => a.k - b.k);
}

// seconds from bar 1
export function noteTime(n, { bpm, div, strength, swing }) {
  const step = 60 / bpm / div;
  let t = n.k * step + (1 - strength) * n.off;
  if ((div === 2 || div === 4) && n.k % 2 === 1) t += swing * step / 3;
  return Math.max(0, t);
}

// ---------- MIDI ----------
function vlq(n) {
  const b = [n & 0x7f];
  while ((n >>= 7)) b.unshift((n & 0x7f) | 0x80);
  return b;
}
const str = s => [...new TextEncoder().encode(s)];
const u32 = n => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];

export function buildMidi(notes, opts, name = 'Air Drums') {
  const PPQ = 480, bpm = opts.bpm;
  const ev = [];
  for (const n of notes) {
    const tick = Math.round(noteTime(n, opts) * bpm / 60 * PPQ);
    const note = DRUM[n.drum].note, vel = Math.max(1, Math.min(127, n.vel | 0));
    ev.push({ tick, ord: 1, data: [0x99, note, vel] });
    ev.push({ tick: tick + PPQ / 8, ord: 0, data: [0x89, note, 0] });
  }
  ev.sort((a, b) => a.tick - b.tick || a.ord - b.ord);
  const mpqn = Math.round(60000000 / bpm);
  const nameB = str(name);
  const trk = [
    0, 0xff, 0x03, ...vlq(nameB.length), ...nameB,
    0, 0xff, 0x51, 0x03, (mpqn >> 16) & 255, (mpqn >> 8) & 255, mpqn & 255,
    0, 0xff, 0x58, 0x04, 4, 2, 24, 8,
  ];
  let last = 0;
  for (const e of ev) { trk.push(...vlq(e.tick - last), ...e.data); last = e.tick; }
  trk.push(0, 0xff, 0x2f, 0);
  return new Uint8Array([
    ...str('MThd'), ...u32(6), 0, 0, 0, 1, (PPQ >> 8) & 255, PPQ & 255,
    ...str('MTrk'), ...u32(trk.length), ...trk,
  ]);
}
