#!/usr/bin/env node
/**
 * Dead-link checker for repo-local Markdown and GitHub blob URLs (#702).
 *
 * Scans README.md, docs/**\/*.md, ops/**\/*.yml, and src/**\/*.js comments for:
 *   (a) relative Markdown links  [text](../path/to/file.md#anchor)
 *   (b) absolute GitHub blob URLs
 *       https://github.com/Arbiter-xyz/arbiter-backend/blob/<ref>/<path>#L<n>
 *
 * Both are resolved to local file paths and checked with fs.existsSync.
 * For #anchor fragments in Markdown files, GitHub-style heading slugs are
 * derived from the target file and checked.
 *
 * External URLs are skipped by default. Pass --external to also check them
 * (adds network round-trips; not suitable for CI without caching).
 *
 * Built-in modules only — runnable without `npm ci`:
 *   node scripts/check-doc-links.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import http from 'node:http';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_BLOB_RE =
  /https:\/\/github\.com\/Arbiter-xyz\/arbiter-backend\/blob\/[^/]+\/([^\s)"'#]+)(?:#([^\s)"']+))?/g;
// Relative Markdown link: [text](./path/to/file#anchor) or bare (path#anchor)
const MD_LINK_RE = /\[[^\]]*\]\(([^)]+)\)/g;
// --- helpers -----------------------------------------------------------------

function slugify(heading) {
  // GitHub heading slug algorithm: lower-case, strip non-word chars except
  // spaces and hyphens, replace spaces with hyphens, collapse multiple hyphens.
  return heading
    .toLowerCase()
    .replace(/`[^`]*`/g, (m) => m.slice(1, -1))   // strip backtick fences but keep content
    .replace(/[^\w\s-]/g, '')                       // remove punctuation
    .trim()
    .replace(/\s+/g, '-');
}

/** Extract all heading slugs from a Markdown file. */
function headingSlugs(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const slugs = new Set();
  for (const line of content.split(/\r?\n/)) {
    const m = /^#{1,6}\s+(.+)/.exec(line);
    if (m) slugs.add(slugify(m[1]));
  }
  return slugs;
}

function fileExists(p) {
  return fs.existsSync(p);
}

function checkFragment(targetPath, fragment) {
  if (!fragment) return true;
  // Line anchors (L123) are always valid if the file exists.
  if (/^L\d+/.test(fragment)) return true;
  if (!targetPath.endsWith('.md')) return true;
  const slugs = headingSlugs(targetPath);
  return slugs.has(fragment.toLowerCase());
}

async function headExternal(url) {
  return new Promise((resolve) => {
    const lib = url.startsWith('https') ? https : http;
    const req = lib.request(url, { method: 'HEAD', timeout: 8000 }, (res) => {
      resolve(res.statusCode < 400 || res.statusCode === 405);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end();
  });
}

// --- file collection ---------------------------------------------------------

function walkFiles(dir, extensions) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : walkFiles(full, extensions);
    return extensions.some((ext) => e.name.endsWith(ext)) ? [full] : [];
  });
}

const SCAN_DIRS = [
  { dir: ROOT,              exts: ['.md'],  recursive: false },
  { dir: path.join(ROOT, 'docs'), exts: ['.md'], recursive: true },
  { dir: path.join(ROOT, 'ops'),  exts: ['.yml', '.yaml'], recursive: true },
  { dir: path.join(ROOT, 'src'),  exts: ['.js'], recursive: true },
];

function collectFiles() {
  const files = [];
  for (const { dir, exts, recursive } of SCAN_DIRS) {
    if (!fs.existsSync(dir)) continue;
    if (recursive) {
      files.push(...walkFiles(dir, exts));
    } else {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isFile() && exts.some((x) => e.name.endsWith(x))) {
          files.push(path.join(dir, e.name));
        }
      }
    }
  }
  return files;
}

// --- link extraction ---------------------------------------------------------

function extractLinks(filePath, content) {
  const links = [];
  const relBase = path.dirname(filePath);

  // Absolute GitHub blob URLs.
  for (const m of content.matchAll(REPO_BLOB_RE)) {
    links.push({ source: filePath, target: path.join(ROOT, m[1]), fragment: m[2] || null, raw: m[0], external: false });
  }

  // Relative Markdown links (only in .md and .yml/.yaml files).
  if (filePath.endsWith('.md') || filePath.endsWith('.yml') || filePath.endsWith('.yaml')) {
    for (const m of content.matchAll(MD_LINK_RE)) {
      const href = m[1].trim();
      if (href.startsWith('http://') || href.startsWith('https://')) {
        // Skip GitHub blob URLs already caught above.
        if (!href.includes('github.com/Arbiter-xyz/arbiter-backend/blob/')) {
          links.push({ source: filePath, target: href, fragment: null, raw: href, external: true });
        }
        continue;
      }
      if (href.startsWith('#')) {
        // Same-file anchor.
        links.push({ source: filePath, target: filePath, fragment: href.slice(1), raw: href, external: false });
        continue;
      }
      const [rel, frag] = href.split('#');
      const resolved = path.resolve(relBase, rel);
      links.push({ source: filePath, target: resolved, fragment: frag || null, raw: href, external: false });
    }
  }

  return links;
}

// --- main --------------------------------------------------------------------

async function main() {
  const checkExternal = process.argv.includes('--external');
  const files = collectFiles();
  let checked = 0;
  let errors = 0;
  const externalCache = new Map();

  for (const filePath of files) {
    const content = fs.readFileSync(filePath, 'utf8');
    const links = extractLinks(filePath, content);
    for (const link of links) {
      checked++;
      const rel = (p) => path.relative(ROOT, p);
      if (link.external) {
        if (!checkExternal) continue;
        const cached = externalCache.get(link.target);
        const ok = cached !== undefined ? cached : await headExternal(link.target);
        externalCache.set(link.target, ok);
        if (!ok) {
          console.error(`DEAD external  ${rel(link.source)}: ${link.raw}`);
          errors++;
        }
        continue;
      }
      if (!fileExists(link.target)) {
        console.error(`DEAD file      ${rel(link.source)}: ${link.raw} -> ${rel(link.target)}`);
        errors++;
        continue;
      }
      if (link.fragment && !checkFragment(link.target, link.fragment)) {
        console.error(`DEAD anchor    ${rel(link.source)}: ${link.raw} -> #${link.fragment} not found in ${rel(link.target)}`);
        errors++;
      }
    }
  }

  if (errors) {
    console.error(`\n${errors} dead link(s) found across ${files.length} file(s) (${checked} checked).`);
    process.exit(1);
  }
  console.log(`All links OK: ${checked} checked across ${files.length} file(s).`);
}

main().catch((e) => { console.error(e); process.exit(1); });
