// "New project" dialog: plain-language checks while typing, POST /api/projects with a request id,
// then the copyable terminal line from the response. isOpen()/isDirty() let live updates leave it alone.

import { t } from './i18n.js';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED = new Set(['all', 'none', 'null', 'new', 'api', 'static', 'undefined']);
const PATHLIKE = /\/\S|\\|\.\./;
export const MESSAGES = Object.freeze({
  id: '只能用英文、數字、底線和連字號，最多 64 字。',
  idRequired: '請填寫專案代號。',
  reserved: '這個代號是系統保留字，請換一個。',
  exists: '這個專案代號已經存在。',
  path: '不可填寫電腦資料夾路徑。',
  label: '顯示名稱最多 80 字。',
  description: '專案簡介最多 240 字。',
  alias: '只能用英文、數字、底線和連字號，不可填寫電腦資料夾路徑。',
  control: '不能包含換行或看不見的控制字元。',
  needsMigration: '專案清單還沒啟用，請先在終端機完成資料庫升級後再新增專案。',
  failed: '建立失敗，請稍後再試。',
});
const msg = key => t(`proj.err.${key}`);
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/;

function text(value, limit, tooLong, errors, name) {
  const v = String(value ?? '').trim();
  if (v.length > limit) errors[name] = tooLong;
  else if (CONTROL.test(v)) errors[name] = msg('control');
  else if (PATHLIKE.test(v)) errors[name] = msg('path');
  return v;
}

export function validateProjectForm(values, existingIds = []) {
  const fieldErrors = {};
  const id = String(values.id ?? '').trim();
  if (!id) fieldErrors.id = msg('idRequired');
  else if (!ID.test(id)) fieldErrors.id = msg('id');
  else if (RESERVED.has(id.toLowerCase())) fieldErrors.id = msg('reserved');
  else if (existingIds.some(x => String(x).toLowerCase() === id.toLowerCase())) fieldErrors.id = msg('exists');
  const label = text(values.label, 80, msg('label'), fieldErrors, 'label');
  const description = text(values.description, 240, msg('description'), fieldErrors, 'description');
  const alias = String(values.workspace_alias ?? '').trim();
  if (alias && !ID.test(alias)) fieldErrors.workspace_alias = msg('alias');
  const normalized = { id, label, description };
  if (alias) normalized.workspace_alias = alias;
  return { ok: Object.keys(fieldErrors).length === 0, fieldErrors, normalized };
}

const newRequestId = () => (globalThis.crypto && globalThis.crypto.randomUUID ? globalThis.crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => Math.floor(Math.random() * 16).toString(16)));

const FIELDS = [
  ['id', true],
  ['label', false],
  ['description', false],
  ['workspace_alias', false],
];

export function createProjectModal({ dialogEl, apiPost, onCreated = () => {}, onNotice = () => {} }) {
  const doc = dialogEl.ownerDocument;
  let opener = null, existing = [], dirty = false, requestId = null, busy = false, enabled = true, doneProject = null;
  const inputs = {}, errors = {}, captions = {};

  const node = (tag, cls, txt) => { const n = doc.createElement(tag); if (cls) n.className = cls; if (txt != null) n.textContent = txt; return n; };
  const title = node('h2', null, t('proj.title'));
  title.id = 'ttProjectTitle';
  dialogEl.setAttribute('aria-labelledby', title.id);
  dialogEl.classList.add('tt-dialog');
  const form = node('form', 'tt-form');
  form.noValidate = true;
  const banner = node('p', 'tt-form-banner');
  banner.setAttribute('role', 'alert');
  banner.hidden = true;
  form.append(banner);
  for (const [name, required] of FIELDS) {
    const wrap = node('label', 'tt-field');
    const caption = node('span', 'tt-field-label', t(`proj.field.${name}`) + (required ? '' : t('proj.optional')));
    const input = node(name === 'description' ? 'textarea' : 'input');
    input.name = name;
    input.placeholder = t(`proj.hint.${name}`);
    input.autocomplete = 'off';
    if (name === 'description') input.rows = 2;
    const err = node('span', 'tt-field-error');
    err.id = `ttProjectErr-${name}`;
    err.setAttribute('aria-live', 'polite');
    input.setAttribute('aria-describedby', err.id);
    input.addEventListener('input', () => { dirty = true; check(false); });
    wrap.append(caption, input, err);
    form.append(wrap);
    inputs[name] = input;
    errors[name] = err;
    captions[name] = { el: caption, required };
  }
  const done = node('div', 'tt-done');
  done.hidden = true;
  const actions = node('div', 'tt-actions');
  const cancel = node('button', 'tt-btn', t('proj.cancel'));
  cancel.type = 'button';
  const submit = node('button', 'tt-btn tt-primary', t('proj.submit'));
  submit.type = 'submit';
  actions.append(cancel, submit);
  form.append(actions);
  dialogEl.replaceChildren(title, form, done);

  function syncLabels() {
    title.textContent = t('proj.title');
    for (const [name, meta] of Object.entries(captions)) {
      meta.el.textContent = t(`proj.field.${name}`) + (meta.required ? '' : t('proj.optional'));
      inputs[name].placeholder = t(`proj.hint.${name}`);
    }
    cancel.textContent = t('proj.cancel');
    submit.textContent = t('proj.submit');
    if (!enabled) showBanner(msg('needsMigration'));
    if (doneProject && !done.hidden) showDone(doneProject, false);
    else check(false);
  }

  function values() { return Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.value])); }

  function check(showAll) {
    const result = validateProjectForm(values(), existing);
    for (const [name, err] of Object.entries(errors)) {
      const touched = showAll || inputs[name].value !== '';
      const errText = touched ? result.fieldErrors[name] || '' : '';
      err.textContent = errText;
      inputs[name].setAttribute('aria-invalid', errText ? 'true' : 'false');
    }
    submit.disabled = busy || !enabled;
    return result;
  }

  function showBanner(textVal) { banner.textContent = textVal || ''; banner.hidden = !textVal; }

  function showDone(project, shouldFocus = true) {
    doneProject = project;
    form.hidden = true;
    done.hidden = false;
    const line = node('code', 'tt-command', project.bind_command || '');
    const copy = node('button', 'tt-btn', t('proj.copy'));
    copy.type = 'button';
    copy.addEventListener('click', async () => {
      try { await globalThis.navigator.clipboard.writeText(line.textContent); onNotice(t('proj.copied')); } catch { onNotice(t('proj.copy_failed')); }
    });
    const close = node('button', 'tt-btn tt-primary', t('proj.done_btn'));
    close.type = 'button';
    close.addEventListener('click', () => api.close());
    done.replaceChildren(
      node('p', null, t('proj.done_msg', { name: project.label || project.id })),
      line, node('div', 'tt-actions'));
    done.lastChild.append(copy, close);
    if (shouldFocus) close.focus();
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const result = check(true);
    if (!result.ok || busy || !enabled) {
      const first = Object.keys(result.fieldErrors)[0];
      if (first) inputs[first].focus();
      return;
    }
    busy = true;
    submit.disabled = true;
    showBanner('');
    try {
      const project = await apiPost('/api/projects', { request_id: requestId, ...result.normalized });
      dirty = false;
      onCreated(project);
      showDone(project);
    } catch (e) {
      const field = e && e.code === 'exists' ? 'id' : null;
      if (field) errors.id.textContent = msg('exists');
      showBanner(field ? '' : (e && e.message) || msg('failed'));
      if (e && e.code === 'request_reused') requestId = newRequestId();
    } finally {
      busy = false;
      check(false);
    }
  });
  cancel.addEventListener('click', () => api.close());
  dialogEl.addEventListener('close', () => {
    // The overview may have been redrawn while the dialog was open; find the trigger again by id.
    const target = opener && !opener.isConnected && opener.id ? doc.getElementById(opener.id) : opener;
    if (target && typeof target.focus === 'function') target.focus();
    opener = null;
  });

  const api = {
    open({ existingIds = [], projectsTable = true, trigger = null } = {}) {
      existing = existingIds;
      opener = trigger || doc.activeElement;
      requestId = newRequestId();
      dirty = false;
      doneProject = null;
      enabled = projectsTable !== false;
      syncLabels();
      for (const input of Object.values(inputs)) { input.value = ''; input.disabled = !enabled; }
      form.hidden = false;
      done.hidden = true;
      showBanner(enabled ? '' : msg('needsMigration'));
      check(false);
      if (!dialogEl.open) dialogEl.showModal();
      (enabled ? inputs.id : cancel).focus();
    },
    rerender: syncLabels,
    close() { if (dialogEl.open) dialogEl.close(); dirty = false; },
    isOpen: () => Boolean(dialogEl.open),
    isDirty: () => dirty,
  };
  return api;
}
