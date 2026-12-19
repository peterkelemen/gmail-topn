'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const gts = require('../gmail-topn.js');
const bookmarklet = require('../bookmarklet.js');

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
      el.dispatchEvent({ type: 'click', target: el, preventDefault() {}, stopPropagation() {}, ...extra });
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
    getBoundingClientRect: () =>
      visible ? { width: 100, height: 24 } : { width: 0, height: 0 },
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

describe('Email normalization & own-email detection', () => {
  it('normalizes valid emails and rejects invalid strings', () => {
    assert.equal(gts.normalizeEmail('  Alice@Example.COM  '), 'alice@example.com');
    assert.equal(gts.normalizeEmail('Alice <Alice@Example.com>'), 'alice@example.com');
    assert.equal(gts.normalizeEmail('mailto:news@sub.domain.org'), 'news@sub.domain.org');
    assert.equal(gts.normalizeEmail('not-an-email'), '');
    assert.equal(gts.normalizeEmail(''), '');
    assert.equal(gts.normalizeEmail(null), '');
  });

  it('extracts domain cleanly', () => {
    assert.equal(gts.extractDomain('alerts@mail.github.com'), 'mail.github.com');
    assert.equal(gts.extractDomain('bad'), '');
  });

  it('sanitizes display names and suppresses redundant me/email labels', () => {
    assert.equal(gts.sanitizeDisplayName('  Acme   Billing  ', 'billing@acme.com'), 'Acme Billing');
    assert.equal(gts.sanitizeDisplayName('Me', 'me@gmail.com'), '');
    assert.equal(gts.sanitizeDisplayName('alice@acme.com', 'alice@acme.com'), '');
    assert.equal(gts.sanitizeDisplayName('', 'alice@acme.com'), '');
  });

  it('detects own email from Gmail title or Google Account aria-label', () => {
    const docFromTitle = makeDoc({ title: 'Search results - alex.smith@gmail.com - Gmail' });
    assert.equal(gts.detectOwnEmail(docFromTitle), 'alex.smith@gmail.com');

    const docFromAvatar = makeDoc({
      children: [
        makeEl({
          tag: 'a',
          attrs: { 'aria-label': 'Google Account: Alex Smith (alex.avatar@gmail.com)' },
        }),
      ],
    });
    assert.equal(gts.detectOwnEmail(docFromAvatar), 'alex.avatar@gmail.com');
  });
});

describe('Gmail hash & URL helpers', () => {
  it('parses search hash, strips pagination suffixes, and detects exact default view', () => {
    const page1 = gts.parseQueryFromHash('#search/in%3Ainbox+is%3Aunread');
    assert.equal(page1.baseQuery, 'in:inbox is:unread');
    assert.equal(page1.isDefaultView, true);

    const reversed = gts.parseQueryFromHash('#search/is%3Aunread+in%3Ainbox/p1');
    assert.equal(reversed.isDefaultView, true);

    const laterPage = gts.parseQueryFromHash('#search/in%3Ainbox+is%3Aunread/p4');
    assert.equal(laterPage.baseQuery, 'in:inbox is:unread');
    assert.equal(laterPage.isDefaultView, false);

    const senderFiltered = gts.parseQueryFromHash(
      '#search/in%3Ainbox+is%3Aunread+from%3Anews%40acme.com'
    );
    assert.equal(senderFiltered.isDefaultView, false);

    const subjectFiltered = gts.parseQueryFromHash(
      '#search/in%3Ainbox+is%3Aunread+subject%3A%22Weekly+Digest%22'
    );
    assert.equal(subjectFiltered.isDefaultView, false);
  });

  it('maps standard Gmail views to base queries', () => {
    assert.equal(gts.parseQueryFromHash('#inbox').baseQuery, 'in:inbox');
    assert.equal(gts.parseQueryFromHash('#drafts').baseQuery, 'in:drafts');
    assert.equal(gts.parseQueryFromHash('#spam/p2').baseQuery, 'in:spam');
    assert.equal(gts.parseQueryFromHash('#trash').baseQuery, 'in:trash');
    assert.equal(gts.parseQueryFromHash('#category/promotions').baseQuery, 'in:inbox category:promotions');
    assert.equal(gts.parseQueryFromHash('#label/My+Receipts').baseQuery, 'label:"My Receipts"');
    assert.equal(gts.parseQueryFromHash('#label/Work%2FProjects').baseQuery, 'label:Work/Projects');
  });

  it('ignores an open thread ID segment after the view', () => {
    const openFromUnread = gts.parseQueryFromHash('#search/in%3Ainbox+is%3Aunread/FMfcgzQXJWDsKmGx');
    assert.equal(openFromUnread.baseQuery, 'in:inbox is:unread');
    assert.equal(openFromUnread.isDefaultView, true);
    assert.equal(gts.parseQueryFromHash('#inbox/FMfcgzQXJWDsKmGx').baseQuery, 'in:inbox');
    assert.equal(
      gts.parseQueryFromHash('#label/My+Receipts/FMfcgzQXJWDsKmGx').baseQuery,
      'label:"My Receipts"'
    );
    assert.equal(
      gts.parseQueryFromHash('#category/social/FMfcgzQXJWDsKmGx').baseQuery,
      'in:inbox category:social'
    );
  });

  it('preserves multi-account /mail/u/N/ path when building Gmail search URLs', () => {
    const q = gts.buildSenderQuery('in:inbox is:unread', 'news@acme.com', false);
    assert.equal(q, 'in:inbox is:unread from:news@acme.com');
    const url = gts.buildGmailSearchUrl('https://mail.google.com/mail/u/2/', q);
    assert.equal(
      url,
      'https://mail.google.com/mail/u/2/#search/in%3Ainbox+is%3Aunread+from%3Anews%40acme.com'
    );

    const domQ = gts.buildSenderQuery('in:inbox is:unread', 'acme.com', true);
    assert.equal(domQ, 'in:inbox is:unread from:@acme.com');
    assert.equal(gts.buildGmailSearchHash(gts.DEFAULT_UNREAD_QUERY), '#search/in%3Ainbox+is%3Aunread');
  });

  it('normalizes subjects and builds safe Gmail subject search queries', () => {
    assert.deepEqual(gts.normalizeSubject('  Re: FW:   Daily   Alert  '), {
      key: 'daily alert',
      display: 'Daily Alert',
      isEmpty: false,
    });
    assert.deepEqual(gts.normalizeSubject('(no subject)'), {
      key: '(no subject)',
      display: '(no subject)',
      isEmpty: true,
    });
    assert.equal(
      gts.buildSubjectQuery('in:inbox is:unread', 'Big "Summer" Sale', false),
      'in:inbox is:unread subject:"Big Summer Sale"'
    );
    assert.equal(
      gts.buildSubjectQuery('in:inbox is:unread', '(no subject)', true),
      'in:inbox is:unread'
    );
  });

  it('computes Page 1 hash while keeping the current view and search terms', () => {
    const defaultHash = '#search/in%3Ainbox+is%3Aunread';
    const filteredHash = '#search/in%3Ainbox+is%3Aunread+from%3Anews%40acme.com';

    // From a paginated default search -> Page 1 of default search
    assert.equal(gts.buildFirstPageHash(`${defaultHash}/p12`, 12), defaultHash);
    // From a paginated filtered search -> Page 1 of that SAME filtered search
    assert.equal(gts.buildFirstPageHash(`${filteredHash}/p4`, 4), filteredHash);
    // From a paginated non-search view -> Page 1 of that view
    assert.equal(gts.buildFirstPageHash('#inbox/p3', 3), '#inbox');
    // Single-page scan already on Page 1 -> keep view untouched (no navigation)
    assert.equal(gts.buildFirstPageHash(filteredHash, 1), null);
    assert.equal(gts.buildFirstPageHash(defaultHash, 1), null);
    // Multi-page scan where Gmail didn't append /pN -> force /p1 on the SAME view
    assert.equal(gts.buildFirstPageHash(filteredHash, 5), `${filteredHash}/p1`);
    // Multi-page scan starting from /p1 -> toggle to base hash to force Page 1 reload
    assert.equal(gts.buildFirstPageHash(`${filteredHash}/p1`, 5), filteredHash);
  });
});

describe('Gmail DOM extraction & resilience', () => {
  it('ignores hidden SPA views and reads only visible rows', () => {
    const hiddenMain = makeEl({
      attrs: { role: 'main' },
      visible: false,
      children: [makeEl({ tag: 'tr', classes: ['zA'], visible: false })],
    });
    const activeRow = makeEl({
      tag: 'tr',
      classes: ['zA', 'zE'],
      visible: true,
      children: [
        makeEl({ tag: 'span', attrs: { email: 'news@daily.io', name: 'Daily News' } }),
      ],
    });
    const activeMain = makeEl({
      attrs: { role: 'main' },
      visible: true,
      children: [activeRow],
    });
    const doc = makeDoc({ children: [hiddenMain, activeMain] });

    const rows = gts.getVisibleThreadRows(doc, mockWin);
    assert.equal(rows.length, 1);
    assert.equal(rows[0], activeRow);
  });

  it('evaluates visibility, picks the active main container with rows, and falls back to tbody tr', () => {
    const fixedEl = makeEl({ visible: true });
    fixedEl.offsetParent = null;
    fixedEl.computedStyle.position = 'fixed';
    assert.equal(gts.isElementVisible(fixedEl, mockWin), true);
    assert.equal(gts.isElementVisible(makeEl({ visible: false }), mockWin), false);

    const emptyMain = makeEl({ attrs: { role: 'main' }, visible: true });
    const fallbackRow = makeEl({
      tag: 'tr',
      children: [makeEl({ tag: 'span', attrs: { email: 'fallback@acme.com' } })],
    });
    const tableMain = makeEl({
      attrs: { role: 'main' },
      visible: true,
      children: [makeEl({ tag: 'tbody', children: [fallbackRow] })],
    });
    const doc = makeDoc({ children: [emptyMain, tableMain] });

    assert.equal(gts.findActiveMainContainer(doc, mockWin), tableMain);
    assert.deepEqual(gts.getVisibleThreadRows(doc, mockWin), [fallbackRow]);
  });

  it('prefers visible span.bog when extracting subject from a row', () => {
    const row = makeEl({
      tag: 'tr',
      classes: ['zA', 'zE'],
      children: [
        makeEl({ tag: 'span', attrs: { email: 'alerts@svc.io', name: 'Alerts' } }),
        makeEl({ tag: 'span', classes: ['bog'], visible: false, text: 'Hidden Duplicate' }),
        makeEl({ tag: 'span', classes: ['bog'], visible: true, text: 'Visible Subject' }),
      ],
    });
    const parsed = gts.extractThreadFromRow(row, null, mockWin);
    assert.equal(parsed.subject, 'Visible Subject');
  });

  it('deduplicates duplicate Gmail sender cells and filters out own email on multi-participant threads', () => {
    const row = makeEl({
      tag: 'tr',
      classes: ['zA', 'zE'],
      children: [
        // Desktop cell
        makeEl({ tag: 'span', attrs: { email: 'me@gmail.com', name: 'me' }, text: 'me' }),
        makeEl({ tag: 'span', attrs: { email: 'billing@cloud.com', name: 'Cloud Billing' }, text: 'Cloud Billing' }),
        // Duplicate responsive cell for the same sender
        makeEl({ tag: 'span', attrs: { email: 'BILLING@cloud.com', name: '' }, text: 'Cloud Billing' }),
        makeEl({ tag: 'span', classes: ['bog'], attrs: { 'data-legacy-thread-id': '18f0abc123' }, text: 'Invoice #42' }),
      ],
    });

    const parsed = gts.extractThreadFromRow(row, 'me@gmail.com', mockWin);
    assert.equal(parsed.threadId, '18f0abc123');
    assert.equal(parsed.subject, 'Invoice #42');
    assert.deepEqual(parsed.senders, [{ email: 'billing@cloud.com', name: 'Cloud Billing' }]);
  });

  it('keeps self-sent emails when own email is the only sender', () => {
    const row = makeEl({
      tag: 'tr',
      classes: ['zA'],
      children: [
        makeEl({ tag: 'span', attrs: { email: 'me@gmail.com', name: 'me' }, text: 'me' }),
        makeEl({ tag: 'span', classes: ['bog'], text: 'Note to self' }),
      ],
    });
    const parsed = gts.extractThreadFromRow(row, 'me@gmail.com', mockWin);
    assert.equal(parsed.senders.length, 1);
    assert.equal(parsed.senders[0].email, 'me@gmail.com');
    assert.ok(parsed.threadId.startsWith('fp:'));
  });
});

describe('Pagination detection & Closure button dispatch', () => {
  it('reads visible Gmail range counter text and ignores hidden counters', () => {
    const doc = makeDoc({
      children: [
        makeEl({ classes: ['Dj'], visible: false, text: '1–50 of 200' }),
        makeEl({ classes: ['Dj'], text: '  1–100   of 4,321  ' }),
      ],
    });
    assert.equal(gts.getPageRangeText(doc, mockWin), '1–100 of 4,321');
    assert.equal(gts.getPageRangeText(makeDoc(), mockWin), '');
  });

  it('keeps scanPageRows and pageFingerprint in parity even when a row has a thread ID but no sender', () => {
    const normalRow = makeEl({
      tag: 'tr',
      classes: ['zA'],
      children: [
        makeEl({ tag: 'span', attrs: { email: 'alice@example.com', name: 'Alice' } }),
        makeEl({ tag: 'span', classes: ['bog'], attrs: { 'data-legacy-thread-id': 't1' }, text: 'Hello' }),
      ],
    });
    const senderlessRow = makeEl({
      tag: 'tr',
      classes: ['zA'],
      children: [
        makeEl({ tag: 'span', classes: ['bog'], attrs: { 'data-legacy-thread-id': 't2' }, text: 'Draft' }),
      ],
    });
    const fallbackRow = makeEl({
      tag: 'tr',
      classes: ['zA'],
      children: [
        makeEl({ tag: 'span', attrs: { email: 'bob@example.com', name: 'Bob' } }),
        makeEl({ tag: 'span', classes: ['bog'], text: 'No ID attr' }),
      ],
    });
    const rows = [normalRow, senderlessRow, fallbackRow];
    const threads = new Map();

    const scanRes = gts.scanPageRows(rows, threads, 'me@gmail.com', mockWin);
    const pollFp = gts.pageFingerprint(rows, 'me@gmail.com', mockWin);

    assert.equal(scanRes.rowCount, 3);
    assert.equal(threads.size, 2);
    assert.equal(scanRes.fingerprint, pollFp);
    assert.ok(scanRes.fingerprint.includes('t1|t2|fp:'));
  });

  it('preserves last Gmail range label during transient scan hides and clears it when idle', () => {
    const initial = gts.resolveRangeLabel('1–100 of 4,321', '', true);
    assert.deepEqual(initial, { text: '1–100 of 4,321', lastRange: '1–100 of 4,321' });

    const hiddenDuringScan = gts.resolveRangeLabel('', initial.lastRange, true);
    assert.deepEqual(hiddenDuringScan, { text: '1–100 of 4,321', lastRange: '1–100 of 4,321' });

    const nextPage = gts.resolveRangeLabel('101–200 of 4,321', hiddenDuringScan.lastRange, true);
    assert.deepEqual(nextPage, { text: '101–200 of 4,321', lastRange: '101–200 of 4,321' });

    const hiddenWhileIdle = gts.resolveRangeLabel('', nextPage.lastRange, false);
    assert.equal(hiddenWhileIdle.text, '');
  });

  it('finds visible Older button and respects aria-disabled="true"', () => {
    const hiddenOlder = makeEl({
      attrs: { role: 'button', 'aria-label': 'Older' },
      visible: false,
    });
    const visibleDisabledOlder = makeEl({
      attrs: { role: 'button', 'aria-label': 'Older', 'aria-disabled': 'true' },
      visible: true,
    });
    const doc = makeDoc({ children: [hiddenOlder, visibleDisabledOlder] });

    const found = gts.findOlderButton(doc, mockWin);
    assert.equal(found.button, visibleDisabledOlder);
    assert.equal(found.disabled, true);
  });

  it('falls back to locale-agnostic .Dj toolbar sibling buttons for non-English Gmail', () => {
    const counter = makeEl({ classes: ['Dj'], text: '1–50 von 2.400' });
    const newerBtn = makeEl({ attrs: { role: 'button', 'aria-label': 'Neuere' } });
    const olderBtn = makeEl({ attrs: { role: 'button', 'aria-label': 'Ältere' } });
    const toolbar = makeEl({ children: [counter, newerBtn, olderBtn] });
    const doc = makeDoc({ children: [toolbar] });

    const found = gts.findOlderButton(doc, mockWin);
    assert.equal(found.button, olderBtn);
    assert.equal(found.disabled, false);

    // RTL layouts mirror the pagination arrows: Older comes first
    doc.documentElement.computedStyle.direction = 'rtl';
    assert.equal(gts.findOlderButton(doc, mockWin).button, newerBtn);
  });

  it('dispatches mousedown, mouseup, and click for Closure buttons', () => {
    const fired = [];
    const btn = {
      dispatchEvent: (ev) => fired.push(ev.type),
    };
    gts.clickClosureButton(btn, mockWin);
    assert.deepEqual(fired, ['mousedown', 'mouseup', 'click']);
  });

  it('detects disabled Closure buttons and visible Gmail loading banners', () => {
    const enabledBtn = makeEl({ tag: 'button' });
    const nativeDisabled = makeEl({ tag: 'button' });
    nativeDisabled.disabled = true;
    const closureDisabled = makeEl({ classes: ['T-I-JE'] });

    assert.equal(gts.isButtonDisabled(enabledBtn), false);
    assert.equal(gts.isButtonDisabled(nativeDisabled), true);
    assert.equal(gts.isButtonDisabled(closureDisabled), true);

    const loadingDoc = makeDoc({
      children: [makeEl({ classes: ['v1'], text: 'Loading...' })],
    });
    const hiddenLoadingDoc = makeDoc({
      children: [makeEl({ attrs: { role: 'alert' }, visible: false, text: 'Loading...' })],
    });
    assert.equal(gts.isGmailLoading(loadingDoc, mockWin), true);
    assert.equal(gts.isGmailLoading(hiddenLoadingDoc, mockWin), false);
  });
});

describe('Aggregation, deduplication & exports', () => {
  it('ranks top senders, domains, and normalized subjects with dominant casing', () => {
    const threads = new Map([
      [
        't1',
        {
          threadId: 't1',
          subject: 'Order confirmed',
          senders: [{ email: 'orders@shop.com', name: 'Shop' }],
        },
      ],
      [
        't2',
        {
          threadId: 't2',
          subject: 'Re: Fwd: Order confirmed',
          senders: [
            { email: 'orders@shop.com', name: 'Shop' },
            { email: 'shipping@shop.com', name: 'Shop Logistics' },
          ],
        },
      ],
      [
        't3',
        {
          threadId: 't3',
          subject: 'ORDER CONFIRMED',
          senders: [{ email: 'support@shop.com', name: 'Shop Support' }],
        },
      ],
      [
        't4',
        {
          threadId: 't4',
          subject: 'Weekly digest',
          senders: [{ email: 'digest@news.io', name: 'News' }],
        },
      ],
      [
        't5',
        {
          threadId: 't5',
          subject: '',
          senders: [{ email: 'anon@example.com', name: '' }],
        },
      ],
    ]);

    const summary = gts.aggregateResults(threads, {
      baseQuery: 'in:inbox is:unread',
      originAndPath: 'https://mail.google.com/mail/u/0/',
      pagesScanned: 1,
      generatedAt: '2026-12-17T18:00:00.000Z',
    });

    assert.equal(summary.totalThreads, 5);
    assert.equal(summary.senders[0].email, 'orders@shop.com');
    assert.equal(summary.senders[0].threadCount, 2);

    // shop.com appears in t1, t2, t3 -> 3 unique threads (t2 has 2 shop.com senders, counted once)
    assert.equal(summary.domains[0].domain, 'shop.com');
    assert.equal(summary.domains[0].threadCount, 3);
    assert.equal(summary.domains[0].uniqueSenderCount, 3);

    // Subjects: t1 ("Order confirmed"), t2 ("Re: Fwd: Order confirmed"), t3 ("ORDER CONFIRMED") -> 3 threads
    assert.equal(summary.subjects.length, 3);
    assert.equal(summary.subjects[0].subject, 'Order confirmed');
    assert.equal(summary.subjects[0].threadCount, 3);
    assert.equal(summary.subjects[0].uniqueSenderCount, 3);
    assert.equal(summary.subjects[0].query, 'in:inbox is:unread subject:"Order confirmed"');
    assert.equal(
      summary.subjects[0].url,
      'https://mail.google.com/mail/u/0/#search/in%3Ainbox+is%3Aunread+subject%3A%22Order+confirmed%22'
    );

    const emptySubj = summary.subjects.find((s) => s.isEmpty);
    assert.ok(emptySubj);
    assert.equal(emptySubj.subject, '(no subject)');
    assert.equal(emptySubj.query, 'in:inbox is:unread');
  });

  it('escapes CSV cells, TSV cells, and HTML entities safely and neutralizes formula injection', () => {
    assert.equal(gts.escapeCsvCell('Hello, "World"'), '"Hello, ""World"""');
    assert.equal(gts.escapeCsvCell('=HYPERLINK("http://evil")'), '"\'=HYPERLINK(""http://evil"")"');
    assert.equal(gts.escapeCsvCell('+123'), "'+123");
    assert.equal(gts.escapeHtml(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
    assert.equal(gts.escapeHtml(null), '');

    const formulaTsv = gts.formatTsv(
      [
        {
          rank: 1,
          subject: '=SUM(A1:A2)',
          threadCount: 1,
          pct: 100,
          uniqueSenderCount: 1,
          topSenders: ['+evil@example.com'],
          query: 'in:inbox is:unread',
          url: 'https://mail.google.com/mail/u/0/#search/in%3Ainbox',
        },
      ],
      'subjects'
    );
    assert.ok(formulaTsv.includes("\t'=SUM(A1:A2)\t"));
    assert.ok(formulaTsv.includes("\t'+evil@example.com\t"));
  });

  it('generates valid CSV, TSV, and HTML reports including Top Subjects', () => {
    const threads = new Map([
      [
        't1',
        {
          threadId: 't1',
          subject: 'Big <Sale> & "Deals"',
          senders: [{ email: 'promo@store.com', name: 'Store & Co' }],
        },
      ],
    ]);
    const summary = gts.aggregateResults(threads, {
      baseQuery: 'in:inbox is:unread',
      originAndPath: 'https://mail.google.com/mail/u/0/',
      pagesScanned: 1,
    });

    const csv = gts.formatCsv(summary.senders, 'senders');
    assert.ok(csv.startsWith('\uFEFFRank,Email,Display Name'));
    assert.ok(csv.includes('promo@store.com'));

    const dCsv = gts.formatCsv(summary.domains, 'domains');
    assert.ok(dCsv.includes('store.com'));

    const sCsv = gts.formatCsv(summary.subjects, 'subjects');
    assert.ok(sCsv.startsWith('\uFEFFRank,Subject,Threads'));
    assert.ok(sCsv.includes('Big <Sale> & ""Deals""'));

    const tsv = gts.formatTsv(summary.senders, 'senders');
    assert.ok(tsv.includes('\tpromo@store.com\t'));

    const subjTsv = gts.formatTsv(summary.subjects, 'subjects');
    assert.ok(subjTsv.startsWith('Rank\tSubject\tThreads'));
    assert.ok(subjTsv.includes('Big <Sale> & "Deals"'));

    // CSV and TSV share one column table per view
    for (const view of ['senders', 'domains', 'subjects']) {
      const csvHeader = gts.formatCsv(summary[view], view).slice(1).split('\r\n')[0];
      const tsvHeader = gts.formatTsv(summary[view], view).split('\n')[0];
      assert.equal(csvHeader.replace(/,/g, '\t'), tsvHeader);
    }

    // Console rows skip export-only columns (URLs, samples)
    const [consoleRow] = gts.toConsoleRows(summary.senders, 'senders');
    assert.equal(consoleRow.Email, 'promo@store.com');
    assert.equal(consoleRow['% of Scanned'], '100.00%');
    assert.ok(!('Gmail URL' in consoleRow));
    assert.ok(!('Sample Subject' in consoleRow));

    const html = gts.buildStandaloneHtmlReport(summary, 10);
    assert.ok(html.includes('Big &lt;Sale&gt; &amp; &quot;Deals&quot;'));
    assert.ok(html.includes('Store &amp; Co'));
    assert.ok(html.includes('<h2>Top 1 Subjects</h2>'));
    assert.ok(html.includes('Unique subjects: <strong>1</strong>'));
  });
});

describe('Panel geometry', () => {
  it('clamps panel resize dimensions within minimum and viewport bounds', () => {
    assert.deepEqual(gts.clampPanelSize(700, 620, 1440, 900), { width: 700, height: 620 });
    assert.deepEqual(gts.clampPanelSize(120, 100, 1440, 900), { width: 360, height: 300 });
    assert.deepEqual(gts.clampPanelSize(2000, 1500, 1200, 800), { width: 1168, height: 768 });
  });
});

describe('Security & Trusted Types compliance', () => {
  it('never uses innerHTML, cssText, style injection, eval, network APIs, or literal BOMs', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'gmail-topn.js'), 'utf8');
    // Strip comments with the JS-aware compactor so URLs like https:// never hide code on the same line
    const codeOnly = bookmarklet.compactJs(src);

    assert.equal(src.includes('\uFEFF'), false, 'Source must use \\uFEFF escape, not a literal BOM');

    const forbidden = [
      /\.innerHTML\b/,
      /\.outerHTML\b/,
      /\.insertAdjacentHTML\b/,
      /\.cssText\b/,
      /\bcreateElement\s*\(\s*['"]style['"]\s*\)/i,
      /\bdocument\.write\b/,
      /\beval\s*\(/,
      /\bnew\s+Function\b/,
      /\bfetch\s*\(/,
      /\bXMLHttpRequest\b/,
      /\bsendBeacon\b/,
    ];
    for (const rx of forbidden) {
      assert.equal(rx.test(codeOnly), false, `Forbidden API matched: ${rx}`);
    }
  });
});

describe('Bookmarklet compactor & builder', () => {
  it('strips comments while preserving URLs, regexes, division, and nested template literals', () => {
    const sample = [
      '/* block comment */',
      'const url = "https://mail.google.com/mail/u/0/#search/a"; // line comment',
      'const rx = /\\/p\\d+$/i;',
      'const rxClass = /[a/b]+/g;',
      'const ratio = (10 / 2) + (20 / 4);',
      'const nested = `outer ${true ? `inner ${{ k: "v" }.k}` : "no"}`;',
    ].join('\n');

    const compacted = bookmarklet.compactJs(sample);
    assert.equal(compacted.includes('block comment'), false);
    assert.equal(compacted.includes('line comment'), false);
    assert.ok(compacted.includes('https://mail.google.com/mail/u/0/#search/a'));
    assert.ok(compacted.includes('/\\/p\\d+$/i'));
    assert.ok(compacted.includes('/[a/b]+/g'));

    // Execute compacted snippet in an isolated VM context to prove semantic equivalence
    const ctx = vm.createContext({});
    vm.runInContext(compacted + '\nthis.res = { url, rx: rx.test("/p4"), ratio, nested };', ctx);
    assert.equal(ctx.res.url, 'https://mail.google.com/mail/u/0/#search/a');
    assert.equal(ctx.res.rx, true);
    assert.equal(ctx.res.ratio, 10);
    assert.equal(ctx.res.nested, 'outer inner v');
  });

  it('handles keyword property division and digit-dot spacing safely', () => {
    const sample = [
      '  /* leading comment */ const obj = { in: 10, of: 20, return: 8 };',
      'const div1 = obj.in / 2 + obj.of / 4;',
      'const div2 = obj?.return / 2 + obj.',
      'in / 5;',
      'const s1 = 1 .toString();',
      'const s2 = 2',
      '.toString();',
    ].join('\n');

    const compacted = bookmarklet.compactJs(sample);
    assert.ok(compacted.startsWith('const obj='));

    const ctx = vm.createContext({});
    vm.runInContext(compacted + '\nthis.res = { div1, div2, s1, s2 };', ctx);
    assert.deepEqual({ ...ctx.res }, { div1: 10, div2: 6, s1: '1', s2: '2' });
  });

  it('compacts trailing commas, operator newlines, arrow parens, and adjacent decls safely', () => {
    const sample = [
      'const a = { k: 1, };',
      'const b = [1, 2, ];',
      'const sparse1 = [,];',
      'const sparse2 = [1,,];',
      'const sum = 1 +',
      '  2;',
      'const fn = (x) => x * 2;',
      'const afn = async (x) => x + 1;',
      'let n = 1;',
      'let m = 2;',
      'n++',
      'm--',
      'const asi1 = 10',
      'n += 5;',
      'const asi2 = 20;',
    ].join('\n');

    const compacted = bookmarklet.compactJs(sample);
    assert.ok(compacted.includes('{k:1}'));
    assert.ok(compacted.includes('[1,2]'));
    assert.ok(compacted.includes('[,]'));
    assert.ok(compacted.includes('[1,,]'));
    assert.ok(compacted.includes('fn=x=>x*2'));
    assert.ok(compacted.includes('afn=async(x)=>x+1'));
    assert.ok(compacted.includes('let n=1,m=2;'));

    const ctx = vm.createContext({});
    vm.runInContext(
      compacted +
        '\nthis.res = { a: a.k, bLen: b.length, s1: sparse1.length, s2: sparse2.length, sum, fn: fn(3), n, m, asi: asi1 + asi2 };',
      ctx
    );
    assert.deepEqual(
      { ...ctx.res },
      { a: 1, bLen: 2, s1: 1, s2: 2, sum: 3, fn: 6, n: 7, m: 1, asi: 30 }
    );

    // Skipped `const` across a newline must still chain subsequent `const` merges
    assert.equal(bookmarklet.compactJs('const x = 1;\nconst\n  y = 2;\nconst z = 3;'), 'const x=1,y=2,z=3;');
  });

  it('mangleLocals safely shortens local bindings without breaking properties, shorthands, destructuring, or globals', () => {
    const sample = [
      '(function () {',
      '  const longLocal = 40;',
      '  const ternaryVal = longLocal ? longLocal : 0;',
      '  const keptShorthand = 2;',
      '  const [firstItem, secondItem] = [10, 20];',
      '  const spreadSource = [firstItem, secondItem];',
      '  const spreadCopy = [...spreadSource];',
      '  function computeHelper(inputParam) {',
      '    const { keptKey, nestedKey = 5 } = { keptKey: inputParam };',
      '    const obj = {',
      '      keptShorthand,',
      '      [longLocal]: keptKey + nestedKey,',
      '      methodName() { return this[longLocal]; },',
      '    };',
      '    return obj.methodName() + obj.keptShorthand;',
      '  }',
      '  function callOuterGlobal() { return externalGlobal + 1; }',
      '  function shadowOuterGlobal() { const externalGlobal = 99; return externalGlobal; }',
      '  const namedFnExpr = function innerRecursive(countDown) {',
      '    return countDown <= 0 ? 0 : countDown + innerRecursive(countDown - 1);',
      '  };',
      '  let labelHits = 0;',
      '  outerLabel: for (let idx = 0; idx < 3; idx++) {',
      '    labelHits += 1;',
      '    if (idx === 1) break outerLabel;',
      '  }',
      '  resultOut.val = {',
      '    computed: computeHelper(ternaryVal),',
      '    spreadSum: spreadCopy[0] + spreadCopy[1],',
      '    outerGlobal: callOuterGlobal(),',
      '    shadowed: shadowOuterGlobal(),',
      '    tri: namedFnExpr(3),',
      '    labelHits,',
      '  };',
      '})();',
    ].join('\n');

    const mangled = bookmarklet.mangleLocals(sample);
    assert.ok(mangled.length < sample.length);
    // Pure local bindings are shortened
    assert.equal(mangled.includes('longLocal'), false);
    assert.equal(mangled.includes('computeHelper'), false);
    assert.equal(mangled.includes('spreadSource'), false);
    assert.equal(mangled.includes('innerRecursive'), false);
    // Shorthand props, destructured keys, method names, and shadowed outer globals stay intact
    assert.ok(mangled.includes('keptShorthand'));
    assert.ok(mangled.includes('keptKey'));
    assert.ok(mangled.includes('nestedKey'));
    assert.ok(mangled.includes('methodName'));
    assert.ok(mangled.includes('externalGlobal'));
    assert.ok(mangled.includes('outerLabel'));

    const ctx = vm.createContext({ externalGlobal: 7, resultOut: {} });
    vm.runInContext(mangled, ctx);
    assert.deepEqual(
      { ...ctx.resultOut.val },
      { computed: 47, spreadSum: 30, outerGlobal: 8, shadowed: 99, tri: 6, labelHits: 2 }
    );

    // Bails out safely when eval or with appears
    const withEval = 'const keepMe = 1; eval("keepMe");';
    assert.ok(bookmarklet.mangleLocals(withEval).includes('keepMe'));

    // Octal and BigInt literals are not misparsed as identifiers during mangling
    const numericSample = '(function(){ const o77 = 1; const n = 2; return Number(10n) + 0o77 + o77 + n; })()';
    assert.equal(vm.runInNewContext(bookmarklet.mangleLocals(numericSample)), 76);
  });

  it('builds a valid, self-contained bookmarklet URI from gmail-topn.js under 64 KB', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'gmail-topn.js'), 'utf8');
    const url = bookmarklet.buildBookmarkletUrl(src);

    assert.ok(url.startsWith('javascript:(function()'));
    assert.equal(url.includes('#'), false, 'raw # must be percent-encoded');
    assert.equal(url.includes('?'), false, 'raw ? must be percent-encoded');
    assert.ok(
      url.length < bookmarklet.MAX_BOOKMARKLET_BYTES,
      `bookmarklet too large: ${url.length} bytes`
    );

    const decoded = bookmarklet.decodeBookmarkletUrl(url);
    // Node-only module.exports plumbing must be stripped from the browser bookmarklet
    assert.equal(decoded.includes('module.exports'), false, 'Node-only exports should be stripped');
    // Must parse as valid JavaScript with zero syntax errors
    assert.doesNotThrow(() => new vm.Script(decoded, { filename: 'gmail-topn.bookmarklet.js' }));
    assert.throws(() => bookmarklet.decodeBookmarkletUrl('https://example.com'), /javascript:/);
    assert.throws(
      () => bookmarklet.buildBookmarkletUrl(`'${'a'.repeat(bookmarklet.MAX_BOOKMARKLET_BYTES)}'`),
      /byte budget/
    );

    // Output must be byte-for-byte identical between Node globalThis and a browser window
    const bmkSrc = fs.readFileSync(path.join(__dirname, '..', 'bookmarklet.js'), 'utf8');
    const browserCtx = { parent: {}, status: '', top: {}, name: '', f: {} };
    browserCtx.window = browserCtx;
    browserCtx.self = browserCtx;
    vm.runInNewContext(bmkSrc, browserCtx);
    assert.equal(browserCtx.GmailTopNBookmarklet.buildBookmarkletUrl(src), url);
  });
});

describe('Browser UI & scanner integration', () => {
  const builtBookmarkletCode = bookmarklet.decodeBookmarkletUrl(
    bookmarklet.buildBookmarkletUrl(fs.readFileSync(path.join(__dirname, '..', 'gmail-topn.js'), 'utf8'))
  );

  function makeThreadRow(id, email, name, subject) {
    return makeEl({
      tag: 'tr',
      classes: ['zA', 'zE'],
      children: [
        makeEl({ tag: 'span', attrs: { email, name } }),
        makeEl({ tag: 'span', classes: ['bog'], attrs: { 'data-legacy-thread-id': id }, text: subject }),
      ],
    });
  }

  function bootBookmarklet({
    hostname = 'mail.google.com',
    hash = '#search/in%3Ainbox+is%3Aunread',
    rows = [],
    extraChildren = [],
    fastTimers = false,
  } = {}) {
    const main = makeEl({ attrs: { role: 'main' }, children: rows });
    const doc = makeDoc({
      title: 'Search results - me@gmail.com - Gmail',
      children: [main, ...extraChildren],
    });
    const openedUrls = [];
    const warnings = [];
    const downloads = [];
    const copied = [];
    const tables = [];
    const win = {
      document: doc,
      location: { origin: `https://${hostname}`, pathname: '/mail/u/0/', hash, hostname },
      innerWidth: 1280,
      innerHeight: 900,
      addEventListener() {},
      removeEventListener() {},
      setTimeout: (fn, ms) => setTimeout(fn, fastTimers && ms < 1000 ? Math.min(ms, 5) : ms).unref(),
      clearTimeout,
      getComputedStyle: (node) => node.computedStyle,
      MouseEvent: FakeMouseEvent,
      open: (url) => openedUrls.push(url),
      navigator: { clipboard: { writeText: async (text) => copied.push(text) } },
      console: {
        info() {},
        warn: (m) => warnings.push(m),
        error: console.error,
        table: (r) => tables.push(r),
      },
      URL: { createObjectURL: () => 'blob:mock', revokeObjectURL() {} },
      Blob: class MockBlob {
        constructor(parts, opts) {
          downloads.push({ content: parts[0], type: opts && opts.type });
        }
      },
    };
    win.window = win;
    win.self = win;
    win.globalThis = win;

    const run = () =>
      vm.runInNewContext(builtBookmarkletCode, win, { filename: 'gmail-topn.bookmarklet.js' });
    run();
    return { win, doc, main, openedUrls, warnings, downloads, copied, tables, run };
  }

  function findByText(root, text) {
    if (root.textContent === text) return root;
    for (const child of root.children || []) {
      const hit = findByText(child, text);
      if (hit) return hit;
    }
    return null;
  }

  it('refuses to mount outside mail.google.com', () => {
    const { win, doc, warnings } = bootBookmarklet({ hostname: 'example.com' });
    assert.equal(win.__gmailTopN, undefined);
    assert.equal(doc.body.children.length, 0);
    assert.equal(warnings.length, 1);
  });

  it('boots the built bookmarklet, scans a mock Gmail page, and drives controls & exports', async () => {
    const row1 = makeThreadRow('t1', 'news@acme.com', 'Acme News', 'Weekly Update');
    const row2 = makeThreadRow('t2', 'alerts@acme.com', 'Acme Alerts', 'Security Alert');

    const { win, doc, openedUrls, downloads, copied, tables, run } = bootBookmarklet({
      rows: [row1, row2],
    });

    const { version, versionDate } = win.__gmailTopN;
    assert.ok(Number.isInteger(version) && version >= 109);
    assert.match(versionDate, /^\d{4}-\d{2}-\d{2}$/);
    // index.html parses these exact declarations from the fetched source
    const src = fs.readFileSync(path.join(__dirname, '..', 'gmail-topn.js'), 'utf8');
    assert.equal(src.match(/const VERSION = (\d+);/)[1], String(version));
    assert.equal(src.match(/const VERSION_DATE = '(\d{4}-\d{2}-\d{2})';/)[1], versionDate);
    assert.equal(doc.body.children.length, 2); // panel + pill
    const [panel, pill] = doc.body.children;
    assert.ok(findByText(panel, `v${version} · ${versionDate}`));

    // Re-running restores the existing panel instead of duplicating it
    win.__gmailTopN.minimize();
    assert.equal(panel.style.display, 'none');
    assert.equal(pill.style.display, 'block');
    run();
    assert.equal(doc.body.children.length, 2);
    assert.equal(panel.style.display, 'flex');

    // Run a single-page scan and verify summary + console helpers
    await win.__gmailTopN.start();
    const summary = win.__gmailTopN.getSummary();
    assert.equal(summary.totalThreads, 2);
    assert.equal(summary.pagesScanned, 1);
    assert.equal(summary.domains.length, 1);
    assert.equal(summary.domains[0].domain, 'acme.com');
    assert.equal(win.__gmailTopN.getTop('senders', 1).length, 1);
    assert.equal(win.__gmailTopN.getTop('domains', 5)[0].threadCount, 2);
    assert.equal(win.__gmailTopN.getTop('subjects', 5).length, 2);
    assert.throws(() => win.__gmailTopN.getTop('bogus', 5), /senders, domains, subjects/);

    // Switch tabs, filter, open a row (same-tab & new-tab), and exercise all 5 footer exports
    findByText(panel, 'Top Domains').click();
    const openBtn = findByText(panel, 'Open');
    assert.ok(openBtn);
    openBtn.click();
    assert.ok(win.location.hash.includes('from%3A%40acme.com'));
    openBtn.click({ ctrlKey: true });
    assert.equal(openedUrls.length, 1);

    findByText(panel, 'CSV').click();
    findByText(panel, 'HTML Report').click();
    findByText(panel, 'Copy TSV').click();
    findByText(panel, 'JSON').click();
    findByText(panel, 'Console Table').click();
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(downloads.length, 3);
    assert.ok(downloads[0].content.startsWith('\uFEFFRank,Domain,Threads'));
    assert.ok(downloads[1].content.includes('<!doctype html>'));
    assert.equal(JSON.parse(downloads[2].content).domains[0].domain, 'acme.com');
    assert.equal(copied.length, 1);
    assert.ok(copied[0].includes('acme.com'));
    assert.equal(tables.length, 1);
    assert.equal(tables[0][0].Domain, 'acme.com');

    const searchInput = panel.querySelector('input[type="search"]');
    searchInput.value = 'nomatch';
    searchInput.dispatchEvent({ type: 'input', target: searchInput });
    assert.ok(findByText(panel, 'No results match your filter.'));

    win.__gmailTopN.setSize(600, 500);
    assert.equal(panel.style.width, '600px');
    assert.equal(panel.style.height, '500px');

    findByText(panel, '✕').click();
    assert.equal(panel.style.display, 'none');
    assert.equal(pill.style.display, 'none');
  });

  it('paginates across pages, supports Pause/Resume/Stop, and opens rows in a new tab while scanning', async () => {
    const page1Row = makeThreadRow('p1-t1', 'first@example.com', 'First', 'Page 1 Mail');
    const page2Row = makeThreadRow('p2-t1', 'second@example.com', 'Second', 'Page 2 Mail');
    const olderBtn = makeEl({ attrs: { role: 'button', 'aria-label': 'Older' } });

    let page = 1;
    let onPage2Loaded;
    const page2Ready = new Promise((resolve) => {
      onPage2Loaded = resolve;
    });

    const { win, doc, main, openedUrls } = bootBookmarklet({
      hash: '#inbox',
      rows: [page1Row],
      extraChildren: [olderBtn],
      fastTimers: true,
    });
    const [panel] = doc.body.children;

    olderBtn.addEventListener('click', () => {
      if (page === 1) {
        page = 2;
        win.location.hash = '#inbox/p2';
        main.replaceChildren(page2Row);
        olderBtn.setAttribute('aria-disabled', 'true');
        win.__gmailTopN.pause(); // pause immediately after page 1 finishes advancing
        onPage2Loaded();
      }
    });

    const scanPromise = win.__gmailTopN.start();
    await page2Ready;
    await new Promise((r) => setTimeout(r, 15));

    // While paused mid-scan, clicking Open must open a new tab and leave win.location.hash intact
    const hashBeforeOpen = win.location.hash;
    const openBtn = findByText(panel, 'Open');
    assert.ok(openBtn);
    openBtn.click();
    assert.equal(openedUrls.length, 1);
    assert.equal(win.location.hash, hashBeforeOpen);

    // Resume to finish page 2 and return to page 1 hash (#inbox)
    win.__gmailTopN.pause();
    await scanPromise;

    const summary = win.__gmailTopN.getSummary();
    assert.equal(summary.pagesScanned, 2);
    assert.equal(summary.totalThreads, 2);
    assert.equal(win.location.hash, '#inbox');

    // Stopping during a real 5000ms post-page delay wakes immediately via clearTimeout
    const delayInput = panel.querySelectorAll('input[type="number"]')[2];
    delayInput.value = '5000';
    delayInput.dispatchEvent({ type: 'change', target: delayInput });

    main.replaceChildren(page1Row);
    olderBtn.setAttribute('aria-disabled', 'false');
    let stopTriggered = false;
    olderBtn.addEventListener('click', () => {
      if (!stopTriggered) {
        stopTriggered = true;
        main.replaceChildren(page2Row);
        setTimeout(() => win.__gmailTopN.stop(), 20).unref();
      }
    });

    const t0 = Date.now();
    await win.__gmailTopN.start();
    assert.ok(Date.now() - t0 < 500, 'Stop should wake 5000ms delay immediately');
    assert.equal(win.__gmailTopN.getSummary().pagesScanned, 1);
  });
});
