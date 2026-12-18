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
      if (ch === '\'' || ch === '"') {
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
        tokens.push({ type: 'ident', value: word });
        prevTokenKind =
          prevTokenKind !== 'dot' && REGEX_PRECEDING_KEYWORDS.has(word) ? 'expr' : 'value';
        continue;
      }

      // Numeric literals
      if (ch >= '0' && ch <= '9') {
        const start = i;
        i += 1;
        while (i < len && /[0-9a-fA-FxX._]/.test(src[i])) i += 1;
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
      if ((ch === '=' && next === '>') || (ch === '+' && next === '+') || (ch === '-' && next === '-')) {
        tokens.push({ type: 'punct', value: ch + next });
        i += 2;
        prevTokenKind = ch === '=' ? 'expr' : 'value';
        continue;
      }

      tokens.push({ type: 'punct', value: ch });
      i += 1;
      prevTokenKind = ch === '.' ? 'dot' : ch === ')' || ch === ']' ? 'value' : 'expr';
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

  function emitCompacted(tokens, renameMap) {
    const nonWs = [];
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].type !== 'ws') nonWs.push(i);
    }

    // 1. Drop redundant parens around single-identifier arrow params: (x)=> -> x=>
    //    Only after safe delimiters (never after `async`/`return` where a space costs more).
    const skipIdx = new Set();
    for (let k = 0; k + 3 < nonWs.length; k++) {
      const t0 = tokens[nonWs[k]];
      const t1 = tokens[nonWs[k + 1]];
      const t2 = tokens[nonWs[k + 2]];
      const t3 = tokens[nonWs[k + 3]];
      if (
        t0.type === 'punct' &&
        t0.value === '(' &&
        t1.type === 'ident' &&
        t2.type === 'punct' &&
        t2.value === ')' &&
        t3.type === 'punct' &&
        t3.value === '=>'
      ) {
        const prev = k > 0 ? tokens[nonWs[k - 1]] : null;
        if (!prev || (prev.type === 'punct' && ('(,:=?[{;'.includes(prev.value) || prev.value === '=>'))) {
          skipIdx.add(nonWs[k]);
          skipIdx.add(nonWs[k + 2]);
        }
      }
    }

    // 2. Merge consecutive statement-level `const`/`let` declarations: `const a=1;const b=2;` -> `const a=1,b=2;`
    //    Resets on any kept ASI newline at statement level so semicolon-less code stays safe.
    const replaceIdx = new Map();
    const declStack = [null];
    const parenStack = [0];
    const bracketStack = [0];
    let stmtStart = true;
    for (let k = 0; k < nonWs.length; k++) {
      const idx = nonWs[k];
      if (skipIdx.has(idx)) continue;
      const t = tokens[idx];
      const top = declStack.length - 1;

      // If an ASI-relevant newline separates the previous token from this one at statement level,
      // any prior declaration may have ended without a semicolon.
      if (k > 0 && parenStack[top] === 0 && bracketStack[top] === 0 && declStack[top]) {
        const prevIdx = nonWs[k - 1];
        let hadNl = false;
        for (let j = prevIdx + 1; j < idx; j++) {
          if (tokens[j].type === 'ws' && tokens[j].hasNewline) {
            hadNl = true;
            break;
          }
        }
        if (hadNl && !canDropNewlineBetween(tokens[prevIdx].value, t.value[0] || '')) {
          declStack[top] = null;
          stmtStart = true;
        }
      }

      if (t.type === 'punct') {
        if (t.value === '(') {
          parenStack[top] += 1;
          stmtStart = false;
        } else if (t.value === ')') {
          parenStack[top] = Math.max(0, parenStack[top] - 1);
          stmtStart = false;
        } else if (t.value === '[') {
          bracketStack[top] += 1;
          stmtStart = false;
        } else if (t.value === ']') {
          bracketStack[top] = Math.max(0, bracketStack[top] - 1);
          stmtStart = false;
        } else if (t.value === '{') {
          declStack.push(null);
          parenStack.push(0);
          bracketStack.push(0);
          stmtStart = true;
        } else if (t.value === '}') {
          if (declStack.length > 1) {
            declStack.pop();
            parenStack.pop();
            bracketStack.pop();
          }
          stmtStart = declStack[declStack.length - 1] === null;
        } else if (t.value === ';' && parenStack[top] === 0 && bracketStack[top] === 0) {
          const curDecl = declStack[top];
          const nextTok = k + 1 < nonWs.length ? tokens[nonWs[k + 1]] : null;
          const next2 = k + 2 < nonWs.length ? tokens[nonWs[k + 2]] : null;
          if (
            curDecl &&
            nextTok &&
            nextTok.type === 'ident' &&
            nextTok.value === curDecl &&
            !(next2 && next2.type === 'punct' && next2.value === ':')
          ) {
            replaceIdx.set(idx, ',');
            skipIdx.add(nonWs[k + 1]);
            stmtStart = false;
          } else {
            declStack[top] = null;
            stmtStart = true;
          }
        } else if (t.value === ':' && parenStack[top] === 0 && bracketStack[top] === 0) {
          stmtStart = declStack[top] === null;
        } else {
          stmtStart = false;
        }
        continue;
      }

      const nextTok = k + 1 < nonWs.length ? tokens[nonWs[k + 1]] : null;
      if (
        t.type === 'ident' &&
        stmtStart &&
        parenStack[top] === 0 &&
        bracketStack[top] === 0 &&
        (t.value === 'const' || t.value === 'let') &&
        !(nextTok && nextTok.type === 'punct' && nextTok.value === ':')
      ) {
        declStack[top] = t.value;
      }
      stmtStart = false;
    }

    let out = '';
    let pendingSpace = false;
    let pendingNewline = false;

    for (let i = 0; i < tokens.length; i++) {
      if (skipIdx.has(i)) continue;
      const tok = tokens[i];
      if (tok.type === 'ws') {
        if (tok.hasNewline) {
          pendingNewline = true;
          pendingSpace = false;
        } else if (!pendingNewline) {
          pendingSpace = true;
        }
        continue;
      }

      const val = replaceIdx.has(i)
        ? replaceIdx.get(i)
        : tok.type === 'ident' && renameMap && renameMap.has(tok.value)
          ? renameMap.get(tok.value)
          : tok.value;

      // Drop redundant trailing commas before }, ), and non-sparse ]
      if (tok.type === 'punct' && (val === '}' || val === ')' || val === ']') && out.endsWith(',')) {
        const beforeComma = out.length >= 2 ? out[out.length - 2] : '';
        if (val !== ']' || (beforeComma !== '[' && beforeComma !== ',')) {
          out = out.slice(0, -1);
        }
      }

      const nextChar = val[0] || '';
      const lastChar = out.length > 0 ? out[out.length - 1] : '';
      if (pendingNewline) {
        if (!canDropNewlineBetween(out, nextChar)) {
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

      out += val;
    }

    return out.trim();
  }

  /**
   * Strips comments and redundant whitespace/syntax from JavaScript source while
   * preserving strings, template literals (including nested ${...}), regex literals,
   * and ASI-significant line breaks.
   */
  function compactJs(source) {
    if (typeof source !== 'string') return '';
    return emitCompacted(tokenizeJs(source), null);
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
