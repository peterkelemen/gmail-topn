#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  MAX_BOOKMARKLET_BYTES,
  buildBookmarkletUrl,
  decodeBookmarkletUrl,
} = require('../bookmarklet.js');

const rootDir = path.join(__dirname, '..');
const sourcePath = path.join(rootDir, 'gmail-topn.js');
const source = fs.readFileSync(sourcePath, 'utf8');

const url = buildBookmarkletUrl(source);
if (url.length >= MAX_BOOKMARKLET_BYTES) {
  throw new Error(
    `Bookmarklet exceeds ${MAX_BOOKMARKLET_BYTES.toLocaleString()} byte budget: ${url.length.toLocaleString()} bytes`
  );
}
const decoded = decodeBookmarkletUrl(url);

// Validate syntax before outputting
new vm.Script(decoded, { filename: 'gmail-topn.bookmarklet.js' });

process.stdout.write(url + '\n');
process.stderr.write(
  `Built bookmarklet from gmail-topn.js: ${source.length.toLocaleString()} bytes -> ${url.length.toLocaleString()} bytes (${(url.length / 1024).toFixed(1)} KB)\n`
);
