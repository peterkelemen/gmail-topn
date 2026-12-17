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
    if (!normalized) return '';
    const atIndex = normalized.lastIndexOf('@');
    return atIndex >= 0 ? normalized.slice(atIndex + 1) : '';
  }

  function sanitizeDisplayName(name, email) {
    if (typeof name !== 'string') return '';
    const cleaned = name.replace(/\s+/g, ' ').trim();
    if (!cleaned) return '';
    const lower = cleaned.toLowerCase();
    if (lower === 'me' || lower === email) return '';
    return cleaned;
  }

  function normalizeSubject(raw) {
    const collapsed = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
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
    if (!doc) return null;

    // 1. Gmail page title format: "Search results - user@gmail.com - Gmail"
    if (typeof doc.title === 'string') {
      const titleMatches = doc.title.match(/[^\s@<>"'()]+@[^\s@<>"'()]+\.[^\s@<>"'()]+/g);
      if (titleMatches && titleMatches.length > 0) {
        const candidate = normalizeEmail(titleMatches[titleMatches.length - 1]);
        if (candidate) return candidate;
      }
    }

    // 2. Google Account avatar button aria-label: "Google Account: Name (user@gmail.com)"
    if (typeof doc.querySelectorAll === 'function') {
      const accountLinks = doc.querySelectorAll('a[aria-label*="@"], button[aria-label*="@"]');
      for (const el of accountLinks) {
        const label = el.getAttribute('aria-label') || '';
        const match = label.match(/\(([^()\s]+@[^()\s]+)\)/) || label.match(/[^\s@()]+@[^\s@()]+\.[^\s@()]+/);
        if (match) {
          const candidate = normalizeEmail(match[1] || match[0]);
          if (candidate) return candidate;
        }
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

  function parseQueryFromHash(hash) {
    if (typeof hash !== 'string' || !hash.trim()) {
      return {
        baseQuery: DEFAULT_UNREAD_QUERY,
        isUnreadInbox: false,
        isDefaultView: false,
        rawHash: hash || '',
      };
    }

    const pageMatch = hash.match(/\/p(\d+)$/i);
    const pageNum = pageMatch ? parseInt(pageMatch[1], 10) : 1;
    const stripped = hash.replace(/^#/, '').replace(/\/p\d+$/i, '');
    const lower = stripped.toLowerCase();

    if (lower.startsWith('search/')) {
      const rawQuery = stripped.slice('search/'.length);
      const decoded = safeDecodeGmailPart(rawQuery).trim();
      const tokens = decoded
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
      const hasInboxToken = tokens.some((t) => t === 'in:inbox' || t === 'label:inbox');
      const hasUnreadToken = tokens.some((t) => t === 'is:unread' || t === 'label:unread');
      const isUnreadInbox = tokens.length === 2 && hasInboxToken && hasUnreadToken;
      const isDefaultView = isUnreadInbox && pageNum <= 1;
      return {
        baseQuery: decoded || DEFAULT_UNREAD_QUERY,
        isUnreadInbox,
        isDefaultView,
        rawHash: hash,
      };
    }

    if (lower === 'inbox') {
      return { baseQuery: 'in:inbox', isUnreadInbox: false, isDefaultView: false, rawHash: hash };
    }
    if (lower === 'starred') {
      return { baseQuery: 'is:starred', isUnreadInbox: false, isDefaultView: false, rawHash: hash };
    }
    if (lower === 'snoozed') {
      return { baseQuery: 'is:snoozed', isUnreadInbox: false, isDefaultView: false, rawHash: hash };
    }
    if (lower === 'imp') {
      return { baseQuery: 'is:important', isUnreadInbox: false, isDefaultView: false, rawHash: hash };
    }
    if (lower === 'sent') {
      return { baseQuery: 'in:sent', isUnreadInbox: false, isDefaultView: false, rawHash: hash };
    }
    if (lower === 'all') {
      return { baseQuery: 'in:anywhere', isUnreadInbox: false, isDefaultView: false, rawHash: hash };
    }
    if (lower.startsWith('category/')) {
      const cat = stripped.slice('category/'.length).split('/')[0];
      return {
        baseQuery: `in:inbox category:${cat}`,
        isUnreadInbox: false,
        isDefaultView: false,
        rawHash: hash,
      };
    }
    if (lower.startsWith('label/')) {
      const lbl = safeDecodeGmailPart(stripped.slice('label/'.length));
      const formattedLbl = /\s/.test(lbl) ? `"${lbl}"` : lbl;
      return {
        baseQuery: `label:${formattedLbl}`,
        isUnreadInbox: false,
        isDefaultView: false,
        rawHash: hash,
      };
    }

    return {
      baseQuery: DEFAULT_UNREAD_QUERY,
      isUnreadInbox: false,
      isDefaultView: false,
      rawHash: hash,
    };
  }

  function buildSenderQuery(baseQuery, target, isDomain) {
    const cleanBase = (baseQuery || DEFAULT_UNREAD_QUERY).trim();
    const fromClause = isDomain ? `from:@${target}` : `from:${target}`;
    return cleanBase ? `${cleanBase} ${fromClause}` : fromClause;
  }

  function buildSubjectQuery(baseQuery, subject, isEmpty) {
    const cleanBase = (baseQuery || DEFAULT_UNREAD_QUERY).trim();
    if (isEmpty || !subject || subject.toLowerCase() === '(no subject)') {
      return cleanBase;
    }
    // Strip embedded double quotes so Gmail's subject:"..." phrase stays valid
    const safeSubject = subject.replace(/"+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!safeSubject) return cleanBase;
    const subjectClause = `subject:"${safeSubject}"`;
    return cleanBase ? `${cleanBase} ${subjectClause}` : subjectClause;
  }

  function buildGmailSearchHash(query) {
    return '#search/' + encodeURIComponent(query).replace(/%20/g, '+');
  }

  function buildFirstPageHash(currentHash, pagesScanned) {
    if (typeof currentHash !== 'string' || !currentHash.trim()) return null;
    const trimmed = currentHash.trim();
    const normalized = trimmed.startsWith('#') ? trimmed : '#' + trimmed;
    const pageMatch = normalized.match(/\/p(\d+)$/i);
    const pageNum = pageMatch ? parseInt(pageMatch[1], 10) : 1;
    const baseHash = normalized.replace(/\/p\d+$/i, '');

    if (pageNum > 1) {
      return baseHash;
    }
    if (pagesScanned > 1) {
      return pageMatch ? baseHash : baseHash + '/p1';
    }
    return null;
  }

  function buildGmailSearchUrl(originAndPath, query) {
    const base = (originAndPath || 'https://mail.google.com/mail/u/0/').replace(/#.*$/, '');
    return base + buildGmailSearchHash(query);
  }

  function escapeCsvCell(value) {
    let str = value === null || value === undefined ? '' : String(value);
    // Neutralize spreadsheet formula injection when opened in Excel/Sheets
    if (/^[=+\-@\t\r]/.test(str)) {
      str = "'" + str;
    }
    if (/[",\r\n]/.test(str)) {
      return '"' + str.replace(/"/g, '""') + '"';
    }
    return str;
  }

  function formatSendersCsv(senders) {
    const headers = [
      'Rank',
      'Email',
      'Display Name',
      'Domain',
      'Unread Threads',
      '% of Scanned',
      'Sample Subject',
      'Gmail Search Query',
      'Gmail URL',
    ];
    const lines = [headers.map(escapeCsvCell).join(',')];
    for (const s of senders) {
      lines.push(
        [
          s.rank,
          s.email,
          s.name,
          s.domain,
          s.threadCount,
          s.pct.toFixed(2) + '%',
          s.sampleSubjects[0] || '',
          s.query,
          s.url,
        ]
          .map(escapeCsvCell)
          .join(',')
      );
    }
    return '\uFEFF' + lines.join('\r\n');
  }

  function formatDomainsCsv(domains) {
    const headers = [
      'Rank',
      'Domain',
      'Unread Threads',
      '% of Scanned',
      'Unique Senders',
      'Top Sender Addresses',
      'Gmail Search Query',
      'Gmail URL',
    ];
    const lines = [headers.map(escapeCsvCell).join(',')];
    for (const d of domains) {
      lines.push(
        [
          d.rank,
          d.domain,
          d.threadCount,
          d.pct.toFixed(2) + '%',
          d.uniqueSenderCount,
          d.topSenders.slice(0, 5).join('; '),
          d.query,
          d.url,
        ]
          .map(escapeCsvCell)
          .join(',')
      );
    }
    return '\uFEFF' + lines.join('\r\n');
  }

  function formatSubjectsCsv(subjects) {
    const headers = [
      'Rank',
      'Subject',
      'Unread Threads',
      '% of Scanned',
      'Unique Senders',
      'Top Sender Addresses',
      'Gmail Search Query',
      'Gmail URL',
    ];
    const lines = [headers.map(escapeCsvCell).join(',')];
    for (const s of subjects) {
      lines.push(
        [
          s.rank,
          s.subject,
          s.threadCount,
          s.pct.toFixed(2) + '%',
          s.uniqueSenderCount,
          s.topSenders.slice(0, 5).join('; '),
          s.query,
          s.url,
        ]
          .map(escapeCsvCell)
          .join(',')
      );
    }
    return '\uFEFF' + lines.join('\r\n');
  }

  function formatTsv(rows, mode) {
    if (mode === 'domains') {
      const header = ['Rank', 'Domain', 'Threads', '%', 'Unique Senders', 'Gmail Query', 'Gmail URL'].join('\t');
      const body = rows.map((d) =>
        [d.rank, d.domain, d.threadCount, d.pct.toFixed(2) + '%', d.uniqueSenderCount, d.query, d.url]
          .map((v) => String(v ?? '').replace(/[\t\r\n]+/g, ' '))
          .join('\t')
      );
      return [header, ...body].join('\n');
    }
    if (mode === 'subjects') {
      const header = ['Rank', 'Subject', 'Threads', '%', 'Unique Senders', 'Gmail Query', 'Gmail URL'].join('\t');
      const body = rows.map((s) =>
        [s.rank, s.subject, s.threadCount, s.pct.toFixed(2) + '%', s.uniqueSenderCount, s.query, s.url]
          .map((v) => String(v ?? '').replace(/[\t\r\n]+/g, ' '))
          .join('\t')
      );
      return [header, ...body].join('\n');
    }
    const header = ['Rank', 'Email', 'Display Name', 'Domain', 'Threads', '%', 'Gmail Query', 'Gmail URL'].join('\t');
    const body = rows.map((s) =>
      [s.rank, s.email, s.name, s.domain, s.threadCount, s.pct.toFixed(2) + '%', s.query, s.url]
        .map((v) => String(v ?? '').replace(/[\t\r\n]+/g, ' '))
        .join('\t')
    );
    return [header, ...body].join('\n');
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
    const senders = summary.senders.slice(0, topN);
    const domains = summary.domains.slice(0, topN);
    const subjects = (summary.subjects || []).slice(0, topN);
    const senderRows = senders
      .map(
        (s) => `
      <tr>
        <td><input type="checkbox" aria-label="Mark done"></td>
        <td class="num">${s.rank}</td>
        <td>
          <div class="primary">${escapeHtml(s.name || s.email)}</div>
          <div class="sub">${escapeHtml(s.email)}</div>
          ${s.sampleSubjects[0] ? `<div class="subj">${escapeHtml(s.sampleSubjects[0])}</div>` : ''}
        </td>
        <td class="num"><strong>${s.threadCount}</strong></td>
        <td class="num">${s.pct.toFixed(1)}%</td>
        <td><a class="btn" href="${escapeHtml(s.url)}" target="_blank" rel="noopener">Open in Gmail</a></td>
      </tr>`
      )
      .join('');

    const domainRows = domains
      .map(
        (d) => `
      <tr>
        <td><input type="checkbox" aria-label="Mark done"></td>
        <td class="num">${d.rank}</td>
        <td>
          <div class="primary">${escapeHtml(d.domain)}</div>
          <div class="sub">${d.uniqueSenderCount} sender(s): ${escapeHtml(d.topSenders.slice(0, 3).join(', '))}</div>
        </td>
        <td class="num"><strong>${d.threadCount}</strong></td>
        <td class="num">${d.pct.toFixed(1)}%</td>
        <td><a class="btn" href="${escapeHtml(d.url)}" target="_blank" rel="noopener">Open in Gmail</a></td>
      </tr>`
      )
      .join('');

    const subjectRows = subjects
      .map(
        (s) => `
      <tr>
        <td><input type="checkbox" aria-label="Mark done"></td>
        <td class="num">${s.rank}</td>
        <td>
          <div class="primary">${escapeHtml(s.subject)}</div>
          <div class="sub">${s.uniqueSenderCount} sender(s): ${escapeHtml(s.topSenders.slice(0, 3).join(', '))}</div>
        </td>
        <td class="num"><strong>${s.threadCount}</strong></td>
        <td class="num">${s.pct.toFixed(1)}%</td>
        <td><a class="btn" href="${escapeHtml(s.url)}" target="_blank" rel="noopener">Open in Gmail</a></td>
      </tr>`
      )
      .join('');

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Gmail Top N Report (${escapeHtml(summary.baseQuery)})</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 1080px; margin: 28px auto; padding: 0 20px; color: #1f2937; background: #f8fafc; }
  h1 { margin: 0 0 6px; font-size: 24px; }
  .meta { color: #4b5563; font-size: 13px; margin-bottom: 20px; }
  .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; padding: 18px; margin-bottom: 24px; box-shadow: 0 1px 2px rgba(0,0,0,.04); }
  h2 { margin: 0 0 12px; font-size: 18px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid #f1f5f9; vertical-align: top; }
  th { font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: #64748b; background: #f8fafc; }
  td.num, th.num { text-align: right; white-space: nowrap; }
  .primary { font-weight: 600; color: #111827; }
  .sub { color: #6b7280; font-size: 12px; }
  .subj { color: #9ca3af; font-size: 11px; margin-top: 2px; max-width: 460px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .btn { display: inline-block; padding: 5px 10px; background: #1a73e8; color: #fff; text-decoration: none; border-radius: 6px; font-size: 12px; font-weight: 500; white-space: nowrap; }
  .btn:hover { background: #1557b0; }
  tr:has(input:checked) td { opacity: 0.45; text-decoration: line-through; }
</style>
</head>
<body>
  <h1>Gmail Top N Report</h1>
  <div class="meta">
    Query: <code>${escapeHtml(summary.baseQuery)}</code> &middot;
    Scanned <strong>${summary.totalThreads}</strong> unique threads across <strong>${summary.pagesScanned}</strong> page(s) &middot;
    Unique senders: <strong>${summary.senders.length}</strong> &middot;
    Unique domains: <strong>${summary.domains.length}</strong> &middot;
    Unique subjects: <strong>${(summary.subjects || []).length}</strong> &middot;
    Generated: ${escapeHtml(summary.generatedAt)}
  </div>
  <div class="card">
    <h2>Top ${senders.length} Senders</h2>
    <table>
      <thead><tr><th></th><th class="num">#</th><th>Sender</th><th class="num">Threads</th><th class="num">%</th><th>Action</th></tr></thead>
      <tbody>${senderRows}</tbody>
    </table>
  </div>
  <div class="card">
    <h2>Top ${domains.length} Domains</h2>
    <table>
      <thead><tr><th></th><th class="num">#</th><th>Domain</th><th class="num">Threads</th><th class="num">%</th><th>Action</th></tr></thead>
      <tbody>${domainRows}</tbody>
    </table>
  </div>
  <div class="card">
    <h2>Top ${subjects.length} Subjects</h2>
    <table>
      <thead><tr><th></th><th class="num">#</th><th>Subject</th><th class="num">Threads</th><th class="num">%</th><th>Action</th></tr></thead>
      <tbody>${subjectRows}</tbody>
    </table>
  </div>
</body>
</html>`;
  }

  // ---------------------------------------------------------------------------
  // Aggregation engine
  // ---------------------------------------------------------------------------

  function aggregateResults(threadsMap, options) {
    const opts = options || {};
    const baseQuery = opts.baseQuery || DEFAULT_UNREAD_QUERY;
    const originAndPath = opts.originAndPath || 'https://mail.google.com/mail/u/0/';
    const totalThreads = threadsMap.size;

    const senderStats = new Map();
    const domainStats = new Map();
    const subjectStats = new Map();

    for (const thread of threadsMap.values()) {
      const seenDomainsInThread = new Set();
      const normSubj = normalizeSubject(thread.subject);
      let subjRec = subjectStats.get(normSubj.key);
      if (!subjRec) {
        subjRec = {
          key: normSubj.key,
          isEmpty: normSubj.isEmpty,
          threadCount: 0,
          displayCounts: new Map(),
          senderCounts: new Map(),
        };
        subjectStats.set(normSubj.key, subjRec);
      }
      subjRec.threadCount += 1;
      subjRec.displayCounts.set(
        normSubj.display,
        (subjRec.displayCounts.get(normSubj.display) || 0) + 1
      );

      for (const sender of thread.senders) {
        const email = sender.email;
        if (!email) continue;
        const domain = extractDomain(email);
        subjRec.senderCounts.set(email, (subjRec.senderCounts.get(email) || 0) + 1);

        let sRec = senderStats.get(email);
        if (!sRec) {
          sRec = {
            email,
            name: sender.name || '',
            domain,
            threadCount: 0,
            sampleSubjects: [],
          };
          senderStats.set(email, sRec);
        }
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
          let dRec = domainStats.get(domain);
          if (!dRec) {
            dRec = {
              domain,
              threadCount: 0,
              senderCounts: new Map(),
            };
            domainStats.set(domain, dRec);
          }
          if (!seenDomainsInThread.has(domain)) {
            dRec.threadCount += 1;
            seenDomainsInThread.add(domain);
          }
          dRec.senderCounts.set(email, (dRec.senderCounts.get(email) || 0) + 1);
        }
      }
    }

    const senders = Array.from(senderStats.values())
      .sort((a, b) => b.threadCount - a.threadCount || a.email.localeCompare(b.email))
      .map((s, idx) => {
        const query = buildSenderQuery(baseQuery, s.email, false);
        return {
          rank: idx + 1,
          email: s.email,
          name: s.name,
          domain: s.domain,
          threadCount: s.threadCount,
          pct: totalThreads > 0 ? (s.threadCount / totalThreads) * 100 : 0,
          sampleSubjects: s.sampleSubjects,
          query,
          url: buildGmailSearchUrl(originAndPath, query),
        };
      });

    const domains = Array.from(domainStats.values())
      .sort((a, b) => b.threadCount - a.threadCount || a.domain.localeCompare(b.domain))
      .map((d, idx) => {
        const sortedSenders = Array.from(d.senderCounts.entries())
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .map(([addr]) => addr);
        const query = buildSenderQuery(baseQuery, d.domain, true);
        return {
          rank: idx + 1,
          domain: d.domain,
          threadCount: d.threadCount,
          pct: totalThreads > 0 ? (d.threadCount / totalThreads) * 100 : 0,
          uniqueSenderCount: sortedSenders.length,
          topSenders: sortedSenders,
          query,
          url: buildGmailSearchUrl(originAndPath, query),
        };
      });

    const subjects = Array.from(subjectStats.values())
      .map((s) => {
        const bestDisplay = Array.from(s.displayCounts.entries()).sort(
          (a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
        )[0][0];
        const sortedSenders = Array.from(s.senderCounts.entries())
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .map(([addr]) => addr);
        return {
          key: s.key,
          subject: bestDisplay,
          isEmpty: s.isEmpty,
          threadCount: s.threadCount,
          sortedSenders,
        };
      })
      .sort((a, b) => b.threadCount - a.threadCount || a.key.localeCompare(b.key))
      .map((s, idx) => {
        const query = buildSubjectQuery(baseQuery, s.subject, s.isEmpty);
        return {
          rank: idx + 1,
          subject: s.subject,
          normalizedKey: s.key,
          isEmpty: s.isEmpty,
          threadCount: s.threadCount,
          pct: totalThreads > 0 ? (s.threadCount / totalThreads) * 100 : 0,
          uniqueSenderCount: s.sortedSenders.length,
          topSenders: s.sortedSenders,
          query,
          url: buildGmailSearchUrl(originAndPath, query),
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
    if (!el) return false;
    if (typeof el.hidden === 'boolean' && el.hidden) return false;
    if (el.style && (el.style.display === 'none' || el.style.visibility === 'hidden')) {
      return false;
    }
    if (win && typeof win.getComputedStyle === 'function') {
      try {
        const cs = win.getComputedStyle(el);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
      } catch (_) {
        // Ignore mock elements
      }
    }
    if (typeof el.getBoundingClientRect === 'function') {
      const rect = el.getBoundingClientRect();
      if (rect && rect.width === 0 && rect.height === 0) return false;
    }
    if ('offsetParent' in el && el.offsetParent === null) {
      // Allow fixed elements (their offsetParent is null even when visible)
      if (win && typeof win.getComputedStyle === 'function') {
        try {
          const cs = win.getComputedStyle(el);
          if (!cs || cs.position !== 'fixed') return false;
        } catch (_) {
          return false;
        }
      } else {
        return false;
      }
    }
    return true;
  }

  function findActiveMainContainer(doc, win) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return null;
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
    if (!container || typeof container.querySelectorAll !== 'function') return [];

    // Primary: classic Gmail thread row class `tr.zA`
    let rows = Array.from(container.querySelectorAll('tr.zA')).filter((r) =>
      isElementVisible(r, win)
    );
    if (rows.length > 0) return rows;

    // Fallback: ARIA / structural rows that contain a sender email span
    const candidateRows = Array.from(
      container.querySelectorAll('table[role="grid"] tbody tr, tbody tr')
    );
    rows = candidateRows.filter(
      (r) =>
        isElementVisible(r, win) &&
        r.querySelector('span[email], [data-hovercard-id*="@"]') !== null
    );
    return rows;
  }

  function extractThreadFromRow(row, ownEmail, win) {
    if (!row || typeof row.querySelectorAll !== 'function') return null;

    // Gather sender elements (Gmail often renders a duplicate responsive cell per row)
    const allSenderEls = Array.from(
      row.querySelectorAll('span[email], [data-hovercard-id*="@"]')
    );
    const visibleSenderEls = allSenderEls.filter((el) => isElementVisible(el, win));
    const senderEls = visibleSenderEls.length > 0 ? visibleSenderEls : allSenderEls;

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
    const bogEls = Array.from(row.querySelectorAll('span.bog'));
    const visibleBog = bogEls.find((el) => isElementVisible(el, win));
    const subjectEl =
      visibleBog ||
      bogEls[0] ||
      row.querySelector('span.bqe') ||
      row.querySelector('[data-legacy-thread-id]') ||
      row.querySelector('[data-thread-id]');
    const subject = subjectEl ? (subjectEl.textContent || '').replace(/\s+/g, ' ').trim() : '';

    // Date extraction (for fallback thread fingerprint)
    const dateEl = row.querySelector('td.xW span[title], td.xW');
    const dateText = dateEl
      ? (dateEl.getAttribute('title') || dateEl.textContent || '').replace(/\s+/g, ' ').trim()
      : '';

    // Stable Gmail thread ID extraction
    const legacyIdEl = row.querySelector('[data-legacy-thread-id]');
    const threadIdEl = row.querySelector('[data-thread-id]');
    const threadId =
      (legacyIdEl && legacyIdEl.getAttribute('data-legacy-thread-id')) ||
      (threadIdEl && threadIdEl.getAttribute('data-thread-id')) ||
      `fp:${senders.map((s) => s.email).sort().join(',')}|${subject}|${dateText}`;

    const isUnread =
      (row.classList && typeof row.classList.contains === 'function' && row.classList.contains('zE')) ||
      row.getAttribute('aria-unread') === 'true';

    return {
      threadId,
      senders,
      subject,
      dateText,
      isUnread,
    };
  }

  function extractPageRangeInfo(doc, win) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return null;
    const counters = Array.from(doc.querySelectorAll('.Dj')).filter((el) =>
      isElementVisible(el, win)
    );
    const target = counters[0];
    if (!target) return null;

    const text = (target.textContent || '').replace(/\s+/g, ' ').trim();
    const nums = (text.match(/\d[\d,.\u00a0 ]*/g) || [])
      .map((n) => parseInt(n.replace(/[^\d]/g, ''), 10))
      .filter((n) => !Number.isNaN(n));

    return {
      text,
      start: nums.length >= 1 ? nums[0] : null,
      end: nums.length >= 2 ? nums[1] : null,
      total: nums.length >= 3 ? nums[2] : null,
    };
  }

  function isButtonDisabled(btn) {
    if (!btn) return true;
    if (btn.disabled === true) return true;
    if (btn.getAttribute('aria-disabled') === 'true') return true;
    if (btn.classList && typeof btn.classList.contains === 'function' && btn.classList.contains('T-I-JE')) {
      return true;
    }
    return false;
  }

  function findOlderButton(doc, win) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return null;

    // Strategy 1: English / localized ARIA or tooltip selectors on visible toolbar buttons
    const directCandidates = Array.from(
      doc.querySelectorAll(
        '[role="button"][aria-label="Older"], [role="button"][data-tooltip="Older"], button[aria-label="Older"]'
      )
    ).filter((el) => isElementVisible(el, win));

    if (directCandidates.length > 0) {
      const btn = directCandidates[0];
      return { button: btn, disabled: isButtonDisabled(btn) };
    }

    // Strategy 2: Locale-agnostic — locate the visible `.Dj` range counter and take the 2nd
    // sibling pagination button (Newer = 1st, Older = 2nd) in its parent toolbar cluster.
    const counters = Array.from(doc.querySelectorAll('.Dj')).filter((el) =>
      isElementVisible(el, win)
    );
    for (const counter of counters) {
      let parent = counter.parentElement;
      for (let depth = 0; depth < 4 && parent; depth++) {
        const navBtns = Array.from(parent.querySelectorAll('[role="button"], button')).filter(
          (b) =>
            isElementVisible(b, win) &&
            b !== counter &&
            !b.contains(counter) &&
            !counter.contains(b)
        );
        if (navBtns.length >= 2) {
          // Gmail orders pagination arrows as [Newer, Older] (or reversed in RTL)
          const isRtl =
            doc.documentElement &&
            (doc.documentElement.getAttribute('dir') === 'rtl' ||
              (win && win.getComputedStyle && win.getComputedStyle(doc.documentElement).direction === 'rtl'));
          const olderBtn = isRtl ? navBtns[0] : navBtns[1];
          return { button: olderBtn, disabled: isButtonDisabled(olderBtn) };
        }
        parent = parent.parentElement;
      }
    }

    return null;
  }

  function isGmailLoading(doc, win) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return false;
    const indicators = Array.from(doc.querySelectorAll('.v1, [role="alert"]'));
    for (const el of indicators) {
      if (!isElementVisible(el, win)) continue;
      const text = (el.textContent || '').trim().toLowerCase();
      if (text.includes('loading')) return true;
    }
    return false;
  }

  function clickClosureButton(btn, win) {
    if (!btn) return;
    const EventCtor = (win && win.MouseEvent) || (typeof MouseEvent !== 'undefined' ? MouseEvent : null);
    if (EventCtor && typeof btn.dispatchEvent === 'function') {
      const evtOpts = { bubbles: true, cancelable: true, view: win || undefined };
      btn.dispatchEvent(new EventCtor('mousedown', evtOpts));
      btn.dispatchEvent(new EventCtor('mouseup', evtOpts));
      btn.dispatchEvent(new EventCtor('click', evtOpts));
    } else if (typeof btn.click === 'function') {
      btn.click();
    }
  }

  // ---------------------------------------------------------------------------
  // Export & Browser UI (100% Trusted-Types safe — zero innerHTML)
  // ---------------------------------------------------------------------------

  const coreApi = {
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
    formatSendersCsv,
    formatDomainsCsv,
    formatSubjectsCsv,
    formatTsv,
    escapeHtml,
    buildStandaloneHtmlReport,
    aggregateResults,
    isElementVisible,
    findActiveMainContainer,
    getVisibleThreadRows,
    extractThreadFromRow,
    extractPageRangeInfo,
    isButtonDisabled,
    findOlderButton,
    isGmailLoading,
    clickClosureButton,
    clampPanelSize,
  };

  // Support Node.js test imports without launching browser UI
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = coreApi;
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
  const existingController = win.__gmailTopN || win.__gmailTopSenders;
  if (existingController && typeof existingController.show === 'function') {
    existingController.show();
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
      for (const child of children) {
        if (child === null || child === undefined) continue;
        node.appendChild(typeof child === 'string' ? doc.createTextNode(child) : child);
      }
    }
    return node;
  }

  function clearNode(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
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
      if (a.parentNode) a.parentNode.removeChild(a);
      URL.revokeObjectURL(url);
    }, 1000);
  }

  async function copyToClipboard(text) {
    if (win.navigator && win.navigator.clipboard && win.navigator.clipboard.writeText) {
      await win.navigator.clipboard.writeText(text);
      return true;
    }
    const ta = el('textarea', {
      style: { position: 'fixed', left: '-9999px', top: '0' },
    });
    ta.value = text;
    doc.body.appendChild(ta);
    ta.select();
    const ok = doc.execCommand('copy');
    doc.body.removeChild(ta);
    return ok;
  }

  // ---------------------------------------------------------------------------
  // Application State
  // ---------------------------------------------------------------------------

  const state = {
    scanning: false,
    paused: false,
    stopped: false,
    minimized: false,
    activeTab: 'senders', // 'senders' | 'domains' | 'subjects'
    topN: 10,
    maxPages: 0, // 0 = unlimited
    delayMs: 0,
    filterText: '',
    pagesScanned: 0,
    startedAt: 0,
    finishedAt: 0,
    statusMessage: 'Ready. Go to Unread Inbox or scan your current Gmail view.',
    currentViewQuery: parseQueryFromHash(win.location.hash).baseQuery,
    scannedBaseQuery: parseQueryFromHash(win.location.hash).baseQuery,
    originAndPath: win.location.origin + win.location.pathname,
    ownEmail: detectOwnEmail(doc),
    threads: new Map(),
    doneKeys: new Set(),
    summary: null,
  };

  function recomputeSummary() {
    state.summary = aggregateResults(state.threads, {
      baseQuery: state.scannedBaseQuery,
      originAndPath: state.originAndPath,
      pagesScanned: state.pagesScanned,
    });
    return state.summary;
  }

  // ---------------------------------------------------------------------------
  // Build Floating UI Panel
  // ---------------------------------------------------------------------------

  const initialSize = clampPanelSize(
    DEFAULT_PANEL_WIDTH,
    DEFAULT_PANEL_HEIGHT,
    win.innerWidth,
    win.innerHeight
  );

  const panel = el('div', {
    id: PANEL_ID,
    style: {
      position: 'fixed',
      right: '20px',
      bottom: '20px',
      width: `${initialSize.width}px`,
      height: `${initialSize.height}px`,
      minWidth: `${MIN_PANEL_WIDTH}px`,
      minHeight: `${MIN_PANEL_HEIGHT}px`,
      maxWidth: `calc(100vw - ${VIEWPORT_MARGIN}px)`,
      maxHeight: `calc(100vh - ${VIEWPORT_MARGIN}px)`,
      display: 'flex',
      flexDirection: 'column',
      background: '#ffffff',
      color: '#1f2937',
      border: '1px solid #d1d5db',
      borderRadius: '12px',
      boxShadow: '0 12px 32px rgba(0, 0, 0, 0.22)',
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      fontSize: '13px',
      zIndex: '2147483640',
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

  function attachResizeHandle(handleEl, axes, cursor) {
    const idleBg = handleEl.style.background || 'transparent';
    const hoverBg = axes === 'both' ? 'rgba(255, 255, 255, 0.22)' : 'rgba(26, 115, 232, 0.22)';

    handleEl.addEventListener('mouseenter', () => {
      handleEl.style.background = hoverBg;
    });
    handleEl.addEventListener('mouseleave', () => {
      handleEl.style.background = idleBg;
    });
    handleEl.addEventListener('dblclick', (e) => {
      e.preventDefault();
      applyPanelSize(DEFAULT_PANEL_WIDTH, DEFAULT_PANEL_HEIGHT);
    });

    handleEl.addEventListener('mousedown', (e) => {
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
      doc.body.style.cursor = cursor;

      function onMouseMove(moveEvent) {
        const nextW =
          axes === 'x' || axes === 'both'
            ? startWidth + (startX - moveEvent.clientX)
            : startWidth;
        const nextH =
          axes === 'y' || axes === 'both'
            ? startHeight + (startY - moveEvent.clientY)
            : startHeight;
        applyPanelSize(nextW, nextH);
      }

      function onMouseUp() {
        doc.body.style.userSelect = prevUserSelect;
        doc.body.style.cursor = prevCursor;
        handleEl.style.background = idleBg;
        win.removeEventListener('mousemove', onMouseMove);
        win.removeEventListener('mouseup', onMouseUp);
        win.removeEventListener('blur', onMouseUp);
      }

      win.addEventListener('mousemove', onMouseMove);
      win.addEventListener('mouseup', onMouseUp);
      win.addEventListener('blur', onMouseUp);
    });
  }

  const resizeLeftHandle = el('div', {
    title: 'Drag to resize width (double-click to reset)',
    style: {
      position: 'absolute',
      left: '0',
      top: '16px',
      bottom: '0',
      width: '7px',
      cursor: 'ew-resize',
      zIndex: '5',
      background: 'transparent',
    },
  });

  const resizeTopHandle = el('div', {
    title: 'Drag to resize height (double-click to reset)',
    style: {
      position: 'absolute',
      top: '0',
      left: '16px',
      right: '0',
      height: '7px',
      cursor: 'ns-resize',
      zIndex: '5',
      background: 'transparent',
    },
  });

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
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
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

  attachResizeHandle(resizeLeftHandle, 'x', 'ew-resize');
  attachResizeHandle(resizeTopHandle, 'y', 'ns-resize');
  attachResizeHandle(resizeCornerHandle, 'both', 'nwse-resize');

  const pill = el('button', {
    id: PILL_ID,
    type: 'button',
    style: {
      position: 'fixed',
      right: '20px',
      bottom: '20px',
      padding: '10px 16px',
      background: '#1a73e8',
      color: '#ffffff',
      border: 'none',
      borderRadius: '999px',
      boxShadow: '0 6px 18px rgba(26, 115, 232, 0.4)',
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      fontSize: '13px',
      fontWeight: '600',
      cursor: 'pointer',
      zIndex: '2147483640',
      display: 'none',
    },
    text: 'Gmail Top N',
    onClick: () => setMinimized(false),
  });

  function setMinimized(flag) {
    state.minimized = flag;
    panel.style.display = flag ? 'none' : 'flex';
    pill.style.display = flag ? 'block' : 'none';
    const count = state.threads.size;
    pill.textContent =
      count > 0
        ? `Gmail Top N (${count.toLocaleString()} threads)`
        : 'Gmail Top N';
  }

  function makeBtn(label, opts, onClick) {
    const o = opts || {};
    const bg = o.primary ? '#1a73e8' : o.danger ? '#dc2626' : o.subtle ? '#f3f4f6' : '#ffffff';
    const fg = o.primary || o.danger ? '#ffffff' : '#1f2937';
    const border = o.primary || o.danger ? 'none' : '1px solid #d1d5db';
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
    style: { fontWeight: '700', fontSize: '14px', color: '#ffffff' },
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
      color: '#ffffff',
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
      color: '#ffffff',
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
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: '10px 14px 10px 22px',
        background: '#1a73e8',
        color: '#ffffff',
        gap: '8px',
        flexShrink: '0',
      },
    },
    [
      el('div', {}, [headerTitle, headerSubtitle]),
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } }, [
        minimizeBtn,
        closeBtn,
      ]),
    ]
  );

  // Banner showing active view & quick return to default Unread Inbox
  const viewBannerText = el('span', {
    style: {
      fontSize: '12px',
      color: '#1e3a8a',
      flex: '1',
      minWidth: '0',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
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
        display: 'flex',
        alignItems: 'center',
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

  // Controls row
  const topNInput = el('input', {
    type: 'number',
    min: '1',
    max: '1000',
    value: String(state.topN),
    style: {
      width: '56px',
      padding: '3px 6px',
      border: '1px solid #d1d5db',
      borderRadius: '5px',
      fontSize: '12px',
    },
    onChange: (e) => {
      const val = parseInt(e.target.value, 10);
      state.topN = Number.isFinite(val) && val > 0 ? val : 10;
      renderResults();
    },
  });

  const maxPagesInput = el('input', {
    type: 'number',
    min: '0',
    max: '5000',
    value: String(state.maxPages),
    title: '0 = scan all pages until the end',
    style: {
      width: '56px',
      padding: '3px 6px',
      border: '1px solid #d1d5db',
      borderRadius: '5px',
      fontSize: '12px',
    },
    onChange: (e) => {
      const val = parseInt(e.target.value, 10);
      state.maxPages = Number.isFinite(val) && val >= 0 ? val : 0;
    },
  });

  const delayInput = el('input', {
    type: 'number',
    min: '0',
    max: '5000',
    step: '50',
    value: String(state.delayMs),
    title: 'Pause (ms) after each page finishes loading',
    style: {
      width: '58px',
      padding: '3px 6px',
      border: '1px solid #d1d5db',
      borderRadius: '5px',
      fontSize: '12px',
    },
    onChange: (e) => {
      const val = parseInt(e.target.value, 10);
      state.delayMs = Number.isFinite(val) && val >= 0 ? val : 0;
    },
  });

  const startBtn = makeBtn('Start Scan', { primary: true }, () => startScan());
  const pauseBtn = makeBtn('Pause', { subtle: true }, () => togglePause());
  const stopBtn = makeBtn('Stop', { danger: true }, () => stopScan());
  pauseBtn.style.display = 'none';
  stopBtn.style.display = 'none';

  const controlsBar = el(
    'div',
    {
      style: {
        padding: '10px 14px',
        borderBottom: '1px solid #e5e7eb',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        background: '#f9fafb',
        flexShrink: '0',
      },
    },
    [
      el(
        'div',
        { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
        [
          el('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', fontSize: '12px', color: '#374151' } }, [
            el('label', { style: { display: 'flex', alignItems: 'center', gap: '4px' } }, ['Top N:', topNInput]),
            el('label', { style: { display: 'flex', alignItems: 'center', gap: '4px' } }, ['Max pages (0=all):', maxPagesInput]),
            el('label', { style: { display: 'flex', alignItems: 'center', gap: '4px' } }, ['Delay ms:', delayInput]),
          ]),
          el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } }, [
            startBtn,
            pauseBtn,
            stopBtn,
          ]),
        ]
      ),
    ]
  );

  // Status bar
  const statusLine = el('div', {
    style: { fontSize: '12px', color: '#374151', fontWeight: '500' },
  });
  const metricsLine = el('div', {
    style: { fontSize: '11.5px', color: '#6b7280', marginTop: '2px' },
  });
  const statusBar = el(
    'div',
    {
      style: {
        padding: '8px 14px',
        borderBottom: '1px solid #e5e7eb',
        background: '#ffffff',
        flexShrink: '0',
      },
    },
    [statusLine, metricsLine]
  );

  // Tabs & Search Filter
  const sendersTabBtn = makeBtn('Top Senders', { compact: true }, () => {
    state.activeTab = 'senders';
    renderResults();
  });
  const domainsTabBtn = makeBtn('Top Domains', { compact: true }, () => {
    state.activeTab = 'domains';
    renderResults();
  });
  const subjectsTabBtn = makeBtn('Top Subjects', { compact: true }, () => {
    state.activeTab = 'subjects';
    renderResults();
  });
  const filterInput = el('input', {
    type: 'search',
    placeholder: 'Filter senders, domains, or subjects…',
    style: {
      flex: '1',
      minWidth: '120px',
      padding: '4px 8px',
      border: '1px solid #d1d5db',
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
    {
      style: {
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: '6px',
        padding: '8px 14px',
        borderBottom: '1px solid #e5e7eb',
        background: '#f9fafb',
        flexShrink: '0',
      },
    },
    [sendersTabBtn, domainsTabBtn, subjectsTabBtn, filterInput]
  );

  // Results container
  const resultsContainer = el('div', {
    style: {
      flex: '1 1 auto',
      overflowY: 'auto',
      padding: '6px 14px',
      minHeight: '80px',
      background: '#ffffff',
    },
  });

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

  function ensureSummary() {
    if (!state.summary || state.threads.size === 0) {
      showFeedback('Scan first');
      return null;
    }
    return recomputeSummary();
  }

  const footer = el(
    'div',
    {
      style: {
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: '6px',
        padding: '9px 14px',
        borderTop: '1px solid #e5e7eb',
        background: '#f9fafb',
        flexShrink: '0',
      },
    },
    [
      makeBtn('CSV', { compact: true, title: 'Download Top Senders CSV' }, () => {
        const s = ensureSummary();
        if (!s) return;
        const stamp = new Date().toISOString().slice(0, 10);
        triggerDownload(`gmail-topn-${stamp}.csv`, formatSendersCsv(s.senders), 'text/csv;charset=utf-8');
        showFeedback('Saved CSV');
      }),
      makeBtn('Domains CSV', { compact: true, title: 'Download Top Domains CSV' }, () => {
        const s = ensureSummary();
        if (!s) return;
        const stamp = new Date().toISOString().slice(0, 10);
        triggerDownload(`gmail-topn-domains-${stamp}.csv`, formatDomainsCsv(s.domains), 'text/csv;charset=utf-8');
        showFeedback('Saved Domains CSV');
      }),
      makeBtn('Subjects CSV', { compact: true, title: 'Download Top Subjects CSV' }, () => {
        const s = ensureSummary();
        if (!s) return;
        const stamp = new Date().toISOString().slice(0, 10);
        triggerDownload(`gmail-topn-subjects-${stamp}.csv`, formatSubjectsCsv(s.subjects), 'text/csv;charset=utf-8');
        showFeedback('Saved Subjects CSV');
      }),
      makeBtn('HTML Report', { compact: true, title: 'Download offline interactive HTML checklist' }, () => {
        const s = ensureSummary();
        if (!s) return;
        const stamp = new Date().toISOString().slice(0, 10);
        triggerDownload(
          `gmail-topn-report-${stamp}.html`,
          buildStandaloneHtmlReport(s, state.topN),
          'text/html;charset=utf-8'
        );
        showFeedback('Saved HTML');
      }),
      makeBtn('Copy TSV', { compact: true, title: 'Copy current tab as TSV for Google Sheets / Excel' }, async () => {
        const s = ensureSummary();
        if (!s) return;
        const rows =
          state.activeTab === 'domains'
            ? s.domains.slice(0, state.topN)
            : state.activeTab === 'subjects'
              ? s.subjects.slice(0, state.topN)
              : s.senders.slice(0, state.topN);
        const ok = await copyToClipboard(formatTsv(rows, state.activeTab));
        showFeedback(ok ? 'Copied TSV!' : 'Copy failed');
      }),
      makeBtn('JSON', { compact: true, title: 'Download complete JSON data' }, () => {
        const s = ensureSummary();
        if (!s) return;
        const stamp = new Date().toISOString().slice(0, 10);
        triggerDownload(`gmail-topn-${stamp}.json`, JSON.stringify(s, null, 2), 'application/json');
        showFeedback('Saved JSON');
      }),
      makeBtn('Console Table', { compact: true, title: 'Print Top N table in DevTools Console' }, () => {
        const s = ensureSummary();
        if (!s) return;
        const rows =
          state.activeTab === 'domains'
            ? s.domains.slice(0, state.topN).map((d) => ({
                Rank: d.rank,
                Domain: d.domain,
                Threads: d.threadCount,
                Pct: d.pct.toFixed(1) + '%',
                UniqueSenders: d.uniqueSenderCount,
                Query: d.query,
              }))
            : state.activeTab === 'subjects'
              ? s.subjects.slice(0, state.topN).map((subj) => ({
                  Rank: subj.rank,
                  Subject: subj.subject,
                  Threads: subj.threadCount,
                  Pct: subj.pct.toFixed(1) + '%',
                  UniqueSenders: subj.uniqueSenderCount,
                  Query: subj.query,
                }))
              : s.senders.slice(0, state.topN).map((x) => ({
                  Rank: x.rank,
                  Email: x.email,
                  Name: x.name,
                  Threads: x.threadCount,
                  Pct: x.pct.toFixed(1) + '%',
                  Query: x.query,
                }));
        console.table(rows);
        showFeedback('Logged to Console');
      }),
      exportFeedback,
    ]
  );

  panel.appendChild(resizeLeftHandle);
  panel.appendChild(resizeTopHandle);
  panel.appendChild(resizeCornerHandle);
  panel.appendChild(header);
  panel.appendChild(viewBanner);
  panel.appendChild(controlsBar);
  panel.appendChild(statusBar);
  panel.appendChild(tabsBar);
  panel.appendChild(resultsContainer);
  panel.appendChild(footer);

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
    state.currentViewQuery = info.baseQuery;
    if (!state.scanning && state.threads.size === 0) {
      state.scannedBaseQuery = info.baseQuery;
      state.originAndPath = win.location.origin + win.location.pathname;
    }
    if (info.isDefaultView) {
      viewBannerText.textContent = `Active view: ${info.baseQuery}`;
      viewBannerText.title = viewBannerText.textContent;
      goUnreadBtn.style.display = 'none';
    } else {
      viewBannerText.textContent = `Current view: ${info.baseQuery}`;
      viewBannerText.title = viewBannerText.textContent;
      goUnreadBtn.style.display = 'inline-block';
    }
    renderStatus();
  }

  function renderStatus() {
    statusLine.textContent = state.statusMessage;
    const endTs = state.scanning ? Date.now() : state.finishedAt || Date.now();
    const elapsedSec = state.startedAt ? Math.max(0, Math.round((endTs - state.startedAt) / 1000)) : 0;
    const parts = [
      `Pages: ${state.pagesScanned}`,
      `Unique threads: ${state.threads.size.toLocaleString()}`,
    ];
    if (state.summary) {
      parts.push(`Senders: ${state.summary.senders.length.toLocaleString()}`);
      parts.push(`Domains: ${state.summary.domains.length.toLocaleString()}`);
      parts.push(`Subjects: ${state.summary.subjects.length.toLocaleString()}`);
    }
    if (state.scanning || state.pagesScanned === 0) {
      const range = extractPageRangeInfo(doc, win);
      if (range && range.text) {
        parts.push(`Gmail view: ${range.text}`);
      }
    }
    if (state.startedAt) {
      parts.push(`Elapsed: ${elapsedSec}s`);
    }
    metricsLine.textContent = parts.join('  ·  ');

    startBtn.style.display = state.scanning ? 'none' : 'inline-block';
    pauseBtn.style.display = state.scanning ? 'inline-block' : 'none';
    stopBtn.style.display = state.scanning ? 'inline-block' : 'none';
    pauseBtn.textContent = state.paused ? 'Resume' : 'Pause';

    if (state.minimized) {
      pill.textContent = state.scanning
        ? `Scanning… (${state.threads.size.toLocaleString()} threads)`
        : `Gmail Top N (${state.threads.size.toLocaleString()} threads)`;
    }
  }

  function styleTabButton(btn, active) {
    btn.style.background = active ? '#1a73e8' : '#ffffff';
    btn.style.color = active ? '#ffffff' : '#374151';
    btn.style.border = active ? '1px solid #1a73e8' : '1px solid #d1d5db';
  }

  function renderResults() {
    styleTabButton(sendersTabBtn, state.activeTab === 'senders');
    styleTabButton(domainsTabBtn, state.activeTab === 'domains');
    styleTabButton(subjectsTabBtn, state.activeTab === 'subjects');

    clearNode(resultsContainer);

    if (state.threads.size === 0) {
      resultsContainer.appendChild(
        el('div', {
          text: 'No threads scanned yet. Tip: Set Gmail Settings → Maximum page size to 100 conversations per page for 2× faster scanning.',
          style: { color: '#6b7280', padding: '18px 4px', lineHeight: '1.5', fontSize: '12.5px' },
        })
      );
      return;
    }

    const summary = recomputeSummary();
    const list =
      state.activeTab === 'domains'
        ? summary.domains
        : state.activeTab === 'subjects'
          ? summary.subjects
          : summary.senders;
    const filtered = state.filterText
      ? list.filter((item) => {
          if (state.activeTab === 'domains') {
            return (
              item.domain.includes(state.filterText) ||
              item.topSenders.some((s) => s.includes(state.filterText))
            );
          }
          if (state.activeTab === 'subjects') {
            return (
              item.subject.toLowerCase().includes(state.filterText) ||
              item.topSenders.some((s) => s.includes(state.filterText))
            );
          }
          return (
            item.email.includes(state.filterText) ||
            (item.name && item.name.toLowerCase().includes(state.filterText)) ||
            item.domain.includes(state.filterText)
          );
        })
      : list;

    const visibleItems = filtered.slice(0, state.topN);
    const maxCount = visibleItems.length > 0 ? visibleItems[0].threadCount : 1;

    if (visibleItems.length === 0) {
      resultsContainer.appendChild(
        el('div', {
          text: 'No results match your filter.',
          style: { color: '#6b7280', padding: '18px 4px' },
        })
      );
      return;
    }

    for (const item of visibleItems) {
      const itemId =
        state.activeTab === 'domains'
          ? item.domain
          : state.activeTab === 'subjects'
            ? item.normalizedKey
            : item.email;
      const key = `${state.activeTab}:${itemId}`;
      const isDone = state.doneKeys.has(key);
      const barWidth = Math.max(4, Math.round((item.threadCount / maxCount) * 100));

      const checkbox = el('input', {
        type: 'checkbox',
        title: 'Mark item as reviewed/cleaned in this session',
        style: { marginTop: '3px', cursor: 'pointer' },
        onChange: (e) => {
          if (e.target.checked) state.doneKeys.add(key);
          else state.doneKeys.delete(key);
          renderResults();
        },
      });
      checkbox.checked = isDone;

      const primaryText =
        state.activeTab === 'domains'
          ? item.domain
          : state.activeTab === 'subjects'
            ? item.subject
            : item.name
              ? `${item.name}`
              : item.email;

      const secondaryText =
        state.activeTab === 'domains'
          ? `${item.uniqueSenderCount} address(es): ${item.topSenders.slice(0, 2).join(', ')}${item.uniqueSenderCount > 2 ? '…' : ''}`
          : state.activeTab === 'subjects'
            ? `${item.uniqueSenderCount} sender(s): ${item.topSenders.slice(0, 2).join(', ')}${item.uniqueSenderCount > 2 ? '…' : ''}`
            : item.name
              ? item.email
              : item.domain;

      const openBtn = makeBtn(
        'Open',
        { compact: true, title: `Open Gmail search: ${item.query} (Cmd/Ctrl+click for new tab)` },
        (e) => {
          if (e.metaKey || e.ctrlKey) {
            win.open(item.url, '_blank', 'noopener');
          } else {
            win.location.hash = buildGmailSearchHash(item.query);
          }
          const openedLabel =
            state.activeTab === 'domains'
              ? '@' + item.domain
              : state.activeTab === 'subjects'
                ? item.subject.slice(0, 32)
                : item.email;
          showFeedback(`Opened ${openedLabel}`);
        }
      );

      const rowEl = el(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'flex-start',
            gap: '8px',
            padding: '7px 4px',
            borderBottom: '1px solid #f3f4f6',
            opacity: isDone ? '0.45' : '1',
          },
        },
        [
          checkbox,
          el('div', {
            text: `#${item.rank}`,
            style: { width: '28px', color: '#6b7280', fontSize: '11.5px', paddingTop: '2px', flexShrink: '0' },
          }),
          el('div', { style: { flex: '1', minWidth: '0' } }, [
            el('div', {
              text: primaryText,
              title: primaryText,
              style: {
                fontWeight: '600',
                fontSize: '12.5px',
                color: '#111827',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                textDecoration: isDone ? 'line-through' : 'none',
              },
            }),
            el('div', {
              text: secondaryText,
              title: secondaryText,
              style: {
                fontSize: '11px',
                color: '#6b7280',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              },
            }),
            el(
              'div',
              {
                style: {
                  height: '4px',
                  background: '#e5e7eb',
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
                    background: '#1a73e8',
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
                style: { fontWeight: '700', fontSize: '13px', color: '#111827' },
              }),
              el('div', {
                text: `${item.pct.toFixed(1)}%`,
                style: { fontSize: '11px', color: '#6b7280' },
              }),
            ]
          ),
          openBtn,
        ]
      );

      resultsContainer.appendChild(rowEl);
    }
  }

  // ---------------------------------------------------------------------------
  // Scanner Loop
  // ---------------------------------------------------------------------------

  function scanCurrentPage() {
    const rows = getVisibleThreadRows(doc, win);
    const ids = [];
    let newlyAdded = 0;

    for (const row of rows) {
      const parsed = extractThreadFromRow(row, state.ownEmail, win);
      if (!parsed) continue;
      ids.push(parsed.threadId);
      if (!state.threads.has(parsed.threadId)) {
        state.threads.set(parsed.threadId, parsed);
        newlyAdded += 1;
      }
    }

    return {
      rowCount: rows.length,
      newlyAdded,
      fingerprint: ids.join('|'),
    };
  }

  async function waitForPageChange(prevFingerprint, prevRangeText, olderBtn) {
    const start = Date.now();
    const maxWaitMs = 15000;
    let retriedClick = false;

    while (Date.now() - start < maxWaitMs) {
      if (state.stopped) return { changed: false, reason: 'stopped' };

      await sleep(180);

      if (isGmailLoading(doc, win)) {
        continue;
      }

      const rows = getVisibleThreadRows(doc, win);
      if (rows.length > 0) {
        const currentIds = [];
        for (const r of rows) {
          const parsed = extractThreadFromRow(r, state.ownEmail, win);
          if (parsed) currentIds.push(parsed.threadId);
        }
        const currentFp = currentIds.join('|');
        const currentRange = extractPageRangeInfo(doc, win);
        const currentRangeText = currentRange ? currentRange.text : '';

        if (
          currentFp &&
          (currentFp !== prevFingerprint || (prevRangeText && currentRangeText && currentRangeText !== prevRangeText))
        ) {
          return { changed: true, reason: 'ok' };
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

    return { changed: false, reason: 'timeout' };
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
    state.currentViewQuery = viewInfo.baseQuery;
    state.scannedBaseQuery = viewInfo.baseQuery;
    state.originAndPath = win.location.origin + win.location.pathname;
    state.ownEmail = detectOwnEmail(doc);
    state.threads.clear();
    state.doneKeys.clear();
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

        const rangeBefore = extractPageRangeInfo(doc, win);
        const pageResult = scanCurrentPage();

        if (pageResult.rowCount === 0 && state.pagesScanned === 0) {
          state.statusMessage =
            'No email rows detected on this page. Make sure you are on a Gmail message list (e.g. in:inbox is:unread).';
          break;
        }

        state.pagesScanned += 1;
        recomputeSummary();
        state.statusMessage = `Scanning page ${state.pagesScanned} (${state.threads.size.toLocaleString()} unique threads)…`;
        renderStatus();
        renderResults();

        if (state.maxPages > 0 && state.pagesScanned >= state.maxPages) {
          state.statusMessage = `Reached max pages cap (${state.maxPages}). Showing top results from ${state.threads.size.toLocaleString()} threads.`;
          break;
        }

        const older = findOlderButton(doc, win);
        if (!older || older.disabled) {
          state.statusMessage = `Scan complete! Analyzed ${state.threads.size.toLocaleString()} unique threads across ${state.pagesScanned} page(s).`;
          break;
        }

        clickClosureButton(older.button, win);

        const waitRes = await waitForPageChange(
          pageResult.fingerprint,
          rangeBefore ? rangeBefore.text : '',
          older.button
        );

        if (waitRes.reason === 'stopped') {
          state.statusMessage = `Scan stopped early. Showing results from ${state.threads.size.toLocaleString()} threads across ${state.pagesScanned} page(s).`;
          break;
        }
        if (!waitRes.changed) {
          state.statusMessage = `Stopped waiting for next page (reached end or Gmail stalled). Kept all ${state.threads.size.toLocaleString()} scanned threads.`;
          break;
        }

        if (state.delayMs > 0) {
          await sleep(state.delayMs);
        }
      }
    } catch (err) {
      console.error('[Gmail Top N] Scan error:', err);
      state.statusMessage = `Error during scan: ${err && err.message ? err.message : String(err)} (kept ${state.threads.size} threads).`;
    } finally {
      state.scanning = false;
      state.paused = false;
      state.finishedAt = Date.now();
      if (state.stopped && !state.statusMessage.includes('stopped')) {
        state.statusMessage = `Scan stopped. Showing top results from ${state.threads.size.toLocaleString()} threads.`;
      }
      recomputeSummary();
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

  win.addEventListener('hashchange', () => {
    refreshViewContext();
  });

  refreshViewContext();
  renderResults();

  // Expose convenient console handle (keep __gmailTopSenders alias for compatibility)
  const controller = {
    version: '1.1.0',
    show: () => {
      panel.style.display = 'flex';
      pill.style.display = 'none';
      state.minimized = false;
      refreshViewContext();
    },
    minimize: () => setMinimized(true),
    setSize: (w, h) => applyPanelSize(w, h),
    start: () => startScan(),
    pause: () => togglePause(),
    stop: () => stopScan(),
    getSummary: () => recomputeSummary(),
    getTopSenders: (n) => recomputeSummary().senders.slice(0, n || state.topN),
    getTopDomains: (n) => recomputeSummary().domains.slice(0, n || state.topN),
    getTopSubjects: (n) => recomputeSummary().subjects.slice(0, n || state.topN),
    core: coreApi,
  };
  win.__gmailTopN = controller;
  win.__gmailTopSenders = controller;

  console.info(
    '%c[Gmail Top N] Loaded!%c Use the floating panel in the bottom-right corner (or window.__gmailTopN in Console).',
    'color:#1a73e8;font-weight:bold;',
    'color:inherit;'
  );
})(typeof window !== 'undefined' ? window : globalThis);
