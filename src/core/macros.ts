/**
 * Path/macro helpers shared by project parsing and makefile generation.
 * Pure Node — no vscode imports.
 */
import * as path from 'path';

export function toPosix(p: string): string {
  // Windows: backslash is a separator → normalize. POSIX: a backslash is a
  // LEGAL filename character — rewriting it would corrupt paths
  // (round20 P3-3); POSIX inputs are already separator-normalized by Node.
  if (process.platform !== 'win32') return p;
  return p.split('\\').join('/');
}

/** is `rel` (a path.relative result) OUTSIDE its base? A bare `startsWith('..')`
 *  misclassifies project-internal names that merely START with two dots
 *  (`..foo.c` sits INSIDE the base and was silently dropped from exports and
 *  rewritten by macro resolution) — the '..' must be its own segment
 *  (round18 P2-2). An ABSOLUTE rel (Windows cross-drive: path.relative
 *  returns the target as-is) is outside by definition — cross-drive linked
 *  folders must go through the link mapping in exports, not the raw
 *  absolute path (round19 P2-1). */
export function isOutsideRelPath(rel: string): boolean {
  if (path.isAbsolute(rel)) return true;
  // separator-normalized on Windows (callers may hand either spelling); on
  // POSIX a backslash is a literal filename character — only '/' separates
  // (round20 P3-3)
  const norm = process.platform === 'win32' ? rel.split('\\').join('/') : rel;
  return norm === '..' || norm.startsWith('../');
}

export function toNative(p: string): string {
  return path.sep === '\\' ? p.split('/').join('\\') : p;
}

/** Windows path/name comparison folds case (NTFS is case-insensitive):
 * .cproject option values sometimes spell a link name with different case
 * than the .project link — matching must fold, or the -I/-T value resolves
 * to a nonexistent project-root literal path and gets silently dropped.
 * Mirrors scan.ts's fold and cproject.ts's foldName. */
function foldName(s: string): string {
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

/** folded first-segment lookup: exact hit wins, else the first key that
 * folds equal (two links folding equal cannot coexist on win32) */
function linkedFor(linkedFolders: Map<string, string>, name: string): string | undefined {
  const direct = linkedFolders.get(name);
  if (direct) return direct;
  for (const [k, v] of linkedFolders) {
    if (foldName(k) === foldName(name)) return v;
  }
  return undefined;
}

/** Upper bound for PARENT-N expansion. A malformed .project spelling like
 * `PARENT-1000000000000000-PROJECT_LOC/x` used to walk path.dirname that
 * many times (hours of a wedged extension host / MCP server); the write
 * side never emits more than 32 levels, so 64 is generous (round16 #51). */
const MAX_PARENT_LEVELS = 64;

/** Native path for the path part of a `file:` URI. Implemented with real
 * URI semantics (round16 #50):
 *   file://server/share/x  → \\server\share\x   (authority = UNC host)
 *   file:///C:/x           → C:\x               (empty authority)
 *   file:/C:/x             → C:\x               (drive-qualified short form)
 *   file:/home/u/lib       → /home/u/lib        (POSIX hosts: root kept)
 * `makeLocationUri` used to write UNC targets as `file:/server/share/x`
 * (single slash, no authority), so on Windows a drive-less short form is
 * read back as a UNC root too — a drive-less absolute file path has no
 * other meaning there, and it must never degrade to a project-relative
 * path. POSIX hosts keep the leading slash exactly. */
function fileUriToNative(body: string): string {
  const win = process.platform === 'win32';
  if (body.startsWith('//')) {
    // authority form: file://server/share/x, file:///C:/x, file://localhost/C:/x
    const after = body.slice(2);
    const slash = after.indexOf('/');
    const authority = slash < 0 ? after : after.slice(0, slash);
    const pathPart = slash < 0 ? '/' : after.slice(slash);
    if (authority && authority.toLowerCase() !== 'localhost') {
      return win
        ? path.win32.normalize('\\\\' + authority + pathPart.replace(/\//g, '\\'))
        : path.posix.normalize('//' + authority + pathPart);
    }
    return fileUriLocalPath(pathPart);
  }
  return fileUriLocalPath('/' + body.replace(/^\/+/, ''));
}

function fileUriLocalPath(p: string): string {
  if (process.platform === 'win32') {
    if (/^\/?[A-Za-z]:([\\/]|$)/.test(p)) {
      // drive-qualified: file:/C:/work/x
      return path.win32.normalize(p.replace(/^\//, '').replace(/\//g, '\\'));
    }
    // drive-less on Windows: restore the UNC root (see fileUriToNative)
    const rootless = p.replace(/^\/+/, '');
    return rootless ? path.win32.normalize('\\\\' + rootless.replace(/\//g, '\\')) : path.win32.normalize('\\');
  }
  return path.posix.normalize(p);
}

/**
 * Resolve a linked-resource locationURI such as
 *   PARENT-1-PROJECT_LOC/SRC/Ld
 *   PROJECT_LOC/sub
 *   file://server/share/x, file:/C:/absolute/path
 *   F:/absolute/path
 *   relative/name
 * against the project root directory.
 */
export function resolveLocationUri(projectRoot: string, uri: string): string {
  const u = uri.replace(/\\/g, '/').trim();
  const fileMatch = u.match(/^file:(.*)$/i);
  if (fileMatch) {
    return fileUriToNative(fileMatch[1]);
  }
  const parentMatch = u.match(/^PARENT-(\d+)-PROJECT_LOC(?:(\/.*))?$/);
  if (parentMatch) {
    const levels = Math.min(Number(parentMatch[1]), MAX_PARENT_LEVELS);
    const rest = parentMatch[2] ?? '';
    let base = projectRoot;
    for (let i = 0; i < levels; i++) {
      const parent = path.dirname(base);
      if (parent === base) break; // filesystem root: further levels cannot move
      base = parent;
    }
    return path.normalize(base + rest.replace(/\//g, path.sep));
  }
  if (/^PROJECT_LOC(?:(\/.*))?$/.test(u)) {
    const rest = u.replace(/^PROJECT_LOC/, '');
    return path.normalize(projectRoot + rest.replace(/\//g, path.sep));
  }
  if (path.isAbsolute(u)) {
    return path.normalize(u);
  }
  return path.normalize(path.join(projectRoot, u.replace(/\//g, path.sep)));
}

/**
 * Inverse of resolveLocationUri: express `target` relative to the project
 * root, using PARENT-N-PROJECT_LOC when the target lies above the root.
 */
export function makeLocationUri(projectRoot: string, target: string): string {
  const rel = path.relative(projectRoot, target);
  if (path.isAbsolute(rel)) {
    // different drive (Windows): path.relative returns an absolute path and
    // PARENT-N cannot express it — use a file URI. A UNC target keeps its
    // server/share as the URI authority (file://server/share/x) so the
    // reader restores the double-backslash root (round16 #50).
    if (process.platform === 'win32' && /^[\\/]{2}[^\\/]/.test(target)) {
      return 'file://' + toPosix(target).replace(/^\/+/, '');
    }
    return 'file:/' + toPosix(target).replace(/^\/+/, '');
  }
  if (!isOutsideRelPath(rel)) {
    return toPosix(rel);
  }
  // count how many levels above
  let base = projectRoot;
  let levels = 0;
  while (levels < 32) {
    const r = path.relative(base, target);
    if (!isOutsideRelPath(r)) {
      break;
    }
    base = path.dirname(base);
    levels++;
  }
  if (levels === 0) {
    return toPosix(target);
  }
  const rest = toPosix(path.relative(base, target));
  return `PARENT-${levels}-PROJECT_LOC${rest ? '/' + rest : ''}`;
}

/**
 * Convert a "logic path" from .cproject — e.g.
 *   ${workspace_loc:/${ProjName}/StdPeriphDriver/inc}
 *   "../"
 *   Ld/Link.ld
 * — into an absolute native path when it uses a workspace macro, an
 * absolute path, or starts with a linked-folder name. Plain relative paths
 * (like "../") return null so callers keep them verbatim, matching the
 * makefiles generated by MRS.
 */
export function convertLogicToFullPath(
  projectRoot: string,
  projectName: string,
  logicPath: string,
  linkedFolders: Map<string, string> // logic name -> absolute target dir
): string | null {
  if (!logicPath) return null;
  let p = logicPath.trim().replace(/^"(.*)"$/, '$1');

  // The project root itself is stored by MRS templates as the bare
  // `"${workspace_loc:/${ProjName}}"` (no trailing segment). This must be
  // tested BEFORE the generic ${workspace_loc:/…} catch-all below: that
  // regex's greedy capture would take the literal `${ProjName}` macro as a
  // path segment and resolve to `<root>/${ProjName}` — a path that never
  // exists, so callers with dropMissing silently lose `-I"<project root>"`
  // (and every root-level header with it).
  if (/^\$\{workspace_loc:[\\/]?(\$\{ProjName\}[\\/]?)?\}$/.test(p) || p === '${workspace_loc:\\}') {
    return projectRoot;
  }
  const wsMacro =
    p.match(/^\$\{workspace_loc:[\\/]?(\$\{ProjName\})[\\/](.+)\}$/) ||
    p.match(/^\$\{workspace_loc:[\\/](.+)\}$/);
  if (wsMacro) {
    const rel = wsMacro[2] ?? wsMacro[1];
    // separator normalization is Windows-only: on POSIX a backslash is a
    // legal filename character and must stay one (round16 #73)
    return resolveSegs(projectRoot, projectName, toPosix(rel), linkedFolders);
  }
  if (p === '${project}' || p === '${project}/' || (process.platform === 'win32' && p === '${project}\\')) {
    return projectRoot;
  }
  if (p.startsWith('${project}/')) {
    return resolveSegs(projectRoot, projectName, p.slice('${project}/'.length), linkedFolders);
  }
  // the `${project}\…` spelling is a Windows path; on POSIX the backslash is
  // part of the file name (round16 #73)
  if (process.platform === 'win32' && p.startsWith('${project}\\')) {
    return resolveSegs(projectRoot, projectName, toPosix(p.slice('${project}\\'.length)), linkedFolders);
  }
  if (p.includes('${ProjName}')) {
    return resolveSegs(projectRoot, projectName, p.split('${ProjName}').join(projectName), linkedFolders);
  }
  const norm = toPosix(p);
  if (path.isAbsolute(norm.replace(/\/$/, ''))) {
    return path.normalize(norm);
  }
  const segs = norm.split('/');
  const linked = linkedFor(linkedFolders, segs[0]);
  if (linked) {
    return path.normalize(path.join(linked, segs.slice(1).join('/')));
  }
  return null;
}

function resolveSegs(
  projectRoot: string,
  projectName: string,
  relPosix: string,
  linkedFolders: Map<string, string>
): string {
  const segs = toPosix(relPosix).split('/').filter((s) => s.length && s !== '.');
  // Root spellings (`${workspace_loc:/${ProjName}/.}`, `${project}/.`, a
  // trailing `//` or `\`) leave no segments: the path IS the project root.
  // Looking up segs[0] here handed undefined to foldName and threw on win32
  // whenever the project had linked folders (round16 #82).
  if (!segs.length) return path.normalize(projectRoot);
  const linked = linkedFor(linkedFolders, segs[0]);
  if (linked) {
    return path.normalize(path.join(linked, segs.slice(1).join('/')));
  }
  return path.normalize(path.join(projectRoot, segs.join('/')));
}
