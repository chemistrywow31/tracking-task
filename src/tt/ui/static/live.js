// Live updates over Server-Sent Events with a 15-second polling fallback.
// The client only reports changes; it never redraws the page or touches forms itself.
// A burst of changes is reported once, after it settles: onChanged runs 500 ms after the latest change (each new
// change restarts the wait, so nothing is refetched while writes are still streaming in) and no later than 3 s after
// the first one, so a steady stream cannot starve the screen. While that call is still running (it usually refetches
// the view) further changes only mark one follow-up run instead of starting overlapping refreshes.
// The stream has a second, lighter report: `sense` means only agent heartbeats arrived and no task changed. That one
// goes to onSense (the caller refetches /api/sense, a few hundred bytes) and never to onChanged.

import { tryReadJsonResponse } from './http-json.js';

export const POLL_MS = 15000;
export const CHANGE_DEBOUNCE_MS = 500;
export const CHANGE_MAX_WAIT_MS = 3000;
export const SENSE_DEBOUNCE_MS = 250;
export const HIDDEN_CLOSE_MS = 10000;
export const ASSET_RELOAD_DELAY_MS = 800;
// The status probe and the polling request give up after this long. A connection that accepts and then never
// answers would otherwise leave the await pending forever: no next poll is scheduled and the page stops updating.
export const PROBE_TIMEOUT_MS = 4000;

// Runs `request(signal)` and rejects once `ms` has passed, aborting the request through the signal when the
// platform has AbortController. The clock covers everything `request` awaits (headers and body), and the timer is
// always cleared, so a request that answers in time leaves nothing behind.
// The server marks a sense snapshot stale when its sensor has been silent for this long (sense.py STALE_SENSOR_SEC).
export const SENSE_STALE_SEC = 180;

// A snapshot the page could not refresh (server away, request failing) keeps the stale_sensor flag it was fetched
// with. Age it so the workers and bots it lists stop being shown as working once nobody has vouched for them for
// SENSE_STALE_SEC. The age is the one the server measured (sensor_age_s) plus the time the snapshot has spent on
// the page (elapsedSec, from one monotonic clock): the server's timestamps are never compared with this device's
// clock, so a page opened from a machine whose clock is off does not turn a fresh reading stale. A server too old
// to send sensor_age_s had its flag right when it answered, so only the time on the page counts.
// Returns the same object when nothing changes, a flagged copy otherwise.
export function withClientSenseAge(sense, elapsedSec, limitSec = SENSE_STALE_SEC) {
  if (!sense || typeof sense !== 'object' || sense.stale_sensor === true) return sense;
  if (sense.last_sense_at == null) return sense;
  const elapsed = typeof elapsedSec === 'number' && Number.isFinite(elapsedSec) && elapsedSec > 0 ? elapsedSec : 0;
  const atFetch = typeof sense.sensor_age_s === 'number' && Number.isFinite(sense.sensor_age_s) && sense.sensor_age_s > 0
    ? sense.sensor_age_s
    : 0;
  if (atFetch + elapsed <= limitSec) return sense;
  return { ...sense, stale_sensor: true };
}

export async function withTimeout(request, {
  ms = PROBE_TIMEOUT_MS,
  setTimeoutImpl = (fn, wait) => setTimeout(fn, wait),
  clearTimeoutImpl = id => clearTimeout(id),
  AbortControllerCtor = globalThis.AbortController,
} = {}) {
  const controller = typeof AbortControllerCtor === 'function' ? new AbortControllerCtor() : null;
  let timer = null;
  const expired = new Promise((_, reject) => {
    timer = setTimeoutImpl(() => {
      timer = null;
      if (controller) controller.abort();
      reject(new Error('timeout'));
    }, ms);
  });
  try {
    return await Promise.race([(async () => request(controller ? controller.signal : undefined))(), expired]);
  } finally {
    if (timer != null) clearTimeoutImpl(timer);
  }
}

// The Office courier feed: one cursor over /api/office/handoffs for the whole page. `load(query)` fetches the feed
// with that query string and resolves to its JSON.
// - rebase() moves the cursor to the newest row and hands out nothing: whatever happened before the Office was
//   opened (page load, reload, coming back from another view) is history and is never replayed.
// - poll() hands out each row after the cursor once. A full page stops at its last row instead of jumping to the
//   newest id, so a burst larger than one page is continued by the next poll rather than dropped.
// - serverNowMs() is the local clock corrected by the feed's `now`, for judging how old a row's `happened_at` is.
export function createHandoffFeed({ load, limit = 30, nowMs = () => Date.now() } = {}) {
  let cursor = 0;
  let ready = false;
  let clockOffsetMs = 0;
  const noteClock = res => {
    const serverSec = Number(res?.now);
    if (serverSec > 0) clockOffsetMs = serverSec * 1000 - nowMs();
  };
  async function rebase() {
    ready = false;
    try {
      const res = await load('limit=1');
      noteClock(res);
      cursor = Number(res?.latest_id) || 0;
      ready = true;
    } catch { /* stays unready: the next poll starts over */ }
    return [];
  }
  async function poll() {
    if (!ready) return rebase();
    try {
      const res = await load(`since=${cursor}&limit=${limit}`);
      noteClock(res);
      const rows = Array.isArray(res?.handoffs) ? res.handoffs : [];
      const latest = Number(res?.latest_id) || 0;
      const next = rows.length >= limit ? Number(rows[rows.length - 1]?.id) || latest : latest;
      if (next > cursor) cursor = next;
      return rows;
    } catch {
      return [];
    }
  }
  return { rebase, poll, serverNowMs: () => nowMs() + clockOffsetMs, cursor: () => cursor };
}
const MAX_BACKOFF_MS = 30000;
const SVG_NS = 'http://www.w3.org/2000/svg';
const FULL_MESSAGE = '即時更新的連線已滿，畫面會改成每 15 秒自動更新。';

// 2 s, 4 s, 8 s, 16 s, then 30 s at most, each with ±20% jitter.
export function computeBackoffMs(attempt, rng = Math.random) {
  const base = Math.min(MAX_BACKOFF_MS, 2000 * 2 ** Math.max(0, attempt));
  return Math.round(base * (0.8 + 0.4 * rng()));
}

export function formatDisconnectMessage(seconds) {
  return `即時更新斷線，${Math.max(0, Math.ceil(seconds))} 秒後重連。你正在編的內容都還在。`;
}

const pad = n => String(n).padStart(2, '0');
export function formatClock(ts) {
  const d = new Date((ts + 8 * 3600) * 1000);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export function createAssetReloadGuard({
  isBusy = () => false,
  onNotice = () => {},
  onPendingChange = () => {},
  reload = () => {},
  setTimeoutImpl = (fn, ms) => setTimeout(fn, ms),
  clearTimeoutImpl = id => clearTimeout(id),
  delayMs = ASSET_RELOAD_DELAY_MS,
} = {}) {
  let initialAssetVer = null;
  let latestAssetVer = null;
  let pendingAssetReload = false;
  let reloadingForAsset = false;
  let timer = null;

  function triggerReload(immediate = false) {
    if (reloadingForAsset) return false;
    reloadingForAsset = true;
    pendingAssetReload = false;
    onPendingChange(false);
    if (timer != null) {
      clearTimeoutImpl(timer);
      timer = null;
    }
    if (immediate) {
      reload();
      return true;
    }
    onNotice('偵測到介面更新，正在載入新版…');
    timer = setTimeoutImpl(() => {
      timer = null;
      reload();
    }, delayMs);
    return true;
  }

  function handleAssetVersion(ver) {
    if (typeof ver !== 'string' || !ver) return 'ignored';
    if (initialAssetVer == null) {
      initialAssetVer = ver;
      latestAssetVer = ver;
      return 'initial';
    }
    latestAssetVer = ver;
    if (ver === initialAssetVer) return 'unchanged';
    if (reloadingForAsset) return 'reloading';
    if (isBusy()) {
      if (!pendingAssetReload) {
        pendingAssetReload = true;
        onPendingChange(true);
      }
      return 'deferred';
    }
    triggerReload(false);
    return 'reloading';
  }

  function flushIfIdle() {
    if (!pendingAssetReload || reloadingForAsset) return false;
    if (isBusy()) return false;
    return triggerReload(false);
  }

  function applyNow() {
    if (!pendingAssetReload && (initialAssetVer == null || latestAssetVer === initialAssetVer)) return false;
    return triggerReload(true);
  }

  function dispose() {
    if (timer != null) {
      clearTimeoutImpl(timer);
      timer = null;
    }
  }

  return {
    handleAssetVersion,
    flushIfIdle,
    applyNow,
    dispose,
    getState: () => ({ initialAssetVer, latestAssetVer, pendingAssetReload, reloadingForAsset }),
  };
}

export function createLiveClient({
  streamUrl = '/api/events', pollUrl = null, EventSourceCtor, fetchImpl, doc, win,
  onChanged = () => {}, onSense = () => {}, onStatus = () => {}, onAssetVersion = () => {},
  getLastRev = () => null, now = () => Date.now(), rng = Math.random, changeDebounceMs = CHANGE_DEBOUNCE_MS, changeMaxWaitMs = CHANGE_MAX_WAIT_MS,
  senseDebounceMs = SENSE_DEBOUNCE_MS, probeTimeoutMs = PROBE_TIMEOUT_MS,
  // Kept apart from win.setTimeout: these are per-request watchdogs, not part of the reconnect / poll schedule
  probeTimers = { setTimeoutImpl: (fn, ms) => setTimeout(fn, ms), clearTimeoutImpl: id => clearTimeout(id) },
}) {
  let source = null, state = 'idle', attempt = 0, lastRev = null, lastAt = null;
  let retryTimer = null, countdownTimer = null, pollTimer = null, hiddenTimer = null, retryAt = 0, stopped = true;
  // Coalesced change reporting. Kept apart from clearTimers(): a reconnect must not drop a change already seen.
  let changeTimer = null, changeFirstAt = null, changePending = null, changeRunning = false, changeAgain = false;
  // Heartbeat-only reports, coalesced the same way but with one short fixed wait.
  let senseTimer = null, sensePending = null, senseRunning = false;

  function scheduleChange() {
    if (stopped) return;
    const t = now();
    if (changeFirstAt == null) changeFirstAt = t;
    if (changeTimer != null) win.clearTimeout(changeTimer);
    const quiet = Math.max(0, changeDebounceMs);
    const latest = Math.max(0, changeFirstAt + Math.max(quiet, changeMaxWaitMs) - t);
    changeTimer = win.setTimeout(flushChange, Math.min(quiet, latest));
  }
  async function flushChange() {
    changeTimer = null;
    changeFirstAt = null;
    if (stopped || changePending == null) return;
    const payload = changePending;
    changePending = null;
    changeRunning = true;
    try {
      await onChanged(payload);
    } catch { /* the caller reports its own errors; live updates keep going */ }
    changeRunning = false;
    if (changeAgain) {
      changeAgain = false;
      scheduleChange();
    }
  }
  // Latest payload wins; at most one onChanged is in flight and at most one more is queued behind it.
  function reportChange(payload) {
    changePending = payload;
    // The coming onChanged reloads the sense data as part of its refresh, so a waiting sense report is redundant.
    if (senseTimer != null) { win.clearTimeout(senseTimer); senseTimer = null; }
    sensePending = null;
    if (changeRunning) { changeAgain = true; return; }
    scheduleChange();
  }

  async function flushSense() {
    senseTimer = null;
    if (stopped || sensePending == null || senseRunning) return;
    const payload = sensePending;
    sensePending = null;
    senseRunning = true;
    try {
      await onSense(payload);
    } catch { /* the caller reports its own errors; live updates keep going */ }
    senseRunning = false;
    if (!stopped && sensePending != null && senseTimer == null) senseTimer = win.setTimeout(flushSense, Math.max(0, senseDebounceMs));
  }
  // A heartbeat: at most one onSense in flight, the latest one queued behind it. Dropped while a change report is
  // still waiting to run, because that run fetches the sense data anyway.
  function reportSense(payload) {
    if (stopped || changePending != null) return;
    sensePending = payload;
    if (senseRunning || senseTimer != null) return;
    senseTimer = win.setTimeout(flushSense, Math.max(0, senseDebounceMs));
  }

  const status = extra => onStatus({ state, lastAt, ...(state === 'polling' ? { message: FULL_MESSAGE } : {}), ...extra });
  const clearTimers = () => {
    for (const t of [retryTimer, countdownTimer, pollTimer, hiddenTimer]) if (t) win.clearTimeout(t);
    retryTimer = countdownTimer = pollTimer = hiddenTimer = null;
  };
  const closeSource = () => { if (source) { source.close(); source = null; } };
  const seen = data => {
    lastAt = data && data.ts ? data.ts : Math.floor(now() / 1000);
    if (data && typeof data.asset_ver === 'string' && data.asset_ver) {
      onAssetVersion(data.asset_ver);
    }
    if (!data || data.rev == null) return;
    const known = lastRev ?? getLastRev();
    lastRev = data.rev;
    if (known != null && data.rev !== known) reportChange({ rev: data.rev, ts: lastAt });
  };
  // `sense` carries the unchanged content revision: it updates the clock and the asset version, never lastRev.
  const seenSense = data => {
    lastAt = data && data.ts ? data.ts : Math.floor(now() / 1000);
    if (data && typeof data.asset_ver === 'string' && data.asset_ver) {
      onAssetVersion(data.asset_ver);
    }
    reportSense({ rev: data && data.rev != null ? data.rev : null, ts: lastAt });
  };
  const parse = event => { try { return JSON.parse(event.data); } catch { return null; } };
  // Every fetch this client makes goes through here and is bounded by probeTimeoutMs
  const bounded = request => withTimeout(request, {
    ms: probeTimeoutMs,
    setTimeoutImpl: probeTimers.setTimeoutImpl,
    clearTimeoutImpl: probeTimers.clearTimeoutImpl,
    AbortControllerCtor: (win && win.AbortController) || globalThis.AbortController,
  });
  const withSignal = (opts, signal) => (signal ? { ...opts, signal } : opts);

  function tick() {
    const seconds = Math.max(0, Math.ceil((retryAt - now()) / 1000));
    status({ seconds, message: formatDisconnectMessage(seconds) });
    if (seconds > 0) countdownTimer = win.setTimeout(tick, 1000);
  }

  function scheduleRetry() {
    closeSource();
    if (stopped) return;
    const delay = computeBackoffMs(attempt++, rng);
    retryAt = now() + delay;
    state = 'reconnecting';
    retryTimer = win.setTimeout(connect, delay);
    tick();
  }

  async function poll() {
    pollTimer = null;
    if (stopped || state !== 'polling') return;
    try {
      if (pollUrl) {
        const since = encodeURIComponent(lastRev ?? getLastRev() ?? '');
        const data = await bounded(async signal => {
          const r = await fetchImpl(`${pollUrl}?since=${since}`, withSignal({ cache: 'no-store' }, signal));
          return (await tryReadJsonResponse(r)) ?? undefined;
        });
        if (data !== undefined) seen(data);
      } else {
        // No polling endpoint: let the caller refetch its own view.
        lastAt = Math.floor(now() / 1000);
        reportChange({ rev: null, ts: lastAt });
      }
      status({});
      // A slot may have freed up: a HEAD probe that is not 503 sends the page back to live streaming.
      const probe = fetchImpl
        ? await bounded(signal => fetchImpl(streamUrl, withSignal({ method: 'HEAD', cache: 'no-store' }, signal)))
        : null;
      if (probe && probe.ok && !stopped && state === 'polling') { attempt = 0; connect(); return; }
    } catch { /* a failed or timed-out request: keep polling */ }
    if (!stopped && state === 'polling') pollTimer = win.setTimeout(poll, POLL_MS);
  }

  function startPolling() {
    closeSource();
    state = 'polling';
    status({});
    pollTimer = win.setTimeout(poll, POLL_MS);
  }

  // EventSource hides the HTTP status, so a quick probe tells a full server (503) from a lost link.
  async function diagnose() {
    if (!fetchImpl) return scheduleRetry();
    try {
      const r = await bounded(signal => fetchImpl(streamUrl, withSignal({ method: 'HEAD', cache: 'no-store' }, signal)));
      if (r.status === 503) return startPolling();
    } catch { /* no answer within the timeout counts as offline too */ }
    scheduleRetry();
  }

  function connect() {
    clearTimers();
    closeSource();
    if (stopped) return;
    state = attempt ? 'reconnecting' : 'connecting';
    status({});
    source = new EventSourceCtor(streamUrl);
    source.addEventListener('hello', e => { attempt = 0; state = 'live'; seen(parse(e)); status({}); });
    source.addEventListener('changed', e => { seen(parse(e)); status({}); });
    source.addEventListener('sense', e => { seenSense(parse(e)); status({}); });
    source.addEventListener('reconnect', () => { attempt = 0; connect(); });
    source.onerror = () => { if (state !== 'paused' && !stopped) diagnose(); };
  }

  function onVisibility() {
    if (stopped) return;
    if (doc.hidden) {
      if (!hiddenTimer) hiddenTimer = win.setTimeout(() => {
        hiddenTimer = null;
        clearTimers();
        closeSource();
        state = 'paused';
        status({});
      }, HIDDEN_CLOSE_MS);
    } else {
      if (hiddenTimer) { win.clearTimeout(hiddenTimer); hiddenTimer = null; }
      if (state === 'paused') { attempt = 0; connect(); }
    }
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      doc.addEventListener('visibilitychange', onVisibility);
      connect();
    },
    stop() {
      stopped = true;
      clearTimers();
      if (changeTimer != null) { win.clearTimeout(changeTimer); changeTimer = null; }
      changeFirstAt = null;
      changePending = null;
      changeAgain = false;
      if (senseTimer != null) { win.clearTimeout(senseTimer); senseTimer = null; }
      sensePending = null;
      closeSource();
      doc.removeEventListener('visibilitychange', onVisibility);
      state = 'idle';
    },
    reconnectNow() { attempt = 0; connect(); },
    getState: () => ({ state, attempt, lastRev, lastAt }),
  };
}

function reconnectIcon(doc) {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('aria-hidden', 'true');
  const path = doc.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M13 3v3.5H9.5M13 6.5A5 5 0 1 0 13.4 10');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.5');
  path.setAttribute('stroke-linecap', 'round');
  svg.append(path);
  return svg;
}

const PILL = {
  idle: '即時更新未啟動', connecting: '連線中…', reconnecting: '重新連線中', polling: '每 15 秒更新', paused: '分頁在背景，已暫停',
};

// Top-bar pill and the page banner, from one status object.
export function renderLiveChrome({ pillEl, bannerEl, state, onRetry }) {
  const doc = pillEl.ownerDocument;
  const s = state || { state: 'idle' };
  pillEl.dataset.state = s.state;
  pillEl.textContent = s.state === 'live' ? `即時 ${s.lastAt ? formatClock(s.lastAt) : ''}`.trim() : PILL[s.state] || PILL.idle;
  if (!bannerEl) return;
  if (s.state === 'reconnecting' || s.state === 'polling') {
    const text = doc.createElement('span');
    text.textContent = s.message || formatDisconnectMessage(s.seconds || 0);
    const parts = [text];
    if (s.state === 'reconnecting' && onRetry) {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'tt-btn';
      button.append(reconnectIcon(doc), doc.createTextNode(' 立即重連'));
      button.addEventListener('click', onRetry);
      parts.push(button);
    }
    bannerEl.replaceChildren(...parts);
    bannerEl.hidden = false;
  } else {
    bannerEl.replaceChildren();
    bannerEl.hidden = true;
  }
}

// One owner-wait snapshot for the shell, the command deck and the people on the floor.
// A heartbeat that arrives during a read queues one follow-up. A successful action
// invalidates that read so a late response cannot put the card back.
export function createApprovalFeed(get) {
  let current = null, active = null, queued = false, force = false, version = 0;
  const listeners = new Set();
  const publish = data => {
    current = data;
    for (const fn of listeners) fn(data);
  };
  function refresh({ refresh = false } = {}) {
    force ||= refresh;
    if (active) {
      queued = true;
      return active;
    }
    active = (async () => {
      do {
        queued = false;
        const before = version, bypass = force;
        force = false;
        let data;
        try {
          data = await get('/api/office/blocked-asks' + (bypass ? '?refresh=1' : ''));
        } catch {
          data = { ...current, asks: current?.asks || [], stale: true };
        }
        if (before === version && Array.isArray(data?.asks)) publish(data);
      } while (queued);
      return current;
    })().finally(() => { active = null; });
    return active;
  }
  return {
    refresh,
    subscribe(fn) {
      listeners.add(fn);
      if (current) fn(current);
      return () => listeners.delete(fn);
    },
    remove(id) {
      version += 1;
      if (current) publish({ ...current, asks: current.asks.filter(a => a.ask_id !== id) });
    },
  };
}

export function approvalSource(a) {
  return ({
    runner_item: 'Orca Needs you', runner_gate: 'Orca 決策關卡', runner_worker: 'Orca Worker',
    cli_session: 'CLI Session', tt_decision: 'tt 決策', tt_review: 'tt 審核', tt_owner_wait: 'tt 待回覆',
  })[a.source || a.kind] || 'tt 任務';
}

export function approvalTarget(a) {
  const session = a.kind === 'cli_session' ? '#' + a.ask_id.slice(-6) : '';
  return [...new Set([a.bot_name, a.server, a.project || a.repo, a.worktree, a.harness, session,
    a.task_id || a.runner_task_id, a.item_number && '#' + a.item_number].filter(Boolean))].join(' · ');
}

export function approvalAge(since, now) {
  if (!(since > 0)) return '等待時間未知';
  const s = Math.max(0, Math.floor(now - since)), m = Math.floor(s / 60), h = Math.floor(m / 60);
  if (h >= 24) return `已等 ${Math.floor(h / 24)} 天 ${h % 24} 時`;
  if (h) return `已等 ${h} 時 ${m % 60} 分`;
  return m ? `已等 ${m} 分 ${s % 60} 秒` : `已等 ${s} 秒`;
}
