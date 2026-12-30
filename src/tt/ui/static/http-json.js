// Minimal shared safe JSON HTTP response reader and error formatter (zero dependencies).
// Always reads text before JSON.parse so non-JSON proxy errors (HTML 501/502/504, plain text,
// empty bodies, or 200 HTML login pages) never throw raw "Unexpected token '<'".

import { localizeApiError } from './i18n.js';

export async function readJsonResponse(resp) {
  const status = Number.isInteger(resp?.status) ? resp.status : 0;
  const ok = Boolean(resp?.ok);
  let text = '';
  try {
    if (typeof resp?.text === 'function') {
      text = await resp.text();
    } else if (typeof resp?.json === 'function') {
      const data = await resp.json();
      return { ok, status, data, text: '', invalidJson: false };
    } else {
      return { ok, status, data: null, text: '', invalidJson: true };
    }
  } catch {
    return { ok, status, data: null, text: '', invalidJson: true };
  }
  if (typeof text !== 'string' || !text.trim()) {
    return { ok, status, data: null, text: typeof text === 'string' ? text : '', invalidJson: true };
  }
  try {
    return { ok, status, data: JSON.parse(text), text, invalidJson: false };
  } catch {
    return { ok, status, data: null, text, invalidJson: true };
  }
}

export async function tryReadJsonResponse(resp) {
  if (!resp || !resp.ok) return null;
  const parsed = await readJsonResponse(resp);
  return parsed.invalidJson ? null : parsed.data;
}

export function formatHttpError(data, status = 0, fallback = '請求失敗') {
  const code = data && typeof data === 'object' && typeof data.code === 'string'
    ? data.code.trim()
    : '';
  const msg = data && typeof data === 'object' && typeof data.message === 'string'
    ? data.message.trim()
    : '';
  return localizeApiError(code, msg, fallback, status);
}

export function buildHttpError(data, status = 0, fallback = '請求失敗') {
  const message = formatHttpError(data, status, fallback);
  const err = new Error(message);
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    Object.assign(err, data);
  }
  err.message = message;
  err.serverMessage = data && typeof data === 'object' && typeof data.message === 'string'
    ? data.message.trim()
    : '';
  err.fallbackKey = fallback;
  if (Number.isInteger(status) && status > 0) err.status = status;
  return err;
}

export function buildInvalidJsonError(status = 0) {
  const message = localizeApiError('', '', 'err.invalid_json', status);
  const err = new Error(message);
  err.code = 'invalid_json';
  err.serverMessage = '';
  err.fallbackKey = 'err.invalid_json';
  if (Number.isInteger(status) && status > 0) err.status = status;
  return err;
}
