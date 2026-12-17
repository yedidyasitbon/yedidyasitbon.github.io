import * as C from './core.js';
import { FilesetResolver, PoseLandmarker } from './vendor/vision_bundle.mjs';

const $ = id => document.getElementById(id);
const video = $('video'), overlay = $('overlay'), octx = overlay.getContext('2d'), stage = $('stage');

// ---------- settings ----------
const DEFAULTS = { handSens: 1, footSens: 1, fps: 60, feet: true, snap: true, flip: false, facing: 'user', metroBpm: 100, metro: true };
const S = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('airdrums.settings') || '{}'));
let zones = JSON.parse(localStorage.getItem('airdrums.zones') || 'null') || structuredClone(C.DEFAULT_ZONES);
const saveS = () => localStorage.setItem('airdrums.settings', JSON.stringify(S));
const saveZones = () => localStorage.setItem('airdrums.zones', JSON.stringify(zones));
const cfg = () => ({ handSens: S.handSens, footSens: S.footSens, feet: S.feet, flip: S.flip, zones });

// ---------- state ----------
const st = {
  mode: null,            // 'file' | 'live'
  frames: [],            // [{t, lm, f}]
  vw: 0, vh: 0,
  hits: [], notes: [],
  bpm: 120, div: 4, shift: 0, origin: 0, strength: 1, swing: 0,
  onsets: null, audioEnv: null,
  ts: 0, busy: false, cancel: false,
  recording: false, recStart: 0,
  lastF: null,           // last body frame drawn (for zone dragging)
  calib: false,
};
const flashes = [];      // {drum, t0, x, y}

function status(msg) { $('status').textContent = msg || ''; }
function progress(p) {
  $('progBar').classList.toggle('hidden', p == null);
  if (p != null) $('prog').style.width = (p * 100).toFixed(1) + '%';
}

// ---------- pose landmarker ----------
const landmarkers = {};
let fileset = null;
async function getLandmarker(model) {
  if (landmarkers[model]) return landmarkers[model];
  status('טוען את מודל זיהוי התנועה…');
  fileset ??= await FilesetResolver.forVisionTasks(new URL('./vendor/wasm', import.meta.url).href);
  let lastErr;
  for (const delegate of ['GPU', 'CPU']) {
    try {
      landmarkers[model] = await PoseLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: new URL(`./models/pose_${model}.task`, import.meta.url).href, delegate },
        runningMode: 'VIDEO', numPoses: 1,
        minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5, minTrackingConfidence: 0.5,
      });
      status('');
      return landmarkers[model];
    } catch (e) { lastErr = e; console.warn('delegate failed', delegate, e); }
  }
  throw lastErr;
}

function toArr(res) {
  const p = res && res.landmarks && res.landmarks[0];
  if (!p) return null;
  const a = new Float32Array(99);
  for (let i = 0; i < 33; i++) {
    a[i * 3] = p[i].x * st.vw; a[i * 3 + 1] = p[i].y * st.vh;
    a[i * 3 + 2] = p[i].visibility ?? 1;
  }
  return a;
}

// ---------- audio ----------
let actx = null, master = null, noiseBuf = null;
function audio() {
  if (!actx) {
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
    actx = new (window.AudioContext || window.webkitAudioContext)();
    const comp = actx.createDynamicsCompressor();
    comp.threshold.value = -10; comp.ratio.value = 4;
    master = actx.createGain(); master.gain.value = 0.9;
    master.connect(comp); comp.connect(actx.destination);
    noiseBuf = actx.createBuffer(1, actx.sampleRate * 2, actx.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }
  if (actx.state !== 'running') actx.resume();
  return actx;
}
function envGain(t, peak, decay, out) {
  const g = actx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + 0.003);
  g.gain.exponentialRampToValueAtTime(0.0001, t + decay);
  g.connect(out);
  return g;
}
function noise(t, dur, dest, filters) {
  const s = actx.createBufferSource(); s.buffer = noiseBuf;
  let node = s;
  for (const [type, freq, q] of filters) {
    const f = actx.createBiquadFilter(); f.type = type; f.frequency.value = freq; if (q) f.Q.value = q;
    node.connect(f); node = f;
  }
  node.connect(dest);
  s.start(t, Math.random() * 1.5); s.stop(t + dur + 0.05);
}
function tone(t, type, f0, f1, glide, dur, dest) {
  const o = actx.createOscillator(); o.type = type;
  o.frequency.setValueAtTime(f0, t);
  if (f1) o.frequency.exponentialRampToValueAtTime(f1, t + glide);
  o.connect(dest); o.start(t); o.stop(t + dur + 0.05);
}
function playDrum(id, vel = 100, when = 0, out = null) {
  audio();
  const t = when || actx.currentTime, a = Math.pow(Math.max(1, vel) / 127, 1.4), dst = out || master;
  switch (id) {
    case 'kick':
      tone(t, 'sine', 160, 42, 0.13, 0.5, envGain(t, 1.1 * a, 0.45, dst));
      noise(t, 0.02, envGain(t, 0.25 * a, 0.02, dst), [['highpass', 2500]]);
      break;
    case 'snare':
      noise(t, 0.25, envGain(t, 0.7 * a, 0.22, dst), [['highpass', 1200]]);
      tone(t, 'triangle', 200, 170, 0.08, 0.15, envGain(t, 0.55 * a, 0.12, dst));
      break;
    case 'hhc': noise(t, 0.07, envGain(t, 0.35 * a, 0.055, dst), [['highpass', 7000], ['bandpass', 10000, 0.7]]); break;
    case 'hho': noise(t, 0.5, envGain(t, 0.32 * a, 0.45, dst), [['highpass', 6500], ['bandpass', 9500, 0.6]]); break;
    case 'hhp': noise(t, 0.05, envGain(t, 0.22 * a, 0.04, dst), [['highpass', 6000], ['bandpass', 8000, 1]]); break;
    case 'tom1': case 'tom2': case 'floor': {
      const f = { tom1: 210, tom2: 155, floor: 100 }[id];
      tone(t, 'sine', f, f * 0.6, 0.3, 0.6, envGain(t, 0.95 * a, 0.5, dst));
      noise(t, 0.04, envGain(t, 0.15 * a, 0.04, dst), [['lowpass', 3000]]);
      break;
    }
    case 'crash': noise(t, 1.8, envGain(t, 0.45 * a, 1.7, dst), [['highpass', 4000]]); break;
    case 'ride':
      noise(t, 1, envGain(t, 0.2 * a, 0.9, dst), [['highpass', 7000]]);
      tone(t, 'square', 5100, 0, 0, 0.7, envGain(t, 0.05 * a, 0.6, dst));
      break;
  }
}
function click(t, accent, out) {
  tone(t, 'sine', accent ? 1800 : 1200, 0, 0, 0.06, envGain(t, accent ? 0.5 : 0.3, 0.05, out || master));
}

// ---------- overlay drawing ----------
const BONES = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24], [23, 25], [25, 27], [24, 26], [26, 28], [27, 29], [29, 31], [27, 31], [28, 30], [30, 32], [28, 32]];
const mirrored = () => stage.classList.contains('mirror');

function text(str, x, y, size, color) {
  octx.save();
  octx.translate(x, y);
  if (mirrored()) octx.scale(-1, 1);
  octx.font = `700 ${size}px system-ui, sans-serif`;
  octx.textAlign = 'center'; octx.textBaseline = 'middle';
  octx.lineWidth = size / 4; octx.strokeStyle = 'rgba(0,0,0,.65)'; octx.strokeText(str, 0, 0);
  octx.fillStyle = color; octx.fillText(str, 0, 0);
  octx.restore();
}

function draw(lm, f, now) {
  const W = st.vw, H = st.vh;
  if (!W) return;
  octx.clearRect(0, 0, W, H);
  const k = W / (overlay.clientWidth || W);  // video px per screen px
  st.lastF = f || st.lastF;
  const bf = f || st.lastF;
  // zones
  if (bf) {
    for (const [id, z] of Object.entries(zones)) {
      const p = C.fromBody(bf, S.flip, z.u, z.v), d = C.DRUM[id];
      const r = bf.sw * (st.calib ? 0.2 : 0.13);
      octx.beginPath(); octx.arc(p.x, p.y, r, 0, Math.PI * 2);
      octx.fillStyle = d.color + (st.calib ? '55' : '26'); octx.fill();
      octx.lineWidth = 2 * k; octx.strokeStyle = d.color + (st.calib ? 'ff' : '88'); octx.stroke();
      text(d.name, p.x, p.y, (st.calib ? 14 : 11) * k, st.calib ? '#fff' : 'rgba(255,255,255,.8)');
    }
  }
  // skeleton
  if (lm) {
    octx.lineWidth = 2.5 * k; octx.strokeStyle = "rgba(230,211,163,.75)"; octx.lineCap = 'round';
    for (const [a, b] of BONES) {
      if (lm[a * 3 + 2] < 0.3 || lm[b * 3 + 2] < 0.3) continue;
      octx.beginPath(); octx.moveTo(lm[a * 3], lm[a * 3 + 1]); octx.lineTo(lm[b * 3], lm[b * 3 + 1]); octx.stroke();
    }
    for (const [i, c] of [[15, '#2ec4d6'], [16, '#ff7a1a'], [31, '#5be35b'], [32, '#ff3b30']]) {
      if (lm[i * 3 + 2] < 0.3) continue;
      octx.beginPath(); octx.arc(lm[i * 3], lm[i * 3 + 1], 5 * k, 0, Math.PI * 2); octx.fillStyle = c; octx.fill();
    }
  }
  // hit flashes
  for (let i = flashes.length - 1; i >= 0; i--) {
    const fl = flashes[i], age = now - fl.t0;
    if (age > 0.35 || age < -0.05) { if (age > 0.35) flashes.splice(i, 1); continue; }
    const d = C.DRUM[fl.drum], x = Math.max(0, age) / 0.35;
    octx.beginPath(); octx.arc(fl.x, fl.y, (14 + 30 * x) * k, 0, Math.PI * 2);
    octx.lineWidth = 6 * k * (1 - x); octx.strokeStyle = d.color; octx.stroke();
    octx.globalAlpha = 1 - x; text(d.name, fl.x, fl.y - (22 + 18 * x) * k, 16 * k, d.color); octx.globalAlpha = 1;
  }
}

function addFlash(h, f, now) {
  if (!f) return;
  const p = C.fromBody(f, S.flip, h.u, h.v);
  flashes.push({ drum: h.drum, t0: now, x: p.x, y: p.y });
}

function sizeStage() {
  if (!st.vw) return;
  overlay.width = st.vw; overlay.height = st.vh;
  const box = $('stageBox').clientWidth, maxH = window.innerHeight * 0.62;
  const ar = st.vw / st.vh;
  const w = Math.min(box, maxH * ar);
  stage.style.width = w + 'px'; stage.style.aspectRatio = `${st.vw} / ${st.vh}`;
}
window.addEventListener('resize', sizeStage);

// ---------- zone dragging ----------
let dragId = null;
function canvasPt(e) {
  const r = overlay.getBoundingClientRect();
  let x = (e.clientX - r.left) / r.width * st.vw;
  const y = (e.clientY - r.top) / r.height * st.vh;
  if (mirrored()) x = st.vw - x;
  return { x, y };
}
overlay.addEventListener('pointerdown', e => {
  if (!st.calib || !st.lastF) return;
  const p = canvasPt(e); let best = null, bd = Infinity;
  for (const [id, z] of Object.entries(zones)) {
    const q = C.fromBody(st.lastF, S.flip, z.u, z.v), d = Math.hypot(q.x - p.x, q.y - p.y);
    if (d < bd) { bd = d; best = id; }
  }
  if (bd < st.lastF.sw * 0.45) { dragId = best; overlay.setPointerCapture(e.pointerId); e.preventDefault(); }
});
overlay.addEventListener('pointermove', e => {
  if (!dragId) return;
  const p = canvasPt(e);
  zones[dragId] = C.toBody(st.lastF, S.flip, p.x, p.y);
  if (st.mode === 'file' && video.paused) redrawAtVideoTime();
});
overlay.addEventListener('pointerup', () => {
  if (!dragId) return;
  dragId = null; saveZones();
  if (st.mode === 'file' && st.frames.length) recompute(true);
});
$('calibBtn').onclick = () => {
  st.calib = !st.calib;
  stage.classList.toggle('calib', st.calib);
  $('calibBtn').classList.toggle('on', st.calib);
  $('calibReset').classList.toggle('hidden', !st.calib);
  $('calibHint').classList.toggle('hidden', !st.calib);
  if (!st.lastF) status('האזורים יופיעו ברגע שהגוף מזוהה.');
  if (st.mode === 'file' && video.paused) redrawAtVideoTime();
};
$('calibReset').onclick = () => {
  zones = structuredClone(C.DEFAULT_ZONES); saveZones();
  if (st.mode === 'file') { redrawAtVideoTime(); if (st.frames.length) recompute(true); }
};

// ---------- file mode ----------
let fileUrl = null;
$('file').addEventListener('change', async e => {
  const file = e.target.files[0];
  if (!file) return;
  stopLive(); stopPlay();
  st.mode = 'file'; st.frames = []; st.hits = []; st.notes = []; st.onsets = null; st.audioEnv = null; st.lastF = null;
  stage.classList.remove('mirror');
  $('empty').classList.add('hidden');
  $('fileCtl').classList.remove('hidden'); $('liveCtl').classList.add('hidden');
  $('reviewBtn').disabled = true; $('withVideoLbl').classList.remove('hidden');
  $('results').classList.add('hidden'); $('exportCard').classList.add('hidden');
  if (fileUrl) URL.revokeObjectURL(fileUrl);
  fileUrl = URL.createObjectURL(file);
  video.srcObject = null; video.src = fileUrl; video.muted = true; video.controls = false;
  await new Promise((res, rej) => { video.onloadedmetadata = res; video.onerror = () => rej(new Error('video')); })
    .catch(() => status('לא הצלחתי לפתוח את הסרטון בדפדפן הזה.'));
  st.vw = video.videoWidth; st.vh = video.videoHeight; sizeStage();
  octx.clearRect(0, 0, st.vw, st.vh);
  status(`סרטון של ${video.duration.toFixed(1)} שניות. לוחצים על "ניתוח הסרטון".`);
  e.target.value = '';
  decodeAudio(file);
});

async function decodeAudio(file) {
  try {
    if (file.size > 300e6) return;
    const buf = await file.arrayBuffer();
    const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const oc = new Ctx(1, 44100, 44100);
    const ab = await new Promise((res, rej) => {
      const p = oc.decodeAudioData(buf, res, rej);
      if (p && p.then) p.then(res, rej);
    });
    const ch = ab.getChannelData(0);
    let mono = ch;
    if (ab.numberOfChannels > 1) {
      const c2 = ab.getChannelData(1); mono = new Float32Array(ch.length);
      for (let i = 0; i < ch.length; i++) mono[i] = (ch[i] + c2[i]) / 2;
    }
    let peak = 0; for (let i = 0; i < mono.length; i += 64) peak = Math.max(peak, Math.abs(mono[i]));
    if (peak < 0.01) return;  // silent
    st.audioEnv = C.onsetEnvelope(mono, ab.sampleRate);
    st.onsets = C.pickOnsets(st.audioEnv.env, st.audioEnv.hop);
  } catch (e) { console.warn('no audio', e); }
}

let rvfcOk = 'requestVideoFrameCallback' in HTMLVideoElement.prototype, rvfcMiss = 0;
function seekTo(t) {
  return new Promise(resolve => {
    let done = false;
    const fin = mt => { if (!done) { done = true; resolve(mt); } };
    if (rvfcOk) video.requestVideoFrameCallback((now, meta) => { rvfcMiss = 0; fin(meta.mediaTime); });
    video.addEventListener('seeked', () => {
      if (!rvfcOk) return fin(video.currentTime);
      setTimeout(() => { if (!done) { if (++rvfcMiss >= 3) rvfcOk = false; fin(video.currentTime); } }, 120);
    }, { once: true });
    video.currentTime = t;
  });
}

$('analyzeBtn').onclick = async () => {
  if (st.busy) return;
  st.busy = true; st.cancel = false;
  $('analyzeBtn').disabled = true; $('cancelBtn').classList.remove('hidden'); $('reviewBtn').disabled = true;
  stopPlay();
  try {
    audio();
    const L = await getLandmarker('full');
    try { await video.play(); } catch {}
    video.pause();
    const det = new C.Detector(cfg());
    const frames = [], fps = S.fps, dur = video.duration;
    const base = st.ts + 1000;
    let lastMT = -1, lastKey = null;
    const t0 = performance.now();
    progress(0);
    for (let i = 0; i * (1 / fps) < dur; i++) {
      if (st.cancel) break;
      const mt = await seekTo(i / fps);
      if (mt <= lastMT + 1e-4) continue;
      lastMT = mt;
      st.ts = base + mt * 1000;
      const lm = toArr(L.detectForVideo(video, st.ts));
      if (lm) {
        const key = lm[45] + ',' + lm[46] + ',' + lm[48];  // duplicate frame guard
        if (key === lastKey) continue;
        lastKey = key;
        const hits = det.feed(mt, lm);
        const f = det.body.f ? { ...det.body.f } : null;
        frames.push({ t: mt, lm, f });
        for (const h of hits) addFlash(h, f, mt);
        draw(lm, f, mt);
      } else draw(null, null, mt);
      progress(mt / dur);
      const el = (performance.now() - t0) / 1000, left = el / Math.max(0.01, mt / dur) - el;
      status(`מנתח… ${Math.round(mt / dur * 100)}% · עוד כ-${Math.max(0, Math.round(left))} שניות`);
    }
    progress(null);
    st.frames = frames;
    if (st.cancel) { status('הניתוח בוטל.'); }
    else if (frames.length < 10) { status('לא זוהה גוף בסרטון. צריך לראות את הכתפיים והידיים בבירור.'); }
    else {
      st.shift = 0; st.manualBpm = false;
      recompute(false);
      $('reviewBtn').disabled = false;
      status(`הניתוח הסתיים. ${frames.length} פריימים נותחו.`);
      $('results').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  } catch (e) {
    console.error(e); progress(null);
    status('שגיאה: ' + (e.message || e));
  }
  st.busy = false;
  $('analyzeBtn').disabled = false; $('cancelBtn').classList.add('hidden');
};
$('cancelBtn').onclick = () => { st.cancel = true; };

// review playback: draw stored landmarks at the video's current time
function frameAt(t) {
  const fr = st.frames; let lo = 0, hi = fr.length - 1;
  if (!fr.length) return null;
  while (lo < hi) { const m = (lo + hi) >> 1; if (fr[m].t < t) lo = m + 1; else hi = m; }
  if (lo > 0 && Math.abs(fr[lo - 1].t - t) < Math.abs(fr[lo].t - t)) lo--;
  return fr[lo];
}
let reviewRaf = 0, lastReviewT = 0;
function redrawAtVideoTime() {
  const t = video.currentTime, fr = frameAt(t);
  // flashes from detected hits crossing the playhead
  if (t > lastReviewT && t - lastReviewT < 0.5) {
    for (const h of st.hits) if (h.t > lastReviewT && h.t <= t) addFlash(h, fr && fr.f, h.t);
  }
  lastReviewT = t;
  draw(fr && fr.lm, fr && fr.f, t);
}
function reviewLoop() {
  redrawAtVideoTime();
  if (!video.paused && !video.ended) reviewRaf = requestAnimationFrame(reviewLoop);
}
video.addEventListener('play', () => { if (st.mode === 'file' && !st.busy) { cancelAnimationFrame(reviewRaf); reviewLoop(); } });
video.addEventListener('seeked', () => { if (st.mode === 'file' && !st.busy && video.paused) redrawAtVideoTime(); });
$('reviewBtn').onclick = () => {
  stopPlay();
  video.controls = true; video.muted = false; video.currentTime = 0; lastReviewT = 0;
  video.play();
};

// ---------- live mode ----------
let stream = null, liveRaf = 0, liveDet = null, lastVT = -1;
$('liveBtn').onclick = startLive;
async function startLive() {
  stopPlay();
  audio();
  try {
    if (stream) stream.getTracks().forEach(t => t.stop());
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: S.facing, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60 } },
    });
  } catch (e) { status('אין גישה למצלמה. צריך לאשר גישה בהגדרות הדפדפן.'); return; }
  st.mode = 'live'; st.frames = []; st.lastF = null;
  if (fileUrl) { URL.revokeObjectURL(fileUrl); fileUrl = null; }
  video.removeAttribute('src'); video.controls = false; video.muted = true;
  video.srcObject = stream;
  await video.play().catch(() => {});
  await new Promise(r => { if (video.videoWidth) r(); else video.onloadedmetadata = r; });
  st.vw = video.videoWidth; st.vh = video.videoHeight; sizeStage();
  stage.classList.toggle('mirror', S.facing === 'user');
  $('empty').classList.add('hidden');
  $('liveCtl').classList.remove('hidden'); $('fileCtl').classList.add('hidden');
  $('withVideoLbl').classList.add('hidden'); $('withVideo').checked = false;
  try { await getLandmarker('lite'); } catch (e) { status('שגיאה בטעינת המודל: ' + e.message); return; }
  status('מתופפים! הסאונד מתנגן בזמן אמת.');
  liveDet = new C.Detector(cfg());
  cancelAnimationFrame(liveRaf);
  liveLoop();
}
function liveLoop() {
  liveRaf = requestAnimationFrame(liveLoop);
  const L = landmarkers.lite;
  if (!L || video.readyState < 2 || video.currentTime === lastVT) return;
  lastVT = video.currentTime;
  if (video.videoWidth !== st.vw) { st.vw = video.videoWidth; st.vh = video.videoHeight; sizeStage(); }
  st.ts = Math.max(st.ts + 1, performance.now());
  const lm = toArr(L.detectForVideo(video, st.ts));
  const now = performance.now() / 1000;
  if (!lm) { draw(null, null, now); return; }
  liveDet.cfg = cfg();
  const hits = liveDet.feed(now, lm);
  const f = liveDet.body.f ? { ...liveDet.body.f } : null;
  for (const h of hits) { playDrum(h.drum, h.vel); addFlash(h, f, now); }
  if (st.recording) st.frames.push({ t: now - st.recStart, lm, f });
  draw(lm, f, now);
}
function stopLive() {
  cancelAnimationFrame(liveRaf);
  stopMetro();
  if (st.recording) stopRecording(true);
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  stage.classList.remove('mirror');
}
$('flipCamBtn').onclick = () => { S.facing = S.facing === 'user' ? 'environment' : 'user'; saveS(); startLive(); };

// metronome
let metroTimer = null, metroNext = 0, metroBeat = 0, metroBus = null;
function startMetro() {
  stopMetro(); audio();
  metroBus = actx.createGain(); metroBus.connect(master);
  metroNext = actx.currentTime + 0.1; metroBeat = 0;
  const bpm = +$('metroBpm').value || 100;
  metroTimer = setInterval(() => {
    while (metroNext < actx.currentTime + 0.15) {
      click(metroNext, metroBeat % 4 === 0, metroBus);
      metroNext += 60 / bpm; metroBeat++;
    }
  }, 25);
}
function stopMetro() {
  clearInterval(metroTimer); metroTimer = null;
  if (metroBus) { metroBus.disconnect(); metroBus = null; }
}
$('metroBtn').onclick = () => {
  S.metro = !S.metro; saveS(); $('metroBtn').classList.toggle('on', S.metro);
  if (!S.metro) stopMetro(); else if (st.recording) startMetro();
};
$('metroBpm').onchange = () => { S.metroBpm = +$('metroBpm').value; saveS(); if (metroTimer) startMetro(); };

$('recBtn').onclick = () => st.recording ? stopRecording(false) : startRecording();
function startRecording() {
  if (!landmarkers.lite) return;
  st.frames = []; st.recording = true; st.recStart = performance.now() / 1000;
  $('recBtn').textContent = '■ עצירה';
  if (S.metro) { startMetro(); status('ספירה… 1, 2, 3, 4 ומתחילים.'); }
  else status('מקליט…');
}
function stopRecording(silent) {
  st.recording = false; stopMetro();
  $('recBtn').textContent = '● הקלטה';
  if (silent) return;
  if (st.frames.length < 10) { status('ההקלטה קצרה מדי.'); return; }
  st.shift = 0;
  st.manualBpm = S.metro;
  if (S.metro) st.bpm = +$('metroBpm').value || 100;
  recompute(!!S.metro);
  status(`הוקלטו ${(st.frames[st.frames.length - 1].t).toFixed(1)} שניות.`);
  $('results').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ---------- analysis → grid ----------
function recompute(keepTempo) {
  let hits = C.detectHits(st.frames, cfg());
  if (S.snap && st.onsets && st.mode === 'file') hits = C.snapToOnsets(hits, st.onsets);
  st.hits = hits;
  if (!keepTempo || !st.bpm) {
    st.bpm = C.estimateTempo(hits, st.mode === 'file' ? st.audioEnv : null) || 100;
  }
  requantize();
}
function requantize() {
  st.origin = C.gridOrigin(st.hits, st.bpm, st.div);
  st.notes = C.quantize(st.hits, { bpm: st.bpm, div: st.div, origin: st.origin, shift: st.shift });
  renderResults();
}
const timing = () => ({ bpm: st.bpm, div: st.div, strength: st.strength, swing: st.swing });

function renderResults() {
  $('results').classList.remove('hidden');
  $('exportCard').classList.toggle('hidden', !st.notes.length);
  const counts = {};
  for (const n of st.notes) counts[n.drum] = (counts[n.drum] || 0) + 1;
  const parts = C.DRUMS.filter(d => counts[d.id]).map(d => `${d.name} ${counts[d.id]}`);
  $('stats').innerHTML = st.hits.length
    ? `זוהו <b>${st.hits.length}</b> מכות · ${parts.join(' · ')}`
    : 'לא זוהו מכות. נסו להעלות את הרגישות בהגדרות, או לוודא שהידיים נראות בבירור.';
  $('bpm').value = st.bpm;
  for (const b of $('divSeg').children) b.classList.toggle('on', +b.dataset.div === st.div);
  $('shiftVal').textContent = st.shift > 0 ? '+' + st.shift : st.shift;
  $('strength').value = st.strength; $('strengthVal').textContent = Math.round(st.strength * 100) + '%';
  $('swing').value = st.swing; $('swingVal').textContent = Math.round(st.swing * 100) + '%';
  $('swing').disabled = !(st.div === 2 || st.div === 4);
  buildGrid();
}

$('bpm').onchange = () => {
  const v = Math.round(+$('bpm').value);
  if (v >= 40 && v <= 260) { st.bpm = v; st.manualBpm = true; requantize(); }
};
$('halfBtn').onclick = () => { st.bpm = Math.max(40, Math.round(st.bpm / 2)); requantize(); };
$('dblBtn').onclick = () => { st.bpm = Math.min(260, Math.round(st.bpm * 2)); requantize(); };
$('autoBpmBtn').onclick = () => { st.bpm = C.estimateTempo(st.hits, st.mode === 'file' ? st.audioEnv : null) || st.bpm; requantize(); };
let taps = [];
$('tapBtn').onclick = () => {
  const t = performance.now() / 1000;
  playDrum('hhc', 90);
  taps = taps.filter(x => t - x < 3); taps.push(t);
  if (taps.length >= 3) {
    const iv = (taps[taps.length - 1] - taps[0]) / (taps.length - 1);
    st.bpm = Math.round(60 / iv); requantize();
  }
};
for (const b of $('divSeg').children) b.onclick = () => { st.div = +b.dataset.div; st.shift = 0; requantize(); };
$('shiftL').onclick = () => { st.shift--; requantize(); };
$('shiftR').onclick = () => { st.shift++; requantize(); };
$('strength').oninput = () => { st.strength = +$('strength').value; $('strengthVal').textContent = Math.round(st.strength * 100) + '%'; };
$('swing').oninput = () => { st.swing = +$('swing').value; $('swingVal').textContent = Math.round(st.swing * 100) + '%'; };

// ---------- step grid ----------
const CELL = 22, ROW = 28;
const gridC = $('gridCanvas'), gctx = gridC.getContext('2d'), gridWrap = $('gridWrap');
let gridSteps = 0, playStep = -1;
$('gridLabels').innerHTML = C.DRUMS.map(d => `<div><span>${d.name}</span><i style="background:${d.color}"></i></div>`).join('');
function spb() { return st.div * 4; }
function buildGrid() {
  const maxK = st.notes.reduce((m, n) => Math.max(m, n.k), 0);
  const bars = Math.ceil((maxK + 1) / spb()) + 1;
  gridSteps = bars * spb();
  $('gridSpacer').style.width = gridSteps * CELL + 'px';
  sizeGrid();
}
function sizeGrid() {
  const dpr = Math.min(2, window.devicePixelRatio || 1), w = gridWrap.clientWidth, h = C.DRUMS.length * ROW;
  gridC.width = w * dpr; gridC.height = h * dpr;
  gridC.style.width = w + 'px'; gridC.style.height = h + 'px';
  $('gridSpacer').style.marginTop = -h + 'px';
  gctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawGrid();
}
function drawGrid() {
  const w = gridWrap.clientWidth, sl = gridWrap.scrollLeft, rows = C.DRUMS.length;
  gctx.clearRect(0, 0, w, rows * ROW);
  const s0 = Math.floor(sl / CELL), s1 = Math.min(gridSteps, Math.ceil((sl + w) / CELL));
  for (let s = s0; s < s1; s++) {
    const x = s * CELL - sl, beat = Math.floor(s / st.div);
    gctx.fillStyle = beat % 2 ? '#16211c' : '#1b2822';
    gctx.fillRect(x, 0, CELL, rows * ROW);
    if (s % st.div === 0) {
      gctx.fillStyle = s % spb() === 0 ? 'rgba(230,211,163,.55)' : 'rgba(255,255,255,.15)';
      gctx.fillRect(x, 0, s % spb() === 0 ? 2 : 1, rows * ROW);
      if (s % spb() === 0) {
        gctx.fillStyle = 'rgba(230,211,163,.8)'; gctx.font = '600 10px system-ui';
        gctx.fillText(String(s / spb() + 1), x + 4, 10);
      }
    }
  }
  gctx.fillStyle = 'rgba(255,255,255,.06)';
  for (let r = 1; r < rows; r++) gctx.fillRect(0, r * ROW, w, 1);
  const rowOf = Object.fromEntries(C.DRUMS.map((d, i) => [d.id, i]));
  for (const n of st.notes) {
    if (n.k < s0 - 1 || n.k > s1) continue;
    const x = n.k * CELL - sl, y = rowOf[n.drum] * ROW, d = C.DRUM[n.drum];
    gctx.globalAlpha = 0.35 + 0.65 * (n.vel / 127);
    gctx.fillStyle = d.color;
    roundRect(x + 3, y + 5, CELL - 6, ROW - 10, 4);
    gctx.globalAlpha = 1;
  }
  if (playStep >= 0) {
    const x = playStep * CELL - sl;
    gctx.fillStyle = 'rgba(255,255,255,.18)'; gctx.fillRect(x, 0, CELL, rows * ROW);
  }
}
function roundRect(x, y, w, h, r) {
  gctx.beginPath();
  gctx.moveTo(x + r, y); gctx.arcTo(x + w, y, x + w, y + h, r); gctx.arcTo(x + w, y + h, x, y + h, r);
  gctx.arcTo(x, y + h, x, y, r); gctx.arcTo(x, y, x + w, y, r); gctx.fill();
}
gridWrap.addEventListener('scroll', () => drawGrid(), { passive: true });
window.addEventListener('resize', () => { if (gridSteps) sizeGrid(); });
gridC.addEventListener('click', e => {
  const r = gridC.getBoundingClientRect();
  const k = Math.floor((e.clientX - r.left + gridWrap.scrollLeft) / CELL);
  const row = Math.floor((e.clientY - r.top) / ROW);
  const d = C.DRUMS[row];
  if (!d || k < 0 || k >= gridSteps) return;
  const i = st.notes.findIndex(n => n.k === k && n.drum === d.id);
  if (i >= 0) st.notes.splice(i, 1);
  else { st.notes.push({ drum: d.id, k, vel: 100, off: 0 }); st.notes.sort((a, b) => a.k - b.k); playDrum(d.id, 100); }
  if (k >= gridSteps - spb()) buildGrid(); else drawGrid();
  $('exportCard').classList.toggle('hidden', !st.notes.length);
});

// ---------- playback ----------
let playBus = null, playTimer = null, playRaf = 0;
function stopPlay() {
  if (playBus) { playBus.disconnect(); playBus = null; }
  clearTimeout(playTimer); cancelAnimationFrame(playRaf);
  playStep = -1;
  if (gridSteps) drawGrid();
  $('playBtn').textContent = '▶︎ נגינה';
  if (st.mode === 'file' && $('withVideo').checked && !video.paused) video.pause();
}
$('playBtn').onclick = () => playBus ? stopPlay() : play();
function play() {
  if (!st.notes.length) return;
  audio();
  playBus = actx.createGain(); playBus.connect(master);
  const bus = playBus, opts = timing(), step = 60 / st.bpm / st.div;
  const maxK = st.notes.reduce((m, n) => Math.max(m, n.k), 0);
  const loopLen = Math.ceil((maxK + 1) / spb()) * spb() * step;
  const withVideo = st.mode === 'file' && $('withVideo').checked;
  const videoStart = st.origin - st.shift * step;
  let start = actx.currentTime + 0.15;
  const scheduleLoop = () => {
    if (bus !== playBus) return;
    for (const n of st.notes) playDrum(n.drum, n.vel, start + C.noteTime(n, opts), bus);
    if (withVideo) {
      const lead = Math.max(0, (start - actx.currentTime) * 1000 - 0);
      setTimeout(() => {
        if (bus !== playBus) return;
        video.controls = false; video.muted = false;
        video.currentTime = Math.max(0, videoStart); video.play().catch(() => {});
      }, lead);
    }
    if ($('loop').checked) {
      const next = start + loopLen;
      playTimer = setTimeout(() => { start = next; scheduleLoop(); }, (next - actx.currentTime - 0.3) * 1000);
    } else {
      playTimer = setTimeout(() => { if (bus === playBus) stopPlay(); }, (start + loopLen - actx.currentTime + 0.5) * 1000);
    }
  };
  scheduleLoop();
  $('playBtn').textContent = '■ עצירה';
  const tick = () => {
    if (bus !== playBus) return;
    const pos = actx.currentTime - start;
    const s = pos >= 0 ? Math.floor(pos / step) : -1;
    if (s !== playStep) {
      playStep = s;
      const x = s * CELL, w = gridWrap.clientWidth;
      if (s >= 0 && (x < gridWrap.scrollLeft || x > gridWrap.scrollLeft + w - CELL * 2)) gridWrap.scrollLeft = Math.max(0, x - CELL * 2);
      drawGrid();
    }
    playRaf = requestAnimationFrame(tick);
  };
  tick();
}

// ---------- export ----------
function midiFile() {
  const bytes = C.buildMidi(st.notes, timing(), 'Air Drums');
  const d = new Date(), pad = n => String(n).padStart(2, '0');
  const name = `air-drums_${st.bpm}bpm_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.mid`;
  return new File([bytes], name, { type: 'audio/midi' });
}
$('dlBtn').onclick = () => {
  const f = midiFile(), a = document.createElement('a');
  a.href = URL.createObjectURL(f); a.download = f.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
};
$('shareBtn').onclick = async () => {
  const f = midiFile();
  if (navigator.canShare && navigator.canShare({ files: [f] })) {
    try { await navigator.share({ files: [f], title: f.name }); } catch {}
  } else $('dlBtn').click();
};

// ---------- settings UI ----------
function bindSettings() {
  for (const id of ['handSens', 'footSens']) {
    $(id).value = S[id];
    $(id).oninput = () => { S[id] = +$(id).value; saveS(); scheduleRecompute(); };
  }
  $('fps').value = String(S.fps);
  $('fps').onchange = () => { S.fps = +$('fps').value; saveS(); };
  for (const id of ['feet', 'snap', 'flip']) {
    $(id).checked = S[id];
    $(id).onchange = () => {
      S[id] = $(id).checked; saveS(); scheduleRecompute();
      if (st.mode === 'file' && video.paused) redrawAtVideoTime();
    };
  }
  $('metroBpm').value = S.metroBpm;
  $('metroBtn').classList.toggle('on', S.metro);
  $('loop').checked = true;
}
let rcTimer = null;
function scheduleRecompute() {
  clearTimeout(rcTimer);
  rcTimer = setTimeout(() => { if (st.frames.length && !st.busy && !st.recording) recompute(true); }, 250);
}
bindSettings();

// warm the model up in the background so the first analysis starts faster
setTimeout(() => getLandmarker('full').catch(() => {}), 1500);
