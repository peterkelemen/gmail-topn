/**
 * Zero-dependency JS compactor and bookmarklet URL builder.
 *
 * Shared by:
 * - index.html (GitHub Pages landing page — builds the bookmarklet live from ./gmail-topn.js)
 * - scripts/build-bookmarklet.js (Node.js CLI helper)
 * - test/gmail-topn.test.js (automated tests)
 */
(function (root) {
  'use strict';

  const REGEX_PRECEDING_KEYWORDS = new Set([
    'return',
    'throw',
    'case',
    'in',
    'of',
    'instanceof',
    'typeof',
    'void',
    'delete',
    'new',
    'else',
    'do',
    'await',
    'yield',
  ]);

  function isIdentStart(ch) {
    return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
  }

  function isIdentPart(ch) {
    return isIdentStart(ch) || (ch >= '0' && ch <= '9');
  }

  /**
   * Strips comments and redundant indentation/blank lines from JavaScript source
   * while preserving strings, template literals (including nested ${...}), regex literals,
   * and line breaks so Automatic Semicolon Insertion (ASI) remains safe.
   */
  function compactJs(source) {
    if (typeof source !== 'string') return '';
    const src = source.replace(/\r\n?/g, '\n');
    const len = src.length;

    let i = 0;
    let out = '';
    let pendingSpace = false;
    let pendingNewline = false;

    // 'expr': '/' starts a regex literal; 'value': '/' is division; 'dot': after '.', next ident is a property name
    let prevTokenKind = 'expr';
    const templateBraceDepths = [];

    function needsSpaceBetween(lastChar, nextChar) {
      if (!lastChar || !nextChar) return false;
      if (isIdentPart(lastChar) && isIdentPart(nextChar)) return true;
      if (lastChar >= '0' && lastChar <= '9' && nextChar === '.') return true;
      if (lastChar === '+' && nextChar === '+') return true;
      if (lastChar === '-' && nextChar === '-') return true;
      if (lastChar === '/' && (nextChar === '/' || nextChar === '*')) return true;
      if (lastChar === '<' && nextChar === '!') return true;
      return false;
    }

    function flushWhitespace(nextChar) {
      const lastChar = out.length > 0 ? out[out.length - 1] : '';
      if (pendingNewline) {
        const canDropNewline =
          !lastChar ||
          lastChar === '\n' ||
          ';{([,?:=&|'.includes(lastChar) ||
          out.endsWith('=>') ||
          ')]}.,;:?'.includes(nextChar);
        if (!canDropNewline) {
          out += '\n';
        } else if (needsSpaceBetween(lastChar, nextChar)) {
          out += ' ';
        }
        pendingNewline = false;
        pendingSpace = false;
      } else if (pendingSpace) {
        if (needsSpaceBetween(lastChar, nextChar)) {
          out += ' ';
        }
        pendingSpace = false;
      }
    }

    function consumeTemplateBody() {
      while (i < len) {
        const ch = src[i];
        if (ch === '\\') {
          out += src.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (ch === '`') {
          out += '`';
          i += 1;
          prevTokenKind = 'value';
          return;
        }
        if (ch === '$' && src[i + 1] === '{') {
          out += '${';
          i += 2;
          templateBraceDepths.push(0);
          prevTokenKind = 'expr';
          return;
        }
        out += ch;
        i += 1;
      }
    }

    while (i < len) {
      const ch = src[i];
      const next = src[i + 1];

      // Horizontal whitespace
      if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
        pendingSpace = true;
        i += 1;
        continue;
      }

      // Newline
      if (ch === '\n') {
        pendingNewline = true;
        pendingSpace = false;
        i += 1;
        continue;
      }

      // Single-line comment
      if (ch === '/' && next === '/') {
        i += 2;
        while (i < len && src[i] !== '\n') i += 1;
        continue;
      }

      // Block comment
      if (ch === '/' && next === '*') {
        let hadNewline = false;
        i += 2;
        while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
          if (src[i] === '\n') hadNewline = true;
          i += 1;
        }
        i += 2; // skip */
        if (hadNewline) {
          pendingNewline = true;
        } else {
          pendingSpace = true;
        }
        continue;
      }

      // Single- or double-quoted string literal
      if (ch === '\'' || ch === '"') {
        flushWhitespace(ch);
        const quote = ch;
        out += quote;
        i += 1;
        while (i < len) {
          const c = src[i];
          if (c === '\\') {
            out += src.slice(i, i + 2);
            i += 2;
            continue;
          }
          out += c;
          i += 1;
          if (c === quote) break;
        }
        prevTokenKind = 'value';
        continue;
      }

      // Template literal start
      if (ch === '`') {
        flushWhitespace(ch);
        out += '`';
        i += 1;
        consumeTemplateBody();
        continue;
      }

      // Regex literal vs division operator
      if (ch === '/' && prevTokenKind === 'expr') {
        flushWhitespace(ch);
        out += '/';
        i += 1;
        let inCharClass = false;
        while (i < len) {
          const c = src[i];
          if (c === '\\') {
            out += src.slice(i, i + 2);
            i += 2;
            continue;
          }
          if (c === '[' && !inCharClass) {
            inCharClass = true;
          } else if (c === ']' && inCharClass) {
            inCharClass = false;
          } else if (c === '/' && !inCharClass) {
            out += '/';
            i += 1;
            break;
          }
          out += c;
          i += 1;
        }
        while (i < len && isIdentStart(src[i])) {
          out += src[i];
          i += 1;
        }
        prevTokenKind = 'value';
        continue;
      }

      // Identifiers & keywords
      if (isIdentStart(ch)) {
        flushWhitespace(ch);
        const start = i;
        i += 1;
        while (i < len && isIdentPart(src[i])) i += 1;
        const word = src.slice(start, i);
        out += word;
        prevTokenKind =
          prevTokenKind !== 'dot' && REGEX_PRECEDING_KEYWORDS.has(word) ? 'expr' : 'value';
        continue;
      }

      // Numeric literals
      if (ch >= '0' && ch <= '9') {
        flushWhitespace(ch);
        const start = i;
        i += 1;
        while (i < len && /[0-9a-fA-FxX._]/.test(src[i])) i += 1;
        out += src.slice(start, i);
        prevTokenKind = 'value';
        continue;
      }

      // Track braces inside template literal `${ ... }` expressions
      if (templateBraceDepths.length > 0 && (ch === '{' || ch === '}')) {
        if (ch === '{') {
          templateBraceDepths[templateBraceDepths.length - 1] += 1;
        } else if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
          flushWhitespace(ch);
          templateBraceDepths.pop();
          out += '}';
          i += 1;
          consumeTemplateBody();
          continue;
        } else {
          templateBraceDepths[templateBraceDepths.length - 1] -= 1;
        }
      }

      // Punctuation & operators
      flushWhitespace(ch);
      if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
        out += ch + next;
        i += 2;
        prevTokenKind = 'value';
        continue;
      }

      out += ch;
      i += 1;
      prevTokenKind = ch === '.' ? 'dot' : ch === ')' || ch === ']' ? 'value' : 'expr';
    }

    return out.trim();
  }

  const MAX_BOOKMARKLET_BYTES = 64 * 1024;

  function stripNodeOnlyBlocks(source) {
    if (typeof source !== 'string') return '';
    return source.replace(/\/\*\s*@node-only-start\s*\*\/[\s\S]*?\/\*\s*@node-only-end\s*\*\//g, '');
  }

  /**
   * Builds a self-contained `javascript:` bookmarklet URI from JS source.
   * Strips `@node-only-start`/`@node-only-end` blocks (such as Node.js test exports),
   * wraps in an IIFE returning undefined so the browser never navigates away from Gmail,
   * and encodes only WHATWG-unsafe/HTML-unsafe characters (`%`, `#`, `?`, `"`, `<`, `>`,
   * whitespace/controls, and non-ASCII) so `{}`/`[]`/`|`/`\` stay 1 byte instead of 3.
   */
  function buildBookmarkletUrl(source) {
    const compacted = compactJs(stripNodeOnlyBlocks(source));
    const wrapped = `(function(){${compacted}})()`;
    const encoded = wrapped.replace(/[\x00-\x20\x7f"#%?<>]|[^\x00-\x7f]+/g, (m) =>
      encodeURIComponent(m)
    );
    return 'javascript:' + encoded;
  }

  function decodeBookmarkletUrl(url) {
    if (typeof url !== 'string' || !url.startsWith('javascript:')) {
      throw new Error('Expected a javascript: bookmarklet URL');
    }
    return decodeURIComponent(url.slice('javascript:'.length));
  }

  const api = {
    MAX_BOOKMARKLET_BYTES,
    compactJs,
    buildBookmarkletUrl,
    decodeBookmarkletUrl,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.GmailTopNBookmarklet = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
