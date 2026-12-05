/*
 * makefile dollar escaping / generator hardening regression.
 *
 * round16 P2 #15 / P3 #75: a user-supplied `$` (an -I/-L/-T/-D path, a macro
 * value) must reach the shell as ONE literal dollar — escapeMakeDollars emits
 * `\$$` (make: `$$` becomes `$`, sh: `\$` becomes a literal `$`). A backslash
 * directly before such a `$` cannot be carried through both layers and is
 * refused, and make FUNCTION calls (`$(shell …)`, `$(eval …)`, `$(call …)`, …)
 * in project data are refused by name — they execute at build time.
 * make-SYNTAX tokens ($@, $(NAME), …) stay verbatim: "Generate Assembly
 * Listing" writes -Wa,-adhlns="$@.lst".
 *
 * round16 P2 #2 / P3 #26: artifact name/prefix/extension carrying `=` or `:`
 * is refused by the generator with a readable error (make cannot parse
 * `a=b.elf` / `a:b.elf` rule words).
 * round16 P3 #74: multi-line pre/post-build steps become one tab-indented
 * recipe line each; single-line output stays byte-identical.
 * round16 P3 #27: dependency-file targets use -MQ"$(subst %,\%,$(@))" — proved
 * with the real MRS make on `a#b.c` and `d%1/m.c`: the second make parses the
 * .d files and a touched header recompiles both objects.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const testEnv = require('./test-env.js');
const { spawnSync } = require('child_process');
const { escapeMakeDollars, generateMakefiles } = require('../out/core/makefile.js');
const { Cproject } = require('../out/core/cproject.js');

let failures = 0;
const check = (name, cond, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) {
    failures++;
    if (detail) console.log(`      ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
  }
};

const TC_STUB = {
  name: 'GCC12', dir: '', prefix: 'riscv-none-elf-',
  compilerC: 'riscv-none-elf-gcc', compilerCpp: 'riscv-none-elf-g++',
  linkerC: 'riscv-none-elf-gcc', linkerCpp: 'riscv-none-elf-g++',
  debugger: 'riscv-none-elf-gdb', objcopy: 'riscv-none-elf-objcopy',
  objdump: 'riscv-none-elf-objdump', size: 'riscv-none-elf-size',
};

/** a minimal project (root sourceEntries, one linker tool so outputPrefix is
 *  stored where MRS stores it, one builder for the build-step attributes) */
const SIMPLE_CPROJECT =
  '<?xml version="1.0"?><cproject><cconfiguration id="x" name="obj">' +
  '<storageModule moduleId="cdtBuildSystem" version="4.0.0"><configuration id="x" name="obj">' +
  '<folderInfo><toolChain superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.toolchain.elf.release">' +
  '<tool superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.tool.c.linker" id="linker"/>' +
  '<builder id="builder"/>' +
  '<sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries>' +
  '</toolChain></folderInfo></configuration></storageModule></cconfiguration></cproject>';

/** fresh project under os.tmpdir() — never the suites' shared .scratch dirs */
function newProject(displayName) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-mk-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.project'),
    `<?xml version="1.0"?><projectDescription><name>${displayName}</name></projectDescription>`
  );
  fs.writeFileSync(path.join(dir, '.cproject'), SIMPLE_CPROJECT);
  fs.writeFileSync(path.join(dir, 'src', 'main.c'), 'int main(void){return 0;}\n');
  return dir;
}

const readText = (p) => fs.readFileSync(p, 'utf8');
const normalizeEol = (s) => s.replace(/\r\n/g, '\n');
const removeTree = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });

/**
 * A real MRS GNU make plus one installed RISC-V gcc, for the dynamic checks.
 * Resolves through the shared tools/test-env.js contract (MRVC_TEST_MRS2/MRS3,
 * MRVC_TEST_MAKE, platform conventional roots); legacy MRS1 layout is probed
 * only when MRVC_TEST_LEGACY !== '0' and no explicit override was set.
 * Undefined when this host has no MRS.
 */
function findRealToolchain() {
  const fromInstall = (toolchains) =>
    (toolchains || []).find((tc) => tc && tc.compilerC && fs.existsSync(tc.compilerC) && /gcc/i.test(tc.compilerC));
  const withEnv = (found) => {
    const dirs = [path.dirname(found.make), path.dirname(found.toolchain.compilerC)];
    found.env = { ...process.env, PATH: dirs.join(path.delimiter) + path.delimiter + (process.env.PATH || '') };
    return found;
  };
  const { locateInstall, resolveMakeExe } = require('../out/core/toolchain.js');
  for (const kind of ['mrs2', 'mrs3']) {
    const root = testEnv.mrs(kind);
    if (!root) continue;
    try {
      const inst = locateInstall(root);
      if (!inst) continue;
      const make = testEnv.make(kind) ?? resolveMakeExe(inst);
      const toolchain = fromInstall(inst.toolchains);
      if (make && fs.existsSync(make) && toolchain) return withEnv({ make, toolchain });
    } catch {
      // try next generation
    }
  }
  const hasExplicitOverride = !!(
    process.env.MRVC_TEST_MRS2 ||
    process.env.MRVC_TEST_MRS3 ||
    process.env.MRS2_HOME ||
    process.env.MRS3_HOME ||
    process.env.MRVC_TEST_MAKE
  );
  if (!testEnv.legacyEnabled() || hasExplicitOverride) return undefined;
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const roots = [
    process.env.MRVC_MRS_ROOT,
    'C:/MounRiver/MounRiver_Studio',
    'D:/MounRiver/MounRiver_Studio',
  ].filter(Boolean);
  for (const root of roots) {
    const make = path.join(root, 'toolchain', 'Build Tools', 'bin', 'make' + suffix);
    if (!fs.existsSync(make)) continue;
    const tcBase = path.join(root, 'toolchain');
    let entries = [];
    try {
      entries = fs.readdirSync(tcBase);
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!/^RISC-V Embedded GCC/i.test(ent)) continue;
      const bin = path.join(tcBase, ent, 'bin');
      let names = [];
      try {
        names = fs.readdirSync(bin);
      } catch {
        continue;
      }
      const gccName = names.find((n) => /gcc(\.exe)?$/.test(n));
      if (!gccName) continue;
      const prefix = gccName.replace(/gcc(\.exe)?$/, '');
      const tool = (n) => path.join(bin, prefix + n + suffix);
      const toolchain = {
        name: /GCC12/i.test(ent) ? 'GCC12' : 'GCC8',
        dir: path.dirname(bin),
        compilerC: path.join(bin, gccName),
        compilerCpp: tool('g++'),
        linkerC: path.join(bin, gccName),
        linkerCpp: tool('g++'),
        debugger: tool('gdb'),
        objcopy: tool('objcopy'),
        objdump: tool('objdump'),
        size: tool('size'),
        prefix,
      };
      return withEnv({ make, toolchain });
    }
  }
  return undefined;
}

// ---------- 1. user text: a bare `$` becomes \$$ (one literal dollar) ----------
check('single user $ carries one literal dollar', escapeMakeDollars('-IC:/a$b') === '-IC:/a\\$$b');
check('several user $ each carry one literal dollar', escapeMakeDollars('$x$y$') === '\\$$x\\$$y\\$$');
check('no $ is a no-op', escapeMakeDollars('-Os -g') === '-Os -g');

// ---------- 1b. make functions / unrepresentable $ are refused (round16 P2 #15 / P3 #75) ----------
for (const [src, token] of [
  ['-DX=$(shell echo PWNED)', '$(shell echo PWNED)'],
  ['-D$(eval X:=1)', '$(eval X:=1)'],
  ['$(call myFn,1)', '$(call myFn,1)'],
  ['-D$(foreach v,a,b)', '$(foreach v,a,b)'],
]) {
  let msg = '';
  try {
    escapeMakeDollars(src);
  } catch (e) {
    msg = e.message;
  }
  check(`make function refused with the token named: ${src}`, msg.includes('make function') && msg.includes(token));
}
{
  let threw = false;
  try {
    escapeMakeDollars('a\\$b');
  } catch {
    threw = true;
  }
  check('backslash directly before a literal $ is refused', threw);
}

// ---------- 2. make tokens: preserved verbatim ----------
check('$@ survives (assm listing)', escapeMakeDollars('-Wa,-adhlns="$@.lst"') === '-Wa,-adhlns="$@.lst"');
check('$< survives', escapeMakeDollars('-MT"$<"') === '-MT"$<"');
check('$^ survives', escapeMakeDollars('-flto $^') === '-flto $^');
check('$* survives', escapeMakeDollars('$*.d') === '$*.d');
check('$? survives', escapeMakeDollars('$?') === '$?');
check('$(VAR) survives', escapeMakeDollars('-D$(USER_DEFINE)') === '-D$(USER_DEFINE)');
check('${VAR} survives', escapeMakeDollars('${FLAGS}') === '${FLAGS}');

// ---------- 3. a realistic mixed option string ----------
check(
  'mixed: only user dollars move',
  escapeMakeDollars('-IC:/lit$eral -Wa,-adhlns="$@.lst" -D$(USER_DEFINE)') === '-IC:/lit\\$$eral -Wa,-adhlns="$@.lst" -D$(USER_DEFINE)'
);

// ---------- 3b. user # in path: escaped to \# so make never truncates as comment (round13 P3 #13) ----------
{
  const dir = newProject('Hash');
  fs.writeFileSync(path.join(dir, 'src', 'a#b.c'), 'int f(void){return 0;}\n');
  generateMakefiles(Cproject.load(dir, { repairProject: false }), TC_STUB);
  const sub = readText(path.join(dir, 'obj', 'src', 'subdir.mk'));
  check('round13 #13: # in source filename is escaped in subdir.mk', sub.includes('src/a\\#b.c') && sub.includes('./src/a\\#b.o'));
  removeTree(dir);
}

// ---------- 3c. round14 #3 & #4 / round15 #1-#3 / round16 #2: escaped rule
// words for `#`/`%` build identities and `%` dirs; unsafe identities refuse ----------
{
  const dir = newProject('R14');
  fs.mkdirSync(path.join(dir, 'pct%dir'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'pct%dir', 'main.c'), 'int main(void){return 0;}\n');
  {
    const cp = Cproject.load(dir, { repairProject: false });
    cp.setBuildIdentity({ artifactName: 'fw#1%v' });
    cp.save();
  }
  generateMakefiles(Cproject.load(dir, { repairProject: false }), TC_STUB);
  const mk = readText(path.join(dir, 'obj', 'makefile'));
  const sub = readText(path.join(dir, 'obj', 'pct%dir', 'subdir.mk'));
  check(
    'round15 #1: # and % in targetName escape % only on LHS explicit rule targets and keep raw % in prereqs & quoted recipes',
    mk.includes('main-build: fw\\#1%v.elf') &&
      mk.includes('fw\\#1%v.hex') &&
      mk.includes('fw\\#1\\%v.elf: $(OBJS)') &&
      mk.includes('fw\\#1\\%v.hex: fw\\#1%v.elf') &&
      mk.includes('-o "fw#1%v.elf"') &&
      /^clean:\r?\n\t-\$\(RM\).*fw\\#1%v\.elf/m.test(mk)
  );
  check(
    'round15 #2: % in dir path emits explicit per-file rule instead of broken dual-% pattern rule',
    !sub.includes('pct\\%dir/%.o:') && sub.includes('pct\\%dir/main.o: ../pct%dir/main.c')
  );
  // shell injection in artifactName rejected during generation
  {
    const badCp = Cproject.load(dir, { repairProject: false });
    badCp.setBuildIdentity({ artifactName: 'bad;rm' });
    let threwBad = false;
    try {
      generateMakefiles(badCp, TC_STUB);
    } catch {
      threwBad = true;
    }
    check('round14 #3: shell injection in artifactName refuses makefile generation', threwBad);
  }
  // round15 #3 / round16 #2: unsafe artifactExtension rejected by generator guard
  for (const badExt of ['e#x', 'e%x', 'e:x', 'e=x']) {
    const extCp = Cproject.load(dir, { repairProject: false });
    extCp.setBuildIdentity({ artifactExtension: badExt });
    let threwExt = false;
    try {
      generateMakefiles(extCp, TC_STUB);
    } catch {
      threwExt = true;
    }
    check(`round15 #3: unsafe artifactExtension (${badExt}) refuses makefile generation`, threwExt);
  }
  // If MRS GNU Make is present on this host, verify `make -n all` actually parses both `%` target and `%` dir
  {
    const rt = findRealToolchain();
    if (rt) {
      const mres = spawnSync(rt.make, ['-n', 'all'], { cwd: path.join(dir, 'obj'), encoding: 'utf8', env: rt.env });
      check(
        'round15 #1/#2 (real make -n all): fw#1%v target and pct%dir/main.c parse with exit 0',
        mres.status === 0
      );
      if (mres.status !== 0) console.log('make -n stderr:', mres.stderr);
    } else {
      console.log('SKIP  round15 #1/#2 real make -n check (no MRS make.exe found on host)');
    }
  }
  removeTree(dir);
}

// ---------- 4. pipeline: the commonOptions string (target/optimization/
// warnings/debugging "other" user text) must go through the same escaping —
// a real generateMakefiles run on an LED scratch copy with `$` in
// target.other (previously it reached the recipe raw and make swallowed it)
// ----------
{
  const LED_PROJ = testEnv.evtProject('CH585', 'LED');
  if (LED_PROJ) {
    const scratch = path.join(__dirname, '..', '.scratch', 'dollar-common');
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.mkdirSync(path.join(scratch, 'src'), { recursive: true });
    for (const f of ['.project', '.cproject']) fs.copyFileSync(path.join(LED_PROJ, f), path.join(scratch, f));
    // round18 gate: materialize the copied EVT tree's PARENT-linked SRC dirs
    const { readProjectFile: readPfMaterialize } = require('../out/core/projectFile.js');
    for (const l of readPfMaterialize(scratch).linkedResources) fs.mkdirSync(l.location, { recursive: true });
    fs.writeFileSync(path.join(scratch, 'src', 'main.c'), 'int main(void){return 0;}\n');
    const cp = Cproject.load(scratch);
    cp.setOptionValue('target.other', '-flto-partition=$foo');
    cp.save();
    const goldenTc = () => ({
      name: 'GCC8',
      dir: '',
      compilerC: 'riscv-none-embed-gcc',
      compilerCpp: 'riscv-none-embed-g++',
      linkerC: 'riscv-none-embed-gcc',
      linkerCpp: 'riscv-none-embed-g++',
      debugger: 'riscv-none-embed-gdb',
      objcopy: 'riscv-none-embed-objcopy',
      objdump: 'riscv-none-embed-objdump',
      size: 'riscv-none-embed-size',
      prefix: 'riscv-none-embed-',
    });
    generateMakefiles(cp, goldenTc());
    const mk = readText(path.join(scratch, 'obj', 'makefile'));
    check('pipeline: common options escaped (target.other $ carries a literal dollar)', mk.includes('-flto-partition=\\$$foo'));
    check('pipeline: no bare user $ left in the common string', !mk.includes('=$foo'));
    // picolibc must reach the generated LDFLAGS (round37 P2): MRS2 replaces
    // the nano/float branch with __<variant>_vfprintf defsyms + picolibc.specs
    cp.setOptionValue('c.linker.picolibc', 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.c.linker.picolibc.minimal');
    cp.save();
    generateMakefiles(cp, goldenTc());
    const mkP = readText(path.join(scratch, 'obj', 'makefile'));
    check(
      'pipeline: picolibc minimal reaches the link flags',
      mkP.includes('vfprintf=__m_vfprintf') && mkP.includes('vfscanf=__m_vfscanf') && mkP.includes('--specs=picolibc.specs')
    );
    check('pipeline: picolibc suppresses nano specs', !mkP.includes('--specs=nano.specs'));
    const subMk = path.join(scratch, 'obj', 'src', 'subdir.mk');
    const subMkText = fs.existsSync(subMk) ? readText(subMk) : '';
    check(
      'pipeline: picolibc specs reach the COMPILE rule (round38 P2)',
      subMkText.includes('--specs=picolibc.specs') && !subMkText.includes('--specs=nano.specs')
    );
  } else {
    console.log('SKIP  4. pipeline common-escaping (no real LED tree found)');
  }
}

// ---------- 5. build identity guard: `=` / `:` refused (round16 P2 #2 / P3 #26) ----------
{
  const cases = [
    ['artifactName "a=b"', (cp) => cp.setBuildIdentity({ artifactName: 'a=b' }), 'a=b.elf'],
    ['artifactName "a:b"', (cp) => cp.setBuildIdentity({ artifactName: 'a:b' }), 'a:b.elf'],
    ['outputPrefix "pre="', (cp) => cp.setBuildIdentity({ outputPrefix: 'pre=' }), 'pre=Ident.elf'],
    ['outputPrefix "pre:"', (cp) => cp.setBuildIdentity({ outputPrefix: 'pre:' }), 'pre:Ident.elf'],
    ['artifactExtension "e=x"', (cp) => cp.setBuildIdentity({ artifactExtension: 'e=x' }), 'Ident.e=x'],
  ];
  for (const [label, mutate, identity] of cases) {
    const dir = newProject('Ident');
    const cp = Cproject.load(dir, { repairProject: false });
    mutate(cp);
    cp.save();
    let msg = '';
    try {
      generateMakefiles(Cproject.load(dir, { repairProject: false }), TC_STUB);
    } catch (e) {
      msg = e.message;
    }
    check(
      `generator refuses ${label} with a readable identity error`,
      msg.includes('unsafe build artifact identity') && msg.includes(identity),
      msg
    );
    removeTree(dir);
  }
}

// ---------- 6. pre/post build steps: multi-line recipes + make-function
// refusal (round16 P3 #74 / P2 #15) ----------
{
  // single-line steps stay byte-identical to the old output
  {
    const dir = newProject('StepsOne');
    const cp = Cproject.load(dir, { repairProject: false });
    cp.setBuildIdentity({ prebuildStep: 'echo hello', prebuildAnnounce: 'pre note', postbuildStep: 'python post.py' });
    cp.save();
    generateMakefiles(Cproject.load(dir, { repairProject: false }), TC_STUB);
    const mk = normalizeEol(readText(path.join(dir, 'obj', 'makefile')));
    check(
      'single-line build steps stay byte-identical',
      mk.includes('\npre-build:\n\t-@echo pre note\n\techo hello\n') &&
        mk.includes('\t-@echo Executing post-build steps\n\t-python post.py\n')
    );
    removeTree(dir);
  }
  // a multi-line step becomes one tab-indented recipe line per line
  {
    const dir = newProject('Steps');
    const cp = Cproject.load(dir, { repairProject: false });
    cp.setBuildIdentity({ prebuildStep: 'echo FIRST\n echo SECOND', postbuildStep: 'echo P1\r\necho P2' });
    cp.save();
    generateMakefiles(Cproject.load(dir, { repairProject: false }), TC_STUB);
    const mk = normalizeEol(readText(path.join(dir, 'obj', 'makefile')));
    check(
      'multi-line pre-build step: one tab-indented recipe line per line',
      mk.includes('\npre-build:\n\t-@echo Executing pre-build steps\n\techo FIRST\n\techo SECOND\n')
    );
    check(
      'multi-line post-build step keeps the - (ignore-error) prefix per line',
      mk.includes('\t-@echo Executing post-build steps\n\t-echo P1\n\t-echo P2\n')
    );
    const rt = findRealToolchain();
    if (rt) {
      const r = spawnSync(rt.make, ['-n', 'all'], { cwd: path.join(dir, 'obj'), encoding: 'utf8', env: rt.env });
      check('real make parses the multi-line build steps (make -n all exits 0)', r.status === 0, r.stderr);
    } else {
      console.log('SKIP  multi-line build-step real make check (no MRS make.exe found on host)');
    }
    removeTree(dir);
  }
  // make functions in step/announce text are refused, with the token named
  for (const [label, identity, token] of [
    ['prebuildStep', { prebuildStep: 'echo $(wildcard *.c)' }, '$(wildcard *.c)'],
    ['postbuildStep', { postbuildStep: 'echo $(shell echo PWNED)' }, '$(shell echo PWNED)'],
    ['prebuildAnnounce', { prebuildStep: 'echo ok', prebuildAnnounce: '$(shell echo HI)' }, '$(shell echo HI)'],
  ]) {
    const dir = newProject('StepsBad');
    const cp = Cproject.load(dir, { repairProject: false });
    cp.setBuildIdentity(identity);
    cp.save();
    let msg = '';
    try {
      generateMakefiles(Cproject.load(dir, { repairProject: false }), TC_STUB);
    } catch (e) {
      msg = e.message;
    }
    check(`${label} with a make function is refused and names the token`, msg.includes('make function') && msg.includes(token), msg);
    removeTree(dir);
  }
  // compiler define text goes through the same gate
  {
    const dir = newProject('DefsBad');
    const cp = Cproject.load(dir, { repairProject: false });
    cp.addToListOption('c.compiler.defs', 'X=$(shell echo PWNED)');
    cp.save();
    let msg = '';
    try {
      generateMakefiles(Cproject.load(dir, { repairProject: false }), TC_STUB);
    } catch (e) {
      msg = e.message;
    }
    check('defines carrying $(shell …) refuse generation', msg.includes('make function') && msg.includes('$(shell echo PWNED)'), msg);
    removeTree(dir);
  }
  // round16 follow-up: GNU make pairs `$$` left to right — an ODD run
  // (three dollars) still starts a make function, and a make-escaped `$$(`
  // becomes a SHELL command substitution in an unquoted/double-quoted
  // option, so both are refused in option text.
  for (const [label, text] of [
    ['three dollars before a make function', '$$$(shell echo PWNED)'],
    ['two dollars before a shell substitution', '$$(touch PWNED)'],
    ['four dollars before a shell substitution', '$$$$(shell echo PWNED)'],
  ]) {
    let msg = '';
    try {
      escapeMakeDollars(text);
    } catch (e) {
      msg = e.message;
    }
    check(`option text refuses ${label}`, msg.includes('unsafe make option text'), msg);
  }
  // second external review: an odd `$` run before `{`/`(` makes the opener
  // literal to make, but everything INSIDE it is still scanned by make —
  // `$${a$(shell …)}` runs the function and `$${x:-$$(cmd)}` reaches sh as a
  // command substitution after the `$$` fold. The validation scan must resume
  // inside the escaped opener instead of skipping the swallowed match.
  for (const [label, text, want] of [
    ['a nested make function inside an escaped brace', '$${a$(shell echo PWNED)}', 'make function'],
    ['a nested shell substitution inside an escaped brace', '$${a$$(echo PWNED)}', 'command substitution'],
    ['a shell substitution in a default-value expansion', '$${x:-$$(echo PWNED)}', 'command substitution'],
  ]) {
    let msg = '';
    try {
      escapeMakeDollars(text);
    } catch (e) {
      msg = e.message;
    }
    check(`option text refuses ${label}`, msg.includes('unsafe make option text') && msg.includes(want), msg);
  }
  check(
    'option text keeps a plain variable nested in an escaped brace',
    escapeMakeDollars('$${a$(USER_DEFINE)}') === '$${a$(USER_DEFINE)}'
  );
  check('option text keeps a plain variable reference', escapeMakeDollars('-DNAME=$(USER_DEFINE)') === '-DNAME=$(USER_DEFINE)');
  check('option text keeps a ${workspace_loc} macro', escapeMakeDollars('${workspace_loc:/x}') === '${workspace_loc:/x}');
  {
    const dir = newProject('DefsShellSub');
    const cp = Cproject.load(dir, { repairProject: false });
    cp.addToListOption('c.compiler.defs', 'X=$$(touch PWNED)');
    cp.save();
    let msg = '';
    try {
      generateMakefiles(Cproject.load(dir, { repairProject: false }), TC_STUB);
    } catch (e) {
      msg = e.message;
    }
    check('defines carrying a make-escaped shell substitution refuse generation', msg.includes('command substitution'), msg);
    removeTree(dir);
  }
  // build-step SCRIPT text is the one place `$$(…)` is intended
  {
    const dir = newProject('StepsShellOk');
    const cp = Cproject.load(dir, { repairProject: false });
    cp.setBuildIdentity({ prebuildStep: 'echo $$(date +%s)' });
    cp.save();
    let msg = '';
    try {
      generateMakefiles(Cproject.load(dir, { repairProject: false }), TC_STUB);
    } catch (e) {
      msg = e.message;
    }
    check('a build step keeps the intentional $$(date) shell substitution', msg === '', msg);
    removeTree(dir);
  }
  {
    const dir = newProject('StepsShellFn');
    const cp = Cproject.load(dir, { repairProject: false });
    cp.setBuildIdentity({ prebuildStep: 'echo $$$(shell id)' });
    cp.save();
    let msg = '';
    try {
      generateMakefiles(Cproject.load(dir, { repairProject: false }), TC_STUB);
    } catch (e) {
      msg = e.message;
    }
    check('a build step refuses the three-dollar make-function form', msg.includes('make function'), msg);
    removeTree(dir);
  }
  // second external review: the escaped `$$(…)` shell substitution may wrap a
  // REAL make function — make expands the inner `$(shell …)` at parse time
  // (even for `make -n`), so the nested reference must be refused.
  {
    const dir = newProject('StepsShellNestedFn');
    const cp = Cproject.load(dir, { repairProject: false });
    cp.setBuildIdentity({ prebuildStep: 'echo $$(echo $(shell echo PWNED))' });
    cp.save();
    let msg = '';
    try {
      generateMakefiles(Cproject.load(dir, { repairProject: false }), TC_STUB);
    } catch (e) {
      msg = e.message;
    }
    check('a build step refuses a make function nested in an escaped substitution', msg.includes('make function'), msg);
    removeTree(dir);
  }
  {
    const dir = newProject('StepsShellNestedVar');
    const cp = Cproject.load(dir, { repairProject: false });
    cp.setBuildIdentity({ prebuildStep: 'echo $$(echo $(USER_DEFINE))' });
    cp.save();
    let msg = '';
    try {
      generateMakefiles(Cproject.load(dir, { repairProject: false }), TC_STUB);
    } catch (e) {
      msg = e.message;
    }
    check('a build step keeps a plain variable nested in an escaped substitution', msg === '', msg);
    removeTree(dir);
  }
}

// ---------- 7. real make + sh: a literal $ in an option reaches the shell as $
// (round16 P3 #75) ----------
{
  const rt = findRealToolchain();
  if (!rt) {
    console.log('SKIP  real-make literal-$ end-to-end (no MRS make.exe found on host)');
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-dollar-e2e-'));
    const escaped = escapeMakeDollars('-I"a$b"');
    fs.writeFileSync(path.join(dir, 'makefile'), `all:\n\t@echo ${escaped}\n`);
    const r = spawnSync(rt.make, ['-f', 'makefile', 'all'], { cwd: dir, encoding: 'utf8', env: rt.env });
    // sh removes the quoting, so `echo -I"a$b"` prints -Ia$b — the point is
    // that `$b` is NOT expanded away (the old `$$` form printed just "-Ia")
    check(
      'real make + sh: a$b in an option reaches the shell as a$b (not "a")',
      r.status === 0 && r.stdout.trim() === '-Ia$b',
      `${JSON.stringify(r.stdout)} ${JSON.stringify(r.stderr)}`
    );
    removeTree(dir);
  }
}

// ---------- 8. dependency-file target quoting: -MQ + %-escaped $@
// (round16 P3 #27) — real make, `#` source and `%` directory ----------
{
  const rt = findRealToolchain();
  if (!rt) {
    console.log('SKIP  real-make .d target check for a#b.c / d%1/m.c (no MRS make + gcc found on host)');
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-dep-target-'));
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'd%1'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.project'), '<?xml version="1.0"?><projectDescription><name>DepTarget</name></projectDescription>');
    fs.writeFileSync(path.join(dir, '.cproject'), SIMPLE_CPROJECT);
    fs.writeFileSync(path.join(dir, 'src', 'h.h'), '#define H 1\n');
    fs.writeFileSync(path.join(dir, 'src', 'a#b.c'), '#include "h.h"\nint f(void){return H;}\n');
    fs.writeFileSync(path.join(dir, 'd%1', 'm.c'), '#include "../src/h.h"\nint g(void){return H;}\n');
    generateMakefiles(Cproject.load(dir, { repairProject: false }), rt.toolchain);
    const sub = readText(path.join(dir, 'obj', 'src', 'subdir.mk'));
    check('compile recipes use -MQ with a %-escaped $(@)', sub.includes('-MQ"$(subst %,\\%,$(@))"'));
    const objDir = path.join(dir, 'obj');
    const first = spawnSync(rt.make, ['src/a#b.o', 'd%1/m.o'], { cwd: objDir, encoding: 'utf8', env: rt.env });
    check('first build compiles a#b.c and d%1/m.c', first.status === 0, `${first.stdout}\n${first.stderr}`);
    const dHash = readText(path.join(objDir, 'src', 'a#b.d')).split('\n')[0];
    const dPct = readText(path.join(objDir, 'd%1', 'm.d')).split('\n')[0];
    check('# source: the .d target is escaped for make', dHash.includes('src/a\\#b.o:'), dHash);
    check('% directory: the .d target is escaped for make', dPct.includes('d\\%1/m.o:'), dPct);
    const upToDate = spawnSync(rt.make, ['-n', 'src/a#b.o', 'd%1/m.o'], { cwd: objDir, encoding: 'utf8', env: rt.env });
    check(
      'second make parses both .d files and reports the objects up to date',
      upToDate.status === 0 && !upToDate.stdout.includes('-MMD'),
      `${upToDate.status} ${upToDate.stdout}\n${upToDate.stderr}`
    );
    // stamp the header ahead of the objects: writing it immediately after the
    // build can land in the same timestamp tick, and make then reports both
    // objects up to date even though the dependency was read correctly
    const hh = path.join(dir, 'src', 'h.h');
    fs.writeFileSync(hh, '#define H 2\n');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(hh, future, future);
    const dry = spawnSync(rt.make, ['-n', 'src/a#b.o', 'd%1/m.o'], { cwd: objDir, encoding: 'utf8', env: rt.env });
    const out = dry.stdout + dry.stderr;
    check(
      'a touched header recompiles BOTH the # source and the % source',
      dry.status === 0 && out.includes('../src/a#b.c') && out.includes('../d%1/m.c'),
      out
    );
    removeTree(dir);
  }
}

console.log(failures ? `\n${failures} FAILURES` : '\nall makefile dollar-escaping tests passed');
process.exit(failures ? 1 : 0);
