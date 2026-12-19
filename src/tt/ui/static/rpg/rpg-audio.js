// Zero-Asset Procedural Web Audio Magitech SFX Engine for tt RPG Mode (?view=rpg).
// Pure Web Audio API (zero audio files, zero external URLs, zero Unicode So emoji).
// Safe no-op in headless/Node environments and muted until user gesture or explicit unlock.

export const SFX_NAMES = Object.freeze([
  'blade_slash',
  'dash_cut',
  'rail_shot',
  'card_throw',
  'lightning_chain',
  'ground_slam',
  'ult_sever',
  'shield_shatter',
  'loot_chime',
  'level_up',
  'rally_chime',
]);

const SFX_ALIASES = Object.freeze({
  cyclone_slash: 'blade_slash',
  phase_dash: 'dash_cut',
  scythe_reap: 'dash_cut',
  rapier_pierce: 'rail_shot',
  missile_fan: 'card_throw',
  chain_lightning: 'lightning_chain',
  volt_ricochet: 'lightning_chain',
  heavy_punch: 'ground_slam',
  aoe_detonate: 'ground_slam',
  meteor_drop: 'ground_slam',
  sigil_blast: 'ult_sever',
  seal_shatter: 'shield_shatter',
  wild_kill: 'loot_chime',
  mimic_kill: 'loot_chime',
  ship_reward: 'loot_chime',
  job_evolution: 'level_up',
  hype_burst: 'rally_chime',
  drone_deploy: 'rally_chime',
  spire_summon: 'rally_chime',
  bounty_scroll: 'card_throw',
  airship_depart: 'rally_chime',
  cursed_alert: 'ground_slam',
  seal_stamp: 'rally_chime',
  melee_arc: 'blade_slash',
  line_pierce: 'rail_shot',
  projectile_homing: 'card_throw',
  chain_jump: 'lightning_chain',
  aoe_ground: 'ground_slam',
  dash_strike: 'dash_cut',
  aura_buff: 'rally_chime',
  summon_unit: 'rally_chime',
});

function getAudioCtor() {
  if (typeof globalThis === 'undefined') return null;
  return globalThis.AudioContext || globalThis.webkitAudioContext || null;
}

export function createRpgAudio(options = {}) {
  let enabled = options.enabled !== false;
  let volume = Math.max(0, Math.min(1, Number(options.volume ?? 0.45)));
  let unlocked = false;
  let ctx = null;
  let masterGain = null;
  let noiseBuffer = null;
  let resumePending = false;
  const lastPlayedMs = new Map();

  // resume() returns a Promise: outside a user gesture the browser rejects it (autoplay policy), and a context
  // that was closed rejects it with InvalidStateError. A try/catch sees neither, so the rejection is taken here.
  // One call at a time, never on a closed context, and only from unlock(): play() does not ask again on every
  // cue, which is what filled the console while the context sat suspended.
  function requestResume(ac) {
    if (!ac || ac.state !== 'suspended' || resumePending || typeof ac.resume !== 'function') return;
    let pending = null;
    try {
      pending = ac.resume();
    } catch {
      return;
    }
    if (pending && typeof pending.then === 'function') {
      resumePending = true;
      pending.then(
        () => { resumePending = false; },
        () => { resumePending = false; },
      );
    }
  }

  function ensureContext() {
    if (!enabled) return null;
    const Ctor = getAudioCtor();
    if (!Ctor) return null;
    if (ctx && ctx.state === 'closed') {
      // Closed behind our back: it can never play or resume again, so start over with a fresh one
      ctx = null;
      masterGain = null;
      noiseBuffer = null;
      resumePending = false;
    }
    if (!ctx) {
      try {
        ctx = new Ctor();
        masterGain = ctx.createGain();
        masterGain.gain.value = volume;
        masterGain.connect(ctx.destination);
      } catch {
        ctx = null;
        masterGain = null;
        return null;
      }
    }
    return ctx;
  }

  function getNoiseBuffer(ac) {
    if (noiseBuffer && noiseBuffer.sampleRate === ac.sampleRate) return noiseBuffer;
    const len = Math.max(1, Math.floor(ac.sampleRate * 0.45));
    const buf = ac.createBuffer(1, len, ac.sampleRate);
    const data = buf.getChannelData(0);
    let seed = 0x51a7c3;
    for (let i = 0; i < len; i += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      data[i] = (seed / 2147483648) - 1;
    }
    noiseBuffer = buf;
    return buf;
  }

  function playTone(ac, {
    type = 'triangle',
    startFreq = 440,
    endFreq = 440,
    startOffset = 0,
    duration = 0.14,
    gain = 0.25,
    attack = 0.008,
  }) {
    const t0 = ac.currentTime + startOffset;
    const t1 = t0 + Math.max(0.02, duration);
    const osc = ac.createOscillator();
    const g = ac.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(25, startFreq), t0);
    if (Math.abs(endFreq - startFreq) > 1) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(25, endFreq), t1);
    }
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(Math.max(0.0001, gain), t0 + Math.min(attack, duration * 0.4));
    g.gain.exponentialRampToValueAtTime(0.0001, t1);
    osc.connect(g);
    g.connect(masterGain);
    osc.start(t0);
    osc.stop(t1 + 0.01);
  }

  function playNoise(ac, {
    filterType = 'bandpass',
    startFreq = 1600,
    endFreq = 600,
    q = 1.4,
    startOffset = 0,
    duration = 0.12,
    gain = 0.22,
  }) {
    const t0 = ac.currentTime + startOffset;
    const t1 = t0 + Math.max(0.02, duration);
    const src = ac.createBufferSource();
    src.buffer = getNoiseBuffer(ac);
    const filter = ac.createBiquadFilter();
    filter.type = filterType;
    filter.Q.value = q;
    filter.frequency.setValueAtTime(Math.max(40, startFreq), t0);
    if (Math.abs(endFreq - startFreq) > 1) {
      filter.frequency.exponentialRampToValueAtTime(Math.max(40, endFreq), t1);
    }
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(Math.max(0.0001, gain), t0 + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t1);
    src.connect(filter);
    filter.connect(g);
    g.connect(masterGain);
    src.start(t0);
    src.stop(t1 + 0.01);
  }

  function synthesize(ac, cue, rawName) {
    switch (cue) {
      case 'blade_slash':
        playNoise(ac, { filterType: 'bandpass', startFreq: 3400, endFreq: 950, q: 1.8, duration: 0.11, gain: 0.22 });
        playTone(ac, { type: 'sawtooth', startFreq: 880, endFreq: 310, duration: 0.09, gain: 0.14 });
        playTone(ac, { type: 'sine', startFreq: 1620, endFreq: 1180, duration: 0.08, gain: 0.09, startOffset: 0.01 });
        break;

      case 'dash_cut':
        playNoise(ac, { filterType: 'highpass', startFreq: 2200, endFreq: 5400, q: 1.2, duration: 0.12, gain: 0.2 });
        playTone(ac, { type: 'sawtooth', startFreq: 1240, endFreq: 220, duration: 0.14, gain: 0.18 });
        playTone(ac, { type: 'triangle', startFreq: 520, endFreq: 1480, duration: 0.09, gain: 0.12, startOffset: 0.02 });
        break;

      case 'rail_shot':
        playNoise(ac, { filterType: 'bandpass', startFreq: 4200, endFreq: 800, q: 2.2, duration: 0.15, gain: 0.24 });
        playTone(ac, { type: 'square', startFreq: 1480, endFreq: 190, duration: 0.16, gain: 0.16 });
        playTone(ac, { type: 'sine', startFreq: 220, endFreq: 75, duration: 0.14, gain: 0.2 });
        break;

      case 'card_throw':
        playTone(ac, { type: 'triangle', startFreq: 1120, endFreq: 1680, duration: 0.06, gain: 0.12, startOffset: 0 });
        playTone(ac, { type: 'triangle', startFreq: 1380, endFreq: 1960, duration: 0.06, gain: 0.11, startOffset: 0.04 });
        playTone(ac, { type: 'sine', startFreq: 1760, endFreq: 2240, duration: 0.07, gain: 0.1, startOffset: 0.08 });
        break;

      case 'lightning_chain':
        for (let i = 0; i < 4; i += 1) {
          const off = i * 0.036;
          playTone(ac, {
            type: 'sawtooth',
            startFreq: 1300 + i * 260,
            endFreq: 420 + i * 110,
            duration: 0.055,
            gain: 0.13,
            startOffset: off,
          });
          playNoise(ac, { filterType: 'highpass', startFreq: 3800, endFreq: 1900, duration: 0.04, gain: 0.15, startOffset: off });
        }
        break;

      case 'ground_slam':
        playTone(ac, { type: 'sine', startFreq: 155, endFreq: 38, duration: 0.28, gain: 0.34 });
        playTone(ac, { type: 'triangle', startFreq: 240, endFreq: 62, duration: 0.22, gain: 0.2 });
        playNoise(ac, { filterType: 'lowpass', startFreq: 950, endFreq: 180, q: 1.0, duration: 0.24, gain: 0.26 });
        break;

      case 'ult_sever':
        // Power swell -> dimensional shear -> deep impact
        playTone(ac, { type: 'sine', startFreq: 220, endFreq: 880, duration: 0.14, gain: 0.18, startOffset: 0 });
        playNoise(ac, { filterType: 'bandpass', startFreq: 4800, endFreq: 680, q: 2.0, duration: 0.26, gain: 0.28, startOffset: 0.1 });
        playTone(ac, { type: 'sawtooth', startFreq: 1760, endFreq: 210, duration: 0.28, gain: 0.2, startOffset: 0.1 });
        playTone(ac, { type: 'sine', startFreq: 140, endFreq: 36, duration: 0.36, gain: 0.34, startOffset: 0.12 });
        break;

      case 'shield_shatter':
        playNoise(ac, { filterType: 'highpass', startFreq: 3200, endFreq: 6400, q: 1.5, duration: 0.16, gain: 0.24 });
        [1567, 2093, 2637, 3136].forEach((freq, i) => {
          playTone(ac, {
            type: 'triangle',
            startFreq: freq,
            endFreq: freq * 0.72,
            duration: 0.14,
            gain: 0.11,
            startOffset: i * 0.018,
          });
        });
        break;

      case 'loot_chime': {
        const notes = rawName === 'mimic_kill' || rawName === 'ship_reward'
          ? [523.25, 659.25, 783.99, 1046.5, 1318.5]
          : [587.33, 783.99, 1174.66];
        notes.forEach((freq, i) => {
          playTone(ac, {
            type: 'triangle',
            startFreq: freq,
            endFreq: freq * 1.01,
            duration: 0.18,
            gain: 0.14,
            startOffset: i * 0.055,
          });
        });
        break;
      }

      case 'level_up': {
        const chord = rawName === 'job_evolution'
          ? [440, 554.37, 659.25, 880, 1108.73, 1318.5]
          : [523.25, 659.25, 783.99, 1046.5];
        chord.forEach((freq, i) => {
          playTone(ac, {
            type: 'triangle',
            startFreq: freq,
            endFreq: freq,
            duration: 0.28,
            gain: 0.16,
            startOffset: i * 0.065,
          });
          playTone(ac, {
            type: 'sine',
            startFreq: freq * 2,
            endFreq: freq * 2,
            duration: 0.22,
            gain: 0.06,
            startOffset: i * 0.065 + 0.015,
          });
        });
        break;
      }

      case 'rally_chime':
      default:
        playTone(ac, { type: 'triangle', startFreq: 493.88, endFreq: 493.88, duration: 0.15, gain: 0.14, startOffset: 0 });
        playTone(ac, { type: 'triangle', startFreq: 739.99, endFreq: 739.99, duration: 0.22, gain: 0.16, startOffset: 0.07 });
        playTone(ac, { type: 'sine', startFreq: 987.77, endFreq: 987.77, duration: 0.26, gain: 0.1, startOffset: 0.13 });
        break;
    }
  }

  function play(name) {
    if (!enabled || !unlocked) return false;
    const rawName = String(name || '');
    const cue = SFX_NAMES.includes(rawName) ? rawName : (SFX_ALIASES[rawName] || 'blade_slash');
    const now = Date.now();
    const prev = lastPlayedMs.get(cue) || 0;
    if (now - prev < 48) return false;
    lastPlayedMs.set(cue, now);

    const ac = ensureContext();
    if (!ac) return false;
    // Still suspended (no gesture yet, or the resume is on its way): skip the cue. Notes queued on a suspended
    // context would all sound at once the moment it wakes up.
    if (ac.state === 'suspended') return false;
    try {
      synthesize(ac, cue, rawName);
      return true;
    } catch {
      return false;
    }
  }

  function unlock() {
    unlocked = true;
    const ac = ensureContext();
    requestResume(ac);
    return Boolean(ac);
  }

  function setEnabled(next) {
    enabled = Boolean(next);
    if (masterGain && ctx) {
      masterGain.gain.setValueAtTime(enabled ? volume : 0.0001, ctx.currentTime);
    }
    return enabled;
  }

  function toggle() {
    return setEnabled(!enabled);
  }

  function setVolume(nextVol) {
    volume = Math.max(0, Math.min(1, Number(nextVol) || 0));
    if (masterGain && ctx && enabled) {
      masterGain.gain.setValueAtTime(volume, ctx.currentTime);
    }
    return volume;
  }

  function dispose() {
    lastPlayedMs.clear();
    if (ctx && ctx.state !== 'closed' && typeof ctx.close === 'function') {
      try {
        const closing = ctx.close();
        if (closing && typeof closing.then === 'function') closing.then(() => {}, () => {});
      } catch {
        // Ignore
      }
    }
    resumePending = false;
    ctx = null;
    masterGain = null;
    noiseBuffer = null;
  }

  return {
    play,
    unlock,
    setEnabled,
    toggle,
    setVolume,
    isEnabled: () => enabled,
    isUnlocked: () => unlocked,
    getVolume: () => volume,
    dispose,
  };
}
