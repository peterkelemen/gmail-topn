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

  const DEFAULT_UNREAD_QUERY = 'in:inbox is:unread';
  const PANEL_ID = 'gts-floating-panel';
  const PILL_ID = 'gts-minimized-pill';
  const DEFAULT_PANEL_WIDTH = 520;
  const DEFAULT_PANEL_HEIGHT = 560;
  const MIN_PANEL_WIDTH = 360;
  const MIN_PANEL_HEIGHT = 300;
  const VIEWPORT_MARGIN = 32;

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
    cleaned = cleaned.replace(/^mailto:/i, '').trim().toLowerCase();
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
    const stripped = base.replace(/^#/, '');
    const lower = stripped.toLowerCase();

    if (lower.startsWith('search/')) {
      const decoded = safeDecodeGmailPart(stripped.slice('search/'.length)).trim();
      const tokens = decoded.toLowerCase().split(/\s+/).filter(Boolean);
      const hasInboxToken = tokens.some((t) => t === 'in:inbox' || t === 'label:inbox');
      const hasUnreadToken = tokens.some((t) => t === 'is:unread' || t === 'label:unread');
      const isDefaultView = page <= 1 && tokens.length === 2 && hasInboxToken && hasUnreadToken;
      return makeResult(decoded || DEFAULT_UNREAD_QUERY, isDefaultView);
    }

    if (Object.hasOwn(VIEW_QUERIES, lower)) {
      return makeResult(VIEW_QUERIES[lower]);
    }
    if (lower.startsWith('category/')) {
      return makeResult(`in:inbox category:${stripped.slice('category/'.length).split('/')[0]}`);
    }
    if (lower.startsWith('label/')) {
      const lbl = safeDecodeGmailPart(stripped.slice('label/'.length));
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
    // Strip embedded double quotes so Gmail's subject:"..." phrase stays valid
    const safeSubject = isEmpty ? '' : collapseWhitespace((subject || '').replace(/"+/g, ' '));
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
    const base = (originAndPath || 'https://mail.google.com/mail/u/0/').replace(/#.*$/, '');
    return base + buildGmailSearchHash(query);
  }

  function escapeCsvCell(value) {
    let str = String(value ?? '');
    // Neutralize spreadsheet formula injection when opened in Excel/Sheets
    if (/^[=+\-@\t\r]/.test(str)) {
      str = "'" + str;
    }
    if (/[",\r\n]/.test(str)) {
      return '"' + str.replace(/"/g, '""') + '"';
    }
    return str;
  }

  // One column table per view, shared by CSV, TSV, and console.table exports.
  // Each column: [header, getter, exportOnly]; exportOnly columns are skipped in console.table.
  const pctCell = (x) => x.pct.toFixed(2) + '%';
  const topSendersCell = (x) => x.topSenders.slice(0, 5).join('; ');
  const VIEW_COLUMNS = {
    senders: [
      ['Rank', (s) => s.rank],
      ['Email', (s) => s.email],
      ['Display Name', (s) => s.name],
      ['Domain', (s) => s.domain],
      ['Unread Threads', (s) => s.threadCount],
      ['% of Scanned', pctCell],
      ['Sample Subject', (s) => s.sampleSubjects[0] || '', true],
      ['Gmail Search Query', (s) => s.query],
      ['Gmail URL', (s) => s.url, true],
    ],
    domains: [
      ['Rank', (d) => d.rank],
      ['Domain', (d) => d.domain],
      ['Unread Threads', (d) => d.threadCount],
      ['% of Scanned', pctCell],
      ['Unique Senders', (d) => d.uniqueSenderCount],
      ['Top Sender Addresses', topSendersCell, true],
      ['Gmail Search Query', (d) => d.query],
      ['Gmail URL', (d) => d.url, true],
    ],
    subjects: [
      ['Rank', (s) => s.rank],
      ['Subject', (s) => s.subject],
      ['Unread Threads', (s) => s.threadCount],
      ['% of Scanned', pctCell],
      ['Unique Senders', (s) => s.uniqueSenderCount],
      ['Top Sender Addresses', topSendersCell, true],
      ['Gmail Search Query', (s) => s.query],
      ['Gmail URL', (s) => s.url, true],
    ],
  };

  function formatDelimited(rows, view, sep, cell) {
    const cols = VIEW_COLUMNS[view];
    return [
      cols.map(([header]) => cell(header)).join(sep),
      ...rows.map((r) => cols.map(([, get]) => cell(get(r))).join(sep)),
    ];
  }

  function formatCsv(rows, view) {
    return '\uFEFF' + formatDelimited(rows, view, ',', escapeCsvCell).join('\r\n');
  }

  function formatTsv(rows, view) {
    const sanitize = (v) => String(v ?? '').replace(/[\t\r\n]+/g, ' ');
    return formatDelimited(rows, view, '\t', sanitize).join('\n');
  }

  function toConsoleRows(rows, view) {
    const cols = VIEW_COLUMNS[view].filter(([, , exportOnly]) => !exportOnly);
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

  function formatSenderSummary(item, unit, limit, ellipsis) {
    const shown = item.topSenders.slice(0, limit).join(', ');
    const tail = ellipsis && item.uniqueSenderCount > limit ? '…' : '';
    return `${item.uniqueSenderCount} ${unit}: ${shown}${tail}`;
  }

  function buildStandaloneHtmlReport(summary, topN) {
    const senders = summary.senders.slice(0, topN);
    const domains = summary.domains.slice(0, topN);
    const subjects = summary.subjects.slice(0, topN);

    const renderCard = (plural, colName, items, renderDetail) => {
      const rows = items
        .map(
          (item) =>
            '<tr><td><input type="checkbox" aria-label="Mark done"></td>' +
            `<td class="num">${item.rank}</td><td>${renderDetail(item)}</td>` +
            `<td class="num"><strong>${item.threadCount}</strong></td>` +
            `<td class="num">${item.pct.toFixed(1)}%</td>` +
            `<td><a class="btn" href="${escapeHtml(item.url)}" target="_blank" rel="noopener">Open in Gmail</a></td></tr>`
        )
        .join('');
      return (
        `<div class="card"><h2>Top ${items.length} ${plural}</h2><table>` +
        `<thead><tr><th></th><th class="num">#</th><th>${colName}</th><th class="num">Threads</th><th class="num">%</th><th>Action</th></tr></thead>` +
        `<tbody>${rows}</tbody></table></div>`
      );
    };

    const sendersCard = renderCard(
      'Senders',
      'Sender',
      senders,
      (s) =>
        `<div class="primary">${escapeHtml(s.name || s.email)}</div>` +
        `<div class="sub">${escapeHtml(s.email)}</div>` +
        (s.sampleSubjects[0] ? `<div class="subj">${escapeHtml(s.sampleSubjects[0])}</div>` : '')
    );
    const renderGroupCard = (plural, colName, items, getPrimary) =>
      renderCard(
        plural,
        colName,
        items,
        (item) =>
          `<div class="primary">${escapeHtml(getPrimary(item))}</div>` +
          `<div class="sub">${escapeHtml(formatSenderSummary(item, 'sender(s)', 3, false))}</div>`
      );
    const domainsCard = renderGroupCard('Domains', 'Domain', domains, (d) => d.domain);
    const subjectsCard = renderGroupCard('Subjects', 'Subject', subjects, (s) => s.subject);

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

    return (
      '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
      `<title>Gmail Top N Report (${escapeHtml(summary.baseQuery)})</title>` +
      `<style>${reportCss}</style></head><body><h1>Gmail Top N Report</h1>` +
      `<div class="meta">Query: <code>${escapeHtml(summary.baseQuery)}</code> &middot; ` +
      `Scanned <strong>${summary.totalThreads}</strong> unique threads across <strong>${summary.pagesScanned}</strong> page(s) &middot; ` +
      `Unique senders: <strong>${summary.senders.length}</strong> &middot; ` +
      `Unique domains: <strong>${summary.domains.length}</strong> &middot; ` +
      `Unique subjects: <strong>${summary.subjects.length}</strong> &middot; ` +
      `Generated: ${escapeHtml(summary.generatedAt)}</div>` +
      `${sendersCard}${domainsCard}${subjectsCard}</body></html>`
    );
  }

  // ---------------------------------------------------------------------------
  // Aggregation engine
  // ---------------------------------------------------------------------------

  function aggregateResults(threadsMap, options) {
    const opts = options || {};
    const baseQuery = opts.baseQuery || DEFAULT_UNREAD_QUERY;
    const originAndPath = opts.originAndPath || 'https://mail.google.com/mail/u/0/';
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

  // Match the same groups as aggregateResults, including normalized subjects.
  function planCleanup(threads, selected) {
    let covered = 0;
    for (const { subject, senders } of threads.values()) {
      if (
        selected.has('subjects:' + normalizeSubject(subject).key) ||
        senders.some(({ email }) =>
          selected.has('senders:' + email) || selected.has('domains:' + extractDomain(email))
        )
      ) {
        covered += 1;
      }
    }
    const matches = Array.from(selected.values()).reduce((sum, item) => sum + item.threadCount, 0);
    return { covered, overlap: matches - covered, remaining: threads.size - covered };
  }

  function buildPreviewQuery(baseQuery, selected) {
    if (!selected.size || !baseQuery || /[{}()]|\bOR\b/i.test(baseQuery)) return null;
    const clauses = [];
    for (const [key, item] of selected) {
      if (key.startsWith('subjects:')) {
        if (item.isEmpty || /["{}()]/.test(item.subject) || !item.subject) return null;
        clauses.push(`subject:"${item.subject}"`);
      } else {
        const address = item.email || '@' + item.domain;
        if (!/^[\w.+-]*@[\w.-]+$/.test(address)) return null;
        clauses.push('from:' + address);
      }
    }
    const query = `${baseQuery} {${clauses.join(' ')}}`;
    // Keep long selections local instead of risking a truncated search.
    return buildGmailSearchHash(query).length <= 1800 ? query : null;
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
        (m) => m.querySelector('tr.zA, tr[role="row"], span[email]') !== null
      );
      return withRows || visibleMains[visibleMains.length - 1];
    }
    return mains[0] || doc.body || null;
  }

  function getVisibleThreadRows(doc, win) {
    const container = findActiveMainContainer(doc, win);
    if (!container) return [];

    // Primary: classic Gmail thread row class `tr.zA`
    const rows = visibleAll(container, 'tr.zA', win);
    if (rows.length > 0) return rows;

    // Fallback: ARIA / structural rows that contain a sender email span
    return visibleAll(container, 'table[role="grid"] tbody tr, tbody tr', win).filter(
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
      preferVisible(row, 'span.bog', win)[0] ||
      row.querySelector('span.bqe') ||
      row.querySelector('[data-legacy-thread-id]') ||
      row.querySelector('[data-thread-id]');
    const subject = subjectEl ? collapseWhitespace(subjectEl.textContent) : '';

    // Stable Gmail thread ID extraction (fall back to sender+subject+date fingerprint)
    let threadId = getDirectRowThreadId(row);
    if (!threadId) {
      const dateEl = row.querySelector('td.xW span[title], td.xW');
      const dateText = dateEl
        ? collapseWhitespace(dateEl.getAttribute('title') || dateEl.textContent)
        : '';
      threadId = `fp:${senders.map((s) => s.email).sort().join(',')}|${subject}|${dateText}`;
    }

    return { threadId, senders, subject };
  }

  function getPageRangeText(doc, win) {
    const target = visibleAll(doc, '.Dj', win)[0];
    return target ? collapseWhitespace(target.textContent) : '';
  }

  function isButtonDisabled(btn) {
    return (
      btn.disabled === true ||
      btn.getAttribute('aria-disabled') === 'true' ||
      btn.classList.contains('T-I-JE')
    );
  }

  function findOlderButton(doc, win) {
    // Strategy 1: English / localized ARIA or tooltip selectors on visible toolbar buttons
    const directBtn = visibleAll(
      doc,
      '[role="button"][aria-label="Older"], [role="button"][data-tooltip="Older"], button[aria-label="Older"]',
      win
    )[0];

    if (directBtn) {
      return { button: directBtn, disabled: isButtonDisabled(directBtn) };
    }

    // Strategy 2: Locale-agnostic — locate the visible `.Dj` range counter and take the 2nd
    // sibling pagination button (Newer = 1st, Older = 2nd) in its parent toolbar cluster.
    for (const counter of visibleAll(doc, '.Dj', win)) {
      let parent = counter.parentElement;
      for (let depth = 0; depth < 4 && parent; depth++) {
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
    return visibleAll(doc, '.v1, [role="alert"]', win).some((el) =>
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
      planCleanup,
      buildPreviewQuery,
      isElementVisible,
      findActiveMainContainer,
      getVisibleThreadRows,
      extractThreadFromRow,
      getPageRangeText,
      isButtonDisabled,
      findOlderButton,
      isGmailLoading,
      clickClosureButton,
      clampPanelSize,
    };
    return;
  }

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

  const state = {
    scanning: false,
    paused: false,
    stopped: false,
    activeTab: 'senders', // 'senders' | 'domains' | 'subjects'
    topN: 10,
    maxPages: 0, // 0 = unlimited
    delayMs: 0,
    filterText: '',
    pagesScanned: 0,
    startedAt: 0,
    finishedAt: 0,
    statusMessage: 'Ready. Go to Unread Inbox or scan your current Gmail view.',
    scannedBaseQuery: parseQueryFromHash(win.location.hash).baseQuery,
    originAndPath: win.location.origin + win.location.pathname,
    ownEmail: detectOwnEmail(doc),
    threads: new Map(),
    doneKeys: new Set(),
    summary: null, // cached aggregate; set to null whenever threads or scan metadata change
    lastRangeText: '',
  };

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
  const COLORS = {
    blue: '#1a73e8',
    white: '#ffffff',
    text: '#1f2937',
    textStrong: '#111827',
    textLabel: '#374151',
    textMuted: '#6b7280',
    border: '#d1d5db',
    divider: '#e5e7eb',
    subtleBg: '#f3f4f6',
  };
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
      background: COLORS.white,
      color: COLORS.text,
      border: `1px solid ${COLORS.border}`,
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
      background: COLORS.blue,
      color: COLORS.white,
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
    if (state.scanning) pill.textContent = `Scanning… (${count} threads)`;
    else if (state.threads.size > 0) pill.textContent = `Gmail Top N (${count} threads)`;
    else pill.textContent = 'Gmail Top N';
  }

  function makeBtn(label, opts, onClick) {
    const o = opts || {};
    const bg = o.primary ? COLORS.blue : o.danger ? '#dc2626' : o.subtle ? COLORS.subtleBg : COLORS.white;
    const fg = o.primary || o.danger ? COLORS.white : COLORS.text;
    const border = o.primary || o.danger ? 'none' : `1px solid ${COLORS.border}`;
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
      },
      onClick,
    });
  }

  // Header
  const headerTitle = el('div', {
    text: 'Gmail Top N',
    style: { fontWeight: '700', fontSize: '14px', color: COLORS.white },
  });
  const headerSubtitle = el('div', {
    text: '100% local · Advanced Protection compatible',
    style: { fontSize: '11px', color: '#dbeafe' },
  });
  const minimizeBtn = el('button', {
    type: 'button',
    text: 'Minimize',
    title: 'Collapse to pill while you clean up emails',
    style: {
      background: 'rgba(255,255,255,0.18)',
      color: COLORS.white,
      border: 'none',
      borderRadius: '6px',
      padding: '4px 9px',
      fontSize: '11.5px',
      cursor: 'pointer',
    },
    onClick: () => setMinimized(true),
  });
  const closeBtn = el('button', {
    type: 'button',
    text: '✕',
    title: 'Close panel',
    style: {
      background: 'transparent',
      color: COLORS.white,
      border: 'none',
      fontSize: '15px',
      cursor: 'pointer',
      padding: '2px 6px',
    },
    onClick: () => {
      state.stopped = true;
      state.paused = false;
      panel.style.display = 'none';
      pill.style.display = 'none';
    },
  });

  const header = el(
    'div',
    {
      style: {
        ...FLEX_ROW,
        justifyContent: 'space-between',
        padding: '10px 14px 10px 22px',
        background: COLORS.blue,
        color: COLORS.white,
        gap: '8px',
        flexShrink: '0',
      },
    },
    [
      el('div', {}, [headerTitle, headerSubtitle]),
      el('div', { style: { ...FLEX_ROW, gap: '6px' } }, [
        minimizeBtn,
        closeBtn,
      ]),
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
  const goUnreadBtn = makeBtn(
    'Go to Unread Inbox',
    { primary: true, compact: true },
    async () => {
      win.location.hash = buildGmailSearchHash(DEFAULT_UNREAD_QUERY);
      if (state.threads.size === 0) {
        state.statusMessage = 'Navigating to in:inbox is:unread…';
      } else {
        showFeedback('Opened in:inbox is:unread');
      }
      renderStatus();
      await sleep(1200);
      refreshViewContext();
    }
  );
  const viewBanner = el(
    'div',
    {
      style: {
        ...FLEX_ROW,
        justifyContent: 'space-between',
        gap: '8px',
        padding: '8px 14px',
        background: '#eff6ff',
        borderBottom: '1px solid #bfdbfe',
        flexShrink: '0',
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
        border: `1px solid ${COLORS.border}`,
        borderRadius: '5px',
        fontSize: '12px',
      },
      onChange: (e) => {
        const val = parseInt(e.target.value, 10);
        opts.onChange(Number.isFinite(val) && val >= opts.min ? val : opts.fallback);
      },
    });
  }

  // Controls row
  const topNInput = makeNumberInput({
    min: 1,
    max: 1000,
    value: state.topN,
    fallback: 10,
    onChange: (val) => {
      state.topN = val;
      renderResults();
    },
  });
  const maxPagesInput = makeNumberInput({
    min: 0,
    max: 5000,
    value: state.maxPages,
    fallback: 0,
    title: '0 = scan all pages until the end',
    onChange: (val) => {
      state.maxPages = val;
    },
  });
  const delayInput = makeNumberInput({
    min: 0,
    max: 5000,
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
  pauseBtn.style.display = 'none';
  stopBtn.style.display = 'none';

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
        borderBottom: `1px solid ${COLORS.divider}`,
      },
    },
    [
      el('div', { style: { ...FLEX_ROW, gap: '10px', flexWrap: 'wrap', fontSize: '12px', color: COLORS.textLabel } }, [
        makeLabeledControl('Top N:', topNInput),
        makeLabeledControl('Max pages (0=all):', maxPagesInput),
        makeLabeledControl('Delay ms:', delayInput),
      ]),
      el('div', { style: { ...FLEX_ROW, gap: '6px' } }, [startBtn, pauseBtn, stopBtn]),
    ]
  );

  // Status bar
  const statusLine = el('div', {
    style: { fontSize: '12px', color: COLORS.textLabel, fontWeight: '500' },
  });
  const metricsLine = el('div', {
    style: { fontSize: '11.5px', color: COLORS.textMuted, marginTop: '2px' },
  });
  const statusBar = el(
    'div',
    {
      style: {
        padding: '8px 14px',
        borderBottom: `1px solid ${COLORS.divider}`,
        background: COLORS.white,
        flexShrink: '0',
      },
    },
    [statusLine, metricsLine]
  );

  const TAB_CONFIG = {
    senders: {
      label: 'Top Senders',
      csvPrefix: 'gmail-topn',
      getId: (x) => x.email,
      matches: (x, q) =>
        x.email.includes(q) || (x.name && x.name.toLowerCase().includes(q)) || x.domain.includes(q),
      primary: (x) => x.name || x.email,
      secondary: (x) => (x.name ? x.email : x.domain),
      openedLabel: (x) => x.email,
    },
    domains: {
      label: 'Top Domains',
      csvPrefix: 'gmail-topn-domains',
      getId: (d) => d.domain,
      matches: (d, q) => d.domain.includes(q) || d.topSenders.some((addr) => addr.includes(q)),
      primary: (d) => d.domain,
      secondary: (d) => formatSenderSummary(d, 'address(es)', 2, true),
      openedLabel: (d) => '@' + d.domain,
    },
    subjects: {
      label: 'Top Subjects',
      csvPrefix: 'gmail-topn-subjects',
      getId: (s) => s.normalizedKey,
      matches: (s, q) =>
        s.subject.toLowerCase().includes(q) || s.topSenders.some((addr) => addr.includes(q)),
      primary: (s) => s.subject,
      secondary: (s) => formatSenderSummary(s, 'sender(s)', 2, true),
      openedLabel: (s) => s.subject.slice(0, 32),
    },
  };

  // Tabs & Search Filter
  const tabButtons = {};
  for (const [tabKey, cfg] of Object.entries(TAB_CONFIG)) {
    tabButtons[tabKey] = makeBtn(cfg.label, { compact: true }, () => {
      state.activeTab = tabKey;
      renderResults();
    });
  }
  const filterInput = el('input', {
    type: 'search',
    placeholder: 'Filter senders, domains, or subjects…',
    style: {
      flex: '1',
      minWidth: '120px',
      padding: '4px 8px',
      border: `1px solid ${COLORS.border}`,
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
    { style: { ...BAR_BASE_STYLE, borderBottom: `1px solid ${COLORS.divider}` } },
    [...Object.values(tabButtons), filterInput]
  );

  // Results container
  const resultsContainer = el('div', {
    style: {
      flex: '1 1 auto',
      overflowY: 'auto',
      padding: '6px 14px',
      minHeight: '80px',
      background: COLORS.white,
    },
  });

  // Planning is independent of the reviewed checkboxes and survives tab changes.
  const selected = new Map();
  const estimate = el('span', { style: { flex: '1', fontSize: '12px' } });
  const preview = makeBtn('Preview in Gmail', {
    compact: true,
    title: 'Review live matches before acting. Gmail subject phrases can match longer subjects.',
  }, () => {
    const query = buildPreviewQuery(state.scannedBaseQuery, selected);
    if (query) win.open(buildGmailSearchUrl(state.originAndPath, query), '_blank', 'noopener');
  });
  const planBar = el('div', { style: { ...BAR_BASE_STYLE, display: 'none' } }, [
    estimate,
    preview,
    makeBtn('Clear', { compact: true }, () => {
      selected.clear();
      renderResults();
    }),
  ]);

  function renderPlan() {
    planBar.style.display = selected.size ? 'flex' : 'none';
    if (!selected.size) return;
    const { covered, overlap, remaining } = planCleanup(state.threads, selected);
    const pct = (100 * covered / state.threads.size).toFixed(1);
    estimate.textContent = `${selected.size} selected · ${covered} scanned threads (${pct}%) · ${overlap} duplicate matches · ${remaining} left`;
    estimate.title = Array.from(selected.keys()).join('\n');
    preview.disabled = !buildPreviewQuery(state.scannedBaseQuery, selected);
    if (preview.disabled) estimate.textContent += ' · Local estimate only';
  }

  // Export footer
  const exportFeedback = el('span', {
    style: { fontSize: '11px', color: '#059669', marginLeft: 'auto' },
  });

  function showFeedback(msg) {
    exportFeedback.textContent = msg;
    win.setTimeout(() => {
      if (exportFeedback.textContent === msg) exportFeedback.textContent = '';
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
      showFeedback(await action(getSummary(), TAB_CONFIG[view], view));
    });
  }

  const footer = el(
    'div',
    { style: { ...BAR_BASE_STYLE, padding: '9px 14px', borderTop: `1px solid ${COLORS.divider}` } },
    [
      makeFooterBtn('CSV', 'Download current tab as CSV', (s, tab, view) => {
        downloadDated(tab.csvPrefix, 'csv', formatCsv(s[view], view), 'text/csv;charset=utf-8');
        return `Saved ${tab.label} CSV`;
      }),
      makeFooterBtn('HTML Report', 'Download offline interactive HTML checklist', (s) => {
        downloadDated('gmail-topn-report', 'html', buildStandaloneHtmlReport(s, state.topN), 'text/html;charset=utf-8');
        return 'Saved HTML';
      }),
      makeFooterBtn('Copy TSV', 'Copy current tab as TSV for Google Sheets / Excel', async (s, _tab, view) => {
        const ok = await copyToClipboard(formatTsv(s[view].slice(0, state.topN), view));
        return ok ? 'Copied TSV!' : 'Copy failed';
      }),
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
    planBar,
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
    if (!state.scanning && state.threads.size === 0) {
      state.scannedBaseQuery = info.baseQuery;
      state.originAndPath = win.location.origin + win.location.pathname;
      state.summary = null;
    }
    const bannerText = `${info.isDefaultView ? 'Active' : 'Current'} view: ${info.baseQuery}`;
    viewBannerText.textContent = bannerText;
    viewBannerText.title = bannerText;
    goUnreadBtn.style.display = info.isDefaultView ? 'none' : 'inline-block';
    renderStatus();
  }

  function renderStatus() {
    statusLine.textContent = state.statusMessage;
    const parts = [
      `Pages: ${state.pagesScanned}`,
      `Unique threads: ${threadCountText()}`,
    ];
    if (state.threads.size > 0) {
      const summary = getSummary();
      parts.push(`Senders: ${summary.senders.length.toLocaleString()}`);
      parts.push(`Domains: ${summary.domains.length.toLocaleString()}`);
      parts.push(`Subjects: ${summary.subjects.length.toLocaleString()}`);
    }
    if (state.scanning || state.pagesScanned === 0) {
      const liveRange = getPageRangeText(doc, win);
      if (liveRange) {
        state.lastRangeText = liveRange;
      }
      const rangeText = state.scanning ? state.lastRangeText : liveRange;
      if (rangeText) {
        parts.push(`Gmail view: ${rangeText}`);
      }
    }
    if (state.startedAt) {
      // finishedAt stays 0 while a scan runs, so this measures up to now until the scan ends
      const endTs = state.finishedAt || Date.now();
      const elapsedSec = Math.round((endTs - state.startedAt) / 1000);
      parts.push(`Elapsed: ${elapsedSec}s`);
    }
    metricsLine.textContent = parts.join('  ·  ');

    startBtn.style.display = state.scanning ? 'none' : 'inline-block';
    pauseBtn.style.display = state.scanning ? 'inline-block' : 'none';
    stopBtn.style.display = state.scanning ? 'inline-block' : 'none';
    pauseBtn.textContent = state.paused ? 'Resume' : 'Pause';
    updatePill();
  }

  function styleTabButton(btn, active) {
    btn.style.background = active ? COLORS.blue : COLORS.white;
    btn.style.color = active ? COLORS.white : COLORS.textLabel;
    btn.style.border = active ? `1px solid ${COLORS.blue}` : `1px solid ${COLORS.border}`;
  }

  function renderResults() {
    for (const [tabKey, btn] of Object.entries(tabButtons)) {
      styleTabButton(btn, state.activeTab === tabKey);
    }

    resultsContainer.replaceChildren();
    if (state.scanning || !state.threads.size) selected.clear();
    renderPlan();

    if (state.threads.size === 0) {
      resultsContainer.appendChild(
        el('div', {
          text: 'No threads scanned yet. Tip: Set Gmail Settings → Maximum page size to 100 conversations per page for 2× faster scanning.',
          style: { color: COLORS.textMuted, padding: '18px 4px', lineHeight: '1.5', fontSize: '12.5px' },
        })
      );
      return;
    }

    const tab = TAB_CONFIG[state.activeTab];
    const list = getSummary()[state.activeTab];
    const filtered = state.filterText
      ? list.filter((item) => tab.matches(item, state.filterText))
      : list;

    const visibleItems = filtered.slice(0, state.topN);
    const maxCount = visibleItems.length > 0 ? visibleItems[0].threadCount : 1;

    if (visibleItems.length === 0) {
      resultsContainer.appendChild(
        el('div', {
          text: 'No results match your filter.',
          style: { color: COLORS.textMuted, padding: '18px 4px' },
        })
      );
      return;
    }

    for (const item of visibleItems) {
      const key = `${state.activeTab}:${tab.getId(item)}`;
      const isDone = state.doneKeys.has(key);
      const barWidth = Math.max(4, Math.round((item.threadCount / maxCount) * 100));

      const planBtn = makeBtn('', { compact: true }, () => {
        if (selected.has(key)) selected.delete(key);
        else selected.set(key, item);
        updatePlanButton();
        renderPlan();
      });
      function updatePlanButton() {
        const active = selected.has(key);
        planBtn.textContent = active ? '−' : '+';
        planBtn.title = active ? 'Remove from cleanup estimate' : 'Add to cleanup estimate';
        planBtn.setAttribute('aria-label', planBtn.title + ': ' + tab.primary(item));
        planBtn.setAttribute('aria-pressed', String(active));
      }
      updatePlanButton();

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
        { compact: true, title: `Open Gmail search: ${item.query} (Cmd/Ctrl+click for new tab)` },
        (e) => {
          if (e.metaKey || e.ctrlKey) {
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
          color: COLORS.textStrong,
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
            borderBottom: `1px solid ${COLORS.subtleBg}`,
          },
        },
        [
          checkbox,
          el('div', {
            text: `#${item.rank}`,
            style: { width: '28px', color: COLORS.textMuted, fontSize: '11.5px', paddingTop: '2px', flexShrink: '0' },
          }),
          el('div', { style: { flex: '1', minWidth: '0' } }, [
            primaryEl,
            el('div', {
              text: secondaryText,
              title: secondaryText,
              style: { ...TRUNCATE_STYLE, fontSize: '11px', color: COLORS.textMuted },
            }),
            el(
              'div',
              {
                style: {
                  height: '4px',
                  background: COLORS.divider,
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
                    background: COLORS.blue,
                    borderRadius: '2px',
                  },
                }),
              ]
            ),
          ]),
          el(
            'div',
            { style: { textAlign: 'right', flexShrink: '0', minWidth: '58px' } },
            [
              el('div', {
                text: item.threadCount.toLocaleString(),
                style: { fontWeight: '700', fontSize: '13px', color: COLORS.textStrong },
              }),
              el('div', {
                text: `${item.pct.toFixed(1)}%`,
                style: { fontSize: '11px', color: COLORS.textMuted },
              }),
            ]
          ),
          state.scanning ? null : planBtn,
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

      resultsContainer.appendChild(rowEl);
    }
  }

  // ---------------------------------------------------------------------------
  // Scanner Loop
  // ---------------------------------------------------------------------------

  // Identifies which threads a page shows; compared to detect when Gmail has loaded the next page.
  // Prefers Gmail's thread ID attribute so most rows need no full parse.
  function pageFingerprint(rows) {
    const ids = [];
    for (const row of rows) {
      const id = getDirectRowThreadId(row) || extractThreadFromRow(row, state.ownEmail, win)?.threadId;
      if (id) ids.push(id);
    }
    return ids.join('|');
  }

  function scanCurrentPage() {
    const rows = getVisibleThreadRows(doc, win);
    for (const row of rows) {
      const parsed = extractThreadFromRow(row, state.ownEmail, win);
      if (parsed && !state.threads.has(parsed.threadId)) {
        state.threads.set(parsed.threadId, parsed);
      }
    }
    // Must use the same rule as waitForPageChange, or the two fingerprints can differ
    // on an unchanged page and the scan moves on before Gmail has loaded the next one
    return { rowCount: rows.length, fingerprint: pageFingerprint(rows) };
  }

  async function waitForPageChange(prevFingerprint, prevRangeText, olderBtn) {
    const start = Date.now();
    const maxWaitMs = 15000;
    let retriedClick = false;

    while (Date.now() - start < maxWaitMs) {
      if (state.stopped) return 'stopped';

      await sleep(180);

      if (isGmailLoading(doc, win)) {
        continue;
      }

      const rows = getVisibleThreadRows(doc, win);
      if (rows.length > 0) {
        const currentFp = pageFingerprint(rows);
        const currentRangeText = getPageRangeText(doc, win);

        if (
          currentFp &&
          (currentFp !== prevFingerprint || (prevRangeText && currentRangeText && currentRangeText !== prevRangeText))
        ) {
          return 'ok';
        }
      }

      // Retry click once after 6 seconds in case Gmail ignored the initial click
      if (!retriedClick && Date.now() - start > 6000) {
        retriedClick = true;
        const freshOlder = findOlderButton(doc, win);
        if (freshOlder && !freshOlder.disabled) {
          clickClosureButton(freshOlder.button, win);
        } else if (olderBtn && !isButtonDisabled(olderBtn)) {
          clickClosureButton(olderBtn, win);
        }
      }
    }

    return 'timeout';
  }

  function togglePause() {
    if (!state.scanning) return;
    state.paused = !state.paused;
    state.statusMessage = state.paused
      ? 'Paused — click Resume to continue or Stop to keep results so far.'
      : 'Resuming scan…';
    renderStatus();
  }

  function stopScan() {
    if (!state.scanning) return;
    state.stopped = true;
    state.paused = false;
    state.statusMessage = 'Stopping scan…';
    renderStatus();
  }

  async function startScan() {
    if (state.scanning) return;

    const viewInfo = parseQueryFromHash(win.location.hash);
    state.scannedBaseQuery = viewInfo.baseQuery;
    state.originAndPath = win.location.origin + win.location.pathname;
    state.ownEmail = detectOwnEmail(doc);
    state.threads.clear();
    state.doneKeys.clear();
    state.summary = null;
    state.lastRangeText = '';
    state.pagesScanned = 0;
    state.startedAt = Date.now();
    state.finishedAt = 0;
    state.scanning = true;
    state.paused = false;
    state.stopped = false;
    state.statusMessage = `Scanning "${state.scannedBaseQuery}"…`;
    renderStatus();
    renderResults();

    try {
      while (!state.stopped) {
        while (state.paused && !state.stopped) {
          await sleep(250);
        }
        if (state.stopped) break;

        const rangeBefore = getPageRangeText(doc, win);
        const pageResult = scanCurrentPage();

        if (pageResult.rowCount === 0 && state.pagesScanned === 0) {
          state.statusMessage =
            'No email rows detected on this page. Make sure you are on a Gmail message list (e.g. in:inbox is:unread).';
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

        const waitRes = await waitForPageChange(
          pageResult.fingerprint,
          rangeBefore,
          older.button
        );

        if (waitRes === 'stopped') {
          break;
        }
        if (waitRes !== 'ok') {
          state.statusMessage = `Stopped waiting for next page (reached end or Gmail stalled). Kept all ${threadCountText()} scanned threads.`;
          break;
        }

        if (state.delayMs > 0) {
          renderStatus();
          await sleep(state.delayMs);
        }
      }
    } catch (err) {
      console.error('[Gmail Top N] Scan error:', err);
      state.statusMessage = `Error during scan: ${err && err.message ? err.message : String(err)} (kept ${threadCountText()} threads).`;
    } finally {
      state.scanning = false;
      state.paused = false;
      state.finishedAt = Date.now();
      if (state.stopped) {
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
    version: '2.0.0',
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
      if (!Object.hasOwn(TAB_CONFIG, view)) {
        throw new Error(`[Gmail Top N] view must be one of: ${Object.keys(TAB_CONFIG).join(', ')}`);
      }
      return getSummary()[view].slice(0, n);
    },
  };

  console.info(
    '%c[Gmail Top N] Loaded!%c Use the floating panel in the bottom-right corner (or window.__gmailTopN in Console).',
    'color:#1a73e8;font-weight:bold;',
    'color:inherit;'
  );
})(typeof window !== 'undefined' ? window : globalThis);
