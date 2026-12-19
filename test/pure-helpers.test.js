'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const gts = require('../gmail-topn.js');
const { makeEl, makeDoc } = require('./support/mock-dom.js');

describe('Email normalization & own-email detection', () => {
  it('normalizes valid emails and rejects invalid strings', () => {
    assert.equal(gts.normalizeEmail('  Alice@Example.COM  '), 'alice@example.com');
    assert.equal(gts.normalizeEmail('Alice <Alice@Example.com>'), 'alice@example.com');
    assert.equal(gts.normalizeEmail('mailto:news@sub.domain.org'), 'news@sub.domain.org');
    assert.equal(gts.normalizeEmail('not-an-email'), '');
    assert.equal(gts.normalizeEmail(''), '');
    assert.equal(gts.normalizeEmail(null), '');
  });

  it('extracts domain cleanly', () => {
    assert.equal(gts.extractDomain('alerts@mail.github.com'), 'mail.github.com');
    assert.equal(gts.extractDomain('bad'), '');
  });

  it('sanitizes display names and suppresses redundant me/email labels', () => {
    assert.equal(gts.sanitizeDisplayName('  Acme   Billing  ', 'billing@acme.com'), 'Acme Billing');
    assert.equal(gts.sanitizeDisplayName('Me', 'me@gmail.com'), '');
    assert.equal(gts.sanitizeDisplayName('alice@acme.com', 'alice@acme.com'), '');
    assert.equal(gts.sanitizeDisplayName('', 'alice@acme.com'), '');
  });

  it('detects own email from Gmail title or Google Account aria-label', () => {
    const docFromTitle = makeDoc({ title: 'Search results - alex.smith@gmail.com - Gmail' });
    assert.equal(gts.detectOwnEmail(docFromTitle), 'alex.smith@gmail.com');

    const docFromAvatar = makeDoc({
      children: [
        makeEl({
          tag: 'a',
          attrs: { 'aria-label': 'Google Account: Alex Smith (alex.avatar@gmail.com)' },
        }),
      ],
    });
    assert.equal(gts.detectOwnEmail(docFromAvatar), 'alex.avatar@gmail.com');
  });
});

describe('Gmail hash & URL helpers', () => {
  it('parses search hash, strips pagination suffixes, and detects exact default view', () => {
    const page1 = gts.parseQueryFromHash('#search/in%3Ainbox+is%3Aunread');
    assert.equal(page1.baseQuery, 'in:inbox is:unread');
    assert.equal(page1.isDefaultView, true);

    const reversed = gts.parseQueryFromHash('#search/is%3Aunread+in%3Ainbox/p1');
    assert.equal(reversed.isDefaultView, true);

    const laterPage = gts.parseQueryFromHash('#search/in%3Ainbox+is%3Aunread/p4');
    assert.equal(laterPage.baseQuery, 'in:inbox is:unread');
    assert.equal(laterPage.isDefaultView, false);

    const senderFiltered = gts.parseQueryFromHash(
      '#search/in%3Ainbox+is%3Aunread+from%3Anews%40acme.com'
    );
    assert.equal(senderFiltered.isDefaultView, false);

    const subjectFiltered = gts.parseQueryFromHash(
      '#search/in%3Ainbox+is%3Aunread+subject%3A%22Weekly+Digest%22'
    );
    assert.equal(subjectFiltered.isDefaultView, false);
  });

  it('maps standard Gmail views to base queries', () => {
    assert.equal(gts.parseQueryFromHash('#inbox').baseQuery, 'in:inbox');
    assert.equal(gts.parseQueryFromHash('#drafts').baseQuery, 'in:drafts');
    assert.equal(gts.parseQueryFromHash('#spam/p2').baseQuery, 'in:spam');
    assert.equal(gts.parseQueryFromHash('#trash').baseQuery, 'in:trash');
    assert.equal(
      gts.parseQueryFromHash('#category/promotions').baseQuery,
      'in:inbox category:promotions'
    );
    assert.equal(gts.parseQueryFromHash('#label/My+Receipts').baseQuery, 'label:"My Receipts"');
    assert.equal(gts.parseQueryFromHash('#label/Work%2FProjects').baseQuery, 'label:Work/Projects');
  });

  it('ignores an open thread ID segment after the view', () => {
    const openFromUnread = gts.parseQueryFromHash(
      '#search/in%3Ainbox+is%3Aunread/FMfcgzQXJWDsKmGx'
    );
    assert.equal(openFromUnread.baseQuery, 'in:inbox is:unread');
    assert.equal(openFromUnread.isDefaultView, true);
    assert.equal(gts.parseQueryFromHash('#inbox/FMfcgzQXJWDsKmGx').baseQuery, 'in:inbox');
    assert.equal(
      gts.parseQueryFromHash('#label/My+Receipts/FMfcgzQXJWDsKmGx').baseQuery,
      'label:"My Receipts"'
    );
    assert.equal(
      gts.parseQueryFromHash('#category/social/FMfcgzQXJWDsKmGx').baseQuery,
      'in:inbox category:social'
    );
  });

  it('preserves multi-account /mail/u/N/ path when building Gmail search URLs', () => {
    const q = gts.buildSenderQuery('in:inbox is:unread', 'news@acme.com', false);
    assert.equal(q, 'in:inbox is:unread from:news@acme.com');
    const url = gts.buildGmailSearchUrl('https://mail.google.com/mail/u/2/', q);
    assert.equal(
      url,
      'https://mail.google.com/mail/u/2/#search/in%3Ainbox+is%3Aunread+from%3Anews%40acme.com'
    );

    const domQ = gts.buildSenderQuery('in:inbox is:unread', 'acme.com', true);
    assert.equal(domQ, 'in:inbox is:unread from:@acme.com');
    assert.equal(
      gts.buildGmailSearchHash(gts.DEFAULT_UNREAD_QUERY),
      '#search/in%3Ainbox+is%3Aunread'
    );
  });

  it('normalizes subjects and builds safe Gmail subject search queries', () => {
    assert.deepEqual(gts.normalizeSubject('  Re: FW:   Daily   Alert  '), {
      key: 'daily alert',
      display: 'Daily Alert',
      isEmpty: false,
    });
    assert.deepEqual(gts.normalizeSubject('(no subject)'), {
      key: '(no subject)',
      display: '(no subject)',
      isEmpty: true,
    });
    assert.equal(
      gts.buildSubjectQuery('in:inbox is:unread', 'Big "Summer" Sale', false),
      'in:inbox is:unread subject:"Big Summer Sale"'
    );
    assert.equal(
      gts.buildSubjectQuery('in:inbox is:unread', '(no subject)', true),
      'in:inbox is:unread'
    );
  });

  it('computes Page 1 hash while keeping the current view and search terms', () => {
    const defaultHash = '#search/in%3Ainbox+is%3Aunread';
    const filteredHash = '#search/in%3Ainbox+is%3Aunread+from%3Anews%40acme.com';

    // From a paginated default search -> Page 1 of default search
    assert.equal(gts.buildFirstPageHash(`${defaultHash}/p12`, 12), defaultHash);
    // From a paginated filtered search -> Page 1 of that SAME filtered search
    assert.equal(gts.buildFirstPageHash(`${filteredHash}/p4`, 4), filteredHash);
    // From a paginated non-search view -> Page 1 of that view
    assert.equal(gts.buildFirstPageHash('#inbox/p3', 3), '#inbox');
    // Single-page scan already on Page 1 -> keep view untouched (no navigation)
    assert.equal(gts.buildFirstPageHash(filteredHash, 1), null);
    assert.equal(gts.buildFirstPageHash(defaultHash, 1), null);
    // Multi-page scan where Gmail didn't append /pN -> force /p1 on the SAME view
    assert.equal(gts.buildFirstPageHash(filteredHash, 5), `${filteredHash}/p1`);
    // Multi-page scan starting from /p1 -> toggle to base hash to force Page 1 reload
    assert.equal(gts.buildFirstPageHash(`${filteredHash}/p1`, 5), filteredHash);
  });
});

describe('Panel geometry', () => {
  it('clamps panel resize dimensions within minimum and viewport bounds', () => {
    assert.deepEqual(gts.clampPanelSize(700, 620, 1440, 900), { width: 700, height: 620 });
    assert.deepEqual(gts.clampPanelSize(120, 100, 1440, 900), { width: 360, height: 300 });
    assert.deepEqual(gts.clampPanelSize(2000, 1500, 1200, 800), { width: 1168, height: 768 });
  });
});
