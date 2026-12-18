# Gmail Top N Analyzer (Advanced Protection Compatible)

A self-contained, zero-dependency bookmarklet and browser console script that scans your unread Gmail inbox threads and ranks your **Top N Senders**, **Top N Domains**, and **Top N Subjects** — with one-click links to open each item in Gmail and exports to CSV, TSV, HTML, and JSON.

**One-click Bookmarklet Installer:** https://peterkelemen.github.io/gmail-topn/

## Why Not Google Apps Script or Gmail API?

Accounts enrolled in **Google's Advanced Protection Program (APP)** block unverified OAuth apps and custom Google Apps Scripts (`GmailApp`) from accessing Gmail (`Error 400: policy_enforced` / *"This app is blocked"*).

This script works cleanly with APP without weakening your security:
- **Zero third-party OAuth or API tokens** — runs directly inside your already-authenticated `mail.google.com` browser tab.
- **Zero external network requests** — 100% local in-memory analysis.
- **Trusted Types & CSP compliant** — uses pure DOM APIs (`createElement`/`textContent`, zero `innerHTML` or `eval`).

---

## Quick Start

### Option A: One-Click Bookmarklet (Recommended — No Console Needed)

1. Open the [Gmail Top N Bookmarklet Installer](https://peterkelemen.github.io/gmail-topn/) (which automatically builds the self-contained bookmarklet live from `gmail-topn.js`).
2. Show your Bookmarks Bar (`Cmd + Shift + B` on macOS, `Ctrl + Shift + B` on Windows/Linux).
3. Drag the **Gmail Top N** button onto your Bookmarks Bar (or click **Copy Bookmarklet URL** and add a bookmark manually).
4. Open [Gmail](https://mail.google.com) and click **Gmail Top N** in your Bookmarks Bar!

You can also generate the bookmarklet URL directly from Terminal:
```bash
node scripts/build-bookmarklet.js | pbcopy
```

### Option B: DevTools Console (macOS)

#### 1. (Recommended) Speed up scanning 2×
In Gmail, open **Settings (gear icon) → See all settings → General → Maximum page size** and set it to **100 conversations per page**, then click **Save Changes** at the bottom.
*(5,000 unread threads = ~50 pages, taking roughly 1–2 minutes.)*

#### 2. Copy the script to your clipboard
From this directory in Terminal:
```bash
pbcopy < gmail-topn.js
```

#### 3. Run in Gmail's DevTools Console
1. Open [Gmail](https://mail.google.com) in Chrome, Safari, or Firefox.
2. Open the JavaScript Console:
   - **Chrome / Edge / Brave:** `Cmd + Option + J`
   - **Firefox:** `Cmd + Option + K`
   - **Safari:** Enable *Settings → Advanced → Show features for web developers*, then press `Cmd + Option + C`
3. Paste (`Cmd + V`) and press `Enter`.
   - *Chrome note:* The first time you paste into DevTools, Chrome may ask you to type `allow pasting` and press `Enter` before pasting.

### Scanning Your Unread Inbox
A floating **Gmail Top N** panel appears in the bottom-right corner:
1. Click **Go to Unread Inbox** (navigates to `in:inbox is:unread`), or stay on any custom Gmail search (e.g., `in:inbox is:unread older_than:6m` or `category:promotions is:unread`).
2. Optionally adjust **Top N** (default `10`), **Max pages** (`0` = scan everything), or **Delay ms** (default `0`).
3. Click **Start Scan**.
   - You can **Pause / Resume** or **Stop** at any time — all threads scanned so far are kept and ranked immediately.
   - When the scan finishes, Gmail keeps your current view/search terms and automatically navigates back to Page 1.

---

On the unfiltered **Top Senders** and **Top Domains** tabs, adjust Top N to see how many distinct scanned conversations those groups cover. The panel also shows how far down the ranking you need to go to reach 80%. A thread shared by several groups counts once.

## Fast Inbox Cleanup Workflow

Once the scan finishes (or even while paused):

1. Switch between **Top Senders** (individual email addresses), **Top Domains** (rolls up e.g. `alerts@`, `orders@`, `noreply@` under `@company.com`), and **Top Subjects** (groups recurring subjects case-insensitively after stripping `Re:` / `Fwd:` / `Fw:` prefixes).
2. Click **Open** next to any top sender, domain, or subject (or `Cmd + Click` to open in a new tab). Gmail filters directly to `in:inbox is:unread from:<sender>`, `from:@<domain>`, or `subject:"<subject>"`.
3. Click **Minimize** on the panel if you want extra screen space, or drag the **top-left corner** of the panel to resize its width and height (double-click to reset to default size).
4. In Gmail, click the top-left **Select All** checkbox → click **"Select all conversations that match this search"** → **Archive**, **Delete**, or **More → Filter messages like these**.
5. Restore the panel from the floating pill, check off the item's checkbox, and move to the next one.

---

## Export Options

All exports are generated locally in your browser:
- **CSV** — Exports the current tab (all Senders, Domains, or Subjects) with ranks, unread thread counts, `%`, Gmail queries, and direct multi-account Gmail URLs.
- **HTML Report** — Downloadable offline checklist (Senders, Domains, and Subjects) with clickable Gmail links and checkboxes you can keep after closing the tab.
- **Copy TSV** — Copies the current Top N tab directly to your clipboard for pasting into Google Sheets or Excel.
- **JSON** — Full scan dataset.
- **Console Table** — Prints the current Top N tab directly in DevTools Console.

You can also interact from the DevTools Console via `window.__gmailTopN`:
```js
__gmailTopN.getTop('senders', 25)   // also 'domains' or 'subjects'
__gmailTopN.getTop()                // the panel's active tab and Top N setting
__gmailTopN.getSummary()            // everything: senders, domains, subjects, and scan metadata
__gmailTopN.show()
```

---

## Running Automated Tests

Requires Node.js (zero external dependencies):
```bash
node --test test/gmail-topn.test.js
```
