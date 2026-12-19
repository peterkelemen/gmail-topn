'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const bookmarklet = require('../bookmarklet.js');

describe('Security & Trusted Types compliance', () => {
  it('never uses innerHTML, cssText, style injection, eval, network APIs, or literal BOMs', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'gmail-topn.js'), 'utf8');
    // Strip comments with the JS-aware compactor so URLs like https:// never hide code on the same line
    const codeOnly = bookmarklet.compactJs(src);

    assert.equal(
      src.includes('\uFEFF'),
      false,
      'Source must use \\uFEFF escape, not a literal BOM'
    );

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
