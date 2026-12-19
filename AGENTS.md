# gmail-topn Project Guidelines

## Architecture & Security Invariants
- **Zero dependencies & 100% local:** No external network calls (`fetch`, `XMLHttpRequest`, `sendBeacon`).
- **Trusted Types & CSP safe:** Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, `new Function`, `style.cssText`, or `<style>` injection in `gmail-topn.js`; keep inline styling on individual CSSOM properties (`Object.assign(node.style, ...)`).
- **Bookmarklet size budget (KISS):** Keep the bookmarklet built by `scripts/build-bookmarklet.js` well under `MAX_BOOKMARKLET_BYTES` (64 KB) and wrap the Node-only `module.exports` block in `/* @node-only-start */` / `/* @node-only-end */`. `compactJs()` only strips comments and whitespace (identifier-preserving, also used by the security test); do not reintroduce identifier renaming or other syntax rewrites unless the budget actually requires it. Keep the build deterministic across Node and browsers (never branch on host `globalThis`/`window` keys).
- **Compactor gaps:** `compactJs()` guesses regex vs. division and object vs. block from nearby tokens. Its known gaps are listed in the header comment of `bookmarklet.js`: non-ASCII or `\u`-escaped identifiers, `await`/`yield` as variable names, and a function expression in a class's `extends` clause. Keep `gmail-topn.js` clear of them, and extend the compactor only when real code in the repo needs it (with a regression test that fails without the change). The build's `vm.Script` check catches broken syntax, but not a regex whose spaces were stripped.
- **Export safety:** Use `'\uFEFF'` (never a literal UTF-8 BOM character) in `formatCsv()`, and keep spreadsheet formula neutralization (`neutralizeFormula()`) applied to both CSV and TSV exports.

## Gmail DOM & Scanner Invariants
- **Page fingerprint parity:** `scanPageRows()` (used by `scanCurrentPage()`) and `pageFingerprint()` (used by `waitForPageChange()`) must stay in exact parity so rows with a thread ID but no parseable sender never cause false page-change detection.
- **Transient `.Dj` visibility:** Gmail transiently hides `.Dj` during SPA `hashchange` transitions; keep `resolveRangeLabel()` / `state.lastRangeText` fallback active while scanning and refresh `renderStatus()` before `sleepWhileRunning(state.delayMs)`.

## Versioning
- `VERSION` (integer) and `VERSION_DATE` (ISO `YYYY-MM-DD`) at the top of `gmail-topn.js` are shown in the panel header and exposed as `__gmailTopN.version` / `.versionDate`. `index.html` reads both from the fetched source by regex, so keep the exact `const VERSION = <n>;` / `const VERSION_DATE = 'YYYY-MM-DD';` declaration format.
- Every commit that touches code in `gmail-topn.js` must increment `VERSION` by one and set `VERSION_DATE` to that day's date. Commits that touch only other files leave both alone.

## Verification
Before every commit touching `gmail-topn.js`, `bookmarklet.js`, `scripts/build-bookmarklet.js`, or tests, run:
```bash
prettier --check '**/*.js' && node --test test/*.test.js && node scripts/build-bookmarklet.js > /dev/null
```
Formatting follows `.prettierrc.json` (Prettier 3, run as a globally installed dev tool; the project itself stays dependency-free). Format JS with `prettier --write '**/*.js'`; `index.html` is hand-formatted.
Report test pass count and resulting bookmarklet size. Tests are split by area (`pure-helpers`, `gmail-dom`, `aggregation`, `security`, `bookmarklet`, `ui`); the shared mock DOM lives in `test/support/mock-dom.js`, outside the `*.test.js` glob. In Node `vm` browser tests, `.unref()` mocked `setTimeout` handles so UI toast timers (`showFeedback`) do not stall test exit.
