// Unit tests for src/tt/ui/static/office/office-audio.js
// Covers opt-in mute defaults, config updates, throttling, all 8 SFX kinds,
// Lo-Fi BGM start/stop/visibility-pause/dispose with mock WebAudio & headless no-op safety.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { createOfficeAudio, SFX_KINDS } from '../../../src/tt/ui/static/office/office-audio.js';
import { readOfficeViewFamily } from './office_view_family.mjs';

function createMockAudioEnv() {
  const oscCalls = [];
  const noiseCalls = [];
  const filterCalls = [];
  const gainNodes = [];
  let resumed = 0;
  let closed = 0;

  class MockParam {
    constructor(v = 0) {
      this.value = v;
      this.events = [];
    }
    setValueAtTime(v, t) { this.value = v; this.events.push(['set', v, t]); }
    linearRampToValueAtTime(v, t) { this.value = v; this.events.push(['lin', v, t]); }
    exponentialRampToValueAtTime(v, t) { this.value = v; this.events.push(['exp', v, t]); }
    cancelScheduledValues(t) { this.events.push(['cancel', t]); }
  }

  class MockAudioContext {
    constructor() {
      this.state = 'suspended';
      this.currentTime = 1.0;
      this.sampleRate = 44100;
      this.destination = { kind: 'destination' };
    }
    resume() {
      resumed += 1;
      this.state = 'running';
      return Promise.resolve();
    }
    close() {
      closed += 1;
      this.state = 'closed';
      return Promise.resolve();
    }
    createGain() {
      const g = {
        gain: new MockParam(1),
        connectedTo: [],
        connect(dest) { this.connectedTo.push(dest); },
        disconnect() {},
      };
      gainNodes.push(g);
      return g;
    }
    createBiquadFilter() {
      const f = {
        type: 'lowpass',
        frequency: new MockParam(1000),
        Q: new MockParam(1),
        connectedTo: [],
        connect(dest) { this.connectedTo.push(dest); },
        disconnect() {},
      };
      filterCalls.push(f);
      return f;
    }
    createOscillator() {
      const osc = {
        type: 'sine',
        frequency: new MockParam(440),
        startedAt: null,
        stoppedAt: null,
        onended: null,
        connect() {},
        disconnect() {},
        start(t) { this.startedAt = t; },
        stop(t) { this.stoppedAt = t; },
      };
      oscCalls.push(osc);
      return osc;
    }
    createBuffer(channels, length, sampleRate) {
      const data = new Float32Array(length);
      return { channels, length, sampleRate, getChannelData: () => data };
    }
    createBufferSource() {
      const src = {
        buffer: null,
        startedAt: null,
        stoppedAt: null,
        onended: null,
        connect() {},
        disconnect() {},
        start(t) { this.startedAt = t; },
        stop(t) { this.stoppedAt = t; },
      };
      noiseCalls.push(src);
      return src;
    }
  }

  const listeners = new Map();
  const doc = {
    hidden: false,
    addEventListener(ev, fn) { listeners.set(ev, fn); },
    removeEventListener(ev, fn) { if (listeners.get(ev) === fn) listeners.delete(ev); },
    emitVisibility(hidden) {
      this.hidden = hidden;
      const fn = listeners.get('visibilitychange');
      if (fn) fn();
    },
  };

  let timerSeq = 0;
  const timers = new Map();
  const win = {
    AudioContext: MockAudioContext,
    document: doc,
    setInterval(fn, ms) {
      timerSeq += 1;
      timers.set(timerSeq, { fn, ms });
      return timerSeq;
    },
    clearInterval(id) {
      timers.delete(id);
    },
  };

  return {
    win,
    doc,
    timers,
    oscCalls,
    noiseCalls,
    filterCalls,
    gainNodes,
    get resumed() { return resumed; },
    get closed() { return closed; },
    listeners,
  };
}

test('office-audio: safe no-op in headless Node when AudioContext is absent', () => {
  const audio = createOfficeAudio({ sfxEnabled: true, bgmEnabled: true, win: {} });
  assert.equal(audio.getConfig().sfxEnabled, true);
  assert.equal(audio.getConfig().bgmEnabled, true);
  assert.equal(audio.unlock(), false);
  assert.equal(audio.startBgm(), false);
  for (const kind of SFX_KINDS) {
    assert.equal(audio.playSfx(kind), false);
  }
  assert.equal(audio.stopBgm(), false);
  audio.dispose();
  // Repeated dispose is idempotent
  audio.dispose();
});

test('office-audio: defaults muted, clamps volumes, accepts snake_case & camelCase config', () => {
  const env = createMockAudioEnv();
  const audio = createOfficeAudio({ win: env.win });
  const init = audio.getConfig();
  assert.equal(init.sfxEnabled, false);
  assert.equal(init.bgmEnabled, false);
  assert.equal(init.sfxVolume, 0.6);
  assert.equal(init.bgmVolume, 0.35);

  // Muted by default -> playSfx and startBgm are strictly blocked
  audio.unlock();
  assert.equal(audio.playSfx('chime'), false);
  assert.equal(audio.startBgm(), false);
  assert.equal(env.oscCalls.length, 0);

  const next = audio.setConfig({
    sfx_enabled: true,
    bgm_enabled: false,
    sfx_volume: 1.8,
    bgm_volume: -0.5,
  });
  assert.equal(next.sfxEnabled, true);
  assert.equal(next.bgmEnabled, false);
  assert.equal(next.sfxVolume, 1);
  assert.equal(next.bgmVolume, 0);
  audio.dispose();
});

test('office-audio: plays all 8 SFX kinds cleanly with throttling & zero distortion', () => {
  const env = createMockAudioEnv();
  let clock = 1000;
  const audio = createOfficeAudio({
    sfxEnabled: true,
    bgmEnabled: false,
    sfxVolume: 0.7,
    win: env.win,
    nowMs: () => clock,
  });

  // Before unlock(), suspended AudioContext refuses playback safely
  assert.equal(audio.playSfx('footstep'), false);
  assert.equal(audio.unlock(), true);
  assert.equal(env.resumed, 1);

  // Every SFX kind plays cleanly
  for (const kind of SFX_KINDS) {
    clock += 500;
    const beforeOsc = env.oscCalls.length;
    const beforeNoise = env.noiseCalls.length;
    assert.equal(audio.playSfx(kind), true, `SFX ${kind} should play`);
    assert.ok(
      env.oscCalls.length > beforeOsc || env.noiseCalls.length > beforeNoise,
      `SFX ${kind} should schedule synth nodes`,
    );
  }
  assert.ok(env.noiseCalls.length >= 1, 'paper SFX should schedule noise buffer source');

  // Unknown SFX kind is ignored safely
  assert.equal(audio.playSfx('nonexistent_sfx'), false);

  // Rapid footstep throttling prevents distortion
  clock += 500;
  assert.equal(audio.playSfx('footstep'), true);
  clock += 40;
  assert.equal(audio.playSfx('footstep'), false, 'rapid footstep within throttle window should skip');
  clock += 200;
  assert.equal(audio.playSfx('footstep'), true, 'footstep after throttle window should play');

  audio.dispose();
  assert.equal(env.closed, 1);
  assert.equal(audio.playSfx('chime'), false, 'disposed audio never plays');
});

test('office-audio: Lo-Fi BGM starts only after opt-in + unlock, pauses when hidden, stops cleanly', () => {
  const env = createMockAudioEnv();
  const audio = createOfficeAudio({
    sfxEnabled: false,
    bgmEnabled: true,
    bgmVolume: 0.4,
    win: env.win,
  });

  // Strict opt-in requires user gesture unlock before starting BGM
  assert.equal(audio.startBgm(), false);
  assert.equal(env.timers.size, 0);

  // Unlock automatically starts opted-in BGM
  assert.equal(audio.unlock(), true);
  assert.equal(audio.getConfig().bgmPlaying, true);
  assert.equal(env.timers.size, 1);
  const oscAfterFirstBar = env.oscCalls.length;
  assert.ok(oscAfterFirstBar >= 5, 'initial Lo-Fi chord bar should synthesize chord + bass');

  // Step the BGM interval once to verify alternating melodic bar
  const [entry] = [...env.timers.values()];
  entry.fn();
  assert.ok(env.oscCalls.length > oscAfterFirstBar, 'second Lo-Fi bar should synthesize melody notes');

  // Tab hidden pauses BGM cleanly; visible resumes it
  env.doc.emitVisibility(true);
  assert.equal(audio.getConfig().bgmPlaying, false);
  assert.equal(env.timers.size, 0);

  env.doc.emitVisibility(false);
  assert.equal(audio.getConfig().bgmPlaying, true);
  assert.equal(env.timers.size, 1);

  // Toggling bgmEnabled off via setConfig stops BGM immediately
  audio.setConfig({ bgmEnabled: false });
  assert.equal(audio.getConfig().bgmPlaying, false);
  assert.equal(env.timers.size, 0);

  audio.dispose();
  assert.equal(env.listeners.size, 0, 'visibility listener cleaned up on dispose');
});

test('office-audio PR-4a F4: unlockSoon() builds the AudioContext after the key handler, never inside it', () => {
  const env = createMockAudioEnv();
  let built = 0;
  class CountingContext extends env.win.AudioContext {
    constructor() { super(); built += 1; }
  }
  env.win.AudioContext = CountingContext;
  const deferred = [];
  let clock = 1000;
  const audio = createOfficeAudio({
    sfxEnabled: true, bgmEnabled: true, sfxVolume: 0.7, win: env.win, nowMs: () => clock,
    defer: fn => { deferred.push(fn); },
  });

  // The key handler: nothing is constructed or resumed in line, the build is queued exactly once
  assert.equal(audio.unlockSoon(), true);
  assert.equal(built, 0, 'no AudioContext in the synchronous key path');
  assert.equal(env.resumed, 0);
  assert.equal(deferred.length, 1);
  assert.equal(audio.getConfig().unlocked, false);
  // Held keys / more keys before the deferred task: still one pending build
  audio.unlockSoon();
  audio.unlockSoon();
  assert.equal(deferred.length, 1);
  // Effects asked for by that same key wait for the context (bounded, one per kind)
  assert.equal(audio.playSfx('chime'), false);
  assert.equal(audio.playSfx('chime'), false);
  assert.equal(audio.playSfx('stamp'), false);
  assert.equal(env.oscCalls.length + env.noiseCalls.length, 0);

  // The deferred task: one context, resumed, BGM started, the waiting effects played once each
  deferred.shift()();
  assert.equal(built, 1);
  assert.equal(env.resumed, 1);
  assert.equal(audio.getConfig().unlocked, true);
  assert.equal(audio.getConfig().bgmPlaying, true);
  const afterReplay = env.oscCalls.length + env.noiseCalls.length;
  assert.ok(afterReplay > 0, 'queued effects are played once the context exists');

  // From here on the key path is the plain cheap unlock: nothing more is deferred or constructed
  assert.equal(audio.unlockSoon(), true);
  assert.equal(deferred.length, 0);
  assert.equal(built, 1);
  clock += 2000;
  assert.equal(audio.playSfx('chime'), true);
  audio.dispose();

  // Left the Office before the deferred task ran: it builds nothing
  const late = [];
  const gone = createOfficeAudio({ sfxEnabled: true, win: env.win, defer: fn => { late.push(fn); } });
  assert.equal(gone.unlockSoon(), true);
  gone.playSfx('chime');
  gone.dispose();
  late.shift()();
  assert.equal(built, 1, 'a disposed instance never constructs a context');
  assert.equal(gone.unlockSoon(), false);

  // Everything muted (the default): the key path never builds a context; switching sound on afterwards does
  const mutedTasks = [];
  const muted = createOfficeAudio({ win: env.win, nowMs: () => clock, defer: fn => { mutedTasks.push(fn); } });
  assert.equal(muted.unlockSoon(), true);
  assert.equal(mutedTasks.length, 0);
  assert.equal(built, 1, 'muted audio costs the first key nothing');
  assert.equal(muted.getConfig().unlocked, true);
  muted.setConfig({ sfxEnabled: true, sfxVolume: 0.5 });
  assert.equal(muted.playSfx('chime'), true, 'sound switched on after the key plays straight away');
  assert.equal(built, 2);
  muted.dispose();
  built = 1;

  // No real gesture yet (scripted key): nothing is queued, so no autoplay warning can follow
  const noGesture = [];
  const quietWin = { ...env.win, navigator: { userActivation: { hasBeenActive: false } } };
  const quiet = createOfficeAudio({ sfxEnabled: true, win: quietWin, defer: fn => { noGesture.push(fn); } });
  assert.equal(quiet.unlockSoon(), false);
  assert.equal(noGesture.length, 0);
  quiet.dispose();

  // Default scheduling: an idle slot when the host offers one, else the next task; never in line
  const idle = [];
  const idleWin = { ...env.win, requestIdleCallback: (fn, o) => { idle.push([fn, o]); }, setTimeout: () => { throw new Error('idle callback preferred'); } };
  const viaIdle = createOfficeAudio({ sfxEnabled: true, win: idleWin });
  assert.equal(viaIdle.unlockSoon(), true);
  assert.equal(built, 1);
  assert.equal(idle.length, 1);
  assert.ok(idle[0][1].timeout > 0 && idle[0][1].timeout <= 500, 'the idle wait is bounded');
  idle[0][0]({ didTimeout: false, timeRemaining: () => 10 });
  assert.equal(built, 2);
  viaIdle.dispose();
  const tasks = [];
  const timeoutWin = { ...env.win, setTimeout: (fn, ms) => { tasks.push([fn, ms]); } };
  const viaTimeout = createOfficeAudio({ sfxEnabled: true, win: timeoutWin });
  assert.equal(viaTimeout.unlockSoon(), true);
  assert.equal(built, 2);
  assert.deepEqual(tasks.map(t => t[1]), [0]);
  tasks[0][0]();
  assert.equal(built, 3);
  viaTimeout.dispose();

  // office-view: every unlock on the keyboard path goes through unlockSoon(); pointer paths keep the direct unlock
  const view = readOfficeViewFamily();
  const start = view.indexOf('  function onKeyDown(ev) {');
  assert.ok(start > 0);
  const handler = view.slice(start, view.indexOf('\n  }\n', start));
  assert.equal(/audio\.unlock\(\)/.test(handler), false, 'no synchronous AudioContext build in onKeyDown');
  assert.ok((handler.match(/audio\.unlockSoon\(\)/g) || []).length >= 7);
  assert.ok(/audio\.unlock\(\)/.test(view.slice(0, start)), 'click handlers still unlock directly');
});

test('office-audio hygiene: zero external URLs, zero innerHTML, zero Unicode So emoji', () => {
  const src = readFileSync(new URL('../../../src/tt/ui/static/office/office-audio.js', import.meta.url), 'utf8');
  assert.equal(/https?:\/\//i.test(src), false, 'zero external URLs');
  assert.equal(/\binnerHTML\b/.test(src), false, 'zero innerHTML');
  assert.equal(/\p{So}/u.test(src), false, 'zero Unicode So emoji symbols');
});
