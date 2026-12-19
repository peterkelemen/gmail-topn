/**
 * Gmail Top N Analyzer (Browser Console Script)
 *
 * Works with Google's Advanced Protection Program (APP):
 * - Runs 100% locally inside your already-authenticated Gmail browser tab.
 * - Requires zero OAuth tokens, zero Apps Script permissions, and zero external requests.
 * - Strictly Trusted-Types / CSP compliant (no innerHTML, no eval).
 *
 * Usage:
 *   1. Open https://mail.google.com and sign in normally.
 *   2. Open DevTools Console (Cmd+Option+J on macOS, Ctrl+Shift+J on Windows/Linux).
 *   3. Paste this entire file and press Enter (in Chrome, type `allow pasting` first if prompted).
 *   4. Use the floating panel to navigate to `in:inbox is:unread`, scan pages, explore top N
 *      senders/domains/subjects, click directly into Gmail to bulk-clean, and export CSV/HTML/JSON.
 */
(function (root) {
  'use strict';

  // Bump VERSION by one and set VERSION_DATE to today's date on every change to this file
  const VERSION = 113;
  const VERSION_DATE = '2026-12-19';
  const DEFAULT_UNREAD_QUERY = 'in:inbox is:unread';
  const DEFAULT_ORIGIN_AND_PATH = 'https://mail.google.com/mail/u/0/';
  const PANEL_ID = 'gts-floating-panel';
  const PILL_ID = 'gts-minimized-pill';
  const DEFAULT_PANEL_WIDTH = 520;
  const DEFAULT_PANEL_HEIGHT = 560;
  const MIN_PANEL_WIDTH = 360;
  const MIN_PANEL_HEIGHT = 300;
  const VIEWPORT_MARGIN = 32;

  // Scan pacing: how long to wait for Gmail to load the next page after clicking Older
  const PAGE_LOAD_TIMEOUT_MS = 15000; // give up and keep results so far
  const PAGE_POLL_INTERVAL_MS = 180; // how often to check for the new page
  const OLDER_RETRY_AFTER_MS = 6000; // click Older once more in case Gmail ignored the first click
  const PAGINATION_SEARCH_DEPTH = 4; // parent levels to climb from the .Dj counter to the toolbar

  // Panel input limits and defaults
  const DEFAULT_TOP_N = 10;
  const MAX_TOP_N = 1000;
  const MAX_PAGES_LIMIT = 5000;
  const MAX_DELAY_MS = 5000;

  // Gmail's obfuscated class names: update here when Gmail changes its markup
  const SEL_THREAD_ROW = 'tr.zA'; // a conversation row in the message list
  const SEL_SUBJECT = 'span.bog';
  const SEL_SUBJECT_FALLBACK = 'span.bqe';
  const SEL_DATE_CELL = 'td.xW'; // only used to fingerprint rows without a thread ID
  const SEL_RANGE_COUNTER = '.Dj'; // the "1–50 of 2,345" page counter
  const SEL_LOADING_BANNER = '.v1';
  const CLASS_DISABLED_BUTTON = 'T-I-JE';
  // English-only labels; other locales fall back to the .Dj toolbar search
  const SEL_OLDER_BUTTON =
    '[role="button"][aria-label="Older"], [role="button"][data-tooltip="Older"], button[aria-label="Older"]';

  function clampPanelSize(width, height, viewportWidth, viewportHeight) {
    const vpW = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1280;
    const vpH = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 800;
    const maxW = Math.max(MIN_PANEL_WIDTH, vpW - VIEWPORT_MARGIN);
    const maxH = Math.max(MIN_PANEL_HEIGHT, vpH - VIEWPORT_MARGIN);
    const rawW = Number.isFinite(width) ? width : DEFAULT_PANEL_WIDTH;
    const rawH = Number.isFinite(height) ? height : DEFAULT_PANEL_HEIGHT;
    return {
      width: Math.round(Math.min(maxW, Math.max(MIN_PANEL_WIDTH, rawW))),
      height: Math.round(Math.min(maxH, Math.max(MIN_PANEL_HEIGHT, rawH))),
    };
  }

  // ---------------------------------------------------------------------------
  // Pure helpers: normalization, URL / query builders, CSV & HTML formatters
  // ---------------------------------------------------------------------------

  function normalizeEmail(raw) {
    if (typeof raw !== 'string') return '';
    let cleaned = raw.trim();
    const angleMatch = cleaned.match(/<([^<>\s]+@[^<>\s]+)>/);
    if (angleMatch) {
      cleaned = angleMatch[1];
    }
    cleaned = cleaned
      .replace(/^mailto:/i, '')
      .trim()
      .toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned)) {
      return '';
    }
    return cleaned;
  }

  function extractDomain(email) {
    const normalized = normalizeEmail(email);
    return normalized ? normalized.slice(normalized.lastIndexOf('@') + 1) : '';
  }

  function collapseWhitespace(str) {
    return typeof str === 'string' ? str.replace(/\s+/g, ' ').trim() : '';
  }

  function sanitizeDisplayName(name, email) {
    const cleaned = collapseWhitespace(name);
    if (!cleaned) return '';
    const lower = cleaned.toLowerCase();
    if (lower === 'me' || lower === email) return '';
    return cleaned;
  }

  function normalizeSubject(raw) {
    const collapsed = collapseWhitespace(raw);
    const stripped = collapsed.replace(/^((re|fwd|fw)\s*:\s*)+/i, '').trim();
    if (!stripped || stripped.toLowerCase() === '(no subject)') {
      return {
        key: '(no subject)',
        display: '(no subject)',
        isEmpty: true,
      };
    }
    return {
      key: stripped.toLowerCase(),
      display: stripped,
      isEmpty: false,
    };
  }

  function detectOwnEmail(doc) {
    const emailInTextRx = /[^\s@<>"'()]+@[^\s@<>"'()]+\.[^\s@<>"'()]+/g;

    // 1. Gmail page title format: "Search results - user@gmail.com - Gmail"
    const titleMatches = doc.title.match(emailInTextRx);
    if (titleMatches) {
      const candidate = normalizeEmail(titleMatches[titleMatches.length - 1]);
      if (candidate) return candidate;
    }

    // 2. Google Account avatar button aria-label: "Google Account: Name (user@gmail.com)"
    const accountLinks = doc.querySelectorAll('a[aria-label*="@"], button[aria-label*="@"]');
    for (const el of accountLinks) {
      const matches = (el.getAttribute('aria-label') || '').match(emailInTextRx);
      if (matches) {
        const candidate = normalizeEmail(matches[0]);
        if (candidate) return candidate;
      }
    }

    return null;
  }

  function safeDecodeGmailPart(encoded) {
    try {
      return decodeURIComponent(encoded.replace(/\+/g, ' '));
    } catch (_) {
      return encoded.replace(/\+/g, ' ');
    }
  }

  const VIEW_QUERIES = {
    inbox: 'in:inbox',
    starred: 'is:starred',
    snoozed: 'is:snoozed',
    imp: 'is:important',
    sent: 'in:sent',
    drafts: 'in:drafts',
    spam: 'in:spam',
    trash: 'in:trash',
    all: 'in:anywhere',
  };

  // Splits Gmail's trailing "/pN" page suffix off a hash: '#inbox/p3' -> { base: '#inbox', page: 3 }
  function splitPageSuffix(hash) {
    const m = hash.match(/^(.*?)\/p(\d+)$/i);
    return m
      ? { base: m[1], page: parseInt(m[2], 10), hasPage: true }
      : { base: hash, page: 1, hasPage: false };
  }

  function parseQueryFromHash(hash) {
    const rawHash = typeof hash === 'string' ? hash : '';
    const makeResult = (baseQuery, isDefaultView = false) => ({ baseQuery, isDefaultView });

    if (!rawHash.trim()) {
      return makeResult(DEFAULT_UNREAD_QUERY);
    }

    const { base, page } = splitPageSuffix(rawHash);
    // Gmail percent-encodes '/' inside search terms and label names, so any further raw
    // segment is an open thread's ID (e.g. '#search/from%3Ax/FMfcgz…') and not part of the view
    const [view, arg = ''] = base.replace(/^#/, '').split('/');
    const lower = view.toLowerCase();

    if (lower === 'search') {
      const decoded = safeDecodeGmailPart(arg).trim();
      const tokens = decoded.toLowerCase().split(/\s+/).filter(Boolean);
      const hasInboxToken = tokens.some((t) => t === 'in:inbox' || t === 'label:inbox');
      const hasUnreadToken = tokens.some((t) => t === 'is:unread' || t === 'label:unread');
      const isDefaultView = page <= 1 && tokens.length === 2 && hasInboxToken && hasUnreadToken;
      return makeResult(decoded || DEFAULT_UNREAD_QUERY, isDefaultView);
    }

    if (Object.hasOwn(VIEW_QUERIES, lower)) {
      return makeResult(VIEW_QUERIES[lower]);
    }
    if (lower === 'category' && arg) {
      return makeResult(`in:inbox category:${arg}`);
    }
    if (lower === 'label' && arg) {
      const lbl = safeDecodeGmailPart(arg);
      return makeResult(`label:${/\s/.test(lbl) ? `"${lbl}"` : lbl}`);
    }

    return makeResult(DEFAULT_UNREAD_QUERY);
  }

  // Appends a search clause to the scanned view's query (the unread inbox by default)
  function appendClause(baseQuery, clause) {
    const base = (baseQuery || DEFAULT_UNREAD_QUERY).trim();
    if (!clause) return base;
    return base ? `${base} ${clause}` : clause;
  }

  function buildSenderQuery(baseQuery, target, isDomain) {
    return appendClause(baseQuery, isDomain ? `from:@${target}` : `from:${target}`);
  }

  function buildSubjectQuery(baseQuery, subject, isEmpty) {
    if (isEmpty) return appendClause(baseQuery, '');
    // Strip embedded double quotes so Gmail's subject:"..." phrase stays valid
    const safeSubject = collapseWhitespace((subject || '').replace(/"+/g, ' '));
    const isPlaceholder = !safeSubject || safeSubject.toLowerCase() === '(no subject)';
    return appendClause(baseQuery, isPlaceholder ? '' : `subject:"${safeSubject}"`);
  }

  function buildGmailSearchHash(query) {
    return '#search/' + encodeURIComponent(query).replace(/%20/g, '+');
  }

  function buildFirstPageHash(currentHash, pagesScanned) {
    if (typeof currentHash !== 'string' || !currentHash.trim()) return null;
    const trimmed = currentHash.trim();
    const normalized = trimmed.startsWith('#') ? trimmed : '#' + trimmed;
    const { base, page, hasPage } = splitPageSuffix(normalized);

    if (page > 1) {
      return base;
    }
    if (pagesScanned > 1) {
      return hasPage ? base : base + '/p1';
    }
    return null;
  }

  function buildGmailSearchUrl(originAndPath, query) {
    const base = (originAndPath || DEFAULT_ORIGIN_AND_PATH).replace(/#.*$/, '');
    return base + buildGmailSearchHash(query);
  }

  // Neutralize spreadsheet formula injection when opened or pasted in Excel/Sheets
  function neutralizeFormula(str) {
    return /^[=+\-@\t\r]/.test(str) ? "'" + str : str;
  }

  function escapeCsvCell(value) {
    const str = neutralizeFormula(String(value ?? ''));
    if (/[",\r\n]/.test(str)) {
      return '"' + str.replace(/"/g, '""') + '"';
    }
    return str;
  }

  function formatSenderSummary(item, unit, limit, ellipsis) {
    const shown = item.topSenders.slice(0, limit).join(', ');
    const tail = ellipsis && item.uniqueSenderCount > limit ? '…' : '';
    return `${item.uniqueSenderCount} ${unit}: ${shown}${tail}`;
  }

  // Single per-view descriptor shared by CSV/TSV/console exports, the HTML report, and the UI.
  // Each column: [header, getter, exportOnly]; exportOnly columns are skipped in console.table.
  const makeViewColumns = (idCols, extraCols) => [
    ['Rank', (x) => x.rank],
    ...idCols,
    ['Threads', (x) => x.threadCount],
    ['% of Scanned', (x) => x.pct.toFixed(2) + '%'],
    ...extraCols,
    ['Gmail Search Query', (x) => x.query],
    ['Gmail URL', (x) => x.url, true],
  ];
  const groupedViewColumns = (header, get) =>
    makeViewColumns(
      [[header, get]],
      [
        ['Unique Senders', (x) => x.uniqueSenderCount],
        ['Top Sender Addresses', (x) => x.topSenders.slice(0, 5).join('; '), true],
      ]
    );
  const VIEWS = {
    senders: {
      singular: 'Sender',
      plural: 'Senders',
      label: 'Top Senders',
      csvPrefix: 'gmail-topn',
      getId: (x) => x.email,
      matches: (x, q) =>
        x.email.includes(q) || (x.name && x.name.toLowerCase().includes(q)) || x.domain.includes(q),
      primary: (x) => x.name || x.email,
      secondary: (x) => (x.name ? x.email : x.domain),
      openedLabel: (x) => x.email,
      reportSub: (s) => s.email,
      reportExtra: (s) => s.sampleSubjects[0] || '',
      columns: makeViewColumns(
        [
          ['Email', (s) => s.email],
          ['Display Name', (s) => s.name],
          ['Domain', (s) => s.domain],
        ],
        [['Sample Subject', (s) => s.sampleSubjects[0] || '', true]]
      ),
    },
    domains: {
      singular: 'Domain',
      plural: 'Domains',
      label: 'Top Domains',
      csvPrefix: 'gmail-topn-domains',
      getId: (d) => d.domain,
      matches: (d, q) => d.domain.includes(q) || d.topSenders.some((addr) => addr.includes(q)),
      primary: (d) => d.domain,
      secondary: (d) => formatSenderSummary(d, 'address(es)', 2, true),
      openedLabel: (d) => '@' + d.domain,
      reportSub: (d) => formatSenderSummary(d, 'sender(s)', 3, false),
      columns: groupedViewColumns('Domain', (d) => d.domain),
    },
    subjects: {
      singular: 'Subject',
      plural: 'Subjects',
      label: 'Top Subjects',
      csvPrefix: 'gmail-topn-subjects',
      getId: (s) => s.normalizedKey,
      matches: (s, q) =>
        s.subject.toLowerCase().includes(q) || s.topSenders.some((addr) => addr.includes(q)),
      primary: (s) => s.subject,
      secondary: (s) => formatSenderSummary(s, 'sender(s)', 2, true),
      openedLabel: (s) => s.subject.slice(0, 32),
      reportSub: (s) => formatSenderSummary(s, 'sender(s)', 3, false),
      columns: groupedViewColumns('Subject', (s) => s.subject),
    },
  };

  function formatDelimited(rows, view, sep, cell) {
    const cols = VIEWS[view].columns;
    return [
      cols.map(([header]) => cell(header)).join(sep),
      ...rows.map((r) => cols.map(([, get]) => cell(get(r))).join(sep)),
    ];
  }

  function formatCsv(rows, view) {
    return '\uFEFF' + formatDelimited(rows, view, ',', escapeCsvCell).join('\r\n');
  }

  function formatTsv(rows, view) {
    const sanitize = (v) => neutralizeFormula(String(v ?? '')).replace(/[\t\r\n]+/g, ' ');
    return formatDelimited(rows, view, '\t', sanitize).join('\n');
  }

  function toConsoleRows(rows, view) {
    const cols = VIEWS[view].columns.filter(([, , exportOnly]) => !exportOnly);
    return rows.map((r) => Object.fromEntries(cols.map(([header, get]) => [header, get(r)])));
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function buildStandaloneHtmlReport(summary, topN) {
    const cards = Object.entries(VIEWS)
      .map(([key, view]) => {
        const items = summary[key].slice(0, topN);
        const rows = items
          .map((item) => {
            const extra = view.reportExtra ? view.reportExtra(item) : '';
            return (
              '<tr><td><input type="checkbox" aria-label="Mark done"></td>' +
              `<td class="num">${item.rank}</td><td>` +
              `<div class="primary">${escapeHtml(view.primary(item))}</div>` +
              `<div class="sub">${escapeHtml(view.reportSub(item))}</div>` +
              (extra ? `<div class="subj">${escapeHtml(extra)}</div>` : '') +
              `</td><td class="num"><strong>${item.threadCount}</strong></td>` +
              `<td class="num">${item.pct.toFixed(1)}%</td>` +
              `<td><a class="btn" href="${escapeHtml(item.url)}" target="_blank" rel="noopener">Open in Gmail</a></td></tr>`
            );
          })
          .join('');
        return (
          `<div class="card"><h2>Top ${items.length} ${view.plural}</h2><table>` +
          `<thead><tr><th></th><th class="num">#</th><th>${view.singular}</th><th class="num">Threads</th><th class="num">%</th><th>Action</th></tr></thead>` +
          `<tbody>${rows}</tbody></table></div>`
        );
      })
      .join('');

    const reportCss =
      'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;max-width:1080px;margin:28px auto;padding:0 20px;color:#1f2937;background:#f8fafc}' +
      'h1{margin:0 0 6px;font-size:24px}.meta{color:#4b5563;font-size:13px;margin-bottom:20px}' +
      '.card{background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:18px;margin-bottom:24px;box-shadow:0 1px 2px rgba(0,0,0,.04)}' +
      'h2{margin:0 0 12px;font-size:18px}table{width:100%;border-collapse:collapse;font-size:13px}' +
      'th,td{text-align:left;padding:9px 10px;border-bottom:1px solid #f1f5f9;vertical-align:top}' +
      'th{font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:#64748b;background:#f8fafc}' +
      'td.num,th.num{text-align:right;white-space:nowrap}.primary{font-weight:600;color:#111827}.sub{color:#6b7280;font-size:12px}' +
      '.subj{color:#9ca3af;font-size:11px;margin-top:2px;max-width:460px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
      '.btn{display:inline-block;padding:5px 10px;background:#1a73e8;color:#fff;text-decoration:none;border-radius:6px;font-size:12px;font-weight:500;white-space:nowrap}' +
      '.btn:hover{background:#1557b0}tr:has(input:checked) td{opacity:.45;text-decoration:line-through}';

    const uniqueCounts = Object.keys(VIEWS)
      .map((k) => `Unique ${k}: <strong>${summary[k].length}</strong>`)
      .join(' &middot; ');

    return (
      '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
      `<title>Gmail Top N Report (${escapeHtml(summary.baseQuery)})</title>` +
      `<style>${reportCss}</style></head><body><h1>Gmail Top N Report</h1>` +
      `<div class="meta">Query: <code>${escapeHtml(summary.baseQuery)}</code> &middot; ` +
      `Scanned <strong>${summary.totalThreads}</strong> unique threads across <strong>${summary.pagesScanned}</strong> page(s) &middot; ` +
      `${uniqueCounts} &middot; ` +
      `Generated: ${escapeHtml(summary.generatedAt)}</div>` +
      `${cards}</body></html>`
    );
  }

  // ---------------------------------------------------------------------------
  // Aggregation engine
  // ---------------------------------------------------------------------------

  function aggregateResults(threadsMap, options) {
    const opts = options || {};
    const baseQuery = opts.baseQuery || DEFAULT_UNREAD_QUERY;
    const originAndPath = opts.originAndPath || DEFAULT_ORIGIN_AND_PATH;
    const totalThreads = threadsMap.size;

    const getOrCreate = (map, key, factory) => {
      let rec = map.get(key);
      if (!rec) {
        rec = factory();
        map.set(key, rec);
      }
      return rec;
    };
    const incCount = (map, key) => map.set(key, (map.get(key) || 0) + 1);
    const sortedKeysDesc = (map) =>
      Array.from(map.entries())
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([k]) => k);
    const rankEntries = (statsMap, toFields) =>
      Array.from(statsMap.entries())
        .sort((a, b) => b[1].threadCount - a[1].threadCount || a[0].localeCompare(b[0]))
        .map(([, rec], idx) => {
          const { query, ...fields } = toFields(rec);
          return {
            rank: idx + 1,
            ...fields,
            threadCount: rec.threadCount,
            pct: totalThreads > 0 ? (rec.threadCount / totalThreads) * 100 : 0,
            query,
            url: buildGmailSearchUrl(originAndPath, query),
          };
        });

    const senderStats = new Map();
    const domainStats = new Map();
    const subjectStats = new Map();

    for (const thread of threadsMap.values()) {
      const seenDomainsInThread = new Set();
      const normSubj = normalizeSubject(thread.subject);
      const subjRec = getOrCreate(subjectStats, normSubj.key, () => ({
        key: normSubj.key,
        isEmpty: normSubj.isEmpty,
        threadCount: 0,
        displayCounts: new Map(),
        senderCounts: new Map(),
      }));
      subjRec.threadCount += 1;
      incCount(subjRec.displayCounts, normSubj.display);

      for (const sender of thread.senders) {
        const email = sender.email;
        if (!email) continue;
        const domain = extractDomain(email);
        incCount(subjRec.senderCounts, email);

        const sRec = getOrCreate(senderStats, email, () => ({
          email,
          name: sender.name || '',
          domain,
          threadCount: 0,
          sampleSubjects: [],
        }));
        sRec.threadCount += 1;
        if (!sRec.name && sender.name) {
          sRec.name = sender.name;
        }
        if (
          thread.subject &&
          sRec.sampleSubjects.length < 3 &&
          !sRec.sampleSubjects.includes(thread.subject)
        ) {
          sRec.sampleSubjects.push(thread.subject);
        }

        if (domain) {
          const dRec = getOrCreate(domainStats, domain, () => ({
            domain,
            threadCount: 0,
            senderCounts: new Map(),
          }));
          if (!seenDomainsInThread.has(domain)) {
            dRec.threadCount += 1;
            seenDomainsInThread.add(domain);
          }
          incCount(dRec.senderCounts, email);
        }
      }
    }

    const senders = rankEntries(senderStats, (s) => ({
      email: s.email,
      name: s.name,
      domain: s.domain,
      sampleSubjects: s.sampleSubjects,
      query: buildSenderQuery(baseQuery, s.email, false),
    }));

    const domains = rankEntries(domainStats, (d) => {
      const topSenders = sortedKeysDesc(d.senderCounts);
      return {
        domain: d.domain,
        uniqueSenderCount: topSenders.length,
        topSenders,
        query: buildSenderQuery(baseQuery, d.domain, true),
      };
    });

    const subjects = rankEntries(subjectStats, (s) => {
      const subject = sortedKeysDesc(s.displayCounts)[0];
      const topSenders = sortedKeysDesc(s.senderCounts);
      return {
        subject,
        normalizedKey: s.key,
        isEmpty: s.isEmpty,
        uniqueSenderCount: topSenders.length,
        topSenders,
        query: buildSubjectQuery(baseQuery, subject, s.isEmpty),
      };
    });

    return {
      totalThreads,
      baseQuery,
      originAndPath,
      pagesScanned: opts.pagesScanned || 0,
      generatedAt: opts.generatedAt || new Date().toISOString(),
      senders,
      domains,
      subjects,
    };
  }

  // ---------------------------------------------------------------------------
  // Gmail DOM helpers (resilient to hidden SPA views & obfuscated classes)
  // ---------------------------------------------------------------------------

  function isElementVisible(el, win) {
    // Computed style also covers the `hidden` attribute and inline display/visibility
    const cs = win.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    // offsetParent is null inside a display:none ancestor, but also for fixed elements
    return el.offsetParent !== null || cs.position === 'fixed';
  }

  function visibleAll(parent, selector, win) {
    return Array.from(parent.querySelectorAll(selector)).filter((el) => isElementVisible(el, win));
  }

  // Like visibleAll, but falls back to every match when none is visible
  function preferVisible(parent, selector, win) {
    const all = Array.from(parent.querySelectorAll(selector));
    const visible = all.filter((el) => isElementVisible(el, win));
    return visible.length > 0 ? visible : all;
  }

  function findActiveMainContainer(doc, win) {
    const mains = Array.from(doc.querySelectorAll('[role="main"]'));
    const visibleMains = mains.filter((m) => isElementVisible(m, win));
    if (visibleMains.length === 1) return visibleMains[0];
    if (visibleMains.length > 1) {
      const withRows = visibleMains.find(
        (m) => m.querySelector(`${SEL_THREAD_ROW}, tr[role="row"], span[email]`) !== null
      );
      return withRows || visibleMains[visibleMains.length - 1];
    }
    return mains[0] || doc.body || null;
  }

  function getVisibleThreadRows(doc, win) {
    const container = findActiveMainContainer(doc, win);
    if (!container) return [];

    // Primary: classic Gmail thread row class `tr.zA`
    const rows = visibleAll(container, SEL_THREAD_ROW, win);
    if (rows.length > 0) return rows;

    // Fallback: ARIA / structural rows that contain a sender email span
    return visibleAll(container, 'tbody tr', win).filter(
      (r) => r.querySelector('span[email], [data-hovercard-id*="@"]') !== null
    );
  }

  function getDirectRowThreadId(row) {
    return (
      row.querySelector('[data-legacy-thread-id]')?.getAttribute('data-legacy-thread-id') ||
      row.querySelector('[data-thread-id]')?.getAttribute('data-thread-id') ||
      ''
    );
  }

  function extractThreadFromRow(row, ownEmail, win) {
    // Gather sender elements (Gmail often renders a duplicate responsive cell per row)
    const senderEls = preferVisible(row, 'span[email], [data-hovercard-id*="@"]', win);

    const senderMap = new Map();
    for (const el of senderEls) {
      const rawEmail = el.getAttribute('email') || el.getAttribute('data-hovercard-id') || '';
      const email = normalizeEmail(rawEmail);
      if (!email) continue;
      const candidateName = sanitizeDisplayName(
        el.getAttribute('name') || el.textContent || '',
        email
      );
      const existing = senderMap.get(email);
      if (!existing) {
        senderMap.set(email, { email, name: candidateName });
      } else if (!existing.name && candidateName) {
        existing.name = candidateName;
      }
    }

    let senders = Array.from(senderMap.values());
    if (senders.length === 0) return null;

    // Exclude user's own email when other participants exist in the thread
    const normalizedOwn = normalizeEmail(ownEmail || '');
    if (normalizedOwn && senders.length > 1) {
      const external = senders.filter((s) => s.email !== normalizedOwn);
      if (external.length > 0) {
        senders = external;
      }
    }

    // Subject extraction (prefer visible subject span)
    const subjectEl =
      preferVisible(row, SEL_SUBJECT, win)[0] ||
      row.querySelector(SEL_SUBJECT_FALLBACK) ||
      row.querySelector('[data-legacy-thread-id]') ||
      row.querySelector('[data-thread-id]');
    const subject = subjectEl ? collapseWhitespace(subjectEl.textContent) : '';

    // Stable Gmail thread ID extraction (fall back to sender+subject+date fingerprint)
    let threadId = getDirectRowThreadId(row);
    if (!threadId) {
      const dateEl = row.querySelector(`${SEL_DATE_CELL} span[title], ${SEL_DATE_CELL}`);
      const dateText = dateEl
        ? collapseWhitespace(dateEl.getAttribute('title') || dateEl.textContent)
        : '';
      threadId = `fp:${senders
        .map((s) => s.email)
        .sort()
        .join(',')}|${subject}|${dateText}`;
    }

    return { threadId, senders, subject };
  }

  function getPageRangeText(doc, win) {
    const target = visibleAll(doc, SEL_RANGE_COUNTER, win)[0];
    return target ? collapseWhitespace(target.textContent) : '';
  }

  // Preserves the last visible Gmail range counter while scanning across transient
  // SPA hashchange transitions where `.Dj` is briefly hidden.
  function resolveRangeLabel(liveRange, lastRange, isScanning) {
    const nextLastRange = liveRange || lastRange || '';
    return {
      text: isScanning ? nextLastRange : liveRange || '',
      lastRange: nextLastRange,
    };
  }

  // Identifies which threads a page shows; compared to detect when Gmail has loaded the next page.
  // Prefers Gmail's thread ID attribute so most rows need no full parse.
  function pageFingerprint(rows, ownEmail, win) {
    const ids = [];
    for (const row of rows) {
      const id = getDirectRowThreadId(row) || extractThreadFromRow(row, ownEmail, win)?.threadId;
      if (id) ids.push(id);
    }
    return ids.join('|');
  }

  // Single-pass page scan whose fingerprint matches pageFingerprint(rows) identically,
  // including rows that carry a Gmail thread ID attribute but have no parseable sender.
  function scanPageRows(rows, threadsMap, ownEmail, win) {
    const ids = [];
    for (const row of rows) {
      const parsed = extractThreadFromRow(row, ownEmail, win);
      if (parsed) {
        ids.push(parsed.threadId);
        if (!threadsMap.has(parsed.threadId)) {
          threadsMap.set(parsed.threadId, parsed);
        }
      } else {
        const directId = getDirectRowThreadId(row);
        if (directId) ids.push(directId);
      }
    }
    return { rowCount: rows.length, fingerprint: ids.join('|') };
  }

  function isButtonDisabled(btn) {
    return (
      btn.disabled === true ||
      btn.getAttribute('aria-disabled') === 'true' ||
      btn.classList.contains(CLASS_DISABLED_BUTTON)
    );
  }

  function findOlderButton(doc, win) {
    // Strategy 1: English / localized ARIA or tooltip selectors on visible toolbar buttons
    const directBtn = visibleAll(doc, SEL_OLDER_BUTTON, win)[0];

    if (directBtn) {
      return { button: directBtn, disabled: isButtonDisabled(directBtn) };
    }

    // Strategy 2: Locale-agnostic — locate the visible `.Dj` range counter and take the 2nd
    // sibling pagination button (Newer = 1st, Older = 2nd) in its parent toolbar cluster.
    for (const counter of visibleAll(doc, SEL_RANGE_COUNTER, win)) {
      let parent = counter.parentElement;
      for (let depth = 0; depth < PAGINATION_SEARCH_DEPTH && parent; depth++) {
        const navBtns = visibleAll(parent, '[role="button"], button', win).filter(
          (b) => b !== counter && !b.contains(counter) && !counter.contains(b)
        );
        if (navBtns.length >= 2) {
          // Gmail orders pagination arrows as [Newer, Older] (or reversed in RTL);
          // computed direction also reflects a dir="rtl" attribute
          const isRtl = win.getComputedStyle(doc.documentElement).direction === 'rtl';
          const olderBtn = isRtl ? navBtns[0] : navBtns[1];
          return { button: olderBtn, disabled: isButtonDisabled(olderBtn) };
        }
        parent = parent.parentElement;
      }
    }

    return null;
  }

  function isGmailLoading(doc, win) {
    return visibleAll(doc, `${SEL_LOADING_BANNER}, [role="alert"]`, win).some((el) =>
      (el.textContent || '').toLowerCase().includes('loading')
    );
  }

  // Gmail's Closure-library buttons react to the full mousedown/mouseup/click sequence
  function clickClosureButton(btn, win) {
    const evtOpts = { bubbles: true, cancelable: true, view: win };
    for (const type of ['mousedown', 'mouseup', 'click']) {
      btn.dispatchEvent(new win.MouseEvent(type, evtOpts));
    }
  }

  // ---------------------------------------------------------------------------
  // Export & Browser UI (100% Trusted-Types safe — zero innerHTML)
  // ---------------------------------------------------------------------------

  /* @node-only-start */
  // Support Node.js test imports without launching browser UI
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      DEFAULT_UNREAD_QUERY,
      normalizeEmail,
      extractDomain,
      sanitizeDisplayName,
      normalizeSubject,
      detectOwnEmail,
      parseQueryFromHash,
      buildSenderQuery,
      buildSubjectQuery,
      buildGmailSearchHash,
      buildFirstPageHash,
      buildGmailSearchUrl,
      escapeCsvCell,
      formatCsv,
      formatTsv,
      toConsoleRows,
      escapeHtml,
      buildStandaloneHtmlReport,
      aggregateResults,
      isElementVisible,
      findActiveMainContainer,
      getVisibleThreadRows,
      extractThreadFromRow,
      getPageRangeText,
      resolveRangeLabel,
      pageFingerprint,
      scanPageRows,
      isButtonDisabled,
      findOlderButton,
      isGmailLoading,
      clickClosureButton,
      clampPanelSize,
    };
    return;
  }
  /* @node-only-end */

  // Browser guard
  const win = root;
  const doc = win && win.document;
  if (!doc) return;

  if (!/mail\.google\.com$/i.test(win.location.hostname || '')) {
    console.warn(
      '[Gmail Top N] Please run this script inside an open Gmail tab (https://mail.google.com).'
    );
    return;
  }

  // If already loaded, restore panel instead of duplicating
  if (win.__gmailTopN && typeof win.__gmailTopN.show === 'function') {
    win.__gmailTopN.show();
    console.info('[Gmail Top N] Restored existing panel.');
    return;
  }

  // Helper to create styled DOM elements without innerHTML
  function el(tag, attrs, children) {
    const node = doc.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'style' && typeof v === 'object') {
          Object.assign(node.style, v);
        } else if (k === 'text') {
          node.textContent = v;
        } else if (k.startsWith('on') && typeof v === 'function') {
          node.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (v !== undefined && v !== null) {
          node.setAttribute(k, String(v));
        }
      }
    }
    if (Array.isArray(children)) {
      node.append(...children.filter((c) => c !== null && c !== undefined));
    }
    return node;
  }

  function sleep(ms) {
    return new Promise((resolve) => win.setTimeout(resolve, ms));
  }

  function sleepWhileRunning(ms) {
    if (state.scanState !== 'running') return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        state.wakeScanner = null;
        resolve();
      };
      const timer = win.setTimeout(done, ms);
      state.wakeScanner = () => {
        win.clearTimeout(timer);
        done();
      };
    });
  }

  function waitWhilePaused() {
    if (state.scanState !== 'paused') return Promise.resolve();
    return new Promise((resolve) => {
      state.wakeScanner = () => {
        state.wakeScanner = null;
        resolve();
      };
    });
  }

  function triggerDownload(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = el('a', { href: url, download: filename, style: { display: 'none' } });
    doc.body.appendChild(a);
    a.click();
    win.setTimeout(() => {
      a.remove();
      URL.revokeObjectURL(url);
    }, 1000);
  }

  async function copyToClipboard(text) {
    try {
      await win.navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Application State
  // ---------------------------------------------------------------------------

  function currentOriginAndPath() {
    return win.location.origin + win.location.pathname;
  }

  const state = {
    scanState: 'idle', // 'idle' | 'running' | 'paused' | 'stopping'
    activeTab: 'senders', // 'senders' | 'domains' | 'subjects'
    topN: DEFAULT_TOP_N,
    maxPages: 0, // 0 = unlimited
    delayMs: 0,
    filterText: '',
    pagesScanned: 0,
    startedAt: 0,
    finishedAt: 0,
    statusMessage: 'Ready. Go to Unread Inbox or scan your current Gmail view.',
    scannedBaseQuery: parseQueryFromHash(win.location.hash).baseQuery,
    originAndPath: currentOriginAndPath(),
    ownEmail: detectOwnEmail(doc),
    threads: new Map(),
    doneKeys: new Set(),
    summary: null, // cached aggregate; set to null whenever threads or scan metadata change
    lastRangeText: '',
    onDefaultView: false, // Gmail is showing page 1 of the default unread view
    wakeScanner: null, // ends the scanner's current delay or pause wait early
    navRefreshTimer: 0, // delayed view refresh after Go to Unread Inbox
    feedbackTimer: 0, // clears the footer feedback message
  };

  function isScanning() {
    return state.scanState !== 'idle';
  }

  // Scanned thread count formatted for status text, e.g. "1,234"
  function threadCountText() {
    return state.threads.size.toLocaleString();
  }

  function getSummary() {
    if (!state.summary) {
      state.summary = aggregateResults(state.threads, {
        baseQuery: state.scannedBaseQuery,
        originAndPath: state.originAndPath,
        pagesScanned: state.pagesScanned,
      });
    }
    return state.summary;
  }

  // ---------------------------------------------------------------------------
  // Build Floating UI Panel
  // ---------------------------------------------------------------------------

  // Panel palette: colors used in more than one place (one-off accents stay inline)
  const COLOR_BLUE = '#1a73e8';
  const COLOR_WHITE = '#fff';
  const COLOR_TEXT = '#1f2937';
  const COLOR_TEXT_STRONG = '#111827';
  const COLOR_TEXT_LABEL = '#374151';
  const COLOR_TEXT_MUTED = '#6b7280';
  const COLOR_BORDER = '#d1d5db';
  const COLOR_DIVIDER = '#e5e7eb';
  const COLOR_SUBTLE_BG = '#f3f4f6';
  const COLOR_HEADER_MUTED = '#dbeafe';
  const TRUNCATE_STYLE = {
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  };
  const FLEX_ROW = { display: 'flex', alignItems: 'center' };
  const BAR_BASE_STYLE = {
    ...FLEX_ROW,
    flexWrap: 'wrap',
    gap: '6px',
    padding: '8px 14px',
    background: '#f9fafb',
    flexShrink: '0',
  };
  const FIXED_WIDGET_STYLE = {
    position: 'fixed',
    right: '20px',
    bottom: '20px',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    fontSize: '13px',
    zIndex: '2147483640',
  };

  const initialSize = clampPanelSize(
    DEFAULT_PANEL_WIDTH,
    DEFAULT_PANEL_HEIGHT,
    win.innerWidth,
    win.innerHeight
  );

  const panel = el('div', {
    id: PANEL_ID,
    style: {
      ...FIXED_WIDGET_STYLE,
      width: `${initialSize.width}px`,
      height: `${initialSize.height}px`,
      minWidth: `${MIN_PANEL_WIDTH}px`,
      minHeight: `${MIN_PANEL_HEIGHT}px`,
      maxWidth: `calc(100vw - ${VIEWPORT_MARGIN}px)`,
      maxHeight: `calc(100vh - ${VIEWPORT_MARGIN}px)`,
      display: 'flex',
      flexDirection: 'column',
      background: COLOR_WHITE,
      color: COLOR_TEXT,
      border: `1px solid ${COLOR_BORDER}`,
      borderRadius: '12px',
      boxShadow: '0 12px 32px rgba(0, 0, 0, 0.22)',
      overflow: 'hidden',
      boxSizing: 'border-box',
    },
  });

  function applyPanelSize(width, height) {
    const clamped = clampPanelSize(width, height, win.innerWidth, win.innerHeight);
    panel.style.width = `${clamped.width}px`;
    panel.style.height = `${clamped.height}px`;
    return clamped;
  }

  const resizeCornerHandle = el(
    'div',
    {
      title: 'Drag to resize width & height (double-click to reset)',
      style: {
        position: 'absolute',
        top: '0',
        left: '0',
        width: '18px',
        height: '18px',
        cursor: 'nwse-resize',
        zIndex: '6',
        background: 'transparent',
        borderTopLeftRadius: '12px',
        ...FLEX_ROW,
        justifyContent: 'center',
      },
      onMouseenter: () => {
        resizeCornerHandle.style.background = 'rgba(255, 255, 255, 0.22)';
      },
      onMouseleave: () => {
        resizeCornerHandle.style.background = 'transparent';
      },
      onDblclick: (e) => {
        e.preventDefault();
        applyPanelSize(DEFAULT_PANEL_WIDTH, DEFAULT_PANEL_HEIGHT);
      },
      onMousedown: (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();

        const rect = panel.getBoundingClientRect();
        const startX = e.clientX;
        const startY = e.clientY;
        const startWidth = rect.width;
        const startHeight = rect.height;
        const prevUserSelect = doc.body.style.userSelect;
        const prevCursor = doc.body.style.cursor;

        doc.body.style.userSelect = 'none';
        doc.body.style.cursor = 'nwse-resize';

        function onMouseMove(moveEvent) {
          applyPanelSize(
            startWidth + (startX - moveEvent.clientX),
            startHeight + (startY - moveEvent.clientY)
          );
        }

        function onMouseUp() {
          doc.body.style.userSelect = prevUserSelect;
          doc.body.style.cursor = prevCursor;
          resizeCornerHandle.style.background = 'transparent';
          win.removeEventListener('mousemove', onMouseMove);
          win.removeEventListener('mouseup', onMouseUp);
          win.removeEventListener('blur', onMouseUp);
        }

        win.addEventListener('mousemove', onMouseMove);
        win.addEventListener('mouseup', onMouseUp);
        win.addEventListener('blur', onMouseUp);
      },
    },
    [
      el('div', {
        style: {
          width: '8px',
          height: '8px',
          borderTop: '2px solid rgba(255, 255, 255, 0.75)',
          borderLeft: '2px solid rgba(255, 255, 255, 0.75)',
          borderTopLeftRadius: '2px',
          pointerEvents: 'none',
        },
      }),
    ]
  );

  const pill = el('button', {
    id: PILL_ID,
    type: 'button',
    style: {
      ...FIXED_WIDGET_STYLE,
      padding: '10px 16px',
      background: COLOR_BLUE,
      color: COLOR_WHITE,
      border: 'none',
      borderRadius: '999px',
      boxShadow: '0 6px 18px rgba(26, 115, 232, 0.4)',
      fontWeight: '600',
      cursor: 'pointer',
      display: 'none',
    },
    text: 'Gmail Top N',
    onClick: () => setMinimized(false),
  });

  function setMinimized(flag) {
    panel.style.display = flag ? 'none' : 'flex';
    pill.style.display = flag ? 'block' : 'none';
    updatePill();
  }

  function updatePill() {
    const count = threadCountText();
    if (isScanning()) pill.textContent = `Scanning… (${count} threads)`;
    else if (state.threads.size > 0) pill.textContent = `Gmail Top N (${count} threads)`;
    else pill.textContent = 'Gmail Top N';
  }

  function makeBtn(label, opts, onClick) {
    const o = opts || {};
    const bg = o.primary
      ? COLOR_BLUE
      : o.danger
        ? '#dc2626'
        : o.subtle
          ? COLOR_SUBTLE_BG
          : COLOR_WHITE;
    const fg = o.primary || o.danger ? COLOR_WHITE : COLOR_TEXT;
    const border = o.primary || o.danger ? 'none' : `1px solid ${COLOR_BORDER}`;
    return el('button', {
      type: 'button',
      text: label,
      title: o.title || '',
      style: {
        padding: o.compact ? '4px 9px' : '6px 11px',
        background: bg,
        color: fg,
        border,
        borderRadius: '6px',
        fontSize: o.compact ? '11.5px' : '12.5px',
        fontWeight: o.primary || o.danger ? '600' : '500',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
        ...o.style,
      },
      onClick,
    });
  }

  // Header
  const headerTitle = el(
    'div',
    { style: { fontWeight: '700', fontSize: '14px', color: COLOR_WHITE } },
    [
      'Gmail Top N ',
      el('span', {
        text: `v${VERSION} · ${VERSION_DATE}`,
        style: { fontWeight: '400', fontSize: '11px', color: COLOR_HEADER_MUTED },
      }),
    ]
  );
  const headerSubtitle = el('div', {
    text: '100% local · Advanced Protection compatible',
    style: { fontSize: '11px', color: COLOR_HEADER_MUTED },
  });
  const minimizeBtn = makeBtn(
    'Minimize',
    {
      compact: true,
      title: 'Collapse to pill while you clean up emails',
      style: { background: 'rgba(255,255,255,0.18)', color: COLOR_WHITE, border: 'none' },
    },
    () => setMinimized(true)
  );
  const closeBtn = makeBtn(
    '✕',
    {
      title: 'Close panel',
      style: {
        background: 'transparent',
        color: COLOR_WHITE,
        border: 'none',
        fontSize: '15px',
        padding: '2px 6px',
      },
    },
    () => {
      stopScan();
      panel.style.display = 'none';
      pill.style.display = 'none';
    }
  );

  const header = el(
    'div',
    {
      style: {
        ...FLEX_ROW,
        justifyContent: 'space-between',
        padding: '10px 14px 10px 22px',
        background: COLOR_BLUE,
        color: COLOR_WHITE,
        gap: '8px',
        flexShrink: '0',
      },
    },
    [
      el('div', {}, [headerTitle, headerSubtitle]),
      el('div', { style: { ...FLEX_ROW, gap: '6px' } }, [minimizeBtn, closeBtn]),
    ]
  );

  // Banner showing active view & quick return to default Unread Inbox
  const viewBannerText = el('span', {
    style: {
      ...TRUNCATE_STYLE,
      fontSize: '12px',
      color: '#1e3a8a',
      flex: '1',
      minWidth: '0',
    },
  });
  const NAV_UNREAD_MSG = `Navigating to ${DEFAULT_UNREAD_QUERY}…`;
  const goUnreadBtn = makeBtn('Go to Unread Inbox', { primary: true, compact: true }, () => {
    if (isScanning()) return;
    win.location.hash = buildGmailSearchHash(DEFAULT_UNREAD_QUERY);
    if (state.threads.size === 0) {
      state.statusMessage = NAV_UNREAD_MSG;
    } else {
      showFeedback(`Opened ${DEFAULT_UNREAD_QUERY}`);
    }
    renderStatus();
    win.clearTimeout(state.navRefreshTimer);
    state.navRefreshTimer = win.setTimeout(() => {
      if (!isScanning() && state.statusMessage === NAV_UNREAD_MSG) {
        state.statusMessage = 'Ready. Click Start Scan to analyze this view.';
      }
      refreshViewContext();
    }, 1200);
  });
  const viewBanner = el(
    'div',
    {
      style: {
        ...BAR_BASE_STYLE,
        flexWrap: 'nowrap',
        justifyContent: 'space-between',
        gap: '8px',
        background: '#eff6ff',
        borderBottom: '1px solid #bfdbfe',
      },
    },
    [viewBannerText, goUnreadBtn]
  );

  function makeNumberInput(opts) {
    return el('input', {
      type: 'number',
      min: String(opts.min),
      max: String(opts.max),
      step: opts.step ? String(opts.step) : undefined,
      value: String(opts.value),
      title: opts.title,
      style: {
        width: opts.width || '56px',
        padding: '3px 6px',
        border: `1px solid ${COLOR_BORDER}`,
        borderRadius: '5px',
        fontSize: '12px',
      },
      onChange: (e) => {
        const val = parseInt(e.target.value, 10);
        const clamped =
          Number.isFinite(val) && val >= opts.min ? Math.min(val, opts.max) : opts.fallback;
        e.target.value = String(clamped);
        opts.onChange(clamped);
      },
    });
  }

  // Controls row
  const topNInput = makeNumberInput({
    min: 1,
    max: MAX_TOP_N,
    value: state.topN,
    fallback: DEFAULT_TOP_N,
    onChange: (val) => {
      state.topN = val;
      renderResults();
    },
  });
  const maxPagesInput = makeNumberInput({
    min: 0,
    max: MAX_PAGES_LIMIT,
    value: state.maxPages,
    fallback: 0,
    title: '0 = scan all pages until the end',
    onChange: (val) => {
      state.maxPages = val;
    },
  });
  const delayInput = makeNumberInput({
    min: 0,
    max: MAX_DELAY_MS,
    step: 50,
    width: '58px',
    value: state.delayMs,
    fallback: 0,
    title: 'Pause (ms) after each page finishes loading',
    onChange: (val) => {
      state.delayMs = val;
    },
  });

  const startBtn = makeBtn('Start Scan', { primary: true }, startScan);
  const pauseBtn = makeBtn('Pause', { subtle: true }, togglePause);
  const stopBtn = makeBtn('Stop', { danger: true }, stopScan);

  const makeLabeledControl = (label, input) =>
    el('label', { style: { ...FLEX_ROW, gap: '4px' } }, [label, input]);

  const controlsBar = el(
    'div',
    {
      style: {
        ...BAR_BASE_STYLE,
        justifyContent: 'space-between',
        gap: '8px',
        padding: '10px 14px',
        borderBottom: `1px solid ${COLOR_DIVIDER}`,
      },
    },
    [
      el(
        'div',
        {
          style: {
            ...FLEX_ROW,
            gap: '10px',
            flexWrap: 'wrap',
            fontSize: '12px',
            color: COLOR_TEXT_LABEL,
          },
        },
        [
          makeLabeledControl('Top N:', topNInput),
          makeLabeledControl('Max pages (0=all):', maxPagesInput),
          makeLabeledControl('Delay ms:', delayInput),
        ]
      ),
      el('div', { style: { ...FLEX_ROW, gap: '6px' } }, [startBtn, pauseBtn, stopBtn]),
    ]
  );

  // Status bar
  const statusLine = el('div', {
    style: { fontSize: '12px', color: COLOR_TEXT_LABEL, fontWeight: '500' },
  });
  const metricsLine = el('div', {
    style: { fontSize: '11.5px', color: COLOR_TEXT_MUTED, marginTop: '2px' },
  });
  const statusBar = el(
    'div',
    {
      style: {
        padding: '8px 14px',
        borderBottom: `1px solid ${COLOR_DIVIDER}`,
        background: COLOR_WHITE,
        flexShrink: '0',
      },
    },
    [statusLine, metricsLine]
  );

  // Tabs & Search Filter
  const tabButtons = {};
  for (const [tabKey, cfg] of Object.entries(VIEWS)) {
    tabButtons[tabKey] = makeBtn(cfg.label, { compact: true }, () => {
      state.activeTab = tabKey;
      updateTabButtons();
      renderResults();
    });
  }
  updateTabButtons();
  const filterInput = el('input', {
    type: 'search',
    placeholder: 'Filter senders, domains, or subjects…',
    style: {
      flex: '1',
      minWidth: '120px',
      padding: '4px 8px',
      border: `1px solid ${COLOR_BORDER}`,
      borderRadius: '6px',
      fontSize: '12px',
    },
    onInput: (e) => {
      state.filterText = e.target.value.trim().toLowerCase();
      renderResults();
    },
  });

  const tabsBar = el(
    'div',
    { style: { ...BAR_BASE_STYLE, borderBottom: `1px solid ${COLOR_DIVIDER}` } },
    [...Object.values(tabButtons), filterInput]
  );

  // Results container
  const resultsContainer = el('div', {
    style: {
      flex: '1 1 auto',
      overflowY: 'auto',
      padding: '6px 14px',
      minHeight: '80px',
      background: COLOR_WHITE,
    },
  });

  // Export footer
  const exportFeedback = el('span', {
    style: { fontSize: '11px', color: '#059669', marginLeft: 'auto' },
  });

  function showFeedback(msg) {
    exportFeedback.textContent = msg;
    win.clearTimeout(state.feedbackTimer);
    state.feedbackTimer = win.setTimeout(() => {
      exportFeedback.textContent = '';
    }, 3000);
  }

  function downloadDated(prefix, ext, content, mime) {
    const stamp = new Date().toISOString().slice(0, 10);
    triggerDownload(`${prefix}-${stamp}.${ext}`, content, mime);
  }

  // Footer button: runs `action(summary, tab, view)` once a scan has results and
  // shows the feedback message the action returns.
  function makeFooterBtn(label, title, action) {
    return makeBtn(label, { compact: true, title }, async () => {
      if (state.threads.size === 0) {
        showFeedback('Scan first');
        return;
      }
      const view = state.activeTab;
      showFeedback(await action(getSummary(), VIEWS[view], view));
    });
  }

  const footer = el(
    'div',
    { style: { ...BAR_BASE_STYLE, padding: '9px 14px', borderTop: `1px solid ${COLOR_DIVIDER}` } },
    [
      makeFooterBtn('CSV', 'Download current tab as CSV', (s, tab, view) => {
        downloadDated(tab.csvPrefix, 'csv', formatCsv(s[view], view), 'text/csv;charset=utf-8');
        return `Saved ${tab.label} CSV`;
      }),
      makeFooterBtn('HTML Report', 'Download offline interactive HTML checklist', (s) => {
        downloadDated(
          'gmail-topn-report',
          'html',
          buildStandaloneHtmlReport(s, state.topN),
          'text/html;charset=utf-8'
        );
        return 'Saved HTML';
      }),
      makeFooterBtn(
        'Copy TSV',
        'Copy current tab as TSV for Google Sheets / Excel',
        async (s, _tab, view) => {
          const ok = await copyToClipboard(formatTsv(s[view].slice(0, state.topN), view));
          return ok ? 'Copied TSV!' : 'Copy failed';
        }
      ),
      makeFooterBtn('JSON', 'Download complete JSON data', (s) => {
        downloadDated('gmail-topn', 'json', JSON.stringify(s, null, 2), 'application/json');
        return 'Saved JSON';
      }),
      makeFooterBtn('Console Table', 'Print Top N table in DevTools Console', (s, _tab, view) => {
        console.table(toConsoleRows(s[view].slice(0, state.topN), view));
        return 'Logged to Console';
      }),
      exportFeedback,
    ]
  );

  panel.append(
    resizeCornerHandle,
    header,
    viewBanner,
    controlsBar,
    statusBar,
    tabsBar,
    resultsContainer,
    footer
  );

  doc.body.appendChild(panel);
  doc.body.appendChild(pill);

  win.addEventListener('resize', () => {
    const rect = panel.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      applyPanelSize(rect.width, rect.height);
    }
  });

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  function refreshViewContext() {
    const info = parseQueryFromHash(win.location.hash);
    if (!isScanning() && state.threads.size === 0) {
      state.scannedBaseQuery = info.baseQuery;
      state.originAndPath = currentOriginAndPath();
      state.summary = null;
    }
    const bannerText = `${info.isDefaultView ? 'Active' : 'Current'} view: ${info.baseQuery}`;
    viewBannerText.textContent = bannerText;
    viewBannerText.title = bannerText;
    state.onDefaultView = info.isDefaultView;
    renderStatus();
  }

  function renderStatus() {
    statusLine.textContent = state.statusMessage;
    const parts = [`Pages: ${state.pagesScanned}`, `Unique threads: ${threadCountText()}`];
    if (state.threads.size > 0) {
      const summary = getSummary();
      for (const [key, view] of Object.entries(VIEWS)) {
        parts.push(`${view.plural}: ${summary[key].length.toLocaleString()}`);
      }
    }
    const scanning = isScanning();
    if (scanning || state.pagesScanned === 0) {
      const range = resolveRangeLabel(getPageRangeText(doc, win), state.lastRangeText, scanning);
      state.lastRangeText = range.lastRange;
      if (range.text) {
        parts.push(`Gmail view: ${range.text}`);
      }
    }
    if (state.startedAt) {
      // finishedAt stays 0 while a scan runs, so this measures up to now until the scan ends
      const endTs = state.finishedAt || Date.now();
      const elapsedSec = Math.round((endTs - state.startedAt) / 1000);
      parts.push(`Elapsed: ${elapsedSec}s`);
    }
    metricsLine.textContent = parts.join('  ·  ');

    goUnreadBtn.style.display = state.onDefaultView || scanning ? 'none' : 'inline-block';
    startBtn.style.display = scanning ? 'none' : 'inline-block';
    pauseBtn.style.display = scanning ? 'inline-block' : 'none';
    stopBtn.style.display = scanning ? 'inline-block' : 'none';
    pauseBtn.textContent = state.scanState === 'paused' ? 'Resume' : 'Pause';
    updatePill();
  }

  function updateTabButtons() {
    for (const [tabKey, btn] of Object.entries(tabButtons)) {
      const active = state.activeTab === tabKey;
      btn.style.background = active ? COLOR_BLUE : COLOR_WHITE;
      btn.style.color = active ? COLOR_WHITE : COLOR_TEXT_LABEL;
      btn.style.border = active ? `1px solid ${COLOR_BLUE}` : `1px solid ${COLOR_BORDER}`;
    }
  }

  function createResultRow(item, view, maxCount) {
    const tab = VIEWS[view];
    const key = `${view}:${tab.getId(item)}`;
    const isDone = state.doneKeys.has(key);
    const barWidth = Math.max(4, Math.round((item.threadCount / maxCount) * 100));

    const checkbox = el('input', {
      type: 'checkbox',
      title: 'Mark item as reviewed/cleaned in this session',
      style: { marginTop: '3px', cursor: 'pointer' },
    });
    checkbox.checked = isDone;

    const primaryText = tab.primary(item);
    const secondaryText = tab.secondary(item);

    const openBtn = makeBtn(
      'Open',
      {
        compact: true,
        title: `Open Gmail search: ${item.query} (Cmd/Ctrl+click for new tab; always new tab while scanning)`,
      },
      (e) => {
        if (e.metaKey || e.ctrlKey || isScanning()) {
          win.open(item.url, '_blank', 'noopener');
        } else {
          win.location.hash = buildGmailSearchHash(item.query);
        }
        showFeedback(`Opened ${tab.openedLabel(item)}`);
      }
    );

    const primaryEl = el('div', {
      text: primaryText,
      title: primaryText,
      style: {
        ...TRUNCATE_STYLE,
        fontWeight: '600',
        fontSize: '12.5px',
        color: COLOR_TEXT_STRONG,
      },
    });

    const rowEl = el(
      'div',
      {
        style: {
          display: 'flex',
          alignItems: 'flex-start',
          gap: '8px',
          padding: '7px 4px',
          borderBottom: `1px solid ${COLOR_SUBTLE_BG}`,
        },
      },
      [
        checkbox,
        el('div', {
          text: `#${item.rank}`,
          style: {
            width: '28px',
            color: COLOR_TEXT_MUTED,
            fontSize: '11.5px',
            paddingTop: '2px',
            flexShrink: '0',
          },
        }),
        el('div', { style: { flex: '1', minWidth: '0' } }, [
          primaryEl,
          el('div', {
            text: secondaryText,
            title: secondaryText,
            style: { ...TRUNCATE_STYLE, fontSize: '11px', color: COLOR_TEXT_MUTED },
          }),
          el(
            'div',
            {
              style: {
                height: '4px',
                background: COLOR_DIVIDER,
                borderRadius: '2px',
                marginTop: '4px',
                overflow: 'hidden',
              },
            },
            [
              el('div', {
                style: {
                  width: `${barWidth}%`,
                  height: '100%',
                  background: COLOR_BLUE,
                  borderRadius: '2px',
                },
              }),
            ]
          ),
        ]),
        el('div', { style: { textAlign: 'right', flexShrink: '0', minWidth: '58px' } }, [
          el('div', {
            text: item.threadCount.toLocaleString(),
            style: { fontWeight: '700', fontSize: '13px', color: COLOR_TEXT_STRONG },
          }),
          el('div', {
            text: `${item.pct.toFixed(1)}%`,
            style: { fontSize: '11px', color: COLOR_TEXT_MUTED },
          }),
        ]),
        openBtn,
      ]
    );

    const applyDoneStyle = (done) => {
      rowEl.style.opacity = done ? '0.45' : '1';
      primaryEl.style.textDecoration = done ? 'line-through' : 'none';
    };
    applyDoneStyle(isDone);

    checkbox.addEventListener('change', (e) => {
      const checked = e.target.checked;
      if (checked) state.doneKeys.add(key);
      else state.doneKeys.delete(key);
      applyDoneStyle(checked);
    });

    return rowEl;
  }

  function renderResults() {
    if (state.threads.size === 0) {
      resultsContainer.replaceChildren(
        el('div', {
          text: 'No threads scanned yet. Tip: Set Gmail Settings → Maximum page size to 100 conversations per page for 2× faster scanning.',
          style: {
            color: COLOR_TEXT_MUTED,
            padding: '18px 4px',
            lineHeight: '1.5',
            fontSize: '12.5px',
          },
        })
      );
      return;
    }

    const view = state.activeTab;
    const tab = VIEWS[view];
    const list = getSummary()[view];
    const filtered = state.filterText
      ? list.filter((item) => tab.matches(item, state.filterText))
      : list;

    const visibleItems = filtered.slice(0, state.topN);
    if (visibleItems.length === 0) {
      resultsContainer.replaceChildren(
        el('div', {
          text: 'No results match your filter.',
          style: { color: COLOR_TEXT_MUTED, padding: '18px 4px' },
        })
      );
      return;
    }

    const maxCount = visibleItems[0].threadCount;
    resultsContainer.replaceChildren(
      ...visibleItems.map((item) => createResultRow(item, view, maxCount))
    );
  }

  // ---------------------------------------------------------------------------
  // Scanner Loop
  // ---------------------------------------------------------------------------

  function scanCurrentPage() {
    return scanPageRows(getVisibleThreadRows(doc, win), state.threads, state.ownEmail, win);
  }

  async function waitForPageChange(prevFingerprint, prevRangeText, olderBtn) {
    const start = Date.now();
    let retriedClick = false;

    while (Date.now() - start < PAGE_LOAD_TIMEOUT_MS) {
      if (state.scanState === 'stopping') return 'stopped';

      await sleep(PAGE_POLL_INTERVAL_MS);

      if (isGmailLoading(doc, win)) {
        continue;
      }

      const rows = getVisibleThreadRows(doc, win);
      if (rows.length > 0) {
        const currentFp = pageFingerprint(rows, state.ownEmail, win);
        const currentRangeText = getPageRangeText(doc, win);

        if (
          currentFp &&
          (currentFp !== prevFingerprint ||
            (prevRangeText && currentRangeText && currentRangeText !== prevRangeText))
        ) {
          return 'ok';
        }
      }

      if (!retriedClick && Date.now() - start > OLDER_RETRY_AFTER_MS) {
        retriedClick = true;
        const freshOlder = findOlderButton(doc, win);
        if (freshOlder && !freshOlder.disabled) {
          clickClosureButton(freshOlder.button, win);
        } else if (!freshOlder && olderBtn && !isButtonDisabled(olderBtn)) {
          clickClosureButton(olderBtn, win);
        }
      }
    }

    return 'timeout';
  }

  function togglePause() {
    if (state.scanState !== 'running' && state.scanState !== 'paused') return;
    const pausing = state.scanState === 'running';
    state.scanState = pausing ? 'paused' : 'running';
    state.statusMessage = pausing
      ? 'Paused — click Resume to continue or Stop to keep results so far.'
      : 'Resuming scan…';
    if (state.wakeScanner) state.wakeScanner();
    renderStatus();
  }

  function stopScan() {
    if (!isScanning()) return;
    state.scanState = 'stopping';
    state.statusMessage = 'Stopping scan…';
    if (state.wakeScanner) state.wakeScanner();
    renderStatus();
  }

  async function startScan() {
    if (isScanning()) return;
    win.clearTimeout(state.navRefreshTimer);

    const viewInfo = parseQueryFromHash(win.location.hash);
    state.scannedBaseQuery = viewInfo.baseQuery;
    state.originAndPath = currentOriginAndPath();
    state.ownEmail = detectOwnEmail(doc);
    state.threads.clear();
    state.doneKeys.clear();
    state.summary = null;
    state.lastRangeText = '';
    state.pagesScanned = 0;
    state.startedAt = Date.now();
    state.finishedAt = 0;
    state.scanState = 'running';
    state.statusMessage = `Scanning "${state.scannedBaseQuery}"…`;
    renderStatus();
    renderResults();

    try {
      while (state.scanState !== 'stopping') {
        await waitWhilePaused();
        if (state.scanState === 'stopping') break;

        const rangeBefore = getPageRangeText(doc, win);
        const pageResult = scanCurrentPage();

        if (pageResult.rowCount === 0 && state.pagesScanned === 0) {
          state.statusMessage = `No email rows detected on this page. Make sure you are on a Gmail message list (e.g. ${DEFAULT_UNREAD_QUERY}).`;
          break;
        }

        state.pagesScanned += 1;
        state.summary = null;
        state.statusMessage = `Scanning page ${state.pagesScanned} (${threadCountText()} unique threads)…`;
        renderStatus();
        renderResults();

        if (state.maxPages > 0 && state.pagesScanned >= state.maxPages) {
          state.statusMessage = `Reached max pages cap (${state.maxPages}). Showing top results from ${threadCountText()} threads.`;
          break;
        }

        const older = findOlderButton(doc, win);
        if (!older || older.disabled) {
          state.statusMessage = `Scan complete! Analyzed ${threadCountText()} unique threads across ${state.pagesScanned} page(s).`;
          break;
        }

        clickClosureButton(older.button, win);

        const waitRes = await waitForPageChange(pageResult.fingerprint, rangeBefore, older.button);

        if (waitRes === 'stopped') {
          break;
        }
        if (waitRes !== 'ok') {
          state.statusMessage = `Stopped waiting for next page (reached end or Gmail stalled). Kept all ${threadCountText()} scanned threads.`;
          break;
        }

        if (state.delayMs > 0) {
          renderStatus();
          await sleepWhileRunning(state.delayMs);
        }
      }
    } catch (err) {
      console.error('[Gmail Top N] Scan error:', err);
      state.statusMessage = `Error during scan: ${err && err.message ? err.message : String(err)} (kept ${threadCountText()} threads).`;
    } finally {
      const wasStopped = state.scanState === 'stopping';
      state.scanState = 'idle';
      state.finishedAt = Date.now();
      if (wasStopped) {
        state.statusMessage = `Scan stopped early. Showing results from ${threadCountText()} threads across ${state.pagesScanned} page(s).`;
      }
      state.summary = null; // an error may have interrupted a page after it added threads
      if (state.pagesScanned > 0) {
        const firstPageHash = buildFirstPageHash(win.location.hash, state.pagesScanned);
        if (firstPageHash) {
          win.location.hash = firstPageHash;
        }
      }
      renderStatus();
      renderResults();
    }
  }

  win.addEventListener('hashchange', refreshViewContext);

  refreshViewContext();
  renderResults();

  // Expose convenient console handle
  win.__gmailTopN = {
    version: VERSION,
    versionDate: VERSION_DATE,
    show: () => {
      setMinimized(false);
      refreshViewContext();
    },
    minimize: () => setMinimized(true),
    setSize: applyPanelSize,
    start: startScan,
    pause: togglePause,
    stop: stopScan,
    getSummary,
    // getTop('domains', 25); defaults to the panel's active tab and Top N setting
    getTop: (view = state.activeTab, n = state.topN) => {
      if (!Object.hasOwn(VIEWS, view)) {
        throw new Error(`[Gmail Top N] view must be one of: ${Object.keys(VIEWS).join(', ')}`);
      }
      return getSummary()[view].slice(0, n);
    },
  };

  console.info(
    `%c[Gmail Top N v${VERSION} (${VERSION_DATE})] Loaded!%c Use the floating panel in the bottom-right corner (or window.__gmailTopN in Console).`,
    'color:#1a73e8;font-weight:bold;',
    'color:inherit;'
  );
})(typeof window !== 'undefined' ? window : globalThis);
