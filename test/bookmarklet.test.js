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

  it('treats / after an if/while/for condition as a regex, but after a call or property as division', () => {
    const sample = [
      'let r = 0;',
      'if (true) / a b /.test(" a b ") && (r += 1);',
      'if (1) /\\/*x/.test("/x") && (r += 10);',
      'let n = 0;',
      'while (n < 1) / q /.test(" q ") && n++;',
      'const o = { if(v) { return 8 * v; } };',
      'const f = (v) => v;',
      'const div = o.if (2) / 4 / 2 + f(9) / 3;',
    ].join('\n');

    const compacted = bookmarklet.compactJs(sample);
    assert.ok(compacted.includes('/ a b /'), 'regex spaces must survive');
    assert.ok(compacted.includes('/ q /'), 'regex spaces must survive');

    const ctx = vm.createContext({});
    vm.runInContext(compacted + '\nthis.res = { r, n, div };', ctx);
    assert.deepEqual({ ...ctx.res }, { r: 11, n: 1, div: 5 });
  });

  it('treats / after an object literal as division, but after a block as a regex', () => {
    const sample = [
      'const x = { valueOf() { return 8; } } / 2; // halve it',
      'const t = `${{ v: 9 }.v / 3}`; // inside a template',
      'let r = 0;',
      'if (true) { r = 1; } else { r = 2; }',
      '/ k /.test(" k ") && (r += 10);',
      'function f() {}',
      '/ z /.test(" z ") && (r += 100);',
    ].join('\n');

    const compacted = bookmarklet.compactJs(sample);
    assert.equal(compacted.includes('halve'), false);
    assert.ok(compacted.includes('/ k /') && compacted.includes('/ z /'));

    const ctx = vm.createContext({});
    vm.runInContext(compacted + '\nthis.res = { x, t, r };', ctx);
    assert.deepEqual({ ...ctx.res }, { x: 4, t: '3', r: 111 });
  });

  it('treats / after a case or labeled block as a regex, but after a property or ternary object as division', () => {
    const sample = [
      'let r = 0;',
      'switch (1) {',
      '  case 1: { r += 1; }',
      '  / c /.test(" c ") && (r += 10);',
      '}',
      'outer: { r += 100; }',
      '/ l /.test(" l ") && (r += 1000);',
      'const six = { valueOf() { return 6; } };',
      'const o = { a: { valueOf() { return 6; } } / 2, b: 1 };',
      'const tern = r > 0 ? { valueOf() { return 9; } } / 3 : 0; // ternary',
      'const opt = six?.valueOf ? { valueOf() { return 8; } } / 4 : 0;',
      'const nested = `${r ? { v: 10 }.v / 5 : 0}`;',
    ].join('\n');

    const compacted = bookmarklet.compactJs(sample);
    assert.equal(compacted.includes('ternary'), false);
    assert.ok(compacted.includes('/ c /') && compacted.includes('/ l /'));

    const ctx = vm.createContext({});
    vm.runInContext(compacted + '\nthis.res = { r, a: o.a, tern, opt, nested };', ctx);
    assert.deepEqual({ ...ctx.res }, { r: 1111, a: 3, tern: 3, opt: 2, nested: '2' });
  });

  it('treats / after a function or class expression body as division, but after a declaration as a regex', () => {
    const sample = [
      'const fns = [function (a = {}) { return a; } / 2 // fn expression',
      '];',
      'const C = class { static valueOf() { return 8; } } / 2; // class expression',
      'let r = 0;',
      'function decl() {}',
      '/ d /.test(" d ") && (r += 1);',
      'class Decl {}',
      '/ k /.test(" k ") && (r += 10);',
      'const arrow = () => {}',
      '/ a /.test(" a ") && (r += 100);',
      'const o = { class: 1 }; if (o.class) {}',
      '/ p /.test(" p ") && (r += 1000);',
      // ++/-- on their own line apply to the next line (ASI), and the newline must survive
      'let m = 1, n = 1',
      'm',
      '++',
      'n',
      'm',
      '--',
      'n',
    ].join('\n');

    const compacted = bookmarklet.compactJs(sample);
    assert.equal(compacted.includes('expression'), false);
    for (const rx of ['/ d /', '/ k /', '/ a /', '/ p /']) assert.ok(compacted.includes(rx), rx);

    const ctx = vm.createContext({});
    vm.runInContext(compacted + '\nthis.res = { fn: String(fns[0]), C, r, m, n };', ctx);
    assert.deepEqual({ ...ctx.res }, { fn: 'NaN', C: 4, r: 1111, m: 1, n: 1 });
  });

  it('treats / after an async function expression body as division, unless async ends its line', () => {
    const sample = [
      'const fns = [async function () {} / 2 // async expression',
      ', async function* g() {} / 2 // async generator expression',
      '];',
      'let r = 0;',
      'async function decl() {}',
      '/ d /.test(" d ") && (r += 1);',
      'const async = 1;',
      'async',
      'function sep() {}',
      '/ s /.test(" s ") && (r += 10);',
    ].join('\n');

    const compacted = bookmarklet.compactJs(sample);
    assert.equal(compacted.includes('expression'), false);
    assert.ok(compacted.includes('/ d /') && compacted.includes('/ s /'));

    const ctx = vm.createContext({});
    vm.runInContext(compacted + '\nthis.res = { fns: fns.map(String), r };', ctx);
    assert.deepEqual({ ...ctx.res, fns: [...ctx.res.fns] }, { fns: ['NaN', 'NaN'], r: 11 });
  });

  it('leaves comment-like text in strings and templates, escapes, and CRLF line breaks intact', () => {
    const sample = [
      'const s = "/* x */" + \'// y\' + "a\\"b";',
      'const t = `a // no ${1 /* gone */ + 1} /* kept */ \\` ${`${`${2}`}`}`;',
      'const rx = /"/.test(\'"\') && /`/.test("`");',
      'function g() { return',
      '1 }',
    ].join('\r\n');

    const compacted = bookmarklet.compactJs(sample);
    assert.equal(compacted.includes('gone'), false);

    const ctx = vm.createContext({});
    vm.runInContext(compacted + '\nthis.res = { s, t, rx, g: g() };', ctx);
    assert.deepEqual(
      { ...ctx.res },
      { s: '/* x */// ya"b', t: 'a // no 2 /* kept */ ` 2', rx: true, g: undefined }
    );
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
