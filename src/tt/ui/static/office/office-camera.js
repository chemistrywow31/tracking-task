// Game Camera & Interactive Minimap Math for tt Office World.
// Pure native ES Module (zero external deps, zero DOM/window reads).
// Supports smooth Follow-Boss lerp, cursor-anchored wheel zoom, drag pan,
// world-fit framing, room focus, and aspect-preserving minimap projection.

export const CAMERA_LIMITS = Object.freeze({
  minZoom: 0.38,
  maxZoom: 2.0,
  defaultZoom: 0.92,
});

const SNAP_POS_EPS = 0.05;
const SNAP_ZOOM_EPS = 0.0005;

function clamp(val, lo, hi) {
  return Math.max(lo, Math.min(hi, val));
}

function clampZoom(zoom) {
  const num = Number(zoom);
  if (!Number.isFinite(num)) return CAMERA_LIMITS.defaultZoom;
  return clamp(num, CAMERA_LIMITS.minZoom, CAMERA_LIMITS.maxZoom);
}

export function createCameraState(opts = {}) {
  const cfg = opts && typeof opts === 'object' ? opts : {};
  const worldW = Math.max(1, Number(cfg.worldW) || 2240);
  const worldH = Math.max(1, Number(cfg.worldH) || 1472);
  const viewW = Math.max(1, Number(cfg.viewW) || 800);
  const viewH = Math.max(1, Number(cfg.viewH) || 600);
  const zoom = clampZoom(cfg.zoom ?? CAMERA_LIMITS.defaultZoom);
  const x = Number.isFinite(cfg.x) ? cfg.x : worldW / 2;
  const y = Number.isFinite(cfg.y) ? cfg.y : worldH / 2;
  const followBoss = cfg.followBoss !== undefined ? Boolean(cfg.followBoss) : true;

  const cam = {
    worldW,
    worldH,
    viewW,
    viewH,
    x,
    y,
    zoom,
    targetX: x,
    targetY: y,
    targetZoom: zoom,
    followBoss,
  };

  clampCameraTarget(cam);
  cam.x = cam.targetX;
  cam.y = cam.targetY;
  cam.zoom = cam.targetZoom;
  return cam;
}

export function clampCameraTarget(cam, margin = 0) {
  if (!cam) return cam;
  cam.targetZoom = clampZoom(cam.targetZoom);
  cam.zoom = clampZoom(cam.zoom);

  const worldW = Math.max(1, Number(cam.worldW) || 1);
  const worldH = Math.max(1, Number(cam.worldH) || 1);
  const viewW = Math.max(1, Number(cam.viewW) || 1);
  const viewH = Math.max(1, Number(cam.viewH) || 1);
  const pad = Math.max(0, Number(margin) || 0);

  const halfW = (viewW * 0.5) / cam.targetZoom;
  const halfH = (viewH * 0.5) / cam.targetZoom;

  if (halfW * 2 >= worldW + pad * 2) {
    cam.targetX = worldW * 0.5;
  } else {
    const minX = halfW - pad;
    const maxX = worldW - halfW + pad;
    cam.targetX = clamp(Number.isFinite(cam.targetX) ? cam.targetX : worldW * 0.5, minX, maxX);
  }

  if (halfH * 2 >= worldH + pad * 2) {
    cam.targetY = worldH * 0.5;
  } else {
    const minY = halfH - pad;
    const maxY = worldH - halfH + pad;
    cam.targetY = clamp(Number.isFinite(cam.targetY) ? cam.targetY : worldH * 0.5, minY, maxY);
  }

  return cam;
}

export function stepCamera(cam, followTarget = null, alpha = 0.16, dtMs = 16.667) {
  if (!cam) return cam;

  if (cam.followBoss && followTarget && typeof followTarget === 'object') {
    const fx = Number.isFinite(followTarget.x) ? followTarget.x : followTarget.wx;
    const fy = Number.isFinite(followTarget.y) ? followTarget.y : followTarget.wy;
    if (Number.isFinite(fx) && Number.isFinite(fy)) {
      cam.targetX = fx;
      cam.targetY = fy;
    }
  }

  clampCameraTarget(cam);

  const a = clamp(Number.isFinite(alpha) ? alpha : 0.16, 0, 1);
  const dt = Number.isFinite(dtMs) && dtMs > 0 ? dtMs : 16.667;
  const effAlpha = a >= 1
    ? 1
    : 1 - Math.pow(1 - a, Math.max(0.25, Math.min(4, dt / 16.667)));
  cam.x += (cam.targetX - cam.x) * effAlpha;
  cam.y += (cam.targetY - cam.y) * effAlpha;
  cam.zoom += (cam.targetZoom - cam.zoom) * effAlpha;

  if (Math.abs(cam.targetX - cam.x) < SNAP_POS_EPS) cam.x = cam.targetX;
  if (Math.abs(cam.targetY - cam.y) < SNAP_POS_EPS) cam.y = cam.targetY;
  if (Math.abs(cam.targetZoom - cam.zoom) < SNAP_ZOOM_EPS) cam.zoom = cam.targetZoom;

  return cam;
}

// Wheel zoom scales with the scroll amount: gentle trackpad deltas zoom gently, one mouse-wheel notch (|deltaY| >= 60)
// stays ~x1.11, and a ctrlKey pinch gesture (tiny deltas) gets a 4x stronger exponent.
const WHEEL_ZOOM_MAX_DELTA = 60;
const WHEEL_ZOOM_RATE = 0.0018;
const WHEEL_LINE_PX = 16;

export function wheelZoomFactor(deltaY, { ctrlKey = false, deltaMode = 0 } = {}) {
  const raw = Number(deltaY);
  if (!Number.isFinite(raw) || raw === 0) return 1;
  // deltaMode 1 = lines, 2 = pages: normalize to pixels so a line-mode wheel notch is not a near no-op.
  const px = deltaMode === 1 ? raw * WHEEL_LINE_PX : deltaMode === 2 ? raw * WHEEL_ZOOM_MAX_DELTA : raw;
  const delta = clamp(px, -WHEEL_ZOOM_MAX_DELTA, WHEEL_ZOOM_MAX_DELTA);
  return Math.exp(-delta * WHEEL_ZOOM_RATE * (ctrlKey ? 4 : 1));
}

export function zoomCameraAt(cam, nextZoom, screenX, screenY) {
  if (!cam) return cam;
  const sx = Number.isFinite(screenX) ? screenX : cam.viewW * 0.5;
  const sy = Number.isFinite(screenY) ? screenY : cam.viewH * 0.5;

  const oldZoom = clampZoom(cam.targetZoom);
  const clamped = clampZoom(nextZoom);

  // Anchor world point beneath cursor using target state so rapid wheel ticks never drift.
  const anchorWorldX = cam.targetX + (sx - cam.viewW * 0.5) / oldZoom;
  const anchorWorldY = cam.targetY + (sy - cam.viewH * 0.5) / oldZoom;

  cam.targetZoom = clamped;
  cam.targetX = anchorWorldX - (sx - cam.viewW * 0.5) / clamped;
  cam.targetY = anchorWorldY - (sy - cam.viewH * 0.5) / clamped;

  clampCameraTarget(cam);
  return cam;
}

export function panCameraBy(cam, screenDx, screenDy) {
  if (!cam) return cam;
  const dx = Number(screenDx) || 0;
  const dy = Number(screenDy) || 0;
  const z = clampZoom(cam.targetZoom);

  cam.followBoss = false;
  cam.targetX -= dx / z;
  cam.targetY -= dy / z;

  clampCameraTarget(cam);
  return cam;
}

export function fitWorldCamera(cam, padding = 0.96) {
  if (!cam) return { x: 0, y: 0, zoom: CAMERA_LIMITS.defaultZoom };
  const pad = clamp(Number.isFinite(padding) ? padding : 0.96, 0.2, 1.0);
  const rawZoom = Math.min(
    (cam.viewW * pad) / Math.max(1, cam.worldW),
    (cam.viewH * pad) / Math.max(1, cam.worldH),
  );

  cam.followBoss = false;
  cam.targetZoom = clampZoom(rawZoom);
  cam.targetX = cam.worldW * 0.5;
  cam.targetY = cam.worldH * 0.5;

  clampCameraTarget(cam);
  return {
    x: cam.targetX,
    y: cam.targetY,
    zoom: cam.targetZoom,
  };
}

export function focusRoomCamera(cam, room, desiredZoom = null) {
  if (!cam || !room || typeof room !== 'object') return cam;

  const rx = Number.isFinite(room.cx)
    ? room.cx
    : Number.isFinite(room.wx) && Number.isFinite(room.w)
      ? room.wx + room.w * 0.5
      : cam.worldW * 0.5;
  const ry = Number.isFinite(room.cy)
    ? room.cy
    : Number.isFinite(room.wy) && Number.isFinite(room.h)
      ? room.wy + room.h * 0.5
      : cam.worldH * 0.5;

  cam.followBoss = false;
  cam.targetX = rx;
  cam.targetY = ry;
  if (desiredZoom !== null && desiredZoom !== undefined && Number.isFinite(Number(desiredZoom))) {
    cam.targetZoom = clampZoom(Number(desiredZoom));
  }

  clampCameraTarget(cam);
  return cam;
}

export function worldToScreen(cam, wx, wy) {
  const z = clampZoom(cam.zoom);
  return {
    x: (wx - cam.x) * z + cam.viewW * 0.5,
    y: (wy - cam.y) * z + cam.viewH * 0.5,
  };
}

export function screenToWorld(cam, sx, sy) {
  const z = clampZoom(cam.zoom);
  return {
    x: cam.x + (sx - cam.viewW * 0.5) / z,
    y: cam.y + (sy - cam.viewH * 0.5) / z,
  };
}

function getMinimapTransform(cam, mapW, mapH) {
  const mw = Math.max(1, Number(mapW) || 1);
  const mh = Math.max(1, Number(mapH) || 1);
  const ww = Math.max(1, Number(cam?.worldW) || 1);
  const wh = Math.max(1, Number(cam?.worldH) || 1);
  const scale = Math.min(mw / ww, mh / wh);
  const worldRectW = ww * scale;
  const worldRectH = wh * scale;
  const offsetX = (mw - worldRectW) * 0.5;
  const offsetY = (mh - worldRectH) * 0.5;
  return { scale, offsetX, offsetY, worldRectW, worldRectH, ww, wh };
}

export function worldToMinimap(cam, wx, wy, mapW, mapH) {
  const tf = getMinimapTransform(cam, mapW, mapH);
  return {
    x: tf.offsetX + clamp(wx, 0, tf.ww) * tf.scale,
    y: tf.offsetY + clamp(wy, 0, tf.wh) * tf.scale,
  };
}

export function minimapPointToWorld(cam, mx, my, mapW, mapH) {
  const tf = getMinimapTransform(cam, mapW, mapH);
  const wx = clamp((mx - tf.offsetX) / tf.scale, 0, tf.ww);
  const wy = clamp((my - tf.offsetY) / tf.scale, 0, tf.wh);
  return { x: wx, y: wy };
}

export function getMinimapViewportRect(cam, mapW, mapH) {
  const tf = getMinimapTransform(cam, mapW, mapH);
  const tl = screenToWorld(cam, 0, 0);
  const br = screenToWorld(cam, cam.viewW, cam.viewH);

  const wx0 = clamp(tl.x, 0, tf.ww);
  const wy0 = clamp(tl.y, 0, tf.wh);
  const wx1 = clamp(br.x, 0, tf.ww);
  const wy1 = clamp(br.y, 0, tf.wh);

  return {
    x: tf.offsetX + wx0 * tf.scale,
    y: tf.offsetY + wy0 * tf.scale,
    w: Math.max(0, (wx1 - wx0) * tf.scale),
    h: Math.max(0, (wy1 - wy0) * tf.scale),
    scale: tf.scale,
    offsetX: tf.offsetX,
    offsetY: tf.offsetY,
    worldRectW: tf.worldRectW,
    worldRectH: tf.worldRectH,
  };
}
