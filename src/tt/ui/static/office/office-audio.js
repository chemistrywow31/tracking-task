// Opt-in Pure WebAudio Lo-Fi BGM & Retro Foley SFX Engine for tt Office World.
// Pure native ES Module (zero external deps, zero audio files/URLs, zero DOM reads at import time).
// Safely degrades to a complete no-op in headless/Node environments where AudioContext is unavailable.

export const SFX_KINDS = Object.freeze([
  'footstep',
  'paper',
  'stamp',
  'coffee',
  'door',
  'chime',
  'deploy',
  'alert',
]);

const VALID_SFX_KINDS = new Set(SFX_KINDS);

const SFX_THROTTLE_MS = Object.freeze({
  footstep: 175,
  paper: 110,
  stamp: 130,
  coffee: 200,
  door: 180,
  chime: 180,
  deploy: 340,
  alert: 220,
});

// Warm chill Lo-Fi chord progression (~72 BPM, 1 chord every 1666ms: Fmaj7 -> Em7 -> Dm9 -> Cmaj9).
const LOFI_STEP_MS = 833;
const LOFI_CHORDS = Object.freeze([
  Object.freeze({ bass: 174.61, notes: Object.freeze([261.63, 329.63, 349.23, 440.0]), melody: 523.25 }), // Fmaj7
  Object.freeze({ bass: 174.61, notes: Object.freeze([261.63, 329.63, 392.0, 440.0]), melody: 587.33 }),  // Fmaj9
  Object.freeze({ bass: 164.81, notes: Object.freeze([246.94, 293.66, 329.63, 392.0]), melody: 493.88 }), // Em7
  Object.freeze({ bass: 164.81, notes: Object.freeze([246.94, 293.66, 392.0, 493.88]), melody: 440.0 }),  // Em7b
  Object.freeze({ bass: 146.83, notes: Object.freeze([220.0, 261.63, 329.63, 349.23]), melody: 523.25 }), // Dm9
  Object.freeze({ bass: 146.83, notes: Object.freeze([220.0, 261.63, 329.63, 392.0]), melody: 392.0 }),   // Dm11
  Object.freeze({ bass: 130.81, notes: Object.freeze([246.94, 293.66, 329.63, 392.0]), melody: 440.0 }),  // Cmaj9
  Object.freeze({ bass: 196.0, notes: Object.freeze([246.94, 293.66, 349.23, 440.0]), melody: 392.0 }),   // G13sus4
]);

function clamp01(val, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, Math.round(n * 1000) / 1000));
}

function readBool(obj, camel, snake, fallback) {
  if (obj && typeof obj[camel] === 'boolean') return obj[camel];
  if (obj && typeof obj[snake] === 'boolean') return obj[snake];
  return fallback;
}

function readVol(obj, camel, snake, fallback) {
  if (obj && obj[camel] !== undefined && obj[camel] !== null) return clamp01(obj[camel], fallback);
  if (obj && obj[snake] !== undefined && obj[snake] !== null) return clamp01(obj[snake], fallback);
  return fallback;
}

function setParam(param, value, now) {
  if (!param) return;
  if (typeof param.setValueAtTime === 'function') {
    try {
      param.setValueAtTime(value, now);
      return;
    } catch {
      // Fall through to direct assignment.
    }
  }
  if ('value' in param) {
    param.value = value;
  }
}

function rampExp(param, value, endTime) {
  if (!param) return;
  const safeVal = Math.max(0.0001, value);
  if (typeof param.exponentialRampToValueAtTime === 'function') {
    try {
      param.exponentialRampToValueAtTime(safeVal, endTime);
      return;
    } catch {
      // Fall through.
    }
  }
  if (typeof param.linearRampToValueAtTime === 'function') {
    try {
      param.linearRampToValueAtTime(safeVal, endTime);
      return;
    } catch {
      // Fall through.
    }
  }
  if ('value' in param) {
    param.value = safeVal;
  }
}

function rampLin(param, value, endTime) {
  if (!param) return;
  if (typeof param.linearRampToValueAtTime === 'function') {
    try {
      param.linearRampToValueAtTime(value, endTime);
      return;
    } catch {
      // Fall through.
    }
  }
  if ('value' in param) {
    param.value = value;
  }
}

function cancelAndHold(param, now) {
  if (!param) return;
  if (typeof param.cancelScheduledValues === 'function') {
    try {
      param.cancelScheduledValues(now);
    } catch {
      // Ignore in partial mocks.
    }
  }
}

// unlockSoon(): longest wait for an idle slot, and how many distinct effects wait for the context with it
const UNLOCK_IDLE_TIMEOUT_MS = 250;
const MAX_QUEUED_SFX = 3;

function getAudioContextCtor(win) {
  const host = win || (typeof globalThis !== 'undefined' ? globalThis : null);
  if (!host) return null;
  const ctor = host.AudioContext || host.webkitAudioContext || null;
  return typeof ctor === 'function' ? ctor : null;
}

// Autoplay policy: a context created (or resumed) before the page has had a real user gesture logs a browser warning.
// Hosts without the User Activation API (older browsers, Node mocks) fall back to trusting the caller.
function hasUserGesture(win) {
  const host = win || (typeof globalThis !== 'undefined' ? globalThis : null);
  const activation = host && host.navigator ? host.navigator.userActivation : null;
  if (!activation || typeof activation.hasBeenActive !== 'boolean') return true;
  return activation.hasBeenActive;
}

export function createOfficeAudio(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const win = opts.win || null;
  const nowMsFn = typeof opts.nowMs === 'function' ? opts.nowMs : () => Date.now();
  const scheduleInterval = typeof opts.setInterval === 'function'
    ? opts.setInterval
    : (win && typeof win.setInterval === 'function' ? win.setInterval.bind(win) : setInterval);
  const unscheduleInterval = typeof opts.clearInterval === 'function'
    ? opts.clearInterval
    : (win && typeof win.clearInterval === 'function' ? win.clearInterval.bind(win) : clearInterval);

  // unlockSoon() runs the context build through this: an idle slot when the host has one, else the next task
  const deferTask = typeof opts.defer === 'function'
    ? opts.defer
    : (fn) => {
      if (win && typeof win.requestIdleCallback === 'function') win.requestIdleCallback(() => fn(), { timeout: UNLOCK_IDLE_TIMEOUT_MS });
      else if (win && typeof win.setTimeout === 'function') win.setTimeout(fn, 0);
      else setTimeout(fn, 0);
    };

  const config = {
    sfxEnabled: readBool(opts, 'sfxEnabled', 'sfx_enabled', false),
    bgmEnabled: readBool(opts, 'bgmEnabled', 'bgm_enabled', false),
    sfxVolume: readVol(opts, 'sfxVolume', 'sfx_volume', 0.6),
    bgmVolume: readVol(opts, 'bgmVolume', 'bgm_volume', 0.35),
  };

  let ctx = null;
  let bgmMasterGain = null;
  let bgmFilter = null;
  let noiseBuffer = null;
  let unlocked = false;
  let unlockQueued = false;
  let queuedSfx = [];
  let disposed = false;
  let bgmTimer = null;
  let bgmPlaying = false;
  let bgmStep = 0;
  let stepCounter = 0;
  const lastPlayedAt = Object.create(null);
  const activeNodes = new Set();

  function isHidden() {
    const doc = win && win.document ? win.document : null;
    return Boolean(doc && doc.hidden);
  }

  function ensureContext() {
    if (disposed) return null;
    if (ctx) return ctx;
    const Ctor = getAudioContextCtor(win);
    if (!Ctor) return null;
    try {
      ctx = new Ctor();
    } catch {
      ctx = null;
    }
    return ctx;
  }

  function ensureBgmBus(audioCtx) {
    if (!audioCtx || typeof audioCtx.createGain !== 'function') return null;
    if (bgmMasterGain) return bgmFilter || bgmMasterGain;

    bgmMasterGain = audioCtx.createGain();
    const now = Number(audioCtx.currentTime) || 0;
    setParam(bgmMasterGain.gain, 0.0001, now);

    if (typeof audioCtx.createBiquadFilter === 'function') {
      try {
        bgmFilter = audioCtx.createBiquadFilter();
        bgmFilter.type = 'lowpass';
        setParam(bgmFilter.frequency, 1180, now);
        if (bgmFilter.Q) setParam(bgmFilter.Q, 0.7, now);
        bgmFilter.connect(bgmMasterGain);
      } catch {
        bgmFilter = null;
      }
    }
    if (audioCtx.destination) {
      bgmMasterGain.connect(audioCtx.destination);
    }
    return bgmFilter || bgmMasterGain;
  }

  function ensureNoiseBuffer(audioCtx) {
    if (noiseBuffer) return noiseBuffer;
    if (!audioCtx || typeof audioCtx.createBuffer !== 'function') return null;
    try {
      const rate = Number(audioCtx.sampleRate) || 44100;
      const len = Math.max(512, Math.floor(rate * 0.12));
      const buf = audioCtx.createBuffer(1, len, rate);
      const data = typeof buf.getChannelData === 'function' ? buf.getChannelData(0) : null;
      if (data) {
        let seed = 0x9e3779b9;
        for (let i = 0; i < len; i += 1) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          data[i] = ((seed / 4294967296) * 2 - 1) * (1 - i / len);
        }
      }
      noiseBuffer = buf;
      return noiseBuffer;
    } catch {
      return null;
    }
  }

  function trackNode(node) {
    if (!node) return;
    activeNodes.add(node);
    const cleanup = () => {
      activeNodes.delete(node);
      try {
        if (typeof node.disconnect === 'function') node.disconnect();
      } catch {
        // Already disconnected.
      }
    };
    if ('onended' in node) {
      node.onended = cleanup;
    }
  }

  function scheduleTone(audioCtx, dest, spec) {
    if (!audioCtx || !dest || typeof audioCtx.createOscillator !== 'function' || typeof audioCtx.createGain !== 'function') {
      return;
    }
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    const start = spec.start;
    const dur = Math.max(0.015, spec.duration || 0.08);
    const peak = Math.max(0.0002, spec.gain || 0.1);

    osc.type = spec.type || 'triangle';
    setParam(osc.frequency, spec.freq || 440, start);
    if (spec.endFreq && spec.endFreq > 0) {
      rampExp(osc.frequency, spec.endFreq, start + dur);
    }

    const attack = Math.min(dur * 0.35, spec.attack ?? 0.006);
    setParam(gain.gain, 0.0001, start);
    rampLin(gain.gain, peak, start + attack);
    rampExp(gain.gain, 0.0001, start + dur);

    let outNode = osc;
    if (spec.filterFreq && typeof audioCtx.createBiquadFilter === 'function') {
      try {
        const flt = audioCtx.createBiquadFilter();
        flt.type = spec.filterType || 'lowpass';
        setParam(flt.frequency, spec.filterFreq, start);
        if (spec.filterQ && flt.Q) setParam(flt.Q, spec.filterQ, start);
        osc.connect(flt);
        outNode = flt;
      } catch {
        outNode = osc;
      }
    }

    outNode.connect(gain);
    gain.connect(dest);
    trackNode(osc);

    try {
      osc.start(start);
      osc.stop(start + dur + 0.015);
    } catch {
      activeNodes.delete(osc);
    }
  }

  function scheduleNoiseBurst(audioCtx, dest, start, duration, peak, filterFreq = 1900) {
    const buf = ensureNoiseBuffer(audioCtx);
    if (!buf || typeof audioCtx.createBufferSource !== 'function' || typeof audioCtx.createGain !== 'function') {
      // Minimal mock fallback: soft filtered triangle flutter
      scheduleTone(audioCtx, dest, {
        type: 'triangle',
        freq: 920,
        endFreq: 420,
        start,
        duration,
        gain: peak * 0.65,
      });
      return;
    }

    const src = audioCtx.createBufferSource();
    src.buffer = buf;
    const gain = audioCtx.createGain();
    setParam(gain.gain, 0.0001, start);
    rampLin(gain.gain, Math.max(0.0002, peak), start + 0.008);
    rampExp(gain.gain, 0.0001, start + duration);

    let chain = src;
    if (typeof audioCtx.createBiquadFilter === 'function') {
      try {
        const flt = audioCtx.createBiquadFilter();
        flt.type = 'bandpass';
        setParam(flt.frequency, filterFreq, start);
        if (flt.Q) setParam(flt.Q, 1.35, start);
        src.connect(flt);
        chain = flt;
      } catch {
        chain = src;
      }
    }
    chain.connect(gain);
    gain.connect(dest);
    trackNode(src);
    try {
      src.start(start);
      src.stop(start + duration + 0.015);
    } catch {
      activeNodes.delete(src);
    }
  }

  function playBgmBar() {
    if (disposed || !bgmPlaying || !config.bgmEnabled || isHidden()) return;
    const audioCtx = ensureContext();
    if (!audioCtx || audioCtx.state === 'suspended' || audioCtx.state === 'closed') return;
    const bus = ensureBgmBus(audioCtx);
    if (!bus) return;

    const now = Number(audioCtx.currentTime) || 0;
    const chord = LOFI_CHORDS[bgmStep % LOFI_CHORDS.length];
    const isEven = bgmStep % 2 === 0;
    bgmStep = (bgmStep + 1) % LOFI_CHORDS.length;

    // Warm electric-piano chord voicings on chord change
    if (isEven) {
      for (let i = 0; i < chord.notes.length; i += 1) {
        scheduleTone(audioCtx, bus, {
          type: i % 2 === 0 ? 'triangle' : 'sine',
          freq: chord.notes[i],
          start: now + i * 0.025,
          duration: 1.48,
          attack: 0.06,
          gain: 0.075,
        });
      }
      // Deep warm sub-bass root pulse
      scheduleTone(audioCtx, bus, {
        type: 'sine',
        freq: chord.bass,
        start: now,
        duration: 1.25,
        attack: 0.04,
        gain: 0.14,
      });
    } else {
      // Gentle off-beat pentatonic bell pluck + soft lo-fi brush tick
      scheduleTone(audioCtx, bus, {
        type: 'sine',
        freq: chord.melody,
        start: now + 0.08,
        duration: 0.58,
        attack: 0.02,
        gain: 0.065,
      });
      scheduleTone(audioCtx, bus, {
        type: 'triangle',
        freq: chord.notes[1],
        start: now + 0.42,
        duration: 0.36,
        attack: 0.015,
        gain: 0.042,
      });
    }
  }

  function updateBgmGain(fadeSec = 0.22) {
    if (!ctx || !bgmMasterGain) return;
    const now = Number(ctx.currentTime) || 0;
    const target = bgmPlaying && config.bgmEnabled && !isHidden()
      ? Math.max(0.0001, config.bgmVolume * 0.55)
      : 0.0001;
    cancelAndHold(bgmMasterGain.gain, now);
    setParam(bgmMasterGain.gain, bgmMasterGain.gain?.value ?? 0.0001, now);
    rampLin(bgmMasterGain.gain, target, now + Math.max(0.02, fadeSec));
  }

  function startBgm() {
    if (disposed || !config.bgmEnabled || !unlocked || isHidden()) return false;
    const audioCtx = ensureContext();
    if (!audioCtx) return false;
    if (audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') {
      try {
        Promise.resolve(audioCtx.resume()).catch(() => {});
      } catch {
        // Ignore resume rejection in restricted environments.
      }
    }
    ensureBgmBus(audioCtx);
    if (bgmPlaying) {
      updateBgmGain(0.18);
      return true;
    }
    bgmPlaying = true;
    updateBgmGain(0.45);
    playBgmBar();
    bgmTimer = scheduleInterval(playBgmBar, LOFI_STEP_MS);
    return true;
  }

  function stopBgm() {
    if (bgmTimer !== null) {
      unscheduleInterval(bgmTimer);
      bgmTimer = null;
    }
    const wasPlaying = bgmPlaying;
    bgmPlaying = false;
    if (ctx && bgmMasterGain) {
      updateBgmGain(0.18);
    }
    return wasPlaying;
  }

  function unlock() {
    if (disposed) return false;
    if (!unlocked && !hasUserGesture(win)) return false;
    unlocked = true;
    const audioCtx = ensureContext();
    if (!audioCtx) return false;
    if (audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') {
      try {
        Promise.resolve(audioCtx.resume()).catch(() => {});
      } catch {
        // Safe no-op on gesture failure.
      }
    }
    if (config.bgmEnabled && !bgmPlaying && !isHidden()) {
      startBgm();
    }
    return true;
  }

  // Keyboard paths use this instead of unlock(): constructing the AudioContext blocks the main thread for a one-off
  // 80-90 ms, so the key is handled first and the context is built right after, outside the key handler. The page's
  // user activation is sticky, so a context built there still starts without an autoplay warning.
  function unlockSoon() {
    if (disposed) return false;
    // Already built (or nothing to build): unlock() is only a resume / BGM check, keep it in line
    if (ctx || !getAudioContextCtor(win)) return unlock();
    if (!hasUserGesture(win)) return false;
    // Everything muted (the default): nothing can play, so no context is built at all. Turning sound on later
    // (a click in the audio popover) builds it there.
    if (!config.sfxEnabled && !config.bgmEnabled) {
      unlocked = true;
      return true;
    }
    if (unlockQueued) return true;
    unlockQueued = true;
    deferTask(() => {
      unlockQueued = false;
      const pending = queuedSfx;
      queuedSfx = [];
      if (disposed || !unlock()) return;
      // The effects the same key asked for while the context was on its way
      for (const kind of pending) playSfx(kind);
    });
    return true;
  }

  function playSfx(kind) {
    if (disposed || !config.sfxEnabled || config.sfxVolume <= 0) return false;
    const key = String(kind || '').trim();
    if (!VALID_SFX_KINDS.has(key)) return false;

    const nowMs = nowMsFn();
    const minGap = SFX_THROTTLE_MS[key] || 120;
    if (lastPlayedAt[key] !== undefined && nowMs - lastPlayedAt[key] < minGap) {
      return false;
    }

    // Never construct the context before unlock(): scripted SFX (footsteps, doors, couriers) fire without a gesture.
    if (!unlocked) {
      if (unlockQueued && queuedSfx.length < MAX_QUEUED_SFX && !queuedSfx.includes(key)) queuedSfx.push(key);
      return false;
    }
    const audioCtx = ensureContext();
    if (!audioCtx || audioCtx.state === 'closed') return false;
    if (audioCtx.state === 'suspended') {
      if (typeof audioCtx.resume === 'function') {
        try {
          Promise.resolve(audioCtx.resume()).catch(() => {});
        } catch {
          return false;
        }
      }
    }

    const dest = audioCtx.destination;
    if (!dest) return false;

    lastPlayedAt[key] = nowMs;
    const t0 = Number(audioCtx.currentTime) || 0;
    const vol = config.sfxVolume;

    if (key === 'footstep') {
      stepCounter += 1;
      const pitchShift = stepCounter % 2 === 0 ? 1.07 : 0.94;
      scheduleTone(audioCtx, dest, {
        type: 'triangle',
        freq: 168 * pitchShift,
        endFreq: 74 * pitchShift,
        start: t0,
        duration: 0.055,
        attack: 0.004,
        gain: 0.16 * vol,
        filterFreq: 640,
      });
      return true;
    }

    if (key === 'paper') {
      scheduleNoiseBurst(audioCtx, dest, t0, 0.075, 0.24 * vol, 1950);
      scheduleTone(audioCtx, dest, {
        type: 'triangle',
        freq: 520,
        endFreq: 310,
        start: t0 + 0.015,
        duration: 0.045,
        gain: 0.06 * vol,
      });
      return true;
    }

    if (key === 'stamp') {
      scheduleTone(audioCtx, dest, {
        type: 'sine',
        freq: 145,
        endFreq: 48,
        start: t0,
        duration: 0.095,
        attack: 0.003,
        gain: 0.3 * vol,
      });
      scheduleTone(audioCtx, dest, {
        type: 'square',
        freq: 840,
        endFreq: 380,
        start: t0 + 0.008,
        duration: 0.032,
        attack: 0.002,
        gain: 0.11 * vol,
        filterFreq: 1600,
      });
      return true;
    }

    if (key === 'coffee') {
      const notes = [523.25, 659.25, 783.99];
      for (let i = 0; i < notes.length; i += 1) {
        scheduleTone(audioCtx, dest, {
          type: 'sine',
          freq: notes[i],
          start: t0 + i * 0.055,
          duration: 0.14,
          attack: 0.01,
          gain: 0.14 * vol,
        });
      }
      return true;
    }

    if (key === 'door') {
      scheduleTone(audioCtx, dest, {
        type: 'triangle',
        freq: 659.25,
        start: t0,
        duration: 0.14,
        attack: 0.008,
        gain: 0.15 * vol,
      });
      scheduleTone(audioCtx, dest, {
        type: 'triangle',
        freq: 523.25,
        start: t0 + 0.1,
        duration: 0.18,
        attack: 0.008,
        gain: 0.14 * vol,
      });
      return true;
    }

    if (key === 'chime') {
      const triad = [523.25, 659.25, 783.99, 987.77];
      for (let i = 0; i < triad.length; i += 1) {
        scheduleTone(audioCtx, dest, {
          type: i % 2 === 0 ? 'triangle' : 'sine',
          freq: triad[i],
          start: t0 + i * 0.05,
          duration: 0.18,
          attack: 0.008,
          gain: 0.13 * vol,
        });
      }
      return true;
    }

    if (key === 'deploy') {
      const arp = [523.25, 659.25, 783.99, 987.77, 1046.5, 1318.51];
      for (let i = 0; i < arp.length; i += 1) {
        scheduleTone(audioCtx, dest, {
          type: i >= 4 ? 'sine' : 'triangle',
          freq: arp[i],
          start: t0 + i * 0.055,
          duration: 0.24,
          attack: 0.008,
          gain: 0.15 * vol,
        });
      }
      return true;
    }

    if (key === 'alert') {
      scheduleTone(audioCtx, dest, {
        type: 'sawtooth',
        freq: 466.16,
        start: t0,
        duration: 0.09,
        attack: 0.005,
        gain: 0.14 * vol,
        filterFreq: 1350,
      });
      scheduleTone(audioCtx, dest, {
        type: 'sawtooth',
        freq: 369.99,
        start: t0 + 0.11,
        duration: 0.13,
        attack: 0.005,
        gain: 0.15 * vol,
        filterFreq: 1250,
      });
      return true;
    }

    return false;
  }

  function setConfig(patch = {}) {
    if (disposed || !patch || typeof patch !== 'object') return getConfig();
    const prevBgm = config.bgmEnabled;
    config.sfxEnabled = readBool(patch, 'sfxEnabled', 'sfx_enabled', config.sfxEnabled);
    config.bgmEnabled = readBool(patch, 'bgmEnabled', 'bgm_enabled', config.bgmEnabled);
    config.sfxVolume = readVol(patch, 'sfxVolume', 'sfx_volume', config.sfxVolume);
    config.bgmVolume = readVol(patch, 'bgmVolume', 'bgm_volume', config.bgmVolume);

    if (!config.bgmEnabled) {
      stopBgm();
    } else if (!prevBgm && unlocked && !isHidden()) {
      startBgm();
    } else if (bgmPlaying) {
      updateBgmGain(0.15);
    }
    return getConfig();
  }

  function getConfig() {
    return {
      sfxEnabled: config.sfxEnabled,
      bgmEnabled: config.bgmEnabled,
      sfxVolume: config.sfxVolume,
      bgmVolume: config.bgmVolume,
      bgmPlaying,
      unlocked,
    };
  }

  function handleVisibilityChange() {
    if (disposed) return;
    if (isHidden()) {
      stopBgm();
    } else if (config.bgmEnabled && unlocked) {
      startBgm();
    }
  }

  const doc = win && win.document ? win.document : null;
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', handleVisibilityChange);
  }

  function dispose() {
    if (disposed) return;
    stopBgm();
    disposed = true;
    if (doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('visibilitychange', handleVisibilityChange);
    }
    for (const node of activeNodes) {
      try {
        if (typeof node.stop === 'function') node.stop();
      } catch {
        // Ignore already-stopped nodes.
      }
      try {
        if (typeof node.disconnect === 'function') node.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
    }
    activeNodes.clear();
    if (ctx && typeof ctx.close === 'function') {
      try {
        Promise.resolve(ctx.close()).catch(() => {});
      } catch {
        // Ignore close errors.
      }
    }
    ctx = null;
    bgmMasterGain = null;
    bgmFilter = null;
    noiseBuffer = null;
  }

  return {
    setConfig,
    getConfig,
    playSfx,
    startBgm,
    stopBgm,
    unlock,
    unlockSoon,
    dispose,
  };
}
