/**
 * Project discovery: walk a directory tree and collect every folder that
 * is an MRS project. LEGALITY (user rule, 0.2.8 final): a project OPENS
 * through its `工程名.wvproj` marker, and the companion files `.project`
 * (parseable description) and `.cproject` (build configuration) must BOTH
 * be present — the legal root carries all three. Probe debris and
 * half-deleted folders missing any of them are not projects and must never
 * reach the tree (they previously crashed the loader with an ENOENT on the
 * missing .cproject). The same contract is enforced by ProjectStore
 * (single helper isLegalProjectRoot below). Pure Node — no vscode imports.
 */
import * as fs from 'fs';
import * as path from 'path';

/** EXAM-style trees nest projects several levels deep (e.g.
 * USB/USBHS/HOST_IAP/HOST_APP = 4), and a user may open a big folder whose
 * projects sit even deeper among unrelated files; 8 leaves headroom for
 * that without scanning entire drives. */
export const DEFAULT_DISCOVERY_DEPTH = 8;

/** Is this directory entry a directory, FOLLOWING symbolic links and
 * junctions? Node reports a Windows junction as isDirectory()=false,
 * isFile()=false, isSymbolicLink()=true — a plain Dirent check silently
 * skipped every project hanging behind a junction (round16 #71). statSync
 * follows the link; an unreadable/dangling entry is not a directory. */
function entryIsDirectory(dir: string, e: fs.Dirent): boolean {
  if (e.isDirectory()) return true;
  if (e.isFile()) return false;
  try {
    return fs.statSync(path.join(dir, e.name)).isDirectory();
  } catch {
    return false;
  }
}

/** Same link-following check for the three-file project contract: a
 * `.project`/`.cproject`/`.wvproj` reached through a file link must count
 * as present just like a junction directory does. */
function entryIsFile(dir: string, e: fs.Dirent): boolean {
  if (e.isFile()) return true;
  if (e.isDirectory()) return false;
  try {
    return fs.statSync(path.join(dir, e.name)).isFile();
  } catch {
    return false;
  }
}

/** Cycle guard: junctions/symlinks can point back at an ancestor or reach
 * the same tree through several spellings. The REAL path (case-folded on
 * win32) identifies a directory uniquely, so each real directory is walked
 * at most once. */
function realKey(dir: string): string {
  let real: string;
  try {
    real = fs.realpathSync(dir);
  } catch {
    real = path.resolve(dir);
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

export function findProjectRoots(dir: string, depth: number = DEFAULT_DISCOVERY_DEPTH): string[] {
  return findProjectRootsInner(dir, depth, new Set<string>());
}

function findProjectRootsInner(dir: string, depth: number, visited: Set<string>): string[] {
  // a caller without a root (the CLI test on a machine with no EVT tree, an
  // MCP request with an empty field) yields no projects instead of a
  // TypeError from the realpath/cycle guard (round16 #71 regression)
  if (typeof dir !== 'string' || !dir.trim()) return [];
  const key = realKey(dir);
  if (visited.has(key)) return [];
  visited.add(key);
  const out: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  // a project root stops the descent (nested projects are not supported by
  // the CDT model anyway)
  if (entriesAreLegalProject(dir, entries)) {
    out.push(dir);
    return out;
  }
  if (depth <= 0) return out;
  for (const e of entries) {
    if (entryIsDirectory(dir, e) && !e.name.startsWith('.') && e.name !== 'obj') {
      out.push(...findProjectRootsInner(path.join(dir, e.name), depth - 1, visited));
    }
  }
  return out;
}

/**
 * THE project legality condition over one directory's entries — the SINGLE
 * implementation behind BOTH entries (round7 §2): discovery's project-root
 * test and the store-side isLegalProjectRoot must never drift apart again
 * (the round-2 split — discovery accepting what the loader rejected —
 * started exactly as a duplicated condition). Legal = the `工程名.wvproj`
 * open marker AND both companion files (.project description, .cproject
 * build configuration).
 */
function entriesAreLegalProject(dir: string, entries: fs.Dirent[]): boolean {
  let marker = false;
  let project = false;
  let cproject = false;
  for (const e of entries) {
    if (!entryIsFile(dir, e)) continue;
    const n = e.name.toLowerCase();
    if (n.endsWith('.wvproj')) marker = true;
    else if (e.name === '.project') project = true;
    else if (e.name === '.cproject') cproject = true;
  }
  return marker && project && cproject;
}

/** store-side entry point: reads the directory and applies the shared
 *  condition (add / restoreState / refreshWorkspace / watchers) */
export function isLegalProjectRoot(root: string): boolean {
  try {
    return entriesAreLegalProject(root, fs.readdirSync(root, { withFileTypes: true }));
  } catch {
    return false;
  }
}

/**
 * Collect every `.wvsln` (MRS solution) file under a tree. Solutions group
 * standard projects via relative/absolute member paths, so a solution dir
 * is NOT a project root itself — the walk descends into it to find the
 * member projects (and nested solutions), but stops at project roots.
 */
export function findSolutionFiles(dir: string, depth: number = DEFAULT_DISCOVERY_DEPTH): string[] {
  return findSolutionFilesInner(dir, depth, new Set<string>());
}

function findSolutionFilesInner(dir: string, depth: number, visited: Set<string>): string[] {
  const key = realKey(dir);
  if (visited.has(key)) return [];
  visited.add(key);
  const out: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  if (entriesAreLegalProject(dir, entries)) return out; // a project never contains a solution
  for (const e of entries) {
    if (entryIsFile(dir, e) && e.name.toLowerCase().endsWith('.wvsln')) {
      out.push(path.join(dir, e.name));
    }
  }
  if (depth <= 0) return out;
  for (const e of entries) {
    if (entryIsDirectory(dir, e) && !e.name.startsWith('.') && e.name !== 'obj') {
      out.push(...findSolutionFilesInner(path.join(dir, e.name), depth - 1, visited));
    }
  }
  return out;
}
