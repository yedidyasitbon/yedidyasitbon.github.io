// Air Drums – sound: synthesized kit, optional user samples (kept in IndexedDB).

let actx = null, master = null, noiseBuf = null;
export function audio() {
  if (!actx) {
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
    actx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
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
export function playDrum(id, vel = 100, when = 0, out = null) {
  audio();
  const t = when || actx.currentTime, a = Math.pow(Math.max(1, vel) / 127, 1.4), dst = out || master;
  const smp = samples[id];
  if (smp) {
    const s = actx.createBufferSource(); s.buffer = smp;
    const g = actx.createGain(); g.gain.value = 0.15 + 0.85 * a;
    s.connect(g); g.connect(dst); s.start(t);
    return;
  }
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
export function click(t, accent, out) {
  audio();
  tone(t, 'sine', accent ? 1800 : 1200, 0, 0, 0.06, envGain(t, accent ? 0.5 : 0.3, 0.05, out || master));
}


export const masterBus = () => (audio(), master);
export function setVolume(v) { audio(); master.gain.value = v; }

// ---------- user samples ----------
const samples = {};          // drum id -> AudioBuffer
const sampleNames = {};      // drum id -> file name
function db() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('airdrums', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('samples');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function dbDo(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction('samples', mode), st = tx.objectStore('samples');
    const req = fn(st);
    tx.oncomplete = () => res(req && req.result); tx.onerror = () => rej(tx.error);
  });
}
async function decode(buf) {
  audio();
  return new Promise((res, rej) => {
    const p = actx.decodeAudioData(buf.slice(0), res, rej);
    if (p && p.then) p.then(res, rej);
  });
}
export async function loadSamples() {
  try {
    const all = await dbDo('readonly', st => st.getAll());
    const keys = await dbDo('readonly', st => st.getAllKeys());
    for (let i = 0; i < keys.length; i++) {
      try { samples[keys[i]] = await decode(all[i].data); sampleNames[keys[i]] = all[i].name; } catch {}
    }
  } catch (e) { console.warn('samples', e); }
  return { ...sampleNames };
}
export async function setSample(id, file) {
  const data = await file.arrayBuffer();
  samples[id] = await decode(data);
  sampleNames[id] = file.name;
  await dbDo('readwrite', st => st.put({ name: file.name, data }, id));
}
export async function clearSample(id) {
  delete samples[id]; delete sampleNames[id];
  await dbDo('readwrite', st => st.delete(id));
}
