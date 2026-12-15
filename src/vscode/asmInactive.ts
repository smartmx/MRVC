/**
 * Dimming of inactive conditional-compilation branches in `mrvc-qingke`
 * assembly files (0.4.0, user-adjudicated feature). Integration layer over
 * the pure evaluator in ../core/asmRegions: for every visible assembly
 * editor, evaluate the #if/#ifdef/#elif/#else chains against the owning
 * project's assembler -D/-U plus in-file #defines and lower the opacity of
 * the branches that are DEFINITELY not selected.
 *
 * "Unsure means visible": a condition that cannot be decided from what we
 * can read (built-in `__` macros, headers, function-like macros, opaque
 * macro sources, syntax the evaluator refuses) never gets dimmed — a wrong
 * grey would hide live code, while a missing grey only loses a hint. The
 * decoration is a plain editor opacity decoration at 0.55, the same look the
 * C/C++ extension uses for its inactive regions, so C and assembly files
 * read alike.
 *
 * Project ownership uses the shared `resolveProjectOwner` helper (project root
 * + explicit `.project` links + implicit `.cproject` `linkedFolders`; shared
 * EVT files prefer the ACTIVE project, then a unique physical owner; otherwise
 * stay untouched). In production the extension does NOT pass an eager
 * discovery closure (honouring the 0.2.8 lazy-init contract — once projects
 * load, `store.onDidChange` repaints all open assembly editors).
 */
import * as vscode from 'vscode';
import { ASM_LANGUAGE_ID } from './asmAssociations';
import { MrsProject, ProjectStore, resolveProjectOwner } from './projects';
import { asmInactiveRegions, asmMacroSource, InactiveRegion } from '../core/asmRegions';

export const ASM_INACTIVE_DEBOUNCE_MS = 300;

const DEFAULT_OPACITY = 0.55;

/** cheap pre-filter run before anything else: a document without any
 *  conditional-compilation directive can never produce a region, so plain
 *  assembly never reaches the (per-project) ownership lookup (allows a
 *  leading UTF-8 BOM, form-feed, or block comment `/* note * / #if 0`, nit-1) */
const HAS_CONDITIONALS = /(?:^|\*\/|\uFEFF)[ \t\f]*#[ \t]*(?:if|ifdef|ifndef)\b/m;

const isAsmDoc = (doc: vscode.TextDocument | undefined): boolean =>
  !!doc && doc.languageId === ASM_LANGUAGE_ID && doc.uri.scheme === 'file';

/**
 * Register the inactive-branch decorations for assembly documents.
 * `ensureDiscovery` is an optional test/caller hook awaited on the first
 * lookup of an empty store; the extension omits it in production (P3-10 /
 * B-P3-1) so opening a `.S` file never triggers a synchronous workspace scan.
 */
export function registerAsmInactiveRegions(store: ProjectStore, ensureDiscovery?: () => Promise<void>): vscode.Disposable {
  let type: vscode.TextEditorDecorationType | undefined;
  let typeOpacity = NaN; // opacity the current decoration type was built for
  const dimmed = new Set<vscode.TextEditor>(); // editors currently carrying decorations
  let timer: NodeJS.Timeout | undefined;
  let discovery: Promise<void> | undefined; // in-flight discovery, reused by concurrent lookups
  /** set once a discovery pass over this workspace found NO project at all:
   *  there is nothing to discover later, so stop re-scanning on every edit /
   *  tab switch until the store actually changes (store.onDidChange resets) */
  let discoveryExhausted = false;
  let disposed = false;
  const listeners: vscode.Disposable[] = [];

  const readOpacity = (): number => {
    const v = vscode.workspace.getConfiguration('mrvc.asm').get<number>('inactiveOpacity', DEFAULT_OPACITY);
    const n = typeof v === 'number' && Number.isFinite(v) ? v : DEFAULT_OPACITY;
    return Math.min(1, Math.max(0.1, n));
  };

  const readEnabled = (): boolean => vscode.workspace.getConfiguration('mrvc.asm').get<boolean>('dimInactive', true);

  /** build (or rebuild on an opacity change) the decoration type */
  const ensureType = (): vscode.TextEditorDecorationType => {
    const opacity = readOpacity();
    if (type && opacity === typeOpacity) return type;
    if (type) {
      for (const ed of vscode.window.visibleTextEditors) {
        try {
          ed.setDecorations(type, []);
        } catch {
          // a closing editor — the dispose below removes the rest
        }
      }
      type.dispose();
    }
    typeOpacity = opacity;
    type = vscode.window.createTextEditorDecorationType({
      opacity: String(opacity),
      rangeBehavior: vscode.DecorationRangeBehavior.OpenOpen,
    });
    return type;
  };

  const clearEditor = (editor: vscode.TextEditor): void => {
    if (!dimmed.delete(editor) || !type) return; // only editors we actually decorated
    try {
      editor.setDecorations(type, []);
    } catch {
      // editor already closed
    }
  };

  /** the project owning `fsPath` via the shared `resolveProjectOwner` helper
   *  (covers project root, explicit `.project` links, and implicit `.cproject`
   *  `linkedFolders`; active-first tie-break, unique physical owner, else null —
   *  "unsure means visible", 2026-12-10 P3-9 / 2026-12-11 R-2). */
  const ownerOf = (fsPath: string): MrsProject | null => resolveProjectOwner(store, fsPath);

  /** like ownerOf, but awaits one shared lightweight discovery pass when the
   *  store is still empty (lazy activation with an .S opened right away).
   *  A pass that ends with the store STILL empty marks this workspace as
   *  having nothing to discover — later lookups skip the scan until the
   *  store changes. */
  const ownerWithDiscovery = async (fsPath: string): Promise<MrsProject | null> => {
    let owner = ownerOf(fsPath);
    if (!owner && store.all.length === 0 && ensureDiscovery && !discoveryExhausted) {
      if (!discovery) {
        discovery = ensureDiscovery().finally(() => {
          discovery = undefined;
        });
      }
      try {
        await discovery;
        if (store.all.length === 0) discoveryExhausted = true; // barren workspace: stop rescanning
      } catch {
        // a failed discovery degrades to "no owner" — do NOT set
        // discoveryExhausted so the next event retries
      }
      if (disposed) return null;
      owner = ownerOf(fsPath);
    }
    return owner;
  };

  const applyToEditor = async (editor: vscode.TextEditor): Promise<void> => {
    if (disposed) return;
    if (!isAsmDoc(editor.document)) {
      // the document may have been re-pointed away from mrvc-qingke (Change
      // Language Mode) while its editor still carries our decorations
      clearEditor(editor);
      return;
    }
    if (!readEnabled()) {
      clearEditor(editor);
      return;
    }
    const doc = editor.document;
    if (!HAS_CONDITIONALS.test(doc.getText())) {
      clearEditor(editor);
      return;
    }
    const proj = await ownerWithDiscovery(doc.uri.fsPath);
    if (disposed) return;
    if (!isAsmDoc(editor.document) || !readEnabled()) {
      clearEditor(editor);
      return;
    }
    if (!proj) {
      clearEditor(editor); // not ours (or not discovered yet): never guess
      return;
    }
    const text = editor.document.getText();
    if (!HAS_CONDITIONALS.test(text)) {
      clearEditor(editor);
      return;
    }
    let macros: ReturnType<typeof asmMacroSource>;
    try {
      macros = asmMacroSource(proj.cproject);
    } catch {
      clearEditor(editor);
      return;
    }
    if (!macros) {
      clearEditor(editor); // plain assembler or unreadable macro command line
      return;
    }
    let regions: InactiveRegion[];
    try {
      regions = asmInactiveRegions(text, macros);
    } catch {
      clearEditor(editor);
      return;
    }
    const ranges: vscode.Range[] = [];
    for (const r of regions) {
      const end = Math.min(r.end, doc.lineCount - 1);
      if (end < r.start) continue;
      ranges.push(new vscode.Range(r.start, 0, end, doc.lineAt(end).text.length));
    }
    try {
      const t = ensureType();
      editor.setDecorations(t, ranges);
      if (ranges.length) dimmed.add(editor);
      else dimmed.delete(editor);
    } catch {
      // editor closed between lookup and paint
    }
  };

  const applyAll = async (): Promise<void> => {
    // EVERY visible editor, not just the assembly ones — clearing the stale
    // decorations of a re-pointed editor rides on the same pass, and
    // clearEditor is a no-op for editors we never decorated
    for (const ed of vscode.window.visibleTextEditors) {
      await applyToEditor(ed);
    }
  };

  const schedule = (): void => {
    if (disposed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (!disposed) void applyAll();
    }, ASM_INACTIVE_DEBOUNCE_MS);
  };

  listeners.push(
    // switching tabs repaints immediately (no debounce on a plain switch)
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor && isAsmDoc(editor.document)) void applyToEditor(editor);
    }),
    // edits are debounced — typing inside a big .S must not re-evaluate per keystroke
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (isAsmDoc(e.document)) schedule();
    }),
    // fires for document opens AND for language-mode switches — a re-pointed
    // document must have its stale decorations cleared (or, switching back to
    // mrvc-qingke, be dimmed again) without waiting for an unrelated edit
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (isAsmDoc(doc) || [...dimmed].some((ed) => ed.document === doc)) schedule();
    }),
    // dimInactive off clears everything and stops; an opacity change rebuilds
    // the decoration type inside the next ensureType() call
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('mrvc.asm')) void applyAll();
    }),
    // .cproject edits, project add/remove and active-project switches all
    // re-evaluate (debounced, the same channel the tree uses); a real store
    // change may have brought projects into a workspace we had given up on
    store.onDidChange(() => {
      discoveryExhausted = false;
      schedule();
    })
  );
  // split-pane / side-by-side visible editors also need dimming when revealed,
  // and editors that disappeared from visibleTextEditors are pruned from
  // `dimmed` so closed tabs never leak document references (2026-12-10 P3-8)
  if (typeof vscode.window.onDidChangeVisibleTextEditors === 'function') {
    listeners.push(
      vscode.window.onDidChangeVisibleTextEditors((editors) => {
        const visible = new Set(editors);
        for (const ed of [...dimmed]) {
          // clear decorations before dropping hidden editors so stale dimming
          // cannot linger if the document changes language while hidden (2026-12-11 nit-3)
          if (!visible.has(ed)) clearEditor(ed);
        }
        for (const ed of editors) {
          if (isAsmDoc(ed.document)) void applyToEditor(ed);
        }
      })
    );
  }
  if (typeof vscode.workspace.onDidCloseTextDocument === 'function') {
    listeners.push(
      vscode.workspace.onDidCloseTextDocument((doc) => {
        for (const ed of [...dimmed]) {
          if (ed.document === doc) dimmed.delete(ed);
        }
      })
    );
  }

  // session activation may happen with assembly editors already open —
  // onDidChangeActiveTextEditor will not fire for those
  void applyAll();

  return new vscode.Disposable(() => {
    disposed = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
    for (const ed of [...dimmed]) clearEditor(ed);
    dimmed.clear();
    if (type) {
      try {
        type.dispose();
      } catch {
        // already gone
      }
      type = undefined;
      typeOpacity = NaN;
    }
    for (const d of listeners) {
      try {
        d.dispose();
      } catch {
        // nothing to undo
      }
    }
    listeners.length = 0;
  });
}
