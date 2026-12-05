/**
 * Batch build every EXAM project with the current generator + real toolchain.
 * Runs tools/build-test.mjs per project (concurrency-limited) and reports.
 *
 * WARNING: NOT a side-effect-free regression command — it GENERATES AND
 * OVERWRITES obj/ in the REAL projects of the target tree. The round-5
 * review's build-all run destroyed the F:/CH585 golden baselines this way
 * (recovered via tools/restore-goldens.mjs). Run it only against an ISOLATED
 * COPY of the tree; for routine regression use the read-only suites
 * (discover/config/golden) or build-test against a scratch project.
 *
 * Usage: node tools/build-all.mjs [rootDir] [concurrency]
 */
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));

// NEVER default to a real tree: this tool rewrites obj/ in place. Always
// require an explicit CLI path pointing at an isolated copy.
const root = process.argv[2];
if (!root) {
  console.error('usage: node tools/build-all.mjs <EXAM root of an ISOLATED copy> [concurrency]');
  process.exit(2);
}
if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
  console.error(`[build-all] root is not an existing directory: ${root}`);
  process.exit(2);
}
const concurrency = Number(process.argv[3] ?? 3);
if (!Number.isInteger(concurrency) || concurrency <= 0) {
  console.error(`[build-all] concurrency must be a positive integer, got: ${process.argv[3]}`);
  process.exit(2);
}

const projects = [];
(function walk(dir, depth) {
  if (depth > 6) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  if (entries.some((e) => e.isFile() && e.name === '.cproject')) {
    projects.push(dir);
    return;
  }
  for (const e of entries) {
    if (e.isDirectory() && !e.name.startsWith('.')) walk(path.join(dir, e.name), depth + 1);
  }
})(root, 0);

console.log(`[build-all] ${projects.length} projects under ${root}, concurrency ${concurrency}`);
if (projects.length === 0) {
  console.error(`[build-all] no projects found under ${root} — zero projects is NOT a pass`);
  process.exit(2);
}

const results = [];
let index = 0;

function runOne(dir) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(here, 'build-test.mjs'), dir], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let combined = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
    }, 300000);
    child.stdout.on('data', (chunk) => { combined += chunk.toString('utf-8'); });
    child.stderr.on('data', (chunk) => { combined += chunk.toString('utf-8'); });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ dir, code: -1, elf: '', err: String(e.message || e).slice(0, 300) });
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      const code = timedOut ? -1 : (status ?? -1);
      const out = combined.split(/\r?\n/);
      const elf = out.find((l) => l.startsWith('[product]') && l.includes('.elf')) ?? '';
      const err = timedOut
        ? 'timeout after 300s'
        : (out.find((l) => /rror/i.test(l)) ?? out.filter((l) => l.trim()).slice(-2).join(' | '));
      resolve({ dir, code, elf, err: code === 0 ? '' : err.slice(0, 300) });
    });
  });
}

async function worker() {
  while (index < projects.length) {
    const dir = projects[index++];
    const res = await runOne(dir);
    results.push(res);
    console.log(`${res.code === 0 ? 'OK  ' : 'FAIL'} ${path.relative(root, dir).replace(/\\/g, '/')}  ${res.code === 0 ? res.elf.replace('[product] ', '') : res.err}`);
  }
}

await Promise.all(Array.from({ length: concurrency }, () => worker()));

if (results.length !== projects.length) {
  console.error(`[build-all] expected ${projects.length} build results, got ${results.length}`);
  process.exit(2);
}
const failed = results.filter((r) => r.code !== 0);
console.log(`\n[build-all] ${results.length - failed.length}/${results.length} projects built OK`);
if (failed.length) {
  console.log('[build-all] failures:');
  for (const f of failed) console.log(`  ${path.relative(root, f.dir)} -> ${f.err}`);
}
fs.mkdirSync(path.join(here, '..', '.scratch'), { recursive: true });
fs.writeFileSync(path.join(here, '..', '.scratch', 'build-all-report.json'), JSON.stringify(results, null, 1));
process.exit(failed.length ? 1 : 0);
