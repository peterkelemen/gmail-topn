'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const bookmarklet = require('../bookmarklet.js');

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

  it('keeps ASI-significant newlines, operator continuations, and numeric literals intact', () => {
    const sample = [
      'const a = { k: 1, };',
      'const sparse = [1,,];',
      'const sum = 1 +',
      '  2;',
      'const fn = (x) => x * 2;',
      'let n = 1;',
      'let m = 2;',
      'n++',
      'm--',
      'const asi1 = 10',
      'n += 5;',
      'const asi2 = 20;',
      'const big = Number(10n) + 0o77 + 0x1F + 1_000;',
    ].join('\n');

    const compacted = bookmarklet.compactJs(sample);
    assert.ok(compacted.includes('const sum=1+2;'));
    assert.ok(compacted.includes('n++\nm--\nconst'));

    const ctx = vm.createContext({});
    vm.runInContext(
      compacted +
        '\nthis.res = { a: a.k, s: sparse.length, sum, fn: fn(3), n, m, asi: asi1 + asi2, big };',
      ctx
    );
    assert.deepEqual({ ...ctx.res }, { a: 1, s: 2, sum: 3, fn: 6, n: 7, m: 1, asi: 30, big: 1104 });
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
