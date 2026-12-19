/**
 * Zero-dependency JS comment/whitespace stripper and bookmarklet URL builder.
 *
 * Shared by:
 * - index.html (GitHub Pages landing page — builds the bookmarklet live from ./gmail-topn.js)
 * - scripts/build-bookmarklet.js (Node.js CLI helper)
 * - test/*.test.js (automated tests)
 *
 * The compactor is a lexer, not a parser: it guesses whether each `/` starts a regex or is
 * division from the tokens before it, and whether each `{` opens an object, a block, or a
 * function/class expression body. Known gaps, where it guesses wrong and can emit broken
 * code (for example by joining a `// comment` with the next line):
 * - Identifiers must be ASCII: a non-ASCII letter or `\u` escape in a name breaks spacing
 *   (`const é = 1` becomes `consté=1`) and the `/` guess after it.
 * - `await` and `yield` used as variable names (non-module code): a `/` after them is
 *   read as a regex.
 * - A function expression in a class's `extends` clause (`class extends function () {} {}`):
 *   the class body is read as a block, so a `/` after it is read as a regex.
 * gmail-topn.js avoids all of these. Handle a new case only when real code needs it.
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

  // True when `last` (the previous non-whitespace token) leaves the parser expecting an
  // expression operand rather than a new statement, so a following `{` opens an object literal
  function startsExpression(last) {
    if (!last) return false;
    if (last.type === 'punct') return !BLOCK_PRECEDING_PUNCT.has(last.value) && !last.opensBlock;
    return last.type === 'ident' && OBJECT_PRECEDING_KEYWORDS.has(last.value);
  }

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
    // One frame per open bracket, innermost last; frames[0] is the top level. Each frame has:
    // - kind: '(', '[', '{' or '${' (a template literal expression)
    // - isControl: '(' opens an if/while/for/with condition, so a regex may follow its ')'
    // - isObject: '{' opens an object literal, so '/' after its '}' is division
    // - isExprBody: '{' opens the body of a function or class expression, so '/' after its
    //   '}' is division too (unlike after a declaration's or an arrow function's body)
    // - bodyPending: a `function`/`class` expression in this frame has not opened its body yet
    // - ternaries: unmatched ternary '?' count, so a ':' can be told apart from an object
    //   property colon (object follows) or a case/default/label colon (block follows)
    const newFrame = (kind, flags) => ({
      kind,
      isControl: false,
      isObject: false,
      isExprBody: false,
      bodyPending: false,
      ternaries: 0,
      ...flags,
    });
    const frames = [newFrame('top')];
    function openFrame(kind, flags) {
      frames.push(newFrame(kind, flags));
    }

    // Index of the last non-whitespace token at or before `from`, or -1
    function lastSignificantIndex(from) {
      let k = from;
      while (k >= 0 && tokens[k].type === 'ws') k -= 1;
      return k;
    }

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
          openFrame('${');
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
        const isKeyword = prevTokenKind !== 'dot';
        const isControl = isKeyword && CONTROL_PAREN_KEYWORDS.has(word);
        // The next '{' opened in this frame is the expression's body: after `function` the
        // name and (params) come first, after `class` the name and `extends ...` clause
        if (isKeyword && (word === 'function' || word === 'class')) {
          let k = lastSignificantIndex(tokens.length - 1);
          // In `async function`, the expression starts at `async`; a line break between them
          // makes `async` a separate statement (ASI), so only same-line `async` counts
          if (
            word === 'function' &&
            k >= 0 &&
            tokens[k].type === 'ident' &&
            tokens[k].value === 'async' &&
            !tokens[tokens.length - 1].hasNewline
          ) {
            k = lastSignificantIndex(k - 1);
          }
          if (startsExpression(tokens[k])) frames[frames.length - 1].bodyPending = true;
        }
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

      const frame = frames[frames.length - 1];

      // The '}' that ends a template literal `${ ... }` expression resumes the template text
      if (ch === '}' && frame.kind === '${') {
        frames.pop();
        tokens.push({ type: 'other', value: '}' });
        i += 1;
        consumeTemplateBody();
        continue;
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
      let closesValue = false; // after this closer, '/' is division
      let opensBlock = false; // this ':' ends a case/default clause or a label
      if (ch === '(') {
        openFrame('(', { isControl: !!last && last.isControl === true });
      } else if (ch === '[') {
        openFrame('[');
      } else if (ch === '{') {
        openFrame('{', { isObject: startsExpression(last), isExprBody: frame.bodyPending });
        frame.bodyPending = false;
      } else if (ch === ')' || ch === ']' || ch === '}') {
        if (frames.length > 1) frames.pop();
        closesValue =
          ch === ']' ||
          (ch === ')' && !frame.isControl) ||
          (ch === '}' && (frame.isObject || frame.isExprBody));
      } else if (ch === '?') {
        // Skip `??`, `??=` and optional chaining `?.` (but not `cond?.5:1`)
        const isOptionalChain = next === '.' && !(src[i + 2] >= '0' && src[i + 2] <= '9');
        if (next !== '?' && src[i - 1] !== '?' && !isOptionalChain) frame.ternaries += 1;
      } else if (ch === ':') {
        if (frame.ternaries > 0) frame.ternaries -= 1;
        else opensBlock = !frame.isObject;
      }

      tokens.push({ type: 'punct', value: ch, opensBlock });
      i += 1;
      if (ch === '.') prevTokenKind = 'dot';
      else prevTokenKind = closesValue ? 'value' : 'expr';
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
