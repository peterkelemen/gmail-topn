'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const gts = require('../gmail-topn.js');
const { makeEl, makeDoc, mockWin } = require('./support/mock-dom.js');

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
      children: [makeEl({ tag: 'span', attrs: { email: 'news@daily.io', name: 'Daily News' } })],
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
        makeEl({
          tag: 'span',
          attrs: { email: 'billing@cloud.com', name: 'Cloud Billing' },
          text: 'Cloud Billing',
        }),
        // Duplicate responsive cell for the same sender
        makeEl({
          tag: 'span',
          attrs: { email: 'BILLING@cloud.com', name: '' },
          text: 'Cloud Billing',
        }),
        makeEl({
          tag: 'span',
          classes: ['bog'],
          attrs: { 'data-legacy-thread-id': '18f0abc123' },
          text: 'Invoice #42',
        }),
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
        makeEl({
          tag: 'span',
          classes: ['bog'],
          attrs: { 'data-legacy-thread-id': 't1' },
          text: 'Hello',
        }),
      ],
    });
    const senderlessRow = makeEl({
      tag: 'tr',
      classes: ['zA'],
      children: [
        makeEl({
          tag: 'span',
          classes: ['bog'],
          attrs: { 'data-legacy-thread-id': 't2' },
          text: 'Draft',
        }),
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
