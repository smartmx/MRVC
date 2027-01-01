/**
 * Build / clean / rebuild via make tasks.
 */
import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { ProjectStore, MrsProject, MrsSolution, msg, getInstall, refreshInstallCache } from './projects';
import { nodeLogicPath } from './logicPath';
import { Cproject, duplicateConfigNames, foldPathOnPlatform } from '../core/cproject';
import { activeDirSharedOutput, buildOutputFiles, generateMakefiles, imageKeepNames, legacyPrintSizeCleanOverride, objectTargetFor, singleFileMakeArg } from '../core/makefile';
import { classifySourceExt, isLogicExcluded, isOutputDirLogicPath } from '../core/scan';
import { clearOutputDir, deleteConfigOutputs, removeOutputDir } from '../core/output';
import { recordBuildOutputs, snapshotExistingOutputs } from '../core/outputHistory';
import { t } from '../core/i18n';
import { buildRecordFile } from '../core/buildLog';
import { writeBuildTaskWrapper, writeCleanTaskWrapper } from '../core/taskWrapper';
import { ToolchainInfo, MissingToolchainInfo, findMissingRequestedToolchain, resolveMakeExe, selectToolchain } from '../core/toolchain';
import { downloadProject } from './flash';
import type { DownloadPin } from './flash';
import { linkOpActiveForProject } from './powerCycle';
import { waitTaskProcess } from './taskRunner';
import { LINK_UTILITY_OWNER, normalizeLockProjectRoot, probeLinkLock } from '../core/linkLock';

/** Extract a human-readable, non-empty reason from any rejection value (Error,
 *  string, plain object, null-prototype object, throwing toString, etc.), or
 *  undefined when nullish/empty/uninformative (R12-P3-7 / R13-P3-9 / R13-nit-7). */
function extractStartFailureReason(err: unknown): string | undefined {
  // R14-P3-3: wrap the entire extraction (including `instanceof Error`, which
  // invokes GetPrototypeOf and throws on revoked / throwing-trap Proxies) so no
  // rejection value can ever escape startFailureDetail or hang cleanAllConfigs.
  try {
    if (err === undefined || err === null) return undefined;
    if (err instanceof Error) {
      const s = typeof err.message === 'string' ? err.message.trim() : '';
      return s || undefined;
    }
    if (typeof err === 'string') {
      const s = err.trim();
      return s || undefined;
    }
    if (typeof err === 'object') {
      const obj = err as Record<string, unknown>;
      for (const key of ['message', 'reason', 'error'] as const) {
        try {
          const val = obj[key];
          if (typeof val === 'string' && val.trim()) return val.trim();
        } catch {
          // getter threw: try next field
        }
      }
      try {
        const json = JSON.stringify(err);
        if (typeof json === 'string') {
          const trimmed = json.trim();
          if (trimmed && trimmed !== '{}' && trimmed !== '[]') return trimmed;
        }
      } catch {
        // circular or throwing toJSON: fall through to default
      }
      return undefined;
    }
    const s = String(err).trim();
    return s || undefined;
  } catch {
    return undefined;
  }
}

/** Format a task-start rejection value while falling back to a localized
 *  default only when nullish/empty/uninformative (R12-P3-7 / R13-P3-9 / R13-nit-7). */
function startFailureDetail(err: unknown): string {
  return extractStartFailureReason(err) ?? t('taskStartFailedDefault');
}

/** Localize BuildKind for user-facing messages (R12-nit-1). */
function localizedBuildKind(kind: BuildKind): string {
  return kind === 'rebuild' ? t('buildKindRebuild') : kind === 'clean' ? t('buildKindClean') : t('buildKindBuild');
}

/**
 * Launch a generated wrapper. Windows runs the .cmd directly (VSCode's
 * ProcessExecution shells it); POSIX runs the .sh through bash — the script
 * is generated under the temp dir and never exec-bit'd into a lookup path,
 * and /bin/bash exists on every supported Linux and macOS (the script itself
 * is plain bash: PIPESTATUS for make's exit code, tee for the live record).
 *
 * `cwd` is the BUILD directory (the wrapper `cd`s there itself — this keeps
 * the task's own working directory consistent with where make runs; belt and
 * braces). The Problems-panel path fix lives in the wrapper itself: its
 * terminal copy makes the GCC diagnostic paths absolute (they are printed
 * relative to the build dir, `../<folder>/<file>.c`), and the `$mrvcgcc`
 * matcher takes them as-is with `fileLocation: "absolute"` — resolving them
 * against the workspace folder instead cancelled the project folder segment
 * and pointed every Problems entry at a file outside the project (user
 * report 2026-11-24: clicking a warning opened "file not found").
 */
function wrapperExecution(wrapper: string, envPath: string, cwd?: string): vscode.ProcessExecution {
  const extra = cwd ? { cwd } : {};
  if (process.platform === 'win32') {
    return new vscode.ProcessExecution(wrapper, [], { env: { PATH: envPath }, ...extra });
  }
  return new vscode.ProcessExecution('/bin/bash', [wrapper], { env: { PATH: envPath }, ...extra });
}

export type BuildKind = 'build' | 'rebuild' | 'clean';

export interface RunOptions {
  /** MRS2 "Build Project And Download" mode: wait for the build to end and
   * download only on success */
  andDownload?: boolean;
}

export interface BuildAllResult {
  project: string;
  ok: boolean;
  detail: string;
  /** Set when this project failed because its configured toolchain is not installed */
  missingToolchainProject?: MrsProject;
  /** Source of the missing toolchain request ('project' or 'setting') — R20-nit-11 */
  missingToolchainSource?: 'project' | 'setting';
}

/** Re-probe the active install ONCE if the requested toolchain appears missing
 *  (so installing GCC8/GCC12 in MounRiver Studio while VS Code is open takes
 *  effect immediately without reloading the window).
 *  R20-P3-20: if `refreshInstallCache()` transiently returns `getInstall() === null`,
 *  NEVER discard the initial `missing` result (which would fail-open into clean/build). */
function checkBuildToolchainInstalled(
  project: MrsProject,
  cp: Pick<Cproject, 'rvGccVersion' | 'storedPrefix'> & { explicitStoredPrefix?: string },
  toolchainReq: string
): { install: ReturnType<typeof getInstall>; missing: MissingToolchainInfo | null } {
  const storedPrefix = 'explicitStoredPrefix' in cp ? cp.explicitStoredPrefix : cp.storedPrefix;
  const initialInstall = getInstall();
  const initialMissing = findMissingRequestedToolchain(initialInstall, toolchainReq, cp.rvGccVersion, storedPrefix);
  if (initialMissing && initialInstall) {
    refreshInstallCache();
    const freshInstall = getInstall();
    if (typeof project.expireToolchainMemo === 'function') project.expireToolchainMemo();
    if (!freshInstall) {
      return { install: null, missing: initialMissing };
    }
    const freshMissing = findMissingRequestedToolchain(freshInstall, toolchainReq, cp.rvGccVersion, storedPrefix);
    return { install: freshInstall, missing: freshMissing };
  }
  return { install: initialInstall, missing: initialMissing };
}

/** Notify the user that the configured toolchain is not installed and offer
 *  one-click navigation to Project Properties (Target Processor page) so they
 *  can switch to an installed toolchain. Non-blocking so any build progress
 *  spinner closes immediately. */
function promptMissingToolchain(project: MrsProject, missing: MissingToolchainInfo, configName?: string): void {
  const targetLabel = configName ? `${project.projectName} [${configName}]` : project.projectName;
  const availableText = missing.available.length ? missing.available.join(', ') : t('toolchainNoneInstalled');
  const openProps = t('openProjectProperties');
  if (missing.source === 'setting') {
    const openSettings = t('openToolchainSettings');
    void vscode.window
      .showWarningMessage(
        t('toolchainNotInstalledSetting', missing.requested, availableText),
        openProps,
        openSettings
      )
      .then((pick) => {
        if (pick === openProps) {
          void vscode.commands.executeCommand('mrvc.configure', { project, page: 'target' });
        } else if (pick === openSettings) {
          void vscode.commands.executeCommand('workbench.action.openSettings', 'mrvc.toolchain');
        }
      });
    return;
  }
  void vscode.window
    .showWarningMessage(
      t('toolchainNotInstalledProject', missing.requested, targetLabel, availableText),
      openProps
    )
    .then((pick) => {
      if (pick === openProps) {
        void vscode.commands.executeCommand('mrvc.configure', { project, page: 'target' });
      }
    });
}

interface BatchOptions {
  /** progress notification title, e.g. "MRVC: Build All" */
  progressTitle: string;
  /** summary label, e.g. "Build All" or "Build Solution (GPIO_Toggle)" */
  label: string;
  /** message when there is nothing to process */
  emptyMessage: string;
  /** check make.exe availability up front (build/clean/rebuild need it) */
  needsMake?: boolean;
  /** per-project operation; install is non-null when needsMake */
  worker: (p: MrsProject, install: NonNullable<ReturnType<typeof getInstall>>) => Promise<BuildAllResult>;
}

/**
 * Parallel make jobs when `mrvc.build.parallelJobs` is 0 (auto): all logical
 * cores but one, so a full-core build still leaves the IDE a core to breathe.
 */
export function defaultJobs(): number {
  return Math.max(1, os.cpus().length - 1);
}

/**
 * make command line for a build/clean/rebuild, honoring the
 * `mrvc.build.verbose` setting. The generated makefiles suppress recipes
 * with `@`, so "full" cannot flip that from outside — make --trace prints
 * every recipe even when silenced (VERBOSE=1 rides along as the variable
 * the makefiles may honor in the future); "concise" adds make's own -s.
 */
export function buildMakeArgs(kind: 'build' | 'clean' | 'rebuild', jobs: number, verbosity: string): string[] {
  const args: string[] = [];
  if (verbosity === 'full') {
    args.push('--trace', 'VERBOSE=1');
  } else if (verbosity === 'concise') {
    args.push('-s');
  }
  if (kind !== 'clean') {
    args.push(`-j${jobs}`);
  }
  args.push(kind === 'clean' ? 'clean' : 'all');
  return args;
}

/** Type-safe read of `mrvc.toolchain` (non-string or blank values fall back to `'auto'`). */
function readToolchainSetting(cfg: vscode.WorkspaceConfiguration): string {
  const raw = cfg.get<unknown>('toolchain', 'auto');
  return typeof raw === 'string' && raw.trim() ? raw.trim() : 'auto';
}

/** the `mrvc.build.verbose` value (only the known modes are accepted) */
function buildVerbosity(): string {
  const v = vscode.workspace.getConfiguration('mrvc').get<string>('build.verbose', 'normal');
  return v === 'full' || v === 'concise' ? v : 'normal';
}

/** `mrvc.build.parallelJobs`: settings.json is user input, so a hand-edited
 * string ("8;rm ...") must never reach the `-j` argument. 0/absent/invalid =
 * automatic (CPU count); valid values are capped to a sane integer range. */
export function sanitizeParallelJobs(raw: unknown, automatic: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw <= 0) return automatic;
  return Math.min(raw, 64);
}

function parallelJobsSetting(): number {
  return sanitizeParallelJobs(vscode.workspace.getConfiguration('mrvc').get('build.parallelJobs'), defaultJobs());
}

/** Candidate output paths for post-build write-history tracking only.
 *  Falls back to [] when a test mock or incomplete cproject lacks model fields;
 *  deletion commands still call `buildOutputFiles` directly so they fail closed. */
function candidateBuildOutputs(cp: Cproject): string[] {
  if (!cp || !Array.isArray(cp.configurationNames) || typeof cp.projectRoot !== 'string') return [];
  try {
    return buildOutputFiles(cp);
  } catch {
    return [];
  }
}

/** A throwaway build record (single-file compile, non-active rebuild
 *  configurations) lives in the project's OWN mrs-cache directory: the fixed
 *  %TEMP% names these runs used to share were corrupted when two projects
 *  built at once — the later run failed to open the log and its record was
 *  lost (round16 P3 #90). Same file name, per-project directory. */
function sideRecordFile(projectRoot: string, name: string): string {
  return path.join(path.dirname(buildRecordFile(projectRoot)), name);
}

/** Canonical per-project guard key (R8-P2-5): resolves junction / symlink /
 *  `subst` / mapped-drive aliases via `realpathSync.native` so alias paths
 *  never bypass same-project build/download mutual exclusion. */
function projectGuardKey(root: string): string {
  return normalizeLockProjectRoot(root) ?? foldPathOnPlatform(path.resolve(root));
}

/** Roots of builds that are NOT run by this BuildManager but still write the
 *  same output tree: the MRS IDE silent build/clean paths (round16 P3 #99)
 *  register here for their whole run. Reference-counted per canonical key. */
const externalBuildRoots = new Map<string, number>();
/** Roots of BuildManager builds, mirrored module-level so that code without a
 *  BuildManager reference (the MRS IDE paths) can ask `anyBuildActive`. */
const internalBuildRoots = new Set<string>();

/** Register an external build (MRS IDE silent build/clean) for `root`; the
 *  returned function releases the registration and is idempotent. */
export function beginExternalBuild(root: string): () => void {
  const key = projectGuardKey(root);
  externalBuildRoots.set(key, (externalBuildRoots.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (externalBuildRoots.get(key) ?? 1) - 1;
    if (next <= 0) externalBuildRoots.delete(key);
    else externalBuildRoots.set(key, next);
  };
}

/** Mirror a BuildManager guard change into the module-level registry. */
export function noteInternalBuild(key: string, active: boolean): void {
  if (active) internalBuildRoots.add(key);
  else internalBuildRoots.delete(key);
}

/** Whether ANY build path (BuildManager or an MRS IDE silent build) holds
 *  `root`; a caller about to write the same output tree refuses on true. */
export function anyBuildActive(root: string): boolean {
  const key = projectGuardKey(root);
  return internalBuildRoots.has(key) || (externalBuildRoots.get(key) ?? 0) > 0;
}

/** The cross-process link gate for build-side operations (round16 P3 #17):
 *  a held lock refuses them — except a WCH-LinkUtility session, whose GUI
 *  watches the link but never writes the project's output tree. `undefined`
 *  = the operation may proceed. */
function linkLockBuildBlock(projectRoot?: string): { message: string; isBusy: boolean } | undefined {
  const probe = probeLinkLock({ projectRoot });
  if (!probe.held || probe.owner === LINK_UTILITY_OWNER) return undefined;
  if (probe.reason === 'held' || probe.reason === undefined) {
    const holder = probe.owner ? `${probe.owner}${probe.pid ? `, pid ${probe.pid}` : ''}` : '';
    return { isBusy: true, message: holder ? t('linkOpBusyBy', holder) : t('linkOpBusy') };
  }
  return { isBusy: false, message: t('linkLockError', probe.lockPath, probe.error ?? probe.reason) };
}

export class BuildManager {
  private buildAllRunning = false;
  private buildAllChannel: vscode.OutputChannel | null = null;
  /** projects with a make task in flight (single-build guard): two
   * concurrent `make -jN` runs write the same obj/ and append to the same
   * build-record file. Keyed by the platform-folded project root (case-
   * insensitive only on Windows); the stored execution lets a repeated
   * trigger terminate the running task. */
  private building = new Map<string, { exec?: vscode.TaskExecution }>();
  /** projects with a batch clean task in flight (`make clean` in Clean All /
   *  Clean Solution / a rebuild's clean phase): a separate key set BEFORE the
   *  clean task starts, so a concurrent Build/Rebuild/Delete/Compile of the
   *  same project is refused instead of running make on the same obj/ tree
   *  (round16 P2 #5). Releases in the same finally paths as `building`. */
  private cleaning = new Map<string, { exec?: vscode.TaskExecution }>();

  constructor(private store: ProjectStore) {}

  /** test seam (round16 P2): is the single-build guard still held? A failed
   * or cancelled rebuild clean must release it before any build task exists. */
  buildInFlightForTests(root: string): boolean {
    return this.isBuilding(root);
  }

  /** true while this project has a make task in flight (build OR batch
   *  clean) — also used by the properties page to refuse a configuration
   *  switch mid-build */
  isBuilding(root: string): boolean {
    return this.guardHeld(projectGuardKey(root));
  }

  /** the per-project guard is held by a build or a batch clean */
  private guardHeld(key: string): boolean {
    return this.building.has(key) || this.cleaning.has(key);
  }

  /** the in-flight entry of whichever guard (build or clean) holds `key` —
   *  it carries the task execution a repeated trigger can terminate */
  private guardEntry(key: string): { exec?: vscode.TaskExecution } | undefined {
    return this.building.get(key) ?? this.cleaning.get(key);
  }

  /** take the build guard and mirror it into the module-level registry, so
   *  the download entry and the MRS IDE paths see it (round16 P3 #17). Returns
   *  the ownership token required by `releaseBuild` (R8-P2-6). */
  private holdBuild(key: string, entry: { exec?: vscode.TaskExecution } = {}): { exec?: vscode.TaskExecution } {
    this.building.set(key, entry);
    noteInternalBuild(key, true);
    return entry;
  }

  /** release the build guard ONLY if `token` still owns `key` (R8-P2-6); the
   *  module-level registry only clears once no clean guard holds `key` either. */
  private releaseBuild(key: string, token: { exec?: vscode.TaskExecution }): void {
    if (this.building.get(key) !== token) return;
    this.building.delete(key);
    if (!this.cleaning.has(key)) noteInternalBuild(key, false);
  }

  /** take the batch-clean guard and mirror it like the build guard */
  private holdClean(key: string, entry: { exec?: vscode.TaskExecution } = {}): { exec?: vscode.TaskExecution } {
    this.cleaning.set(key, entry);
    noteInternalBuild(key, true);
    return entry;
  }

  /** release the batch-clean guard ONLY if `token` still owns `key` (R8-P2-6) */
  private releaseClean(key: string, token: { exec?: vscode.TaskExecution }): void {
    if (this.cleaning.get(key) !== token) return;
    this.cleaning.delete(key);
    if (!this.building.has(key)) noteInternalBuild(key, false);
  }

  /** Refuse a build-side entry while a link operation is in flight in this
   *  window or held by another process (round16 P3 #17; a WCH-LinkUtility
   *  session is ignored — it does not write outputs). Returns the refusal
   *  text so batch rows can report it, undefined when the entry may run.
   *  `notify` = false for batch workers: their refusal lands in the batch
   *  summary, and one toast per project would flood the notification area. */
  private linkGateRefusal(notify = true, projectRoot?: string): string | undefined {
    let message: string | undefined;
    let busy = true;
    if (linkOpActiveForProject(projectRoot)) {
      message = t('linkOpBusy');
    } else {
      const block = linkLockBuildBlock(projectRoot);
      if (!block) return undefined;
      message = block.message;
      busy = block.isBusy;
    }
    if (notify) {
      if (busy) vscode.window.showWarningMessage(message);
      else vscode.window.showErrorMessage(message);
    }
    return message;
  }

  /**
   * Build every loaded project sequentially. A failing project never stops
   * the run — every project is attempted, results are summarized at the end.
   */
  async buildAll(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('mrvc');
    const toolchainReq = readToolchainSetting(cfg);
    const jobs = parallelJobsSetting();
    const analysis = cfg.get<boolean>('build.analysis', false);
    return this.runBatch(this.store.all, {
      progressTitle: t('progressBuildAll'),
      label: 'Build All',
      emptyMessage: t('noProjectsLoaded'),
      needsMake: true,
      worker: (p, install) => this.buildOne(p, install, toolchainReq, jobs, analysis),
    });
  }

  /** Build one solution's member projects in BuildOrder order. */
  async buildSolution(sol: MrsSolution): Promise<void> {
    const members = sol.members;
    if (!members.length) {
      vscode.window.showErrorMessage(t('solutionNoMembers', sol.name));
      return;
    }
    const cfg = vscode.workspace.getConfiguration('mrvc');
    const toolchainReq = readToolchainSetting(cfg);
    const jobs = parallelJobsSetting();
    const analysis = cfg.get<boolean>('build.analysis', false);
    return this.runBatch(members, {
      progressTitle: t('progressBuildSolution', sol.name),
      label: `Build Solution (${sol.name})`,
      emptyMessage: t('solutionNoMembers', sol.name),
      needsMake: true,
      worker: (p, install) => this.buildOne(p, install, toolchainReq, jobs, analysis),
    });
  }

  /** Clean then build every loaded project, one project at a time. */
  async rebuildAll(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('mrvc');
    const toolchainReq = readToolchainSetting(cfg);
    const jobs = parallelJobsSetting();
    const analysis = cfg.get<boolean>('build.analysis', false);
    return this.runBatch(this.store.all, {
      progressTitle: t('progressRebuildAll'),
      label: 'Rebuild All',
      emptyMessage: t('noProjectsLoaded'),
      needsMake: true,
      worker: (p, install) => this.rebuildOne(p, install, toolchainReq, jobs, analysis),
    });
  }

  /**
   * MRS "ReBuild Project All Configurations" (menu label verbatim — MRS ships
   * it untranslated; command mrs-vscode.rebuildAllConfig). 2026-11-20 user
   * request; semantics reverse-engineered from MRS2's own extension source
   * (build.ts cleanAllConfig/buildAllConfig, handler.ts
   * rebuildAllTempFromSourceProgressMonitor):
   *
   *   phase 1  clean EVERY configuration, each `make clean` in ITS OWN output
   *            directory (the configuration name). The first configuration
   *            without a makefile ends the clean phase (later ones are not
   *            cleaned either); a failed clean only reports — the build phase
   *            ALWAYS runs.
   *   phase 2  build EVERY configuration in .cproject file order: per-config
   *            options/toolchain/target name, makefiles regenerated into the
   *            config's own directory, then `make all` there. The first
   *            failing configuration aborts the rest ("Build Failed.");
   *            cancelling the progress aborts too.
   *
   * MRS quirks mirrored: exclusions always come from the ACTIVE configuration
   * (configurations[0]) even for the other configs' builds; the download
   * target / .template / flash config are never touched (no configuration
   * switch happens — the .cproject stays byte-identical); the full-output
   * record is only written for the ACTIVE (first) configuration, later ones
   * build into a throwaway record so "Show Full Build Output" and download
   * target resolution keep describing the active configuration's last build.
   */
  async rebuildAllConfigs(item?: { project?: MrsProject }): Promise<void> {
    const project = item?.project ?? (await this.pickProject());
    if (!project) return;
    if (this.linkGateRefusal(true, project.root)) return;
    this.store.setActive(project); // same as a project build: the status bar target follows

    const buildKey = projectGuardKey(project.root);
    if (this.guardHeld(buildKey)) {
      const inFlight = this.guardEntry(buildKey)!;
      void vscode.window
        .showWarningMessage(t('buildAlreadyRunning', project.projectName), t('terminateBuild'))
        .then((pick) => {
          if (pick === t('terminateBuild')) inFlight.exec?.terminate();
        });
      return;
    }
    if (anyBuildActive(project.root)) {
      vscode.window.showWarningMessage(t('buildAlreadyRunning', project.projectName));
      return;
    }
    this.store.suspendTreeRefresh();
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: t('progressRebuildAllConfigs', project.projectName), cancellable: true },
        (_progress, token) => {
          // R8-P3-12: re-check inside withProgress before taking the build guard
          if (this.guardHeld(buildKey) || anyBuildActive(project.root)) {
            vscode.window.showWarningMessage(t('buildAlreadyRunning', project.projectName));
            return Promise.resolve();
          }
          if (this.linkGateRefusal(true, project.root)) return Promise.resolve();
          return this.rebuildAllConfigsInner(project, buildKey, token);
        }
      );
    } finally {
      this.store.resumeTreeRefresh();
    }
  }

  private async rebuildAllConfigsInner(
    project: MrsProject,
    buildKey: string,
    token?: vscode.CancellationToken
  ): Promise<void> {
    const install = getInstall();
    const makeExe = resolveMakeExe(install);
    if (!install || !makeExe) {
      vscode.window.showErrorMessage(t('makeNotFound', install?.makeBin ?? '?'));
      return;
    }
    const cfg = vscode.workspace.getConfiguration('mrvc');
    const toolchainReq = readToolchainSetting(cfg);
    const jobs = parallelJobsSetting();
    const analysis = cfg.get<boolean>('build.analysis', false);
    const verbosity = buildVerbosity();
    const cleanFlags = buildMakeArgs('clean', jobs, verbosity).slice(0, -1);
    const hasDiskReload = typeof project.reloadIfDiskChanged === 'function';
    // P3-1: fail-closed when `.cproject` was deleted or corrupted ahead of the
    // file watcher — never fall back to cached configuration names and clean
    // Phase 1 before failing with ENOENT in Phase 2. Lightweight unit-test stubs
    // without `reloadIfDiskChanged` keep the in-memory fallback.
    if (hasDiskReload) {
      try {
        project.reloadIfDiskChanged();
      } catch (e) {
        vscode.window.showErrorMessage(t('makefileGenFailed', msg(e)));
        return;
      }
    }
    const readLiveConfigNames = (): string[] =>
      hasDiskReload || fs.existsSync(path.join(project.root, '.cproject'))
        ? Cproject.load(project.root, { repairProject: false }).configurationNames
        : project.cproject.configurationNames;
    // file order — index 0 is the ACTIVE configuration, and every name is
    // also that configuration's output directory (MRS: name = 输出目录名).
    // R19-P3-10: read live `.cproject` from disk instead of watcher-cached names.
    let names: string[];
    try {
      names = readLiveConfigNames();
    } catch (e) {
      vscode.window.showErrorMessage(t('makefileGenFailed', msg(e)));
      return;
    }
    if (!names.length) {
      vscode.window.showErrorMessage(t('makefileGenFailed', '.cproject: no <cconfiguration> found'));
      return;
    }
    // duplicate names (imported from an EVT tree / MRS): every name IS its
    // output directory, so the two rows share one folder and the second
    // makefile generation overwrites the first (MRS behaves identically —
    // it loops by index and uses the name as the path). Say it up front
    // instead of letting "rebuilt 2 configurations" imply two outputs.
    const dupes = duplicateConfigNames(names);
    if (dupes.length) {
      void vscode.window.showWarningMessage(t('cfgDuplicateBuildNotice', dupes.join('", "'), project.projectName));
    }

    // Pre-flight every configuration's toolchain BEFORE phase 1: a rebuild
    // must not clean configurations whose build will then be refused for a
    // missing toolchain. (Phase 2 keeps its own per-config check as a guard
    // against changes made while the clean phase runs.)
    let effectiveInstall = install;
    let effectiveMakeExe = makeExe;
    for (let i = 0; i < names.length; i++) {
      let cpCfg: Cproject | undefined;
      try {
        cpCfg = Cproject.loadConfigAt(project.root, i, { repairProject: false });
      } catch (e) {
        // R22-P3-8: fail closed BEFORE Phase 1 cleans any configuration whenever
        // a real on-disk `.cproject` has an unloadable configuration (e.g. a
        // non-active `<cconfiguration>` missing `<toolChain>`).
        if (hasDiskReload || fs.existsSync(path.join(project.root, '.cproject'))) {
          vscode.window.showErrorMessage(t('makefileGenFailed', msg(e)));
          return;
        }
        continue; // lightweight unit-test stub without on-disk `.cproject`
      }
      if (!cpCfg) continue;
      const tcCheck = checkBuildToolchainInstalled(project, cpCfg, toolchainReq);
      if (tcCheck.missing) {
        promptMissingToolchain(project, tcCheck.missing, cpCfg.configName ?? names[i]);
        return;
      }
      if (tcCheck.install) {
        effectiveInstall = tcCheck.install;
        effectiveMakeExe = resolveMakeExe(effectiveInstall) ?? effectiveMakeExe;
      }
    }

    // from the first clean on, a make may run: hold the single-build guard
    // for the WHOLE two-phase flow (executeAndWait releases nothing)
    const guardToken = this.holdBuild(buildKey);
    try {
      // ---- phase 1: clean every configuration that has a makefile ----
      for (const name of names) {
        if (token?.isCancellationRequested) {
          vscode.window.showInformationMessage(t('buildCancelled', project.projectName));
          return;
        }
        const dir = path.join(project.root, name);
        // MRS: the first configuration without a makefile ends the clean
        // phase — later configurations are not cleaned either (they may
        // never have been built); the build phase below regenerates
        // everything anyway
        if (!fs.existsSync(path.join(dir, 'makefile'))) break;
        const cleanTask = new vscode.Task(
          { type: 'mrvc-clean', configName: name, project: project.projectName, root: project.root },
          `MRVC: clean [${name}] - ${project.projectName}`,
          'MRVC',
          wrapperExecution(
            this.writeCleanWrapper(project.root, dir, effectiveMakeExe, cleanFlags, effectiveInstall.label),
            [effectiveInstall.makeBin, process.env['PATH'] ?? ''].filter(Boolean).join(path.delimiter)
          ),
          []
        );
        cleanTask.presentationOptions = { reveal: vscode.TaskRevealKind.Silent, panel: vscode.TaskPanelKind.Shared, clear: true };
        let cleanStartFailed = false;
        let cleanStartErr: unknown;
        const cleanCode = await this.executeAndWait(cleanTask, 'mrvc-clean', this.building.get(buildKey), token, (err) => {
          cleanStartFailed = true;
          cleanStartErr = err;
        });
        if (token?.isCancellationRequested) {
          vscode.window.showInformationMessage(t('buildCancelled', project.projectName));
          return;
        }
        // the clean touched THIS configuration's dir — the tree must hear
        // about it even when it is not the active configuration (round4 P3);
        // notes made while the refresh is suspended flush on resume
        this.store.noteTreeDirs(dir);
        // MRS: a failed clean logs "Clean Failed." and stops the clean phase
        // — the build phase still runs
        if (cleanStartFailed) {
          vscode.window.showWarningMessage(t('rebuildAllCleanStartFailed', name, startFailureDetail(cleanStartErr)));
          break;
        }
        // `undefined` = the clean task ended without a process exit code
        // (terminal closed / ConPTY drop, settled by the onDidEndTask fallback):
        // treat it like a failed clean rather than silently proceeding
        if (cleanCode !== 0) {
          vscode.window.showWarningMessage(t('rebuildAllCleanFailed', name, cleanCode ?? 'unknown'));
          break;
        }
      }

      // ---- phase 2: build every configuration, first failure aborts ----
      // reload the project being built (NOT store.active: it can change while
      // the clean phase awaits); re-read live `.cproject` configuration names
      // so configurations added/renamed/deleted during Phase 1 are reflected
      // accurately (R19-P3-10).
      this.store.reloadProjectQuiet(project);
      let phase2Names: string[];
      try {
        phase2Names = readLiveConfigNames();
      } catch (e) {
        vscode.window.showErrorMessage(t('makefileGenFailed', msg(e)));
        return;
      }
      if (!phase2Names.length) {
        vscode.window.showErrorMessage(t('makefileGenFailed', '.cproject: no <cconfiguration> found'));
        return;
      }
      let builtCount = 0;
      for (let i = 0; i < phase2Names.length; i++) {
        const name = phase2Names[i];
        if (token?.isCancellationRequested) {
          vscode.window.showInformationMessage(t('buildCancelled', project.projectName));
          return;
        }
        // per-config model: options/target name/output dir follow THIS
        // configuration; the exclusion table still comes from the active one
        // (Cproject.loadConfigAt). Toolchain per config too — the rvGcc
        // option selects GCC8/12/15 per configuration.
        let cpConfig: Cproject;
        let tc: ToolchainInfo | null;
        let generated: ReturnType<typeof generateMakefiles> | undefined;
        let liveIdx = i;
        try {
          // R17-P3-11 / R18-P3-13: re-read live `.cproject` from disk on every
          // iteration (never stale watcher-cached `project.cproject`) and verify
          // `cpConfig.configName === name` so external reorders/renames mid-Phase-2
          // never duplicate one configuration or silently skip another.
          const liveNames = readLiveConfigNames();
          liveIdx = liveNames[i] === name ? i : liveNames.indexOf(name);
          if (liveIdx < 0) {
            throw new Error(`configuration [${name}] no longer exists in .cproject`);
          }
          // repairProject:false — the caller just reloaded the project (472)
          // and this is a read/build model; the default would re-run the
          // stale-link repair probe once per configuration (round16 perf P1,
          // same flag deleteAllConfigsOne already passes)
          cpConfig = Cproject.loadConfigAt(project.root, liveIdx, { repairProject: false });
          if (cpConfig.configName !== name) {
            throw new Error(`configuration index ${liveIdx} resolved to [${cpConfig.configName}] instead of [${name}]`);
          }
          const tcCheck = checkBuildToolchainInstalled(project, cpConfig, toolchainReq);
          if (tcCheck.missing) {
            promptMissingToolchain(project, tcCheck.missing, cpConfig.configName);
            return;
          }
          if (tcCheck.install) {
            effectiveInstall = tcCheck.install;
            effectiveMakeExe = resolveMakeExe(effectiveInstall) ?? effectiveMakeExe;
          }
          tc = selectToolchain(effectiveInstall, toolchainReq, cpConfig.rvGccVersion, cpConfig.storedPrefix);
        } catch (e) {
          vscode.window.showErrorMessage(t('makefileGenFailed', msg(e)));
          return;
        }
        if (!tc) {
          vscode.window.showErrorMessage(t('noToolchainFound'));
          return;
        }
        try {
          generated = generateMakefiles(cpConfig, tc, { analysis });
        } catch (e) {
          vscode.window.showErrorMessage(t('makefileGenFailed', msg(e)));
          return;
        }
        if (token?.isCancellationRequested) {
          vscode.window.showInformationMessage(t('buildCancelled', project.projectName));
          return;
        }
        const buildDir = path.join(project.root, cpConfig.configName);
        const candidateOutputs = generated?.outputs ?? candidateBuildOutputs(cpConfig);
        const preBuildSnap = snapshotExistingOutputs(buildDir, candidateOutputs);
        const recordFile =
          liveIdx === 0 ? buildRecordFile(project.root) : sideRecordFile(project.root, 'mrvc-rebuildall-config-record.log');
        const wrapper = this.writeBuildWrapper(
          project.root,
          buildDir,
          effectiveMakeExe,
          buildMakeArgs('build', jobs, verbosity),
          // only the ACTIVE configuration's build feeds the canonical record —
          // later configurations must not overwrite what download target
          // resolution and "Show Full Build Output" read
          recordFile,
          effectiveInstall.label,
          cpConfig.artifactType === 'staticLib' ? t('buildFinished', `${cpConfig.targetName}.a`) : undefined
        );
        const task = new vscode.Task(
          {
            type: 'mrvc-build',
            task: `MRVC: build [${name}]`,
            configName: cpConfig.configName,
            configIndex: liveIdx,
            recordFile,
            project: project.projectName,
            root: project.root,
          },
          `MRVC: build [${name}] - ${project.projectName}`,
          'MRVC',
          wrapperExecution(wrapper, [path.join(tc.dir, 'bin'), effectiveInstall.makeBin, process.env['PATH'] ?? ''].filter(Boolean).join(path.delimiter), buildDir),
          ['$mrvcgcc']
        );
        task.group = vscode.TaskGroup.Build;
        task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Shared, focus: false, clear: true };
        let code: number | undefined;
        let buildStartFailed = false;
        let buildStartErr: unknown;
        try {
          code = await this.executeAndWait(task, 'mrvc-build', this.building.get(buildKey), token, (err) => {
            buildStartFailed = true;
            buildStartErr = err;
          });
        } finally {
          recordBuildOutputs(project.root, buildDir, candidateOutputs, preBuildSnap);
        }
        if (token?.isCancellationRequested) {
          vscode.window.showInformationMessage(t('buildCancelled', project.projectName));
          return;
        }
        // this configuration's obj/ just changed — scope the refresh to it
        // (round4 P3: the task-end path only notes the ACTIVE buildDir)
        this.store.noteTreeDirs(buildDir);
        if (buildStartFailed) {
          vscode.window.showErrorMessage(t('rebuildAllBuildStartFailed', name, startFailureDetail(buildStartErr)));
          return;
        }
        if (code !== 0) {
          // MRS: "Build Failed." — the remaining configurations are skipped
          vscode.window.showErrorMessage(t('rebuildAllBuildFailed', name, code ?? 'unknown'));
          return;
        }
        builtCount++;
      }
      vscode.window.showInformationMessage(t('rebuildAllConfigsDone', project.projectName, builtCount));
    } finally {
      this.releaseBuild(buildKey, guardToken);
    }
  }

  /**
   * MRVC-specific "Clean Project All Configurations" (user request
   * 2026-11-20; MRS has NO standalone counterpart — its Clean Project is
   * active-configuration-only, and a per-config clean exists only inside
   * ReBuild Project All Configurations). Clean EVERY configuration's output
   * directory independently: a configuration without a makefile (never
   * built) is skipped, a failed clean never stops the run (MRVC's own
   * batch-clean convention — the opposite of MRS's abort-on-first quirk).
   * The .cproject / download chain is untouched. Silent like a single Clean
   * (no progress notification); the single-build guard covers the sequence.
   */
  async cleanAllConfigs(item?: { project?: MrsProject }): Promise<void> {
    const project = item?.project ?? (await this.pickProject());
    if (!project) return;
    if (this.linkGateRefusal(true, project.root)) return;
    this.store.setActive(project); // same as a project clean: the status bar target follows

    const buildKey = projectGuardKey(project.root);
    if (this.guardHeld(buildKey)) {
      const inFlight = this.guardEntry(buildKey)!;
      void vscode.window
        .showWarningMessage(t('buildAlreadyRunning', project.projectName), t('terminateBuild'))
        .then((pick) => {
          if (pick === t('terminateBuild')) inFlight.exec?.terminate();
        });
      return;
    }
    if (anyBuildActive(project.root)) {
      vscode.window.showWarningMessage(t('buildAlreadyRunning', project.projectName));
      return;
    }
    const install = getInstall();
    const makeExe = resolveMakeExe(install);
    if (!install || !makeExe) {
      vscode.window.showErrorMessage(t('makeNotFound', install?.makeBin ?? '?'));
      return;
    }
    // R21-P3-9: refresh `.cproject` ahead of the file watcher so externally
    // added, removed, or renamed configurations are cleaned accurately (failing
    // closed when `.cproject` is missing or corrupt).
    try {
      project.reloadIfDiskChanged?.();
    } catch (e) {
      vscode.window.showErrorMessage(t('makefileGenFailed', msg(e)));
      return;
    }
    const cleanFlags = buildMakeArgs('clean', parallelJobsSetting(), buildVerbosity()).slice(0, -1);
    const names = project.cproject.configurationNames;
    const dupes = duplicateConfigNames(names);
    if (dupes.length) {
      void vscode.window.showWarningMessage(t('cfgDuplicateBuildNotice', dupes.join('", "'), project.projectName));
    }

    const cleanToken = this.holdClean(buildKey);
    this.store.suspendTreeRefresh();
    const cleaned: string[] = [];
    const failed: string[] = [];
    const startFailedNames: string[] = [];
    let firstStartReason: string | undefined;
    try {
      for (const name of names) {
        const dir = path.join(project.root, name);
        // never built — nothing to clean in this configuration
        if (!fs.existsSync(path.join(dir, 'makefile'))) continue;
        const cleanTask = new vscode.Task(
          { type: 'mrvc-clean', configName: name, project: project.projectName, root: project.root },
          `MRVC: clean [${name}] - ${project.projectName}`,
          'MRVC',
          wrapperExecution(
            this.writeCleanWrapper(project.root, dir, makeExe, cleanFlags, install.label),
            [install.makeBin, process.env['PATH'] ?? ''].filter(Boolean).join(path.delimiter)
          ),
          []
        );
        cleanTask.presentationOptions = { reveal: vscode.TaskRevealKind.Silent, panel: vscode.TaskPanelKind.Shared, clear: true };
        let startFailed = false;
        const code = await this.executeAndWait(cleanTask, 'mrvc-clean', this.guardEntry(buildKey), undefined, (err) => {
          startFailed = true;
          // R13-nit-6: keep searching for the first informative reason so an
          // earlier null/empty rejection does not hide a later real error.
          if (firstStartReason === undefined) firstStartReason = extractStartFailureReason(err);
        });
        // the cleaned configuration's dir may not be the active one — note it
        // for the scoped refresh (round4 P3)
        this.store.noteTreeDirs(dir);
        if (startFailed) startFailedNames.push(name);
        else if (code === 0) cleaned.push(name);
        else failed.push(name);
      }
    } finally {
      this.releaseClean(buildKey, cleanToken);
      this.store.resumeTreeRefresh();
    }
    if (startFailedNames.length) {
      vscode.window.showErrorMessage(
        t('cleanAllConfigsStartFailed', startFailedNames.join(', '), project.projectName, firstStartReason ?? t('taskStartFailedDefault'))
      );
    }
    if (failed.length) {
      vscode.window.showErrorMessage(t('cleanAllConfigsFailed', failed.join(', '), project.projectName));
    } else if (!startFailedNames.length && cleaned.length) {
      vscode.window.showInformationMessage(t('cleanAllConfigsDone', project.projectName, cleaned.length));
    } else if (!startFailedNames.length) {
      vscode.window.showInformationMessage(t('neverBuilt', project.projectName));
    }
  }

  /**
   * Delete the ACTIVE configuration's output directory contents of every
   * project, keeping the flash images (工程名.hex / 工程名.bin). Makefiles
   * and objects go — the next build regenerates them.
   */
  async deleteOutputFiles(): Promise<void> {
    await this.runBatch(this.store.all, {
      progressTitle: t('progressDeleteKeep'),
      label: 'Delete Output Files (Keep hex/bin)',
      emptyMessage: t('noProjectsLoaded'),
      worker: (p) => this.deleteOutputOne(p, true),
    });
    this.refreshTree();
  }

  /** Delete the ACTIVE configuration's whole output directory per project. */
  async deleteOutputDirs(): Promise<void> {
    await this.runBatch(this.store.all, {
      progressTitle: t('progressDeleteDirs'),
      label: 'Delete Output Directories',
      emptyMessage: t('noProjectsLoaded'),
      worker: (p) => this.deleteOutputOne(p, false),
    });
    this.refreshTree();
  }

  /**
   * Delete EVERY configuration's output directory contents of every project
   * (0.3.6), keeping each configuration's own flash images — a multi-
   * configuration project keeps ALL configs' hex/bin, named after each
   * config's own target name.
   */
  async deleteAllConfigOutputFiles(): Promise<void> {
    await this.runBatch(this.store.all, {
      progressTitle: t('progressDeleteAllKeep'),
      label: "Delete All Configurations' Output Files (Keep hex/bin)",
      emptyMessage: t('noProjectsLoaded'),
      worker: (p) => this.deleteAllConfigsOne(p, true),
    });
    this.refreshTree();
  }

  /** Delete EVERY configuration's whole output directory per project. */
  async deleteAllConfigOutputDirs(): Promise<void> {
    await this.runBatch(this.store.all, {
      progressTitle: t('progressDeleteAllDirs'),
      label: "Delete All Configurations' Output Directories",
      emptyMessage: t('noProjectsLoaded'),
      worker: (p) => this.deleteAllConfigsOne(p, false),
    });
    this.refreshTree();
  }

  /** output directories are not covered by any file watcher — the tree must
   * be told explicitly that they changed */
  private refreshTree(): void {
    void vscode.commands.executeCommand('mrvc.refreshTree');
  }

  /**
   * Clean every loaded project sequentially. Never-built projects (no
   * makefile yet) are skipped; failures never stop the run.
   */
  async cleanAll(): Promise<void> {
    return this.runBatch(this.store.all, {
      progressTitle: t('progressCleanAll'),
      label: 'Clean All',
      emptyMessage: t('noProjectsLoaded'),
      needsMake: true,
      worker: (p, install) => this.cleanOne(p, install),
    });
  }

  /** Clean one solution's member projects in BuildOrder order. */
  async cleanSolution(sol: MrsSolution): Promise<void> {
    const members = sol.members;
    if (!members.length) {
      vscode.window.showErrorMessage(t('solutionNoMembers', sol.name));
      return;
    }
    return this.runBatch(members, {
      progressTitle: t('progressCleanSolution', sol.name),
      label: `Clean Solution (${sol.name})`,
      emptyMessage: t('solutionNoMembers', sol.name),
      needsMake: true,
      worker: (p, install) => this.cleanOne(p, install),
    });
  }

  /** Sequential never-stopping batch over a project list (Build/Clean/Rebuild All, solutions, output deletion). */
  private async runBatch(projects: MrsProject[], opts: BatchOptions): Promise<void> {
    if (this.buildAllRunning) {
      vscode.window.showWarningMessage(t('batchRunning'));
      return;
    }
    if (!projects.length) {
      vscode.window.showErrorMessage(opts.emptyMessage);
      return;
    }
    let install: ReturnType<typeof getInstall> = null;
    if (opts.needsMake) {
      install = getInstall();
      if (!install || !resolveMakeExe(install)) {
        vscode.window.showErrorMessage(t('makeNotFound', install?.makeBin ?? '?'));
        return;
      }
    }
    const worker = opts.worker;

    if (!this.buildAllChannel) {
      this.buildAllChannel = vscode.window.createOutputChannel('MRVC Build All');
    }
    const channel = this.buildAllChannel;
    if (install) {
      // which installation the batch uses — the two install settings are
      // either-or, so make the active one visible up front
      const verTag = install.mrsVersion ? ` ${install.mrsVersion}` : '';
      channel.appendLine('MRS: ' + install.label + verTag + ' (' + install.root + ')');
    }
    this.buildAllRunning = true;
    const results: BuildAllResult[] = [];
    const started = Date.now();
    let cancelled = false;
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: opts.progressTitle, cancellable: true },
        async (progress, token) => {
          for (let i = 0; i < projects.length; i++) {
            if (token.isCancellationRequested) {
              cancelled = true;
              break;
            }
            const p = projects[i];
            progress.report({ message: `(${i + 1}/${projects.length}) ${p.projectName}`, increment: 100 / projects.length });
            const r = await worker(p, install as NonNullable<ReturnType<typeof getInstall>>);
            results.push(r);
            channel.appendLine(`[${r.ok ? 'OK' : 'FAIL'}] ${p.projectName}${r.detail ? '  — ' + r.detail : ''}`);
          }
        }
      );
    } finally {
      this.buildAllRunning = false;
    }

    const failed = results.filter((r) => !r.ok);
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    channel.appendLine(
      `===== ${opts.label} ${cancelled ? '(cancelled)' : 'finished'}: ${results.length - failed.length}/${results.length} OK, ${failed.length} failed, ${seconds}s =====`
    );
    channel.show(true);
    if (cancelled) {
      vscode.window.showWarningMessage(t('batchCancelled', opts.label, results.length - failed.length, results.length, failed.length));
    } else if (failed.length) {
      const names = failed.map((r) => r.project).join(', ');
      // R20-nit-7 / R20-nit-11: surface ALL projects with a missing toolchain
      // (single -> jump directly; multiple -> QuickPick selector) and also offer
      // "Open Toolchain Settings" whenever `mrvc.toolchain` triggered the block.
      const missingResults = failed.filter((r) => r.missingToolchainProject);
      const missingTargets = missingResults.map((r) => r.missingToolchainProject!);
      const hasSettingSource = missingResults.some((r) => r.missingToolchainSource === 'setting');
      const openProps =
        missingTargets.length === 1
          ? t('openProjectProperties')
          : missingTargets.length > 1
            ? t('openProjectPropertiesCount', String(missingTargets.length))
            : undefined;
      const openSettings = hasSettingSource ? t('openToolchainSettings') : undefined;
      const buttons = [
        ...(openProps ? [openProps] : []),
        ...(openSettings ? [openSettings] : []),
        'Show Output',
      ];
      void vscode.window
        .showWarningMessage(
          t('batchFinishedFailed', opts.label, results.length - failed.length, results.length, failed.length, names),
          ...buttons
        )
        .then(async (pick) => {
          if (pick === 'Show Output') {
            channel.show(true);
          } else if (openSettings && pick === openSettings) {
            void vscode.commands.executeCommand('workbench.action.openSettings', 'mrvc.toolchain');
          } else if (openProps && pick === openProps && missingTargets.length) {
            if (missingTargets.length === 1) {
              void vscode.commands.executeCommand('mrvc.configure', { project: missingTargets[0], page: 'target' });
            } else {
              const picked = await vscode.window.showQuickPick(
                missingTargets.map((proj) => ({ label: proj.projectName, description: proj.root, project: proj })),
                { placeHolder: t('pickMissingToolchainProject') }
              );
              if (picked) {
                void vscode.commands.executeCommand('mrvc.configure', { project: picked.project, page: 'target' });
              }
            }
          }
        });
    } else {
      vscode.window.showInformationMessage(t('batchFinishedAll', opts.label, results.length, seconds));
    }
  }

  /** Clean one project, then build it fresh; a failed clean fails the rebuild. */
  private async rebuildOne(p: MrsProject, install: NonNullable<ReturnType<typeof getInstall>>, toolchainReq: string, jobs: number, analysis: boolean): Promise<BuildAllResult> {
    // R20-P3-16: refresh `.cproject` from disk BEFORE the pre-clean toolchain
    // gate so external edits (MRS / git / MCP) are caught before `cleanOne` wipes outputs.
    try {
      if (typeof p.reloadIfDiskChanged === 'function') p.reloadIfDiskChanged();
      else if (fs.existsSync(path.join(p.root, '.cproject')) && typeof p.reload === 'function') p.reload();
    } catch (e) {
      return { project: p.projectName, ok: false, detail: msg(e) };
    }
    // Detect a missing toolchain BEFORE cleaning: a rebuild must not wipe the
    // outputs it then refuses to regenerate (matches single-project Rebuild,
    // whose toolchain check runs before its clean task).
    const tcCheck = checkBuildToolchainInstalled(p, p.cproject, toolchainReq);
    if (tcCheck.missing) {
      const avail = tcCheck.missing.available.length ? tcCheck.missing.available.join(', ') : t('toolchainNoneInstalled');
      return {
        project: p.projectName,
        ok: false,
        detail: t('toolchainMissingBatchDetail', tcCheck.missing.requested, avail),
        missingToolchainProject: p,
        missingToolchainSource: tcCheck.missing.source,
      };
    }
    const effective = tcCheck.install ?? install;
    const cleaned = await this.cleanOne(p, effective);
    if (!cleaned.ok) {
      return { project: p.projectName, ok: false, detail: `clean failed: ${cleaned.detail}` };
    }
    return this.buildOne(p, effective, toolchainReq, jobs, analysis);
  }

  /** Delete output entries (keepImages: spare 工程名.hex/.bin); never throws. */
  private async deleteOutputOne(p: MrsProject, keepImages: boolean): Promise<BuildAllResult> {
    const ok = (detail: string): BuildAllResult => ({ project: p.projectName, ok: true, detail });
    // shared guard with run()/buildOne: deleting obj/ under a running make
    // would pull .o/.d files out from under the compiler/linker
    const refusal = this.linkGateRefusal(false, p.root);
    if (refusal) return { project: p.projectName, ok: false, detail: refusal };
    if (this.guardHeld(projectGuardKey(p.root))) {
      return ok(t('buildBusySkip'));
    }
    if (anyBuildActive(p.root)) {
      return ok(t('buildBusySkip'));
    }
    try {
      p.reload();
      if (!fs.existsSync(p.buildDir)) {
        return ok(t('noOutputDir'));
      }
      // (review round7 P1) the claimed output set comes from the build model:
      // only paths the configuration's build writes are ever deleted, so a
      // vendor .a linked through USER_OBJS (or any other input stored in the
      // output directory) survives both deletion modes
      const shared = activeDirSharedOutput(p.root, p.cproject);
      const claimed = buildOutputFiles(p.cproject);
      if (keepImages) {
        // the generator names images `outputPrefix + targetName` — the keep
        // list and ownership targets derive from ALL configs sharing this dir
        const { removed } = clearOutputDir(
          p.root,
          p.buildDir,
          shared.keep,
          shared.targets,
          claimed
        );
        return ok(removed ? t('entriesRemoved', removed) : '');
      }
      const r = removeOutputDir(p.root, p.buildDir, shared.targets, claimed);
      return ok(r.removed ? t('outputDirRemoved') : t('noOutputDir'));
    } catch (e) {
      return { project: p.projectName, ok: false, detail: msg(e) };
    }
  }

  /** deleteOutputOne for EVERY configuration (0.3.6): a configuration's name
   *  IS its output directory name, so the specs come straight from the
   *  configuration list; missing dirs (never built) are skipped silently by
   *  the core helper. */
  private async deleteAllConfigsOne(p: MrsProject, keepImages: boolean): Promise<BuildAllResult> {
    const ok = (detail: string): BuildAllResult => ({ project: p.projectName, ok: true, detail });
    const refusal = this.linkGateRefusal(false, p.root);
    if (refusal) return { project: p.projectName, ok: false, detail: refusal };
    if (this.guardHeld(projectGuardKey(p.root))) {
      return ok(t('buildBusySkip'));
    }
    if (anyBuildActive(p.root)) {
      return ok(t('buildBusySkip'));
    }
    try {
      p.reload();
      // the flash images are named after each configuration's own target
      // name — multi-config projects keep ALL configs' hex/bin. EVERY spec
      // carries its target (ownership anchor) and its claimed output set
      // (round7 P1: file-level deletion) — the batch paths get the same
      // protection as the active-config entries.
      const specs = p.cproject.configurationNames.map((name, i) => {
        const ci = Cproject.loadConfigAt(p.root, i, { repairProject: false });
        return {
          dir: path.join(p.root, name),
          target: ci.outputPrefix + ci.targetName,
          claimed: buildOutputFiles(ci),
          keep: keepImages ? imageKeepNames(ci.targetName, ci.outputPrefix) : undefined,
        };
      });
      const { dirs, files } = deleteConfigOutputs(p.root, specs);
      if (keepImages) return ok(files ? t('entriesRemoved', files) : t('noOutputDir'));
      return ok(dirs ? t('outputDirsRemoved', dirs) : t('noOutputDir'));
    } catch (e) {
      return { project: p.projectName, ok: false, detail: msg(e) };
    }
  }

  /** Clean one project; never throws. */
  private cleanOne(p: MrsProject, install: NonNullable<ReturnType<typeof getInstall>>): Promise<BuildAllResult> {
    // `make clean` deletes the whole obj/ tree — a write storm just like a
    // build; wrap with the same suspension (nested with run()'s for rebuild)
    this.store.suspendTreeRefresh();
    return this.cleanOneInner(p, install).then(
      (v) => {
        this.store.resumeTreeRefresh();
        return v;
      },
      (e) => {
        this.store.resumeTreeRefresh();
        throw e;
      }
    );
  }

  private cleanOneInner(p: MrsProject, install: NonNullable<ReturnType<typeof getInstall>>): Promise<BuildAllResult> {
    const refusal = this.linkGateRefusal(false, p.root);
    if (refusal) return Promise.resolve({ project: p.projectName, ok: false, detail: refusal });
    const key = projectGuardKey(p.root);
    // shared guard with run()/buildOne: `make clean` against a running
    // build of the same project would delete .o/.d files mid-compile — and
    // the cleaning key taken below closes the reverse direction too
    if (this.guardHeld(key)) {
      return Promise.resolve({ project: p.projectName, ok: true, detail: t('buildBusySkip') });
    }
    if (anyBuildActive(p.root)) {
      return Promise.resolve({ project: p.projectName, ok: true, detail: t('buildBusySkip') });
    }
    // R4-P3-3: refresh `.cproject` from disk if changed ahead of the file
    // watcher so batch Clean All targets the live active configuration directory.
    try {
      if (typeof p.reloadIfDiskChanged === 'function') p.reloadIfDiskChanged();
    } catch (e) {
      return Promise.resolve({ project: p.projectName, ok: false, detail: msg(e) });
    }
    if (!fs.existsSync(path.join(p.buildDir, 'makefile'))) {
      return Promise.resolve({ project: p.projectName, ok: true, detail: t('nothingToClean') });
    }
    // occupy the per-project guard BEFORE the wrapper write and the task
    // start: a Build/Rebuild/Delete/Compile of the same project must be
    // refused for the whole clean, not just while this waiter runs
    // (round16 P2 #5). Released by finish/fail below on every path.
    const entry: { exec?: vscode.TaskExecution } = {};
    this.holdClean(key, entry);
    // the wrapper write runs INSIDE try/catch: a failed write must settle this
    // clean as ok:false — a rejection would swallow the rest of the batch and
    // its summary (round16 P3 #89)
    let task: vscode.Task;
    try {
      task = new vscode.Task(
        { type: 'mrvc-clean-all', configName: p.cproject.configName, project: p.projectName, root: p.root },
        'MRVC: Clean All',
        'MRVC',
        wrapperExecution(
          this.writeCleanWrapper(p.root, p.buildDir, resolveMakeExe(install), buildMakeArgs('clean', 1, buildVerbosity()).slice(0, -1), install.label),
          [install.makeBin, process.env['PATH'] ?? ''].filter(Boolean).join(path.delimiter)
        ),
        []
      );
      task.presentationOptions = { reveal: vscode.TaskRevealKind.Silent, panel: vscode.TaskPanelKind.Shared, clear: true };
    } catch (e) {
      this.releaseClean(key, entry);
      return Promise.resolve({ project: p.projectName, ok: false, detail: msg(e) });
    }
    let startFailed = false;
    let startErr: unknown;
    return waitTaskProcess(task, 'mrvc-clean-all', undefined, {
      onStarted: (e) => {
        entry.exec = e;
      },
      onStartFailed: (err) => {
        startFailed = true;
        startErr = err;
      },
    }).then(
      (code) => {
        this.releaseClean(key, entry);
        if (startFailed) {
          return { project: p.projectName, ok: false, detail: startFailureDetail(startErr) };
        }
        const c = code ?? -1;
        return { project: p.projectName, ok: c === 0, detail: c === 0 ? '' : `make exit ${c}` };
      },
      (e) => {
        // waitTaskProcess itself rejected (e.g. listener registration threw):
        // release the guard and report this member as failed instead of
        // leaving the project "already building" for the rest of the window
        this.releaseClean(key, entry);
        return { project: p.projectName, ok: false, detail: msg(e) };
      }
    );
  }

  /** Build one project; never throws. */
  private buildOne(p: MrsProject, install: NonNullable<ReturnType<typeof getInstall>>, toolchainReq: string, jobs: number, analysis: boolean): Promise<BuildAllResult> {
    const fail = (detail: string): BuildAllResult => ({ project: p.projectName, ok: false, detail });
    // the whole member build is wrapped: p.reload() + generateMakefiles write
    // into the project/obj BEFORE the task starts, and the batch must not
    // blink the tree between members either
    this.store.suspendTreeRefresh();
    try {
      const promise = this.buildOneInner(p, install, toolchainReq, jobs, analysis, fail);
      return promise.then(
        (v) => {
          this.store.resumeTreeRefresh();
          return v;
        },
        (e) => {
          this.store.resumeTreeRefresh();
          throw e;
        }
      );
    } catch (e) {
      this.store.resumeTreeRefresh();
      return Promise.resolve(fail(msg(e)));
    }
  }

  private buildOneInner(
    p: MrsProject,
    install: NonNullable<ReturnType<typeof getInstall>>,
    toolchainReq: string,
    jobs: number,
    analysis: boolean,
    fail: (detail: string) => BuildAllResult
  ): Promise<BuildAllResult> {
    const refusal = this.linkGateRefusal(false, p.root);
    if (refusal) return Promise.resolve(fail(refusal));
    // single-build guard, shared with run(): a batch member and a manual
    // Build (or an MRS IDE silent build) of the same project must not both
    // write its obj/. Checked BEFORE the reload/generateMakefiles below —
    // those rewrite the shared makefile, which must not happen while another
    // build owns the tree (round16 follow-up).
    const key = projectGuardKey(p.root);
    if (this.guardHeld(key)) return Promise.resolve(fail(t('buildAlreadyRunning', p.projectName)));
    if (anyBuildActive(p.root)) return Promise.resolve(fail(t('buildAlreadyRunning', p.projectName)));
    let toolchainBinDir = '';
    let buildDir = '';
    let effectiveInstall = install;
    let generated: ReturnType<typeof generateMakefiles> | undefined;
    try {
      p.reload();
      // pin the output directory for the whole member build: the task-end
      // record below runs after the make await, and an external configuration
      // switch during make reloads p in place — reading p.buildDir there would
      // record the make's outputs under the NEW configuration's directory
      // (round16 perf P1 review P3-1, same class as runInner)
      buildDir = p.buildDir;
      const tcCheck = checkBuildToolchainInstalled(p, p.cproject, toolchainReq);
      if (tcCheck.missing) {
        const avail = tcCheck.missing.available.length ? tcCheck.missing.available.join(', ') : t('toolchainNoneInstalled');
        return Promise.resolve({
          ...fail(t('toolchainMissingBatchDetail', tcCheck.missing.requested, avail)),
          missingToolchainProject: p,
          missingToolchainSource: tcCheck.missing.source,
        });
      }
      if (tcCheck.install) effectiveInstall = tcCheck.install;
      const tc = p.toolchain(effectiveInstall, toolchainReq);
      if (!tc) return Promise.resolve(fail('no RISC-V toolchain found'));
      toolchainBinDir = path.join(tc.dir, 'bin');
      generated = generateMakefiles(p.cproject, tc, { analysis });
    } catch (e) {
      return Promise.resolve(fail(msg(e)));
    }
    // the entry must carry the execution once it starts, so a manual Build
    // during the batch can offer "Terminate Build" and actually stop it
    const entry: { exec?: vscode.TaskExecution } = {};
    this.holdBuild(key, entry);
    let candidateOutputs: string[];
    let preBuildSnap: ReturnType<typeof snapshotExistingOutputs>;
    try {
      // the generation scan already enumerated every candidate output; reuse
      // it instead of scanning the tree a second time (round16 perf P1)
      candidateOutputs = generated?.outputs ?? candidateBuildOutputs(p.cproject);
      preBuildSnap = snapshotExistingOutputs(buildDir, candidateOutputs);
    } catch (e) {
      this.releaseBuild(key, entry);
      return Promise.resolve(fail(msg(e)));
    }
    let task: vscode.Task;
    try {
      const wrapper = this.writeBuildWrapper(p.root, buildDir, resolveMakeExe(effectiveInstall), buildMakeArgs('build', jobs, buildVerbosity()), buildRecordFile(p.root), effectiveInstall.label);
      task = new vscode.Task(
        {
          type: 'mrvc-build-all',
          configName: p.cproject.configName,
          configIndex: 0,
          recordFile: buildRecordFile(p.root),
          project: p.projectName,
          root: p.root,
        },
        'MRVC: Build All',
        'MRVC',
        wrapperExecution(wrapper, [toolchainBinDir, effectiveInstall.makeBin, process.env['PATH'] ?? ''].filter(Boolean).join(path.delimiter), buildDir),
        ['$mrvcgcc']
      );
      task.presentationOptions = { reveal: vscode.TaskRevealKind.Silent, panel: vscode.TaskPanelKind.Shared, clear: true };
    } catch (e) {
      // wrapper write / task construction failed before any process existed:
      // release the guard here or the project stays "already building" for
      // the rest of the window (round17 P3)
      this.releaseBuild(key, entry);
      return Promise.resolve(fail(msg(e)));
    }
    let startFailed = false;
    let startErr: unknown;
    return waitTaskProcess(task, 'mrvc-build-all', undefined, {
      onStarted: (e) => {
        entry.exec = e;
      },
      onStartFailed: (err) => {
        startFailed = true;
        startErr = err;
      },
    }).then(
      (code) => {
        this.releaseBuild(key, entry);
        if (startFailed) {
          return fail(startFailureDetail(startErr));
        }
        recordBuildOutputs(p.root, buildDir, candidateOutputs, preBuildSnap);
        const c = code ?? -1;
        return { project: p.projectName, ok: c === 0, detail: c === 0 ? '' : `make exit ${c}` };
      },
      (e) => {
        // waitTaskProcess itself rejected (e.g. listener registration threw):
        // release the guard and report this member as failed
        this.releaseBuild(key, entry);
        return fail(msg(e));
      }
    );
  }

  async run(kind: BuildKind, proj?: MrsProject, opts?: RunOptions): Promise<void> {
    const project = proj ?? (await this.pickProject());
    if (!project) return;
    if (this.linkGateRefusal(true, project.root)) return;
    this.store.setActive(project); // last explicitly built project = status bar target

    // one make per project at a time — F7 double-press, an inline button
    // double-click, or a per-project Build while Build All runs that project
    // would otherwise start two `make -jN` on the same obj/
    const buildKey = projectGuardKey(project.root);
    if (this.guardHeld(buildKey)) {
      const inFlight = this.guardEntry(buildKey)!;
      void vscode.window
        .showWarningMessage(t('buildAlreadyRunning', project.projectName), t('terminateBuild'))
        .then((pick) => {
          if (pick === t('terminateBuild')) inFlight.exec?.terminate();
        });
      return;
    }
    if (anyBuildActive(project.root)) {
      vscode.window.showWarningMessage(t('buildAlreadyRunning', project.projectName));
      return;
    }
    // suspend watcher-driven tree refreshes for the WHOLE run — including the
    // pre-task window (generateMakefiles writes into obj/ before the task
    // starts, and the task-start wiring only suspends from that moment on):
    // the obj write storm would otherwise blink the linked-folder decorations
    // through the first half of the build (round: user report)
    this.store.suspendTreeRefresh();
    try {
      // A one-project build/rebuild shows a cancellable notification for the
      // WHOLE run (makefile generation included); cancelling it terminates the
      // running task process. Clean keeps its old silent behaviour.
      if (kind === 'clean') {
        await this.runInner(kind, project, opts, buildKey);
        return;
      }
      const title =
        kind === 'rebuild'
          ? t('progressRebuildProject', project.projectName)
          : opts?.andDownload
            ? t('progressBuildDownloadProject', project.projectName)
            : t('progressBuildProject', project.projectName);
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title, cancellable: true },
        (_progress, token) => {
          // the await above (setActive, tree suspension, the progress UI) is
          // a window in which another trigger can take the guard: re-check
          // right before the build actually starts (round16 follow-up —
          // without this two `make -jN` could run on the same obj/ tree)
          if (this.guardHeld(buildKey) || anyBuildActive(project.root)) {
            vscode.window.showWarningMessage(t('buildAlreadyRunning', project.projectName));
            return Promise.resolve();
          }
          if (this.linkGateRefusal(true, project.root)) return Promise.resolve();
          return this.runInner(kind, project, opts, buildKey, token);
        }
      );
    } finally {
      this.store.resumeTreeRefresh();
    }
  }

  private async runInner(
    kind: BuildKind,
    project: MrsProject,
    opts: RunOptions | undefined,
    buildKey: string,
    token?: vscode.CancellationToken
  ): Promise<void> {
    if (token?.isCancellationRequested) return;

    // R20-P3-19 / R4-P3-3: reload from disk when `.cproject` changed ahead of
    // the file watcher for `clean` as well as `build`/`rebuild` so Clean targets
    // the live active configuration/output directory (clean still bypasses the
    // missing-toolchain gate below).
    try {
      if (typeof project.reloadIfDiskChanged === 'function') project.reloadIfDiskChanged();
    } catch (e) {
      vscode.window.showErrorMessage(t('makefileGenFailed', msg(e)));
      return;
    }
    const rawTc = vscode.workspace.getConfiguration('mrvc').get<unknown>('toolchain', 'auto');
    const toolchainReq = typeof rawTc === 'string' && rawTc.trim() ? rawTc.trim() : 'auto';
    let install = getInstall();
    if (kind !== 'clean') {
      const tcCheck = checkBuildToolchainInstalled(project, project.cproject, toolchainReq);
      install = tcCheck.install;
      if (tcCheck.missing) {
        promptMissingToolchain(project, tcCheck.missing);
        return;
      }
    }
    const tc = project.toolchain(install, toolchainReq);
    if (!tc) {
      vscode.window.showErrorMessage(t('noToolchainFound'));
      return;
    }
    const makeExe = resolveMakeExe(install);
    if (!install || !makeExe) {
      vscode.window.showErrorMessage(t('makeNotFound', install?.makeBin ?? '?'));
      return;
    }

    // pin the output directory for this whole run BEFORE generateMakefiles:
    // an external configuration switch during a rebuild's clean phase (followed
    // by reloadProjectQuiet) must not split snapshot/record onto the new
    // configuration's directory while make still executes in the old one
    // (round16 perf P1 review P3-1).
    const buildDir = project.buildDir;
    // Build And Download must resolve the firmware/template from the state
    // the makefile was generated from: an external configuration switch during
    // the build reloads `project` in place, and the download that follows must
    // not flash the new configuration's stale artifact
    const downloadPin: DownloadPin | undefined = opts?.andDownload ? { cproject: project.cproject, template: project.template } : undefined;
    // regenerate makefiles from the current .cproject every time
    let genResult;
    try {
      genResult = generateMakefiles(project.cproject, tc, {
        analysis: vscode.workspace.getConfiguration('mrvc').get<boolean>('build.analysis', false),
      });
    } catch (e) {
      vscode.window.showErrorMessage(t('makefileGenFailed', msg(e)));
      return;
    }
    if (token?.isCancellationRequested) {
      vscode.window.showInformationMessage(t('buildCancelled', project.projectName));
      return;
    }

    const jobs = parallelJobsSetting();
    if (kind === 'clean' && !fs.existsSync(path.join(buildDir, 'makefile'))) {
      vscode.window.showInformationMessage(t('neverBuilt', project.projectName));
      return;
    }
    const makeArgs = buildMakeArgs(kind, jobs, buildVerbosity());

    // from here on a make may run: hold the guard until the WHOLE rebuild /
    // build flow ends — including a failed or cancelled clean, a wrapper
    // write that throws, and the task-construction window. executeBuildTask
    // also releases it when the make process itself ends (double release is
    // harmless); the outer finally is what keeps the project from staying
    // locked after a clean failure/cancel before any build task exists.
    // Ownership token (R8-P2-6): releaseBuild only clears if this run still owns
    // `buildKey`, so a second build started during Build-And-Download's link
    // resolution window can never have its guard erased by our outer finally.
    const guardToken = this.holdBuild(buildKey);
    try {
      const envPath = [path.join(tc.dir, 'bin'), install.makeBin, process.env['PATH'] ?? ''].filter(Boolean).join(path.delimiter);
      const target = kind === 'clean' ? 'MRVC: clean' : kind === 'rebuild' ? 'MRVC: rebuild' : 'MRVC: build';
      // verbosity flags for the clean wrappers (build/clean target stripped —
      // the wrapper appends its own)
      const cleanFlags = buildMakeArgs('clean', jobs, buildVerbosity()).slice(0, -1);
      const shell =
        kind === 'clean'
          ? // a clean must not trample the last build's record — run make via
            // the clean wrapper (no record writes, same metacharacter safety)
            wrapperExecution(this.writeCleanWrapper(project.root, buildDir, makeExe, cleanFlags, install.label), envPath)
          : wrapperExecution(
              this.writeBuildWrapper(
                project.root,
                buildDir,
                makeExe,
                makeArgs,
                buildRecordFile(project.root),
                install.label,
                // a static library's archive recipe is @-silent and it has no
                // size/lst steps — without this line the successful build ends
                // right after the make command line with no terminal-visible
                // indication (user report 2026-11-18)
                project.cproject.artifactType === 'staticLib' ? t('buildFinished', `${project.cproject.targetName}.a`) : undefined
              ),
              envPath,
              buildDir
            );
    const task = new vscode.Task(
      {
        type: 'mrvc-build',
        task: target,
        configName: project.cproject.configName,
        configIndex: 0,
        ...(kind !== 'clean' ? { recordFile: buildRecordFile(project.root) } : {}),
        project: project.projectName,
        root: project.root,
      },
      project.projectName ? `${target} - ${project.projectName}` : target,
      'MRVC',
      shell,
      ['$mrvcgcc']
    );
      task.group = vscode.TaskGroup.Build;
      task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Shared, focus: false, clear: true };

      if (kind === 'rebuild') {
        // visible clean task first, then the full build — a failed clean must
        // not masquerade as a successful rebuild
      const cleanTask = new vscode.Task(
        { type: 'mrvc-clean', configName: project.cproject.configName, project: project.projectName, root: project.root },
        `MRVC: clean - ${project.projectName}`,
          'MRVC',
          wrapperExecution(this.writeCleanWrapper(project.root, buildDir, makeExe, cleanFlags, install.label), envPath),
          []
        );
        cleanTask.presentationOptions = { reveal: vscode.TaskRevealKind.Silent, panel: vscode.TaskPanelKind.Shared, clear: true };
        let cleanStartFailed = false;
        let cleanStartErr: unknown;
        const cleanCode = await this.executeAndWait(cleanTask, 'mrvc-clean', this.building.get(buildKey), token, (err) => {
          cleanStartFailed = true;
          cleanStartErr = err;
        });
        if (token?.isCancellationRequested) {
          vscode.window.showInformationMessage(t('buildCancelled', project.projectName));
          return;
        }
        if (cleanStartFailed) {
          vscode.window.showErrorMessage(t('rebuildCleanStartFailed', startFailureDetail(cleanStartErr)));
          return;
        }
        // `undefined` = clean ended without a process exit code (terminal
        // closed / ConPTY drop): a failed clean must not masquerade as a
        // successful rebuild
        if (cleanCode !== 0) {
          vscode.window.showErrorMessage(t('rebuildCleanFailed', cleanCode ?? 'unknown'));
          return;
        }
      }

      this.store.reloadProjectQuiet(project);
      // reuse the generation scan's candidate set (round16 perf P1): it
      // matches the makefile make is about to execute, whereas a rescan of a
      // possibly newer model could list a different set
      const candidateOutputs = kind !== 'clean' ? (genResult?.outputs ?? candidateBuildOutputs(project.cproject)) : [];
      const preBuildSnap = kind !== 'clean' ? snapshotExistingOutputs(buildDir, candidateOutputs) : undefined;
      if (opts?.andDownload) {
        // MRS2 buildAndDownload semantics (buildSuccessCallback): the download
        // runs only after a successful build — a failed or cancelled build
        // stops here.
        let code: number | undefined;
        let buildStartFailed = false;
        let buildStartErr: unknown;
        try {
          code = await this.executeBuildTask(buildKey, task, token, guardToken, (err) => {
            buildStartFailed = true;
            buildStartErr = err;
          });
        } finally {
          if (preBuildSnap) recordBuildOutputs(project.root, buildDir, candidateOutputs, preBuildSnap);
        }
        if (token?.isCancellationRequested) {
          vscode.window.showInformationMessage(t('buildCancelled', project.projectName));
          return;
        }
        if (buildStartFailed) {
          vscode.window.showErrorMessage(t('buildStartFailedNoDownload', project.projectName, startFailureDetail(buildStartErr)));
          return;
        }
        if (code !== 0) {
          vscode.window.showErrorMessage(t('buildFailedNoDownload', project.projectName, code ?? 'unknown'));
          return;
        }
        // downloadProject surfaces its own failures; this catch is the last
        // net so no rejection escapes after an otherwise successful build
        try {
          await downloadProject(this.store, project, token, downloadPin);
        } catch (e) {
          vscode.window.showErrorMessage(t('downloadThrew', project.projectName, msg(e)));
        }
        return;
      }
      // fire-and-forget build: the guard releases when THIS make process ends,
      // not when run() returns — handled inside executeBuildTask
      let buildStartFailed = false;
      let buildStartErr: unknown;
      try {
        await this.executeBuildTask(buildKey, task, token, guardToken, (err) => {
          buildStartFailed = true;
          buildStartErr = err;
        });
      } finally {
        if (preBuildSnap) recordBuildOutputs(project.root, buildDir, candidateOutputs, preBuildSnap);
      }
      if (token?.isCancellationRequested) {
        vscode.window.showInformationMessage(t('buildCancelled', project.projectName));
      } else if (buildStartFailed) {
        vscode.window.showErrorMessage(t('taskStartFailed', localizedBuildKind(kind), project.projectName, startFailureDetail(buildStartErr)));
      }
    } finally {
      this.releaseBuild(buildKey, guardToken);
    }

  }

  /** MRS2 "Build Project And Download": one pipeline — build, then flash the
   * fresh firmware; the download never runs after a failed build. */
  async buildAndDownload(proj?: MrsProject): Promise<void> {
    await this.run('build', proj, { andDownload: true });
  }

  /**
   * Compile ONE source file (0.3.4, user request; the MRS 编译单个文件
   * counterpart): regenerate the project makefiles exactly like a build,
   * then run `make <logic dir>/<base>.o` — the object rule carries the
   * project's real flags, so the result is what a full build would produce
   * for this file. The full-output record is pointed at a throwaway temp
   * file: a single-file compile must not masquerade as the last full build
   * (the record feeds download target resolution). Shared `building` guard
   * with run()/batches — one make per project's obj/ at a time.
   */
  async compileFile(item?: { project?: MrsProject; fsPath?: unknown; nodeType?: unknown; linkedName?: unknown }): Promise<void> {
    const project = item?.project;
    const fsPath = typeof item?.fsPath === 'string' ? item.fsPath : undefined;
    if (!project || !fsPath) {
      vscode.window.showErrorMessage(t('noActiveProject'));
      return;
    }
    const base = path.basename(fsPath);
    if (!classifySourceExt(base)) {
      vscode.window.showErrorMessage(t('compileFileNotSource', base));
      return;
    }
    // Reload from disk when `.cproject`/`.project` changed ahead of the watcher:
    // the eligibility checks below (logic path, build exclusion, output dir)
    // and the toolchain precheck must use the live model, and a corrupt/missing
    // `.cproject` fails closed before any precheck or makefile write.
    if (typeof project.reloadIfDiskChanged === 'function') {
      try {
        project.reloadIfDiskChanged();
      } catch (e) {
        vscode.window.showErrorMessage(t('makefileGenFailed', msg(e)));
        return;
      }
    }
    // the tree row's logic keying: a root-INTERNAL link's children carry the
    // link root in linkedName — the makefile rule (and the obj/ path) exists
    // under the LINK logic dir, not the physical directory the row's fsPath
    // points at (round3 P2: compileFile built Shared/sub/x.o for the
    // Alias/sub/x.c row)
    const logic =
      nodeLogicPath({
        fsPath,
        project,
        nodeType: typeof item?.nodeType === 'string' ? item.nodeType : undefined,
        linkedName: typeof item?.linkedName === 'string' ? item.linkedName : undefined,
      }) ?? project.logicPathOf(fsPath);
    if (!logic) {
      vscode.window.showErrorMessage(t('compileFileOutside', base));
      return;
    }
    if (isOutputDirLogicPath(project.cproject, logic) || isLogicExcluded(project.cproject, logic)) {
      vscode.window.showErrorMessage(t('compileFileExcluded', base));
      return;
    }
    const target = objectTargetFor(logic);
    const mkArg = singleFileMakeArg(target);
    if (mkArg.error || !mkArg.arg) {
      vscode.window.showErrorMessage(t('compileFileBadName', base));
      return;
    }
    if (this.linkGateRefusal(true, project.root)) return;
    this.store.setActive(project); // same as a project build: the status bar target follows
    const buildKey = projectGuardKey(project.root);
    if (this.guardHeld(buildKey)) {
      const inFlight = this.guardEntry(buildKey)!;
      void vscode.window
        .showWarningMessage(t('buildAlreadyRunning', project.projectName), t('terminateBuild'))
        .then((pick) => {
          if (pick === t('terminateBuild')) inFlight.exec?.terminate();
        });
      return;
    }
    if (anyBuildActive(project.root)) {
      vscode.window.showWarningMessage(t('buildAlreadyRunning', project.projectName));
      return;
    }
    // obj/ writes (regenerated makefiles + the fresh .o/.d) must not blink
    // the tree — same suspension contract as run()
    this.store.suspendTreeRefresh();
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: t('progressCompileFile', base, project.projectName), cancellable: true },
        (_progress, token) => {
          // R8-P3-12: re-check inside withProgress before taking the build guard
          if (this.guardHeld(buildKey) || anyBuildActive(project.root)) {
            vscode.window.showWarningMessage(t('buildAlreadyRunning', project.projectName));
            return Promise.resolve();
          }
          if (this.linkGateRefusal(true, project.root)) return Promise.resolve();
          return this.compileFileInner(project, base, target, mkArg.arg!, buildKey, token);
        }
      );
    } finally {
      this.store.resumeTreeRefresh();
    }
  }

  private async compileFileInner(
    project: MrsProject,
    base: string,
    displayTarget: string,
    targetArg: string,
    buildKey: string,
    token?: vscode.CancellationToken
  ): Promise<void> {
    const rawTc = vscode.workspace.getConfiguration('mrvc').get<unknown>('toolchain', 'auto');
    const toolchainReq = typeof rawTc === 'string' && rawTc.trim() ? rawTc.trim() : 'auto';
    // R20-P3-19: reload from disk when `.cproject` changed ahead of the watcher.
    try {
      if (typeof project.reloadIfDiskChanged === 'function') project.reloadIfDiskChanged();
    } catch (e) {
      vscode.window.showErrorMessage(t('makefileGenFailed', msg(e)));
      return;
    }
    const tcCheck = checkBuildToolchainInstalled(project, project.cproject, toolchainReq);
    const install = tcCheck.install;
    if (tcCheck.missing) {
      promptMissingToolchain(project, tcCheck.missing);
      return;
    }
    const tc = project.toolchain(install, toolchainReq);
    if (!tc) {
      vscode.window.showErrorMessage(t('noToolchainFound'));
      return;
    }
    const makeExe = resolveMakeExe(install);
    if (!install || !makeExe) {
      vscode.window.showErrorMessage(t('makeNotFound', install?.makeBin ?? '?'));
      return;
    }
    // pin the output directory BEFORE generateMakefiles so a reloadProjectQuiet
    // below cannot redirect the task/snapshot/record onto another configuration
    const buildDir = project.buildDir;
    try {
      generateMakefiles(project.cproject, tc, {
        analysis: vscode.workspace.getConfiguration('mrvc').get<boolean>('build.analysis', false),
      });
    } catch (e) {
      vscode.window.showErrorMessage(t('makefileGenFailed', msg(e)));
      return;
    }
    if (token?.isCancellationRequested) {
      vscode.window.showInformationMessage(t('buildCancelled', project.projectName));
      return;
    }
    const guardToken = this.holdBuild(buildKey);
    try {
      this.store.reloadProjectQuiet(project);
      const verbosity = buildVerbosity();
      const flags = verbosity === 'full' ? ['--trace', 'VERBOSE=1'] : verbosity === 'concise' ? ['-s'] : [];
      // one file needs no `-j`; the object recipe itself is @-silent (no
      // Building/Finished echoes in the 2.x style), so the terminal needs a
      // done line to show success — same reason the static-lib build has one
      const wrapper = this.writeBuildWrapper(
        project.root,
        buildDir,
        makeExe,
        [...flags, targetArg],
        // throwaway record: never overwrite the last FULL build's record —
        // and per project, so concurrent builds of different projects never
        // truncate each other's record (round16 P3 #90)
        sideRecordFile(project.root, 'mrvc-single-file-record.log'),
        install.label,
        t('buildFinished', displayTarget)
      );
      const task = new vscode.Task(
        { type: 'mrvc-compile-file', project: project.projectName, root: project.root },
        `${t('compileFileTaskTitle')} - ${base} - ${project.projectName}`,
        'MRVC',
        wrapperExecution(wrapper, [path.join(tc.dir, 'bin'), install.makeBin, process.env['PATH'] ?? ''].filter(Boolean).join(path.delimiter), buildDir),
        ['$mrvcgcc']
      );
      task.group = vscode.TaskGroup.Build;
      task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Shared, focus: false, clear: true };
      const candidateOutputs = [displayTarget, displayTarget.slice(0, -2) + '.d', displayTarget.slice(0, -2) + '.su'];
      const preBuildSnap = snapshotExistingOutputs(buildDir, candidateOutputs);
      let code: number | undefined;
      let startFailed = false;
      let startErr: unknown;
      try {
        code = await this.executeAndWait(task, 'mrvc-compile-file', this.guardEntry(buildKey), token, (err) => {
          startFailed = true;
          startErr = err;
        });
      } finally {
        recordBuildOutputs(project.root, buildDir, candidateOutputs, preBuildSnap);
      }
      if (token?.isCancellationRequested) {
        vscode.window.showInformationMessage(t('buildCancelled', project.projectName));
        return;
      }
      if (startFailed) {
        vscode.window.showErrorMessage(t('compileFileStartFailed', base, startFailureDetail(startErr)));
      } else if (code !== 0) {
        vscode.window.showErrorMessage(t('compileFileFailed', base, code ?? 'unknown'));
      } else {
        vscode.window.showInformationMessage(t('compileFileDone', base));
      }
    } finally {
      this.releaseBuild(buildKey, guardToken);
    }
  }

  /** Execute a task and resolve when ITS process ends (matched by execution
   * identity, so concurrent tasks of the same type cannot cross-fire). */
  private executeAndWait(
    task: vscode.Task,
    defType: string,
    entry?: { exec?: vscode.TaskExecution },
    token?: vscode.CancellationToken,
    onStartFailed?: (err?: unknown) => void
  ): Promise<number | undefined> {
    // R9-P3-2 / R10-P3-7: share waitTaskProcess (including onDidEndTask 50 ms
    // fallback and onStartFailed reporting) so terminal drops never hang and
    // start failures surface clearly.
    return waitTaskProcess(task, defType, token, {
      onStarted: (e) => {
        // write the execution into the caller's guard entry as soon as it
        // exists — during a rebuild's clean phase the entry would
        // otherwise hold no exec and "Terminate Build" silently no-ops
        if (entry) entry.exec = e;
      },
      onStartFailed,
    });
  }

  /**
   * Run the single-build task to completion and resolve with make's exit
   * code, holding the single-build guard for the whole run: the execution is
   * recorded under `key` (so a repeated trigger can terminate it) and the
   * key is released when THIS make process ends — or at once if the task
   * never started. Same execution-identity matching as executeAndWait, so
   * concurrent tasks of the same type cannot cross-fire.
   */
  private executeBuildTask(
    key: string,
    task: vscode.Task,
    token?: vscode.CancellationToken,
    guardToken?: { exec?: vscode.TaskExecution },
    onStartFailed?: (err?: unknown) => void
  ): Promise<number | undefined> {
    const entry = guardToken ?? this.building.get(key);
    return waitTaskProcess(task, 'mrvc-build', token, {
      onStarted: (e) => {
        if (entry) entry.exec = e;
      },
      onStartFailed,
    }).then((code) => {
      if (entry) this.releaseBuild(key, entry);
      return code;
    });
  }

  /**
   * Write the build wrapper pair (a .cmd launcher + the PowerShell tee script
   * it runs) for one project and return the launcher path. The PowerShell
   * script streams make's output to the terminal as it arrives AND into the
   * MRS2 build-record location (%TEMP%/mrs-cache/<project>-<md5>/
   * buildContentRecord.txt, read by "Show Full Build Output"), and propagates
   * make's exit code. Both build paths (single and batch) go through it so the
   * record always reflects the last build; generation itself lives in
   * core/taskWrapper (pure, testable — see tools/wrapper-test.js).
   */
  private writeBuildWrapper(projectRoot: string, buildDir: string, makeExe: string, makeArgs: string[], recordFile: string, installLabel = '', doneLine?: string): string {
    return writeBuildTaskWrapper(projectRoot, { buildDir, makeExe, makeArgs, recordFile, label: installLabel, doneLine });
  }

  /**
   * Same metacharacter-safe shape as writeBuildWrapper, for `make clean`:
   * a plain .cmd — no record writes (a clean must not trample the last build's
   * record) and no dry-run appendix, so make's output stays live in the
   * terminal. Used by single Clean, Rebuild's clean step and batch Clean.
   */
  private writeCleanWrapper(projectRoot: string, buildDir: string, makeExe: string, extraArgs: string[] = [], installLabel = ''): string {
    // verbosity flags ride along (concise -s / full --trace) — the caller
    // passes buildMakeArgs('clean', ...) minus the target. Append the legacy
    // print-size guard so pre-fix makefiles do not delete a hand-saved .siz.
    return writeCleanTaskWrapper(projectRoot, {
      buildDir,
      makeExe,
      args: [...extraArgs, 'clean', ...legacyPrintSizeCleanOverride(buildDir)],
      label: installLabel,
    });
  }

  private async pickProject(): Promise<MrsProject | undefined> {
    const active = this.store.active;
    if (active) return active;
    const all = this.store.all;
    if (!all.length) {
      vscode.window.showErrorMessage(t('noProjectsLoaded'));
      return undefined;
    }
    const pick = await vscode.window.showQuickPick(
      all.map((p) => ({ label: p.projectName, description: p.root, project: p })),
      { placeHolder: t('pickProject') }
    );
    return pick?.project;
  }
}
