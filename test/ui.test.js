'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const bookmarklet = require('../bookmarklet.js');
const { makeEl, makeDoc, FakeMouseEvent } = require('./support/mock-dom.js');

describe('Browser UI & scanner integration', () => {
  const builtBookmarkletCode = bookmarklet.decodeBookmarkletUrl(
    bookmarklet.buildBookmarkletUrl(
      fs.readFileSync(path.join(__dirname, '..', 'gmail-topn.js'), 'utf8')
    )
  );

  function makeThreadRow(id, email, name, subject) {
    return makeEl({
      tag: 'tr',
      classes: ['zA', 'zE'],
      children: [
        makeEl({ tag: 'span', attrs: { email, name } }),
        makeEl({
          tag: 'span',
          classes: ['bog'],
          attrs: { 'data-legacy-thread-id': id },
          text: subject,
        }),
      ],
    });
  }

  function bootBookmarklet({
    hostname = 'mail.google.com',
    hash = '#search/in%3Ainbox+is%3Aunread',
    rows = [],
    extraChildren = [],
    fastTimers = false,
    DateImpl,
  } = {}) {
    const main = makeEl({ attrs: { role: 'main' }, children: rows });
    const doc = makeDoc({
      title: 'Search results - me@gmail.com - Gmail',
      children: [main, ...extraChildren],
    });
    const openedUrls = [];
    const warnings = [];
    const errors = [];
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
      setTimeout: (fn, ms) =>
        setTimeout(fn, fastTimers && ms < 1000 ? Math.min(ms, 5) : ms).unref(),
      clearTimeout,
      getComputedStyle: (node) => node.computedStyle,
      MouseEvent: FakeMouseEvent,
      open: (url) => openedUrls.push(url),
      navigator: { clipboard: { writeText: async (text) => copied.push(text) } },
      console: {
        info() {},
        warn: (m) => warnings.push(m),
        error: (...args) => errors.push(args),
        table: (r) => tables.push(r),
      },
      URL: { createObjectURL: () => 'blob:mock', revokeObjectURL() {} },
      Blob: class MockBlob {
        constructor(parts, opts) {
          downloads.push({ content: parts[0], type: opts && opts.type });
        }
      },
    };
    if (DateImpl) win.Date = DateImpl;
    win.window = win;
    win.self = win;
    win.globalThis = win;

    const run = () =>
      vm.runInNewContext(builtBookmarkletCode, win, { filename: 'gmail-topn.bookmarklet.js' });
    run();
    return { win, doc, main, openedUrls, warnings, errors, downloads, copied, tables, run };
  }

  function findByText(root, text) {
    if (root.textContent === text) return root;
    for (const child of root.children || []) {
      const hit = findByText(child, text);
      if (hit) return hit;
    }
    return null;
  }

  function findByPrefix(root, prefix) {
    if (typeof root.textContent === 'string' && root.textContent.startsWith(prefix)) return root;
    for (const child of root.children || []) {
      const hit = findByPrefix(child, prefix);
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

  describe('scan loop failure paths', () => {
    it('reports an empty Gmail view without counting a page', async () => {
      const { win, doc } = bootBookmarklet();
      await win.__gmailTopN.start();
      assert.equal(win.__gmailTopN.getSummary().pagesScanned, 0);
      assert.ok(findByPrefix(doc.body.children[0], 'No email rows detected on this page.'));
    });

    it('stops at the max pages cap even when Older is still enabled', async () => {
      const olderBtn = makeEl({ attrs: { role: 'button', 'aria-label': 'Older' } });
      let olderClicks = 0;
      olderBtn.addEventListener('click', () => olderClicks++);
      const { win, doc } = bootBookmarklet({
        rows: [makeThreadRow('t1', 'a@example.com', 'A', 'Hello')],
        extraChildren: [olderBtn],
      });
      const panel = doc.body.children[0];
      const maxPagesInput = panel.querySelectorAll('input[type="number"]')[1];
      maxPagesInput.value = '1';
      maxPagesInput.dispatchEvent({ type: 'change', target: maxPagesInput });

      await win.__gmailTopN.start();
      assert.equal(olderClicks, 0);
      assert.equal(win.__gmailTopN.getSummary().pagesScanned, 1);
      assert.ok(findByPrefix(panel, 'Reached max pages cap (1).'));
    });

    it('retries Older once, then times out and keeps results when Gmail never loads the next page', async () => {
      // Each Date.now() call advances one second so the 15 s page-load timeout passes quickly
      let fakeNow = Date.now();
      class SteppingDate extends Date {
        static now() {
          fakeNow += 1000;
          return fakeNow;
        }
      }
      const olderBtn = makeEl({ attrs: { role: 'button', 'aria-label': 'Older' } });
      let olderClicks = 0;
      olderBtn.addEventListener('click', () => olderClicks++);
      const { win, doc } = bootBookmarklet({
        rows: [makeThreadRow('t1', 'a@example.com', 'A', 'Hello')],
        extraChildren: [olderBtn],
        fastTimers: true,
        DateImpl: SteppingDate,
      });

      await win.__gmailTopN.start();
      assert.equal(olderClicks, 2, 'one click plus one retry');
      assert.equal(win.__gmailTopN.getSummary().totalThreads, 1);
      assert.ok(findByPrefix(doc.body.children[0], 'Stopped waiting for next page'));
    });

    it('reports an error thrown mid-scan and keeps the threads scanned so far', async () => {
      const olderBtn = makeEl({ attrs: { role: 'button', 'aria-label': 'Older' } });
      olderBtn.dispatchEvent = () => {
        throw new Error('boom');
      };
      const { win, doc, errors } = bootBookmarklet({
        rows: [makeThreadRow('t1', 'a@example.com', 'A', 'Hello')],
        extraChildren: [olderBtn],
      });
      await win.__gmailTopN.start();
      assert.equal(errors.length, 1);
      assert.equal(win.__gmailTopN.getSummary().totalThreads, 1);
      assert.ok(findByPrefix(doc.body.children[0], 'Error during scan: boom (kept 1 threads).'));
      // The scanner returns to idle, so a new scan can start
      assert.equal(findByText(doc.body.children[0], 'Start Scan').style.display, 'inline-block');
    });
  });
});
