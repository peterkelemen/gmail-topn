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

  function getNonWsIndices(tokens) {
    const nonWs = [];
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].type !== 'ws') nonWs.push(i);
    }
    return nonWs;
  }

  function emitCompacted(tokens, renameMap, nonWs = getNonWsIndices(tokens)) {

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
    let prevEmittedIdx = -1;
    let prevEmittedText = '';
    for (let k = 0; k < nonWs.length; k++) {
      const idx = nonWs[k];
      if (skipIdx.has(idx)) continue;
      const t = tokens[idx];
      const top = declStack.length - 1;

      // If an ASI-relevant newline separates the previous emitted token from this one at statement level,
      // any prior declaration may have ended without a semicolon.
      if (prevEmittedIdx >= 0 && parenStack[top] === 0 && bracketStack[top] === 0 && declStack[top]) {
        let hadNl = false;
        for (let j = prevEmittedIdx + 1; j < idx; j++) {
          if (tokens[j].type === 'ws' && tokens[j].hasNewline) {
            hadNl = true;
            break;
          }
        }
        if (hadNl && !canDropNewlineBetween(prevEmittedText, t.value[0] || '')) {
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
      } else {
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

      prevEmittedIdx = idx;
      prevEmittedText = replaceIdx.has(idx) ? replaceIdx.get(idx) : t.value;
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

  const RESERVED_IDENTIFIERS = new Set([
    'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete',
    'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if',
    'import', 'in', 'instanceof', 'let', 'new', 'null', 'return', 'static', 'super', 'switch',
    'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
    'async', 'await', 'of', 'as', 'from', 'get', 'set', 'arguments', 'eval', 'undefined',
    'window', 'self', 'globalThis', 'document', 'location', 'navigator', 'console',
    'module', 'exports', 'require', 'MouseEvent', 'Event', 'Blob', 'URL',
    'Object', 'Array', 'Map', 'Set', 'Math', 'Date', 'Number', 'String', 'Boolean',
    'RegExp', 'Promise', 'Error', 'SyntaxError', 'TypeError', 'JSON', 'Symbol', 'BigInt',
    'encodeURIComponent', 'decodeURIComponent', 'parseInt', 'parseFloat', 'isNaN', 'isFinite',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  ]);

  const SHORT_NAME_START = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_$';
  const SHORT_NAME_PART = SHORT_NAME_START + '0123456789';

  /**
   * Builds a collision-free rename map for local identifiers verified by a 2-pass
   * lexical-scope check. Conservatively excludes property names, object shorthands,
   * destructured object keys, methods, globals, and any identifier with an unbound reference.
   */
  function buildLocalRenameMap(tokens, nonWs = getNonWsIndices(tokens)) {

    // Bail out on dynamic scope or ES module syntax
    for (let k = 0; k < nonWs.length; k++) {
      const t = tokens[nonWs[k]];
      const prev = k > 0 ? tokens[nonWs[k - 1]] : null;
      if (
        t.type === 'ident' &&
        !(prev && prev.type === 'punct' && prev.value === '.') &&
        (t.value === 'eval' || t.value === 'with' || t.value === 'import' || t.value === 'export')
      ) {
        return null;
      }
    }

    // Match opening/closing (), {}, []
    const matchClose = new Map();
    const pairStack = [];
    for (let k = 0; k < nonWs.length; k++) {
      const t = tokens[nonWs[k]];
      if (t.type === 'punct' && (t.value === '(' || t.value === '{' || t.value === '[')) {
        pairStack.push(k);
      } else if (t.type === 'punct' && (t.value === ')' || t.value === '}' || t.value === ']')) {
        if (pairStack.length > 0) matchClose.set(pairStack.pop(), k);
      }
    }

    function collectSimpleBindings(openK, closeK) {
      const names = [];
      let depth = 0;
      let expectBinding = true;
      for (let k = openK + 1; k < closeK; k++) {
        const t = tokens[nonWs[k]];
        if (t.type === 'punct') {
          if (t.value === '(' || t.value === '{' || t.value === '[') {
            depth += 1;
            expectBinding = false;
          } else if (t.value === ')' || t.value === '}' || t.value === ']') {
            depth -= 1;
          } else if (depth === 0 && t.value === ',') {
            expectBinding = true;
          } else if (depth === 0 && t.value === '=') {
            expectBinding = false;
          }
          continue;
        }
        if (depth === 0 && expectBinding && t.type === 'ident') {
          names.push(t.value);
          expectBinding = false;
        }
      }
      return names;
    }

    const braceScopeId = new Map();
    let nextScopeId = 1;
    for (let k = 0; k < nonWs.length; k++) {
      const t = tokens[nonWs[k]];
      if (t.type === 'punct' && t.value === '{') {
        braceScopeId.set(k, nextScopeId++);
      }
    }

    // Attach header (...) of function / arrow / catch / for to their body's `{` scope
    const parenHeaderScope = new Map();
    const parenEndScopes = new Set();
    const fnNameBodyScope = new Map();
    function attachParenScope(openK, closeK, scopeId, isFor) {
      parenHeaderScope.set(openK, { closeK, scopeId, isFor });
      parenEndScopes.add(closeK);
    }
    for (let k = 0; k < nonWs.length; k++) {
      const t = tokens[nonWs[k]];
      if (t.type !== 'punct' || t.value !== '(') continue;
      const closeK = matchClose.get(k);
      if (closeK === undefined) continue;
      const prev = k > 0 ? tokens[nonWs[k - 1]] : null;
      const prev2 = k > 1 ? tokens[nonWs[k - 2]] : null;
      const after = closeK + 1 < nonWs.length ? tokens[nonWs[closeK + 1]] : null;
      const after2 = closeK + 2 < nonWs.length ? tokens[nonWs[closeK + 2]] : null;

      if (after && after.type === 'punct' && after.value === '{') {
        const sid = braceScopeId.get(closeK + 1);
        if (
          prev &&
          prev.type === 'ident' &&
          (prev.value === 'function' || prev.value === 'catch' || prev.value === 'for')
        ) {
          attachParenScope(k, closeK, sid, prev.value === 'for');
        } else if (prev && prev.type === 'ident' && prev2 && prev2.type === 'ident' && prev2.value === 'function') {
          attachParenScope(k, closeK, sid, false);
          fnNameBodyScope.set(k - 1, sid);
        }
      } else if (
        after &&
        after.type === 'punct' &&
        after.value === '=>' &&
        after2 &&
        after2.type === 'punct' &&
        after2.value === '{'
      ) {
        attachParenScope(k, closeK, braceScopeId.get(closeK + 2), false);
      }
    }

    function stepScopeStack(tok, k, scopeStack) {
      if (tok.value === '(') {
        const hdr = parenHeaderScope.get(k);
        if (hdr) scopeStack.push(hdr.scopeId);
      } else if (tok.value === ')') {
        if (parenEndScopes.has(k)) scopeStack.pop();
      } else if (tok.value === '{') {
        scopeStack.push(braceScopeId.get(k));
      } else if (tok.value === '}') {
        if (scopeStack.length > 1) scopeStack.pop();
      }
    }

    const allIdents = new Set();
    const declScopes = new Map();
    const forbidden = new Set(RESERVED_IDENTIFIERS);
    const counts = new Map();

    function addDecl(name, scopeId) {
      let set = declScopes.get(name);
      if (!set) {
        set = new Set();
        declScopes.set(name, set);
      }
      set.add(scopeId);
    }

    // Pass 1: collect declarations, forbidden positions, and usage counts
    const scopeStack = [0];
    const delimStack = [];
    for (let k = 0; k < nonWs.length; k++) {
      const tok = tokens[nonWs[k]];
      const curScope = scopeStack[scopeStack.length - 1];

      if (tok.type === 'punct') {
        stepScopeStack(tok, k, scopeStack);
        if (tok.value === '(') {
          delimStack.push('(');
          const hdr = parenHeaderScope.get(k);
          if (hdr && !hdr.isFor) {
            for (const p of collectSimpleBindings(k, hdr.closeK)) {
              addDecl(p, hdr.scopeId);
            }
          }
        } else if (tok.value === '{' || tok.value === '[') {
          delimStack.push(tok.value);
          if (tok.value === '[') {
            const prev = k > 0 ? tokens[nonWs[k - 1]] : null;
            if (
              prev &&
              prev.type === 'ident' &&
              (prev.value === 'const' || prev.value === 'let' || prev.value === 'var')
            ) {
              const closeK = matchClose.get(k);
              if (closeK !== undefined) {
                for (const p of collectSimpleBindings(k, closeK)) {
                  addDecl(p, curScope);
                }
              }
            }
          }
        } else if (tok.value === ')' || tok.value === '}' || tok.value === ']') {
          delimStack.pop();
        }
        continue;
      }

      if (tok.type !== 'ident') continue;

      const name = tok.value;
      allIdents.add(name);
      counts.set(name, (counts.get(name) || 0) + 1);

      const prev = k > 0 ? tokens[nonWs[k - 1]] : null;
      const prev2 = k > 1 ? tokens[nonWs[k - 2]] : null;
      const prev3 = k > 2 ? tokens[nonWs[k - 3]] : null;
      const next = k + 1 < nonWs.length ? tokens[nonWs[k + 1]] : null;
      const inBrace = delimStack[delimStack.length - 1] === '{';

      if (prev && prev.type === 'ident') {
        if (prev.value === 'const' || prev.value === 'let' || prev.value === 'var') {
          addDecl(name, curScope);
        } else if (prev.value === 'function') {
          const beforeFn = prev2 && prev2.type === 'ident' && prev2.value === 'async' ? prev3 : prev2;
          const isFnDecl =
            !beforeFn || (beforeFn.type === 'punct' && ';{}'.includes(beforeFn.value));
          const targetScope = isFnDecl ? curScope : fnNameBodyScope.get(k);
          if (targetScope !== undefined) addDecl(name, targetScope);
        }
      }

      // Exclude property accesses, object keys/labels (not ternary `cond ? val : alt`), shorthand/destructured props, and methods
      if (prev && prev.type === 'punct' && prev.value === '.') forbidden.add(name);
      if (
        next &&
        next.type === 'punct' &&
        next.value === ':' &&
        (!prev ||
          (prev.type === 'punct' && '{,;}):'.includes(prev.value)) ||
          (prev.type === 'ident' && prev.value === 'else'))
      ) {
        forbidden.add(name);
      }
      if (inBrace && prev && prev.type === 'punct' && (prev.value === '{' || prev.value === ',')) {
        if (next && next.type === 'punct' && (next.value === ',' || next.value === '}' || next.value === '=')) {
          forbidden.add(name);
        } else if (next && next.type === 'punct' && next.value === '(') {
          const closeParen = matchClose.get(k + 1);
          const afterParen =
            closeParen !== undefined && closeParen + 1 < nonWs.length
              ? tokens[nonWs[closeParen + 1]]
              : null;
          if (afterParen && afterParen.type === 'punct' && afterParen.value === '{') {
            forbidden.add(name);
          }
        }
      }
      if (
        inBrace &&
        prev &&
        prev.type === 'ident' &&
        (prev.value === 'async' || prev.value === 'get' || prev.value === 'set') &&
        next &&
        next.type === 'punct' &&
        next.value === '('
      ) {
        forbidden.add(name);
      }
    }

    // Pass 2: verify every occurrence of every candidate is bound in an enclosing scope
    scopeStack.length = 1;
    scopeStack[0] = 0;
    for (let k = 0; k < nonWs.length; k++) {
      const tok = tokens[nonWs[k]];
      if (tok.type === 'punct') {
        stepScopeStack(tok, k, scopeStack);
        continue;
      }
      if (tok.type !== 'ident') continue;
      const name = tok.value;
      if (forbidden.has(name)) continue;
      const scopes = declScopes.get(name);
      // Named function expression's own name token sits just before its `(`; allow its body scope
      const fnSelfScope = fnNameBodyScope.get(k);
      const bound =
        scopes &&
        (scopeStack.some((id) => scopes.has(id)) || (fnSelfScope !== undefined && scopes.has(fnSelfScope)));
      if (!bound) {
        forbidden.add(name);
      }
    }

    let poolIdx = 0;
    const n1 = SHORT_NAME_START.length;
    const n2 = SHORT_NAME_PART.length;
    function nextShortName() {
      while (poolIdx < n1 + n1 * n2) {
        const idx = poolIdx++;
        const candidate =
          idx < n1
            ? SHORT_NAME_START[idx]
            : SHORT_NAME_START[Math.floor((idx - n1) / n2)] + SHORT_NAME_PART[(idx - n1) % n2];
        if (!allIdents.has(candidate) && !RESERVED_IDENTIFIERS.has(candidate)) {
          return candidate;
        }
      }
      return null;
    }

    const candidates = Array.from(declScopes.keys())
      .filter((n) => !forbidden.has(n))
      .map((n) => ({ name: n, weight: (counts.get(n) || 0) * n.length }))
      .sort((a, b) => b.weight - a.weight);

    const renameMap = new Map();
    for (const c of candidates) {
      const short = nextShortName();
      if (short && short.length < c.name.length) {
        renameMap.set(c.name, short);
      }
    }
    return renameMap;
  }

  /**
   * Compacts JS source and shortens scope-verified local identifiers.
   */
  function mangleLocals(source) {
    if (typeof source !== 'string') return '';
    const tokens = tokenizeJs(source);
    const nonWs = getNonWsIndices(tokens);
    return emitCompacted(tokens, buildLocalRenameMap(tokens, nonWs), nonWs);
  }

  /**
   * Strips comments and redundant whitespace/syntax from JavaScript source while
   * preserving strings, template literals (including nested ${...}), regex literals,
   * and ASI-significant line breaks (keeping original identifier names intact).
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
   * compacts & shortens scope-verified local identifiers, wraps in an IIFE returning
   * undefined so the browser never navigates away from Gmail, and encodes only
   * WHATWG-unsafe/HTML-unsafe characters (`%`, `#`, `?`, `"`, `<`, `>`, whitespace/controls,
   * and non-ASCII) so `{}`/`[]`/`|`/`\` stay 1 byte instead of 3.
   */
  function buildBookmarkletUrl(source) {
    const compacted = mangleLocals(stripNodeOnlyBlocks(source));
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
    mangleLocals,
    buildBookmarkletUrl,
    decodeBookmarkletUrl,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.GmailTopNBookmarklet = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
