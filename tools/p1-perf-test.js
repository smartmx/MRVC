/*
 * P1 build-path performance guards (round16 perf):
 *  - scanSources resolves realpath once per DIRECTORY, not once per file
 *  - generateMakefiles returns the candidate output set, identical to a
 *    fresh buildOutputFiles() derivation
 *  - the generator records makefile hashes without reading them back
 *  - recordBuildOutputs does not hash a stat-changed output twice
 *  - an unchanged output-history store is not rewritten; the store is compact
 *  - the no-rewrite fast path still repairs a deleted .gitignore
 *  - a folder-type removal filter also hides a same-named FILE on disk
 *  - linked-output detection caches on .cproject CONTENT, not mtime+size
 *  - Cproject.sourceEntries caches are invalidated by exclude/include
 * Run: node tools/p1-perf-test.js
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createHash } = require('crypto');
const { Cproject } = require('../out/core/cproject.js');
const { scanSources } = require('../out/core/scan.js');
const { unscannableLinkedTarget, appendRemovedResource } = require('../out/core/projectFile.js');
const { generateMakefiles, buildOutputFiles } = require('../out/core/makefile.js');
const {
  snapshotExistingOutputs,
  recordBuildOutputs,
  recordWrittenFilesWithHashes,
  recordDirOwned,
  loadDirHistory,
  outputHistoryPath,
} = require('../out/core/outputHistory.js');

let failures = 0;
const check = (name, cond, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) {
    failures++;
    if (detail) console.log(`      ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
  }
};

const SIMPLE_CPROJECT =
  '<?xml version="1.0"?><cproject><cconfiguration id="x" name="obj">' +
  '<storageModule moduleId="cdtBuildSystem" version="4.0.0"><configuration id="x" name="obj">' +
  '<folderInfo><toolChain superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.toolchain.elf.release">' +
  '<tool superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.tool.c.linker" id="linker"/>' +
  '<builder id="builder"/>' +
  '<sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries>' +
  '</toolChain></folderInfo></configuration></storageModule></cconfiguration></cproject>';
const TC_STUB = {
  name: 'GCC12', dir: '', prefix: 'riscv-none-elf-',
  compilerC: 'riscv-none-elf-gcc', compilerCpp: 'riscv-none-elf-g++',
  linkerC: 'riscv-none-elf-gcc', linkerCpp: 'riscv-none-elf-g++',
  debugger: 'riscv-none-elf-gdb', objcopy: 'riscv-none-elf-objcopy',
  objdump: 'riscv-none-elf-objdump', size: 'riscv-none-elf-size',
};

function newProject(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-p1-'));
  fs.writeFileSync(path.join(root, '.project'), '<?xml version="1.0"?><projectDescription><name>P1</name></projectDescription>');
  fs.writeFileSync(path.join(root, '.cproject'), SIMPLE_CPROJECT);
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'main.c'), 'int main(void){return 0;}\n');
  for (const [dir, n] of Object.entries(files || {})) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    for (let i = 0; i < n; i++) fs.writeFileSync(path.join(root, dir, `f${i}.c`), 'int f(void){return 0;}\n');
  }
  return root;
}

// ---------- 1. one realpath per directory, not per file ----------
{
  const root = newProject({ 'src/a': 5, 'src/b': 5, 'src/c': 5, 'src/d': 5 });
  const cp = Cproject.load(root, { repairProject: false });
  const orig = fs.realpathSync.native;
  let calls = 0;
  fs.realpathSync.native = (p) => {
    calls++;
    return orig(p);
  };
  let map;
  try {
    map = scanSources(cp);
  } finally {
    fs.realpathSync.native = orig;
  }
  const count = [...map.values()].reduce((a, b) => a + b.length, 0);
  check('scan finds every source file', count === 21, `${count}`);
  // root + 4 source dirs (+ the implicit project root revisits) — nowhere
  // near one call per file
  check('scan resolves realpath per directory, not per file', calls > 0 && calls <= 8, `realpath calls=${calls}`);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

// ---------- 2. GenerateResult.outputs matches buildOutputFiles ----------
{
  const root = newProject({ 'src/a': 3 });
  const cp = Cproject.load(root, { repairProject: false });
  const gen = generateMakefiles(cp, TC_STUB, {});
  check('generateMakefiles returns the candidate output set', Array.isArray(gen.outputs) && gen.outputs.length > 0);
  const direct = buildOutputFiles(Cproject.load(root, { repairProject: false }));
  const a = [...gen.outputs].sort();
  const b = [...direct].sort();
  check('generated candidates equal buildOutputFiles()', JSON.stringify(a) === JSON.stringify(b), `${a.length} vs ${b.length}`);
  check(
    'generated candidates include the per-source outputs',
    gen.outputs.includes('src/obj/main.o') || gen.outputs.includes('src/main.o'),
    JSON.stringify(gen.outputs.slice(0, 6))
  );
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

// ---------- 3. prehashed history recording never reads the target ----------
{
  const root = newProject();
  const buildDir = path.join(root, 'obj');
  fs.mkdirSync(path.join(buildDir, 'src'), { recursive: true });
  const abs = path.join(buildDir, 'src', 'main.o');
  fs.writeFileSync(abs, 'object-bytes');
  const fakeSha = 'a'.repeat(64);
  const orig = fs.readFileSync;
  let targetReads = 0;
  fs.readFileSync = function (p, ...rest) {
    if (String(p) === abs) targetReads++;
    return orig.call(fs, p, ...rest);
  };
  try {
    recordWrittenFilesWithHashes(root, buildDir, new Map([['src/main.o', fakeSha]]));
  } finally {
    fs.readFileSync = orig;
  }
  check('prehashed record does not read the generated file back', targetReads === 0, `reads=${targetReads}`);
  const hist = loadDirHistory(root, fs.realpathSync.native(buildDir));
  check('prehashed record stores the supplied hash', hist.files.get('src/main.o') === fakeSha, hist.files.get('src/main.o'));

  // compact on-disk JSON
  const text = fs.readFileSync(outputHistoryPath(root), 'utf-8');
  let compact = false;
  try {
    compact = text.trim() === JSON.stringify(JSON.parse(text));
  } catch {
    compact = false;
  }
  check('output-history.json is stored compact', compact, text.slice(0, 80));

  // ---------- 4. unchanged store is not rewritten ----------
  const origRename = fs.renameSync;
  let renames = 0;
  fs.renameSync = function (from, to, ...rest) {
    if (String(to) === outputHistoryPath(root) || String(from).includes('output-history.json')) renames++;
    return origRename.call(fs, from, to, ...rest);
  };
  try {
    recordWrittenFilesWithHashes(root, buildDir, new Map([['src/main.o', fakeSha]]));
  } finally {
    fs.renameSync = origRename;
  }
  check('an unchanged history store is not rewritten', renames === 0, `renames=${renames}`);

  // the fast path must still repair a deleted .gitignore (the write path's
  // fail-closed invariant), without rewriting the store
  const gi = path.join(root, '.vscode', 'mrvc', '.gitignore');
  fs.rmSync(gi, { force: true });
  renames = 0;
  fs.renameSync = function (from, to, ...rest) {
    if (String(to) === outputHistoryPath(root) || String(from).includes('output-history.json')) renames++;
    return origRename.call(fs, from, to, ...rest);
  };
  try {
    recordWrittenFilesWithHashes(root, buildDir, new Map([['src/main.o', fakeSha]]));
  } finally {
    fs.renameSync = origRename;
  }
  check('the no-rewrite fast path restores a deleted .gitignore', fs.existsSync(gi) && fs.readFileSync(gi, 'utf-8').includes('output-history.json'));
  check('restoring .gitignore does not rewrite the history store', renames === 0, `renames=${renames}`);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

// ---------- 5. recordBuildOutputs reads a changed file only once ----------
{
  const root = newProject();
  const buildDir = path.join(root, 'obj');
  fs.mkdirSync(path.join(buildDir, 'src'), { recursive: true });
  const abs = path.join(buildDir, 'src', 'main.o');
  fs.writeFileSync(abs, 'before');
  const rels = ['src/main.o'];
  const snap = snapshotExistingOutputs(buildDir, rels);
  // rewrite with a different size => stat alone proves it was touched
  fs.writeFileSync(abs, 'after-changed-size');
  const orig = fs.readFileSync;
  let targetReads = 0;
  fs.readFileSync = function (p, ...rest) {
    if (String(p) === abs) targetReads++;
    return orig.call(fs, p, ...rest);
  };
  try {
    recordBuildOutputs(root, buildDir, rels, snap);
  } finally {
    fs.readFileSync = orig;
  }
  // the stat proves the change; the only read left is recordWrittenFiles'
  // own hash of the touched file (the old code hashed once more before the
  // comparison, so anything above 1 is the regression this guards)
  check('recordBuildOutputs reads a stat-changed output at most once', targetReads <= 1, `reads=${targetReads}`);
  const hist = loadDirHistory(root, fs.realpathSync.native(buildDir));
  check('the changed output is recorded as touched', hist.files.has('src/main.o'), JSON.stringify([...hist.files.keys()]));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

// ---------- 6. Cproject.sourceEntries cache invalidates on exclude/include ----------
{
  const root = newProject();
  const cp = Cproject.load(root, { repairProject: false });
  const before = cp.sourceEntries.find((e) => e.name === '')?.excluding ?? [];
  check('fixture starts without exclusions', before.length === 0, JSON.stringify(before));
  cp.excludeResource('src/main.c');
  const after = cp.sourceEntries.find((e) => e.name === '')?.excluding ?? [];
  check('exclusion is visible through the cached getter', after.some((t) => t.toLowerCase() === 'src/main.c'), JSON.stringify(after));
  cp.includeResource('src/main.c');
  const back = cp.sourceEntries.find((e) => e.name === '')?.excluding ?? [];
  check('re-include is visible through the cached getter', !back.some((t) => t.toLowerCase() === 'src/main.c'), JSON.stringify(back));
  // callers receive a fresh array: mutating it must not poison the cache
  const names = cp.configurationNames;
  names.push('bogus');
  check('configurationNames returns a defensive copy', !cp.configurationNames.includes('bogus'), JSON.stringify(cp.configurationNames));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

// ---------- 7. unscannableLinkedTarget: O(1) readability probe ----------
{
  const root = newProject();
  const empty = path.join(root, 'emptydir');
  fs.mkdirSync(empty);
  check('unscannable: missing directory is refused', unscannableLinkedTarget(path.join(root, 'missing')) === true);
  check('unscannable: a regular file is refused', unscannableLinkedTarget(path.join(root, '.cproject')) === true);
  check('unscannable: an empty readable directory is scannable', unscannableLinkedTarget(empty) === false);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

// ---------- 8. folder-type removal filter also hides a same-named FILE ----------
{
  const root = newProject();
  fs.writeFileSync(path.join(root, 'foo.c'), 'int foo(void){return 0;}\n');
  fs.writeFileSync(path.join(root, 'bar.c'), 'int bar(void){return 0;}\n');
  fs.mkdirSync(path.join(root, 'Gone'));
  fs.writeFileSync(path.join(root, 'Gone', 'g.c'), 'int g(void){return 0;}\n');
  // type 10 = folder removal; "foo.c" exists on disk as a regular FILE
  appendRemovedResource(root, '', 'foo.c', true);
  // a real folder removal still prunes its whole subtree
  appendRemovedResource(root, '', 'Gone', true);
  const cp = Cproject.load(root, { repairProject: false });
  const names = [];
  for (const files of scanSources(cp).values()) for (const f of files) names.push(f.logicName);
  check(
    'a folder filter hides a same-named file on disk',
    !names.includes('foo.c') && names.includes('bar.c'),
    JSON.stringify(names)
  );
  check('a folder filter still prunes its real subtree', !names.includes('Gone/g.c'), JSON.stringify(names));
  const incl = [];
  for (const files of scanSources(cp, { includeExcluded: true }).values()) for (const f of files) incl.push(f.logicName);
  check(
    'removed resources stay hidden with includeExcluded (IntelliSense)',
    !incl.includes('foo.c') && !incl.includes('Gone/g.c'),
    JSON.stringify(incl)
  );
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

// ---------- 9. linked-output cache freshness: content, not mtime+size ----------
{
  const root = newProject();
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-p1-link-'));
  fs.mkdirSync(path.join(target, 'src'));
  fs.writeFileSync(path.join(target, 'src', 'real.c'), 'int real(void){return 0;}\n');
  fs.writeFileSync(path.join(target, 'other.c'), 'int other(void){return 0;}\n');
  const fixed = new Date('2020-01-01T00:00:00Z');
  const writeCproject = (config) => {
    const p = path.join(target, '.cproject');
    fs.writeFileSync(p, SIMPLE_CPROJECT.replace(/name="obj"/g, `name="${config}"`));
    // same size for both spellings, and the SAME timestamp: an mtime+size
    // cache cannot tell these two files apart
    fs.utimesSync(p, fixed, fixed);
  };
  writeCproject('src');
  fs.writeFileSync(
    path.join(root, '.project'),
    '<?xml version="1.0"?><projectDescription><name>P1</name><linkedResources>' +
      `<link><name>Sub</name><type>2</type><location>${target.replace(/\\/g, '/')}</location></link>` +
      '</linkedResources></projectDescription>'
  );
  const names = (cp) => {
    const out = [];
    for (const files of scanSources(cp).values()) for (const f of files) out.push(f.logicName);
    return out;
  };
  const n1 = names(Cproject.load(root, { repairProject: false }));
  check(
    'linked output dir (src) is skipped, sibling sources are found',
    !n1.includes('Sub/src/real.c') && n1.includes('Sub/other.c'),
    JSON.stringify(n1)
  );
  const cproj = path.join(target, '.cproject');
  const st1 = fs.statSync(cproj);
  writeCproject('obj'); // different <cconfiguration> name, byte-for-byte same size
  fs.mkdirSync(path.join(target, 'obj'));
  fs.writeFileSync(path.join(target, 'obj', 'junk.c'), 'int junk(void){return 0;}\n');
  const st2 = fs.statSync(cproj);
  check(
    'same-size rewrite kept the fixture mtime+size identical',
    st1.size === st2.size && st1.mtimeMs === st2.mtimeMs,
    `size ${st1.size}/${st2.size} mtime ${st1.mtimeMs}/${st2.mtimeMs}`
  );
  const n2 = names(Cproject.load(root, { repairProject: false }));
  check(
    'linked-output cache keys on content, not mtime+size',
    n2.includes('Sub/src/real.c') && !n2.includes('Sub/obj/junk.c'),
    JSON.stringify(n2)
  );
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

// ---------- 10. generator hashes its own buffer, never reads output back ----------
{
  const root = newProject({ 'src/a': 2 });
  const cp = Cproject.load(root, { repairProject: false });
  const buildDir = path.resolve(path.join(root, cp.configName));
  fs.mkdirSync(buildDir, { recursive: true });
  const orig = fs.readFileSync;
  let outputReads = 0;
  fs.readFileSync = function (p, ...rest) {
    let s;
    try {
      s = path.resolve(String(p));
    } catch {
      s = String(p);
    }
    if (s === buildDir || s.startsWith(buildDir + path.sep)) outputReads++;
    return orig.call(fs, p, ...rest);
  };
  let gen;
  try {
    gen = generateMakefiles(cp, TC_STUB, {});
  } finally {
    fs.readFileSync = orig;
  }
  check('generateMakefiles does not read its own outputs back', outputReads === 0, `reads=${outputReads}`);
  const hist = loadDirHistory(root, fs.realpathSync.native(buildDir));
  const bad = [];
  for (const abs of gen.files) {
    const rel = path.relative(buildDir, abs).split(path.sep).join('/');
    const sha = createHash('sha256').update(orig.call(fs, abs)).digest('hex');
    if (hist.files.get(rel) !== sha) bad.push(rel);
  }
  check(
    'recorded makefile hashes equal the exact bytes written',
    gen.files.length > 0 && bad.length === 0,
    `files=${gen.files.length} mismatched=${JSON.stringify(bad)}`
  );
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

// ---------- 11. P3 follow-up guards (type check, single-read same-stat change, recordDirOwned .gitignore) ----------
{
  const root = newProject();
  const buildDir = path.join(root, 'obj');
  fs.mkdirSync(path.join(buildDir, 'sub'), { recursive: true });
  const regular = path.join(buildDir, 'ok.o');
  fs.writeFileSync(regular, 'before12');
  const fakeSha = 'b'.repeat(64);
  // non-regular entries (missing file, directory) must not enter output-history
  recordWrittenFilesWithHashes(
    root,
    buildDir,
    new Map([
      ['ok.o', fakeSha],
      ['missing.o', fakeSha],
      ['sub', fakeSha],
    ])
  );
  const hist1 = loadDirHistory(root, fs.realpathSync.native(buildDir));
  check(
    'prehashed record skips missing files and directories (regular files only)',
    hist1.files.get('ok.o') === fakeSha && !hist1.files.has('missing.o') && !hist1.files.has('sub'),
    JSON.stringify([...hist1.files.keys()])
  );

  // same mtime + same size + DIFFERENT content: recordBuildOutputs reads the file once, not twice
  const fixed = new Date('2021-01-01T00:00:00Z');
  fs.utimesSync(regular, fixed, fixed);
  const snap = snapshotExistingOutputs(buildDir, ['ok.o']);
  fs.writeFileSync(regular, 'after_12'); // exact same byte length (8)
  fs.utimesSync(regular, fixed, fixed); // exact same mtime
  const origRead = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function (p, ...rest) {
    if (String(p) === regular) reads++;
    return origRead.call(fs, p, ...rest);
  };
  try {
    recordBuildOutputs(root, buildDir, ['ok.o'], snap);
  } finally {
    fs.readFileSync = origRead;
  }
  const wantSha = createHash('sha256').update('after_12').digest('hex');
  const hist2 = loadDirHistory(root, fs.realpathSync.native(buildDir));
  check('same-mtime same-size content change reads target once', reads === 1, `reads=${reads}`);
  check('same-mtime same-size content change records the new hash', hist2.files.get('ok.o') === wantSha, hist2.files.get('ok.o'));

  // recordDirOwned early-return still restores a deleted .gitignore without rewriting the store
  const gi = path.join(root, '.vscode', 'mrvc', '.gitignore');
  fs.rmSync(gi, { force: true });
  const origRename = fs.renameSync;
  let renames = 0;
  fs.renameSync = function (from, to, ...rest) {
    if (String(to) === outputHistoryPath(root) || String(from).includes('output-history.json')) renames++;
    return origRename.call(fs, from, to, ...rest);
  };
  try {
    recordDirOwned(root, buildDir);
  } finally {
    fs.renameSync = origRename;
  }
  check('recordDirOwned early-return restores a deleted .gitignore', fs.existsSync(gi) && fs.readFileSync(gi, 'utf-8').includes('output-history.json'));
  check('recordDirOwned early-return does not rewrite the history store', renames === 0, `renames=${renames}`);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

// ---------- 12. Final-review P3 guards (linked <toolChain> parity + read-to-skip store self-heal) ----------
{
  // Finding 1: a linked target whose .cproject lacks <toolChain> is rejected by
  // Cproject.load and must NOT have its same-named dir skipped as build output
  const root = newProject();
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-p1-notc-'));
  fs.mkdirSync(path.join(target, 'out'));
  fs.writeFileSync(path.join(target, 'out', 'keep.c'), 'int keep(void){return 0;}\n');
  fs.writeFileSync(
    path.join(target, '.cproject'),
    '<?xml version="1.0"?><cproject><cconfiguration id="x" name="out">' +
      '<storageModule moduleId="cdtBuildSystem"><configuration id="x" name="out"/></storageModule>' +
      '</cconfiguration></cproject>'
  );
  fs.writeFileSync(
    path.join(root, '.project'),
    '<?xml version="1.0"?><projectDescription><name>P1</name><linkedResources>' +
      `<link><name>Lib</name><type>2</type><location>${target.replace(/\\/g, '/')}</location></link>` +
      '</linkedResources></projectDescription>'
  );
  const cp = Cproject.load(root, { repairProject: false });
  const names = [];
  for (const files of scanSources(cp).values()) for (const f of files) names.push(f.logicName);
  check('linked .cproject without <toolChain> does not skip its same-named dir', names.includes('Lib/out/keep.c'), JSON.stringify(names));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}
{
  // Finding 2: if output-history.json vanishes or is truncated externally right
  // after readHistoryStoreWithMeta reads it, the no-op skip branch detects the
  // change via historyFileStillIntact and self-heals via writeHistoryStore
  for (const mode of ['delete', 'truncate']) {
    const root = newProject();
    const buildDir = path.join(root, 'obj');
    fs.mkdirSync(buildDir, { recursive: true });
    const obj = path.join(buildDir, 'main.o');
    fs.writeFileSync(obj, 'bytes');
    const sha = 'c'.repeat(64);
    recordWrittenFilesWithHashes(root, buildDir, new Map([['main.o', sha]]));
    const storePath = outputHistoryPath(root);
    const origRead = fs.readFileSync;
    let sabotaged = false;
    fs.readFileSync = function (p, ...rest) {
      const res = origRead.call(fs, p, ...rest);
      if (!sabotaged && path.resolve(String(p)) === path.resolve(storePath)) {
        sabotaged = true;
        if (mode === 'delete') fs.unlinkSync(storePath);
        else fs.truncateSync(storePath, 4);
      }
      return res;
    };
    try {
      recordWrittenFilesWithHashes(root, buildDir, new Map([['main.o', sha]]));
    } finally {
      fs.readFileSync = origRead;
    }
    const healed = loadDirHistory(root, fs.realpathSync.native(buildDir));
    check(
      `read-to-skip external ${mode} self-heals output-history.json`,
      sabotaged && fs.existsSync(storePath) && healed.files.get('main.o') === sha,
      `sabotaged=${sabotaged} exists=${fs.existsSync(storePath)} hash=${healed.files.get('main.o')}`
    );
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
}

console.log(failures ? `\n${failures} FAILURES` : '\nall P1 performance guards passed');
process.exit(failures ? 1 : 0);
