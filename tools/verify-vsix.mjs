// Packaged-artifact guard: the repo's .vsix must be exactly what the current
// source produces. Run AFTER `node esbuild.js` && `npm run package`:
//
//   node tools/verify-vsix.mjs
//
// Checks (any failure → exit 1):
//   0. rebuild out/extension.js from src (node esbuild.js) FIRST — `npm run
//      package` does not run esbuild, so "edited src, forgot to rebuild" must
//      be caught here, otherwise a stale out/ would package and verify green
//   1. version coherence: package.json == package-lock.json == vsix filename
//   2. vsix extension/package.json deep-equals the repo package.json
//   3. vsix NLS files byte-equal the repo package.nls*.json
//   4. vsix changelog.md byte-equals CHANGELOG.md
//   5. out/extension.js is the esbuild bundle, not an 18KB tsc emit
//   6. vsix out/extension.js byte-equals the freshly rebuilt bundle
//   6b. same for the second entry: vsix mcp/mcp-server.js byte-equals the
//       freshly rebuilt MCP bundle (and never references the vscode module)
//   7. extension.vsixmanifest Identity Version/Publisher/Id match package.json
//   8. no source/docs/tools/node_modules entries leaked into the package
//
// The vsix is read with a minimal ZIP central-directory parser (zlib inflateRaw)
// so this script stays dependency-free.
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let failed = 0;
const check = (ok, label, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`);
  if (!ok) failed++;
};

// ---- minimal ZIP reader ----------------------------------------------------
function readZipEntries(buf) {
  // End Of Central Directory: scan the last 64KB for the 0x06054b50 signature
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip (no EOCD)');
  const count = buf.readUInt16LE(eocd + 10);
  let ptr = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) throw new Error('bad central directory');
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOff = buf.readUInt32LE(ptr + 42);
    const name = buf.toString('utf8', ptr + 46, ptr + 46 + nameLen);
    // local header: skip its own name/extra lengths to find the data
    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error('bad local header');
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    entries.set(name, method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw));
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

// ---- load inputs ------------------------------------------------------------
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
const vsixPath = path.join(root, `mrvc-${pkg.version}.vsix`);
if (!fs.existsSync(vsixPath)) {
  console.log(`FAIL  mrvc-${pkg.version}.vsix not found — run: npm run package`);
  process.exit(1);
}
const zip = readZipEntries(fs.readFileSync(vsixPath));
const file = (name) => (zip.has(name) ? zip.get(name) : null);

// 1. version coherence
check(lock.version === pkg.version, 'package.json version == lock version', `${pkg.version} vs ${lock.version}`);
check(lock.packages[''].version === pkg.version, 'lock packages[""] version == pkg version');
check(fs.existsSync(vsixPath), `vsix named after version`, path.basename(vsixPath));

// 2. manifest deep-equality (vsce may keep formatting; compare parsed JSON)
let pkgOk = false;
try {
  const inPkg = JSON.parse(file('extension/package.json').toString('utf8'));
  pkgOk = JSON.stringify(inPkg) === JSON.stringify(pkg);
} catch { /* fall through */ }
check(pkgOk, 'vsix package.json deep-equals repo package.json');
if (pkgOk) {
  const inPkg = JSON.parse(file('extension/package.json').toString('utf8'));
  check((inPkg.contributes?.commands ?? []).length === (pkg.contributes?.commands ?? []).length,
    'command count matches', `${(pkg.contributes?.commands ?? []).length}`);
}

// 3. NLS byte-equality
for (const nls of ['package.nls.json', 'package.nls.zh-cn.json']) {
  const inZip = file(`extension/${nls}`);
  const onDisk = fs.readFileSync(path.join(root, nls));
  check(!!inZip && inZip.equals(onDisk), `vsix ${nls} byte-equals repo`);
}

// 4. changelog byte-equality
// EOL-insensitive ON PURPOSE: vsce packages the file bytes as they were at
// packaging time, but a CRLF-autocrlf CHECKOUT of the release repo hands
// back CRLF — a byte compare then fails on every fresh clone even though
// the content never drifted. The drift this check exists for (CHANGELOG
// edited after packaging — the 0.3.5 round3 incident) is a content change,
// which a normalized compare still catches.
const chlog = file('extension/changelog.md');
const repoChlog = fs.readFileSync(path.join(root, 'CHANGELOG.md'));
const norm = (b) => b.toString('utf8').replace(/\r\n/g, '\n');
const chlogEolOnly = !!chlog && !chlog.equals(repoChlog) && norm(chlog) === norm(repoChlog);
check(!!chlog && (chlog.equals(repoChlog) || chlogEolOnly),
  'vsix changelog.md byte-equals repo CHANGELOG.md', chlogEolOnly ? 'content equal (EOL-only difference — CRLF worktree)' : '');

// The README is the ONE artifact that can not be byte-compared on purpose:
// vsce rewrites its relative links when packaging (verified on 0.2.3 — the
// repo's `CHANGELOG.md` link becomes
// https://github.com/<publisher>/<repo>/blob/HEAD/CHANGELOG.md), so packaged
// readme.md NEVER equals the repo README.md. Only its presence is checked here;
// do not "fix" this into a byte comparison.
check(
  !!(file('extension/readme.md') ?? file('extension/README.md')),
  'vsix readme.md is present (content differs by vsce link rewriting: exempt from byte comparison)'
);

// 5-6. rebuild from source, then compare (graceful FAIL if out/ can't be
//      produced — e.g. fresh clone without node_modules — never crash)
const outPath = path.join(root, 'out', 'extension.js');
const rebuild = spawnSync(process.execPath, [path.join(root, 'esbuild.js')], { stdio: 'pipe', cwd: root });
if (rebuild.status !== 0 || !fs.existsSync(outPath)) {
  const errLines = String(rebuild.stderr).trim().split(/\r?\n/).filter(Boolean);
  const errTail = errLines.find((l) => /error|cannot|not found/i.test(l)) ?? errLines[errLines.length - 1] ?? '';
  check(false, 'esbuild rebuild from src (node esbuild.js)', errTail || `exit ${rebuild.status}`);
}
const bundleInZip = file('extension/out/extension.js');
const outBundle = fs.existsSync(outPath) ? fs.readFileSync(outPath) : Buffer.alloc(0);
check(outBundle.length > 500 * 1024, 'out/extension.js is the esbuild bundle (not tsc emit)', `${outBundle.length} B`);
// Raw byte equality is the gate (rebuilds on a real install are byte-stable).
// When it fails, tell the two failure shapes apart: if the difference vanishes
// after normalizing the embedded module-path forms, the tree's node_modules is
// a junction/symlink (esbuild bakes in "../<elsewhere>/node_modules/..." spellings)
// — that path-form signature is the ONLY junction tell, so nothing else is
// normalized here. Path-form-equivalent builds are still NOT certified: the
// gate above stays raw-equality, this only picks the failure message.
const bundleShape = (b) => b.toString('latin1')
  .replace(/(?:\.\.\/)+[^"'`\s]*\/node_modules\//g, 'node_modules/');
const rawEqual = !!bundleInZip && bundleInZip.equals(outBundle);
check(rawEqual,
  'vsix bundle byte-equals freshly rebuilt out/extension.js (if this fails: node esbuild.js && npm run package)',
  !bundleInZip ? 'no bundle in vsix' : `${bundleInZip.length} B vs rebuilt ${outBundle.length} B`
    + (!rawEqual && !!bundleInZip && bundleShape(bundleInZip) === bundleShape(outBundle)
      ? ' — differs only in embedded module-path form: node_modules looks like a junction/symlink, package on a real install'
      : ''));

// 6b. the stdio MCP server (0.3.6) — same rebuild, own byte-equality gate.
// Ships from its OWN top-level folder (<ext>/mcp/mcp-server.js, 0.3.6: the
// AI-facing artifact got a dedicated dir instead of out/).
const mcpPath = path.join(root, 'mcp', 'mcp-server.js');
const mcpInZip = file('extension/mcp/mcp-server.js');
const mcpBundle = fs.existsSync(mcpPath) ? fs.readFileSync(mcpPath) : Buffer.alloc(0);
check(mcpBundle.length > 1024, 'mcp/mcp-server.js is the esbuild MCP bundle', `${mcpBundle.length} B`);
check(!!mcpInZip && mcpInZip.equals(mcpBundle),
  'vsix mcp-server.js byte-equals freshly rebuilt mcp/mcp-server.js',
  !mcpInZip ? 'no mcp bundle in vsix' : `${mcpInZip.length} B vs rebuilt ${mcpBundle.length} B`);
// the server must be free of the vscode module — that is its whole point
// (headless: the client spawns it without any VSCode involvement)
check(mcpBundle.includes('mrvc_discover_projects') && !/require\(["']vscode["']\)/.test(mcpBundle.toString('utf8')),
  'mcp bundle carries the tools and never references the vscode module');

// 6. vsixmanifest identity (attribute order varies — parse, don't regex-order)
const manifest = file('extension.vsixmanifest')?.toString('utf8') ?? '';
const identity = manifest.match(/<Identity\b[^>]*>/i)?.[0] ?? '';
const attr = (name) => identity.match(new RegExp(`${name}="([^"]*)"`, 'i'))?.[1] ?? '';
check(attr('Version') === pkg.version && attr('Publisher') === pkg.publisher,
  'vsixmanifest Identity Version/Publisher match',
  identity ? `v=${attr('Version')} pub=${attr('Publisher')}` : 'Identity element not found');
check(attr('Id') === pkg.name, 'vsixmanifest Identity Id == package name', attr('Id') || '?');

// 7. CONTENT WHITELIST (round1 §6) — the vsix may contain ONLY these entry
//    shapes; anything else FAILS. A blacklist (the old leak check) silently
//    admitted future top-level debris (a stray review-extra.txt packaged and
//    "passed" in the round-1 sandbox probe). Exact allowlist derived from the
//    manifest: media icons, the one bundle (+map), the extension icon, NLS,
//    docs trio, license and the koffi runtime subtree.
const WHITELIST = [
  /^\[Content_Types\]\.xml$/,
  /^extension\.vsixmanifest$/,
  /^extension\/package\.json$/,
  /^extension\/package\.nls\.json$/,
  /^extension\/package\.nls\.zh-cn\.json$/,
  /^extension\/README\.md$/,
  /^extension\/CHANGELOG\.md$/,
  /^extension\/LICENSE\.txt$/,
  /^extension\/readme\.md$/, // vsce generates the lowercase copy for the gallery
  /^extension\/changelog\.md$/, // vsce generates it from CHANGELOG.md
  /^extension\/out\/extension\.js$/,
  /^extension\/out\/extension\.js\.map$/,
  /^extension\/mcp\/mcp-server\.js$/, // stdio MCP server (0.3.6, own folder) — no map on purpose
  // RISC-V assembly grammar (0.3.8, MRVC's own — instruction/CSR data from
  // the open ISA + QingKe manuals) plus the build-artifact grammars (lst /
  // ld map, 0.3.8 clean-room too) — purely declarative, no activation cost
  /^extension\/syntaxes\/qingke-risc-v\.tmLanguage$/,
  /^extension\/syntaxes\/qingke-risc-v-language-configuration\.json$/,
  /^extension\/syntaxes\/qingke-objdump-lst\.tmLanguage\.json$/,
  /^extension\/syntaxes\/gnu-ld-map\.tmLanguage\.json$/,
  /^extension\/resources\/icon\.png$/,
  /^extension\/media\/[a-z_]+\.svg$/,
  // the koffi runtime: JS entry + its subtree, POSIX prebuilds included
  /^extension\/vendor-ffi\/node_modules\/koffi\//,
  // the serialport runtime (SDI PRINT monitor): whole vendored tree ships
  /^extension\/vendor-serial\//,
  // bundled Agent Skills package (mrvc-skills)
  /^extension\/mrvc-skills\/(?!.*(?:__pycache__\/|\.pyc$))/,
];
const leaks = [...zip.keys()].filter((n) => !WHITELIST.some((re) => re.test(n)));
check(leaks.length === 0, 'every vsix entry matches the content whitelist (no stray files/dirs)', leaks.length ? leaks.join(', ') : `${zip.size} entries all allowed`);
check([...zip.keys()].some((n) => n === 'extension/vendor-ffi/node_modules/koffi/index.js'), 'koffi JS entry is packaged');
const prebuilds = [...zip.keys()].filter((n) => /^extension\/vendor-ffi\/node_modules\/koffi\/build\/koffi\/(linux_x64|darwin_arm64)\/koffi\.node$/.test(n));
check(prebuilds.length === 2, 'koffi POSIX prebuilds are packaged (linux_x64 + darwin_arm64)', prebuilds.map((n) => n.replace('extension/vendor-ffi/node_modules/koffi/build/koffi/', '')).join(', ') || 'none');
// the serialport runtime: the entry must ship, plus the three pruned
// N-API prebuild dirs (win32-x64 / linux-x64 / darwin fat binary)
check([...zip.keys()].some((n) => n === 'extension/vendor-serial/node_modules/serialport/package.json'), 'serialport vendored tree is packaged');
const spPrebuilds = [...zip.keys()].filter((n) =>
  /^extension\/vendor-serial\/node_modules\/@serialport\/bindings-cpp\/prebuilds\/(win32-x64|linux-x64|darwin-x64\+arm64)\/node\.napi(\.glibc|\.musl)?\.node$/.test(n)
);
check(spPrebuilds.length === 4, 'serialport N-API prebuilds are packaged (win32-x64, linux-x64 glibc+musl, darwin)', [...new Set(spPrebuilds.map((n) => n.split('/prebuilds/')[1]))].join(', ') || 'none');
check([...zip.keys()].some((n) => n === 'extension/mrvc-skills/SKILL.md'), 'mrvc-skills SKILL.md is packaged');
check([...zip.keys()].some((n) => n === 'extension/mrvc-skills/references/mrvc-mcp.md'), 'mrvc-skills references/mrvc-mcp.md is packaged');
check([...zip.keys()].some((n) => n === 'extension/mrvc-skills/scripts/mrs2.py'), 'mrvc-skills scripts/mrs2.py is packaged');
// 8. STATIC PAYLOAD BYTE-EQUALITY (2026-12-10 P3-14; icon + stray-zip check 2026-12-11 nit-1) —
//    syntaxes, media/*.svg, mrvc-skills (excluding __pycache__ / *.pyc),
//    resources/icon.png, and LICENSE.txt do not go through esbuild; verify
//    every static asset matches the repo byte-for-byte and no extra static
//    entries linger inside the VSIX.
const staticFiles = [
  'LICENSE',
  'resources/icon.png',
  'syntaxes/qingke-risc-v.tmLanguage',
  'syntaxes/qingke-risc-v-language-configuration.json',
  'syntaxes/qingke-objdump-lst.tmLanguage.json',
  'syntaxes/gnu-ld-map.tmLanguage.json',
];
const mediaDir = path.join(root, 'media');
if (fs.existsSync(mediaDir)) {
  for (const name of fs.readdirSync(mediaDir)) {
    if (name.endsWith('.svg')) staticFiles.push('media/' + name);
  }
}
const walkSkills = (abs, rel) => {
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    if (e.name === '__pycache__' || e.name.endsWith('.pyc')) continue;
    const r = rel + '/' + e.name;
    if (e.isDirectory()) walkSkills(path.join(abs, e.name), r);
    else staticFiles.push(r);
  }
};
const skillsDir = path.join(root, 'mrvc-skills');
if (fs.existsSync(skillsDir)) walkSkills(skillsDir, 'mrvc-skills');
const staticDiffs = [];
const expectedStaticZip = new Set();
for (const rel of staticFiles) {
  // vsce renames the root LICENSE to LICENSE.txt inside the package
  const zipName = 'extension/' + (rel === 'LICENSE' ? 'LICENSE.txt' : rel);
  expectedStaticZip.add(zipName);
  const packaged = file(zipName);
  const disk = fs.readFileSync(path.join(root, ...rel.split('/')));
  if (!packaged || !packaged.equals(disk)) staticDiffs.push(rel);
}
check(
  staticDiffs.length === 0,
  `all ${staticFiles.length} static payload files (syntaxes, media, mrvc-skills, icon, LICENSE) byte-equal repo`,
  staticDiffs.length ? staticDiffs.join(', ') : undefined
);
const extraStaticInZip = [...zip.keys()].filter(
  (n) =>
    (/^extension\/(?:syntaxes|media|mrvc-skills)\//.test(n) || n === 'extension/resources/icon.png') &&
    !expectedStaticZip.has(n)
);
check(
  extraStaticInZip.length === 0,
  'no extra static payload files in vsix beyond repo syntaxes/media/mrvc-skills/icon',
  extraStaticInZip.length ? extraStaticInZip.join(', ') : undefined
);
// the extension icon must be present AND a real 128x128 PNG (IHDR: bytes
// 16..20 = width, 20..24 = height, byte 25 = color type 6 = RGBA); the
// length guard covers the WHOLE IHDR read so a truncated 9..25-byte file
// fails as data, not as a crash (round3 §5.3)
const icon = file('extension/resources/icon.png');
const iconOk = !!icon && icon.length >= 26 && icon.readUInt32BE(16) === 128 && icon.readUInt32BE(20) === 128 && icon[25] === 6;
check(iconOk, 'extension icon is a 128x128 RGBA PNG', icon ? `${icon.length} B, ${icon.length >= 26 ? `${icon.readUInt32BE(16)}x${icon.readUInt32BE(20)}, ct=${icon[25]}` : 'too short to hold an IHDR'}` : 'missing');

console.log(failed ? `\n${failed} check(s) FAILED` : '\nall vsix verification checks passed');
process.exit(failed ? 1 : 0);
