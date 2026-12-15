/**
 * Workspace project registry: discovers MRS projects, tracks the active
 * project, persists the selection, and notifies views.
 */
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { Cproject, foldPathOnPlatform } from '../core/cproject';
import { isOutsideRelPath } from '../core/macros';
import { MrsProjectFile, readProjectFile, linkedFolderMap, watchableLinkedDirs } from '../core/projectFile';
import { migrateLegacyCppNature } from '../core/projectType';
import { readTemplate, TemplateData } from '../core/templateFile';
import { selectInstall, InstallSelection, InstallFieldCheck, flavorLabel, launcherFileNames, mergeCustomToolchains, CustomToolchain, MrsInstall, selectToolchain, toolchainArchProblem, ToolchainInfo } from '../core/toolchain';
import { findProjectRoots, isLegalProjectRoot } from '../core/discover';
import { parseSolution } from '../core/solution';
import { SOURCE_WATCHER_GLOB, classifySourceExt } from '../core/scan';
import { t } from '../core/i18n';

export class MrsProject {
  readonly root: string;
  projectName!: string;
  projectFile!: MrsProjectFile;
  cproject!: Cproject;
  template!: TemplateData;
  /** lazily computed kernel info; null = stale, undefined = no kernel */
  private kernelInfo: { kernelName: string; isMaster?: boolean; mate?: string } | null | undefined = null;
  /** memoized selectToolchain result (0.3.0-3): builds, the info view and
   *  the terminal all resolve the same pure lookup repeatedly — a hit skips
   *  it. The POSIX arch check in toolchain() deliberately stays OUTSIDE the
   *  memo (its warning must never disappear). Cleared on reload() and on
   *  mrvc.* configuration changes (custom toolchains can change without any
   *  memo-key input changing). */
  private toolchainMemoKey = '';
  private toolchainMemoValue: ToolchainInfo | null = null;

  constructor(root: string) {
    this.root = root;
    this.reload();
  }

  reload(): void {
    this.kernelInfo = null;
    this.toolchainMemoKey = '';
    this.toolchainMemoValue = null;
    this.projectFile = readProjectFile(this.root);
    this.projectName = this.projectFile.name || path.basename(this.root);
    this.cproject = Cproject.load(this.root);
    this.template = readTemplate(this.root);
  }

  /** drop the memoized toolchain (config-change invalidation) */
  expireToolchainMemo(): void {
    this.toolchainMemoKey = '';
    this.toolchainMemoValue = null;
  }

  get buildDir(): string {
    return path.join(this.root, this.cproject.configName);
  }

  /**
   * Every configuration's output directory — a configuration's name IS its
   * output directory name (MRS convention), so a multi-configuration project
   * owns one output dir per configuration. `buildDir` is the ACTIVE one; the
   * tree decorations must recognize all of them (user report 2026-11-20: in
   * BLE-like dual-config projects only the active dir was colored, the other
   * configuration's directory looked like an ordinary folder).
   */
  get outputDirs(): string[] {
    return this.cproject.configurationNames.map((n) => path.join(this.root, n));
  }

  /**
   * CDT logic path (posix, project-root relative, linked content rooted at
   * the link name) of a file/folder inside this project, or undefined when
   * it lives outside both.
   */
  logicPathOf(fsPath: string): string | undefined {
    const rel = path.relative(this.root, fsPath);
    if (!isOutsideRelPath(rel)) {
      return rel.split(path.sep).join('/');
    }
    const link = this.projectFile.linkedResources.find(
      (l) => l.type === 2 && (fsPath === l.location || fsPath.startsWith(l.location + path.sep))
    );
    if (!link) return undefined;
    return path.join(link.name, path.relative(link.location, fsPath)).split(path.sep).join('/');
  }

  /**
   * True when a path belongs to this project for source-set change tracking:
   * inside the root, inside an explicit `.project` link (both `logicPathOf`),
   * or inside an IMPLICIT linked folder. Newer EVT projects keep their shared
   * folders (Startup / Core / Ld / …) only in the MRS2 model, so they exist
   * solely as Cproject-resolved sourceEntries links — the linked-dir watcher
   * covers them, `logicPathOf` does not, and their file events were dropped.
   * Linked folders are compared case-folded: watcher events carry the
   * editor's path spelling, which need not match the stored link text.
   */
  ownsSourcePath(fsPath: string, folded = foldPathOnPlatform(path.resolve(fsPath))): boolean {
    if (this.logicPathOf(fsPath)) return true;
    for (const dir of this.cproject.linkedFolders.values()) {
      const base = foldPathOnPlatform(path.resolve(dir));
      if (folded === base || folded.startsWith(base + path.sep)) return true;
    }
    return false;
  }

  get hexPath(): string {
    // the default download target follows the generator's naming: the
    // PREFIXED image when one exists on disk, else the prefix-less legacy
    // image, else the prefixed path (the "run Build first" message points
    // at the name the NEXT build will produce) — a bare targetName lookup
    // handed a STALE prefix-less image to the flasher (review round2 P2)
    const ext = this.cproject.flashFormat === 'binary' ? 'bin' : 'hex';
    const prefix = this.cproject.outputPrefix;
    const stem = `${this.cproject.targetName}.${ext}`;
    if (prefix) {
      const prefixed = path.join(this.buildDir, `${prefix}${stem}`);
      if (fs.existsSync(prefixed)) return prefixed;
    }
    const legacy = path.join(this.buildDir, stem);
    if (fs.existsSync(legacy)) return legacy;
    return path.join(this.buildDir, `${prefix}${stem}`);
  }

  toolchain(install: MrsInstall | null, request: string): ToolchainInfo | null {
    // memoized pure resolution (0.3.0-3) — the arch judgment below still
    // runs on every call on purpose
    const key = `${install?.root ?? ''}|${request}|${this.cproject.rvGccVersion}|${this.cproject.storedPrefix}`;
    if (key !== this.toolchainMemoKey) {
      this.toolchainMemoKey = key;
      this.toolchainMemoValue = selectToolchain(install, request, this.cproject.rvGccVersion, this.cproject.storedPrefix);
    }
    const tc = this.toolchainMemoValue;
    if (tc) {
      // mixed-arch packages (mac V2.4: GCC8 x86_64 + GCC12/15 arm64) pass the
      // startup gate with their native toolchains; the toolchain this project
      // actually selected is judged HERE, on EVERY call — toolchain() runs at
      // user-action frequency (build / flash / terminal / properties page), so
      // the warning must not silently disappear after the first attempt
      // (round20 §5.1: a deduped warning left later builds with only the
      // misleading "no RISC-V toolchain found" message)
      const problem = toolchainArchProblem(tc);
      if (problem) {
        void vscode.window.showWarningMessage(t('toolchainArchMismatch', problem.toolchain, problem.foundArch, problem.hostArch));
        return null;
      }
    }
    return tc;
  }

  /**
   * Multi-core role from `.kernel` (authoritative project-side copy), with
   * the `.wvproj` basic.kernel JSON as fallback. Undefined for single-core
   * projects — CH32H417 EVT solutions carry V3F/V5F pairs. Cached per
   * reload: the tree calls this for every rendered row.
   */
  get kernel(): { kernelName: string; isMaster?: boolean; mate?: string } | undefined {
    if (this.kernelInfo !== null) return this.kernelInfo;
    const read = (f: string): Record<string, unknown> | undefined => {
      try {
        return JSON.parse(fs.readFileSync(f, 'utf-8'));
      } catch {
        return undefined;
      }
    };
    let result: { kernelName: string; isMaster?: boolean; mate?: string } | undefined;
    const file = read(path.join(this.root, '.kernel'));
    if (file && typeof file.kernelName === 'string') {
      result = file as { kernelName: string; isMaster?: boolean; mate?: string };
    } else {
      const wvproj = read(path.join(this.root, `${this.projectName}.wvproj`)) as
        | { basic?: { kernel?: { kernelName?: string } } }
        | undefined;
      const k = wvproj?.basic?.kernel;
      if (k && typeof k.kernelName === 'string') {
        result = k as { kernelName: string; isMaster?: boolean; mate?: string };
      }
    }
    this.kernelInfo = result;
    return result;
  }
}

/**
 * An MRS solution (.wvsln): a named group of standard projects. Members are
 * regular MrsProjects in the store, referenced by root; the same project may
 * theoretically be referenced by several solutions (EVT solutions sometimes
 * cross-reference projects in other directories).
 */
export class MrsSolution {
  readonly file: string;
  readonly dir: string;
  readonly name: string;
  /** project names from BuildOrder=; empty = file order */
  readonly buildOrder: string[];
  /** raw member lines whose directory does not exist (stale absolute paths) */
  readonly droppedPaths: string[];
  private readonly memberRoots: string[] = [];

  constructor(file: string, private store: ProjectStore) {
    this.file = file;
    this.dir = path.dirname(file);
    this.name = path.basename(file, '.wvsln');
    const parsed = parseSolution(file);
    this.buildOrder = parsed.buildOrder ?? [];
    this.droppedPaths = parsed.dropped.map((d) => d.raw);
    for (const entry of parsed.entries) {
      const proj = store.add(entry.resolved);
      if (proj) this.memberRoots.push(entry.resolved);
    }
  }

  static key(file: string): string {
    return ProjectStore.key(file);
  }

  /** members in BuildOrder order (file order when no BuildOrder line) */
  get members(): MrsProject[] {
    const list = this.memberRoots.map((r) => this.store.get(r)).filter((p): p is MrsProject => !!p);
    if (!this.buildOrder.length) return list;
    const rank = (p: MrsProject): number => {
      const i = this.buildOrder.indexOf(p.projectName);
      return i === -1 ? this.buildOrder.length : i;
    };
    return list.slice().sort((a, b) => rank(a) - rank(b));
  }
}

export interface ProjectChangeEvent {
  /** specific project roots affected (when omitted or `all: true`, every
   *  loaded project should be treated as invalidated) */
  roots?: string[];
  all?: boolean;
}

export class ProjectStore implements vscode.Disposable {
  private projects = new Map<string, MrsProject>(); // key: root path (lowercase on win)
  private solutions = new Map<string, MrsSolution>(); // key: .wvsln path (lowercase on win)
  private _active: MrsProject | null = null;
  private watchers = new Map<string, vscode.Disposable[]>(); // per project root
  private srcWatchers: vscode.Disposable[] = []; // workspace-wide source files
  /** build tasks (wired in extension.ts) suspend watcher-driven tree
   *  refreshes: make's obj/ write storm would otherwise re-render the tree
   *  every debounce window and blink the linked-folder decorations
   *  white↔blue for the whole build */
  private treeRefreshSuspendCount = 0;
  /** scoped tree-refresh channel: watchers no longer fire the whole store —
   *  they record the DIRECTORY whose tree node must re-read its children
   *  (the folder a source file appeared in / disappeared from, the build
   *  output dir) and the tree provider fires only those nodes. A full-store
   *  fire re-renders every expanded node and makes the async file-decoration
   *  pass repaint linked folders white→blue (user report 2026-11-13). */
  private readonly _onTreeDirsChanged = new vscode.EventEmitter<string[]>();
  readonly onTreeDirsChanged = this._onTreeDirsChanged.event;
  private pendingTreeDirs = new Set<string>();
  private treeDirsTimer: NodeJS.Timeout | undefined;
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChange = this._onDidChange.event;
  /** fires ONLY when the project set, project configuration, or compilable
   *  source-file set changed — NOT on pure active-project selection changes
   *  (setActive). Carries the affected project root(s) when known so
   *  IntelliSense and asmNavigation caches can invalidate O(1) affected
   *  projects instead of rescanning the entire workspace (Batch 3). */
  private readonly _onDidChangeProjects = new vscode.EventEmitter<ProjectChangeEvent>();
  readonly onDidChangeProjects = this._onDidChangeProjects.event;

  constructor(private context: vscode.ExtensionContext) {
    this.watchWorkspaceSources();
  }

  get active(): MrsProject | null {
    return this._active;
  }

  get all(): MrsProject[] {
    return [...this.projects.values()];
  }

  /** drop every project's toolchain memo — called when any mrvc.* setting
   *  changes (a custom-toolchain edit can change the resolution without any
   *  memo-key input changing) */
  expireToolchainMemos(): void {
    for (const p of this.projects.values()) p.expireToolchainMemo();
  }

  get solutionList(): MrsSolution[] {
    return [...this.solutions.values()];
  }

  static key(root: string): string {
    return process.platform === 'win32' ? path.normalize(root).toLowerCase() : path.normalize(root);
  }

  /** called by the task wiring while one of OUR build/clean/flash tasks runs */
  suspendTreeRefresh(): void {
    this.treeRefreshSuspendCount++;
    // fold a pending scoped flush back into the pending set: the dirs stay
    // pending and are flushed after the build ends (resumeTreeRefresh)
    if (this.treeDirsTimer) {
      clearTimeout(this.treeDirsTimer);
      this.treeDirsTimer = undefined;
    }
  }

  /** true while watcher-driven refreshes are suspended (task-end wiring
   *  notes its build dirs through the same pending set) */
  isTreeRefreshSuspended(): boolean {
    return this.treeRefreshSuspendCount > 0;
  }

  resumeTreeRefresh(): void {
    this.treeRefreshSuspendCount = Math.max(0, this.treeRefreshSuspendCount - 1);
    if (this.treeRefreshSuspendCount === 0 && this.pendingTreeDirs.size) {
      this.scheduleTreeDirsFlush();
    }
  }

  /** record a source-file creation/deletion: always refreshes the scoped tree
   *  dir, and notifies IntelliSense listeners when the file has a compilable
   *  source extension (so new/deleted .c/.cpp/.S files reach compile_commands
   *  without needing a build or a full-store fire). */
  private noteSourceFileChange(uri: vscode.Uri): void {
    this.noteTreeDirs(path.dirname(uri.fsPath));
    if (classifySourceExt(uri.fsPath)) {
      // locate EVERY loaded project owning this path (root, explicit OR
      // implicit linked folder) so incremental IntelliSense / asmNavigation
      // caches invalidate only the affected projects — and ignore unrelated
      // files outside all projects
      const affected: string[] = [];
      const folded = foldPathOnPlatform(path.resolve(uri.fsPath));
      for (const p of this.projects.values()) {
        try {
          if (p.ownsSourcePath(uri.fsPath, folded)) affected.push(p.root);
        } catch {
          // ignore unreadable project
        }
      }
      if (affected.length) {
        this._onDidChangeProjects.fire({ roots: affected });
      }
    }
  }

  /** record directories whose tree nodes must re-read their children.
   *  While a build is running the dirs only accumulate (the tree stays
   *  frozen); otherwise they flush through the debounced scoped event. */
  noteTreeDirs(...dirs: (string | undefined)[]): void {
    for (const d of dirs) {
      if (d) this.pendingTreeDirs.add(d);
    }
    this.scheduleTreeDirsFlush();
  }

  private scheduleTreeDirsFlush(delay = 400): void {
    if (this.treeRefreshSuspendCount > 0) return; // dirs stay pending
    if (this.treeDirsTimer) return; // a flush is already pending
    this.treeDirsTimer = setTimeout(() => {
      this.treeDirsTimer = undefined;
      // the suspension may have started AFTER this debounce was queued —
      // keep the dirs pending for the post-build resume
      if (this.treeRefreshSuspendCount > 0) return;
      if (!this.pendingTreeDirs.size) return;
      const dirs = [...this.pendingTreeDirs];
      this.pendingTreeDirs.clear();
      this._onTreeDirsChanged.fire(dirs);
    }, delay);
  }

  get(root: string): MrsProject | undefined {
    return this.projects.get(ProjectStore.key(root));
  }

  /**
   * Open dialog (files only — MRS2-style type dropdown in the corner):
   *   .wvproj file → open its folder in a NEW VSCode window (the .wvproj is
   *                  THE open entry; .project/.cproject only participate in
   *                  the three-file legality check, they are not open targets)
   *   .wvsln file  → generate the companion .code-workspace and open it in a
   *                  NEW VSCode window (loads the solution)
   * Folders are opened through the dedicated openFolder() command instead —
   * canSelectFolders cannot be combined with filters: VSCode ignores filters
   * in folder mode.
   */
  async openProject(): Promise<void> {
    const picks = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectMany: false,
      openLabel: 'Open MRS Project / Solution',
      title: 'Open MRS Project / Solution',
      filters: {
        // ONLY the open-entry markers (.wvproj / .wvsln) — user rule
        // (round4 final): .project/.cproject are mandatory COMPANION files,
        // never open targets, so they stay out of the filters
        'MRS Project / Solution (*.wvproj, *.wvsln)': ['wvproj', 'wvsln'],
        'MRS Project (*.wvproj)': ['wvproj'],
        'MRS Solution (*.wvsln)': ['wvsln'],
        'All Files (*.*)': ['*'],
      },
    });
    if (!picks?.length) return;
    const sel = picks[0].fsPath;

    if (sel.toLowerCase().endsWith('.wvsln')) {
      await this.openSolutionWindow(sel);
      return;
    }
    await this.openFolderWindow(path.dirname(sel));
  }

  /**
   * Folder-only open dialog (no file filters — VSCode/Windows hide the type
   * dropdown in folder mode). Opens the picked folder in a NEW VSCode window;
   * projects are discovered there.
   */
  async openFolder(): Promise<void> {
    const picks = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      openLabel: 'Open MRS Folder',
      title: 'Open MRS Folder',
    });
    if (!picks?.length) return;
    await this.openFolderWindow(picks[0].fsPath);
  }

  /** open a project folder in a new window; projects are discovered there */
  private async openFolderWindow(root: string): Promise<void> {
    // the SAME legality contract as everywhere else (round5 §2): the root
    // itself must be a legal project root (all three files), or it must
    // contain legal projects deeper — a .project-without-.cproject half
    // deletion previously slipped through here and opened an empty window
    if (!isLegalProjectRoot(root) && !findProjectRoots(root).length) {
      vscode.window.showErrorMessage(t('noProjectInFolder'));
      return;
    }
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(root), { forceNewWindow: true });
  }

  /**
   * Open a solution in a new window: generate a companion .code-workspace
   * (solution dir as folder + mrvc.solution setting) next to the .wvsln and
   * open that. The workspace setting re-triggers the solution load on
   * activation — the explicit "opened this .wvsln" state.
   */
  private async openSolutionWindow(slnFile: string): Promise<void> {
    const dir = path.dirname(slnFile);
    const name = path.basename(slnFile, '.wvsln');
    const wsFile = path.join(dir, `${name}.code-workspace`);
    // a hand-maintained .code-workspace (extra folders/settings the user
    // added) must not be silently replaced by our 4-line companion — same
    // overwrite gate as Generate Solution / Export As CMake
    if (fs.existsSync(wsFile)) {
      const pick = await vscode.window.showWarningMessage(t('overwriteConfirm', path.basename(wsFile)), { modal: true }, t('overwrite'));
      if (pick !== t('overwrite')) return;
    }
    const ws = {
      folders: [{ path: '.' }],
      settings: { 'mrvc.solution': slnFile },
    };
    try {
      fs.writeFileSync(wsFile, JSON.stringify(ws, null, '\t'), 'utf-8');
    } catch (e) {
      vscode.window.showErrorMessage(t('wsFileWriteFailed', msg(e)));
      return;
    }    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(wsFile), { forceNewWindow: true });
  }

  add(root: string): MrsProject | null {
    // legality (0.2.8, single contract with discover.ts): a valid MRS
    // project carries ALL THREE files — the 工程名.wvproj open marker and
    // the companions .project (parseable description) and .cproject (build
    // configuration). A folder missing any of them is debris (probe/scratch
    // leftovers) and previously crashed the loader with an ENOENT on the
    // .cproject read
    if (!isLegalProjectRoot(root)) {
      // name the files that are actually missing — the warning must match
      // reality (round3 §3 / round5 §1: the contract is 工程名.wvproj +
      // companions .project and .cproject). The whole probe is guarded:
      // the root may have vanished or become unreadable between discovery
      // and this call, and a throw here would abort the ENTIRE workspace
      // scan mid-loop (round6 §2)
      let missing = '.wvproj, .project, .cproject';
      try {
        missing = (['.wvproj', '.project', '.cproject'] as const)
          .filter((f) =>
            f === '.wvproj'
              ? !fs.readdirSync(root).some((n) => n.toLowerCase().endsWith('.wvproj'))
              : !fs.existsSync(path.join(root, f))
          )
          .join(', ');
      } catch {
        // unreadable/vanished — report the full triple as missing
      }
      vscode.window.showWarningMessage(t('cprojectMissingSkipped', path.basename(root), missing));
      return null;
    }
    try {
      const key = ProjectStore.key(root);
      // re-adding an existing root must reuse the instance: replacing it
      // would orphan store.active (the old object stops receiving reloads)
      const existing = this.projects.get(key);
      if (existing) return existing;
      const proj = new MrsProject(root);
      // one-time repair for projects converted by MRVC <= 0.2.2 (legacy nature
      // id): normalize it and mirror the C options BEFORE the watcher starts,
      // so the writes don't bounce back as watcher reloads
      if (!cppNatureMigrated.has(key)) {
        cppNatureMigrated.add(key);
        try {
          if (migrateLegacyCppNature(root)) {
            proj.reload();
            void vscode.window.showInformationMessage(t('cppNatureMigrated', proj.projectName));
          }
        } catch {
          // best-effort repair: never block loading a project over it
        }
      }
      this.projects.set(key, proj);
      // NOTE: the active project is NOT auto-assigned here — discovery sets
      // it once, after the full scan, so the marker never flickers
      this.saveState();
      this.watchProject(root);
      this._onDidChange.fire();
      this._onDidChangeProjects.fire({ roots: [proj.root] });
      return proj;
    } catch (e) {
      vscode.window.showErrorMessage(t('openProjectFailed', msg(e)));
      return null;
    }
  }

  setActive(proj: MrsProject): void {
    // unchanged active project = nothing to persist or re-render: firing here
    // made every F7 blink the tree once at build start (round: user report)
    if (this._active === proj) return;
    this._active = proj;
    this.saveState();
    this._onDidChange.fire();
  }

  /** register a solution (.wvsln); its member projects join the store */
  addSolution(file: string): MrsSolution | null {
    const key = MrsSolution.key(file);
    const existing = this.solutions.get(key);
    if (existing) return existing;
    if (!fs.existsSync(file)) return null;
    const sol = new MrsSolution(file, this);
    this.solutions.set(key, sol);
    if (!this._active) {
      const first = sol.members[0];
      if (first) this._active = first;
    }
    this.saveState();
    this._onDidChange.fire();
    this._onDidChangeProjects.fire({ all: true });
    return sol;
  }

  /** unregister a solution (member projects stay in the store) */
  removeSolution(file: string): void {
    if (this.solutions.delete(MrsSolution.key(file))) {
      this.saveState();
      this._onDidChange.fire();
      this._onDidChangeProjects.fire({ all: true });
    }
  }

  remove(root: string): void {
    this.projects.delete(ProjectStore.key(root));
    this.unwatchProject(root);
    if (this._active && ProjectStore.key(this._active.root) === ProjectStore.key(root)) {
      this._active = this.projects.values().next().value ?? null;
    }
    this.saveState();
    this._onDidChange.fire();
    this._onDidChangeProjects.fire({ roots: [root] });
  }

  /**
   * Re-scan the workspace folders: drop projects whose root has vanished
   * (folder renamed/deleted outside MRVC), then discover what is there now.
   * Bound to the tree's Refresh button.
   */
  async refreshWorkspace(): Promise<void> {
    // the SAME legality contract as discovery (round2 §3): a loaded project
    // whose .cproject (or .project) was deleted is a zombie — drop it
    for (const p of this.all) {
      if (!isLegalProjectRoot(p.root)) {
        this.remove(p.root);
      }
    }
    await this.discoverInWorkspace();
    // The button means "look at the disk again" — an UNCHANGED project set
    // fires nothing above, so expanded nodes kept their cached children and
    // files added/removed inside a project never re-rendered (user report
    // 2026-11-12: deleted flattened logs stayed in the tree across refreshes).
    // Fire unconditionally: the tree re-reads every folder in getChildren.
    this._onDidChange.fire();
    this._onDidChangeProjects.fire({ all: true });
  }

  reloadActive(): void {
    const p = this._active;
    if (p) {
      try {
        p.reload();
        brokenConfigWarned.delete(ProjectStore.key(p.root));
      } catch (e) {
        warnBrokenConfig(p.root, e);
      }
    }
    this._onDidChange.fire();
    this._onDidChangeProjects.fire(p ? { roots: [p.root] } : { all: true });
  }

  /** re-parse the active project WITHOUT firing a tree refresh — used by the
   *  build path right before makefile generation (nothing visible changes;
   *  a full re-render here blinked the whole tree at build start) */
  reloadActiveQuiet(): void {
    const p = this._active;
    if (p) this.reloadProjectQuiet(p);
  }

  /** re-parse ONE project WITHOUT firing a tree refresh — used by the build
   *  paths, which know the project they are about to build. The ACTIVE
   *  project can change while a multi-await build is in flight (the tree
   *  selection listener), so reloadActiveQuiet is not a safe stand-in for a
   *  specific project. */
  reloadProjectQuiet(proj: MrsProject): void {
    try {
      proj.reload();
      brokenConfigWarned.delete(ProjectStore.key(proj.root));
    } catch (e) {
      warnBrokenConfig(proj.root, e);
    }
  }

  /** reload one project after a direct .project/.cproject edit and notify views */
  reloadProject(proj: MrsProject): void {
    if (proj) {
      try {
        proj.reload();
        brokenConfigWarned.delete(ProjectStore.key(proj.root));
      } catch (e) {
        warnBrokenConfig(proj.root, e);
      }
    }
    this._onDidChange.fire();
    this._onDidChangeProjects.fire(proj ? { roots: [proj.root] } : { all: true });
  }

  /**
   * Scan workspace folders for projects (plain findProjectRoots walk).
   * Solutions are NOT auto-discovered from folders — they only join the
   * store when the user explicitly opens a .wvsln file (openProject).
   */
  async discoverInWorkspace(): Promise<MrsProject[]> {
    const found: MrsProject[] = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      for (const root of findProjectRoots(folder.uri.fsPath)) {
        const proj = this.add(root);
        if (proj) found.push(proj);
      }
    }
    // NOTE: no automatic active assignment — the status bar reflects the
    // project the user last built (or the first member of an opened
    // solution); the tree carries no marker
    return found;
  }

  private saveState(): void {
    const roots = this.all.map((p) => p.root);
    this.context.workspaceState.update('mrvc.projects', roots);
    this.context.workspaceState.update('mrvc.active', this._active?.root ?? undefined);
    // solutions are deliberately NOT persisted: they only exist because the
    // user explicitly opened a .wvsln in this session
  }

  /**
   * Last folder a project was created in (MRS2 HistroyManager.lastCreateProjectPath
   * equivalent): the new-project wizard pre-fills its location picker with it.
   * globalState on purpose — MRS2's history is machine-wide, not per workspace.
   */
  getLastCreateDir(): string | undefined {
    const dir = this.context.globalState.get<string>('mrvc.lastCreateDir');
    return dir && fs.existsSync(dir) ? dir : undefined;
  }

  setLastCreateDir(dir: string): void {
    void this.context.globalState.update('mrvc.lastCreateDir', dir);
  }

  restoreState(): void {
    const roots = this.context.workspaceState.get<string[]>('mrvc.projects') ?? [];
    for (const r of roots) {
      if (isLegalProjectRoot(r)) {
        try {
          this.projects.set(ProjectStore.key(r), new MrsProject(r));
          this.watchProject(r);
        } catch {
          // project vanished or broken
        }
      }
    }
    const activeRoot = this.context.workspaceState.get<string>('mrvc.active');
    this._active = activeRoot ? (this.get(activeRoot) ?? null) : null;
  }

  private watchProject(root: string): void {
    const key = ProjectStore.key(root);
    if (this.watchers.has(key)) return;
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, '{.project,.cproject,.template}'));
    const onChange = () => {
      const p = this.projects.get(key);
      if (p) {
        try {
          p.reload();
          // the file was fixed — a LATER breakage must warn again
          brokenConfigWarned.delete(key);
        } catch (e) {
          warnBrokenConfig(root, e);
          return;
        }
        // the .project may have gained/lost/retargeted linked folders
        // (Add/Remove Linked Folder, a MRS2-side edit) — re-align their
        // watchers with the fresh state; the .cproject may have changed the
        // configuration set (switch/add/rename/delete) — re-align the
        // output-dir watcher too (round4 P3)
        this.syncLinkedWatchers(p);
        this.syncOutputWatchers(p);
        this._onDidChange.fire();
        this._onDidChangeProjects.fire({ roots: [p.root] });
      }
    };
    const onDelete = () => {
      // the legality contract broken (either required file deleted
      // externally) means the project is gone — drop it from the store
      // instead of keeping a zombie that would build from stale config
      // (round2 §3: .cproject-only deletion previously kept the project)
      if (!isLegalProjectRoot(root)) {
        this.remove(root);
      }
    };
    // source-file watcher per project root: covers solution members that
    // live OUTSIDE the workspace folders (the workspace-wide watcher in
    // watchWorkspaceSources cannot see them). Content EDITS don't change the
    // tree (same entry, same flags) — only create/delete do.
    const srcWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, SOURCE_WATCHER_GLOB));
    const srcBump = (uri: vscode.Uri) => this.noteSourceFileChange(uri);
    this.watchers.set(key, [
      watcher,
      watcher.onDidChange(onChange),
      watcher.onDidCreate(onChange),
      watcher.onDidDelete(onDelete),
      srcWatcher,
      srcWatcher.onDidCreate(srcBump),
      srcWatcher.onDidDelete(srcBump),
    ]);
    // linked folders OUTSIDE the root get their own watchers (they are not
    // covered by any of the above); re-synced whenever the .project changes,
    // because links can be added/removed/retargeted at any time. The
    // output-dir watcher lives in its own map (it is rebuilt whenever the
    // configuration set changes — syncOutputWatchers).
    const p = this.projects.get(key);
    if (p) {
      this.syncLinkedWatchers(p);
      this.syncOutputWatchers(p);
    } else {
      this.outputWatchers.set(key, this.watchBuildDir(key, root));
    }
  }

  /** linked-dir watchers per project: key = resolved absolute directory →
   *  watcher + event disposables. Create/delete of source files there must
   *  refresh the tree like everywhere else — before this, changes in the
   *  external HAL/LIB/StdPeriphDriver-style trees were invisible until a
   *  manual Refresh (user request 0.3.3). */
  private readonly linkedWatchers = new Map<string, Map<string, vscode.Disposable[]>>();
  /** per-project output-dir watcher + the glob it was built from (recreated
   *  when the configuration set changes — see syncOutputWatchers) */
  private readonly outputWatchers = new Map<string, vscode.Disposable[]>();
  private readonly outputWatchGlob = new Map<string, string>();

  /** re-align the linked-dir watchers with the project's CURRENT links:
   *  dispose the stale, watch the new (an absent directory is skipped —
   *  a broken/broken-yet link stays unwatched until it exists) */
  private syncLinkedWatchers(p: MrsProject): void {
    const key = ProjectStore.key(p.root);
    let perKey = this.linkedWatchers.get(key);
    if (!perKey) {
      perKey = new Map();
      this.linkedWatchers.set(key, perKey);
    }
    const wanted = new Set(watchableLinkedDirs(p.root, p.cproject.linkedFolders.values()));
    for (const [dir, list] of [...perKey]) {
      if (!wanted.has(dir)) {
        for (const d of list) d.dispose();
        perKey.delete(dir);
      }
    }
    for (const dir of wanted) {
      if (perKey.has(dir)) continue;
      if (!fs.existsSync(dir)) continue;
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(dir, SOURCE_WATCHER_GLOB));
      const bump = (uri: vscode.Uri) => this.noteSourceFileChange(uri);
      perKey.set(dir, [w, w.onDidCreate(bump), w.onDidDelete(bump)]);
    }
  }

  private unwatchLinked(key: string): void {
    const perKey = this.linkedWatchers.get(key);
    if (perKey) {
      for (const list of perKey.values()) {
        for (const d of list) d.dispose();
      }
      this.linkedWatchers.delete(key);
    }
  }

  /**
   * Build-output watcher: the output directories' contents (.o/.hex/...) and
   * their own existence are invisible to both watchers above, yet deletions
   * from the Explorer or the OS must refresh the tree. EVERY configuration's
   * directory is covered (round4 P3: with two configurations only the active
   * one was watched, so the other config's rows went stale after ReBuild/Clean
   * All); events note the containing DIRECTORY (scoped refresh — the products
   * node for the active dir, the folder node for the inactive ones).
   */
  private watchBuildDir(key: string, root: string): vscode.Disposable[] {
    const names = this.projects.get(key)?.cproject.configurationNames ?? ['obj'];
    const outWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, outputWatchPattern(names)));
    const bump = (uri: vscode.Uri) => this.noteTreeDirs(path.dirname(uri.fsPath));
    return [outWatcher, outWatcher.onDidChange(bump), outWatcher.onDidCreate(bump), outWatcher.onDidDelete(bump)];
  }

  /**
   * Re-align the output-dir watcher after the configuration set changed
   * (switch / add / rename / delete — from MRVC's own pages or a MRS2-side
   * .cproject edit): rebuild only when the watcher glob actually differs.
   */
  private syncOutputWatchers(p: MrsProject): void {
    const key = ProjectStore.key(p.root);
    const next = outputWatchPattern(p.cproject.configurationNames);
    if (this.outputWatchGlob.get(key) === next) return;
    const old = this.outputWatchers.get(key);
    if (old) for (const d of old) d.dispose();
    this.outputWatchers.set(key, this.watchBuildDir(key, p.root));
    this.outputWatchGlob.set(key, next);
  }

  /**
   * Workspace-wide watcher over source files: creating/deleting/renaming a
   * .c/.h/... must refresh the tree without a manual refresh (config files
   * have their own per-project watcher in watchProject). Content edits don't
   * change the tree; create/delete note the containing DIRECTORY so the tree
   * re-reads just that node (scoped, debounced).
   */
  private watchWorkspaceSources(): void {
    if (this.srcWatchers.length) return;
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, SOURCE_WATCHER_GLOB));
      const bump = (uri: vscode.Uri) => this.noteSourceFileChange(uri);
      this.srcWatchers.push(watcher, watcher.onDidCreate(bump), watcher.onDidDelete(bump));
    }
  }

  private unwatchProject(root: string): void {
    const key = ProjectStore.key(root);
    this.unwatchLinked(key);
    const out = this.outputWatchers.get(key);
    if (out) {
      for (const d of out) d.dispose();
      this.outputWatchers.delete(key);
    }
    this.outputWatchGlob.delete(key);
    const list = this.watchers.get(key);
    if (list) {
      for (const d of list) d.dispose();
      this.watchers.delete(key);
    }
  }

  dispose(): void {
    for (const list of this.watchers.values()) {
      for (const d of list) d.dispose();
    }
    this.watchers.clear();
    for (const d of this.srcWatchers) d.dispose();
    this.srcWatchers = [];
    // linked-dir watchers are created by syncLinkedWatchers OUTSIDE the
    // per-project lists — they must die with the store too (round53 P3-2)
    for (const perKey of this.linkedWatchers.values()) {
      for (const list of perKey.values()) {
        for (const d of list) d.dispose();
      }
    }
    this.linkedWatchers.clear();
    for (const list of this.outputWatchers.values()) {
      for (const d of list) d.dispose();
    }
    this.outputWatchers.clear();
    this.outputWatchGlob.clear();
    if (this.treeDirsTimer) clearTimeout(this.treeDirsTimer);
    this._onDidChange.dispose();
    this._onDidChangeProjects.dispose();
    this._onTreeDirsChanged.dispose();
  }
}

export function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Watcher brace-glob over EVERY configuration's output directory (the name
 * IS the dir name): `{obj1,obj2,obj1/**,obj2/**}`. Configuration names are
 * validated safe (no glob metacharacters — see isValidConfigName), so
 * joining them into one brace list is exact.
 */
export function outputWatchPattern(names: string[]): string {
  const uniq = [...new Set(names)];
  if (!uniq.length) uniq.push('obj');
  return `{${[...uniq, ...uniq.map((n) => `${n}/**`)].join(',')}}`;
}

/** per-root last-warned message: a repeated .cproject change event carrying
 *  the SAME defect must not spam; a fixed-then-rebroken file re-warns
 *  (the successful reload clears the entry) */
const brokenConfigWarned = new Map<string, string>();

/**
 * A persistent parse defect deserves a VISIBLE warning — the user would
 * otherwise keep building from the stale model (round5 P3). Only the
 * config-name validator's error qualifies: it is thrown AFTER a successful
 * XML parse, so it can never be a mid-write artifact; everything else
 * (truncated file, ENOENT during a save) stays silent as before.
 */
function warnBrokenConfig(root: string | undefined, e: unknown): void {
  const m = e instanceof Error ? e.message : String(e);
  if (!m.includes('unsafe configuration name')) return;
  const key = root ? ProjectStore.key(root) : '';
  if (brokenConfigWarned.get(key) === m) return;
  brokenConfigWarned.set(key, m);
  void vscode.window.showWarningMessage(t('projectConfigRejected', root ? path.basename(root) : '?', m));
}

/** one resolved install per settings combination — selectInstall re-reads
 *  product.json/manifests on every call and getInstall has ~14 callers */
let installCache: { key: string; selection: InstallSelection } | null = null;
/** install-choice notes fire once per settings state */
const installNotesShown = new Set<string>();
/** startup gate: the config listener that starts the extension once the paths
 *  are fixed, and the state the gate last prompted for */
let gateListener: vscode.Disposable | null = null;
let gatePrompted: string | null = null;
/** legacy C++ nature repaired once per project per session */
const cppNatureMigrated = new Set<string>();

/** the active installation, per the mrvc.mrs2InstallPath /
 *  mrvc.mrs3InstallPath / mrvc.toolchainOnlyPath / mrvc.mrsVersion settings
 *  (policy in selectInstall). The schema defaults are empty — with every
 *  field unset the platform's conventional locations are validated and
 *  adopted (fromDefault-marked), so zero-config still works without any
 *  "did the user set it" bookkeeping. */
export function selectMrsInstall(): InstallSelection {
  const cfg = vscode.workspace.getConfiguration('mrvc');
  const mrs2 = cfg.get<string>('mrs2InstallPath', '');
  const mrs3 = cfg.get<string>('mrs3InstallPath', '');
  const toolchain = cfg.get<string>('toolchainOnlyPath', '');
  const version = cfg.get<string>('mrsVersion', 'auto');
  // the schema defaults tell a suggestion apart from a user choice: a missing
  // default path is normal (warn only about values the user picked). The
  // schema defaults are EMPTY since the cross-platform settings — the
  // per-platform conventional locations are probed inside selectInstall.
  const mrs2Default = cfg.inspect<string>('mrs2InstallPath')?.defaultValue;
  const mrs3Default = cfg.inspect<string>('mrs3InstallPath')?.defaultValue;
  const key = [mrs2, mrs3, toolchain, version, mrs2Default, mrs3Default].join('|');
  if (installCache?.key !== key) {
    installProbeCount++;
    installCache = {
      key,
      selection: selectInstall({
        mrs2Path: mrs2,
        mrs3Path: mrs3,
        toolchainPath: toolchain,
        version,
        mrs2Default,
        mrs3Default,
      }),
    };
  }
  return installCache.selection;
}

/** test seam (0.3.0-3): how many times the cached selection actually
 *  re-invoked selectInstall — repeated builds with unchanged settings must
 *  not re-validate the installation at all */
export function installProbeCountForTests(): number {
  return installProbeCount;
}
let installProbeCount = 0;

export function getInstall(): MrsInstall | null {
  const selection = selectMrsInstall();
  announceInstallNotes(selection);
  if (!selection.install) return null;
  // user-provided toolchains (mrvc.customToolchains) override same-named
  // installed ones — every consumer (build, IntelliSense, flash, CMake)
  // resolves toolchains through this function
  const cfg = vscode.workspace.getConfiguration('mrvc');
  const custom = cfg.get<CustomToolchain[]>('customToolchains', []);
  return mergeCustomToolchains(selection.install, custom);
}

/** why a field failed validation, as a short phrase for the messages */
function fieldProblemText(check: InstallFieldCheck): string {
  switch (check.problem) {
    case 'missing':
      return t('installReasonMissing');
    case 'not-install':
      return t('installReasonNotInstall');
    case 'not-toolchain':
      return t('installReasonNotToolchain');
    case 'wrong-generation':
      return t('installReasonWrongGeneration', check.foundFlavor ? flavorLabel(check.foundFlavor as 'mrs2' | 'mrs3') : '?');
    case 'no-launcher': {
      const gen = check.field === 'mrs3InstallPath' ? 'mrs3' : 'mrs2';
      return t('installReasonNoLauncher', launcherFileNames(gen)[0]);
    }
    case 'wrong-arch':
      return t('installReasonWrongArch', check.foundArch ?? '?', process.arch);
    default:
      return '';
  }
}

/** `mrvc.mrs2InstallPath = <path> —— <reason>` per failed field */
function failedFieldsText(sel: InstallSelection): string {
  return sel.failedFields.map((f) => 'mrvc.' + f.field + ' = ' + f.path + ' — ' + fieldProblemText(f)).join('\n');
}

/** startup gate: without a VALID installation in one of the two fields the
 *  extension does not start (no tree, no commands, no watchers). Returns true
 *  when the caller may start; otherwise it reports the state — each checked
 *  field with the reason it failed — and, as soon as the settings are fixed,
 *  calls `onReady` itself, so no window reload is needed. A conventional-
 *  location install (`detected`) is only OFFERED for one-click adoption. */
export function installGate(context: vscode.ExtensionContext, onReady: () => void): boolean {
  const sel = selectMrsInstall();
  if (sel.install) return true;
  const stateKey = JSON.stringify([sel.notConfigured, sel.checks, sel.detected?.root ?? '']);
  if (gatePrompted !== stateKey) {
    gatePrompted = stateKey;
    const openBtn = t('installOpenSettings');
    const useLabel = sel.detected ? t('installUseDetected', sel.detected.label) : undefined;
    const swapLabel = sel.swappedFields ? t('installSwapValues') : undefined;
    const flavorText = (field: 'mrs2InstallPath' | 'mrs3InstallPath'): string => {
      const found = sel.checks.find((c) => c.field === field)?.foundFlavor;
      return found && found !== 'unknown' ? flavorLabel(found as 'mrs2' | 'mrs3') : '?';
    };
    const body =
      (sel.notConfigured ? t('installGateNotConfigured') : t('installGateNoInstall', failedFieldsText(sel))) +
      // name the swapped case explicitly: the two values sit in each other's field
      (sel.swappedFields ? ' ' + t('installSwappedFields', flavorText('mrs2InstallPath'), flavorText('mrs3InstallPath')) : '');
    const buttons = [openBtn, ...(useLabel ? [useLabel] : []), ...(swapLabel ? [swapLabel] : [])];
    void vscode.window.showErrorMessage(body, ...buttons).then((pick) => {
      if (pick === openBtn) {
        void vscode.commands.executeCommand(
          'workbench.action.openSettings',
          'mrvc.mrs2InstallPath mrvc.mrs3InstallPath mrvc.toolchainOnlyPath'
        );
      } else if (useLabel && pick === useLabel && sel.detected) {
        // adopt the detected install into the field of its own generation;
        // a rejected write (read-only settings, policy) must be visible —
        // the button otherwise looked dead (round16 P3 #48)
        const field = detectedFieldKey(sel.detected);
        const value = sel.detected.root;
        updateMrsSetting(field, value).then(undefined, (e) => reportSettingWriteFailure('mrvc.' + field, e));
      } else if (swapLabel && pick === swapLabel) {
        // the two values sit in each other's field — exchange them as one
        // transaction. Independent fire-and-forget writes could land one side
        // and fail the other, leaving mrs2InstallPath holding the MRS3 path
        // while mrs3 kept the old MRS2 path — the stored MRS2 path then
        // exists nowhere (round16 P3 #48). Settle BOTH first, put a landed
        // value back on a partial failure, and name the failed side.
        const swap = [
          { key: 'mrs2InstallPath', from: sel.mrs2PathValue, to: sel.mrs3PathValue },
          { key: 'mrs3InstallPath', from: sel.mrs3PathValue, to: sel.mrs2PathValue },
        ];
        void Promise.allSettled(swap.map((s) => updateMrsSetting(s.key, s.to))).then(async (results) => {
          const rejected = results
            .map((r, i) => (r.status === 'rejected' ? `${swap[i].key} (${msg(r.reason)})` : ''))
            .filter((s) => s.length > 0);
          if (!rejected.length) return;
          if (rejected.length < swap.length) {
            // a half swap already changed a field — restore both originals so
            // no field keeps the other generation's path
            await Promise.allSettled(swap.map((s) => updateMrsSetting(s.key, s.from)));
          }
          void vscode.window.showErrorMessage(
            `MRVC: swapping the install paths failed for ${rejected.length === swap.length ? 'both fields' : 'one field'} — ${rejected.join('; ')}. Set the values in Settings manually.`
          );
        });
      }
    });
  }
  if (!gateListener) {
    gateListener = vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        !e.affectsConfiguration('mrvc.mrs2InstallPath') &&
        !e.affectsConfiguration('mrvc.mrs3InstallPath') &&
        !e.affectsConfiguration('mrvc.toolchainOnlyPath') &&
        !e.affectsConfiguration('mrvc.mrsVersion')
      ) {
        return;
      }
      if (!selectMrsInstall().install) return;
      gateListener?.dispose();
      gateListener = null;
      gatePrompted = null;
      void vscode.window.showInformationMessage(t('installGateStarted'));
      onReady();
    });
    context.subscriptions.push(gateListener);
  }
  return false;
}

/** make the install decision visible: a field that failed validation (the other
 *  valid one is used), a preference that had to fall back, and the both-valid
 *  case (with buttons that pin mrvc.mrsVersion) — each at most once per state */
function announceInstallNotes(sel: InstallSelection): void {
  const once = (kind: string): boolean => {
    if (installNotesShown.has(kind)) return false;
    installNotesShown.add(kind);
    return true;
  };
  const install = sel.install;
  // no active install at all: the startup gate owns that report
  if (!install) return;
  // fields that failed validation: named per field, never substituted. A field
  // still holding the schema default is not warned about — a user who only has
  // MRS2 must not be nagged about the MRS3 default path on every start
  const worthReporting = sel.failedFields.filter((f) => !f.fromDefault);
  if (worthReporting.length) {
    if (once('failed:' + worthReporting.map((f) => f.field + '=' + f.path).join('|'))) {
      void vscode.window.showWarningMessage(
        worthReporting
          .map((f) => t('installFieldIgnored', 'mrvc.' + f.field, f.path, fieldProblemText(f)))
          .join('\n')
      );
    }
  }
  // the preferred generation is not valid and the other VALID install is used
  if (sel.pinnedFellBack && once('pinned-fell-back')) {
    void vscode.window.showWarningMessage(t('installPinnedFallbackFrom', flavorLabel(sel.pinnedFellBack), install.label));
  }
  if (sel.bothValid && once('both')) {
    const pin3 = t('installPinMRS3');
    const pin2 = t('installPinMRS2');
    void vscode.window
      .showInformationMessage(t('installBothValid', install.label), pin3, pin2)
      .then((pick) => {
        // a rejected pin write must not vanish silently (round16 P3 #48)
        if (pick === pin3) updateMrsSetting('mrsVersion', 'mrs3').then(undefined, (e) => reportSettingWriteFailure('mrvc.mrsVersion', e));
        else if (pick === pin2) updateMrsSetting('mrsVersion', 'mrs2').then(undefined, (e) => reportSettingWriteFailure('mrvc.mrsVersion', e));
      });
  }
}

/** which setting key holds an install of this kind (IDE by generation,
 *  standalone toolchain by its own key) */
function detectedFieldKey(install: MrsInstall): string {
  if (install.kind === 'toolchain') return 'toolchainOnlyPath';
  return install.flavor === 'mrs3' ? 'mrs3InstallPath' : 'mrs2InstallPath';
}

/** write a setting at the scope the user already used (global by default) */
export function updateMrsSetting(key: string, value: string): Thenable<void> {
  const cfg = vscode.workspace.getConfiguration('mrvc');
  const insp = cfg.inspect<string>(key);
  const target =
    insp?.workspaceFolderValue !== undefined
      ? vscode.ConfigurationTarget.WorkspaceFolder
      : insp?.workspaceValue !== undefined
        ? vscode.ConfigurationTarget.Workspace
        : vscode.ConfigurationTarget.Global;
  return cfg.update(key, value, target);
}

/** surface a rejected settings write (read-only file, enterprise policy):
 *  the install-gate buttons used to drop the rejection and look dead
 *  (round16 P3 #48) */
function reportSettingWriteFailure(key: string, e: unknown): void {
  void vscode.window.showErrorMessage(
    `MRVC: writing ${key} failed — ${msg(e)}. Change the value in Settings manually.`
  );
}

/**
 * Resolve the single MRS project owning `fsPath` (2026-12-11 R-2 / sup-7):
 * checks `ownsSourcePath` (project root + explicit `.project` links + implicit
 * `.cproject` `linkedFolders`) when present, falling back to `logicPathOf` for
 * lightweight test doubles.
 *
 * Tie-breaking when multiple projects share the same linked file:
 *  1. The active project, if it is among the matches;
 *  2. A unique physical owner (file resides under `p.root`, not merely linked);
 *  3. Otherwise `null` — never guess via `matches[0]`, `store.active`, or
 *     `store.all[0]` when a file is outside every project or ambiguously shared.
 */
export function resolveProjectOwner(
  store: Pick<ProjectStore, 'all' | 'active'>,
  fsPath: string
): MrsProject | null {
  const folded = foldPathOnPlatform(path.resolve(fsPath));
  const matches: MrsProject[] = [];
  for (const p of store.all) {
    try {
      const owns =
        typeof p.ownsSourcePath === 'function' ? p.ownsSourcePath(fsPath, folded) : !!p.logicPathOf(fsPath);
      if (owns) matches.push(p);
    } catch {
      // an unreadable .project must not break navigation/dimming
    }
  }
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];
  const active = store.active;
  const activeMatch = active ? matches.find((p) => p === active) : undefined;
  if (activeMatch) return activeMatch;
  const physical = matches.filter((p) => {
    const rel = path.relative(foldPathOnPlatform(path.resolve(p.root)), folded);
    return rel === '' || !isOutsideRelPath(rel);
  });
  return physical.length === 1 ? physical[0] : null;
}
