#!/usr/bin/env node
/**
 * check-route-docs.js
 *
 * Scans src/server.js for inline HTTP route registrations and checks that each
 * route path is mentioned somewhere in docs/api/*.md or README.md.
 *
 * Usage:
 *   node scripts/check-route-docs.js           # warn only (exit 0)
 *   node scripts/check-route-docs.js --strict  # exit 1 if any route is missing
 *
 * Dependency-free (node:fs / node:path only), ESM.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const SERVER_FILE = path.join(ROOT, 'src', 'server.js');
const DOCS_DIR = path.join(ROOT, 'docs', 'api');
const README_FILE = path.join(ROOT, 'README.md');

const STRICT = process.argv.includes('--strict');

/**
 * Routes registered via mounted routers (mountSessionRoutes / mountFaultRoutes)
 * that the inline regex over src/server.js cannot see.
 */
const MOUNTED_ROUTES = [
  // mountSessionRoutes
  { method: 'GET', path: '/payers/:address/session', source: 'mountSessionRoutes' },
  { method: 'POST', path: '/payers/:address/session', source: 'mountSessionRoutes' },
  { method: 'GET', path: '/payers/:address/session/:sessionId', source: 'mountSessionRoutes' },
  { method: 'DELETE', path: '/payers/:address/session/:sessionId', source: 'mountSessionRoutes' },
  { method: 'GET', path: '/workers/:address/session', source: 'mountSessionRoutes' },
  { method: 'POST', path: '/workers/:address/session', source: 'mountSessionRoutes' },
  { method: 'GET', path: '/workers/:address/session/:sessionId', source: 'mountSessionRoutes' },
  { method: 'DELETE', path: '/workers/:address/session/:sessionId', source: 'mountSessionRoutes' },
  // mountFaultRoutes
  { method: 'GET', path: '/admin/faults', source: 'mountFaultRoutes' },
  { method: 'POST', path: '/admin/faults', source: 'mountFaultRoutes' },
  { method: 'GET', path: '/admin/faults/:id', source: 'mountFaultRoutes' },
  { method: 'PATCH', path: '/admin/faults/:id', source: 'mountFaultRoutes' },
  { method: 'DELETE', path: '/admin/faults/:id', source: 'mountFaultRoutes' },
];

function readIfExists(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function collectInlineRoutes(serverSource) {
  const routes = [];
  const re = /app\.(get|post|put|patch|delete)\(\s*'([^']+)'/g;
  let match;
  while ((match = re.exec(serverSource)) !== null) {
    routes.push({
      method: match[1].toUpperCase(),
      path: match[2],
      source: 'src/server.js',
    });
  }
  return routes;
}

function collectDocFiles() {
  const files = [];
  if (fs.existsSync(DOCS_DIR)) {
    for (const entry of fs.readdirSync(DOCS_DIR)) {
      if (entry.endsWith('.md')) {
        files.push(path.join(DOCS_DIR, entry));
      }
    }
  }
  if (fs.existsSync(README_FILE)) {
    files.push(README_FILE);
  }
  return files;
}

function loadDocs() {
  return collectDocFiles().map((file) => ({
    file: path.relative(ROOT, file),
    content: readIfExists(file) ?? '',
  }));
}

function isDocumented(routePath, docs) {
  return docs.some((doc) => doc.content.includes(routePath));
}

function pad(str, len) {
  return String(str).length >= len ? String(str) : String(str) + ' '.repeat(len - String(str).length);
}

function main() {
  const serverSource = readIfExists(SERVER_FILE);
  if (serverSource === null) {
    console.error(`Could not read ${path.relative(ROOT, SERVER_FILE)}`);
    process.exit(STRICT ? 1 : 0);
  }

  const inlineRoutes = collectInlineRoutes(serverSource);
  const allRoutes = [...inlineRoutes, ...MOUNTED_ROUTES];

  // De-duplicate by method + path
  const seen = new Set();
  const routes = [];
  for (const route of allRoutes) {
    const key = `${route.method} ${route.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    routes.push(route);
  }

  const docs = loadDocs();

  const rows = routes.map((route) => ({
    ...route,
    documented: isDocumented(route.path, docs),
  }));

  const methodWidth = Math.max(6, ...rows.map((r) => r.method.length));
  const pathWidth = Math.max(4, ...rows.map((r) => r.path.length));
  const statusWidth = 10;
  const sourceWidth = Math.max(6, ...rows.map((r) => r.source.length));

  const header = [
    pad('METHOD', methodWidth),
    pad('PATH', pathWidth),
    pad('DOCUMENTED', statusWidth),
    pad('SOURCE', sourceWidth),
  ].join('  ');

  console.log(header);
  console.log('-'.repeat(header.length));

  for (const row of rows) {
    console.log(
      [
        pad(row.method, methodWidth),
        pad(row.path, pathWidth),
        pad(row.documented ? 'yes' : 'MISSING', statusWidth),
        pad(row.source, sourceWidth),
      ].join('  ')
    );
  }

  const missing = rows.filter((r) => !r.documented);

  console.log('');
  console.log(
    `Checked ${rows.length} route(s) against ${docs.length} doc file(s): ` +
      `${rows.length - missing.length} documented, ${missing.length} missing.`
  );

  if (missing.length > 0) {
    console.warn('');
    console.warn('Undocumented routes:');
    for (const route of missing) {
      console.warn(`  - ${route.method} ${route.path} (${route.source})`);
    }
    if (STRICT) {
      console.error('');
      console.error('Strict mode: failing due to undocumented routes.');
      process.exit(1);
    } else {
      console.warn('');
      console.warn('Warning only (pass --strict to fail on undocumented routes).');
    }
  }

  process.exit(0);
}

main();