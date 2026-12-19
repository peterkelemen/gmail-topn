'use strict';

// -----------------------------------------------------------------------------
// Minimal Mock DOM helper for testing Gmail DOM traversal without external deps
// -----------------------------------------------------------------------------
function matchesCompound(node, compound) {
  if (!compound) throw new Error('Empty mock selector');
  let rest = compound;
  let tag = null;
  const tagMatch = rest.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tagMatch) {
    tag = tagMatch[0].toUpperCase();
    rest = rest.slice(tagMatch[0].length);
  }
  const tokenRx = /\.([a-zA-Z0-9_-]+)|\[([a-zA-Z0-9_-]+)(?:(\*?=)"([^"]*)")?\]/g;
  const checks = [];
  let consumed = 0;
  let m;
  while ((m = tokenRx.exec(rest)) !== null) {
    if (m.index !== consumed) {
      throw new Error(`Unsupported mock selector syntax: "${compound}"`);
    }
    consumed = tokenRx.lastIndex;
    checks.push(m);
  }
  if (consumed !== rest.length) {
    throw new Error(`Unsupported mock selector syntax: "${compound}"`);
  }
  if (tag && node.tagName !== tag) return false;
  for (const tok of checks) {
    if (tok[1]) {
      if (!node.classList.contains(tok[1])) return false;
    } else {
      const val = node.getAttribute(tok[2]);
      if (tok[3] === '=') {
        if (val !== tok[4]) return false;
      } else if (tok[3] === '*=') {
        if (!val || !val.includes(tok[4])) return false;
      } else if (!val) {
        return false;
      }
    }
  }
  return true;
}

function matchesSelector(node, sel) {
  const parts = sel.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0 || !matchesCompound(node, parts[parts.length - 1])) return false;
  let cur = node.parentElement;
  for (let i = parts.length - 2; i >= 0; i--) {
    while (cur && !matchesCompound(cur, parts[i])) {
      cur = cur.parentElement;
    }
    if (!cur) return false;
    cur = cur.parentElement;
  }
  return true;
}

function makeEl({
  tag = 'div',
  attrs = {},
  classes = [],
  text = '',
  visible = true,
  children = [],
} = {}) {
  const attrMap = { ...attrs };
  const listeners = {};
  const el = {
    tagName: tag.toUpperCase(),
    textContent: text,
    value: '',
    title: '',
    disabled: false,
    checked: false,
    style: {},
    // Read by mockWin.getComputedStyle
    computedStyle: {
      display: visible ? 'block' : 'none',
      visibility: visible ? 'visible' : 'hidden',
      position: 'static',
      direction: 'ltr',
    },
    offsetParent: visible ? {} : null,
    parentElement: null,
    children: [],
    classList: {
      contains: (cls) => classes.includes(cls),
    },
    getAttribute: (name) => (Object.hasOwn(attrMap, name) ? attrMap[name] : null),
    setAttribute: (name, val) => {
      attrMap[name] = String(val);
      if (name === 'value') el.value = String(val);
      if (name === 'title') el.title = String(val);
    },
    addEventListener: (type, fn) => {
      (listeners[type] ||= []).push(fn);
    },
    removeEventListener: (type, fn) => {
      if (listeners[type]) listeners[type] = listeners[type].filter((f) => f !== fn);
    },
    dispatchEvent: (ev) => {
      for (const fn of listeners[ev.type] || []) fn(ev);
    },
    click: (extra = {}) => {
      el.dispatchEvent({
        type: 'click',
        target: el,
        preventDefault() {},
        stopPropagation() {},
        ...extra,
      });
    },
    append(...nodes) {
      for (const n of nodes) {
        if (n && typeof n === 'object') {
          n.parentElement = el;
          el.children.push(n);
        }
      }
    },
    appendChild(child) {
      el.append(child);
      return child;
    },
    replaceChildren(...nodes) {
      el.children = [];
      el.append(...nodes);
    },
    remove() {
      if (el.parentElement) {
        el.parentElement.children = el.parentElement.children.filter((c) => c !== el);
        el.parentElement = null;
      }
    },
    getBoundingClientRect: () => (visible ? { width: 100, height: 24 } : { width: 0, height: 0 }),
    contains: (other) => {
      let cur = other;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    querySelectorAll(selectorList) {
      const selectors = selectorList.split(',').map((s) => s.trim());
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (selectors.some((sel) => matchesSelector(child, sel))) {
            out.push(child);
          }
          walk(child);
        }
      };
      walk(el);
      return out;
    },
    querySelector(selectorList) {
      return el.querySelectorAll(selectorList)[0] || null;
    },
  };

  for (const child of children) {
    child.parentElement = el;
    el.children.push(child);
  }
  return el;
}

// A document is an element tree plus the document-only properties the helpers read
function makeDoc({ title = 'Gmail', children = [] } = {}) {
  const doc = makeEl({ children });
  doc.title = title;
  doc.body = makeEl({ tag: 'body' });
  doc.documentElement = makeEl({ tag: 'html' });
  doc.createElement = (tag) => makeEl({ tag });
  return doc;
}

class FakeMouseEvent {
  constructor(type) {
    this.type = type;
  }
}

const mockWin = {
  getComputedStyle: (node) => node.computedStyle,
  MouseEvent: FakeMouseEvent,
};

module.exports = { makeEl, makeDoc, FakeMouseEvent, mockWin };
