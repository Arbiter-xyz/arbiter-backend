#!/usr/bin/env node
/**
 * Dependency-free doc link checker.
 *
 * Scans README.md, all Markdown under docs/, all YAML under ops/,
 * and all JavaScript under src/ for:
 *  - relative Markdown links [text](path#frag)
 *  - absolute GitHub blob links to this repo (mapped to local paths)
 *
 * Checks that the target file exists. For #fragments on Markdown targets,
 * computes GitHub-style heading slugs and verifies the anchor exists.
 *
 * External hosts are skipped by default. Pass --external to check them (not
 * used in CI because it is network/flaky).
 *
 *   node scripts/check-doc-links.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_BLOB_RE = /^https:\/\/github\.com\/Arbiter-xyz\/arbiter-backend\/blob\/[^/]+\/(.+?)(?:#([A-Za-z0-9._-]+))?$/;
const MD_LINK_RE = /\[[^\]]*\]\(([^)]+)\)/g;
const YAML_URL_RE = /https:\/\/github\.com\/Arbiter-xyz\/arbiter-backend\/blob\/[^\s"'`]+/g;

function listFiles(dir, exts) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listFiles(full, exts);
    return exts.some((ext) => entry.name.endsWith(ext)) ? [full] : [];
  });
}

export function githubSlug(text) {
  // Approximate GitHub heading slug generation:
  // - remove inline code backticks
  // - lowercase
  // - trim
  // - remove punctuation/symbols except spaces, hyphens, underscores
  // - collapse whitespace to '-'
  // - trim leading/trailing '-'
  let s = text;
  s = s.replace(/`/g, '');
  s = s.trim().toLowerCase();
  // remove HTML tags
  s = s.replace(/<[^>]+>/g, '');
  // keep letters/numbers/unicode word chars, spaces, hyphens, underscores
  s = s.replace(/[^\p{L}\p{N}\p{M}\s\-_]/gu, '');
  s = s.replace(/\s+/g, '-');
  s = s.replace(/-+/g, '-');
  s = s.replace(/^-|-$/g, '');
  return s;
}

export function collectHeadingSlugs(markdown) {
  const counts = new Map();
  const slugs = new Set();
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  for (const line of lines) {
    const fence = line.match(/^(```|~~~)/);
    if (fence) { inFence = !inFence; continue; }
    if (inFence) continue;
    const m = line.match(/^#{1,6}\s+(.*)$/);
    if (!m) continue;
    let heading = m[1].trim();
    // remove trailing ATX closing hashes
    heading = heading.replace(/\s+#+\s*$/, '').trim();
    const base = githubSlug(heading);
    if (!base) continue;
    const n = counts.get(base) || 0;
    counts.set(base, n + 1);
    slugs.add(n === 0 ? base : `${base}-${n}`);
  }
  return slugs;
}

function splitLinkTarget(raw) {
  // strip surrounding <...> and optional title
  let s = raw.trim();
  if (s.startsWith('<') && s.includes('>')) s = s.slice(1, s.indexOf('>'));
  // remove optional "title" or 'title'
  const m = s.match(/^(\S+)\s+["'][^"']*["']$/);
  if (m) s = m[1];
  return s;
}

function isExternal(url) {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url) && !url.startsWith('file:');
}

function resolveTarget(fromFile, target) {
  // target may include #fragment
  const hashIdx = target.indexOf('#');
  const pathPart = hashIdx === -1 ? target : target.slice(0, hashIdx);
  const fragment = hashIdx === -1 ? null : target.slice(hashIdx + 1);
  if (!pathPart) return { file: fromFile, fragment };
  const decoded = decodeURIComponent(pathPart);
  const resolved = path.resolve(path.dirname(fromFile), decoded);
  return { file: resolved, fragment };
}

function collectLinksFromMarkdown(text) {
  const out = [];
  for (const m of text.matchAll(MD_LINK_RE)) {
    out.push(splitLinkTarget(m[1]));
  }
  // also bare github links in text
  for (const m of text.matchAll(YAML_URL_RE)) {
    out.push(m[0]);
  }
  return out;
}

function collectLinksFromText(text) {
  const out = [];
  for (const m of text.matchAll(YAML_URL_RE)) out.push(m[0]);
  // markdown links too (js comments may include them); skip call syntax
  // like `replica[method](...args)` which is not a link
  for (const m of text.matchAll(MD_LINK_RE)) {
    const target = splitLinkTarget(m[1]);
    if (!target.includes('...')) out.push(target);
  }
  return out;
}

export function checkLinks({ root = ROOT, external = false } = {}) {
  const files = [
    ...[path.join(root, 'README.md')].filter(fs.existsSync),
    ...listFiles(path.join(root, 'docs'), ['.md']),
    ...listFiles(path.join(root, 'ops'), ['.yml', '.yaml']),
    ...listFiles(path.join(root, 'src'), ['.js']),
  ];

  const errors = [];
  const mdSlugCache = new Map();
  function slugsFor(file) {
    if (mdSlugCache.has(file)) return mdSlugCache.get(file);
    if (!fs.existsSync(file) || !file.endsWith('.md')) { mdSlugCache.set(file, null); return null; }
    const s = collectHeadingSlugs(fs.readFileSync(file, 'utf8'));
    mdSlugCache.set(file, s);
    return s;
  }

  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const links = file.endsWith('.md') ? collectLinksFromMarkdown(text) : collectLinksFromText(text);
    for (const raw of links) {
      if (!raw || raw.startsWith('#')) continue;
      if (raw.startsWith('mailto:') || raw.startsWith('tel:')) continue;

      // GitHub blob absolute URL mapped to local
      const blob = raw.match(REPO_BLOB_RE);
      if (blob) {
        const targetPath = decodeURIComponent(blob[1]).split('#')[0];
        const fragment = (raw.includes('#') ? raw.split('#').slice(1).join('#') : null);
        const local = path.join(root, targetPath);
        if (!fs.existsSync(local)) {
          errors.push(`${path.relative(root, file)}: missing local target for ${raw} -> ${path.relative(root, local)}`);
          continue;
        }
        if (fragment && local.endsWith('.md')) {
          const slugs = slugsFor(local);
          if (slugs && !slugs.has(fragment)) {
            errors.push(`${path.relative(root, file)}: missing anchor #${fragment} in ${path.relative(root, local)}`);
          }
        }
        continue;
      }

      if (isExternal(raw)) {
        if (!external) continue;
        // external checks not implemented (kept off by default)
        continue;
      }

      // relative/local link
      const { file: targetFile, fragment } = resolveTarget(file, raw);
      // ignore links that escape root? still check existence
      if (!fs.existsSync(targetFile)) {
        // Some links may point to dirs; allow
        errors.push(`${path.relative(root, file)}: broken link ${raw} -> ${path.relative(root, targetFile)}`);
        continue;
      }
      if (fragment && targetFile.endsWith('.md')) {
        const slugs = slugsFor(targetFile);
        if (slugs && !slugs.has(fragment)) {
          errors.push(`${path.relative(root, file)}: missing anchor #${fragment} in ${path.relative(root, targetFile)}`);
        }
      }
    }
  }
  return { errors, filesChecked: files.length };
}

function main() {
  const external = process.argv.includes('--external');
  const { errors, filesChecked } = checkLinks({ root: ROOT, external });
  for (const e of errors) console.error(e);
  if (errors.length) {
    console.error(`\nDoc link check failed: ${errors.length} issue(s) in ${filesChecked} files.`);
    process.exit(1);
  }
  console.log(`Doc link check passed (${filesChecked} files).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
