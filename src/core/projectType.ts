/**
 * C / C++ project-type conversion — the pair of writes behind the
 * "switch project type" command:
 *
 *   1. the `.project` nature. MRS2's own typing reads exactly
 *      `org.eclipse.cdt.core.ccnature` (its getEclipseProperties helper) —
 *      the same key CDT uses; "cxxnature" is not a real id.
 *   2. when converting TO C++, the `.cproject` option mirror. A C project's
 *      .cproject carries only a handful of cpp.* options, so a nature-only
 *      toggle builds C++ with an empty option set — no include paths, no
 *      linker script (verified with a real build: the link dies on a bare
 *      "Link.ld"). MRS2 reads the cpp.* set for a C++ project, so the values
 *      must live there.
 *
 * Converting back to C removes the `<inputType>` the conversion added — MRS2's
 * own C projects carry input types for assembler / c.compiler / c.linker only,
 * so a round trip must not leave a fourth one behind. The mirrored cpp.* option
 * VALUES stay: real C++ projects maintain both option sets and the values are
 * simply ignored while the nature says C (removing them would throw away
 * settings the project may need again).
 *
 * Known scope note (updated 0.3.8 round27): the conversion now covers EVERY
 * `<cconfiguration>` of the .cproject — the nature is project-level, so a
 * partial conversion left the second configuration building C++ with the old
 * C-only option set (round27 P2-2).
 */
import * as fs from 'fs';
import * as path from 'path';
import { Cproject } from './cproject';
import { hasLegacyCppNature, setCppNature } from './projectFile';

/**
 * Switch the project type; returns how many C options were mirrored into the
 * C++ set (0 when switching to C or when there was nothing to mirror).
 *
 * Contract of the C++ direction — the mirror is a COVERING write: every C
 * option value is copied onto its cpp twin, overwriting what the twin held.
 * That is only correct for a project whose cpp set is empty or residual: a C
 * project being converted, or one repaired by {@link migrateLegacyCppNature}.
 * A NATIVE MRS2 C++ project keeps two deliberately different sets — all 952
 * real C++ projects sampled across the CH585/CH592/CH587 EVT trees have c/cpp
 * twins that differ (include paths, std, picolibc, defs) — so this must never
 * be called on one just to "sync" it.
 *
 * Do not turn that into a guard keyed on the project already reading as C++:
 * the projects MRVC <= 0.2.2 converted read as C++ (the fake id is accepted on
 * read) while their cpp set is still empty, and they need exactly this mirror.
 * The safe call sites are the type switch (passes `!isCpp`) and the legacy
 * migration (fires only on the mis-spelled nature).
 */
export function setProjectCpp(projectRoot: string, on: boolean): { mirrored: number } {
  const projectFile = path.join(projectRoot, '.project');
  const cprojectFile = path.join(projectRoot, '.cproject');
  const origProject = fs.existsSync(projectFile) ? fs.readFileSync(projectFile, 'utf-8') : undefined;
  const origCproject = fs.existsSync(cprojectFile) ? fs.readFileSync(cprojectFile, 'utf-8') : undefined;
  try {
    // repairProject:false — the switch must apply ONLY the conversion; the
    // default repair would ride a stale-link auto-repair of unrelated links on
    // this load (round27 P2-1, same rule as the other write flows)
    const cp = Cproject.load(projectRoot, { repairProject: false });
    // every configuration after the first (multi-config projects: obj+dbg)
    const laterConfigs = cp.configurationNames.length - 1;
    let mirrored = 0;
    if (!on) {
      const removed = cp.removeCppCompilerInputType();
      const prefixMirrored = cp.ensureCOutputPrefixFromCpp();
      if (removed || prefixMirrored) cp.save();
      for (let i = 1; i <= laterConfigs; i++) {
        const cfg = Cproject.loadConfigAt(projectRoot, i, { repairProject: false });
        const r = cfg.removeCppCompilerInputType();
        const pm = cfg.ensureCOutputPrefixFromCpp();
        if (r || pm) cfg.save();
      }
    } else {
      mirrored = cp.ensureCppOptionsFromC();
      // MRS2's C++ projects also carry the C++ compiler's <inputType>; a project
      // converted to C++ must look like one when MRS2 opens it
      const inputTypeAdded = cp.ensureCppCompilerInputType();
      if (mirrored > 0 || inputTypeAdded) cp.save();
      for (let i = 1; i <= laterConfigs; i++) {
        const cfg = Cproject.loadConfigAt(projectRoot, i, { repairProject: false });
        const opts = cfg.ensureCppOptionsFromC();
        const it = cfg.ensureCppCompilerInputType();
        if (opts > 0 || it) cfg.save();
        mirrored += opts;
      }
    }
    // Flip .project nature ONLY after every .cproject configuration succeeds
    setCppNature(projectRoot, on);
    return { mirrored };
  } catch (err) {
    try {
      if (origCproject !== undefined && fs.existsSync(cprojectFile) && fs.readFileSync(cprojectFile, 'utf-8') !== origCproject) {
        fs.writeFileSync(cprojectFile, origCproject, 'utf-8');
      }
    } catch {
      // best-effort rollback for .cproject
    }
    try {
      if (origProject !== undefined && fs.existsSync(projectFile) && fs.readFileSync(projectFile, 'utf-8') !== origProject) {
        fs.writeFileSync(projectFile, origProject, 'utf-8');
      }
    } catch {
      // best-effort rollback for .project
    }
    throw err;
  }
}

/**
 * One-time repair for projects converted by MRVC <= 0.2.2: they carry the
 * mis-spelled legacy nature — MRS2 never recognized it (so the project reads
 * as C there) while MRVC reads it as C++ — and their C++ option set was never
 * filled. Normalizes the nature AND mirrors the options, so clicking "switch
 * type" once is not needed to reach a sane state. Returns true when the
 * project carried the legacy marker (and was repaired).
 */
export function migrateLegacyCppNature(projectRoot: string): boolean {
  if (!hasLegacyCppNature(projectRoot)) return false;
  setProjectCpp(projectRoot, true);
  return true;
}
