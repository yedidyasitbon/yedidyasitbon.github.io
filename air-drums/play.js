// Air Drums – live player: a see-through kit over the camera, play it in real time.
import * as C from './core.js';
import * as Snd from './sound.js';
import { FilesetResolver, PoseLandmarker } from './vendor/vision_bundle.mjs';

const $ = id => document.getElementById(id);
const cam = $('cam'), fx = $('fx'), ctx = fx.getContext('2d');

// ---------- settings ----------
const DEF = {
  mode: 'hands', kitAlpha: 0.32, camDim: 0.8, sens: 1, feet: false, facing: 'user', mirror: true,
  vol: 1, showTrack: true, color: { h: 325, s: 0.45, v: 0.35, tol: 16, css: '#ff3fa4' },
};
const S = Object.assign({}, DEF, JSON.parse(localStorage.getItem('airdrums.live2') || '{}'));
const save = () => localStorage.setItem('airdrums.live2', JSON.stringify(S));

// ---------- kit layout (normalized screen coords; r relative to the short side) ----------
const CYMBALS = new Set(['crash', 'ride', 'hhc']);
const VISUAL_ONLY = new Set(['kick', 'hhp']);   // played by the feet
const LAYOUTS = {
  land: {
    crash: { x: .22, y: .30, r: .17 }, ride: { x: .80, y: .34, r: .18 }, hhc: { x: .14, y: .56, r: .14 },
    tom1: { x: .42, y: .44, r: .12 }, tom2: { x: .58, y: .44, r: .12 }, snare: { x: .33, y: .68, r: .15 },
    floor: { x: .70, y: .70, r: .16 }, kick: { x: .50, y: .86, r: .22 }, hhp: { x: .17, y: .88, r: .08 },
  },
  port: {
    crash: { x: .22, y: .36, r: .18 }, ride: { x: .80, y: .40, r: .18 }, hhc: { x: .15, y: .55, r: .15 },
    tom1: { x: .38, y: .48, r: .13 }, tom2: { x: .62, y: .48, r: .13 }, snare: { x: .33, y: .64, r: .16 },
    floor: { x: .72, y: .65, r: .17 }, kick: { x: .50, y: .80, r: .24 }, hhp: { x: .15, y: .80, r: .09 },
  },
};
const orient = () => (innerWidth >= innerHeight ? 'land' : 'port');
const layouts = JSON.parse(localStorage.getItem('airdrums.layout') || '{}');
const kit = () => (layouts[orient()] ??= structuredClone(LAYOUTS[orient()]));
const saveLayout = () => localStorage.setItem('airdrums.layout', JSON.stringify(layouts));
const ORDER = ['kick', 'hhp', 'floor', 'snare', 'tom2', 'tom1', 'hhc', 'ride', 'crash']; // back to front

// ---------- screen / video mapping ----------
let W = 0, H = 0, dpr = 1;
function resize() {
  dpr = Math.min(2, devicePixelRatio || 1);
  W = innerWidth; H = innerHeight;
  fx.width = W * dpr; fx.height = H * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
addEventListener('resize', resize); resize();
const mirrored = () => S.mirror;
// normalized video coords -> screen px (object-fit: cover)
function v2s(nx, ny) {
  const vw = cam.videoWidth || 1, vh = cam.videoHeight || 1, s = Math.max(W / vw, H / vh);
  let x = (W - vw * s) / 2 + nx * vw * s;
  const y = (H - vh * s) / 2 + ny * vh * s;
  if (mirrored()) x = W - x;
  return { x, y };
}
function s2v(x, y) {
  const vw = cam.videoWidth || 1, vh = cam.videoHeight || 1, s = Math.max(W / vw, H / vh);
  if (mirrored()) x = W - x;
  return { nx: (x - (W - vw * s) / 2) / (vw * s), ny: (y - (H - vh * s) / 2) / (vh * s) };
}
const padPx = p => ({ x: p.x * W, y: p.y * H, r: p.r * Math.min(W, H) });

function padAt(x, y, tolerance = 1.5) {
  let best = null, bd = Infinity;
  for (const [id, p] of Object.entries(kit())) {
    if (VISUAL_ONLY.has(id)) continue;
    const q = padPx(p), ry = q.r * (CYMBALS.has(id) ? 0.55 : 0.65);
    const d = Math.hypot((x - q.x) / q.r, (y - q.y) / ry);
    if (d < bd) { bd = d; best = id; }
  }
  return bd <= tolerance ? best : null;
}

// ---------- drawing ----------
const flash = {};   // id -> time of last hit
const marks = [];   // tracked points to draw [{x,y,c}]
const strokes = []; // recent detected strokes {x,y,t,ok}
let lastStroke = 0, lastSeen = 0, startedAt = 0;
function shade(hex, f) {
  const n = parseInt(hex.slice(1), 16);
  const c = [n >> 16, (n >> 8) & 255, n & 255].map(v => Math.round(Math.min(255, v * f)));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}
function drawPad(id, p, now, editing, selected) {
  const d = C.DRUM[id], { x, y, r } = padPx(p);
  const age = now - (flash[id] ?? -9), hit = Math.max(0, 1 - age / 0.22);
  ctx.save();
  ctx.globalAlpha = Math.min(1, S.kitAlpha + hit * 0.75 + (editing ? 0.25 : 0));
  if (id === 'kick') {
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = shade(d.color, 0.45); ctx.fill();
    ctx.lineWidth = r * 0.09; ctx.strokeStyle = '#d8d8d8'; ctx.stroke();
    ctx.beginPath(); ctx.arc(x, y, r * 0.62, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(240,236,224,.85)'; ctx.fill();
  } else if (id === 'hhp') {
    ctx.fillStyle = '#9aa'; ctx.strokeStyle = '#ddd'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.roundRect(x - r * 0.45, y - r, r * 0.9, r * 2, r * 0.25); ctx.fill(); ctx.stroke();
  } else if (CYMBALS.has(id)) {
    const ry = r * 0.2;
    if (id === 'hhc') {   // stand + bottom cymbal
      ctx.strokeStyle = '#bbb'; ctx.lineWidth = Math.max(2, r * 0.05);
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x, y + r * 1.4); ctx.stroke();
      cymbal(x, y + r * 0.12, r, ry);
    }
    cymbal(x, y, r, ry);
  } else {
    const ry = r * 0.4, sh = r * 0.6;
    const g = ctx.createLinearGradient(x - r, 0, x + r, 0);
    g.addColorStop(0, shade(d.color, 0.45)); g.addColorStop(0.5, shade(d.color, 1.05)); g.addColorStop(1, shade(d.color, 0.4));
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.moveTo(x - r, y); ctx.lineTo(x - r, y + sh);
    ctx.ellipse(x, y + sh, r, ry, 0, Math.PI, 0, true); ctx.lineTo(x + r, y); ctx.closePath(); ctx.fill();
    ctx.beginPath(); ctx.ellipse(x, y, r, ry, 0, 0, Math.PI * 2);
    ctx.fillStyle = '#efeadc'; ctx.fill();
    ctx.lineWidth = Math.max(2, r * 0.07); ctx.strokeStyle = '#cfcfcf'; ctx.stroke();
  }
  if (hit > 0) {   // glow
    ctx.globalAlpha = hit;
    ctx.beginPath(); ctx.ellipse(x, y, r * (1 + 0.25 * (1 - hit)), r * (CYMBALS.has(id) ? 0.3 : 0.5) * (1 + 0.25 * (1 - hit)), 0, 0, Math.PI * 2);
    ctx.lineWidth = 6; ctx.strokeStyle = d.color; ctx.stroke();
  }
  if (editing) {
    ctx.globalAlpha = 1;
    ctx.font = '700 14px system-ui'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.lineWidth = 4; ctx.strokeStyle = 'rgba(0,0,0,.7)'; ctx.strokeText(d.name, x, y);
    ctx.fillStyle = selected ? '#ffd166' : '#fff'; ctx.fillText(d.name, x, y);
    if (selected) {
      ctx.setLineDash([6, 5]); ctx.lineWidth = 2; ctx.strokeStyle = '#ffd166';
      ctx.beginPath(); ctx.ellipse(x, y, r * 1.1, r * 0.75, 0, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]);
    }
  }
  ctx.restore();
  function cymbal(cx, cy, cr, cry) {
    const g = ctx.createRadialGradient(cx, cy, cr * 0.1, cx, cy, cr);
    g.addColorStop(0, '#f6dc8a'); g.addColorStop(0.6, '#d4a73c'); g.addColorStop(1, '#9c7420');
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.ellipse(cx, cy, cr, cry, 0, 0, Math.PI * 2); ctx.fill();
    ctx.lineWidth = 1.5; ctx.strokeStyle = 'rgba(255,240,190,.8)'; ctx.stroke();
    ctx.beginPath(); ctx.ellipse(cx, cy - cry * 0.15, cr * 0.18, cry * 0.45, 0, 0, Math.PI * 2);
    ctx.fillStyle = '#e9c766'; ctx.fill();
  }
}
function render() {
  requestAnimationFrame(render);
  const now = performance.now() / 1000;
  ctx.clearRect(0, 0, W, H);
  if (S.camDim < 1) { ctx.fillStyle = `rgba(0,0,0,${1 - S.camDim})`; ctx.fillRect(0, 0, W, H); }
  const k = kit();
  for (const id of ORDER) if (k[id]) drawPad(id, k[id], now, editing, selected === id);
  for (const s of strokes) {
    const age = now - s.t; if (age > 0.4) continue;
    ctx.beginPath(); ctx.arc(s.x, s.y, 10 + 40 * age, 0, Math.PI * 2);
    ctx.lineWidth = 3; ctx.strokeStyle = s.ok ? `rgba(255,255,255,${1 - age / 0.4})` : `rgba(255,80,80,${1 - age / 0.4})`; ctx.stroke();
  }
  drawBanner(now);
  if (S.showTrack) {
    for (const m of marks) {
      ctx.beginPath(); ctx.arc(m.x, m.y, 9, 0, Math.PI * 2);
      ctx.fillStyle = m.c; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke();
    }
  }
}

// big on-screen hint when nothing is being tracked
function drawBanner(now) {
  if (editing || picking || !startedAt || now - startedAt < 2.5) return;
  let msg = null;
  if (S.mode === 'sticks' && now - lastSeen > 2) msg = ['לא רואה את קצות המקלות', 'צריך סלוטייפ צבעוני על הקצוות ו-⚙︎ ← ללמד צבע, או לעבור ל-✋ ידיים'];
  else if (S.mode === 'hands' && !pose) msg = ['טוען זיהוי תנועה…', ''];
  else if (S.mode === 'hands' && now - lastSeen > 2) msg = ['לא רואה את הידיים', 'התרחקו מהטלפון כך שהכתפיים והידיים ייראו במלואן'];
  if (!msg) return;
  ctx.save();
  ctx.font = '800 22px system-ui'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const w = Math.min(W - 30, Math.max(ctx.measureText(msg[0]).width, msg[1].length * 8) + 40);
  ctx.fillStyle = 'rgba(0,0,0,.7)'; ctx.beginPath(); ctx.roundRect(W / 2 - w / 2, H * 0.14, w, msg[1] ? 78 : 50, 14); ctx.fill();
  ctx.fillStyle = '#fff'; ctx.fillText(msg[0], W / 2, H * 0.14 + 25);
  if (msg[1]) { ctx.font = '500 14px system-ui'; ctx.fillStyle = '#e6d3a3'; ctx.fillText(msg[1], W / 2, H * 0.14 + 56, w - 20); }
  ctx.restore();
}

// ---------- hits ----------
function hit(id, vel) {
  const nowS = performance.now() / 1000;
  if (nowS - (flash[id] ?? -9) < 0.04) return;   // two hands on the same drum at once = one hit
  if (window.__hits) window.__hits.push([id, vel, +performance.now().toFixed(0)]);
  Snd.playDrum(id, vel);
  flash[id] = performance.now() / 1000;
}

// ---------- colour tracker for stick tips ----------
const ccv = document.createElement('canvas'), cctx = ccv.getContext('2d', { willReadFrequently: true });
let mask = null, labels = null;
function hsv(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) {
    if (mx === r) h = ((g - b) / d) % 6; else if (mx === g) h = (b - r) / d + 2; else h = (r - g) / d + 4;
    h *= 60; if (h < 0) h += 360;
  }
  return { h, s: mx ? d / mx : 0, v: mx / 255 };
}
function grabSmall() {
  const vw = cam.videoWidth, vh = cam.videoHeight;
  if (!vw) return null;
  const w = 240, h = Math.round(240 * vh / vw);
  if (ccv.width !== w || ccv.height !== h) { ccv.width = w; ccv.height = h; mask = new Uint8Array(w * h); labels = new Int32Array(w * h); }
  cctx.drawImage(cam, 0, 0, w, h);
  return cctx.getImageData(0, 0, w, h);
}
function findTips() {
  const img = grabSmall();
  if (!img) return [];
  const { data, width: w, height: h } = img, c = S.color;
  const sMin = Math.max(0.22, c.s * 0.55), vMin = Math.max(0.18, c.v * 0.45);
  for (let i = 0, p = 0; p < w * h; p++, i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    mask[p] = 0;
    if (mx < vMin * 255 || d < sMin * mx || !d) continue;
    let hh;
    if (mx === r) hh = ((g - b) / d) % 6; else if (mx === g) hh = (b - r) / d + 2; else hh = (r - g) / d + 4;
    hh *= 60; if (hh < 0) hh += 360;
    let dh = Math.abs(hh - c.h); if (dh > 180) dh = 360 - dh;
    if (dh <= c.tol) mask[p] = 1;
  }
  // connected components
  labels.fill(0);
  const blobs = [], stack = [];
  for (let p = 0; p < w * h; p++) {
    if (!mask[p] || labels[p]) continue;
    const id = blobs.length + 1;
    let n = 0, sx = 0, sy = 0;
    stack.push(p); labels[p] = id;
    while (stack.length) {
      const q = stack.pop(), x = q % w, y = (q / w) | 0;
      n++; sx += x; sy += y;
      if (x > 0 && mask[q - 1] && !labels[q - 1]) { labels[q - 1] = id; stack.push(q - 1); }
      if (x < w - 1 && mask[q + 1] && !labels[q + 1]) { labels[q + 1] = id; stack.push(q + 1); }
      if (y > 0 && mask[q - w] && !labels[q - w]) { labels[q - w] = id; stack.push(q - w); }
      if (y < h - 1 && mask[q + w] && !labels[q + w]) { labels[q + w] = id; stack.push(q + w); }
    }
    if (n >= 3) blobs.push({ n, nx: (sx / n + 0.5) / w, ny: (sy / n + 0.5) / h });
  }
  blobs.sort((a, b) => b.n - a.n);
  return blobs.slice(0, 2);
}
function sampleColorAt(sx, sy) {
  const img = grabSmall();
  if (!img) return false;
  const { nx, ny } = s2v(sx, sy), w = img.width, h = img.height;
  const cx = Math.round(nx * w), cy = Math.round(ny * h);
  // pick the most saturated pixels around the touch
  const cand = [];
  for (let y = cy - 4; y <= cy + 4; y++) for (let x = cx - 4; x <= cx + 4; x++) {
    if (x < 0 || y < 0 || x >= w || y >= h) continue;
    const i = (y * w + x) * 4, c = hsv(img.data[i], img.data[i + 1], img.data[i + 2]);
    cand.push({ ...c, r: img.data[i], g: img.data[i + 1], b: img.data[i + 2] });
  }
  if (!cand.length) return false;
  cand.sort((a, b) => b.s * b.v - a.s * a.v);
  const top = cand.slice(0, Math.max(3, cand.length >> 2));
  let hx = 0, hy = 0, s = 0, v = 0, r = 0, g = 0, b = 0;
  for (const c of top) {
    hx += Math.cos(c.h * Math.PI / 180); hy += Math.sin(c.h * Math.PI / 180);
    s += c.s; v += c.v; r += c.r; g += c.g; b += c.b;
  }
  const n = top.length;
  if (s / n < 0.2) return false;   // not colourful enough
  const hue = (Math.atan2(hy, hx) * 180 / Math.PI + 360) % 360;
  S.color = { h: hue, s: s / n, v: v / n, tol: 16, css: `rgb(${r / n | 0},${g / n | 0},${b / n | 0})` };
  save(); refreshColorUI();
  return true;
}

// ---------- tracking state ----------
const STICK_P = { on: 0.9, depth: 0.035, release: 0.5 };   // units: screen heights
const HAND_P = { on: 0.55, depth: 0.025, release: 0.55 };
let sticks = [], hands = {}, feetDet = null;
function newStick() { return { tr: new C.Tracker(false, STICK_P), pos: null, seen: 0 }; }
function resetTrackers() {
  sticks = [newStick(), newStick()];
  hands = { L: new C.Tracker(false, HAND_P), R: new C.Tracker(false, HAND_P) };
  feetDet = new C.Detector({ handSens: 1e-6, footSens: S.sens, feet: true, flip: false, zones: C.DEFAULT_ZONES,
    footP: { on: 1.6, depth: 0.09, release: 0.35 }, footVis: 0.6 });
}
resetTrackers();

function feedPoint(tr, t, x, y) {
  const h = tr.feed(t, y / H, S.sens, x / W);
  if (!h) return;
  const sx = h.u * W, sy = h.v * H;
  const id = padAt(sx, sy, S.mode === 'hands' ? 3 : 2);
  strokes.push({ x: sx, y: sy, t, ok: !!id });
  if (strokes.length > 12) strokes.shift();
  if (id) hit(id, h.vel);
  lastStroke = t;
}

function processSticks(t) {
  const tips = findTips().map(b => ({ ...v2s(b.nx, b.ny), n: b.n }));
  // match blobs to the two sticks by distance to their last positions
  const known = sticks.map(s => (s.pos && t - s.seen < 0.3 ? s.pos : null));
  let assign = [null, null];
  if (tips.length === 2) {
    const d = (a, b) => (a ? Math.hypot(a.x - b.x, a.y - b.y) : 0);
    const keep = d(known[0], tips[0]) + d(known[1], tips[1]), swap = d(known[0], tips[1]) + d(known[1], tips[0]);
    if (!known[0] && !known[1]) assign = tips[0].x < tips[1].x ? [tips[0], tips[1]] : [tips[1], tips[0]];
    else assign = keep <= swap ? [tips[0], tips[1]] : [tips[1], tips[0]];
  } else if (tips.length === 1) {
    const p = tips[0];
    const d0 = known[0] ? Math.hypot(known[0].x - p.x, known[0].y - p.y) : Infinity;
    const d1 = known[1] ? Math.hypot(known[1].x - p.x, known[1].y - p.y) : Infinity;
    assign[d1 < d0 ? 1 : 0] = p;
  }
  marks.length = 0;
  sticks.forEach((s, i) => {
    const p = assign[i];
    if (!p) { if (t - s.seen > 0.15) s.tr.reset(); return; }
    s.pos = p; s.seen = t; lastSeen = t;
    marks.push({ x: p.x, y: p.y, c: S.color.css });
    feedPoint(s.tr, t, p.x, p.y);
  });
}

function processPose(t, lm, withHands) {
  // feet (body-relative detector), hands (screen-relative)
  if (S.feet) {
    for (const h of feetDet.feed(t, lm)) if (h.limb[1] === 'F') hit(h.drum, h.vel);
  }
  if (!withHands) return;
  if (S.mode === 'hands') marks.length = 0;
  for (const [key, idx] of [['L', [15, 17, 19]], ['R', [16, 18, 20]]]) {
    let x = 0, y = 0, vis = 1;
    for (const i of idx) { x += lm[i * 3]; y += lm[i * 3 + 1]; vis = Math.min(vis, lm[i * 3 + 2]); }
    if (vis < 0.4) { hands[key].reset(); continue; }
    const p = v2s(x / 3 / cam.videoWidth, y / 3 / cam.videoHeight);
    lastSeen = t;
    marks.push({ x: p.x, y: p.y, c: key === 'L' ? '#2ec4d6' : '#ff7a1a' });
    feedPoint(hands[key], t, p.x, p.y);
  }
}

// ---------- pose model ----------
let pose = null, poseTs = 0;
async function loadPose() {
  const fileset = await FilesetResolver.forVisionTasks(new URL('./vendor/wasm', import.meta.url).href);
  for (const delegate of ['GPU', 'CPU']) {
    try {
      pose = await PoseLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: new URL('./models/pose_lite.task', import.meta.url).href, delegate },
        runningMode: 'VIDEO', numPoses: 1,
        minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5, minTrackingConfidence: 0.5,
      });
      return;
    } catch (e) { console.warn('pose delegate', delegate, e); }
  }
}
function runPose() {
  if (!pose) return null;
  poseTs = Math.max(poseTs + 1, performance.now());
  const r = pose.detectForVideo(cam, poseTs), p = r.landmarks && r.landmarks[0];
  if (!p) return null;
  const vw = cam.videoWidth, vh = cam.videoHeight, a = new Float32Array(99);
  for (let i = 0; i < 33; i++) { a[i * 3] = p[i].x * vw; a[i * 3 + 1] = p[i].y * vh; a[i * 3 + 2] = p[i].visibility ?? 1; }
  return a;
}

// ---------- frame loop ----------
let frameN = 0, fpsT = 0, fpsN = 0, fps = 0, lastVT = -1;
const hasRVFC = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;
function onFrame() {
  schedule();
  if (cam.readyState < 2 || picking) return;
  if (!hasRVFC) { if (cam.currentTime === lastVT) return; lastVT = cam.currentTime; }
  const t = performance.now() / 1000;
  frameN++;
  if (S.mode === 'sticks') {
    processSticks(t);
    // feet need the pose model; run it every other frame to keep the sticks fast
    if (S.feet && frameN % 2 === 0) { const lm = runPose(); if (lm) processPose(t, lm, false); }
  } else {
    const lm = runPose();
    if (lm) processPose(t, lm, true); else marks.length = 0;
  }
  fpsN++;
  if (t - fpsT > 1) { fps = fpsN / (t - fpsT); fpsN = 0; fpsT = t; updateStatus(); }
}
function schedule() {
  if (hasRVFC) cam.requestVideoFrameCallback(onFrame); else requestAnimationFrame(onFrame);
}
function updateStatus() {
  let msg = `${Math.round(fps)} פריימים בשנייה`;
  if (S.mode === 'sticks') {
    const n = sticks.filter(s => performance.now() / 1000 - s.seen < 0.3).length;
    msg += n ? ` · ${n === 2 ? 'שני מקלות' : 'מקל אחד'} בזיהוי` : ' · לא רואה את קצות המקלות (⚙︎ ← ללמד צבע)';
  }
  if ((S.mode === 'hands' || S.feet) && !pose) msg += ' · טוען זיהוי גוף…';
  $('status').textContent = msg;
}

// ---------- camera ----------
let stream = null;
async function startCamera() {
  if (stream) stream.getTracks().forEach(t => t.stop());
  stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: S.facing, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60 } },
  });
  cam.srcObject = stream;
  await cam.play().catch(() => {});
  cam.classList.toggle('mirror', S.mirror);
}

// ---------- touch: play pads with a finger, edit layout, pick colour ----------
let editing = false, selected = null, drag = null, picking = false;
fx.addEventListener('pointerdown', e => {
  const x = e.clientX, y = e.clientY;
  if (picking) {
    picking = false; $('pickHint').classList.add('hidden');
    const ok = sampleColorAt(x, y);
    $('status').textContent = ok ? 'הצבע נשמר. נסו לתופף!' : 'לא מצאתי צבע בולט שם. נסו שוב, קרוב יותר לקצה.';
    resetTrackers();
    return;
  }
  if (editing) {
    let best = null, bd = Infinity;
    for (const [id, p] of Object.entries(kit())) {
      const q = padPx(p), d = Math.hypot(x - q.x, y - q.y) / q.r;
      if (d < bd) { bd = d; best = id; }
    }
    if (bd < 1.3) {
      selected = best; const p = kit()[best];
      drag = { id: best, dx: p.x * W - x, dy: p.y * H - y };
      fx.setPointerCapture(e.pointerId);
    } else selected = null;
    return;
  }
  const id = padAt(x, y, 1.1);
  if (id) hit(id, 110);
});
fx.addEventListener('pointermove', e => {
  if (!drag) return;
  const p = kit()[drag.id];
  p.x = Math.min(1, Math.max(0, (e.clientX + drag.dx) / W));
  p.y = Math.min(1, Math.max(0, (e.clientY + drag.dy) / H));
});
fx.addEventListener('pointerup', () => { if (drag) { drag = null; saveLayout(); } });
function setEditing(on) {
  editing = on; selected = null;
  $('editBtn').classList.toggle('on', on);
  $('editBar').classList.toggle('hidden', !on);
  $('status').classList.toggle('hidden', on);
  if (on) $('panel').classList.add('hidden');
}
$('editBtn').onclick = () => setEditing(!editing);
$('doneEdit').onclick = () => setEditing(false);
$('smaller').onclick = () => { if (selected) { kit()[selected].r = Math.max(0.04, kit()[selected].r * 0.88); saveLayout(); } };
$('bigger').onclick = () => { if (selected) { kit()[selected].r = Math.min(0.5, kit()[selected].r * 1.12); saveLayout(); } };
$('resetLayout').onclick = () => { layouts[orient()] = structuredClone(LAYOUTS[orient()]); saveLayout(); };

// ---------- top bar & settings ----------
function setMode(m) {
  S.mode = m; save(); marks.length = 0; resetTrackers();
  for (const b of $('modeSeg').children) b.classList.toggle('on', b.dataset.m === m);
}
for (const b of $('modeSeg').children) b.onclick = () => setMode(b.dataset.m);
$('setBtn').onclick = () => { $('panel').classList.toggle('hidden'); if (editing) setEditing(false); };

const SWATCHES = [
  { name: 'ורוד', h: 325, s: 0.5, v: 0.4, css: '#ff3fa4' },
  { name: 'ירוק', h: 110, s: 0.45, v: 0.35, css: '#39e75f' },
  { name: 'כחול', h: 205, s: 0.5, v: 0.35, css: '#1e9bff' },
  { name: 'צהוב', h: 56, s: 0.5, v: 0.5, css: '#ffe83a' },
];
$('swatches').innerHTML = SWATCHES.map((c, i) => `<button data-i="${i}" title="${c.name}" style="background:${c.css}"></button>`).join('');
for (const b of $('swatches').children) b.onclick = () => {
  const c = SWATCHES[+b.dataset.i]; S.color = { ...c, tol: 16 }; save(); refreshColorUI(); resetTrackers();
};
function refreshColorUI() {
  $('curColor').style.background = S.color.css;
  for (const b of $('swatches').children) b.classList.toggle('on', SWATCHES[+b.dataset.i].css === S.color.css);
}
$('pickBtn').onclick = () => {
  picking = true; $('panel').classList.add('hidden'); $('pickHint').classList.remove('hidden');
};
function bindRange(id, fmt, after) {
  const el = $(id), out = $(id + 'V');
  el.value = S[id];
  const show = () => out && (out.textContent = fmt(S[id]));
  show();
  el.oninput = () => { S[id] = +el.value; save(); show(); after && after(); };
}
bindRange('kitAlpha', v => Math.round(v * 100) + '%');
bindRange('camDim', v => Math.round(v * 100) + '%');
bindRange('sens', v => v.toFixed(2));
bindRange('vol', v => Math.round(v * 100) + '%', () => Snd.setVolume(S.vol));
for (const id of ['feet', 'mirror', 'showTrack']) {
  $(id).checked = S[id];
  $(id).onchange = () => {
    S[id] = $(id).checked; save();
    if (id === 'mirror') cam.classList.toggle('mirror', S.mirror);
    if (id === 'feet' && S.feet && !pose) loadPose();
    resetTrackers();
  };
}
$('camBtn').onclick = async () => {
  S.facing = S.facing === 'user' ? 'environment' : 'user';
  S.mirror = S.facing === 'user'; $('mirror').checked = S.mirror; save();
  await startCamera().catch(() => {}); resetTrackers();
};

// samples
async function renderSamples() {
  const names = await Snd.loadSamples();
  $('samples').innerHTML = C.DRUMS.map(d => `<div class="smp"><span class="n">${d.name}</span>
    <span class="f2">${names[d.id] ? names[d.id] : 'צליל מובנה'}</span>
    <label>טעינה<input type="file" accept="audio/*" data-id="${d.id}" hidden></label>
    ${names[d.id] ? `<button data-clear="${d.id}">מחיקה</button>` : ''}</div>`).join('');
  for (const inp of $('samples').querySelectorAll('input[type=file]')) inp.onchange = async () => {
    const f = inp.files[0]; if (!f) return;
    try { await Snd.setSample(inp.dataset.id, f); Snd.playDrum(inp.dataset.id, 110); }
    catch { alert('לא הצלחתי לקרוא את הקובץ הזה.'); }
    renderSamples();
  };
  for (const b of $('samples').querySelectorAll('[data-clear]')) b.onclick = async () => { await Snd.clearSample(b.dataset.clear); renderSamples(); };
}

// ---------- start ----------
setMode(S.mode); refreshColorUI();
$('go').onclick = async () => {
  $('go').disabled = true; $('go').textContent = 'פותח מצלמה…';
  Snd.audio(); Snd.setVolume(S.vol);
  try { await startCamera(); }
  catch (e) {
    $('go').disabled = false; $('go').textContent = '▶︎ מתחילים לנגן';
    alert('אין גישה למצלמה. צריך לאשר גישה למצלמה בהגדרות של ספארי.');
    return;
  }
  $('start').classList.add('hidden'); $('top').classList.remove('hidden');
  startedAt = performance.now() / 1000;
  render(); schedule();
  renderSamples();
  if (S.mode === 'hands' || S.feet) loadPose();
  else setTimeout(loadPose, 3000);
};
