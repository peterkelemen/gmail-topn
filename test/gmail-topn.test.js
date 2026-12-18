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
  let rest = compound;
  const tagMatch = rest.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tagMatch) {
    if (node.tagName !== tagMatch[0].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  const tokenRx = /\.([a-zA-Z0-9_-]+)|\[([a-zA-Z0-9_-]+)(?:(\*?=)"([^"]*)")?\]/g;
  let consumed = 0;
  let m;
  while ((m = tokenRx.exec(rest)) !== null) {
    if (m.index !== consumed) return false;
    consumed = tokenRx.lastIndex;
    if (m[1]) {
      if (!node.classList.contains(m[1])) return false;
    } else {
      const val = node.getAttribute(m[2]);
      if (m[3] === '=') {
        if (val !== m[4]) return false;
      } else if (m[3] === '*=') {
        if (!val || !val.includes(m[4])) return false;
      } else if (!val) {
        return false;
      }
    }
  }
  return consumed === rest.length && compound.length > 0;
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
  const el = {
    tagName: tag.toUpperCase(),
    textContent: text,
    disabled: false,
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
    getAttribute: (name) => (Object.hasOwn(attrs, name) ? attrs[name] : null),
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
  doc.documentElement = makeEl({ tag: 'html' });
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

  it('detects own email from Gmail title or Google Account aria-label', () => {
    const docFromTitle = {
      title: 'Search results - alex.smith@gmail.com - Gmail',
      querySelectorAll: () => [],
    };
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
    assert.equal(gts.parseQueryFromHash('#category/promotions').baseQuery, 'in:inbox category:promotions');
    assert.equal(gts.parseQueryFromHash('#label/My+Receipts').baseQuery, 'label:"My Receipts"');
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
});

describe('Browser scanner', () => {
  function row(id, email = 'a@example.com') {
    return makeEl({
      tag: 'tr',
      classes: ['zA'],
      children: [
        makeEl({ attrs: { 'data-thread-id': id } }),
        makeEl({ tag: 'span', attrs: { email } }),
      ],
    });
  }

  // Run the browser entry point with a virtual clock so even stalled scans finish quickly.
  function setup(hash = '#inbox') {
    const main = makeEl({ attrs: { role: 'main' }, children: [row('a')] });
    const range = makeEl({ classes: ['Dj'], text: '1–1 of 2' });
    const older = makeEl({ tag: 'button', attrs: { 'aria-label': 'Older' } });
    const doc = makeDoc({ children: [main, range, older] });
    const nodes = [];
    doc.createElement = () => {
      const node = {
        style: {},
        addEventListener(type, fn) { this[type] = fn; },
        setAttribute(key, value) { this[key] = value; },
        append() {},
        appendChild() {},
        replaceChildren() {},
      };
      nodes.push(node);
      return node;
    };
    doc.body = doc.createElement();
    let now = 0;
    const window = {
      ...mockWin,
      document: doc,
      location: { hostname: 'mail.google.com', origin: 'https://mail.google.com', pathname: '/mail/u/0/', hash },
      innerWidth: 1200,
      innerHeight: 900,
      addEventListener(type, fn) { this[type] = fn; },
      setTimeout(fn, ms) {
        now += ms;
        window.tick?.(now);
        fn();
      },
    };
    const source = fs.readFileSync(path.join(__dirname, '../gmail-topn.js'), 'utf8');
    class FakeDate extends Date {
      static now() {
        return now;
      }
    }
    vm.runInNewContext(source, { window, Date: FakeDate, console });
    const find = (text) => nodes.find((n) => n.textContent?.startsWith(text));
    return { api: window.__gmailTopN, window, main, range, older, find, nodes };
  }

  for (const first of ['counter', 'rows']) {
    it(`waits for stable results with ${first} updating first`, async () => {
      const { api, window, main, range, older, find } = setup();
      older.dispatchEvent = (e) => {
        if (e.type !== 'click') return;
        window.location.hash = '#inbox/p2';
        window.hashchange();
        window.tick = (now) => {
          if (first === 'counter' || now >= 540) range.textContent = '2–2 of 2';
          if (first === 'rows' || now >= 540) main.children = [row('b')];
          if (now >= 720) older.disabled = true;
        };
      };
      await api.start();
      assert.equal(api.getSummary().totalThreads, 2);
      assert.equal(api.getSummary().pagesScanned, 2);
      assert.ok(find('Scan complete'));
    });
  }

  it('stops without a second click when only the counter changes', async () => {
    const { api, range, older, find } = setup();
    let clicks = 0;
    older.dispatchEvent = (e) => {
      if (e.type === 'click') clicks += 1;
      range.textContent = '2–2 of 2';
    };
    await api.start();
    assert.equal(clicks, 1);
    assert.equal(api.getSummary().pagesScanned, 1);
    assert.ok(find('Partial scan'));
  });

  it('detects a cycle back to the first page', async () => {
    const { api, main, range, older, find } = setup();
    older.dispatchEvent = (e) => {
      if (e.type !== 'click') return;
      const second = api.getSummary().pagesScanned === 1;
      main.children = [row(second ? 'b' : 'a')];
      range.textContent = second ? '2–2 of 2' : '1–1 of 2';
      older.disabled = !second;
    };
    await api.start();
    assert.equal(api.getSummary().pagesScanned, 2);
    assert.ok(find('Partial scan. Gmail repeated'));
  });

  it('recovers a temporarily hidden toolbar and disables empty subject links', async () => {
    const { api, window, older, find, nodes } = setup();
    older.computedStyle.display = 'none';
    older.disabled = true;
    window.tick = () => {
      older.computedStyle.display = 'block';
    };
    await api.start();
    assert.ok(find('Scan complete'));
    find('Top Subjects').click();
    assert.equal(nodes.findLast((n) => n.textContent === 'Open').disabled, true);
  });

  it('reports missing pagination controls as partial', async () => {
    const { api, older, find } = setup();
    older.computedStyle.display = 'none';
    await api.start();
    assert.ok(find('Partial scan. Gmail pagination'));
  });

  it('preserves the new view when navigation interrupts a paused scan', async () => {
    const { api, window, older, main, find } = setup();
    older.dispatchEvent = (e) => {
      if (e.type !== 'click') return;
      api.pause();
      window.location.hash = '#search/other/p3';
      window.hashchange();
      main.children = [row('other')];
    };
    await api.start();
    assert.equal(window.location.hash, '#search/other/p3');
    assert.equal(api.getSummary().totalThreads, 1);
    assert.ok(find('Partial scan. Gmail view changed'));
  });

  it('blocks unsupported views and later pages even from the console', async () => {
    for (const hash of ['#trash', '#search/', '#inbox/p5']) {
      const { api, find } = setup(hash);
      await api.start();
      assert.equal(api.getSummary().pagesScanned, 0);
      assert.ok(find('Start on page 1'));
    }
  });

  it('counts skipped rows and copies only filtered results', async () => {
    const { api, window, nodes, main, older, find } = setup();
    older.disabled = true;
    main.children.push(row('b', 'b@example.com'), row('c', ''));
    await api.start();
    assert.equal(api.getSummary().skippedRows, 1);
    assert.ok(find('Partial scan'));
    let copied;
    window.navigator = { clipboard: { writeText(text) { copied = text; } } };
    nodes.find((n) => n.type === 'search').input({ target: { value: 'b@' } });
    await find('Copy TSV').click();
    assert.match(copied, /b@example.com/);
    assert.doesNotMatch(copied, /a@example.com/);
  });
});

describe('Aggregation, deduplication & exports', () => {
  it('ranks top senders, domains, and normalized subjects with dominant casing', () => {
    const threads = new Map();
    threads.set('t1', {
      threadId: 't1',
      subject: 'Order confirmed',
      senders: [{ email: 'orders@shop.com', name: 'Shop' }],
    });
    threads.set('t2', {
      threadId: 't2',
      subject: 'Re: Fwd: Order confirmed',
      senders: [
        { email: 'orders@shop.com', name: 'Shop' },
        { email: 'shipping@shop.com', name: 'Shop Logistics' },
      ],
    });
    threads.set('t3', {
      threadId: 't3',
      subject: 'ORDER CONFIRMED',
      senders: [{ email: 'support@shop.com', name: 'Shop Support' }],
    });
    threads.set('t4', {
      threadId: 't4',
      subject: 'Weekly digest',
      senders: [{ email: 'digest@news.io', name: 'News' }],
    });
    threads.set('t5', {
      threadId: 't5',
      subject: '',
      senders: [{ email: 'anon@example.com', name: '' }],
    });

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
    assert.equal(emptySubj.query, null);
    assert.equal(emptySubj.url, null);
    const html = gts.buildStandaloneHtmlReport(summary, 10);
    assert.match(html, /Search unavailable/);
    assert.doesNotMatch(html, /href="[^"]*is%3Aunread"/);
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
      null
    );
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

  it('escapes CSV cells safely and neutralizes formula injection', () => {
    assert.equal(gts.escapeCsvCell('Hello, "World"'), '"Hello, ""World"""');
    assert.equal(gts.escapeCsvCell('=HYPERLINK("http://evil")'), '"\'=HYPERLINK(""http://evil"")"');
    assert.equal(gts.escapeCsvCell('+123'), "'+123");
  });

  it('neutralizes spreadsheet formulas in TSV names and subjects', () => {
    const summary = gts.aggregateResults(new Map([
      ['t1', { subject: '=1+1', senders: [{ email: 'a@example.com', name: '+123' }] }],
    ]));
    assert.ok(gts.formatTsv(summary.senders, 'senders').includes("\t'+123\t"));
    assert.ok(gts.formatTsv(summary.subjects, 'subjects').includes("\t'=1+1\t"));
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
    assert.ok(sCsv.startsWith('\uFEFFRank,Subject,Unread Threads'));
    assert.ok(sCsv.includes('Big <Sale> & ""Deals""'));

    const tsv = gts.formatTsv(summary.senders, 'senders');
    assert.ok(tsv.includes('\tpromo@store.com\t'));

    const subjTsv = gts.formatTsv(summary.subjects, 'subjects');
    assert.ok(subjTsv.startsWith('Rank\tSubject\tUnread Threads'));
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

  it('clamps panel resize dimensions within minimum and viewport bounds', () => {
    assert.deepEqual(gts.clampPanelSize(700, 620, 1440, 900), { width: 700, height: 620 });
    assert.deepEqual(gts.clampPanelSize(120, 100, 1440, 900), { width: 360, height: 300 });
    assert.deepEqual(gts.clampPanelSize(2000, 1500, 1200, 800), { width: 1168, height: 768 });
  });
});

describe('Security & Trusted Types compliance', () => {
  it('never uses innerHTML, outerHTML, insertAdjacentHTML, eval, or network APIs', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'gmail-topn.js'), 'utf8');
    // Strip block comments before checking patterns
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

    const forbidden = [
      /\.innerHTML\b/,
      /\.outerHTML\b/,
      /\.insertAdjacentHTML\b/,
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

  it('builds a valid, self-contained bookmarklet URI from gmail-topn.js under 64 KB', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'gmail-topn.js'), 'utf8');
    const url = bookmarklet.buildBookmarkletUrl(src);

    assert.ok(url.startsWith('javascript:(function()'));
    assert.equal(url.includes('#'), false, 'raw # must be percent-encoded');
    assert.equal(url.includes('?'), false, 'raw ? must be percent-encoded');
    assert.ok(url.length < 64 * 1024, `bookmarklet too large: ${url.length} bytes`);

    const decoded = decodeURIComponent(url.slice('javascript:'.length));
    // Must parse as valid JavaScript with zero syntax errors
    assert.doesNotThrow(() => new vm.Script(decoded, { filename: 'gmail-topn.bookmarklet.js' }));
  });
});
