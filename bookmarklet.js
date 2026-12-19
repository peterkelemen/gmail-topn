/**
 * Zero-dependency JS comment/whitespace stripper and bookmarklet URL builder.
 *
 * Shared by:
 * - index.html (GitHub Pages landing page — builds the bookmarklet live from ./gmail-topn.js)
 * - scripts/build-bookmarklet.js (Node.js CLI helper)
 * - test/*.test.js (automated tests)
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

  // A regex, not division, may follow the closing paren of these statements: `if (x) /re/.test(s)`
  const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

  // `{` after these words (or after most operators) opens an object literal, not a block
  const OBJECT_PRECEDING_KEYWORDS = new Set([
    'return',
    'throw',
    'in',
    'of',
    'instanceof',
    'typeof',
    'void',
    'delete',
    'await',
    'yield',
  ]);
  // `{` after these punctuators opens a block (or arrow/function body), not an object literal
  const BLOCK_PRECEDING_PUNCT = new Set([')', ']', '}', ';', '{', '=>', '++', '--']);

  function isIdentStart(ch) {
    return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
  }

  function isIdentPart(ch) {
    return isIdentStart(ch) || (ch >= '0' && ch <= '9');
  }

  /**
   * Lexes JavaScript source into tokens while stripping comments (converting them to
   * whitespace tokens that preserve newlines for ASI) and keeping strings, template
   * literals (including nested ${...}), and regex literals intact.
   */
  function tokenizeJs(source) {
    const src = typeof source === 'string' ? source.replace(/\r\n?/g, '\n') : '';
    const len = src.length;
    const tokens = [];
    let i = 0;

    // 'expr': '/' starts a regex literal; 'value': '/' is division; 'dot': after '.', next ident is a property name
    let prevTokenKind = 'expr';
    const templateBraceDepths = [];
    // One entry per open '(': true when it opens an if/while/for/with condition
    const parenIsControl = [];
    // One entry per open '{': true when it opens an object literal, after which '/' is division
    const braceIsObject = [];
    // Unmatched ternary '?' count per bracket level, so a ':' can be told apart from a
    // case/default/label colon (block follows) or an object property colon (object follows)
    const ternaryDepths = [0];

    function pushWs(hasNewline) {
      const last = tokens[tokens.length - 1];
      if (last && last.type === 'ws') {
        if (hasNewline) last.hasNewline = true;
      } else {
        tokens.push({ type: 'ws', value: '', hasNewline });
      }
    }

    function consumeTemplateBody() {
      const start = i;
      while (i < len) {
        const ch = src[i];
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === '`') {
          i += 1;
          tokens.push({ type: 'other', value: src.slice(start, i) });
          prevTokenKind = 'value';
          return;
        }
        if (ch === '$' && src[i + 1] === '{') {
          i += 2;
          tokens.push({ type: 'other', value: src.slice(start, i) });
          templateBraceDepths.push(0);
          ternaryDepths.push(0);
          prevTokenKind = 'expr';
          return;
        }
        i += 1;
      }
      tokens.push({ type: 'other', value: src.slice(start, i) });
    }

    while (i < len) {
      const ch = src[i];
      const next = src[i + 1];

      // Horizontal whitespace
      if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
        pushWs(false);
        i += 1;
        continue;
      }

      // Newline
      if (ch === '\n') {
        pushWs(true);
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
        pushWs(hadNewline);
        continue;
      }

      // Single- or double-quoted string literal
      if (ch === "'" || ch === '"') {
        const start = i;
        const quote = ch;
        i += 1;
        while (i < len) {
          const c = src[i];
          if (c === '\\') {
            i += 2;
            continue;
          }
          i += 1;
          if (c === quote) break;
        }
        tokens.push({ type: 'other', value: src.slice(start, i) });
        prevTokenKind = 'value';
        continue;
      }

      // Template literal start
      if (ch === '`') {
        i += 1;
        tokens.push({ type: 'other', value: '`' });
        consumeTemplateBody();
        continue;
      }

      // Regex literal vs division operator
      if (ch === '/' && prevTokenKind === 'expr') {
        const start = i;
        i += 1;
        let inCharClass = false;
        while (i < len) {
          const c = src[i];
          if (c === '\\') {
            i += 2;
            continue;
          }
          if (c === '[' && !inCharClass) {
            inCharClass = true;
          } else if (c === ']' && inCharClass) {
            inCharClass = false;
          } else if (c === '/' && !inCharClass) {
            i += 1;
            break;
          }
          i += 1;
        }
        while (i < len && isIdentStart(src[i])) i += 1;
        tokens.push({ type: 'other', value: src.slice(start, i) });
        prevTokenKind = 'value';
        continue;
      }

      // Identifiers & keywords
      if (isIdentStart(ch)) {
        const start = i;
        i += 1;
        while (i < len && isIdentPart(src[i])) i += 1;
        const word = src.slice(start, i);
        const isControl = prevTokenKind !== 'dot' && CONTROL_PAREN_KEYWORDS.has(word);
        tokens.push({ type: 'ident', value: word, isControl });
        prevTokenKind =
          prevTokenKind !== 'dot' && REGEX_PRECEDING_KEYWORDS.has(word) ? 'expr' : 'value';
        continue;
      }

      // Numeric literals (decimal, hex, binary, octal, BigInt, separators)
      if (ch >= '0' && ch <= '9') {
        const start = i;
        i += 1;
        while (i < len && /[0-9a-fA-FxXbBoOn._]/.test(src[i])) i += 1;
        tokens.push({ type: 'other', value: src.slice(start, i) });
        prevTokenKind = 'value';
        continue;
      }

      // Track braces inside template literal `${ ... }` expressions
      if (templateBraceDepths.length > 0 && (ch === '{' || ch === '}')) {
        if (ch === '{') {
          templateBraceDepths[templateBraceDepths.length - 1] += 1;
        } else if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
          templateBraceDepths.pop();
          ternaryDepths.pop();
          tokens.push({ type: 'other', value: '}' });
          i += 1;
          consumeTemplateBody();
          continue;
        } else {
          templateBraceDepths[templateBraceDepths.length - 1] -= 1;
        }
      }

      // Multi-char punctuation: spread/rest `...`, arrow `=>`, `++`, `--`
      if (ch === '.' && next === '.' && src[i + 2] === '.') {
        tokens.push({ type: 'punct', value: '...' });
        i += 3;
        prevTokenKind = 'expr';
        continue;
      }
      if (
        (ch === '=' && next === '>') ||
        (ch === '+' && next === '+') ||
        (ch === '-' && next === '-')
      ) {
        tokens.push({ type: 'punct', value: ch + next });
        i += 2;
        prevTokenKind = ch === '=' ? 'expr' : 'value';
        continue;
      }

      const last = tokens.findLast((t) => t.type !== 'ws');
      if (ch === '(') {
        parenIsControl.push(!!last && last.isControl === true);
      } else if (ch === '{') {
        braceIsObject.push(
          !!last &&
            (last.type === 'punct'
              ? !BLOCK_PRECEDING_PUNCT.has(last.value) && !last.opensBlock
              : last.type === 'ident' && OBJECT_PRECEDING_KEYWORDS.has(last.value))
        );
      }
      const closesControlParen = ch === ')' && parenIsControl.pop() === true;
      const closesObject = ch === '}' && braceIsObject.pop() === true;

      // A ':' that ends a case/default clause or a label (not a ternary or object property)
      let opensBlock = false;
      const top = ternaryDepths.length - 1;
      if (ch === '(' || ch === '[' || ch === '{') {
        ternaryDepths.push(0);
      } else if (ch === ')' || ch === ']' || ch === '}') {
        if (top > 0) ternaryDepths.pop();
      } else if (ch === '?') {
        // Skip `??`, `??=` and optional chaining `?.` (but not `cond?.5:1`)
        const isOptionalChain = next === '.' && !(src[i + 2] >= '0' && src[i + 2] <= '9');
        if (next !== '?' && src[i - 1] !== '?' && !isOptionalChain) ternaryDepths[top] += 1;
      } else if (ch === ':') {
        if (ternaryDepths[top] > 0) ternaryDepths[top] -= 1;
        else opensBlock = braceIsObject[braceIsObject.length - 1] !== true;
      }

      tokens.push({ type: 'punct', value: ch, opensBlock });
      i += 1;
      if (ch === '.') prevTokenKind = 'dot';
      else if ((ch === ')' && !closesControlParen) || ch === ']' || closesObject) {
        prevTokenKind = 'value';
      } else prevTokenKind = 'expr';
    }

    return tokens;
  }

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

  function canDropNewlineBetween(prevText, nextChar) {
    const lastChar = prevText.length > 0 ? prevText[prevText.length - 1] : '';
    return (
      !lastChar ||
      lastChar === '\n' ||
      ';{([,?:=&|*%<>^~'.includes(lastChar) ||
      (lastChar === '+' && !prevText.endsWith('++')) ||
      (lastChar === '-' && !prevText.endsWith('--')) ||
      ')]}.,;:?'.includes(nextChar)
    );
  }

  /**
   * Strips comments and redundant whitespace from JavaScript source while preserving
   * strings, template literals (including nested ${...}), regex literals, identifier
   * names, and ASI-significant line breaks.
   */
  function compactJs(source) {
    if (typeof source !== 'string') return '';
    let out = '';
    let pendingWs = null;
    for (const tok of tokenizeJs(source)) {
      if (tok.type === 'ws') {
        pendingWs = tok;
        continue;
      }
      const nextChar = tok.value[0] || '';
      if (pendingWs) {
        if (pendingWs.hasNewline && !canDropNewlineBetween(out, nextChar)) {
          out += '\n';
        } else if (needsSpaceBetween(out[out.length - 1] || '', nextChar)) {
          out += ' ';
        }
        pendingWs = null;
      }
      out += tok.value;
    }
    return out.trim();
  }

  const MAX_BOOKMARKLET_BYTES = 64 * 1024;

  function stripNodeOnlyBlocks(source) {
    if (typeof source !== 'string') return '';
    return source.replace(
      /\/\*\s*@node-only-start\s*\*\/[\s\S]*?\/\*\s*@node-only-end\s*\*\//g,
      ''
    );
  }

  /**
   * Builds a self-contained `javascript:` bookmarklet URI from JS source.
   * Strips `@node-only-start`/`@node-only-end` blocks (such as Node.js test exports),
   * strips comments and whitespace, wraps in an IIFE returning
   * undefined so the browser never navigates away from Gmail, and encodes only
   * WHATWG-unsafe/HTML-unsafe characters (`%`, `#`, `?`, `"`, `<`, `>`, whitespace/controls,
   * and non-ASCII) so `{}`/`[]`/`|`/`\` stay 1 byte instead of 3.
   */
  function buildBookmarkletUrl(source) {
    const compacted = compactJs(stripNodeOnlyBlocks(source));
    const wrapped = `(function(){${compacted}})()`;
    const encoded = wrapped.replace(/[\x00-\x20\x7f"#%?<>]|[^\x00-\x7f]+/g, (m) =>
      encodeURIComponent(m)
    );
    const url = 'javascript:' + encoded;
    if (url.length >= MAX_BOOKMARKLET_BYTES) {
      throw new Error(
        `Bookmarklet exceeds ${MAX_BOOKMARKLET_BYTES.toLocaleString()} byte budget (${url.length.toLocaleString()} bytes)`
      );
    }
    return url;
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
