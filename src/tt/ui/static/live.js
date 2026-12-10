// Live updates over Server-Sent Events with a 15-second polling fallback.
// The client only reports changes; it never redraws the page or touches forms itself.

export const POLL_MS = 15000;
export const HIDDEN_CLOSE_MS = 10000;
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

export function createLiveClient({
  streamUrl = '/api/events', pollUrl = null, EventSourceCtor, fetchImpl, doc, win,
  onChanged = () => {}, onStatus = () => {}, getLastRev = () => null, now = () => Date.now(), rng = Math.random,
}) {
  let source = null, state = 'idle', attempt = 0, lastRev = null, lastAt = null;
  let retryTimer = null, countdownTimer = null, pollTimer = null, hiddenTimer = null, retryAt = 0, stopped = true;

  const status = extra => onStatus({ state, lastAt, ...(state === 'polling' ? { message: FULL_MESSAGE } : {}), ...extra });
  const clearTimers = () => {
    for (const t of [retryTimer, countdownTimer, pollTimer, hiddenTimer]) if (t) win.clearTimeout(t);
    retryTimer = countdownTimer = pollTimer = hiddenTimer = null;
  };
  const closeSource = () => { if (source) { source.close(); source = null; } };
  const seen = data => {
    lastAt = data && data.ts ? data.ts : Math.floor(now() / 1000);
    if (!data || data.rev == null) return;
    const known = lastRev ?? getLastRev();
    lastRev = data.rev;
    if (known != null && data.rev !== known) onChanged({ rev: data.rev, ts: lastAt });
  };
  const parse = event => { try { return JSON.parse(event.data); } catch { return null; } };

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
        const r = await fetchImpl(`${pollUrl}?since=${since}`, { cache: 'no-store' });
        if (r.ok) seen(await r.json());
      } else {
        // No polling endpoint: let the caller refetch its own view.
        lastAt = Math.floor(now() / 1000);
        onChanged({ rev: null, ts: lastAt });
      }
      status({});
      // A slot may have freed up: a HEAD probe that is not 503 sends the page back to live streaming.
      const probe = fetchImpl ? await fetchImpl(streamUrl, { method: 'HEAD', cache: 'no-store' }) : null;
      if (probe && probe.ok && !stopped && state === 'polling') { attempt = 0; connect(); return; }
    } catch { /* keep polling */ }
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
      const r = await fetchImpl(streamUrl, { method: 'HEAD', cache: 'no-store' });
      if (r.status === 503) return startPolling();
    } catch { /* treat as offline */ }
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
