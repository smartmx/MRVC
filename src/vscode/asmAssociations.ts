/**
 * The opt-in language-mode association writer (0.3.8, user-directed design):
 * MRVC does NOT claim file extensions globally via the languages
 * contribution — that would hijack the extensions for every folder and race
 * whatever extensions the user installed. Instead, once MRVC is enabled
 * (the extension started behind the install gate AND the folder actually
 * carries an MRS project), the workspace's .vscode/settings.json gets
 * files.associations entries for THREE independent families:
 *
 *   *.s / *.S  → mrvc-qingke       (MRS assembly sources — all-or-nothing
 *                                   pair: a user value on either glob means
 *                                   hands off both)
 *   *.lst      → mrvc-objdump-lst  (objdump / GAS -adhlns listings)
 *   *.map      → mrvc-ld-map       (linker maps)
 *
 * A glob is only written when it has NO value (user settings, workspace
 * settings or an earlier MRVC write all count: the user may re-point it at
 * any other mode and MRVC never fights). A hand-written file may carry the
 * setting in NESTED form (`files: { associations: { … } }`) — the editor
 * resolves two definitions of one setting by "the later top-level key in the
 * file wins", so the honoured form is read back and new entries merge INSIDE
 * the nested object; a second top-level definition (which would shadow the
 * user's form) is never created. An earlier build scoped the map
 * family to per-project output dirs (`adc/adc_x/obj/*.map`, one glob per
 * project — user feedback 2026-11-26: an EVT-style tree exploded that into
 * dozens of lines), so THIS build additionally PRUNES those generated
 * per-dir globs back out when their value is still MRVC's own
 * mrvc-ld-map — the plain `*.map` replaces them (user-repointed entries are
 * never touched).
 *
 * Workspace folders WITHOUT a loaded MRS project are never touched (a
 * multi-root workspace can mix MRS projects with documentation or other
 * repositories). Purely a settings write — re-pointing a glob at another
 * language (or removing MRVC) restores the previous behavior; deleting the
 * lines while MRVC stays enabled re-applies the default on the next
 * activation.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { stripJsonc, objectProps } from '../core/jsonc';
import { foldPathOnPlatform } from '../core/cproject';
import { isOutsideRelPath } from '../core/macros';
import { assertContainedMetaFile, resolveContainedMetaDir } from '../core/outputHistory';
import { writeWorkspaceCacheSettings } from './intellisense';

/** the language modes MRVC provides */
export const ASM_LANGUAGE_ID = 'mrvc-qingke';
export const LST_LANGUAGE_ID = 'mrvc-objdump-lst';
export const MAP_LANGUAGE_ID = 'mrvc-ld-map';

/** the assembler pair is checked as ONE family (see module doc) */
const ASM_GROUP_GLOBS = ['*.s', '*.S'] as const;
const LST_GROUP_GLOBS = ['*.lst'] as const;
const MAP_GROUP_GLOBS = ['*.map'] as const;
/** the per-output-dir globs the previous build generated — pruned when they
 * still point at MRVC's own map language (`<dirs>/*.map` shape only, so a
 * user's own `something/*.map` entry with another language survives) */
const PRUNED_PER_DIR_MAP_GLOB = /\/\*\.map$/;

export interface AsmAssociationsResult {
  /** workspace folders where at least one family was written */
  written: string[];
  /** workspace folders where nothing was written — every glob already has a
   * value (user choice) or no family applies */
  skipped: string[];
  /** workspace folders whose settings.json could not be parsed */
  unreadable: string[];
  /** workspace folders MRVC does not manage (no MRS project inside, or not
   * a file-scheme folder) — left alone on purpose */
  noProjects: string[];
}

/** does this glob still need its association written? Only "no value"
 * qualifies — ANY existing value (MRVC's own or the user's) means hands
 * off; the written entry can always be re-pointed by hand */
function needsAssociationWrite(v: unknown): boolean {
  return v === undefined || v === null;
}

/** plain (non-array) object test — `typeof [] === 'object'` would let an
 * array through the association guards (hand-edited settings are never
 * overwritten) */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** is `target` the folder itself or somewhere below it (case-folded on
 * Windows, cross-drive returns an absolute relative path = outside) */
function isInsideFolder(folder: string, target: string): boolean {
  const rel = path.relative(foldPathOnPlatform(folder), foldPathOnPlatform(target));
  return rel === '' || !isOutsideRelPath(rel);
}

/**
 * One pass over every workspace folder: write the managed associations
 * where the globs have no value yet (checked against the MERGED
 * configuration, so a user-level setting also counts, and against the file
 * on disk, so a stale configuration cache cannot make us overwrite a fresh
 * hand edit). Idempotent — a second run sees its own entries and skips.
 *
 * `projectRoots` are the legal MRS project roots the store knows; only
 * folders containing at least one of them are managed.
 */
export function applyAsmAssociations(projectRoots: readonly string[] = []): AsmAssociationsResult {
  const written: string[] = [];
  const skipped: string[] = [];
  const unreadable: string[] = [];
  const noProjects: string[] = [];
  for (const wf of vscode.workspace.workspaceFolders ?? []) {
    try {
      if (wf.uri.scheme !== 'file') {
        // remote/virtual folders have no local .vscode/settings.json
        noProjects.push(wf.name);
        continue;
      }
      if (!projectRoots.some((root) => isInsideFolder(wf.uri.fsPath, root))) {
        noProjects.push(wf.name);
        continue;
      }
      // `files.associations: null` (or a hand-edited array) comes back as-is
      // from getConfiguration — defaultValue only covers `undefined`; coerce
      // instead of indexing it blindly
      const mergedRaw = vscode.workspace.getConfiguration('files', wf.uri).get<unknown>('associations', {});
      const merged =
        mergedRaw !== null && typeof mergedRaw === 'object' && !Array.isArray(mergedRaw) ? (mergedRaw as Record<string, unknown>) : {};
      const readVscodeDir = resolveContainedMetaDir(wf.uri.fsPath, ['.vscode'], false);
      const readSettingsInfo = readVscodeDir ? assertContainedMetaFile(readVscodeDir, 'settings.json', true) : undefined;
      let raw = '';
      try {
        if (readSettingsInfo?.exists) raw = fs.readFileSync(readSettingsInfo.path, 'utf-8');
      } catch {
        raw = ''; // absent — created fresh by the writer below
      }
      let existingAssoc: Record<string, string> = {};
      // whether the editor-effective definition lives INSIDE a nested
      // `files` object — the writer must merge there, because a NEW
      // top-level definition would shadow the user's form (the editor
      // applies the later top-level key in the file)
      let honouredNested = false;
      // plain JSON (or an absent file) can take key REMOVALS; a JSONC file
      // cannot (surgical deletion would need comma/comment reconstruction),
      // so the per-dir migration below must not count its prunes toward the
      // write decision there — otherwise every store change would rebuild
      // the removal plan and hit the writer for a guaranteed 'unchanged'
      // (review M3)
      const trailingCommas = new Map<number, number>();
      const stripped = stripJsonc(raw, trailingCommas);
      const isPlainJson = raw === '' || raw === stripped;
      if (raw !== '') {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(stripped) as Record<string, unknown>;
        } catch {
          unreadable.push(wf.name);
          continue;
        }
        // Reject duplicate top-level `files` or `files.associations` keys so
        // surgical JSONC edits never touch a shadowed earlier definition (P3-6)
        const topProps = objectProps(stripped, trailingCommas);
        if (
          topProps &&
          (topProps.filter((p) => p.key === 'files').length > 1 ||
            topProps.filter((p) => p.key === 'files.associations').length > 1)
        ) {
          unreadable.push(wf.name);
          continue;
        }
        // Follow VS Code's `toValuesTree` semantics (2026-12-10 P3-6): keys
        // apply in file order; a non-object `files` (scalar/array/null) breaks
        // any `files.associations` setting (before OR after it), and a later
        // `files` object replaces the whole `files` subtree — even when it has
        // no `associations` member yet.
        const hasFlat = Object.prototype.hasOwnProperty.call(parsed, 'files.associations');
        const hasFiles = Object.prototype.hasOwnProperty.call(parsed, 'files');
        const flatAssoc = parsed['files.associations'];
        const rawFiles = parsed['files'];
        if (hasFiles && !isPlainObject(rawFiles)) {
          unreadable.push(wf.name);
          continue;
        }
        const filesObj = hasFiles ? (rawFiles as Record<string, unknown>) : undefined;
        const nestedAssoc = filesObj ? filesObj['associations'] : undefined;
        // Pick the effective carrier first by top-level key order (toValuesTree),
        // then validate ONLY the effective carrier's shape (2026-12-11 R-6 / sup-6):
        // a shadowed dead definition with a non-object shape must not reject a
        // valid winning carrier.
        const keys = Object.keys(parsed);
        const filesIdx = hasFiles ? keys.lastIndexOf('files') : -1;
        const flatIdx = hasFlat ? keys.lastIndexOf('files.associations') : -1;
        if (filesIdx > flatIdx) {
          if (nestedAssoc !== undefined && nestedAssoc !== null && !isPlainObject(nestedAssoc)) {
            unreadable.push(wf.name);
            continue;
          }
          // `files` object appears later (or alone): write INSIDE it so our
          // entries actually take effect under VS Code's `toValuesTree`
          existingAssoc = isPlainObject(nestedAssoc) ? (nestedAssoc as Record<string, string>) : {};
          honouredNested = true;
        } else if (flatIdx >= 0) {
          if (flatAssoc !== undefined && flatAssoc !== null && !isPlainObject(flatAssoc)) {
            unreadable.push(wf.name);
            continue;
          }
          existingAssoc = isPlainObject(flatAssoc) ? (flatAssoc as Record<string, string>) : {};
        }
      }
      // merge every family into ONE desired value; the assembler pair is
      // all-or-nothing, .lst and .map are judged independently
      const desired: Record<string, string> = { ...existingAssoc };
      let pending = 0;
      const consider = (globs: readonly string[], languageId: string, allOrNothing: boolean): void => {
        if (allOrNothing && globs.some((g) => !needsAssociationWrite(merged[g]) || !needsAssociationWrite(existingAssoc[g]))) {
          return; // the assembler pair is the user's — no mixed pair
        }
        for (const g of globs) {
          if (!needsAssociationWrite(merged[g]) || !needsAssociationWrite(existingAssoc[g])) continue;
          if (desired[g] !== languageId) {
            desired[g] = languageId;
            pending++;
          }
        }
      };
      consider(ASM_GROUP_GLOBS, ASM_LANGUAGE_ID, true);
      consider(LST_GROUP_GLOBS, LST_LANGUAGE_ID, false);
      consider(MAP_GROUP_GLOBS, MAP_LANGUAGE_ID, false);
      // migration: the previous build wrote one glob PER PROJECT OUTPUT DIR
      // — prune them back out wherever they still carry MRVC's own map
      // language (user-repointed entries survive untouched). PLAIN-JSON
      // files only: a JSONC file cannot take surgical removals, so its old
      // keys stay (still functional — they point at mrvc-ld-map)
      const removeKeys: string[] = [];
      if (isPlainJson) {
        for (const k of Object.keys(desired)) {
          if (PRUNED_PER_DIR_MAP_GLOB.test(k) && desired[k] === MAP_LANGUAGE_ID) {
            delete desired[k];
            removeKeys.push(k);
            pending++;
          }
        }
      }
      if (!pending) {
        skipped.push(wf.name);
        continue;
      }
      const wfVscode = resolveContainedMetaDir(wf.uri.fsPath, ['.vscode'], true)!;
      const settingsInfo = assertContainedMetaFile(wfVscode, 'settings.json', true);
      const r = writeWorkspaceCacheSettings(settingsInfo.path, [
        { key: 'files.associations', value: desired, kind: 'object', removeKeys, container: honouredNested ? 'files' : undefined },
      ]);
      if (r === 'unreadable') unreadable.push(wf.name);
      else if (r === 'unchanged') skipped.push(wf.name); // nothing to write — the disk already carries the entries
      else written.push(wf.name);
    } catch {
      unreadable.push(wf.name);
    }
  }
  return { written, skipped, unreadable, noProjects };
}
