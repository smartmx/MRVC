/**
 * .project (Eclipse CDT project description) read/write.
 */
import * as fs from 'fs';
import * as path from 'path';
import { XElement, parseXml, serializeXml } from './xml';
import { makeLocationUri, resolveLocationUri } from './macros';
import { readTemplate, templateSet } from './templateFile';

export interface LinkedResource {
  name: string;
  type: number; // 2 = folder
  /** raw location or locationURI, e.g. PARENT-1-PROJECT_LOC/SRC/Ld */
  locationUri: string;
  /** resolved absolute path */
  location: string;
  element: XElement;
}

export interface MrsProjectFile {
  root: XElement;
  name: string;
  natures: string[];
  linkedResources: LinkedResource[];
  raw: string;
}

export function readProjectFile(projectRoot: string, opts?: { repair?: boolean }): MrsProjectFile {
  const raw = fs.readFileSync(projectRoot + '/.project', 'utf-8');
  const root = parseXml(raw);
  const pd = root.child('projectDescription');
  if (!pd) {
    throw new Error('.project: <projectDescription> not found');
  }
  const name = pd.child('name')?.text ?? '';
  const natures =
    pd
      .child('natures')
      ?.childrenNamed('nature')
      .map((n) => n.text) ?? [];

  const linkedResources: LinkedResource[] = [];
  const lr = pd.child('linkedResources');
  if (lr) {
    for (const link of lr.childrenNamed('link')) {
      const lname = link.child('name')?.text ?? '';
      const ltype = Number(link.child('type')?.text ?? '2') || 2;
      const locEl = link.child('location') ?? link.child('locationURI');
      const uri = locEl?.text ?? '';
      linkedResources.push({
        name: lname,
        type: ltype,
        locationUri: uri,
        location: resolveLocationUri(projectRoot, uri),
        element: link,
      });
    }
  }
  const result: MrsProjectFile = { root, name, natures, linkedResources, raw };
  // EVT trees often ship stale absolute linked paths from the packager's
  // machine; repair them (like MRS2's rewriteLinkedFolders) on first open.
  // The MCP listing tool passes repair:false — a READ-ONLY query must not
  // rewrite the project, not even by auto-repair (round13 P3.3).
  if (opts?.repair !== false) {
    repairLinkedResources(projectRoot, result);
  }
  return result;
}

/** Build the linked-folder name -> absolute target map. */
export function linkedFolderMap(p: MrsProjectFile): Map<string, string> {
  const m = new Map<string, string>();
  for (const l of p.linkedResources) {
    if (l.type === 2) {
      m.set(l.name, l.location);
    }
  }
  return m;
}

/** Linked directories worth a FILE WATCHER: resolved absolute dirs that lie
 *  OUTSIDE the project root (the root's own watcher covers everything inside
 *  it), deduplicated case-insensitively on win32 (NTFS paths), empty entries
 *  dropped. Directories that do not currently exist are KEPT in the list —
 *  the watcher side decides whether an absent directory can be watched. */
export function watchableLinkedDirs(root: string, dirs: Iterable<string>): string[] {
  const norm = (p: string) => (process.platform === 'win32' ? p.replace(/\//g, path.sep).toLowerCase() : path.normalize(p));
  const rootN = norm(root);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (!dir) continue;
    const dirN = norm(dir);
    if (dirN === rootN || dirN.startsWith(rootN + path.sep)) continue;
    if (seen.has(dirN)) continue;
    seen.add(dirN);
    out.push(dir);
  }
  return out;
}

/** a .project LINK NAME becomes a path segment (the export tree names
 *  directories after it; the MCP/extension input boxes validate their own
 *  subset) — reject what cannot be a safe single directory segment:
 *  separators, dot-only names (.. would escape an export), Windows-illegal
 *  characters, trailing dots/spaces (Windows merges "Lib." into "Lib") and
 *  DOS reserved device names. Promoted from the CMake-export layer so
 *  addLinkedFolder enforces it at the single write entry (round18 P2-4);
 *  EXISTING projects with unusual names still load — this guards WRITES. */
export function isSafeLinkName(name: string): boolean {
  if (!name) return false; // empty names would corrupt every path join
  if (/[\x00-\x1f]/.test(name)) return false; // control characters
  if (name === '.' || name === '..' || /[\\/:*?"<>|]/.test(name)) return false;
  if (/[. ]$/.test(name)) return false;
  // Windows treats device names WITH extensions as devices too (CON.txt,
  // NUL.foo) — judge the stem before the first dot (round19 P3-3)
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name.split('.')[0])) return false;
  return true;
}

/**
 * Append a linked folder to .project (in place) and save.
 * `target` may be outside the workspace; it will be expressed with
 * PARENT-N-PROJECT_LOC when possible.
 */
/** a linked-folder target must not be (or resolve through a link to) the
 *  project root or any directory CONTAINING it — the scan would walk the
 *  whole tree a second time under the link name and every source would
 *  compile twice / race on one object file (round21 P2-2). Physical
 *  identity (realpathSync.native) covers junctions/symlinks pointing at or
 *  above the root; a missing target only gets the logical check. */
export function assertSafeLinkTarget(projectRoot: string, target: string): void {
  const norm = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s);
  const root = path.resolve(projectRoot);
  const t = path.resolve(target);
  const rootN = norm(root);
  const tN = norm(t);
  // a DRIVE ROOT (D:\) or POSIX root (/) already ends with its separator —
  // appending another one would break the prefix compare and let a target
  // that CONTAINS the whole project through (round22 follow-up)
  const tPrefix = tN.endsWith(path.sep) ? tN : tN + path.sep;
  if (tN === rootN || rootN.startsWith(tPrefix)) {
    throw new Error(`linked folder target must not be or contain the project root itself: ${target}`);
  }
  try {
    const realT = norm(fs.realpathSync.native(t));
    const realR = norm(fs.realpathSync.native(root));
    const realPrefix = realT.endsWith(path.sep) ? realT : realT + path.sep;
    if (realT === realR || realR.startsWith(realPrefix)) {
      throw new Error(`linked folder target resolves (through a link) to or above the project root: ${target} -> ${realT}`);
    }
  } catch (e) {
    if (e instanceof Error && /project root/.test(e.message)) throw e;
    // missing target — callers validate existence separately
  }
}

export function addLinkedFolder(projectRoot: string, name: string, target: string): LinkedResource {
  if (!isSafeLinkName(name)) {
    throw new Error(
      `linked folder name "${name}" is not safe (no separators, no "."/"..", no trailing dot/space, no Windows-illegal or reserved characters)`
    );
  }
  assertSafeLinkTarget(projectRoot, target);
  // repair:false — a WRITE flow must apply only the write it was asked for;
  // the default repair would ride a stale-link auto-repair of UNRELATED
  // links on this load (round27 P2-1). The extension's first-open repair
  // has long since fixed the file before a user reaches this flow anyway.
  const p = readProjectFile(projectRoot, { repair: false });
  // case-folded duplicate check (round21 P2-1): on NTFS "Foo" and "foo" are
  // the SAME directory — two links over it scan the same objects twice and
  // their object files race on one name during make -j
  const foldN = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s);
  const existing = p.linkedResources.find((l) => foldN(l.name) === foldN(name));
  if (existing) {
    throw new Error(`A linked resource named "${existing.name}" already exists`);
  }
  const pd = p.root.child('projectDescription')!;
  let lr = pd.child('linkedResources');
  if (!lr) {
    lr = new XElement('linkedResources');
    const anchor = pd.child('filteredResources');
    if (anchor) {
      // insertChild, not children.splice: the ws slot must be reserved too, or
      // the last child eats the close-tag indent (same class as the append fix)
      pd.insertChild(lr, pd.children.indexOf(anchor));
    } else {
      pd.append(lr);
    }
  }
  const link = new XElement('link');
  link.append(new XElement('name')).text = name;
  link.append(new XElement('type')).text = '2';
  const loc = new XElement('locationURI');
  loc.text = makeLocationUri(projectRoot, target);
  link.append(loc);
  lr.append(link);
  saveProjectFile(projectRoot, p);
  return {
    name,
    type: 2,
    locationUri: loc.text,
    location: resolveLocationUri(projectRoot, loc.text),
    element: link,
  };
}

export function removeLinkedFolder(projectRoot: string, name: string): void {
  const p = readProjectFile(projectRoot, { repair: false }); // no rider repairs on writes (round27 P2-1)
  const pd = p.root.child('projectDescription')!;
  const lr = pd.child('linkedResources');
  if (!lr) return;
  const link = lr.childrenNamed('link').find((l) => l.child('name')?.text === name);
  if (!link) return;
  lr.removeChild(link);
  if (!lr.children.length) {
    pd.removeChild(lr);
  }
  saveProjectFile(projectRoot, p);
}

/**
 * Re-point an existing linked folder to a new target — MRS2
 * changelinkedFolderPath semantics: the link NAME (and every .cproject
 * reference keyed by it) stays untouched, only the location changes, so
 * build configuration keeps resolving through the same logic name.
 * Returns the updated resource, or undefined when the link name does not
 * exist. The new target does not have to exist (MRS2 allows it; the tree
 * renders unresolved links without collapsing).
 */
export function changeLinkedFolderTarget(projectRoot: string, name: string, newTarget: string): LinkedResource | undefined {
  // re-pointing at/above the project root re-scans the whole tree under the
  // link name — same refusal as add (round21 P2-2)
  assertSafeLinkTarget(projectRoot, newTarget);
  const p = readProjectFile(projectRoot, { repair: false }); // no rider repairs on writes (round27 P2-1)
  const pd = p.root.child('projectDescription')!;
  const lr = pd.child('linkedResources');
  if (!lr) return undefined;
  const link = lr.childrenNamed('link').find((l) => l.child('name')?.text === name);
  if (!link) return undefined;
  const locEl = link.child('location') ?? link.child('locationURI');
  if (!locEl) return undefined;
  const uri = makeLocationUri(projectRoot, newTarget);
  // MRS1-style <location> elements must become <locationURI> (the same
  // conversion repairLinkedResources applies) — a plain relative <location>
  // would resolve against the wrong base
  locEl.name = 'locationURI';
  locEl.text = uri;
  saveProjectFile(projectRoot, p);
  return { name: link.child('name')?.text ?? name, type: 2, locationUri: uri, location: resolveLocationUri(projectRoot, uri), element: link };
}

export function saveProjectFile(projectRoot: string, p: MrsProjectFile): void {
  fs.writeFileSync(projectRoot + '/.project', serializeXml(p.root), 'utf-8');
}

/**
 * Logically-removed resources — the `.project filteredResources` filter
 * list (Eclipse standard, same storage MRS2 uses for its Remove command):
 * entries are hidden from the project tree AND excluded from the build
 * scan, while the files stay on disk. Structure per entry:
 *   <filter><name>parent-logic-path</name><type>6|10</type><matcher>
 *   <id>org.eclipse.ui.ide.multiFilter</id>
 *   <arguments>1.0-name-matches-false-false-<basename></arguments></matcher>
 */
export interface RemovedResource {
  /** parent folder's workspace-relative logic path ('' = project root) */
  parentLogic: string;
  /** resource basename */
  name: string;
  isFolder: boolean;
}

const MULTI_FILTER_ID = 'org.eclipse.ui.ide.multiFilter';

function filteredListElement(projectRoot: string, create: boolean): { file: MrsProjectFile; pd: XElement; list: XElement } | undefined {
  // repair only when we are about to WRITE (append/remove flows); the read
  // path (listRemovedResources → scanSources → compile entries) must never
  // rewrite .project as a side effect — a stale-link repair rode along on
  // every scan before round14 P3.1
  let file: MrsProjectFile;
  try {
    // (review L2) the element-creation flag must not double as the repair
    // flag: a write flow (appendRemovedResource passes create=true) would
    // otherwise carry the first-open auto-repair and rewrite UNRELATED
    // stale linked folders — same round14 zero-repair invariant as every
    // other write path
    file = readProjectFile(projectRoot, { repair: false });
  } catch (e) {
    // a project may legally lack .project (Cproject.load tolerates it) — the
    // READ path then simply sees no removed resources. The round25 High
    // try/catch shielded the gate's own raw-link read, but the caller-side
    // listRemovedResources at the head of assertScannableLinkedFolders /
    // scanSources still threw ENOENT before reaching it (round26 Medium)
    if (!create) return undefined;
    throw e;
  }
  let pd = file.root.child('projectDescription');
  if (!pd) {
    if (!create) return undefined;
    // the write path needs the containers to exist — materialize them the
    // same way the missing filteredResources element below is
    pd = new XElement('projectDescription');
    file.root.append(pd);
  }
  let list = pd.child('filteredResources');
  if (!list) {
    if (!create) return undefined;
    list = new XElement('filteredResources');
    const anchor = pd.child('linkedResources');
    if (anchor) {
      // insertChild reserves the ws slot — see addLinkedFolder
      pd.insertChild(list, pd.children.indexOf(anchor) + 1);
    } else {
      pd.append(list);
    }
  }
  return { file, pd, list };
}

/** all logically-removed resources of a project */
export function listRemovedResources(projectRoot: string): RemovedResource[] {
  const holder = filteredListElement(projectRoot, false);
  if (!holder) return [];
  const out: RemovedResource[] = [];
  for (const filter of holder.list.childrenNamed('filter')) {
    const nameEl = filter.child('name');
    const typeEl = filter.child('type');
    const matcher = filter.child('matcher');
    const args = matcher?.child('arguments')?.text ?? '';
    const m = args.match(/^1\.0-name-matches-false-false-(.*)$/s);
    if (!nameEl || !typeEl || !m) continue; // foreign filter — leave untouched
    out.push({
      parentLogic: nameEl.text,
      name: m[1],
      isFolder: typeEl.text === '10' || typeEl.text === '26',
    });
  }
  return out;
}

/** hide a resource from the tree and the build scan (idempotent) */
export function appendRemovedResource(projectRoot: string, parentLogic: string, name: string, isFolder: boolean): void {
  const existing = listRemovedResources(projectRoot);
  if (existing.some((r) => r.parentLogic === parentLogic && r.name === name && r.isFolder === isFolder)) return;
  const holder = filteredListElement(projectRoot, true)!;
  const filter = new XElement('filter');
  filter.append(new XElement('name')).text = parentLogic;
  filter.append(new XElement('type')).text = isFolder ? '10' : '6';
  const matcher = new XElement('matcher');
  matcher.append(new XElement('id')).text = MULTI_FILTER_ID;
  matcher.append(new XElement('arguments')).text = `1.0-name-matches-false-false-${name}`;
  filter.append(matcher);
  holder.list.append(filter);
  saveProjectFile(projectRoot, holder.file);
}

/** make a removed resource visible/active again (no-op when absent) */
export function clearRemovedResource(projectRoot: string, parentLogic: string, name: string, isFolder: boolean): void {
  const holder = filteredListElement(projectRoot, false);
  if (!holder) return;
  let removed = false;
  for (const filter of [...holder.list.childrenNamed('filter')]) {
    const parent = filter.child('name')?.text;
    const type = filter.child('type')?.text;
    const args = filter.child('matcher')?.child('arguments')?.text ?? '';
    const m = args.match(/^1\.0-name-matches-false-false-(.*)$/s);
    if (parent === parentLogic && m && m[1] === name && (type === '10' || type === '26') === isFolder) {
      holder.list.removeChild(filter);
      removed = true;
    }
  }
  if (removed) {
    if (!holder.list.children.length) holder.pd.removeChild(holder.list);
    saveProjectFile(projectRoot, holder.file);
  }
}

const NATURE_CXX = 'org.eclipse.cdt.core.ccnature';
/** the id MRVC <= 0.2.2 wrote (and only it recognized) — real CDT/MRS2 never
 *  matched it; still read on load and replaced by the correct id on toggle */
const NATURE_CXX_LEGACY = 'org.eclipse.cdt.core.cxxnature';

/** true when the project carries the legacy mis-spelled C++ nature (written by
 *  MRVC <= 0.2.2): MRS2 reads such a project as C while MRVC reads it as C++,
 *  so the loader normalizes it once (see migrateLegacyCppNature) */
export function hasLegacyCppNature(projectRoot: string): boolean {
  try {
    return readProjectFile(projectRoot).natures.includes(NATURE_CXX_LEGACY);
  } catch {
    return false;
  }
}

/**
 * Toggle the CDT C++ nature — the "C++ project" switch MRS2/CDT key off in
 * `.project <natures>`: only C++ projects show the C++ compiler/linker
 * property pages, and MRVC's scanner/build pick .cpp sources for them.
 * The nature is inserted right after cnature; the file stays MRS2-openable.
 * A project carrying the legacy mis-spelled id is normalized on the next
 * toggle; switching off removes either spelling.
 */
export function setCppNature(projectRoot: string, on: boolean): void {
  const p = readProjectFile(projectRoot, { repair: false }); // no rider repairs on writes (round27 P2-1)
  const natures = p.root.child('projectDescription')?.child('natures');
  if (!natures) {
    if (!on) return;
    throw new Error('.project: <natures> not found');
  }
  const items = natures.childrenNamed('nature');
  const real = items.find((n) => n.text === NATURE_CXX);
  const legacy = items.find((n) => n.text === NATURE_CXX_LEGACY);
  if (on && real && !legacy) return; // already correct
  if (!on && !real && !legacy) return; // nothing to remove
  if (on) {
    if (!real) {
      const el = new XElement('nature');
      el.text = NATURE_CXX;
      const cnature = items.find((n) => n.text === 'org.eclipse.cdt.core.cnature');
      if (cnature) {
        natures.insertChild(el, natures.children.indexOf(cnature) + 1);
      } else {
        natures.append(el);
      }
    }
    if (legacy) natures.removeChild(legacy);
  } else {
    if (real) natures.removeChild(real);
    if (legacy) natures.removeChild(legacy);
  }
  saveProjectFile(projectRoot, p);
}

/**
 * Rename a project the way MRS2 does — the display name only, the directory
 * stays put (which keeps .wvsln member paths and PARENT-N linked folders
 * valid):
 *   1. .project <projectDescription><name> = newName
 *   2. every *.wvproj is deleted and an empty `<newName>.wvproj` written
 *      (the marker/state file embeds the old name and is rebuilt by the IDE)
 *   3. a `.launch` debug configuration, if present, gets its
 *      PROGRAM_NAME (…\Old.elf → …\New.elf), PROJECT_ATTR and
 *      MAPPED_RESOURCE_PATHS (/Old → /New) updated and the file renamed to
 *      `<newName>.launch`
 *   4. `.template` Target Path filename segment (obj\Old.hex → obj\New.hex),
 *      skipped for slave kernels (`isSlave`) whose Target Path belongs to
 *      the master build
 */
export function renameProject(projectRoot: string, newName: string, opts: { isSlave?: boolean } = {}): void {
  // newName lands in file names (.wvproj/.launch) and make targets — reject
  // illegal filename characters and whitespace up front
  if (!newName || !newName.trim() || /[\\/:*?"<>|\s]/.test(newName)) {
    throw new Error(`Invalid project name "${newName}" (no spaces or \\ / : * ? " < > |)`);
  }
  // 1. .project display name — read only, nothing written yet
  const p = readProjectFile(projectRoot, { repair: false }); // no rider repairs on writes (round27 P2-1)
  const nameEl = p.root.child('projectDescription')?.child('name');
  if (!nameEl) {
    throw new Error('.project: <projectDescription><name> not found');
  }
  const oldName = nameEl.text;
  nameEl.text = newName;

  // 2/3. .launch edits are prepared IN MEMORY before anything is written:
  // a failure here (locked or broken .launch) must abort while the old
  // name is still on disk — otherwise a retry sees oldName === newName
  // and can never match/fix the .launch's MAPPED_RESOURCE_PATHS again.
  // EVERY .launch migrates (round27 P2-3): a project may carry several
  // launch configurations and each one's PROJECT_ATTR/MAPPED_RESOURCE_PATHS
  // would otherwise keep pointing at the old project
  const launches = fs
    .readdirSync(projectRoot)
    .filter((f) => f.toLowerCase().endsWith('.launch'))
    .sort();
  const launchEdits: Array<{ file: string; dom: XElement }> = [];
  for (const f of launches) {
    const dom = parseXml(fs.readFileSync(path.join(projectRoot, f), 'utf-8'));
    for (const attr of dom.findAll((e) => e.name === 'stringAttribute')) {
      const key = attr.attr('key');
      if (key === 'org.eclipse.cdt.launch.PROGRAM_NAME') {
        const v = attr.attr('value');
        if (v) {
          // swap the basename, keep the artifact's REAL extension — the
          // old (\ .elf)$ anchor left .axf (and any non-elf artifact)
          // projects pointing at the old executable forever
          const sep = Math.max(v.lastIndexOf('\\'), v.lastIndexOf('/'));
          const base = v.slice(sep + 1);
          const dot = base.lastIndexOf('.');
          if (dot > 0) attr.setAttr('value', (sep >= 0 ? v.slice(0, sep + 1) : '') + newName + base.slice(dot));
        }
      } else if (key === 'org.eclipse.cdt.launch.PROJECT_ATTR') {
        attr.setAttr('value', newName);
      }
    }
    for (const list of dom.findAll((e) => e.name === 'listAttribute')) {
      if (list.attr('key') !== 'org.eclipse.debug.core.MAPPED_RESOURCE_PATHS') continue;
      for (const le of list.findAll((e) => e.name === 'listEntry')) {
        const v = le.attr('value');
        // replace only the leading project segment, keep sub-paths intact;
        // real .launch files use the bare form ("Proj"), CDT also allows "/Proj"
        if (v) {
          const slashed = v.startsWith('/');
          const body = slashed ? v.slice(1) : v;
          const slash = body.indexOf('/');
          const head = slash >= 0 ? body.slice(0, slash) : body;
          if (head === oldName) {
            le.setAttr('value', (slashed ? '/' : '') + newName + (slash >= 0 ? body.slice(slash) : ''));
          }
        }
      }
    }
    launchEdits.push({ file: f, dom });
  }
  // only the launch named after the PROJECT follows the rename
  // (Old.launch → New.launch); other launch configurations keep their own
  // user-chosen filenames
  const renameLaunch = launches.find((f) => f.toLowerCase() === `${oldName.toLowerCase()}.launch`);

  // target-collision precheck (round29 P2) — still zero writes here. When a
  // DIFFERENT launch already carries the new project name, the renameSync
  // below would silently overwrite it on Windows (Node renames replace the
  // target). Refuse instead and keep both launches; the caller (MCP
  // transaction / rename command) surfaces the message. A same-named source
  // (case-only rename, old and new fold to one file) is not a collision.
  if (
    oldName.toLowerCase() !== newName.toLowerCase() &&
    launches.some((f) => f.toLowerCase() === `${oldName.toLowerCase()}.launch`) &&
    launches.some((f) => f.toLowerCase() === `${newName.toLowerCase()}.launch`)
  ) {
    throw new Error(`a launch configuration named "${newName}.launch" already exists — rename or delete it first (no overwrite)`);
  }

  // ---- all reads and in-memory edits done — now write ----
  // .launch first: it is the write most likely to fail (AV lock on the old
  // file), and while .project still carries the OLD name a failure here
  // leaves the tree fully consistent — a retry re-reads oldName and heals
  // everything. Writing .project first would flip the commit point: a
  // failed .launch write then leaves MAPPED_RESOURCE_PATHS pointing at the
  // old project forever (the retry can no longer match the old name).
  for (const e of launchEdits) {
    fs.writeFileSync(path.join(projectRoot, e.file), serializeXml(e.dom), 'utf-8');
  }
  if (renameLaunch) {
    fs.renameSync(path.join(projectRoot, renameLaunch), path.join(projectRoot, newName + '.launch'));
  }

  saveProjectFile(projectRoot, p);

  // reset .wvproj state under the new name
  for (const ent of fs.readdirSync(projectRoot)) {
    if (ent.toLowerCase().endsWith('.wvproj')) {
      fs.rmSync(path.join(projectRoot, ent), { force: true });
    }
  }
  fs.writeFileSync(path.join(projectRoot, newName + '.wvproj'), '', 'utf-8');

  // 4. .template flash target
  if (!opts.isSlave) {
    const tpl = readTemplate(projectRoot);
    const tp = tpl.values['Target Path'];
    if (tp) {
      const m = tp.match(/^(.+[\\/]).+?(\.[^\\/]+)$/); // dir + basename + extension
      if (m) {
        templateSet(projectRoot, 'Target Path', m[1] + newName + m[2]);
      }
    }
  }
}

/**
 * Repair linked resources whose target does not exist on this machine.
 * EVT packages often ship .project files with absolute paths from the
 * packager's machine (e.g. E:/a_QingHeng/.../EXAM/SRC/StdPeriphDriver).
 * MRS2 rewrites such links when opening a project; we do the same: search
 * the stale path's trailing segments against the project's ancestors and,
 * when a match is found, rewrite the link as a portable
 * PARENT-N-PROJECT_LOC URI. Returns the number of repaired links.
 */
/** the would-be repair target for one stale linked folder, or null when no
 *  candidate resolves on disk. Shared by the write-mode auto-repair and the
 *  read-only planner (staleLinkedFolders) — one search, two consumers. */
function searchStaleLinkFix(projectRoot: string, location: string): string | null {
  const staleSegs = toPosixParts(location);
  if (staleSegs.length < 2) return null;
  // closest ancestor wins (the tree the project actually lives in), then
  // most specific trailing path — otherwise a stale EVT path can match a
  // nested leftover copy of the same EVT instead of the real workspace
  for (let level = 0; level <= 6; level++) {
    let base = projectRoot;
    for (let i = 0; i < level; i++) base = path.dirname(base);
    for (let tail = staleSegs.length - 1; tail >= 1; tail--) {
      const suffix = staleSegs.slice(staleSegs.length - tail);
      const cand = path.join(base, ...suffix);
      if (fs.existsSync(cand)) {
        return path.normalize(cand);
      }
    }
  }
  return null;
}

export function repairLinkedResources(projectRoot: string, p: MrsProjectFile): number {
  let repaired = 0;
  for (const link of p.linkedResources) {
    if (link.type !== 2 || fs.existsSync(link.location)) continue;
    const fixed = searchStaleLinkFix(projectRoot, link.location);
    if (!fixed) continue;
    const uri = makeLocationUri(projectRoot, fixed);
    const locEl = link.element.child('location') ?? link.element.child('locationURI');
    if (locEl) {
      // a variable URI only belongs in <locationURI>; a plain <location>
      // element (MRS1-style absolute path) must be converted, not reused —
      // otherwise Eclipse/CDT resolves the link as a relative filesystem
      // path and MRS2 shows the folder as broken
      locEl.name = 'locationURI';
      locEl.text = uri;
    } else {
      continue;
    }
    link.locationUri = uri;
    link.location = fixed;
    repaired++;
  }
  if (repaired > 0) {
    saveProjectFile(projectRoot, p);
  }
  return repaired;
}

/** can scanSources actually walk this linked-folder target? A target that is
 *  MISSING, exists but is NOT a directory (a stray file passes the old
 *  existsSync check and was then silently skipped by the scan's readdir
 *  failure — round18 P3-1), or cannot be READ (permission-locked dirs
 *  stat fine and were still skipped silently — round19 P3-1) counts as
 *  unscannable. statSync (not lstat): a junction/symlink pointing at a real
 *  directory IS scannable. */
export function unscannableLinkedTarget(location: string): boolean {
  let st: fs.Stats;
  try {
    st = fs.statSync(location);
  } catch {
    return true; // missing / unreadable — the scan would skip it silently
  }
  if (!st.isDirectory()) return true;
  let dir: fs.Dir | undefined;
  try {
    // O(1) readability probe: opening + one read proves the directory can be
    // enumerated; the old full readdirSync allocated every entry and ran for
    // each linked folder several times per build (round16 perf P1). A
    // walk-level readdir failure still surfaces as a ScanError, so a
    // "opens but cannot list" directory can never silently drop sources.
    dir = fs.opendirSync(location);
    dir.readSync();
    return false;
  } catch {
    return true; // stat-able but not walkable
  } finally {
    try {
      dir?.closeSync();
    } catch {
      // already closed / never opened
    }
  }
}

/** READ-ONLY: the project's linked folders whose target directory does not
 *  exist on disk, each with the would-be repair target when one resolves.
 *  The extension's first-open auto-repair applies exactly this fix; the MCP
 *  build/export gate reports it instead of writing (round15 — with
 *  auto-repair off, scanSources would silently SKIP the missing directory
 *  and a copied EVT project would build/export without entire linked
 *  source trees). */
export function staleLinkedFolders(
  projectRoot: string
): Array<{ name: string; locationUri: string; location: string; suggestedFix?: string }> {
  const p = readProjectFile(projectRoot, { repair: false });
  const out: Array<{ name: string; locationUri: string; location: string; suggestedFix?: string }> = [];
  for (const link of p.linkedResources) {
    if (link.type !== 2 || !unscannableLinkedTarget(link.location)) continue;
    const fix = searchStaleLinkFix(projectRoot, link.location);
    out.push({
      name: link.name,
      locationUri: link.locationUri,
      location: link.location,
      ...(fix ? { suggestedFix: makeLocationUri(projectRoot, fix) } : {}),
    });
  }
  return out;
}

function toPosixParts(p: string): string[] {
  return p.split('\\').join('/').split('/').filter((s) => s.length > 0 && !/^[A-Za-z]:$/.test(s) && s !== '.');
}
