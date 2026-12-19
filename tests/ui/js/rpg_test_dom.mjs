// DOM and input events shared by the guild command and project scroll tests.
function makeClassList(node) {
  const set = new Set();
  const sync = () => { node._className = [...set].join(' '); };
  return {
    add: (...cls) => { for (const c of cls) set.add(c); sync(); },
    remove: (...cls) => { for (const c of cls) set.delete(c); sync(); },
    toggle: (c, force) => {
      const on = force === undefined ? !set.has(c) : Boolean(force);
      if (on) set.add(c); else set.delete(c);
      sync();
      return on;
    },
    contains: (c) => set.has(c),
  };
}

// A DOM just big enough for the view: real parent links (a replaced child loses its parent, as in a browser)
export function createFakeDocument(recordingCtx = () => null) {
  const doc = { activeElement: null, hidden: false };
  function makeNode(tag) {
    const listeners = new Map();
    const attrs = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      nodeType: 1,
      children: [],
      parentNode: null,
      ownerDocument: doc,
      style: {},
      dataset: {},
      hidden: false,
      disabled: false,
      value: '',
      title: '',
      _textContent: '',
      _className: '',
      clientWidth: 1440,
      clientHeight: 820,
      offsetWidth: 240,
      offsetHeight: 110,
      get childNodes() { return this.children; },
      get className() { return this._className; },
      set className(v) {
        this._className = String(v || '');
        this.classList = makeClassList(this);
        for (const part of this._className.split(/\s+/)) if (part) this.classList.add(part);
      },
      get textContent() {
        return this.children.length > 0 ? this.children.map((c) => c.textContent).join('') : this._textContent;
      },
      set textContent(v) {
        for (const c of this.children) c.parentNode = null;
        this.children.length = 0;
        this._textContent = String(v ?? '');
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      append(...nodes) {
        for (const n of nodes) {
          if (!n) continue;
          if (n.parentNode) n.parentNode.removeChild(n);
          n.parentNode = this;
          this.children.push(n);
        }
      },
      appendChild(n) { this.append(n); return n; },
      removeChild(n) {
        const idx = this.children.indexOf(n);
        if (idx >= 0) this.children.splice(idx, 1);
        n.parentNode = null;
        return n;
      },
      replaceChildren(...nodes) {
        for (const c of [...this.children]) c.parentNode = null;
        this.children.length = 0;
        this.append(...nodes);
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener(ev, fn) {
        const arr = listeners.get(ev) || [];
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
      dispatch(ev, payload = {}) {
        for (const fn of [...(listeners.get(ev) || [])]) {
          fn({ type: ev, target: this, button: 0, stopPropagation() {}, preventDefault() {}, ...payload });
        }
      },
      click() { if (!this.disabled) this.dispatch('click'); },
      contains(other) {
        return other === this || this.children.some((c) => c.contains(other));
      },
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 1440, bottom: 820, width: 1440, height: 820 }),
      getContext: () => recordingCtx(),
      focus() { doc.activeElement = this; },
    };
    node.classList = makeClassList(node);
    return node;
  }
  const winListeners = new Map();
  doc.defaultView = {
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener: (ev, fn) => {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
    removeEventListener: (ev, fn) => {
      const arr = winListeners.get(ev) || [];
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
  };
  doc.createElement = (tag) => makeNode(tag);
  doc.createElementNS = (_ns, tag) => makeNode(tag);
  doc.querySelector = () => null;
  doc.addEventListener = () => {};
  doc.removeEventListener = () => {};
  return { doc, container: makeNode('div'), winListeners };
}

export function findAll(root, pred, out = []) {
  if (!root) return out;
  if (pred(root)) out.push(root);
  for (const ch of root.children || []) findAll(ch, pred, out);
  return out;
}

export const hasClass = (cls) => (n) => String(n.className || '').split(/\s+/).includes(cls);
