#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { buildBookmarkletUrl } = require('../bookmarklet.js');

const rootDir = path.join(__dirname, '..');
const sourcePath = path.join(rootDir, 'gmail-topn.js');
const source = fs.readFileSync(sourcePath, 'utf8');

const url = buildBookmarkletUrl(source);
const decoded = decodeURIComponent(url.slice('javascript:'.length));

// Validate syntax before outputting
new vm.Script(decoded, { filename: 'gmail-topn.bookmarklet.js' });

process.stdout.write(url + '\n');
process.stderr.write(
  `Built bookmarklet from gmail-topn.js: ${source.length.toLocaleString()} bytes -> ${url.length.toLocaleString()} bytes (${(url.length / 1024).toFixed(1)} KB)\n`
);
