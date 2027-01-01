/**
 * MRVC for WCH — extension entry point.
 */
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { Cproject, foldPathOnPlatform } from './core/cproject';
import { ProjectStore, MrsProject, MrsSolution, msg, installGate, getInstall, selectMrsInstall } from './vscode/projects';
import { autoFillInstalls } from './vscode/installAutoFill';
import { ProjectTreeProvider, TreeDecorations } from './vscode/tree';
import { InfoTreeProvider } from './vscode/infoTree';
import { MrvcStatusBar, quickSwitchConfigCmd } from './vscode/statusBar';
import { classifyBuildTaskForMemory, formatMemorySummary, measureBuildMemoryUsageAsync, primaryArtifactPath, resolveConfigIndexForMemory, setMemorySnapshotWarnHandler } from './core/memoryUsage';
import { BuildManager } from './vscode/tasks';
import { flashAllWchLinksCmd, flashProject, openLinkUtility, openMrsTerminal, releaseActiveLinkUtilityLocks } from './vscode/flash';
import { linkOpActive, powerOffResetCmd } from './vscode/powerCycle';
import { allProjectsScope, projectSearchScope, searchInScope, searchRootFrom, SearchItem } from './vscode/search';
import { ppCheckCommand } from './vscode/ppCheck';
import { auditRepairCmd } from './vscode/auditCmd';
import { ConfigView } from './vscode/configView';
import { addLinkedFolderCmd, removeLinkedFolderCmd, changeLinkedFolderPathCmd, revealProducts } from './vscode/linkedFolders';
import {
  copyNode,
  pasteNode,
  newFile,
  newFolder,
  copyAbsolutePath,
  copyProjectRelativePath,
  copyFileName,
  revealInExplorer,
  renameNode,
  deleteNode,
  restoreRemovedCmd,
  flagFileCmd,
  clearFlagCmd,
} from './vscode/fileOps';
import { excludeFromBuild, includeFromBuild, excludedResourcePaths } from './vscode/exclude';
import { listMarks } from './core/colorMarks';
import { renameProjectCmd, syncProjectNameFromFolder } from './vscode/renameProject';
import { writeSolution } from './core/solution';
import { setProjectCpp } from './core/projectType';
import { SyncPage } from './vscode/syncPage';
import { MacroBatchPage } from './vscode/macroBatch';
import { comTransmitCmd, hexBinToolCmd, ispToolCmd, touchkeyToolCmd, uiDesignerCmd, wchToolKitCmd } from './vscode/mrsTools';
import { MRS_TOOL_CONTEXT_KEYS, mrsToolAvailability } from './core/mrsTools';
import { openWithMrsCmd } from './vscode/openMrs';
import { mrsValidateCmd, mrsValidateAllCmd, buildWithMrsCmd, consumeMrsBuildFinished } from './vscode/mrsValidate';
import { initSdiMonitor, sdiPrintMonitorCmd, sdiPrintStopCmd } from './vscode/sdiMonitor';
import { onSdiPrintfStatusChanged } from './core/sdiState';
import { notePowerOutputRail, onPowerOutputRailChanged, powerOutputRail } from './core/powerState';
import { onWchLinkBindingChanged, selectWchLinkCmd } from './vscode/wlinkPicker';
import { ensureIntellisenseConfigAsync, IntellisenseCache, IntellisensePassRunner, IntellisenseResult, applyCacheOverrides, resolveProjectForFile, switchContext, maybePromptCppTools } from './vscode/intellisense';
import { applyAsmAssociations } from './vscode/asmAssociations';
import { registerAsmNavigation } from './vscode/asmNavigation';
import { registerAsmInactiveRegions } from './vscode/asmInactive';
import { addProjectToSolutionCmd, addProjectsByBatchCmd, setBuildOrderCmd, closeSolutionCmd, modifySolutionToolchainCmd, recoverSolutionPath } from './vscode/solutionLife';
import { generateCMakeListCmd, exportAsCMakeCmd } from './vscode/cmakeExport';
import { generateDebugConfigCmd } from './vscode/debugConfig';
import { exportMcpServerCmd } from './vscode/mcpExport';
import { buildRecordFile } from './core/buildLog';
import { setLanguage, vscodeLanguageIsChinese, t } from './core/i18n';
import { createProjectCmd, createStaticLibCmd } from './vscode/newProject';
import { showStackUsageCmd, showCallAnalysisCmd } from './vscode/analysisReport';
import { cppCacheCandidates, dirSizeBytes, clearCppIntelliSenseCache, isSafeCachePath } from './core/cppCache';

/** V0.1.7 renamed the persisted keys mrs2.* → mrvc.*. One-time migration:
 * copy legacy values the new keys don't have yet, then drop the old keys
 * (both stores — without this, cpptoolsDontAsk would re-prompt and the
 * create-dir memory reset even though the values are still on disk). */

/** surface ensureIntellisenseConfig failures once per message. The activation
 *  path used to ignore the result entirely, so a broken/unparsable
 *  settings.json silently disabled the cache-path override (round21 §5.4). */
const intellisenseErrorsShown = new Set<string>();
function reportIntellisenseError(error: string | undefined): void {
  if (!error || intellisenseErrorsShown.has(error)) return;
  intellisenseErrorsShown.add(error);
  vscode.window.showWarningMessage(`MRVC: ${error}`);
}
function migrateLegacyState(context: vscode.ExtensionContext): void {
  const ws = context.workspaceState;
  for (const [oldKey, newKey] of [
    ['mrs2.projects', 'mrvc.projects'],
    ['mrs2.active', 'mrvc.active'],
  ] as const) {
    const legacy = ws.get(oldKey);
    if (legacy !== undefined && ws.get(newKey) === undefined) void ws.update(newKey, legacy);
    void ws.update(oldKey, undefined);
  }
  const gs = context.globalState;
  for (const [oldKey, newKey] of [
    ['mrs2.lastCreateDir', 'mrvc.lastCreateDir'],
    ['mrs2.cpptoolsDontAsk', 'mrvc.cpptoolsDontAsk'],
  ] as const) {
    const legacy = gs.get(oldKey);
    if (legacy !== undefined && gs.get(newKey) === undefined) void gs.update(newKey, legacy);
    void gs.update(oldKey, undefined);
  }
}

/** first-run disclaimer (user request): one modal per installation, shown on
 *  the first activation. The flag is set however the dialog is dismissed —
 *  Esc counts as seen; reinstalling the extension starts over. */
function showDisclaimerOnce(context: vscode.ExtensionContext): void {
  if (context.globalState.get('mrvc.disclaimerShown')) return;
  void vscode.window
    .showInformationMessage(t('disclaimerTitle'), { modal: true, detail: t('disclaimerDetail') }, t('disclaimerAck'))
    .then(() => void context.globalState.update('mrvc.disclaimerShown', true));
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  migrateLegacyState(context);
  // UI language: mrvc.language ('auto' follows VSCode's display language)
  const langCfg = vscode.workspace.getConfiguration('mrvc').get<string>('language', 'auto');
  setLanguage(langCfg === 'zh-cn' || (langCfg === 'auto' && vscodeLanguageIsChinese(vscode.env.language)) ? 'zh-cn' : 'en');
  // R20-P3-12 / R4-P3-1: surface throttled memory-snapshot persistence warnings
  // (unsafe symlink/dir, persistent I/O errors, corrupt backup failures) to users.
  setMemorySnapshotWarnHandler((m) => {
    void vscode.window.showWarningMessage(m);
  });
  // first-run disclaimer: VSCode runs no code at install time, so first
  // ACTIVATION is the earliest reliable point; globalState marks it seen —
  // once per installation, never re-nags on window reloads
  showDisclaimerOnce(context);
  // install auto-fill (0.3.6, user request): probe the conventional
  // locations once; detected roots are WRITTEN into the user settings so
  // the next launch skips the probe, and a both-generations setup prompts
  // which generation to prefer. Runs BEFORE the gate and is AWAITED (round7
  // P2): VSCode considers the extension activated only after activate()
  // resolves, so commands/views/the gate are registered before the client
  // can invoke anything.
  try {
    await autoFillInstalls(context);
  } catch (e) {
    console.error('[mrvc] install auto-fill failed:', e);
  }
  continueActivate(context);
}

/** the gate and everything after it — split out so the auto-fill can run
 *  first without blocking the synchronous activate() contract */
function continueActivate(context: vscode.ExtensionContext): void {
  // the strings are captured at activation — a language change needs a
  // window reload; offer the restart instead of leaving a stale UI silently
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('mrvc.language')) return;
      void vscode.window
        .showInformationMessage(t('languageReload'), t('reloadWindow'))
        .then((pick) => pick === t('reloadWindow') && vscode.commands.executeCommand('workbench.action.reloadWindow'));
    })
  );

  // keep the mrvc.mrs3Active / mrvc.mrsIdeActive context keys in sync with
  // the ACTIVE installation: MRS3-only menu items (WCH Toolkit) hang off the
  // former; the MRS deep-check / MRS-IDE-build entries hang off the latter
  // (they need a real IDE, not a standalone toolchain). Registered here —
  // before the install gate — so it works whether or not the extension
  // started, and picks up later changes (the gate's adopt button, the
  // mrsVersion pin buttons).
  const syncActiveFlavor = (): void => {
    try {
      const inst = selectMrsInstall().install;
      void vscode.commands.executeCommand('setContext', 'mrvc.mrs3Active', inst?.flavor === 'mrs3');
      void vscode.commands.executeCommand('setContext', 'mrvc.mrsIdeActive', inst?.kind === 'ide');
      // the `…` menu's Windows GUI tool entries (LinkUtility/ISP/TouchKey/UI
      // Designer/HexBin/COMTransmit) hide unless the ACTIVE install actually
      // carries them on disk — Linux/macOS IDE layouts and pure-toolchain
      // roots ship none of them (0.3.7, disk-verified). One context key PER
      // tool (round1 P3.1): a single missing exe hides only its own entry,
      // never the working ones
      const available = mrsToolAvailability(inst);
      for (const key of Object.keys(MRS_TOOL_CONTEXT_KEYS) as Array<keyof typeof MRS_TOOL_CONTEXT_KEYS>) {
        void vscode.commands.executeCommand('setContext', MRS_TOOL_CONTEXT_KEYS[key], available[key]);
      }
    } catch {
      // malformed user settings must never crash extension activation (R17-P3-14)
    }
  };
  syncActiveFlavor();
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        !e.affectsConfiguration('mrvc.mrs2InstallPath') &&
        !e.affectsConfiguration('mrvc.mrs3InstallPath') &&
        !e.affectsConfiguration('mrvc.toolchainOnlyPath') &&
        !e.affectsConfiguration('mrvc.mrsVersion')
      ) {
        return;
      }
      syncActiveFlavor();
    })
  );

  // Startup gate: a configured AND valid MounRiver installation is a
  // precondition — without one the extension does not start (no tree, no
  // commands, no watchers). installGate reports the state itself and starts the
  // extension as soon as the settings are fixed, so no reload is needed.
  if (!installGate(context, () => startExtension(context))) return;
  startExtension(context);
}

/** everything the gate protects: project store, tree, commands, watchers */
function startExtension(context: vscode.ExtensionContext): void {
  const store = new ProjectStore(context);
  context.subscriptions.push(store);
  store.restoreState();

  // the opt-in language-mode associations (0.3.8, per folder): once MRVC is
  // enabled (this code only runs behind the install gate) and the folder
  // carries at least one MRS project, its settings.json gets the managed
  // associations — *.s/*.S → mrvc-qingke (all-or-nothing pair), *.lst →
  // mrvc-objdump-lst, *.map → mrvc-ld-map — UNLESS a glob already has a
  // value anywhere (user settings, workspace settings, an earlier write);
  // the user may re-point any of them at another mode and MRVC never
  // fights. Folders WITHOUT a project are left alone (review H2: a mixed
  // multi-root workspace must not get RISC-V associations on another repo's
  // assembly). Re-applied after discovery (projects known) and on every
  // store change; never surfaces as an exception.
  const applyAsmAssociationsSafe = (): void => {
    try {
      const r = applyAsmAssociations(store.all.map((p) => p.root));
      // a broken/locked settings.json would silently leave .s/.S unassociated
      // — surface it once per message (review round27 P3-1)
      if (r.unreadable.length) {
        reportIntellisenseError(t('asmAssocUnreadable', r.unreadable.join(', ')));
      }
    } catch {
      // a settings write must never take the extension host down
    }
  };
  applyAsmAssociationsSafe();
  context.subscriptions.push(store.onDidChange(applyAsmAssociationsSafe));
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(applyAsmAssociationsSafe));

  const tree = new ProjectTreeProvider(store, context.extensionUri);
  const treeView = vscode.window.createTreeView('mrvc.projectExplorer', { treeDataProvider: tree, dragAndDropController: undefined });
  context.subscriptions.push(treeView);

  // the Info view mirrors the effective configuration builds reuse (0.3.0-2):
  // refreshed by store changes (active project, project list) and by ANY
  // mrvc.* configuration change, so the view always matches the next build
  const info = new InfoTreeProvider(store);
  const infoView = vscode.window.createTreeView('mrvc.info', { treeDataProvider: info });
  context.subscriptions.push(infoView);
  context.subscriptions.push(store.onDidChange(() => info.refresh()));
  // the SDI Printf row reflects MRVC's own last write (no hardware read-back
  // exists); refresh the Info view as soon as a download pass changes it
  context.subscriptions.push(onSdiPrintfStatusChanged(() => info.refresh()));
  let intellisenseTimer: NodeJS.Timeout | undefined;
  const intellisenseCache = new IntellisenseCache();
  const failedIntellisenseRoots = new Set<string>();
  let lastIntellisenseGlobalError = false;
  const recordIntellisenseResult = (r: { failedProjectRoots?: string[]; error?: string }): void => {
    if (r.failedProjectRoots !== undefined) {
      failedIntellisenseRoots.clear();
      for (const k of r.failedProjectRoots) failedIntellisenseRoots.add(k);
      lastIntellisenseGlobalError = false;
    } else if (r.error) {
      // outer catch (e.g. transient EPERM on cc dir): preserve any known failed
      // project roots and flag global error so a later build can self-heal (P3-5)
      lastIntellisenseGlobalError = true;
    }
  };
  // generation tracking lives in IntellisensePassRunner: a pass superseded by
  // a newer refresh request never writes disk, and the manual Update
  // IntelliSense command waits for the successor's outcome through it
  // instead of returning without a message (2026-12-11 C-P3-2)
  const intellisensePasses = new IntellisensePassRunner(
    (isCancelled) => ensureIntellisenseConfigAsync(store, { cache: intellisenseCache, isCancelled }),
    (r) => {
      recordIntellisenseResult(r);
      reportIntellisenseError(r.error);
      refreshActiveContextAfterEnsure();
    }
  );
  const runIntellisensePass = (): Promise<IntellisenseResult> => intellisensePasses.run();
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('mrvc')) {
        // a custom-toolchain edit can change resolutions without any memo
        // key input changing — drop the per-project memos, refresh the view
        store.expireToolchainMemos();
        info.refresh();
        // toolchain / install changes alter compilerPath and -isystem paths —
        // clear the per-project IntelliSense cache and schedule a debounced
        // rebuild so cpptools stays in sync with builds (P3-6 / Batch 3)
        if (
          e.affectsConfiguration('mrvc.mrs2InstallPath') ||
          e.affectsConfiguration('mrvc.mrs3InstallPath') ||
          e.affectsConfiguration('mrvc.toolchainOnlyPath') ||
          e.affectsConfiguration('mrvc.mrsVersion') ||
          e.affectsConfiguration('mrvc.customToolchains') ||
          e.affectsConfiguration('mrvc.toolchain')
        ) {
          intellisenseCache.clear();
          scheduleIntellisenseRebuild(500);
        }
      }
    })
  );
  // the Info view's power-output row mirrors the session rail — a manual
  // switch from anywhere (QuickPick) must repaint it
  context.subscriptions.push(onPowerOutputRailChanged(() => info.refresh()));
  context.subscriptions.push(onWchLinkBindingChanged(() => info.refresh()));

  // lazy workspace init (0.2.8): opening a folder must NOT start MRVC —
  // no scan, no compile databases, no cpptools prompt — until the user
  // actually engages the extension. Memoized so every entry point (view
  // becoming visible, commands that need the store) shares one run; the
  // activation events in package.json match (onView/onCommand). A FAILED
  // run is NOT cached (round1 §7): the memo resets so the next user action
  // retries, and the error surfaces once via the report channel.
  let workspaceInit: Promise<void> | undefined;
  const ensureWorkspaceInit = (): Promise<void> => {
    if (!workspaceInit) {
      workspaceInit = (async () => {
        await store.discoverInWorkspace();
        // project roots are only known now — a fresh workspace has no
        // restored state, so the activation-time pass had nothing to gate on
        applyAsmAssociationsSafe();
        // time-sliced async build + per-project cache (Batch 3): keeps UI /
        // F12 responsive while scanning large EVT trees, and keeps _active.json
        // aligned with the restored active editor (P3-12)
        await runIntellisensePass();
        // the databases are only half of code navigation — make sure the
        // extension that consumes them is present and new enough
        maybePromptCppTools(context, store);
      })();
      workspaceInit.catch((e) => {
        workspaceInit = undefined; // allow the next user action to retry
        reportIntellisenseError(`workspace scan failed: ${e instanceof Error ? e.message : String(e)}`);
      });
    }
    return workspaceInit;
  };
  // the user clicking the MRVC icon in the activity bar (first time the
  // view becomes visible) is the explicit "start working" signal — plus a
  // visible-at-creation check (round1 §5): createTreeView may report the
  // restored layout's visible state before this listener exists, and
  // onDidChangeVisibility only fires on CHANGES
  context.subscriptions.push(
    treeView.onDidChangeVisibility((e) => {
      if (e.visible) void ensureWorkspaceInit();
    })
  );
  if (treeView.visible) void ensureWorkspaceInit();

  // Go-to-Definition on .s/.S (0.3.8): bridges cpptools workspace symbols +
  // .ld scripts / includes / local labels for mrvc-qingke. The provider
  // awaits a DISCOVERY-ONLY closure on the first F12 of an empty store —
  // the heavy IntelliSense chain stays behind the view-click memo and must
  // never block an F12.
  context.subscriptions.push(
    registerAsmNavigation(store, async () => {
      await store.discoverInWorkspace();
    })
  );

  // Dim inactive conditional-compilation branches in .s/.S (0.4.0): the
  // #if/#ifdef/#elif/#else chains are evaluated against the owning project's
  // assembler -D/-U plus in-file #defines and the branches that are
  // definitely NOT selected get a lowered-opacity decoration. Honours the
  // 0.2.8 lazy-init contract by NOT running a synchronous full-workspace
  // discovery when the store is empty (avoids multi-second SMB stalls on
  // opening a `.S` file — 2026-12-10 P3-10 / B-P3-1); once projects load,
  // store.onDidChange paints all open assembly editors automatically.
  context.subscriptions.push(registerAsmInactiveRegions(store));

  // IntelliSense context switch: selecting a (different) project in the tree
  // copies that project's compile_commands database over the active one —
  // cpptools re-parses with the project's own macros/includes (the MRS2
  // "one active project context" model). 500ms debounce; solution/group
  // nodes resolve to nothing and keep the current context.
  // the IntelliSense context currently loaded into _active.json. Tracked as
  // the full project identity EVEN when switchContext is a content no-op, so
  // the config-change handler below can refresh the slot after the project's
  // database was regenerated with new parameters.
  let ctxProject: { key: string; root: string; projectName: string } | undefined;
  let ctxTimer: NodeJS.Timeout | undefined;
  let editorCtxTimer: NodeJS.Timeout | undefined;
  // opening a source file ALSO switches the context to its owning project
  // (MRS2's resolveEditorChanged model) — so the file's macros/includes are
  // always the ones of the project being worked on. Shared files (e.g. EVT's
  // linked SRC/StdPeriphDriver/*.c) prefer the current context / active
  // project so F12-jumping into a shared driver never flips _active.json back
  // to store.all[0] and thrashes cpptools; genuine cross-project switches are
  // debounced (250ms) so fast tab cycling does not spam _active.json writes.
  // Events that do not resolve to any MRS project (e.g. README/Output panel)
  // leave any pending project switch intact (P3-7).
  const switchToFile = (fsPath: string | undefined): void => {
    if (!fsPath || !vscode.workspace.workspaceFolders?.length) return;
    const owners = store.all.map((p) => ({
      root: p.root,
      projectName: p.projectName,
      isOwner: (f: string) => {
        try {
          return !!p.logicPathOf(f);
        } catch {
          return false;
        }
      },
    }));
    const owner = resolveProjectForFile(owners, fsPath, ctxProject?.root ?? store.active?.root);
    if (!owner) return;
    if (editorCtxTimer) {
      clearTimeout(editorCtxTimer);
      editorCtxTimer = undefined;
    }
    // cancel any pending 500ms tree-selection timer so an older tree click
    // never overwrites this newer editor switch (2026-12-10 P3-7)
    if (ctxTimer) {
      clearTimeout(ctxTimer);
      ctxTimer = undefined;
    }
    const key = foldPathOnPlatform(owner.root);
    if (ctxProject?.key === key) return;
    const wsRoot = vscode.workspace.workspaceFolders[0].uri.fsPath;
    editorCtxTimer = setTimeout(() => {
      editorCtxTimer = undefined;
      ctxProject = { key, root: owner.root, projectName: owner.projectName };
      switchContext(wsRoot, owner.root, owner.projectName);
    }, 250);
  };
  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor((ed) => switchToFile(ed?.document.uri.fsPath)));
  treeView.onDidChangeSelection((e) => {
    if (ctxTimer) clearTimeout(ctxTimer);
    const selNow = e.selection[0] as unknown as { project?: { root?: string; projectName?: string } } | undefined;
    const projNow = selNow?.project;
    if (projNow?.root && projNow.projectName) {
      // clicking a project row ACTIVATES it immediately (0.3.0 user request;
      // 2026-12-10 recheck R-nit-3): decoupling setActive from the 500ms
      // IntelliSense context timer guarantees an editor switch within 500ms
      // only cancels the _active.json swap without dropping the activation.
      const keyNow = foldPathOnPlatform(projNow.root);
      const active = store.active;
      if (!active || foldPathOnPlatform(active.root) !== keyNow) {
        store.setActive(projNow as MrsProject);
      }
      // only cancel a pending editor context switch when the tree selection
      // actually targets a project row (solution/empty nodes keep the context)
      if (editorCtxTimer) {
        clearTimeout(editorCtxTimer);
        editorCtxTimer = undefined;
      }
    }
    ctxTimer = setTimeout(() => {
      ctxTimer = undefined;
      const sel = e.selection[0] as unknown as { project?: { root?: string; projectName?: string } } | undefined;
      const proj = sel?.project;
      if (!proj?.root || !proj.projectName) return;
      const key = foldPathOnPlatform(proj.root);
      if (ctxProject?.key === key) return;
      ctxProject = { key, root: proj.root, projectName: proj.projectName };
      switchContext(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '', proj.root, proj.projectName);
    }, 500);
  });

  // tree decorations: linked folders blue, output directories red
  const treeDecorations = new TreeDecorations();
  context.subscriptions.push(vscode.window.registerFileDecorationProvider(treeDecorations));
  const updateTreeDecorations = () => {
    // one feed = at most ONE full-decoration invalidation: the four setters
    // latch inside the batch and endBatch() fires once (and only when some
    // content actually changed — identical feeds fire nothing, which is what
    // kept every project's file icons flickering on activation/expansion)
    treeDecorations.beginBatch();
    try {
      treeDecorations.setLinks(
        store.all.flatMap((p) => p.projectFile.linkedResources.filter((l) => l.type === 2).map((l) => l.location))
      );
      // every configuration's output directory — not just the active one:
      // a dual-config project builds obj1/ AND obj/, and both must read as
      // build output dirs in the tree (user report 2026-11-20)
      treeDecorations.setOutputs(store.all.flatMap((p) => p.outputDirs));
      treeDecorations.setExcludedByProject(new Map(store.all.map((p) => [ProjectStore.key(p.root), excludedResourcePaths(p)] as const)));
      // file flags (MRS2-compatible .mrs/preferredColor.json)
      const flagMap = new Map<string, string>();
      for (const p of store.all) {
        for (const m of listMarks(p.root, p.cproject.linkedFolders)) flagMap.set(ProjectStore.key(m.absFile), m.color);
      }
      treeDecorations.setFlags(flagMap);
    } finally {
      treeDecorations.endBatch();
    }
  };
  store.onDidChange(updateTreeDecorations);
  updateTreeDecorations();
  // flags can also be edited OUTSIDE MRVC (MRS2 writes the same
  // .mrs/preferredColor.json): watch each project's copy so decorations
  // refresh without waiting for an unrelated store change
  const flagWatcher = vscode.workspace.createFileSystemWatcher('**/.mrs/preferredColor.json');
  flagWatcher.onDidChange(updateTreeDecorations);
  flagWatcher.onDidCreate(updateTreeDecorations);
  flagWatcher.onDidDelete(updateTreeDecorations);
  context.subscriptions.push(flagWatcher);

  const build = new BuildManager(store);
  const configView = new ConfigView(store, context, build);
  context.subscriptions.push(configView); // dispose panels + store listener on deactivation

  // ---- global UI context keys (menu/keybinding gating) ----
  const statusBar = new MrvcStatusBar(store);
  let statusBarDirTimer: NodeJS.Timeout | undefined;
  context.subscriptions.push(
    statusBar,
    store.onDidChange(() => statusBar.refresh()),
    store.onTreeDirsChanged(() => {
      // R17-P3-9: external / MCP / Delete Output file removals trigger
      // onTreeDirsChanged — refresh status bar (debounced 250ms) so stale
      // FLASH/RAM items disappear automatically.
      if (statusBarDirTimer) clearTimeout(statusBarDirTimer);
      statusBarDirTimer = setTimeout(() => {
        statusBarDirTimer = undefined;
        statusBar.refresh();
      }, 250);
    }),
    {
      dispose: () => {
        if (statusBarDirTimer) {
          clearTimeout(statusBarDirTimer);
          statusBarDirTimer = undefined;
        }
      },
    },
    onWchLinkBindingChanged(() => statusBar.refresh()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration('mrvc.statusBar') ||
        e.affectsConfiguration('mrvc.wchlink') ||
        e.affectsConfiguration('mrvc.mrs2InstallPath') ||
        e.affectsConfiguration('mrvc.mrs3InstallPath') ||
        e.affectsConfiguration('mrvc.toolchainOnlyPath') ||
        e.affectsConfiguration('mrvc.mrsVersion')
      ) {
        statusBar.refresh();
      }
    })
  );
  const refreshContext = () => {
    vscode.commands.executeCommand('setContext', 'mrvc.hasActiveProject', !!store.active);
    vscode.commands.executeCommand('setContext', 'mrvc.hasProjects', store.all.length > 0);
  };
  store.onDidChange(refreshContext);
  refreshContext();

  // IntelliSense config: rebuild (hash-gated, so no-op when nothing
  // config-related changed) whenever the project set, project config,
  // toolchain settings, or compilable source set changes — NOT on pure
  // active-project selection switches (setActive only swaps _active.json).
  function refreshActiveContextAfterEnsure(): void {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return;
    const ctx = ctxProject;
    if (ctx) {
      const still = store.all.find((p) => foldPathOnPlatform(p.root) === ctx.key);
      if (still) {
        switchContext(folder.uri.fsPath, still.root, still.projectName);
        return;
      }
      ctxProject = undefined;
    }
    // when ctxProject is not yet set (e.g. cold restart with an open editor or
    // before any tree/tab switch), resolve the active editor's owner (fallback
    // to store.active) so _active.json picks up new toolchain/define parameters
    // immediately (2026-12-10 P3-6)
    const activePath = vscode.window.activeTextEditor?.document.uri.fsPath;
    if (activePath) {
      const owners = store.all.map((p) => ({
        root: p.root,
        projectName: p.projectName,
        isOwner: (f: string) => {
          try {
            return !!p.logicPathOf(f);
          } catch {
            return false;
          }
        },
      }));
      const owner = resolveProjectForFile(owners, activePath, store.active?.root);
      if (owner) {
        switchContext(folder.uri.fsPath, owner.root, owner.projectName);
        return;
      }
    }
    if (store.active) {
      switchContext(folder.uri.fsPath, store.active.root, store.active.projectName);
    }
  }
  function scheduleIntellisenseRebuild(delay = 1000): void {
    if (intellisenseTimer) clearTimeout(intellisenseTimer);
    // cancel any in-flight time-sliced pass immediately so it never writes
    // stale results after this newer invalidation arrived
    intellisensePasses.invalidate();
    intellisenseTimer = setTimeout(() => {
      intellisenseTimer = undefined;
      void runIntellisensePass();
    }, delay);
  }
  context.subscriptions.push(
    store.onDidChangeProjects((ev) => {
      if (!ev || ev.all || !ev.roots?.length) intellisenseCache.clear();
      else intellisenseCache.invalidate(ev.roots);
      scheduleIntellisenseRebuild(1000);
    }),
    {
      dispose: () => {
        // a manual update still waiting for a successor pass resolves cancelled
        intellisensePasses.dispose();
        intellisenseCache.clear();
        if (ctxTimer) clearTimeout(ctxTimer);
        if (editorCtxTimer) clearTimeout(editorCtxTimer);
        if (intellisenseTimer) clearTimeout(intellisenseTimer);
      },
    }
  );

  // a solution workspace (generated when a .wvsln was opened) reloads its
  // solution on activation — the persisted "explicitly opened this solution"
  // state; plain folder windows never have this setting
  const slnSetting = vscode.workspace.getConfiguration('mrvc').get<string>('solution');
  if (slnSetting) {
    let isFile = false;
    try {
      isFile = fs.statSync(slnSetting).isFile();
    } catch {
      isFile = false;
    }
    if (isFile) {
      try {
        const loaded = store.addSolution(slnSetting);
        if (!loaded) {
          // addSolution returns null when its existsSync probe finds the file
          // gone/unreadable (EACCES/EBUSY are swallowed) — the stat above can
          // lose that race. Do not fall into folder mode silently: run the
          // stale-path recovery, which either adopts a sibling solution or
          // reports why nothing could be loaded (round16 P3 #58).
          void recoverSolutionPath(store, slnSetting);
        }
      } catch (e) {
        void vscode.window.showWarningMessage(t('solutionLoadFailed', slnSetting, e instanceof Error ? e.message : String(e)));
      }
    } else if (fs.existsSync(slnSetting)) {
      void vscode.window.showWarningMessage(t('solutionLoadFailed', slnSetting, 'path is not a file'));
    } else {
      // stale path (renamed/moved solution, or a tree copied to another
      // machine): repair from a sibling *.wvsln instead of silently opening
      // the window as a plain folder
      void recoverSolutionPath(store, slnSetting);
    }
  }

  // ---- commands ----
  // Every command AWAITS the lazy workspace init before running (round1 §3):
  // the command palette can invoke mrvc.* the moment the extension activates
  // — without the scan, Build/Flash/Properties would report "No MRS project
  // loaded" on a perfectly good folder. Only commands that never touch the
  // project store are exempted (NO_SCAN list: pure tool/settings/file
  // operations — launching them must not trigger a full workspace scan).
  const NO_SCAN = new Set([
    'mrvc.openFolder', // opens ANOTHER window; scanning here would be premature
    'mrvc.openProject', // opens a picker that leads to another window
    'mrvc.clearIntelliSenseCache',
    'mrvc.flashUtility', // WCH-LinkUtility GUI
    'mrvc.ispTool',
    'mrvc.touchkeyTool',
    'mrvc.uiDesigner',
    'mrvc.hexBinTool',
    'mrvc.comTransmit',
    'mrvc.wchToolKit',
    'mrvc.sdiPrintMonitor', // pure serial-port surface; no project store touch
    'mrvc.sdiPrintStop',
    'mrvc.openSettings',
    'mrvc.exportMcp', // copies the bundled server to a folder — no project store touch
    'mrvc.resetInstallGuidance',
    // syncSettings/batchMacros are NOT exempt (round2 §1.1): their pages
    // render from store.all — invoked on an empty store they would show
    // empty UIs, so they join the scan-first set
    'mrvc.collapseAll',
    'mrvc.refreshTreeDecorations',
    // file-node operations act on the TreeItem's own paths, not the store
    'mrvc.file.copy',
    'mrvc.file.paste',
    'mrvc.file.newFile',
    'mrvc.file.newFolder',
    'mrvc.file.copyPath',
    'mrvc.file.copyRelPath',
    'mrvc.file.copyName',
    'mrvc.file.reveal',
    'mrvc.file.rename',
    'mrvc.file.delete',
  ]);
  const reg = (id: string, fn: (...a: never[]) => unknown) => {
    const impl = NO_SCAN.has(id)
      ? fn
      : async (...a: never[]) => {
          await ensureWorkspaceInit();
          return fn(...a);
        };
    context.subscriptions.push(vscode.commands.registerCommand(id, impl as (...a: unknown[]) => unknown));
  };

  reg('mrvc.openProject', () => store.openProject());
  reg('mrvc.openFolder', () => store.openFolder());
  reg('mrvc.quickSwitchConfig', () =>
    quickSwitchConfigCmd(
      store,
      (p) => {
        intellisenseCache.invalidate([p.root]);
        scheduleIntellisenseRebuild(500);
      },
      (p) => {
        // R16-P3-18 / R17-P3-12: cancel pending tree/editor context timers before
        // switching so an older debounced timer cannot revert this explicit switch.
        if (ctxTimer) {
          clearTimeout(ctxTimer);
          ctxTimer = undefined;
        }
        if (editorCtxTimer) {
          clearTimeout(editorCtxTimer);
          editorCtxTimer = undefined;
        }
        const key = foldPathOnPlatform(p.root);
        if (ctxProject?.key !== key) {
          ctxProject = { key, root: p.root, projectName: p.projectName };
          switchContext(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '', p.root, p.projectName);
        }
      }
    )
  );
  reg('mrvc.showMemoryUsage', () => {
    // R17-P3-9: sync status-bar visibility before reading so a deleted ELF hides
    // the stale indicator immediately even if the user clicks it directly.
    statusBar.refresh();
    const rep = statusBar.getActiveMemoryReport();
    if (!rep) {
      vscode.window.showInformationMessage(t('memoryUsageNoReport'));
      return;
    }
    vscode.window.showInformationMessage(`${rep.projectName} [${rep.configName}] — ${formatMemorySummary(rep)}`);
  });
  reg('mrvc.clearIntelliSenseCache', () => void clearIntelliSenseCacheCommand());
  // the Flag commands refresh decorations through this (fileOps cannot
  // reach the decoration provider instance directly)
  reg('mrvc.refreshTreeDecorations', () => updateTreeDecorations());
  reg('mrvc.build', (item?: { project?: unknown }) => build.run('build', (item as { project?: MrsProject })?.project));
  // compile ONE source file (0.3.4, the MRS 编译单个文件 counterpart): the
  // file tree node carries both the project and the file path
  reg('mrvc.compileFile', (item?: unknown) => build.compileFile(item as { project?: MrsProject; fsPath?: string } | undefined));
  reg('mrvc.buildAndDownload', (item?: { project?: unknown }) =>
    build.buildAndDownload((item as { project?: MrsProject })?.project)
  );
  reg('mrvc.buildAll', () => build.buildAll());
  reg('mrvc.rebuildAll', () => build.rebuildAll());
  reg('mrvc.deleteOutputKeepImages', () => build.deleteOutputFiles());
  reg('mrvc.deleteOutputDirs', () => build.deleteOutputDirs());
  reg('mrvc.deleteAllConfigsOutputKeepImages', () => build.deleteAllConfigOutputFiles());
  reg('mrvc.deleteAllConfigsOutputDirs', () => build.deleteAllConfigOutputDirs());
  reg('mrvc.buildSolution', (item?: { solution?: unknown }) => {
    const sol = (item as { solution?: MrsSolution })?.solution;
    if (sol) void build.buildSolution(sol);
  });
  reg('mrvc.cleanSolution', (item?: { solution?: unknown }) => {
    const sol = (item as { solution?: MrsSolution })?.solution;
    if (sol) void build.cleanSolution(sol);
  });
  reg('mrvc.addProjectToSolution', (item?: unknown) => addProjectToSolutionCmd(store, item));
  reg('mrvc.addProjectsByBatch', (item?: unknown) => addProjectsByBatchCmd(store, item));
  reg('mrvc.setBuildOrder', (item?: unknown) => setBuildOrderCmd(store, item));
  reg('mrvc.modifySolutionToolchain', (item?: unknown) => modifySolutionToolchainCmd(store, item));
  reg('mrvc.closeSolution', (item?: unknown) => closeSolutionCmd(store, item));
  reg('mrvc.generateCMakeList', (item?: { project?: unknown }) => generateCMakeListCmd(store, item));
  reg('mrvc.exportAsCMake', (item?: { project?: unknown }) => exportAsCMakeCmd(store, item));
  reg('mrvc.generateDebugConfig', (item?: { project?: unknown }) =>
    generateDebugConfigCmd(store, item as { project?: MrsProject } | undefined)
  );
  // MRS2 showFullBuildOutput: open the recorded full make output of the
  // active project (written by the build wrapper's PowerShell tee script)
  reg('mrvc.createProject', () => createProjectCmd(store));
  reg('mrvc.createStaticLib', () => createStaticLibCmd(store));
  reg('mrvc.showStackUsage', (item?: unknown) => showStackUsageCmd(store, item));
  reg('mrvc.showCallAnalysis', (item?: unknown) => showCallAnalysisCmd(store, item));
  reg('mrvc.showFullBuildOutput', async (item?: { project?: unknown }) => {
    const project = (item as { project?: MrsProject } | undefined)?.project ?? store.active;
    if (!project) {
      vscode.window.showErrorMessage(t('noActiveProject'));
      return;
    }
    const record = buildRecordFile(project.root);
    if (!fs.existsSync(record)) {
      vscode.window.showInformationMessage(t('noBuildRecord', project.projectName));
      return;
    }
    await vscode.window.showTextDocument(vscode.Uri.file(record), { preview: true });
  });
  reg('mrvc.cleanAll', () => build.cleanAll());
  // collapse every project/folder row via the tree view's built-in command
  reg('mrvc.collapseAll', () =>
    vscode.commands.executeCommand('workbench.actions.treeView.mrvc.projectExplorer.collapseAll')
  );
  reg('mrvc.rebuild', (item?: { project?: unknown }) => build.run('rebuild', (item as { project?: MrsProject })?.project));
  reg('mrvc.rebuildAllConfigs', (item?: { project?: unknown }) =>
    void build.rebuildAllConfigs(item as { project?: MrsProject } | undefined)
  );
  reg('mrvc.cleanAllConfigs', (item?: { project?: unknown }) =>
    void build.cleanAllConfigs(item as { project?: MrsProject } | undefined)
  );
  reg('mrvc.clean', (item?: { project?: unknown }) => build.run('clean', (item as { project?: MrsProject })?.project));
  reg('mrvc.flashUtility', () => openLinkUtility());
  reg('mrvc.flash', (item?: { project?: unknown }) => flashProject(store, (item as { project?: MrsProject })?.project));
  reg('mrvc.configure', (item?: { project?: unknown; page?: string }) =>
    configView.show((item as { project?: MrsProject } | undefined)?.project, typeof item?.page === 'string' ? item.page : undefined)
  );
  reg('mrvc.addLinkedFolder', (item?: { project?: unknown }) => addLinkedFolderCmd(store, (item as { project?: MrsProject })?.project));
  reg('mrvc.removeLinkedFolder', (item?: unknown) => removeLinkedFolderCmd(store, item as { linkedName?: string; project?: MrsProject } | undefined));
  reg('mrvc.changeLinkedFolder', (item?: unknown) => changeLinkedFolderPathCmd(store, item as { linkedName?: string; project?: MrsProject } | undefined));
  reg('mrvc.openMrsTerminal', () => openMrsTerminal(store));
  reg('mrvc.revealProducts', () => revealProducts(store));
  reg('mrvc.updateIntellisense', async () => {
    if (intellisenseTimer) {
      clearTimeout(intellisenseTimer);
      intellisenseTimer = undefined;
    }
    // manual Update IntelliSense always forces a fresh full scan; when this
    // pass is superseded by a newer invalidation (its debounced rebuild is
    // already scheduled or running) the runner hands back THAT pass's outcome
    // — returning on `cancelled` left the command without any message (C-P3-2)
    intellisenseCache.clear();
    const r = await intellisensePasses.run(true);
    if (r.cancelled) return;
    if (r.error) {
      vscode.window.showErrorMessage(t('intellisenseFail', r.error ?? ''));
    } else {
      vscode.window.showInformationMessage(t('intellisenseOk', r.entries, r.projects));
    }
  });
  reg('mrvc.resetInstallGuidance', () => {
    context.globalState.update('mrvc.cpptoolsDontAsk', false);
    vscode.window.showInformationMessage(t('guidanceReset'));
    // re-evaluate right away — "re-enabled" should feel like it did something
    maybePromptCppTools(context, store);
  });
  reg('mrvc.refreshTree', async () => {
    // refresh = full re-scan of the workspace folders: projects renamed or
    // deleted outside MRVC are dropped, new/renamed ones are discovered
    await store.refreshWorkspace();
  });

  // generate a .wvsln grouping every discovered project (writes next to the
  // workspace root; members stay in BuildOrder-less file order)
  const syncPage = new SyncPage(store);
  reg('mrvc.syncSettings', () => syncPage.open());
  // dedicated batch macro-editing page (independent of the Sync Setting page)
  const macroBatchPage = new MacroBatchPage(store);
  reg('mrvc.batchMacros', () => macroBatchPage.open());
  // open the Settings UI filtered to this extension's contributions
  // (@ext:<publisher>.<name> — dynamic so a publisher change stays correct)
  reg('mrvc.openSettings', () => vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${context.extension.id}`));
  // copy the bundled MCP server to a user-chosen folder: VS Code installs
  // every extension version in its own directory, so a client config that
  // points into the installation breaks on the next upgrade
  reg('mrvc.exportMcp', () => exportMcpServerCmd(context));
  reg('mrvc.ispTool', () => ispToolCmd());
  reg('mrvc.touchkeyTool', () => touchkeyToolCmd());
  reg('mrvc.uiDesigner', () => uiDesignerCmd());
  reg('mrvc.hexBinTool', () => hexBinToolCmd());
  reg('mrvc.comTransmit', () => comTransmitCmd());
  // MRS3-only tool: the menu item is gated on mrvc.mrs3Active (kept in sync with
  // the active installation below)
  reg('mrvc.wchToolKit', () => wchToolKitCmd());
  // SDI PRINT monitor: pure serial-port surface (no project store), wired up
  // with its terminal-close tracking
  initSdiMonitor(context);
  reg('mrvc.sdiPrintMonitor', () => sdiPrintMonitorCmd(store));
  reg('mrvc.sdiPrintStop', () => sdiPrintStopCmd());
  // open the project folder in the currently effective MRS IDE (project
  // context menu; launcher resolved per install flavor, folder path arg only)
  reg('mrvc.openWithMrs', (item?: unknown) => openWithMrsCmd(store, item as never));
  // MRS deep project check (0.3.1): the real MRS silent build decides whether
  // the project is legal on the MRS side (single project + all projects)
  reg('mrvc.mrsValidate', (item?: unknown) => void mrsValidateCmd(store, item as { project?: unknown }));
  reg('mrvc.mrsValidateAll', () => void mrsValidateAllCmd(store));
  // Build / Rebuild / Clean through the real MRS IDE (silent mode, task
  // terminal) — an independent path alongside the MRVC make pipeline
  reg('mrvc.buildWithMrs', (item?: unknown) => void buildWithMrsCmd(store, 'build', item as { project?: unknown }));
  reg('mrvc.rebuildWithMrs', (item?: unknown) => void buildWithMrsCmd(store, 'rebuild', item as { project?: unknown }));
  reg('mrvc.cleanWithMrs', (item?: unknown) => void buildWithMrsCmd(store, 'clean', item as { project?: unknown }));
  // power-off reset (掉电复位): WCH-Link rail power cycle via two short
  // OpenOCD sessions — project context menu + command palette
  reg('mrvc.powerOffReset', (item?: unknown) => void powerOffResetCmd(store, item as { project?: unknown }));
  // flash power-output rail switch (session state, core/powerState): every
  // window opens at 3.3 V; this QuickPick is the ONLY way to raise it to
  // 5 V; closing the window restores 3.3 V — Info row click + palette.
  // Refused while a download / power pass is in flight: that operation's
  // voltage was fixed when it started, so a switch now could only change
  // what the Info row shows without touching the running task (round50 P3)
  reg('mrvc.powerOutputRail', async () => {
    if (linkOpActive()) {
      void vscode.window.showInformationMessage(t('powerRailBusy'));
      return;
    }
    const current = powerOutputRail();
    const pick = await vscode.window.showQuickPick(
      [
        { rail: '3v3' as const, label: t('powerRailPick3v3'), description: current === '3v3' ? t('powerRailCurrent') : '' },
        { rail: '5v' as const, label: t('powerRailPick5v'), description: current === '5v' ? t('powerRailCurrent') : '' },
      ],
      { title: t('powerRailPickTitle'), placeHolder: t('powerRailPickPlaceholder') }
    );
    if (pick) notePowerOutputRail(pick.rail);
  });
  reg('mrvc.selectWchLink', (item?: unknown) => void selectWchLinkCmd(store, item as { project?: unknown }));
  reg('mrvc.downloadAllWchLinks', (item?: unknown) => void flashAllWchLinksCmd(store, (item as { project?: MrsProject } | undefined)?.project));
  // audit & repair project configuration (enumerated-value damage, address
  // format, …): modal findings list, explicit confirm before any write
  reg('mrvc.auditProject', (item?: unknown) => void auditRepairCmd(store, item as { project?: unknown }));
  reg('mrvc.generateSolution', async () => {
    const all = store.all;
    if (!all.length) {
      vscode.window.showErrorMessage(t('noProjectsLoaded'));
      return;
    }
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      vscode.window.showErrorMessage(t('openFolderFirst'));

      return;
    }
    const name = await vscode.window.showInputBox({
      prompt: t('solutionSaveAs', folder.uri.fsPath),
      value: path.basename(folder.uri.fsPath),
      placeHolder: t('solutionFileName'),
      validateInput: (v) => (!v || /[\\/:*?"<>|]/.test(v) ? t('invalidFileName') : undefined),
    });
    if (!name) return;
    const base = name.toLowerCase().endsWith('.wvsln') ? name : `${name}.wvsln`;
    const file = path.join(folder.uri.fsPath, base);
    if (fs.existsSync(file)) {
      const pick = await vscode.window.showWarningMessage(t('overwriteConfirm', base), { modal: true }, t('overwrite'));
      if (pick !== t('overwrite')) return;
    }
    try {
      writeSolution(file, all.map((p) => p.root));
    } catch (e) {
      vscode.window.showErrorMessage(t('solutionWriteFailed', msg(e)));
      return;
    }
    store.removeSolution(file); // overwrite: drop the stale loaded instance
    store.addSolution(file);
    vscode.window.showInformationMessage(t('solutionCreated', base, all.length));
  });

  // file management (tree context menu)
  reg('mrvc.file.copy', (item?: unknown) => copyNode(item as never));
  reg('mrvc.file.paste', (item?: unknown) => pasteNode(store, item as never));
  reg('mrvc.file.newFile', (item?: unknown) => newFile(item as never));
  reg('mrvc.file.newFolder', (item?: unknown) => newFolder(item as never));
  reg('mrvc.file.copyPath', (item?: unknown) => copyAbsolutePath(item as never));
  reg('mrvc.file.copyRelPath', (item?: unknown) => copyProjectRelativePath(item as never));
  reg('mrvc.file.copyName', (item?: unknown) => copyFileName(item as never));
  reg('mrvc.file.reveal', (item?: unknown) => revealInExplorer(item as never));
  reg('mrvc.file.rename', (item?: unknown) => renameNode(item as never));
  reg('mrvc.file.delete', (item?: unknown) => deleteNode(item as never));
  // scoped text search (0.3.3): open the workbench Search view with "files
  // to include" pre-set to the project root / folder path. No query and no
  // triggerSearch are passed — the user types into the focused query box, so
  // an empty query never sweeps the scope.
  reg('mrvc.searchInProject', (item?: unknown) => {
    // a project spans its root AND its linked folders (EVT trees keep
    // HAL/LIB/StdPeriphDriver-style trees outside the project directory as
    // links) — the scope is the root plus every linked folder's resolved
    // physical directory (deduped, links inside the root dropped)
    const proj = (item as { project?: MrsProject } | undefined)?.project ?? store.active;
    if (!proj) {
      vscode.window.showErrorMessage(t('noActiveProject'));
      return;
    }
    searchInScope(projectSearchScope(proj.root, proj.cproject.linkedFolders.values()));
  });
  reg('mrvc.searchInFolder', (item?: unknown) => {
    // command-palette / keybinding calls carry no tree item — fall back to
    // the active project's root; with NOTHING to scope to the command must
    // say so instead of dying silently (round55 P3)
    const root = searchRootFrom(item as SearchItem | undefined, store.active?.root);
    if (!root) {
      vscode.window.showErrorMessage(t('noActiveProject'));
      return;
    }
    searchInScope([root]);
  });
  reg('mrvc.searchInAllProjects', () => {
    // tree title-bar menu (0.3.6): one search pre-scoped to EVERY loaded
    // project — each spans its root plus its linked folders; the flattened
    // list drops entries already covered by an earlier one (nested project
    // roots, two links to the same directory)
    const all = store.all;
    if (!all.length) {
      vscode.window.showErrorMessage(t('noProjectsLoaded'));
      return;
    }
    searchInScope(allProjectsScope(all.map((p) => ({ root: p.root, linkedDirs: p.cproject.linkedFolders.values() }))));
  });
  // preprocessor consistency (0.3.3): manual check from the project tree —
  // the same detection the properties page runs after Apply, but an
  // all-clear is reported
  reg('mrvc.checkPreprocessor', (item?: unknown) => {
    const project = (item as { project?: MrsProject } | undefined)?.project ?? store.active;
    if (!project) {
      vscode.window.showErrorMessage(t('noActiveProject'));
      return;
    }
    void ppCheckCommand(store, project);
  });
  reg('mrvc.restoreRemoved', (item?: unknown) => restoreRemovedCmd(store, item));
  reg('mrvc.flagFile', (item?: unknown) => flagFileCmd(store, item));
  reg('mrvc.clearFlag', (item?: unknown) => clearFlagCmd(store, item));
  reg('mrvc.renameProject', (item?: unknown) => renameProjectCmd(store, item as never));
  reg('mrvc.syncProjectName', (item?: unknown) => syncProjectNameFromFolder(store, item as never));
  // C/C++ toggle = the CDT cxx nature in .project (MRS2 types projects by
  // exactly this key) PLUS, when switching to C++, the .cproject option
  // mirror — a C project has almost no cpp.* options, so a nature-only toggle
  // would build C++ without include paths or the linker script
  reg('mrvc.switchProjectType', (item?: { project?: unknown }) => {
    const project = (item as { project?: MrsProject })?.project ?? store.active;
    if (!project) {
      vscode.window.showErrorMessage(t('noActiveProject'));
      return;
    }
    try {
      setProjectCpp(project.root, !project.cproject.isCpp);
    } catch (e) {
      vscode.window.showErrorMessage(t('switchTypeFailed', e instanceof Error ? e.message : String(e)));
      return;
    }
    store.reloadProject(project);
  });

  // exclude/include from build (CDT sourceEntries excluding)
  reg('mrvc.excludeFromBuild', (item?: unknown) => excludeFromBuild(store, item as never));
  reg('mrvc.includeFromBuild', (item?: unknown) => includeFromBuild(store, item as never));

  // ---- C/C++ IntelliSense (cpptools) cache maintenance ----
  async function clearIntelliSenseCacheCommand(): Promise<void> {
    // the user's C_Cpp.intelliSenseCachePath (if set) wins, then the built-in
    // default — an old default can still hold gigabytes after a custom path
    // was configured, so both are offered. Runtime-typed (round28 §3.1):
    // get<T> is compile-time only, a hand-edited non-string value must not
    // reach the resolver (its .trim() would throw inside the command)
    const rawConfigured = vscode.workspace.getConfiguration('C_Cpp').get<unknown>('intelliSenseCachePath', '');
    const configured = typeof rawConfigured === 'string' ? rawConfigured : '';
    // a hand-edited non-string value (number, boolean, object…) is dropped
    // below — say so instead of silently falling back to the default path,
    // which would let the user believe their custom cache was cleaned
    // (round29 §3.1); explicit null counts as "unset", like VS Code's own UI
    if (rawConfigured !== '' && rawConfigured != null && typeof rawConfigured !== 'string') {
      void vscode.window.showWarningMessage(
        t('cacheClearMalformedPath', Array.isArray(rawConfigured) ? 'array' : typeof rawConfigured)
      );
    }
    const forbidden = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    // the safety guard runs HERE, before any size walk or dialog: an unsafe
    // candidate (home ancestor, inside a workspace) is excluded up front
    // instead of being scanned and only refused at deletion time (round23 §5.3)
    const existing = cppCacheCandidates(configured || undefined).filter((c) => fs.existsSync(c.path));
    const safe = existing.filter((c) => isSafeCachePath(c.path, forbidden, c.requireCacheShape));
    const guarded = existing.filter((c) => !safe.includes(c));
    if (!safe.length) {
      if (guarded.length) {
        // every candidate was refused by the safety guard — say WHY instead
        // of a misleading "no cache found" (round25 §5.2)
        vscode.window.showWarningMessage(t('cacheClearAllGuarded', guarded.map((c) => c.path).join('\n')));
      } else {
        vscode.window.showInformationMessage(t('cacheClearNone'));
      }
      return;
    }
    const sized = safe.map((c) => ({ ...c, bytes: dirSizeBytes(c.path) }));
    const total = sized.reduce((s, x) => s + x.bytes, 0);
    const okBtn = t('cacheClearConfirm');
    // a partial guard refusal is stated IN the confirmation: the user must
    // see that some discovered caches will NOT be touched (round26 §4.4)
    const guardedNote = guarded.length ? '\n' + t('cacheClearGuardedNote', guarded.map((c) => c.path).join('\n')) : '';
    const pick = await vscode.window.showWarningMessage(
      t('cacheClearConfirmDetail', sized.map((s) => `${s.path} (${(s.bytes / 1048576).toFixed(1)} MB, ${s.source})`).join('\n'), (total / 1048576).toFixed(1)) + guardedNote,
      { modal: true },
      okBtn
    );
    if (pick !== okBtn) return;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('cacheClearProgress') }, async () => {
      const r = clearCppIntelliSenseCache(sized, forbidden);
      if (!r.failed.length) {
        vscode.window.showInformationMessage(t('cacheClearDone', (r.cleared.reduce((s, x) => s + x.bytes, 0) / 1048576).toFixed(1)));
        return;
      }
      // "Reload Window" is offered ONLY for lock-type failures: a running
      // cpptools holding a PCH open is the one case the extension-host
      // restart actually finishes the cleanup. TOCTOU content loss, guard
      // refusals and plain permission errors get their reason shown without
      // a reload button — reloading would fix none of them (round26 §4.3 /
      // round29 §3.2; the kind comes from the core classifier)
      const detail = r.failed.map((f) => `${f.path}: ${f.error}`).join('\n');
      const reload = t('reloadWindow');
      const locked = r.failed.some((f) => f.kind === 'locked');
      void vscode.window
        .showWarningMessage(t('cacheClearPartial', detail), ...(locked ? [reload] : []))
        .then((p) => {
          if (p === reload) void vscode.commands.executeCommand('workbench.action.reloadWindow');
        });
    });
  }


  // while one of OUR build/clean/flash tasks runs, suspend the watcher-driven
  // tree refreshes: make's obj/ write storm would otherwise re-render the
  // tree every debounce window and blink the linked-folder decorations
  // white↔blue for the whole build. After the LAST task ends, only the
  // products nodes of the touched roots re-read their children — never a
  // whole-tree fire (the async decoration pass repaints linked folders
  // white→blue on a full rebuild; user report 2026-11-13).
  const activeTreeTasks = new Set<vscode.TaskExecution>();
  const dirtyRoots = new Set<string>();
  const isTreeHeavyTask = (type: string): boolean =>
    type === 'mrvc-build' || type === 'mrvc-build-all' || type === 'mrvc-clean' || type === 'mrvc-clean-all' || type === 'mrvc-flash' || type === 'mrvc-compile-file';
  const finishTreeHeavyTask = (execution: vscode.TaskExecution, root?: string): void => {
    if (!activeTreeTasks.delete(execution)) return;
    if (root) dirtyRoots.add(root);
    if (activeTreeTasks.size === 0) {
      store.resumeTreeRefresh();
      if (!store.isTreeRefreshSuspended()) {
        for (const r of dirtyRoots) {
          const p = store.all.find((x) => ProjectStore.key(x.root) === ProjectStore.key(r));
          if (p) store.noteTreeDirs(p.buildDir);
        }
      }
      dirtyRoots.clear();
    }
  };
  context.subscriptions.push(
    vscode.tasks.onDidStartTaskProcess((e) => {
      if (!isTreeHeavyTask(e.execution.task.definition.type)) return;
      const wasEmpty = activeTreeTasks.size === 0;
      activeTreeTasks.add(e.execution);
      if (wasEmpty) {
        dirtyRoots.clear();
        store.suspendTreeRefresh();
      }
    })
  );
  if (typeof vscode.tasks.onDidEndTask === 'function') {
    context.subscriptions.push(
      vscode.tasks.onDidEndTask((e) => {
        const def = e.execution.task.definition as { type?: string; root?: string };
        if (!isTreeHeavyTask(def.type ?? '')) return;
        // R9-P3-2: fallback when a task terminates without emitting
        // onDidEndTaskProcess (e.g. terminal closed / ConPTY drop); Set.delete
        // keeps normal process-end + task-end pairs idempotent.
        setTimeout(() => finishTreeHeavyTask(e.execution, def.root), 50);
      })
    );
  }
  // R22-nit-20: monotonic per-(projectRoot, configName) sequence counter so an
  // older async `measureBuildMemoryUsageAsync` cannot overwrite a newer build's
  // (or a subsequent Clean's) status-bar memory report under lock contention.
  const memoryReportSeq = new Map<string, number>();
  const bumpMemoryReportSeq = (projRoot: string, configName?: string): number => {
    const rootKey = foldPathOnPlatform(path.resolve(projRoot));
    if (!configName) {
      let next = 1;
      for (const [k, v] of memoryReportSeq) {
        if (k.startsWith(rootKey + '\0')) {
          memoryReportSeq.set(k, v + 1);
          if (v + 1 > next) next = v + 1;
        }
      }
      const wildKey = `${rootKey}\0`;
      const prevWild = memoryReportSeq.get(wildKey) ?? 0;
      memoryReportSeq.set(wildKey, Math.max(prevWild + 1, next));
      return memoryReportSeq.get(wildKey)!;
    }
    const key = `${rootKey}\0${configName}`;
    const next = (memoryReportSeq.get(key) ?? 0) + 1;
    memoryReportSeq.set(key, next);
    return next;
  };
  context.subscriptions.push(
    vscode.tasks.onDidEndTaskProcess((e) => {
      const def = e.execution.task.definition as {
        type?: string;
        task?: string;
        root?: string;
        configName?: string;
        configIndex?: number;
        recordFile?: string;
      };
      const t = def.type ?? '';
      const root = def.root;
      if (isTreeHeavyTask(t)) {
        finishTreeHeavyTask(e.execution, root);
      }
      // self-heal degraded workspaces (2026-12-10 P3-5 / P3-11): trigger after
      // a SUCCEEDED build (MRVC build exitCode === 0, or Build/Rebuild With MRS
      // with exitCode === 0 OR Build Finished recorded before the 1.5 s kill
      // left exitCode === undefined) AND only when either a global ensure error
      // occurred or the finished task targeted a failed project (or build-all).
      const isMrvcBuild = t === 'mrvc-build' || t === 'mrvc-build-all' || t === 'mrvc-compile-file';
      const isMrsBuild = t === 'mrvc-mrs-validate' && (def.task === 'build' || def.task === 'rebuild');
      const mrsFinished = isMrsBuild && !!root ? consumeMrsBuildFinished(root) : false;
      const buildSucceeded =
        (isMrvcBuild && e.exitCode === 0) ||
        (isMrsBuild && (e.exitCode === 0 || (e.exitCode === undefined && mrsFinished)));

      // 0.4.2 (R16-P3-9 / R16-P3-12): clear stale status-bar memory report on
      // succeeded clean tasks, and measure using pinned task config + recordFile
      // on succeeded build tasks so Clean / Delete / external config switches
      // never pollute status bar or zero out real deltas.
      const memAction = e.exitCode === 0 ? classifyBuildTaskForMemory(def) : 'skip';
      if (memAction === 'clear' && root) {
        bumpMemoryReportSeq(root, def.configName);
        statusBar.clearMemoryReport(root, def.configName);
      }

      if (buildSucceeded) {
        if (memAction === 'measure' && root) {
          const builtProj = store.all.find((x) => ProjectStore.key(x.root) === ProjectStore.key(root));
          const install = getInstall();
          if (builtProj && install) {
            try {
              // R17-P3-10 / R18-P3-14: resolve against LIVE on-disk `.cproject`
              // configuration names (never stale watcher-cached `builtProj.cproject`)
              // and verify `cpForMem.configName === pinnedName` so external reorders
              // or deletions mid-build never pollute another configuration.
              const liveRootCp = Cproject.load(builtProj.root, { repairProject: false });
              const cfgTaskMatch = (def.task ?? '').match(/^MRVC: build \[(.+)\]$/);
              const pinnedName = def.configName || cfgTaskMatch?.[1];
              const memIdx = resolveConfigIndexForMemory(liveRootCp.configurationNames, def);
              if (memIdx >= 0) {
                const cpForMem =
                  memIdx === 0
                    ? liveRootCp
                    : Cproject.loadConfigAt(builtProj.root, memIdx, { repairProject: false });
                if (!pinnedName || cpForMem.configName === pinnedName) {
                  const memRootKey = foldPathOnPlatform(path.resolve(builtProj.root));
                  const memSeqKey = `${memRootKey}\0${cpForMem.configName}`;
                  if (cpForMem.artifactType === 'staticLib' || !fs.existsSync(primaryArtifactPath(cpForMem))) {
                    bumpMemoryReportSeq(builtProj.root, cpForMem.configName);
                    statusBar.clearMemoryReport(builtProj.root, cpForMem.configName);
                  } else {
                    const rawTc = vscode.workspace.getConfiguration('mrvc').get<unknown>('toolchain', 'auto');
                    const tc = builtProj.toolchain(install, typeof rawTc === 'string' && rawTc.trim() ? rawTc.trim() : 'auto');
                    const recFile = def.recordFile ?? buildRecordFile(builtProj.root);
                    const recText = fs.existsSync(recFile) ? fs.readFileSync(recFile, 'utf-8') : undefined;
                    const projRootForStatus = builtProj.root;
                    const reqSeq = bumpMemoryReportSeq(projRootForStatus, cpForMem.configName);
                    void measureBuildMemoryUsageAsync({
                      cp: cpForMem,
                      sizeExe: tc?.size,
                      buildOutputText: recText,
                    })
                      .then((rep) => {
                        if (rep && memoryReportSeq.get(memSeqKey) === reqSeq) {
                          statusBar.recordMemoryReport(rep, projRootForStatus);
                        }
                      })
                      .catch(() => {
                        // memory measurement is strictly best-effort
                      });
                  }
                }
              }
            } catch {
              // memory measurement is strictly best-effort
            }
          }
        }
        const shouldHeal =
          lastIntellisenseGlobalError ||
          (failedIntellisenseRoots.size > 0 &&
            (t === 'mrvc-build-all' || (!!root && failedIntellisenseRoots.has(foldPathOnPlatform(path.resolve(root))))));
        if (shouldHeal) {
          if (lastIntellisenseGlobalError || t === 'mrvc-build-all') intellisenseCache.clear();
          else if (root) intellisenseCache.invalidate([root]);
          scheduleIntellisenseRebuild(500);
        }
      }
    })
  );

  // cache settings take effect IMMEDIATELY via the CHEAP override writer
  // (round22 §5.2 / round23 §5.4) — a full ensureIntellisenseConfig on a big
  // EVT workspace would stall the host just because a cache setting changed.
  // The whole callback is guarded: a settings change must NEVER surface as
  // an unhandled extension-host exception (round25 §5.4).
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('mrvc.intellisense.cachePath') && !e.affectsConfiguration('mrvc.intellisense.cacheSize')) return;
      try {
        const r = applyCacheOverrides();
        if (r.invalidSettings.length) {
          reportIntellisenseError(t('invalidCacheSettings', r.invalidSettings.join('; ')));
        }
        if (r.unreadable.length) {
          reportIntellisenseError(t('cacheSettingsUnreadable', r.unreadable.join(', ')));
        }
      } catch (e2) {
        reportIntellisenseError(e2 instanceof Error ? e2.message : String(e2));
      }
    })
  );

  // the install notes (an invalid configured path, a pin that had to fall back,
  // both paths valid) surface once at startup — getInstall() is their entry
  try {
    void getInstall();
  } catch {
    // malformed user settings must never crash extension activation (R17-P3-14)
  }
}

export function deactivate(): void {
  setMemorySnapshotWarnHandler(undefined);
  releaseActiveLinkUtilityLocks();
}
