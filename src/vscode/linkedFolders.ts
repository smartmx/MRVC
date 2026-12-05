/**
 * Add / remove external linked source folders (MRS "外部链接文件夹").
 * Updates .project (linkedResources) AND .cproject (include paths +
 * sourceEntries) so the folder participates in the build exactly like
 * folders linked by MRS.
 */
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { ProjectStore, MrsProject } from './projects';
import { addLinkedFolder, removeLinkedFolder, changeLinkedFolderTarget, isSafeLinkName } from '../core/projectFile';
import { Cproject, foldPathOnPlatform } from '../core/cproject';
import { listConfigurations } from '../core/configSwitch';
import { t } from '../core/i18n';
import { XElement } from '../core/xml';

export async function addLinkedFolderCmd(store: ProjectStore, proj?: MrsProject): Promise<void> {
  const project = proj ?? store.active;
  if (!project) {
    vscode.window.showErrorMessage(t('noActiveProject'));
    return;
  }
  const picks = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectFiles: false,
    canSelectMany: false,
    openLabel: t('linkFolder'),
    title: t('addExternalLinked'),
  });
  if (!picks?.length) return;
  const target = picks[0].fsPath;
  if (foldPathOnPlatform(path.normalize(target)) === foldPathOnPlatform(path.normalize(project.root))) {
    vscode.window.showErrorMessage(t('cannotLinkSelf'));
    return;
  }

  const name = await vscode.window.showInputBox({
    prompt: t('linkFolderName'),
    value: path.basename(target),
    // the same validator core addLinkedFolder enforces (round18 P2-4) —
    // a name that is unsafe as an export path segment is refused at input
    validateInput: (v) => (v && isSafeLinkName(v) ? undefined : t('invalidName')),
  });
  if (!name) return;

  try {
    addLinkedFolder(project.root, name, target);
  } catch (e) {
    vscode.window.showErrorMessage(`MRVC: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }

  // integrate into the build: include paths + source entry. The include
  // lists go into EVERY configuration (round16 P2 #10): Rebuild All
  // Configurations generates each <cconfiguration> from its own option set,
  // so wiring the link only into the active one failed every other
  // configuration with missing headers. The C++ list is written too — C++
  // compilation and IntelliSense read only cpp.compiler.include.paths
  // (round16 P2 #9).
  try {
    const logic = '${workspace_loc:/${ProjName}/' + name + '}';
    const count = Math.max(1, listConfigurations(project.root).length);
    for (let i = 0; i < count; i++) {
      // a per-configuration model, reloaded from disk each round so the
      // previous save is part of the base of the next one
      const cp = Cproject.loadConfigAt(project.root, i, { repairProject: false });
      cp.addToListOption('c.compiler.include.paths', logic);
      cp.addToListOption('assembler.include.paths', logic);
      if (cp.isCpp) cp.addToListOption('cpp.compiler.include.paths', logic);
      // sourceEntries/excluding stay on configuration 0: MRS reads the
      // exclusion table from the ACTIVE configuration (entriesConfig)
      if (i === 0) {
        // sourceEntries: add entry for the new folder, exclude it from the root scan
        const entries = cp.sourceEntries;
        const rootEntry = entries.find((e) => e.name === '');
        if (rootEntry) {
          const excluding = new Set(rootEntry.excluding);
          excluding.add(name);
          rootEntry.element.setAttr('excluding', [...excluding].join('|'));
        }
        const sourceEntriesEl = cp.config.find((x) => x.name === 'sourceEntries');
        if (sourceEntriesEl && !entries.some((e) => e.name === name)) {
          const entry = new XElement('entry');
          entry.setAttr('flags', 'VALUE_WORKSPACE_PATH|RESOLVED');
          entry.setAttr('kind', 'sourcePath');
          entry.setAttr('name', name);
          sourceEntriesEl.append(entry);
        }
      }
      cp.save();
    }
  } catch (e) {
    vscode.window.showWarningMessage(t('linkedCpUpdateFailed', e instanceof Error ? e.message : String(e)));
  }

  store.reloadProject(project);
  vscode.window.showInformationMessage(t('linkedAdded', name, target));
}

/**
 * Re-point a linked folder to a new target (MRS2 changelinkedFolderPath):
 * the link NAME and all build references keyed by it stay untouched — only
 * the location changes, so the tree keeps showing the same folder name.
 */
export async function changeLinkedFolderPathCmd(store: ProjectStore, node?: { linkedName?: string; project?: MrsProject }): Promise<void> {
  let name = node?.linkedName;
  let project = node?.project ?? store.active;
  if (!name) {
    if (!project) {
      vscode.window.showErrorMessage(t('noActiveProject'));
      return;
    }
    const links = project.projectFile.linkedResources.filter((l) => l.type === 2);
    if (!links.length) {
      vscode.window.showInformationMessage(t('linkedNone'));
      return;
    }
    const pick = await vscode.window.showQuickPick(
      links.map((l) => ({ label: l.name, description: l.location, name: l.name })),
      { placeHolder: t('linkedSelectChange') }
    );
    if (!pick) return;
    name = pick.name;
  }
  if (!project) return;
  const link = project.projectFile.linkedResources.find((l) => l.type === 2 && l.name === name);
  if (!link) {
    vscode.window.showErrorMessage(t('linkedNotFound', name, project.projectName));
    return;
  }

  const newTarget = await vscode.window.showInputBox({
    prompt: t('linkedPrompt', name),
    value: link.location,
    // an ABSOLUTE path only (round16 P3 #64): locationURI is written relative
    // to the project/workspace, so a relative input is resolved against the
    // extension host's cwd and lands as garbage like `file:/..SRCLd` — the
    // link then silently breaks. The MCP tool enforces the same rule.
    validateInput: (v) => {
      const s = (v ?? '').trim();
      if (!s) return t('enterName');
      if (!path.isAbsolute(s)) {
        return `Enter an absolute folder path (e.g. ${process.platform === 'win32' ? 'C:\\SRC\\Ld' : '/opt/src'})`;
      }
      return undefined;
    },
  });
  if (!newTarget) return;
  const target = path.normalize(newTarget.trim());
  // the validator above normally refuses this at input time; re-checked here
  // so a value that bypassed validation can never reach makeLocationUri
  // (a relative target resolves against the extension host's cwd there)
  if (!path.isAbsolute(target)) {
    vscode.window.showErrorMessage(`MRVC: linked folder target must be an ABSOLUTE path (got "${newTarget}")`);
    return;
  }
  if (target === path.normalize(link.location)) return;

  try {
    changeLinkedFolderTarget(project.root, name, target);
  } catch (e) {
    vscode.window.showErrorMessage(`MRVC: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }

  store.reloadProject(project);
  vscode.window.showInformationMessage(t('linkedChanged', name, target));
}

export async function removeLinkedFolderCmd(store: ProjectStore, node?: { linkedName?: string; project?: MrsProject }): Promise<void> {
  let name = node?.linkedName;
  let project = node?.project ?? store.active;
  if (!name) {
    if (!project) {
      vscode.window.showErrorMessage(t('noActiveProject'));
      return;
    }
    const links = project.projectFile.linkedResources.filter((l) => l.type === 2);
    if (!links.length) {
      vscode.window.showInformationMessage(t('linkedNone'));
      return;
    }
    const pick = await vscode.window.showQuickPick(
      links.map((l) => ({ label: l.name, description: l.location, name: l.name })),
      { placeHolder: t('linkedSelectRemove') }
    );
    if (!pick) return;
    name = pick.name;
  }
  if (!project) return;

  const confirm = await vscode.window.showWarningMessage(
    t('linkedRemoveConfirm', name, project.projectName),
    { modal: true },
    t('remove')
  );
  if (confirm !== t('remove')) return;

  try {
    removeLinkedFolder(project.root, name);
  } catch (e) {
    vscode.window.showErrorMessage(`MRVC: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }

  // clean .cproject references — include lists in EVERY configuration
  // (round16 P2 #10), C++ list included on a C++ project (round16 P2 #9);
  // the sourceEntry/excluding table stays on configuration 0 only
  try {
    const logic = '${workspace_loc:/${ProjName}/' + name + '}';
    const count = Math.max(1, listConfigurations(project.root).length);
    for (let i = 0; i < count; i++) {
      const cp = Cproject.loadConfigAt(project.root, i, { repairProject: false });
      cp.removeFromListOption('c.compiler.include.paths', logic);
      cp.removeFromListOption('assembler.include.paths', logic);
      if (cp.isCpp) cp.removeFromListOption('cpp.compiler.include.paths', logic);
      if (i === 0) {
        for (const se of cp.sourceEntries) {
          if (se.name === name) {
            se.element.parent?.removeChild(se.element);
          } else if (se.name === '') {
            const excluding = se.excluding.filter((x) => x !== name);
            se.element.setAttr('excluding', excluding.join('|'));
          }
        }
      }
      cp.save();
    }
  } catch {
    // .cproject may not reference the folder
  }

  store.reloadProject(project);
  vscode.window.showInformationMessage(t('linkedRemoved', name));
}

export function revealProducts(store: ProjectStore): void {
  const project = store.active;
  if (!project) return;
  if (!fs.existsSync(project.buildDir)) return; // never built
  const elf = path.join(project.buildDir, `${project.cproject.targetName}.elf`);
  // reveal the elf only when it exists — otherwise locate the build dir
  const target = fs.existsSync(elf) ? elf : project.buildDir;
  vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(target));
}
