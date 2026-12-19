'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const gts = require('../gmail-topn.js');

describe('Aggregation, deduplication & exports', () => {
  it('ranks top senders, domains, and normalized subjects with dominant casing', () => {
    const threads = new Map([
      [
        't1',
        {
          threadId: 't1',
          subject: 'Order confirmed',
          senders: [{ email: 'orders@shop.com', name: 'Shop' }],
        },
      ],
      [
        't2',
        {
          threadId: 't2',
          subject: 'Re: Fwd: Order confirmed',
          senders: [
            { email: 'orders@shop.com', name: 'Shop' },
            { email: 'shipping@shop.com', name: 'Shop Logistics' },
          ],
        },
      ],
      [
        't3',
        {
          threadId: 't3',
          subject: 'ORDER CONFIRMED',
          senders: [{ email: 'support@shop.com', name: 'Shop Support' }],
        },
      ],
      [
        't4',
        {
          threadId: 't4',
          subject: 'Weekly digest',
          senders: [{ email: 'digest@news.io', name: 'News' }],
        },
      ],
      [
        't5',
        {
          threadId: 't5',
          subject: '',
          senders: [{ email: 'anon@example.com', name: '' }],
        },
      ],
    ]);

    const summary = gts.aggregateResults(threads, {
      baseQuery: 'in:inbox is:unread',
      originAndPath: 'https://mail.google.com/mail/u/0/',
      pagesScanned: 1,
      generatedAt: '2026-12-17T18:00:00.000Z',
    });

    assert.equal(summary.totalThreads, 5);
    assert.equal(summary.senders[0].email, 'orders@shop.com');
    assert.equal(summary.senders[0].threadCount, 2);

    // shop.com appears in t1, t2, t3 -> 3 unique threads (t2 has 2 shop.com senders, counted once)
    assert.equal(summary.domains[0].domain, 'shop.com');
    assert.equal(summary.domains[0].threadCount, 3);
    assert.equal(summary.domains[0].uniqueSenderCount, 3);

    // Subjects: t1 ("Order confirmed"), t2 ("Re: Fwd: Order confirmed"), t3 ("ORDER CONFIRMED") -> 3 threads
    assert.equal(summary.subjects.length, 3);
    assert.equal(summary.subjects[0].subject, 'Order confirmed');
    assert.equal(summary.subjects[0].threadCount, 3);
    assert.equal(summary.subjects[0].uniqueSenderCount, 3);
    assert.equal(summary.subjects[0].query, 'in:inbox is:unread subject:"Order confirmed"');
    assert.equal(
      summary.subjects[0].url,
      'https://mail.google.com/mail/u/0/#search/in%3Ainbox+is%3Aunread+subject%3A%22Order+confirmed%22'
    );

    const emptySubj = summary.subjects.find((s) => s.isEmpty);
    assert.ok(emptySubj);
    assert.equal(emptySubj.subject, '(no subject)');
    assert.equal(emptySubj.query, 'in:inbox is:unread');
  });

  it('escapes CSV cells, TSV cells, and HTML entities safely and neutralizes formula injection', () => {
    assert.equal(gts.escapeCsvCell('Hello, "World"'), '"Hello, ""World"""');
    assert.equal(gts.escapeCsvCell('=HYPERLINK("http://evil")'), '"\'=HYPERLINK(""http://evil"")"');
    assert.equal(gts.escapeCsvCell('+123'), "'+123");
    assert.equal(
      gts.escapeHtml(`<a href="x">'&'</a>`),
      '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;'
    );
    assert.equal(gts.escapeHtml(null), '');

    const formulaTsv = gts.formatTsv(
      [
        {
          rank: 1,
          subject: '=SUM(A1:A2)',
          threadCount: 1,
          pct: 100,
          uniqueSenderCount: 1,
          topSenders: ['+evil@example.com'],
          query: 'in:inbox is:unread',
          url: 'https://mail.google.com/mail/u/0/#search/in%3Ainbox',
        },
      ],
      'subjects'
    );
    assert.ok(formulaTsv.includes("\t'=SUM(A1:A2)\t"));
    assert.ok(formulaTsv.includes("\t'+evil@example.com\t"));
  });

  it('generates valid CSV, TSV, and HTML reports including Top Subjects', () => {
    const threads = new Map([
      [
        't1',
        {
          threadId: 't1',
          subject: 'Big <Sale> & "Deals"',
          senders: [{ email: 'promo@store.com', name: 'Store & Co' }],
        },
      ],
    ]);
    const summary = gts.aggregateResults(threads, {
      baseQuery: 'in:inbox is:unread',
      originAndPath: 'https://mail.google.com/mail/u/0/',
      pagesScanned: 1,
    });

    const csv = gts.formatCsv(summary.senders, 'senders');
    assert.ok(csv.startsWith('\uFEFFRank,Email,Display Name'));
    assert.ok(csv.includes('promo@store.com'));

    const dCsv = gts.formatCsv(summary.domains, 'domains');
    assert.ok(dCsv.includes('store.com'));

    const sCsv = gts.formatCsv(summary.subjects, 'subjects');
    assert.ok(sCsv.startsWith('\uFEFFRank,Subject,Threads'));
    assert.ok(sCsv.includes('Big <Sale> & ""Deals""'));

    const tsv = gts.formatTsv(summary.senders, 'senders');
    assert.ok(tsv.includes('\tpromo@store.com\t'));

    const subjTsv = gts.formatTsv(summary.subjects, 'subjects');
    assert.ok(subjTsv.startsWith('Rank\tSubject\tThreads'));
    assert.ok(subjTsv.includes('Big <Sale> & "Deals"'));

    // CSV and TSV share one column table per view
    for (const view of ['senders', 'domains', 'subjects']) {
      const csvHeader = gts.formatCsv(summary[view], view).slice(1).split('\r\n')[0];
      const tsvHeader = gts.formatTsv(summary[view], view).split('\n')[0];
      assert.equal(csvHeader.replace(/,/g, '\t'), tsvHeader);
    }

    // Console rows skip export-only columns (URLs, samples)
    const [consoleRow] = gts.toConsoleRows(summary.senders, 'senders');
    assert.equal(consoleRow.Email, 'promo@store.com');
    assert.equal(consoleRow['% of Scanned'], '100.00%');
    assert.ok(!('Gmail URL' in consoleRow));
    assert.ok(!('Sample Subject' in consoleRow));

    const html = gts.buildStandaloneHtmlReport(summary, 10);
    assert.ok(html.includes('Big &lt;Sale&gt; &amp; &quot;Deals&quot;'));
    assert.ok(html.includes('Store &amp; Co'));
    assert.ok(html.includes('<h2>Top 1 Subjects</h2>'));
    assert.ok(html.includes('Unique subjects: <strong>1</strong>'));
  });
});
