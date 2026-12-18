# gmail-topn Project Guidelines

## Architecture & Security Invariants
- **Zero dependencies & 100% local:** No external network calls (`fetch`, `XMLHttpRequest`, `sendBeacon`).
- **Trusted Types & CSP safe:** Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, or `new Function` in `gmail-topn.js`.
- **Bookmarklet size budget:** Keep the bookmarklet built by `scripts/build-bookmarklet.js` well under the 64 KB limit.
- **Explicit Unicode escapes:** Use `'\uFEFF'` (never a literal UTF-8 BOM character) in `formatCsv()`.

## Gmail DOM & Scanner Invariants
- **Page fingerprint parity:** `scanPageRows()` (used by `scanCurrentPage()`) and `pageFingerprint()` (used by `waitForPageChange()`) must stay in exact parity so rows with a thread ID but no parseable sender never cause false page-change detection.
- **Transient `.Dj` visibility:** Gmail transiently hides `.Dj` during SPA `hashchange` transitions; keep `resolveRangeLabel()` / `state.lastRangeText` fallback active while scanning and refresh `renderStatus()` before `sleep(state.delayMs)`.

## Verification
Before every commit touching `gmail-topn.js`, `bookmarklet.js`, `scripts/build-bookmarklet.js`, or tests, run:
```bash
node --test test/gmail-topn.test.js && node scripts/build-bookmarklet.js > /dev/null
```
Report test pass count and resulting bookmarklet size.
