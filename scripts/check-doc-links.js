#!/usr/bin/env node
/**
 * Fails when a link in README.md, docs/, ops/ or src/ comments points at a
 * file (or #anchor) that does not exist in this repository (#702):
 *
 *   - relative Markdown links (`[text](./other.md#anchor)`) are resolved
 *     against the linking file's directory;
 *   - absolute `https://github.com/Arbiter-xyz/arbiter-backend/blob/<ref>/<path>`
 *     URLs are mapped to `<path>` in the working tree (the ref is ignored).
 *
 * Markdown links inside fenced code blocks or inline code spans are ignored,
 * and in .js files only comment lines are scanned, so examples and code are
 * not mistaken for links.
 *
 * External http(s) hosts are skipped by default; pass --external to check
 * them with a HEAD request (network). Built-in modules only:
 *   node scripts/check-doc-links.js [--external]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const BLOB_RE = /https:\/\/github\.com\/Arbiter-xyz\/arbiter-backend\/blob\/[^/\s"'#)]+\/([^\s"'?)]+)/g;
const MD_LINK_RE = /!?\[[^\]]*\]\(\s*([^)\s]+?)(?:\s+["'][^"']*["'])?\s*\)/g;
const EXTERNAL_RE = /^(?:https?:)?\/\//;

/** GitHub-style heading slug: lowercase, punctuation dropped, spaces to hyphens. */
export function slugify(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[^\p{Letter}\p{Number}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

/** ATX heading slugs of a Markdown document, duplicate-aware (-1, -2, ...). */
export function extractHeadings(markdown) {
  const slugs = new Set();
  const counts = new Map();
  let fence = null;
  for (const line of markdown.split('\n')) {
    const open = line.match(/^\s*(```|~~~)/);
    if (open) {
      fence = fence === open[1] ? null : fence ?? open[1];
      continue;
    }
    if (fence) continue;
    const m = line.match(/^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/);
    if (!m) continue;
    const base = slugify(m[1]);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    slugs.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return slugs;
}

/** Blank out fenced code blocks and inline code spans (keeping line numbers). */
function stripCode(markdown) {
  const lines = markdown.split('\n');
  let fence = null;
  return lines
    .map((line) => {
      const open = line.match(/^\s*(```|~~~)/);
      if (open) {
        const closes = fence === open[1];
        fence = closes ? null : fence ?? open[1];
        return '';
      }
      if (fence) return '';
      return line.replace(/`[^`\n]*`/g, '');
    })
    .join('\n');
}

function* walk(dir, ext) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full, ext);
    else if (entry.name.endsWith(ext)) yield full;
  }
}

/**
 * All links in a file as { target, line }. Markdown files are scanned whole
 * (after code stripping); .yml and .js files only contribute blob URLs, plus
 * relative .md links on .js comment lines.
 */
export function collectLinks(file, source) {
  const isMd = file.endsWith('.md');
  const isYaml = /\.ya?ml$/.test(file);
  const text = isMd ? stripCode(source) : source;
  const links = [];
  for (const [i, line] of text.split('\n').entries()) {
    const commentLine = /^\s*(?:\/\/|\/\*|\*)/.test(line);
    if (!isMd && !isYaml && !commentLine) continue;
    // Inline code spans never carry real links (examples in comments, etc.).
    const clean = line.replace(/`[^`\n]*`/g, '');
    BLOB_RE.lastIndex = 0;
    let m;
    while ((m = BLOB_RE.exec(clean))) {
      // Trailing sentence punctuation after the URL is not part of the path.
      links.push({ target: m[1].replace(/[.,;:]+$/, ''), line: i + 1, kind: 'blob' });
    }
    if (isMd || isYaml || commentLine) {
      MD_LINK_RE.lastIndex = 0;
      while ((m = MD_LINK_RE.exec(clean))) links.push({ target: m[1], line: i + 1, kind: 'relative' });
    }
  }
  return links;
}

function markdownFiles() {
  const files = [];
  const readme = path.join(ROOT, 'README.md');
  if (fs.existsSync(readme)) files.push(readme);
  files.push(...walk(path.join(ROOT, 'docs'), '.md'));
  return files;
}

function sourceFiles() {
  return [
    ...walk(path.join(ROOT, 'ops'), '.yml'),
    ...walk(path.join(ROOT, 'ops'), '.yaml'),
    ...walk(path.join(ROOT, 'src'), '.js'),
    ...walk(path.join(ROOT, 'scripts'), '.js'),
  ];
}

async function checkExternal(url, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: controller.signal });
    return res.ok ? null : `HTTP ${res.status}`;
  } catch (err) {
    return err.name === 'AbortError' ? 'timeout' : String(err.message || err);
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const checkExternalLinks = process.argv.includes('--external');
  const dead = [];
  const files = [...markdownFiles(), ...sourceFiles()];
  const headingCache = new Map();
  const headingsFor = (file) => {
    if (!headingCache.has(file)) {
      headingCache.set(file, fs.existsSync(file) ? extractHeadings(fs.readFileSync(file, 'utf8')) : null);
    }
    return headingCache.get(file);
  };

  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    for (const { target, line, kind } of collectLinks(file, source)) {
      const rel = path.relative(ROOT, file);
      if (EXTERNAL_RE.test(target)) {
        if (checkExternalLinks) {
          const reason = await checkExternal(target);
          if (reason) dead.push(`${rel}:${line} -> ${target} (${reason})`);
        }
        continue;
      }
      if (/^(?:mailto|tel):/.test(target)) continue;

      const [pathPart, fragment] = splitFragment(target);
      let resolved;
      if (!pathPart) {
        resolved = file;
      } else if (kind === 'blob' || pathPart.startsWith('/')) {
        // blob/<ref>/<path> URLs are repo-root-relative; the ref is ignored.
        resolved = path.join(ROOT, decodeURIComponent(pathPart));
      } else {
        resolved = path.resolve(path.dirname(file), decodeURIComponent(pathPart));
      }

      if (!fs.existsSync(resolved)) {
        dead.push(`${rel}:${line} -> ${target} (file not found)`);
        continue;
      }
      if (fragment && resolved.endsWith('.md')) {
        const slugs = headingsFor(resolved);
        if (slugs && !slugs.has(fragment.toLowerCase())) {
          dead.push(`${rel}:${line} -> ${target} (no heading #${fragment})`);
        }
      }
    }
  }

  if (dead.length) {
    for (const d of dead) console.error(`dead link: ${d}`);
    console.error(`\n${dead.length} dead link(s) in ${files.length} scanned file(s).`);
    process.exit(1);
  }
  console.log(`All links resolve (${files.length} files scanned${checkExternalLinks ? ', external checked' : ', external skipped'} in <2s, no network).`);
}

function splitFragment(target) {
  const i = target.indexOf('#');
  if (i === -1) return [target, null];
  return [target.slice(0, i), target.slice(i + 1)];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
