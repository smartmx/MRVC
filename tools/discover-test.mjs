/**
 * Discovery coverage test: replicate the plugin's project-discovery walk
 * against a tree and diff against the full .cproject enumeration.
 * Ground truth walks ONE level deeper than the engine under test, so a tree
 * whose projects sit below the tested depth trips "missed" — that is the
 * regression signal for the default depth being too small. Exits non-zero
 * on any missed/extra difference.
 * Usage: node tools/discover-test.mjs [root] [depth]
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const testEnv = require('./test-env.js');
const here = path.dirname(fileURLToPath(import.meta.url));
const { findProjectRoots, findSolutionFiles, DEFAULT_DISCOVERY_DEPTH } = require(path.join(here, '..', 'out', 'core', 'discover.js'));

const root = process.argv[2] ?? testEnv.evtRoot('CH585');
const depth = Number(process.argv[3] ?? DEFAULT_DISCOVERY_DEPTH);

if (!root) {
  console.log('SKIP  discover-test real-tree walk: no CH585 EVT tree (pass a root or set MRVC_TEST_EVT_ROOT)');
} else {
  // ground truth: every LEGAL project dir — 工程名.wvproj (the open marker)
  // AND companions .project + .cproject (0.2.8 final contract, round5 §1:
  // the truth function must agree with isLegalProjectRoot's three-file rule)
  // — one level beyond the engine's reach
  const truth = [];
  let nonLegalMarkerDirs = 0; // dirs with some marker/companion files but not the full legal triple — debris
  (function walk(dir, d) {
    if (d > depth + 1) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const hasWvproj = entries.some((e) => e.isFile() && e.name.toLowerCase().endsWith('.wvproj'));
    const hasProject = entries.some((e) => e.isFile() && e.name === '.project');
    const hasCproject = entries.some((e) => e.isFile() && e.name === '.cproject');
    if (hasWvproj && hasProject && hasCproject) {
      truth.push(path.normalize(dir).toLowerCase());
      return;
    }
    if (hasWvproj || hasProject || hasCproject) nonLegalMarkerDirs++;
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.')) walk(path.join(dir, e.name), d + 1);
    }
  })(root, 0);

  const found = findProjectRoots(root, depth).map((p) => path.normalize(p).toLowerCase());
  const truthSet = new Set(truth);
  const foundSet = new Set(found);
  const missed = truth.filter((t) => !foundSet.has(t));
  const extra = found.filter((f) => !truthSet.has(f));

  console.log(`[discover] depth=${depth}: found ${found.length}, truth ${truth.length} (${nonLegalMarkerDirs} non-legal marker dirs), missed ${missed.length}, extra ${extra.length}`);
  for (const m of missed) console.log('  MISSED:', path.relative(root, m).replace(/\\/g, '/'));
  for (const e of extra) console.log('  EXTRA :', path.relative(root, e).replace(/\\/g, '/'));
  if (missed.length || extra.length) process.exit(1);
}

// ---- legality unit checks (0.2.8 final contract, round5 §1: the legal
// root carries 工程名.wvproj + companions .project + .cproject — all three;
// any subset is debris) — a scratch tree exercising every combination
// against findProjectRoots
{
  const S = fs.mkdtempSync(path.join(os.tmpdir(), 'discover-legal-'));
  const mk = (name, files) => {
    fs.mkdirSync(path.join(S, name), { recursive: true });
    for (const f of files) fs.writeFileSync(path.join(S, name, f), 'x');
  };
  mk('wvproj-only', ['Proj.wvproj']);                        // debris — the reported case shape
  mk('project-only', ['.project']);                          // debris — no marker, no .cproject
  mk('wvproj-cproject', ['Proj.wvproj', '.cproject']);       // debris — missing the .project companion
  mk('project-cproject', ['.project', '.cproject']);         // debris (round5) — missing the .wvproj marker
  mk('wvproj-project', ['Proj.wvproj', '.project']);         // debris — missing the .cproject companion
  mk('full', ['Proj.wvproj', '.project', '.cproject']);      // legal (marker + both companions)
  mk('plain-src', ['main.c']);                               // never a project

  const found = findProjectRoots(S, 4).map((p) => path.basename(p)).sort();
  const expect = ['full'];
  const ok =
    found.length === 1 &&
    JSON.stringify(found) === JSON.stringify(expect) &&
    // solutions never appear as project roots
    findProjectRoots(path.join(S, 'wvproj-only'), 2).length === 0;
  console.log(ok ? '[discover] legality: wvproj+.project+.cproject triple contract enforced (1 legal, 6 debris skipped)' : `[discover] legality FAILED: found=${JSON.stringify(found)}`);
  fs.rmSync(S, { recursive: true, force: true });
  if (!ok) process.exit(1);
}

// ---- junction / symlink coverage (round16 #71): a project or solution
// hanging behind an NTFS junction must be discovered — Dirent.isDirectory()
// is false for junctions, so the walk must statSync-follow them
{
  const S = fs.mkdtempSync(path.join(os.tmpdir(), 'discover-junction-'));
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'discover-junction-target-'));
  const mkProject = (dir) => {
    fs.mkdirSync(dir, { recursive: true });
    for (const f of ['Proj.wvproj', '.project', '.cproject']) fs.writeFileSync(path.join(dir, f), 'x');
  };
  mkProject(path.join(target, 'LinkedProj'));
  fs.mkdirSync(path.join(target, 'Sln'), { recursive: true });
  fs.writeFileSync(path.join(target, 'Sln', 'demo.wvsln'), 'x');
  let junctionOk = true;
  try {
    fs.symlinkSync(target, path.join(S, 'linked'), 'junction');
  } catch {
    junctionOk = false; // symlink/junction creation not permitted here
  }
  if (junctionOk) {
    const found = findProjectRoots(S, 4).map((p) => path.normalize(p).toLowerCase());
    const expect = path.normalize(path.join(S, 'linked', 'LinkedProj')).toLowerCase();
    const ok = found.length === 1 && found[0] === expect;
    console.log(ok ? '[discover] junction: project behind an NTFS junction is found' : `[discover] junction FAILED: found=${JSON.stringify(found)}`);
    if (!ok) process.exit(1);
    const slns = findSolutionFiles(S, 4).map((p) => path.normalize(p).toLowerCase());
    const expectSln = path.normalize(path.join(S, 'linked', 'Sln', 'demo.wvsln')).toLowerCase();
    const okSln = slns.length === 1 && slns[0] === expectSln;
    console.log(okSln ? '[discover] junction: solution behind a junction is found' : `[discover] junction solution FAILED: found=${JSON.stringify(slns)}`);
    if (!okSln) process.exit(1);
  } else {
    console.log('[discover] junction: SKIP (symlink creation not permitted)');
  }
  fs.rmSync(S, { recursive: true, force: true });
  fs.rmSync(target, { recursive: true, force: true });
}

// ---- junction cycle guard: a self-referential link must terminate and
// must not report the same project twice
{
  const C = fs.mkdtempSync(path.join(os.tmpdir(), 'discover-cycle-'));
  const proj2 = path.join(C, 'sub', 'CycleProj');
  fs.mkdirSync(proj2, { recursive: true });
  for (const f of ['Proj.wvproj', '.project', '.cproject']) fs.writeFileSync(path.join(proj2, f), 'x');
  let junctionOk = true;
  try {
    fs.symlinkSync(C, path.join(C, 'sub', 'loop'), 'junction');
  } catch {
    junctionOk = false;
  }
  const t0 = Date.now();
  const found = findProjectRoots(C, 60).map((p) => path.normalize(p).toLowerCase());
  const ms = Date.now() - t0;
  const unique = new Set(found);
  const ok = !junctionOk || (found.length === 1 && unique.size === 1 && ms < 2000);
  console.log(ok ? `[discover] junction cycle: terminates with one project (${ms} ms)` : `[discover] junction cycle FAILED: found=${JSON.stringify(found)} in ${ms} ms`);
  fs.rmSync(C, { recursive: true, force: true });
  if (!ok) process.exit(1);
}
