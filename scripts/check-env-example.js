#!/usr/bin/env node
/**
 * Verifies that .env.example and the codebase agree on which env vars exist.
 *
 * - Every var read in src/ (via process.env.X, env.X, or *Env('X') helpers)
 *   must be documented in .env.example.
 * - Every var documented in .env.example must be read somewhere in src/.
 *
 * Exits non-zero on any mismatch so `npm run check:env` fails CI.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const SRC_DIR = join(ROOT, 'src');
const ENV_EXAMPLE = join(ROOT, '.env.example');

const PROCESS_ENV_RE = /process\.env(?:\.([A-Z][A-Z0-9_]*)|\[\s*['"`]([A-Z][A-Z0-9_]*)['"`]\s*\])/g;
const ENV_PARAM_RE = /\benv(?:\.([A-Z][A-Z0-9_]*)|\[\s*['"`]([A-Z][A-Z0-9_]*)['"`]\s*\])/g;
// Helper calls like bigIntEnv('WORKER_MIN_STAKE_STROOPS', 0n) or
// numEnv("FOO") — any *Env('NAME') / *Env("NAME") / *Env(`NAME`) read.
const ENV_HELPER_RE = /\b[A-Za-z_$][\w$]*Env\(\s*['"`]([A-Z][A-Z0-9_]*)['"`]/g;

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (/\.(js|mjs|cjs)$/.test(entry)) out.push(full);
  }
  return out;
}

function collectReadVars() {
  const vars = new Set();
  for (const file of walk(SRC_DIR)) {
    const text = readFileSync(file, 'utf8');
    for (const re of [PROCESS_ENV_RE, ENV_PARAM_RE, ENV_HELPER_RE]) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text)) !== null) {
        const name = m[1] || m[2];
        if (name) vars.add(name);
      }
    }
  }
  return vars;
}

function collectDocumentedVars() {
  const vars = new Set();
  const text = readFileSync(ENV_EXAMPLE, 'utf8');
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = /^([A-Z][A-Z0-9_]*)\s*=/.exec(trimmed);
    if (m) vars.add(m[1]);
  }
  return vars;
}

const read = collectReadVars();
const documented = collectDocumentedVars();

const missingFromExample = [...read].filter((v) => !documented.has(v)).sort();
const staleInExample = [...documented].filter((v) => !read.has(v)).sort();

let failed = false;
if (missingFromExample.length) {
  failed = true;
  console.error('Missing from .env.example (read in src/ but not documented):');
  for (const v of missingFromExample) console.error(`  - ${v}`);
}
if (staleInExample.length) {
  failed = true;
  console.error('Stale in .env.example (documented but not read anywhere in src/):');
  for (const v of staleInExample) console.error(`  - ${v}`);
}

if (failed) {
  console.error(`\ncheck-env-example failed (${relative(ROOT, ENV_EXAMPLE)} vs ${relative(ROOT, SRC_DIR)}).`);
  process.exit(1);
}

console.log(`check-env-example OK (${read.size} vars read, ${documented.size} documented).`);
