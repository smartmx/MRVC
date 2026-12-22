/**
 * MRVC MCP tool set — the headless surface over src/core for AI clients.
 *
 * The server (server.ts) speaks MCP stdio JSON-RPC; this module defines the
 * tools and their handlers. EVERY handler delegates to the zero-dependency
 * core modules (discover / cproject / makefile / toolchain / audit / cmake /
 * intellisense / buildLog) — no vscode import anywhere on this path, so the
 * same server runs inside VSCode, in a terminal, or on a CI machine with
 * nothing but an MRS install present.
 *
 * Scope: read + build + hardware (flash / power-off-reset / power-rail /
 * WCH-Link firmware check), read-only static analysis (preprocessor define
 * consistency; GCC .su stack usage and -fdump-rtl-expand call graphs over
 * builds made with analysis enabled), and guarded project WRITES: config
 * fields (include paths / defines / optimization / linker script / warnings /
 * debug level / dialects / USER_OBJS / libs / artifact identity), the build
 * exclusion table (Exclude/Include From Build with the CDT marker semantics),
 * configuration add/rename/delete/set-active, linked-folder add/remove and
 * target change, audit REPAIR execution (fixable findings + stale-link
 * re-pointing), project rename, C↔C++ conversion, single-file compiles and
 * output-directory cleanup. Project CREATION (list the SDK templates, create
 * a new project folder from one) is the one write that does not run through
 * withBackup: it only ever creates a new folder, never overwrites, and the
 * core cleans up a half-made folder on failure.
 * Every other write tool runs through withBackup: the
 * touched files (.cproject / .project / the <name>.wvproj marker / .template
 * / *.launch) are copied into .vscode/mrvc/mcp-backup/<stamp>/ first,
 * mutated via a fresh core load, and re-parsed afterwards — a failed
 * re-parse restores the backups and raises, so no half-written state
 * survives. The hardware tools open with a HARD GATE — the
 * receipt the extension writes after a successful MANUAL download must
 * exist, its .template hash must still match, and the plan the MCP is about
 * to run must fingerprint-match the plan that download executed (see
 * core/flashAck). The one way around it is the USER's explicit decision: an
 * unverified flash is refused with needsUserConfirmation (the AI client
 * asks verify-by-manual-download or allow), `force: true` runs it, and a
 * successful forced run records the receipt itself. Build + hardware
 * operations run through an in-server mutex so a pipelining client can
 * never open two link sessions at once, and every spawned child is
 * tracked and killed when the server exits.
 *
 * MRS install resolution: the per-call `mrsInstallPath` argument wins, then
 * the MRVC_MRS_INSTALL_PATH environment variable, then the conventional
 * install locations (locateInstall's own probe, the same C:/D: lists the
 * extension uses).
 */
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { AsyncLocalStorage } from 'async_hooks';
import {
  findProjectRoots,
  isLegalProjectRoot,
  DEFAULT_DISCOVERY_DEPTH,
} from '../core/discover';
import { Cproject, validateBuildIdentityField } from '../core/cproject';
import { activeDirSharedOutput, buildOutputFiles, generateMakefiles, imageCandidates, imageKeepNames, legacyPrintSizeCleanOverride, makeFunctionCallProblem, objectTargetFor, productsFor as coreProductsFor, singleFileSpawnArg } from '../core/makefile';
import { tryAcquireLinkLock, probeLinkLock, normalizeLockProjectRoot, LINK_UTILITY_OWNER } from '../core/linkLock';
import { assertContainedMetaFile, recordBuildOutputs, resolveContainedMetaDir, snapshotExistingOutputs } from '../core/outputHistory';
import { flashExtensions } from '../core/flags';
import {
  locateInstall,
  checkToolchainPath,
  selectToolchain,
  resolveMakeExe,
  type MrsInstall,
  type ToolchainInfo,
} from '../core/toolchain';
import { foldPathOnPlatform } from '../core/cproject';
import { buildFlashPlan, cleanupFlashScript, freshFlashScriptTag, prepareFlash, inferFlashAddress, type PowerVoltage } from '../core/flash';
import { preparePowerPass, powerPassVerdict, freshLogPath, clampPowerOffDelay } from '../core/powerCycle';
import {
  checkWCHLinkFirmware,
  formatLinkVersion,
  linkSupportsPowerOutput,
  runWlinkFlash,
  runWlinkOp,
  runWlinkPower,
  setBridgeShuttingDown,
  terminateBridgeChildren,
  wchlinkFirmwareCfgPath,
} from '../core/wlink';
import {
  enumerateWchLinks,
  isMultiLinkEffective,
  isTransientIndexDeviceId,
  matchesDeviceId,
  matchesWchLinkBinding,
  normalizeDeviceId,
  readWchLinkBinding,
  resolvePosixAdapterSerial,
  resolveReceiptPolicy,
  resolveTargetWchLink,
  resolveWchLinkDll,
  samePhysicalDeviceId,
  type WchLinkDevice,
} from '../core/wlinkDevices';
import { chipDbRoot, chipForTemplate, guardLinkedChip, scanChipDb, type ChipDb } from '../core/chipdb';
import {
  checkFlashAck,
  readFlashAck,
  machineId,
  fingerprintFlashPlan,
  describePlanFingerprint,
  diffPlanFingerprint,
  writeFlashAck,
  type FlashPlanFingerprint,
  readPowerAck,
  fingerprintPowerPlan,
  samePowerFingerprint,
  describePowerFingerprint,
  powerAckPath,
  checkPowerAck,
} from '../core/flashAck';
import { readTemplate } from '../core/templateFile';
import {
  scanSources,
  danglingSourceEntries,
  classifySourceExt,
  isLogicExcluded,
  isOutputDirLogicPath,
  exclusionTokens,
} from '../core/scan';
import { auditProjectConfig, repairProjectConfig } from '../core/audit';
import { buildCMakeContent } from '../core/cmake';
import { buildCompileEntries, serializeCompileDb, type CompileCommandEntry } from '../core/intellisense';
import { buildRecordFile } from '../core/buildLog';
import { ppDivergences } from '../core/ppConsistency';
import { readExportRecord, installFromRecord } from '../core/mcpExport';
import { parseStackUsage, mergeDumpCalls, isExpandDump } from '../core/analysis';
import {
  listConfigurations,
  addConfiguration,
  renameConfiguration,
  deleteConfiguration,
  switchConfiguration,
} from '../core/configSwitch';
import {
  readProjectFile,
  addLinkedFolder,
  removeLinkedFolder,
  changeLinkedFolderTarget,
  renameProject,
  repairLinkedResources,
  staleLinkedFolders,
  unscannableLinkedTarget,
  listRemovedResources,
  isSafeLinkName,
  assertSafeLinkTarget,
} from '../core/projectFile';
import { setProjectCpp } from '../core/projectType';
import { clearOutputDir, removeOutputDir, deleteConfigOutputs } from '../core/output';
import { createProjectFromTemplate, scanTemplates, sdkRoot, type SdkTemplates, type TemplateChip } from '../core/newProject';
import { XElement, parseXml } from '../core/xml';

/** The ONE protocol revision this server implements. initialize answers with
 *  this version — never with an arbitrary echo of the client's request
 *  (round16 P3 #97): a client that asked for another revision must negotiate
 *  down to what the server really speaks, per the MCP lifecycle. */
export const SUPPORTED_PROTOCOL_VERSION = '2024-11-05';

export interface ToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const TOOL_NAMES = [
  'mrvc_discover_projects',
  'mrvc_get_install_info',
  'mrvc_get_project_config',
  'mrvc_audit_project',
  'mrvc_repair_project',
  'mrvc_check_preprocessor',
  'mrvc_set_config_option',
  'mrvc_manage_configurations',
  'mrvc_set_build_exclusion',
  'mrvc_rename_project',
  'mrvc_switch_project_type',
  'mrvc_list_linked_folders',
  'mrvc_add_linked_folder',
  'mrvc_change_linked_folder_target',
  'mrvc_remove_linked_folder',
  'mrvc_build',
  'mrvc_compile_file',
  'mrvc_delete_output',
  'mrvc_stack_usage',
  'mrvc_call_analysis',
  'mrvc_get_build_log',
  'mrvc_export_cmake',
  'mrvc_generate_intellisense_db',
  'mrvc_flash',
  'mrvc_flash_all_wchlinks',
  'mrvc_power_off_reset',
  'mrvc_set_power_output',
  'mrvc_check_wchlink_firmware',
  'mrvc_list_wchlinks',
  'mrvc_list_project_templates',
  'mrvc_create_project',
] as const;

const PROJECT_ROOT_DESC =
  'Absolute path of the MRS project directory (it must contain a *.wvproj marker, .project and .cproject).';

export function listTools(): ToolDescriptor[] {
  return [
    {
      name: 'mrvc_discover_projects',
      description:
        'Scan a directory tree for MounRiver (MRS) projects. A legal project directory holds a *.wvproj marker plus .project and .cproject. Returns a compact summary per project.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: 'Directory to scan (default: the server working directory).' },
          depth: { type: 'number', description: `Maximum directory nesting to descend (default ${DEFAULT_DISCOVERY_DEPTH}).` },
        },
      },
    },
    {
      name: 'mrvc_get_install_info',
      description:
        'Resolve the MounRiver Studio installation MRVC would use (explicit path > MRVC_MRS_INSTALL_PATH > conventional C:/D: locations > the install paths recorded when this server was exported) and report its generation, toolchains and make/openocd paths. Read-only.',
      inputSchema: {
        type: 'object',
        properties: {
          mrsInstallPath: { type: 'string', description: 'Explicit MRS install root (overrides the environment variable).' },
        },
      },
    },
    {
      name: 'mrvc_get_project_config',
      description:
        'Read one project\u2019s build configuration: active configuration, all configuration names, C/C++ mode, toolchain, target name, linked folders and a sample compile command line with the real -I/-D flags. Read-only.',
      inputSchema: {
        type: 'object',
        properties: { root: { type: 'string', description: PROJECT_ROOT_DESC } },
        required: ['root'],
      },
    },
    {
      name: 'mrvc_audit_project',
      description:
        'Check a project\u2019s configuration for the known breakages (enum options missing their value, malformed .template Address, rvGcc value shape, XML structure, .cproject load failures, .project/.cproject name mismatch). Reports findings; does not repair. ok is true unless a FIXABLE finding needs repair \u2014 report-only findings (e.g. a display name differing from the folder name) are listed separately and never make the project look failed.',
      inputSchema: {
        type: 'object',
        properties: { root: { type: 'string', description: PROJECT_ROOT_DESC } },
        required: ['root'],
      },
    },
    {
      name: 'mrvc_repair_project',
      description:
        'Execute the audit repairs on a project: enum options missing their value attribute are removed (MRS\u2019s reader crashes on them) and a malformed .template Address is cleared (the download falls back to inference). ' +
        'With includeStaleLinks:true, linked folders whose target no longer exists are ALSO re-pointed when the original tree is found nearby (stored in the PARENT-N-PROJECT_LOC form) — the self-service half of the stale-link build refusal: run this, then retry mrvc_build. ' +
        'Links whose target cannot be found anywhere nearby are REPORTED, not invented. Every write is guarded: the touched files are backed up first and re-parsed after — a failed parse restores everything.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          includeStaleLinks: { type: 'boolean', description: 'Also re-point stale linked folders whose original target can be found nearby (default false).' },
        },
        required: ['root'],
      },
    },
    {
      name: 'mrvc_check_preprocessor',
      description:
        'Check the three preprocessor define lists (C / C++ / assembler) of the ACTIVE configuration for the same macro being defined with DIFFERENT values in different lists — the silent-bug class where one toolchain sees FOO=1 and another sees FOO=0. Read-only; reports, never repairs.',
      inputSchema: {
        type: 'object',
        properties: { root: { type: 'string', description: PROJECT_ROOT_DESC } },
        required: ['root'],
      },
    },
    {
      name: 'mrvc_set_config_option',
      description:
        'Write ONE class of build-configuration fields. Original four: includePaths / defines / optimizationLevel / linkerScript. 0.3.8 additions: ' +
        'warningsAll / warningsExtra / gcSections / functionSections / dataSections / lto (booleans), debugInfoLevel (default|none|minimal|max), ' +
        'cDialect / cppDialect (real C/C++ standard choices — "default" is refused), userObjects / linkedLibs / libSearchPaths (lists), ' +
        'artifactName / outputPrefix (build identity; plain name segments — an artifactName change means the .template Target Path needs a re-check before flashing). ' +
        'List fields take the FULL replacement list (read mrvc_get_project_config first and write back everything you want to keep — an empty list clears). ' +
        'Absolute paths inside the project (and bare relative entries) are stored in the MRS "${workspace_loc:/${ProjName}/rel}" spelling; values that already start with "$" pass through untouched. ' +
        'C and C++ twins are written together by default (language "both") so the two languages cannot drift — pass language "c" / "cpp" (or "asm" for includePaths) to target one. ' +
        'Every write is guarded: the touched files are copied to .vscode/mrvc/mcp-backup/<stamp>/ first and re-parsed after — a failed parse restores the originals.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          // derived from the SAME tables the handler reads — the enum can never
          // drift from what the tool actually accepts (v0.3.8 review H1)
          field: {
            type: 'string',
            enum: ['includePaths', 'defines', 'optimizationLevel', 'linkerScript', ...Object.keys(EXTRA_OPTION_FIELDS)],
            description: 'Which field class to write.',
          },
          value: {
            description:
              'includePaths / defines / linkerScript / userObjects / linkedLibs / libSearchPaths: the FULL replacement list of strings (defines are raw macros like DEBUG=1; userObjects/linkedLibs are stored UNQUOTED per the MRS2 model). ' +
              'optimizationLevel: size (-Os), none (-O0), optimize (-O1), more (-O2), most (-O3), fast (-Ofast), debug (-Og), z (-Oz). ' +
              'debugInfoLevel: default (-g) / none / minimal (-g1) / max (-g3) — "default" is a real stored choice here. ' +
              'cDialect / cppDialect: a REAL standard id (gnu99/c11/gnu17/…, ansi, gnucpp11/cpp17/… — "default" is refused). ' +
              'Booleans (warningsAll/warningsExtra/gcSections/functionSections/dataSections/lto): true|false — false is written explicitly, so model-default-on options (c.linker.gcsections) really turn off. ' +
              'artifactName / outputPrefix: a plain name segment, no path separators or shell metacharacters. artifactName additionally accepts the canonical EVT default ${ProjName} (the literal macro, exactly as the properties page does).',
          },
          configIndex: { type: 'number', description: 'Configuration row to write (0 = the ACTIVE configuration, the .cproject array position). Default 0.' },
          language: { type: 'string', enum: ['both', 'c', 'cpp', 'asm'], description: 'Which language twin(s) to write (default both; "asm" applies to includePaths only).' },
        },
        required: ['root', 'field', 'value'],
      },
    },
    {
      name: 'mrvc_manage_configurations',
      description:
        'Manage the build configurations of a project (the .cproject <cconfiguration> list; index 0 is the ACTIVE one): list, add, rename, delete, or setActive. ' +
        'add deep-copies an existing configuration under the new name (MRS add-dialog semantics: copyFrom, default the active one; copyFromIndex picks the source row when names are shared). ' +
        'Renaming the ACTIVE configuration also rewrites the .template Target Path; deleting the ACTIVE configuration is refused (setActive another one first) and at least one must remain. ' +
        'setActive moves the chosen configuration to index 0 (MRS Save semantics: A,B,C + set C -> C,A,B), rewrites the .template Target Path and reorders the marker snapshot; a no-op when already active. ' +
        'Duplicate names are refused — on Windows case-insensitively, because the name IS the output directory. ' +
        'Every mutation is guarded: .cproject / .project / the <name>.wvproj marker / .template are backed up first and re-parsed after — a failed parse restores all of them.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          action: { type: 'string', enum: ['list', 'add', 'rename', 'delete', 'setActive'], description: 'list returns the names (active first). add/rename/delete/setActive mutate.' },
          name: { type: 'string', description: 'add: the NEW name. rename: the existing name. delete: the name to remove. setActive: the configuration to make active.' },
          newName: { type: 'string', description: 'rename: the replacement name.' },
          copyFrom: { type: 'string', description: 'add: source configuration name (default: the active one).' },
          copyFromIndex: { type: 'number', description: 'add: source ROW index — disambiguates two same-named configurations carrying different option sets.' },
          index: { type: 'number', description: 'rename/delete/setActive: ROW index of "name" when more than one configuration shares it.' },
        },
        required: ['root', 'action'],
      },
    },
    {
      name: 'mrvc_set_build_exclusion',
      description:
        'Exclude a file or folder from the build / re-include it — the CDT sourceEntries exclusion table, with exactly the extension tree\u2019s Exclude-From-Build semantics. ' +
        '"path" is the LOGIC path: project-relative (APP/main.c) or under a linked folder (StdPeriphDriver/CH58x_adc.c — paths start with the link name, see mrvc_list_linked_folders). ' +
        'Excluding a top folder that carries its own named sourceEntry REMOVES that entry and writes the root token (a root token paired WITH a named entry is only CDT\u2019s re-include marker — the entry must go for the exclusion to be real); include strips the tokens and re-creates the named entry. ' +
        'action "check" is read-only: is the path excluded now, plus the raw exclusion table. Writes follow the ACTIVE configuration (MRS semantics). Guarded write.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          path: { type: 'string', description: 'Logic path of the file or folder (project-relative, or LinkName/sub/path for linked content).' },
          action: { type: 'string', enum: ['exclude', 'include', 'check'], description: 'exclude / include write the table; check only reports.' },
        },
        required: ['root', 'path', 'action'],
      },
    },
    {
      name: 'mrvc_rename_project',
      description:
        'Rename a MRS project the way the extension\u2019s Rename command does: the .project display name, the debug-launch configuration (rewritten AND renamed to <newName>.launch), the <newName>.wvproj marker (old marker deleted) and the .template Target Path filename segment. .cproject is untouched. ' +
        'Refuses names with \\ / : * ? " < > |, whitespace, or the make/shell metacharacters $ = ` \' & ; (a project name feeds ${ProjName} — the generated makefile would otherwise be refused at build time). Guarded write — everything is backed up first and rolled back if any step fails.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          newName: { type: 'string', description: 'The new project name: a single safe path segment without make/shell metacharacters.' },
        },
        required: ['root', 'newName'],
      },
    },
    {
      name: 'mrvc_switch_project_type',
      description:
        'Convert a project between C and C++ (the extension\u2019s Project Type toggle): toggles the ccnature in .project; switching TO C++ also mirrors every C option onto its cpp twin and adds the C++ compiler inputType (a nature-only toggle would build C++ with no include paths and no linker script); switching back to C removes the C++ inputType (the mirrored values stay in place — extension parity). Guarded write.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          cpp: { type: 'boolean', description: 'true = convert to C++, false = convert back to C.' },
        },
        required: ['root', 'cpp'],
      },
    },
    {
      name: 'mrvc_list_linked_folders',
      description:
        'List the project\u2019s linked folders (.project linkedResources): link name, raw locationURI (PARENT-N-PROJECT_LOC macro form), resolved absolute path and whether the target directory currently exists on disk. STRICTLY read-only — no auto-repair of stale links, no writes.',
      inputSchema: {
        type: 'object',
        properties: { root: { type: 'string', description: PROJECT_ROOT_DESC } },
        required: ['root'],
      },
    },
    {
      name: 'mrvc_add_linked_folder',
      description:
        'Add a linked folder and wire it into the build exactly like the extension\u2019s Add command: "name" is the project-tree display name, "location" an ABSOLUTE path to an EXISTING directory (inside or outside the project; outside targets are stored in the PARENT-N-PROJECT_LOC macro form, so the project stays portable). ' +
        'The .cproject gets the include-path entries (C, assembler and — for a C++ project — the cpp compiler list, so C++ -I and IntelliSense see the link too), the link is excluded from the root source scan and a named sourceEntry is created. Refuses duplicate link names, relative paths and names with \\ / : * ? " < > |. Guarded write (.project + .cproject backed up, re-parsed after).',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          name: {
            type: 'string',
            minLength: 1,
            pattern: '^(?!.*[. ]$)[^\\\\/:*?"<>|\\x00-\\x1f]+$',
            description:
              'Link name shown in the project tree — the same safe-name rule as the extension\u2019s Add command: a single safe directory segment, no \\ / : * ? " < > | or control characters, no "."/"..", no trailing dot/space, no Windows reserved device names (CON.txt counts too), unique case-insensitively.',
          },
          location: { type: 'string', description: 'ABSOLUTE path of an existing directory to link.' },
        },
        required: ['root', 'name', 'location'],
      },
    },
    {
      name: 'mrvc_change_linked_folder_target',
      description:
        'Point an existing linked folder at a new directory (the extension\u2019s Change Target command): rewrites the .project locationURI in the PARENT-N-PROJECT_LOC macro form so the project stays portable. The link NAME is untouched, so every .cproject reference keeps working. ' +
        'Refuses targets that are, contain, or resolve through a link back to the project root; the target need not exist, but a missing/unreadable target is reported in the response (builds refuse on it until repaired — see mrvc_repair_project includeStaleLinks). Unknown link names are refused. Guarded write.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          name: { type: 'string', description: 'Link name to re-target (see mrvc_list_linked_folders).' },
          newTarget: { type: 'string', description: 'ABSOLUTE path of the new target directory.' },
        },
        required: ['root', 'name', 'newTarget'],
      },
    },
    {
      name: 'mrvc_remove_linked_folder',
      description:
        'Remove a linked folder by its link name and clean the .cproject references the same way the extension\u2019s Remove command does (include-path entries — C, assembler and, for a C++ project, the cpp compiler list — the named sourceEntry, the root-scan excluding token) — removing one that compiled sources still reference changes what gets built, so check mrvc_get_project_config / mrvc_audit_project afterwards. Unknown names are refused. Guarded write (whole transaction rolls back on failure).',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          name: { type: 'string', description: 'Link name to remove (see mrvc_list_linked_folders).' },
        },
        required: ['root', 'name'],
      },
    },
    {
      name: 'mrvc_build',
      description:
        'Build, clean or rebuild one MRS project headlessly. Build/rebuild regenerate the CDT-style makefiles from .cproject (byte-identical to the extension) and run the MRS-bundled make; clean runs make clean on the EXISTING makefile and is a deterministic no-op on a never-built project (extension parity — no regeneration, no toolchain needed). Rebuild = clean with the old makefile first (a failed clean aborts before building), then regenerate and build. Returns the exit code, the output tail and the produced artifact sizes. With configs:"all" it orchestrates every configuration listed in .cproject (index 0 is the active one): build = build each, first failure aborts; clean = clean each built configuration, failures do not stop; rebuild = the MRS ReBuild-All sequence (clean phase, then build each, first failure aborts). No download — hardware operations are not exposed.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          target: { type: 'string', enum: ['build', 'clean', 'rebuild'], description: 'Default build. rebuild = clean first, then build.' },
          configs: { type: 'string', enum: ['active', 'all'], description: 'Default active — the active configuration only. all — every configuration in .cproject (per-config model, toolchain and target follow each configuration).' },
          analysis: { type: 'boolean', description: 'Generate makefiles with GCC analysis instrumentation (-fstack-usage and -fdump-rtl-expand), enabling mrvc_stack_usage / mrvc_call_analysis on the build output (default false).' },
          jobs: { type: 'number', description: 'Parallel make jobs (default 8).' },
          timeoutSec: { type: 'number', description: 'Hard timeout per make invocation in seconds (default 600 / MRVC_MCP_BUILD_TIMEOUT_SEC, clamped 5–3600). A timed-out run reports ok:false with timedOut:true.' },
          mrsInstallPath: { type: 'string', description: 'Explicit MRS install root (overrides the environment variable).' },
        },
        required: ['root'],
      },
    },
    {
      name: 'mrvc_compile_file',
      description:
        'Compile ONE source file headlessly: regenerates the makefiles from .cproject (byte-identical to the extension) and runs the MRS-bundled make on that single object target — the headless shape of the extension\u2019s Compile Single File. ' +
        '"file" is the LOGIC path: project-relative, or under a linked folder (LinkName/sub/file.c). On Windows the path is matched case-insensitively and compiled under the ON-DISK spelling (the make rule names the disk casing, not the caller\'s). Refused for excluded files, unknown source extensions, a C++ file on a plain-C project, and stale-linked projects (same gate as mrvc_build). ' +
        'The result is returned here only — the extension\u2019s build record is not written.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          file: { type: 'string', description: 'Logic path of the source file (.c/.cpp/.cc/.cxx/.s/.S).' },
          configIndex: { type: 'number', description: 'Configuration row to build under (0 = the ACTIVE configuration). Default 0.' },
          timeoutSec: { type: 'number', description: 'Hard timeout for the make invocation in seconds (default 600, clamped 5–3600).' },
          mrsInstallPath: { type: 'string', description: 'Explicit MRS install root (overrides the environment variable).' },
        },
        required: ['root', 'file'],
      },
    },
    {
      name: 'mrvc_delete_output',
      description:
        'Delete build output directories — the extension\u2019s four Delete commands in one tool. scope "active" cleans the ACTIVE configuration\u2019s output directory; "all" covers every configuration in .cproject (the configuration name IS the directory name). ' +
        'keepImages:true spares only <target>.hex / <target>.bin per configuration and otherwise clears the whole directory contents. Nothing outside <project>/<config>/ is ever touched; a symlinked output directory is refused. No make, no toolchain needed.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          scope: { type: 'string', enum: ['active', 'all'], description: 'active = the active configuration only; all = every configuration.' },
          keepImages: { type: 'boolean', description: 'Keep <target>.hex / <target>.bin, delete everything else in the output directory(ies) (default false = delete the directories).' },
        },
        required: ['root', 'scope'],
      },
    },
    {
      name: 'mrvc_stack_usage',
      description:
        'Read the static stack-usage report of the ACTIVE configuration\u2019s build directory: per-function stack sizes from GCC .su files (a build with analysis:true is required to produce them). Returns the total own-size sum, dynamic-frame functions, and the top functions by stack size. Read-only.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          limit: { type: 'number', description: 'How many top functions to return (default 50, clamped 1–2000).' },
        },
        required: ['root'],
      },
    },
    {
      name: 'mrvc_call_analysis',
      description:
        'Read the function-call graph of the ACTIVE configuration\u2019s build directory from GCC -fdump-rtl-expand dumps (a build with analysis:true is required to produce them). Returns caller→callee edges. Read-only.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          limit: { type: 'number', description: 'How many edges to return (default 200, clamped 1–20000).' },
        },
        required: ['root'],
      },
    },
    {
      name: 'mrvc_get_build_log',
      description: 'Read the tail of the project\u2019s last full-build record (the same record the extension writes). Read-only.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          lines: { type: 'number', description: 'How many trailing lines to return (default 100).' },
        },
        required: ['root'],
      },
    },
    {
      name: 'mrvc_export_cmake',
      description:
        'Generate CMakeLists.txt in the project root from the current configuration. Refuses to overwrite an existing file unless overwrite is true.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          overwrite: { type: 'boolean', description: 'Replace an existing CMakeLists.txt (default false).' },
          mrsInstallPath: { type: 'string', description: 'Explicit MRS install root (overrides the environment variable).' },
        },
        required: ['root'],
      },
    },
    {
      name: 'mrvc_generate_intellisense_db',
      description:
        'Generate .vscode/compile_commands.json for the project with the exact per-file compile arguments (-I/-D) the build would use — including excluded-from-build files. Lets cpptools or an AI resolve headers and macros precisely.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          mrsInstallPath: { type: 'string', description: 'Explicit MRS install root (overrides the environment variable).' },
        },
        required: ['root'],
      },
    },
    {
      name: 'mrvc_flash',
      description:
        'Download the built firmware to the attached WCH chip via OpenOCD (on Windows a probe at CH375 index >= 1 goes through the native McuCompilerDll channel instead) (headless: no chip-mismatch dialog, no SDI printf pass, no firmware-upgrade prompt — the user\u2019s verified manual download covers the hardware setup). ' +
        'HARD GATE: refuses until the user has run Download in the MRVC extension at least once with the CURRENT .template parameters (MRVC records a receipt after a successful manual download; changing the parameters afterwards invalidates it), AND the plan to run must fingerprint-match the verified plan (address / firmware path / board cfg / verify / reset / openocd binary — deviations are refused naming the differing fields, with the recorded plan quoted). On Windows letter case in paths is not a deviation: the same project may be spelled with a different drive-letter or folder case than the manual download used. ' +
        'UNVERIFIED plans (receipt missing, stale, legacy, or not matching this plan): the tool refuses with needsUserConfirmation and the plan that awaits a decision — ask the user which way: run Download in the MRVC extension (writes the receipt) or allow this flash; only the user\u2019s explicit choice may send force: true. A successful forced flash records the receipt (an existing deviceId-bound receipt is preserved instead, noted in the response), so later silent flashes of the same plan need no confirmation; a failed one records nothing. force has no effect when the receipt already verifies the plan. ' +
        'The firmware target follows .template Target Path (missing files fall back to the project\u2019s own artifact) and the build must exist first.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          targetFile: { type: 'string', description: 'Firmware file to flash (absolute, or relative to the project root). Default: .template Target Path, else the project\u2019s own hex/bin. Must match the verified plan.' },
          address: { type: 'string', description: 'Flash address 0x00000000-form (default: .template Address, else inferred). Must match the verified plan.' },
          verify: { type: 'boolean', description: 'Verify after write (default true). Must match the verified plan.' },
          reset: { type: 'boolean', description: 'Reset run after the download (default true). Must match the verified plan.' },
          openocdPath: { type: 'string', description: 'OpenOCD binary override (the extension\u2019s mrvc.openocd.path setting equivalent). Must match the verified plan.' },
          openocdCfg: { type: 'string', description: 'Board cfg override (default: wch-riscv.cfg / wch-dual-core.cfg from the MRS install). Must match the verified plan.' },
          force: { type: 'boolean', description: 'Flash WITHOUT a verified receipt. Set only after the user explicitly chose to force (the refusal asked them to decide between forcing and a manual download).' },
          deviceId: { type: 'string', description: 'Target RV-mode WCH-Link stable deviceId from mrvc_list_wchlinks (e.g. "sn:<SERIAL>", "loc:<LOCATION>", or wlink/probe-rs "1a86:8010:<SERIAL>"; DAP-mode 1a86:8012 probes must be switched to RV mode first). Requires a full MounRiver Studio IDE installation; omitted uses legacy single-link behavior (or Windows sole RV index >= 1 native routing) unless the project has a saved binding (without a legacy-mode receipt), a multi-mode receipt, or multiDevice is true. Must match the verified receipt\u2019s deviceId when the receipt records one (exempt when the receipt has no deviceId).' },
          multiDevice: { type: 'boolean', description: 'Set true to enable multi-WCH-Link resolution (uses project binding or sole attached probe, refusing if multiple probes are attached); set false for legacy single-link behavior ignoring project binding files (on Windows with a full MRS IDE, a sole RV probe at CH375 index >= 1 still routes over its real index / native DLL while keeping legacy receipt semantics; if flash-verified.json is bound to a specific deviceId, multiDevice: false is refused unless the same physical probe is resolved; cannot be combined with deviceId). Requires a full MounRiver Studio IDE installation when enabled.' },
          mrsInstallPath: { type: 'string', description: 'Explicit MRS install root (overrides the environment variable).' },
        },
        required: ['root'],
      },
    },
    {
      name: 'mrvc_flash_all_wchlinks',
      description:
        'Batch-download the built firmware sequentially to ALL currently connected RV-mode (1a86:8010) WCH-Link probes (continues to the next probe if one fails; stops remaining probes only on client cancellation; DAP-mode 1a86:8012 probes are skipped and reported via dapSkipped / dapDevices after completion). ' +
        'Requires a full MounRiver Studio IDE installation (standalone toolchain packages are refused with reason "requires-ide"). ' +
        'HARD GATE: same verified-receipt gate as mrvc_flash (address / firmware path / board cfg / verify / reset / openocd binary must match the verified receipt, except deviceId is exempted because batch flashing intentionally targets all connected RV probes). ' +
        'UNVERIFIED plans refuse with needsUserConfirmation — only the user\u2019s explicit choice may send force: true. Never modifies wchlink-target.json.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          targetFile: { type: 'string', description: 'Firmware file to flash (absolute, or relative to the project root). Default: .template Target Path, else the project\u2019s own hex/bin. Must match the verified plan.' },
          address: { type: 'string', description: 'Flash address 0x00000000-form (default: .template Address, else inferred). Must match the verified plan.' },
          verify: { type: 'boolean', description: 'Verify after write (default true). Must match the verified plan.' },
          reset: { type: 'boolean', description: 'Reset run after the download (default true). Must match the verified plan.' },
          openocdPath: { type: 'string', description: 'OpenOCD binary override (the extension\u2019s mrvc.openocd.path setting equivalent). Must match the verified plan.' },
          openocdCfg: { type: 'string', description: 'Board cfg override (default: wch-riscv.cfg / wch-dual-core.cfg from the MRS install). Must match the verified plan.' },
          force: { type: 'boolean', description: 'Flash WITHOUT a verified receipt. Set only after the user explicitly chose to force (the refusal asked them to decide between forcing and a manual download).' },
          mrsInstallPath: { type: 'string', description: 'Explicit MRS install root (overrides the environment variable).' },
        },
        required: ['root'],
      },
    },
    {
      name: 'mrvc_power_off_reset',
      description:
        'Power-off reset via the WCH-Link rail (pow3v3/pow5v off → delay → on) — the reset path for chips whose NRST is repurposed by 1/2-wire debug. ' +
        'HARD GATE: refuses until the user has run Power-Off Reset in the MRVC extension once (Info view row / command palette) with the SAME rail voltage, delay and board cfg — MRVC records a marker-verified receipt (power-verified.json) after that manual sequence, and the requested plan must fingerprint-match it exactly. Only WCH-LinkE / DAPLink / LinkW can switch the rail — the plain WCH-Link is refused.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          voltage: { type: 'string', enum: ['3v3', '5v'], description: 'Rail to switch (default 3v3). Validated strictly: only the exact strings "3v3" and "5v" are accepted. Must match the verified power receipt.' },
          delayMs: { type: 'number', description: 'De-energised duration in ms, 0–10000 (default 100). Must match the verified power receipt.' },
          openocdPath: { type: 'string', description: 'OpenOCD binary override. Must match the verified power receipt.' },
          openocdCfg: { type: 'string', description: 'Board cfg override (default: wch-riscv.cfg / wch-dual-core.cfg from the MRS install). Must match the verified power receipt.' },
          deviceId: { type: 'string', description: 'Target RV-mode WCH-Link stable deviceId from mrvc_list_wchlinks (e.g. "sn:<SERIAL>", "loc:<LOCATION>", or "1a86:8010:<SERIAL>"; DAP-mode probes must switch to RV mode first). Requires a full MounRiver Studio IDE installation. Must match the verified power receipt\u2019s deviceId when the receipt records one (exempt when the receipt has no deviceId).' },
          multiDevice: { type: 'boolean', description: 'Set true to enable multi-WCH-Link resolution; set false for legacy single-link behavior ignoring project binding files (on Windows with a full MRS IDE, a sole RV probe at CH375 index >= 1 still routes over its real index / native DLL; if power-verified.json is bound to a specific deviceId, multiDevice: false is refused unless the same physical probe is resolved; cannot be combined with deviceId). Requires a full MounRiver Studio IDE installation when enabled.' },
          mrsInstallPath: { type: 'string', description: 'Explicit MRS install root (overrides the environment variable).' },
        },
        required: ['root'],
      },
    },
    {
      name: 'mrvc_set_power_output',
      description:
        'Switch the WCH-Link target power rail to 3.3 V or 5 V immediately (pow3v3/pow5v off → delay → on at the requested rail, each pass marker-verified). ' +
        'GATE: the user must have run Power-Off Reset in the MRVC extension at least once (MRVC records a marker-verified receipt after that manual sequence — rail operations stay anchored to that human go-ahead), and only WCH-LinkE / DAPLink / LinkW can switch the rail (the plain WCH-Link is refused). ' +
        'Note: this APPLIES the rail now — it does not latch a preference for later downloads; mrvc_flash\u2019s power steps follow their own verified plan.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: PROJECT_ROOT_DESC },
          rail: { type: 'string', enum: ['3v3', '5v'], description: 'The rail to apply ("3v3" or "5v"). Required — validated strictly against the verified Power-Off Reset receipt.' },
          delayMs: { type: 'number', description: 'De-energised duration in ms, 0–10000 (default 100).' },
          openocdPath: { type: 'string', description: 'OpenOCD binary override.' },
          openocdCfg: { type: 'string', description: 'Board cfg override (default: wch-riscv.cfg / wch-dual-core.cfg from the MRS install).' },
          deviceId: { type: 'string', description: 'Target RV-mode WCH-Link stable deviceId from mrvc_list_wchlinks (e.g. "sn:<SERIAL>", "loc:<LOCATION>", or "1a86:8010:<SERIAL>"; DAP-mode probes must switch to RV mode first). Requires a full MounRiver Studio IDE installation. Must match the verified power receipt\u2019s deviceId when the receipt records one (exempt when the receipt has no deviceId).' },
          multiDevice: { type: 'boolean', description: 'Set true to enable multi-WCH-Link resolution; set false for legacy single-link behavior ignoring project binding files (on Windows with a full MRS IDE, a sole RV probe at CH375 index >= 1 still routes over its real index / native DLL; if power-verified.json is bound to a specific deviceId, multiDevice: false is refused unless the same physical probe is resolved; cannot be combined with deviceId). Requires a full MounRiver Studio IDE installation when enabled.' },
          mrsInstallPath: { type: 'string', description: 'Explicit MRS install root (overrides the environment variable).' },
        },
        required: ['root', 'rail'],
      },
    },
    {
      name: 'mrvc_check_wchlink_firmware',
      description:
        'Check the attached WCH-Link\u2019s firmware version against the version the MRS install expects — a READ-ONLY FFI probe (OpenDevice / GetDeviceVersion / CloseDevice; MRVC never writes link firmware). ' +
        'Returns the link model and the current/expected version pair; state "upgrade-needed" carries the guidance (update with WCH-LinkUtility first — the IDE gates downloads on it).',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: 'Optional MRS project directory — when supplied and multi-device is active, uses its saved WCH-Link binding if deviceId is omitted.' },
          deviceId: { type: 'string', description: 'Target RV-mode WCH-Link stable deviceId from mrvc_list_wchlinks (e.g. "sn:<SERIAL>", "loc:<LOCATION>", or "1a86:8010:<SERIAL>"; DAP-mode probes must switch to RV mode first). Requires a full MounRiver Studio IDE installation.' },
          multiDevice: { type: 'boolean', description: 'Set true to enable multi-WCH-Link resolution; set false for legacy single-link behavior ignoring project binding files (on Windows with a full MRS IDE, a sole RV probe at CH375 index >= 1 still routes over its real index / native DLL; cannot be combined with deviceId). Requires a full MounRiver Studio IDE installation when enabled.' },
          mrsInstallPath: { type: 'string', description: 'Explicit MRS install root (overrides the environment variable).' },
        },
      },
    },
    {
      name: 'mrvc_list_wchlinks',
      description:
        'List connected WCH-Link debug probes: count/devices contain usable RV-mode (1a86:8010) probes with deviceIds (stable sn:<USB_SERIAL> or loc:<USB_LOCATION>, or transient non-persistable idx:<n> fallback when neither serial nor USB location is available), runtime index, paired serial port (COM / ttyACM / cu.usbmodem) and optional project binding; dapCount/dapDevices/hint report any probes currently in CMSIS-DAP mode (1a86:8012, must switch to RV mode first). ' +
        'Read-only: never opens debug sessions or modifies flash. Requires a full MounRiver Studio IDE installation (standalone toolchain packages refuse enumeration and return ok: false, multiLinkSupported: false, reason: "requires-ide", count: 0, devices: []).',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: 'Optional MRS project directory to also return its saved .vscode/mrvc/wchlink-target.json binding.' },
          mrsInstallPath: { type: 'string', description: 'Explicit MRS install root (overrides the environment variable).' },
        },
      },
    },
    {
      name: 'mrvc_list_project_templates',
      description:
        'List the project templates the MounRiver Studio (MRS) install offers to New Project — the SDK template tree <resources>/components/WCH/SDK/default/<ARCH>/<series>/<rtos>/<chip>.zip, grouped series → RTOS → chips. ' +
        'Read-only: nothing is written. Optional filters: series (name match, case-insensitive on Windows), rtos (name match, case-insensitive on Windows, requires series), chip (case-insensitive substring). ' +
        'When a filter matches nothing, available options are listed. Pass the returned series/rtos/chip spelling to mrvc_create_project.',
      inputSchema: {
        type: 'object',
        properties: {
          series: { type: 'string', description: 'Filter to one series by folder name (case-insensitive on Windows, e.g. CH32V307).' },
          rtos: { type: 'string', description: 'Filter to one RTOS folder by name (case-insensitive on Windows, e.g. NoneOS) — requires series.' },
          chip: { type: 'string', description: 'Filter chips by case-insensitive substring (e.g. CH585).' },
          mrsInstallPath: { type: 'string', description: 'Explicit MRS install root (overrides the environment variable).' },
        },
      },
    },
    {
      name: 'mrvc_create_project',
      description:
        'Create a new MRS project from an SDK template in a NEW folder <parentDir>/<name> — extract the template zip, then rename the project: the same sequence as the MRS New Project wizard. ' +
        'series / rtos / chip select the template (list them with mrvc_list_project_templates; letter case is ignored on Windows). ' +
        'artifactType "lib" creates a static-library project. parentDir must be an absolute path. ' +
        'It never overwrites: an existing target folder is refused. On success the result carries the project root — build it with mrvc_build. ' +
        'Creation takes a few seconds (the template extraction runs synchronously) and does not react to cancellation while it runs.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'New project name (also the folder name) — no spaces or path characters.' },
          parentDir: { type: 'string', description: 'ABSOLUTE path of the folder the project folder is created in (created when missing).' },
          series: { type: 'string', description: 'Template series folder, e.g. CH32V307 — as mrvc_list_project_templates spells it.' },
          rtos: { type: 'string', description: 'Template RTOS folder, e.g. NoneOS or FreeRTOS.' },
          chip: { type: 'string', description: 'Template chip, e.g. CH32V307RCT — the zip basename without .zip.' },
          artifactType: { type: 'string', enum: ['exe', 'lib'], description: 'exe = application project (default); lib = static library project.' },
          mrsInstallPath: { type: 'string', description: 'Explicit MRS install root (overrides the environment variable).' },
        },
        required: ['name', 'parentDir', 'series', 'rtos', 'chip'],
      },
    },
  ];
}

// ---------------------------------------------------------------- helpers --

/** a tool error; `extra` carries structured fields that are merged into the
 *  `{ ok: false, error }` body, so a client can branch without parsing the
 *  message (the unverified-flash refusal names its two ways forward this way) */
class ToolError extends Error {
  constructor(
    message: string,
    readonly extra?: Record<string, unknown>
  ) {
    super(message);
  }
}

/** the caller-named project directory (the tool contract) */
function toolRoot(args: Record<string, unknown>): string {
  const raw = typeof args['root'] === 'string' ? args['root'].trim() : '';
  if (!raw) throw new ToolError('root is required (the MRS project directory)');
  return path.resolve(raw);
}

/** the three-file contract alone — NO .cproject load. The audit tool must
 *  survive a damaged .cproject to report it as a structured finding
 *  (round16 P3 #79), so it runs this instead of requireCproject. */
function requireProjectContract(root: string): string {
  if (typeof root !== 'string' || !root.trim()) {
    throw new ToolError('root is required (the MRS project directory)');
  }
  const abs = path.resolve(root.trim());
  if (!isLegalProjectRoot(abs)) {
    throw new ToolError(
      `${abs} is not a legal MRS project — the directory must contain a *.wvproj marker, .project and .cproject (the three-file contract)`
    );
  }
  return abs;
}

/** validate + load; every project-taking tool starts here */
function requireCproject(root: string): Cproject {
  const abs = requireProjectContract(root);
  // repairProject:false — this load runs on EVERY tool (read-only ones
  // included) and must never auto-repair stale links as a side effect
  // (round14 P3.1: the default repair path rewrote .project on first open)
  const cp = Cproject.load(abs, { repairProject: false });
  // note: configuration names compose on-disk paths (output dir / flash
  // script / power logs) — Cproject.load itself REFUSES traversal shapes
  // ("unsafe configuration name"), so a poisoned .cproject cannot steer
  // these writes outside the project tree
  return cp;
}

/** round15 P2.1: with auto-repair off (round14 P3.1), scanSources silently
 *  SKIPS linked folders whose target does not exist — a copied EVT project
 *  would build/export/generate a compile database WITHOUT entire linked
 *  source trees (SRC/Startup, StdPeriphDriver, …) and still look successful.
 *  build/rebuild and the two export tools therefore refuse up-front and
 *  spell out the would-be repair; the fix itself stays with the extension's
 *  first-open auto-repair (the MCP layer never writes project files).
 *  `clean` is not gated — it never scans sources. */
function requireLinkedTargets(root: string): void {
  // the same exemption semantics as the scan gate: links excluded from the
  // build (root token, no paired named entry) or logically removed do not
  // participate, so their missing targets must not block (v0.3.8 review M7)
  const cp = Cproject.load(root, { repairProject: false });
  const rootEntry = cp.sourceEntries.find((e) => e.name === '');
  const excluded = new Set((rootEntry?.excluding ?? []).map((t) => foldPathOnPlatform(t)));
  const named = new Set(cp.sourceEntries.filter((e) => e.name !== '').map((e) => foldPathOnPlatform(e.name)));
  const removedFolders = new Set(
    listRemovedResources(root)
      .filter((r) => r.isFolder)
      .map((r) => foldPathOnPlatform((r.parentLogic ? r.parentLogic + '/' : '') + r.name))
  );
  const stale = staleLinkedFolders(root).filter((s) => {
    const k = foldPathOnPlatform(s.name);
    if (removedFolders.has(k)) return false;
    if (excluded.has(k) && !named.has(k)) return false;
    return true;
  });
  if (!stale.length) return;
  const detail = stale
    .map((s) => `"${s.name}" -> ${s.locationUri}${s.suggestedFix ? ` (repairable to ${s.suggestedFix})` : ''}`)
    .join('; ');
  throw new ToolError(
    `stale linked folder(s) — their targets do not exist on disk, so a build/scan would silently skip them: ${detail}. ` +
      'Repair headlessly with mrvc_repair_project (includeStaleLinks: true) and retry — or open the project once in the MRVC extension (its first-open pass repairs stale links automatically).'
  );
}

/** Whether `requested` names the install root `installRoot` (round16 P2 #4).
 *  BOTH sides go through path.resolve first, so a forward-slash spelling, a
 *  trailing separator and a trailing "\." are the same directory as the
 *  canonical one. A requested path UNDER the root is accepted when it is the
 *  recognized resources layer locateLayout climbs from
 *  (<root>/resources/app/resources/<layer>; macOS: <app>/Contents/...), i.e.
 *  exactly the shape locateLayout itself resolves to this root. */
function sameInstallPath(requested: string, installRoot: string): boolean {
  const req = path.resolve(requested);
  const root = path.resolve(installRoot);
  const reqF = foldPathOnPlatform(req);
  const rootF = foldPathOnPlatform(root);
  if (reqF === rootF) return true;
  const sep = rootF.endsWith(path.sep) ? '' : path.sep;
  if (!reqF.startsWith(rootF + sep)) return false;
  // the resources layer: locateLayout recognizes it by its OWN manifest and
  // climbs four dirnames (macOS: to Contents, whose parent is the .app)
  try {
    if (!fs.existsSync(path.join(req, 'components', 'WCH', 'manifest.json'))) return false;
  } catch {
    return false;
  }
  const up = path.dirname(path.dirname(path.dirname(path.dirname(req))));
  return foldPathOnPlatform(up) === rootF || foldPathOnPlatform(path.dirname(up)) === rootF;
}

/** explicit argument > MRVC_MRS_INSTALL_PATH > conventional locations > the
 *  locations recorded in an EXPORTED copy's marker (the headless copy cannot
 *  read VS Code settings, so Export AI MCP Server stamps them into the marker —
 *  only reached when nothing was named explicitly: an explicit path is
 *  validated STRICTLY and never silently redirected — locateInstall would
 *  fall back to a conventional install when the requested path fails, and an
 *  AI that named a path must get a structured error instead). */
function resolveInstall(explicit?: string): MrsInstall | null {
  const requested = explicit?.trim() || process.env['MRVC_MRS_INSTALL_PATH']?.trim() || '';
  if (requested) {
    const tc = checkToolchainPath(requested);
    if (tc.ok && tc.install) return tc.install;
  }
  const install = locateInstall(requested || undefined);
  if (!install) {
    if (!requested) {
      const rec = readExportRecord(__dirname);
      if (rec) {
        const fromRecord = installFromRecord(rec);
        if (fromRecord) return fromRecord;
      }
    }
    return null;
  }
  if (requested && !sameInstallPath(requested, install.root)) {
    throw new ToolError(
      `the requested MRS install path is not a valid install: ${requested} — it has no MRS resources layer; ` +
        `locateInstall resolved ${install.root} instead`
    );
  }
  return install;
}

/** one string argument, trimmed ('' when absent or not a string) */
function templateKeyArg(args: Record<string, unknown>, key: string): string {
  return typeof args[key] === 'string' ? (args[key] as string).trim() : '';
}

/** resolve the install and scan its SDK templates — the two steps both
 *  new-project tools share, each with its structured "nothing to offer"
 *  error (a standalone toolchain root resolves fine but ships no
 *  templates, which is not the caller's fault and must not read as one).
 *  Returns the catalog AND the install so a caller never resolves the
 *  install a second time */
function loadTemplateCatalog(args: Record<string, unknown>): { catalog: SdkTemplates; install: MrsInstall } {
  const install = resolveInstall(templateKeyArg(args, 'mrsInstallPath'));
  if (!install) throw new ToolError('no valid MRS install found (see mrvc_get_install_info)');
  const catalog = scanTemplates(install.resourcesDir);
  if (catalog.series.size === 0) {
    throw new ToolError(
      'no MRS project templates were found under "' + sdkRoot(install.resourcesDir) +
        '" — this installation has no "components/WCH/SDK/default" template tree ' +
        '(standalone toolchain installs and trimmed IDEs ship without one)'
      );
    }
  return { catalog, install };
}

/** the SDK template the caller selected — always the catalog's own
 *  TemplateChip (its spelling is what the response quotes), found by exact
 *  series / rtos / chip. Comparison folds case only where paths do
 *  (Windows): the names are SDK folder names, not identifiers a caller
 *  must memorise. Near misses list what exists so the caller corrects
 *  itself in one step instead of guessing. */
function matchProjectTemplate(catalog: SdkTemplates, series: string, rtos: string, chip: string): TemplateChip {
  if (!series || !rtos || !chip) {
    throw new ToolError('series, rtos and chip are required — list them with mrvc_list_project_templates');
  }
  const seriesName = [...catalog.series.keys()].find((s) => foldPathOnPlatform(s) === foldPathOnPlatform(series));
  const osMap = seriesName ? catalog.series.get(seriesName) : undefined;
  if (!osMap) {
    throw new ToolError(`unknown series "${series}" — available: ${[...catalog.series.keys()].sort().join(', ')}`);
  }
  const osName = [...osMap.keys()].find((o) => foldPathOnPlatform(o) === foldPathOnPlatform(rtos));
  const chips = osName ? osMap.get(osName) : undefined;
  if (!chips) {
    throw new ToolError(`unknown rtos "${rtos}" for series ${seriesName} — available: ${[...osMap.keys()].sort().join(', ')}`);
  }
  const hit = chips.find((c) => foldPathOnPlatform(c.chip) === foldPathOnPlatform(chip));
  if (!hit) {
    throw new ToolError(`unknown chip "${chip}" for ${seriesName}/${osName} — available: ${chips.map((c) => c.chip).sort().join(', ')}`);
  }
  return hit;
}

/** everything the flash plan is built from, resolved and validated — no
 *  disk write, no hardware. The unverified refusal reuses it to show the
 *  user the plan they are being asked to approve. */
interface FlashPlanInputs {
  install: MrsInstall;
  tpl: ReturnType<typeof readTemplate>;
  openocd: string;
  boardCfg: string;
  fw: { file: string; note: string };
  buildDir: string;
  address: string;
  verify: boolean;
  reset: boolean;
  eraseAll: boolean;
  banks: number;
}

function flashPlanInputs(args: Record<string, unknown>, root: string, cp: Cproject): FlashPlanInputs {
  const install = resolveInstall(typeof args['mrsInstallPath'] === 'string' ? String(args['mrsInstallPath']) : undefined);
  if (!install) throw new ToolError('no valid MRS install found (see mrvc_get_install_info)');
  // openocdPath mirrors the extension's mrvc.openocd.path setting — the
  // verified receipt records whichever binary the manual download ran, so
  // a custom-path user aligns by passing the same value here (round5 P2)
  const openocd =
    typeof args['openocdPath'] === 'string' && args['openocdPath'].trim()
      ? path.resolve(args['openocdPath'].trim())
      : install.openocdExe;
  if (!fs.existsSync(openocd)) throw new ToolError(`openocd not found: ${openocd}`);
  const boardCfg = selectBoardCfgHeadless(install, root, cp, typeof args['openocdCfg'] === 'string' ? args['openocdCfg'] : undefined);
  if (!fs.existsSync(boardCfg)) throw new ToolError(`board cfg not found: ${boardCfg}`);
  const tpl = readTemplate(root);
  const fw = resolveFirmware(root, cp, tpl, typeof args['targetFile'] === 'string' ? args['targetFile'] : undefined);
  const sourcePaths = [...scanSources(cp).values()].flat().map((f) => f.fullpath);
  const address =
    (typeof args['address'] === 'string' && args['address'].trim()) ||
    (tpl.values['Address'] ?? '').trim() ||
    inferFlashAddress(sourcePaths) ||
    '0x00000000';
  return {
    install,
    tpl,
    openocd,
    boardCfg,
    fw,
    buildDir: path.join(root, cp.configName),
    address,
    verify: args['verify'] !== false,
    reset: args['reset'] !== false,
    eraseAll: String(tpl.values['Erase All'] ?? '').trim().toLowerCase() === 'true',
    banks: isDualCoreProject(root) ? 2 : 1,
  };
}

/** the plan in plain fields — what the user is asked to approve */
function describeFlashPlanInputs(i: FlashPlanInputs, deviceId?: string): Record<string, unknown> {
  return {
    firmware: i.fw.file,
    address: i.address,
    verify: i.verify,
    reset: i.reset,
    eraseAll: i.eraseAll,
    banks: i.banks,
    boardCfg: i.boardCfg,
    openocd: i.openocd,
    ...(deviceId ? { deviceId } : {}),
  };
}

/** Upfront argument checks shared by every multi-WCH-Link-aware tool, before
 *  any receipt gate:
 *  - conflicting `{ deviceId, multiDevice: false }` — so callers never get
 *    asked to confirm `force: true` only to fail afterwards (0.4.1 R8 P3-3);
 *  - wrong value types — a non-boolean `multiDevice` or non-string `deviceId`
 *    used to read as "not set" and was silently rerouted through the saved
 *    binding / receipt instead of being refused. */
function assertNoMultiDeviceArgConflict(args: Record<string, unknown>): void {
  const multiRaw = args['multiDevice'];
  if (multiRaw !== undefined && multiRaw !== null && typeof multiRaw !== 'boolean') {
    throw new ToolError(
      `multiDevice must be a boolean (got ${JSON.stringify(multiRaw)}); pass true to enable multi-WCH-Link resolution or false for legacy single-link mode`,
      { reason: 'invalid-args', parameter: 'multiDevice' }
    );
  }
  const deviceRaw = args['deviceId'];
  if (deviceRaw !== undefined && deviceRaw !== null && typeof deviceRaw !== 'string') {
    throw new ToolError(
      `deviceId must be a string such as "sn:<SERIAL>", "loc:<LOCATION>" or "1a86:8010:<SERIAL>" (got ${JSON.stringify(deviceRaw)}); call mrvc_list_wchlinks for the ids`,
      { reason: 'invalid-args', parameter: 'deviceId' }
    );
  }
  const explicitDeviceId = typeof deviceRaw === 'string' ? deviceRaw.trim() : '';
  if (args['multiDevice'] === false && explicitDeviceId) {
    throw new ToolError(
      'conflicting parameters: cannot pass both deviceId and multiDevice: false — omit multiDevice (or set multiDevice: true) to target a specific WCH-Link, or omit deviceId to force legacy single-link mode',
      { reason: 'conflicting-args', deviceId: explicitDeviceId }
    );
  }
}

/** Whether the caller's arguments (plus any same-machine receipt routing
 *  metadata) activate multi-WCH-Link per-device locking rather than the legacy
 *  global lock + `serializeHardware` queue.
 *
 *  R10-P3-3 / R11-nit-2:
 *  - Explicit `deviceId` / `multiDevice: true`, a saved `wchlink-target.json`
 *    binding (without a `linkMode: 'legacy'` receipt), or a same-machine
 *    receipt carrying `deviceId` or `linkMode: 'multi'` returns `true` (per-
 *    device lock, bypassing `serializeHardware`).
 *  - `multiDevice: false`, `linkMode: 'legacy'` receipts without `deviceId`,
 *    and unbound plain calls without a `deviceId`/`linkMode: 'multi'` receipt
 *    intentionally keep the conservative global lock at lock-selection time
 *    (no upfront enumeration before taking the lock), even if
 *    `resolveMcpWchLink` later best-effort routes a sole Windows RV probe at
 *    CH375 index >= 1 over native DLL (when only one RV probe is attached there
 *    is no second RV probe to run concurrently). */
function wantsMultiLinkInArgs(name: string, args: Record<string, unknown>): boolean {
  if (args['multiDevice'] === false) return false;
  if (typeof args['deviceId'] === 'string' && args['deviceId'].trim()) return true;
  if (args['multiDevice'] === true) return true;
  if (typeof args['root'] === 'string' && args['root'].trim()) {
    try {
      // M-4: mirror `resolveMcpWchLink` on standalone toolchains — implicit
      // binding/receipt metadata falls back to legacy single-link mode when no
      // full MRS IDE is installed, so stay on `serializeHardware` + global lock.
      const install = resolveInstall(typeof args['mrsInstallPath'] === 'string' ? args['mrsInstallPath'] : undefined);
      if (!isMultiLinkEffective(true, install).enabled) return false;
      const root = path.resolve(args['root'].trim());
      const receiptCtx =
        name === 'mrvc_flash'
          ? readRoutingFlashReceiptCtx(root)
          : name === 'mrvc_power_off_reset' || name === 'mrvc_set_power_output'
            ? readRoutingPowerReceiptCtx(root)
            : undefined;
      if (receiptCtx?.hasPlan && receiptCtx.linkMode === 'legacy' && !receiptCtx.deviceId) {
        return false;
      }
      if (receiptCtx?.hasPlan && (Boolean(receiptCtx.deviceId) || receiptCtx.linkMode === 'multi')) {
        return true;
      }
      return readWchLinkBinding(root) !== null;
    } catch {
      return false;
    }
  }
  return false;
}

interface McpResolvedLink {
  multi: boolean;
  device?: WchLinkDevice;
  deviceId?: string;
  linkIndex?: number;
  adapterSerial?: string;
  useNativeDll: boolean;
  deviceCount: number;
}

/** Tracks whether `callTool` already acquired the legacy global link lock for
 *  the current invocation so `withMcpDeviceLock` never double-acquires OR leaves
 *  a fallback call unlocked (0.4.1 P2-2 / P2-4). */
const globalLockHeldStore = new AsyncLocalStorage<boolean>();

/** Resolve the target WCH-Link for an MCP hardware tool call.
 *
 *  Routing rules (0.4.1 P2-2 / R8-P2-1 / R9-P2-1 / R11-nit-2):
 *  - Explicit `deviceId` or `multiDevice: true` always requires a full MRS IDE
 *    installation (refuses standalone toolchains with `requires-ide`).
 *  - A disk `wchlink-target.json` binding or a same-machine receipt carrying
 *    `deviceId` or `linkMode: 'multi'` smoothly falls back to legacy single-
 *    link mode on a standalone toolchain; on a full IDE install it resolves via
 *    `enumerateWchLinks` + `resolveTargetWchLink` (R5-P2-1).
 *  - Explicit `multiDevice: false`, `linkMode: 'legacy'` receipts without
 *    `deviceId`, or plain calls without binding/multi receipt use legacy
 *    single-link mode (on Windows with a full MRS IDE, `resolveLegacyOrSoleWinIndexGt0`
 *    performs a best-effort check so a sole RV probe at CH375 index >= 1 still
 *    routes through its real index / native DLL). */
async function resolveMcpWchLink(
  install: MrsInstall,
  args: Record<string, unknown>,
  projectRoot?: string,
  receiptCtx?: { hasPlan: boolean; deviceId?: string | null; linkMode?: 'legacy' | 'multi' },
  requireOpenOcdSerial = true
): Promise<McpResolvedLink> {
  const explicitDeviceId = typeof args['deviceId'] === 'string' ? args['deviceId'].trim() : '';
  assertNoMultiDeviceArgConflict(args);
  // R8-P2-1 / R9-P2-1 (mirroring extension R7-P2-4): on Windows with a full
  // MRS IDE, whenever a plain/legacy call (including explicit multiDevice:false)
  // would otherwise default to index 0, best-effort check whether the ONLY
  // attached RV WCH-Link sits at CH375 index >= 1 (e.g. index 0 occupied by a
  // DAP probe or unrelated CH375 device). OpenOCD hardcodes index 0 and would
  // fail; routing through the probe's real index / native DLL succeeds.
  const resolveLegacyOrSoleWinIndexGt0 = async (): Promise<McpResolvedLink> => {
    if (process.platform === 'win32' && isMultiLinkEffective(true, install).enabled) {
      const sig = currentCall.getStore();
      if (sig?.aborted) throw new ToolError(CANCELLED_MESSAGE);
      try {
        const probeEnum = await enumerateWchLinks(install, 'win32', sig);
        if (sig?.aborted) throw new ToolError(CANCELLED_MESSAGE);
        if (!probeEnum.error && probeEnum.devices.length === 1 && probeEnum.devices[0].index >= 1) {
          const sole = probeEnum.devices[0];
          return {
            multi: true,
            device: sole,
            deviceId: sole.deviceId,
            linkIndex: sole.index,
            useNativeDll: true,
            deviceCount: 1,
          };
        }
      } catch (e) {
        if (e instanceof ToolError) throw e;
        // best-effort fallback to legacy single-link mode
      }
    }
    return { multi: false, useNativeDll: false, deviceCount: 0 };
  };
  if (args['multiDevice'] === false) {
    return resolveLegacyOrSoleWinIndexGt0();
  }
  const multiFlag = args['multiDevice'] === true;
  const binding = projectRoot ? readWchLinkBinding(projectRoot) : null;
  // R6-P2-1: when the verified receipt explicitly recorded `linkMode: 'legacy'`
  // (written by the extension with `mrvc.wchlink.multiDevice = false`) without
  // a `deviceId`, keep plain calls on legacy single-link mode so MCP targets
  // the same physical probe as the extension (even if a stale binding exists on
  // disk). Receipts with `linkMode: 'multi'` (single-probe fallback while
  // multiDevice=true) or legacy pre-0.4.1 receipts without `linkMode` continue
  // to route via binding/enumeration (R5-P2-1).
  if (!explicitDeviceId && !multiFlag && receiptCtx?.hasPlan && receiptCtx.linkMode === 'legacy' && !receiptCtx.deviceId) {
    return resolveLegacyOrSoleWinIndexGt0();
  }
  // R3-P2-1 defense-in-depth: if an older receipt on disk recorded a `deviceId`
  // even though no `wchlink-target.json` exists, honor it on IDE installs so
  // plain `mrvc_flash` / `mrvc_power_off_reset` calls still resolve that probe
  // instead of failing unconditionally with `differing: deviceId`.
  // R7-P2-2: an unbound receipt explicitly tagged `linkMode: 'multi'` must also
  // enter multi-device resolution (enumerating real index / native DLL / refusing
  // ambiguity) instead of short-circuiting to zero-enum legacy index 0.
  const receiptDeviceId = receiptCtx?.hasPlan && receiptCtx.deviceId ? receiptCtx.deviceId : '';
  const receiptMulti = Boolean(receiptCtx?.hasPlan && receiptCtx.linkMode === 'multi');
  if (!explicitDeviceId && !multiFlag && !binding && !receiptDeviceId && !receiptMulti) {
    return resolveLegacyOrSoleWinIndexGt0();
  }
  const explicitMulti = Boolean(explicitDeviceId) || multiFlag;
  if (!isMultiLinkEffective(true, install).enabled) {
    if (!explicitMulti) {
      // Stale wchlink-target.json (or legacy receipt deviceId) on a standalone
      // toolchain: mirror extension's graceful fallback to single-link mode.
      return { multi: false, useNativeDll: false, deviceCount: 0 };
    }
    throw new ToolError(
      'multi-WCH-Link support requires a full MounRiver Studio IDE installation (standalone toolchain packages only support default single-link mode)',
      { reason: 'requires-ide', installKind: install.kind }
    );
  }
  const signal = currentCall.getStore();
  if (signal?.aborted) throw new ToolError(CANCELLED_MESSAGE);
  const enumRes = await enumerateWchLinks(install, process.platform, signal);
  if (signal?.aborted) throw new ToolError(CANCELLED_MESSAGE);
  if (enumRes.error && enumRes.devices.length === 0) {
    throw new ToolError(`failed to enumerate WCH-Link probes: ${enumRes.error}`, {
      reason: 'enum-failed',
    });
  }
  const devices = enumRes.devices;
  const dapDevices = enumRes.dapDevices ?? [];
  const res = resolveTargetWchLink(devices, {
    explicitDeviceId: explicitDeviceId || undefined,
    projectBinding: binding,
    projectDeviceId: !binding ? (receiptDeviceId || undefined) : undefined,
  });
  if (!res.ok) {
    const summary = devices.map((d) => ({
      deviceId: d.deviceId,
      index: d.index,
      label: d.label,
      serialPort: d.serialPort ?? null,
    }));
    // R7-P3-1 (Rule #1): ONLY surface DAP probes / switch hints when ZERO RV-mode
    // WCH-Links are connected; when active RV probes exist, ignore DAP probes.
    const includeDap = devices.length === 0 && dapDevices.length > 0;
    const dapSummary = includeDap
      ? dapDevices.map((d) => ({
          deviceId: d.deviceId,
          index: d.index,
          label: d.label,
          mode: 'dap' as const,
        }))
      : [];
    const dapHint = !includeDap ? '' : formatDapSwitchGuidance(dapDevices, 'inline');
    if (res.reason === 'none') {
      throw new ToolError(`no RV-mode WCH-Link probe is connected${dapHint} — connect one and retry (or call mrvc_list_wchlinks)`, {
        reason: 'no-link',
        devices: summary,
        ...(dapSummary.length ? { dapDevices: dapSummary } : {}),
      });
    }
    if (res.reason === 'not-found') {
      const legacyHint = !explicitDeviceId && binding ? ', or pass multiDevice: false for legacy single-link mode' : '';
      throw new ToolError(
        `bound/requested WCH-Link "${res.requestedId ?? ''}" is not currently connected${dapHint} — call mrvc_list_wchlinks to see available devices${legacyHint}`,
        {
          reason: 'not-found',
          requestedDeviceId: res.requestedId ?? null,
          devices: summary,
          ...(dapSummary.length ? { dapDevices: dapSummary } : {}),
        }
      );
    }
    throw new ToolError(
      `multiple WCH-Link probes (${devices.length}) are connected — pass deviceId explicitly (from mrvc_list_wchlinks) or bind the project first`,
      { reason: 'ambiguous', devices: summary }
    );
  }
  const dev = res.device;
  const isWin = process.platform === 'win32';
  const useNativeDll = isWin && dev.index >= 1;
  const posixSer = resolvePosixAdapterSerial(dev, devices.length);
  if (!isWin && requireOpenOcdSerial && !posixSer.ok) {
    throw new ToolError(posixSer.message, { reason: posixSer.reason });
  }
  const adapterSerial = posixSer.ok ? posixSer.adapterSerial : undefined;
  return {
    multi: true,
    device: dev,
    deviceId: dev.deviceId,
    linkIndex: dev.index,
    adapterSerial,
    useNativeDll,
    deviceCount: devices.length,
  };
}

/** Extract routing metadata (`deviceId` / `linkMode`) from a same-machine,
 *  well-formed on-disk flash receipt even when `.template` changed and caused
 *  `checkFlashAck` to report `stale` (0.4.1 R7-P2-3). Never bypasses the gate. */
function readRoutingFlashReceiptCtx(
  root: string
): { hasPlan: boolean; deviceId?: string | null; linkMode?: 'legacy' | 'multi' } | undefined {
  const ack = readFlashAck(root);
  if (!ack || ack.corrupt || !ack.plan || ack.machine !== machineId()) return undefined;
  const deviceId = ack.plan.deviceId && !isTransientIndexDeviceId(ack.plan.deviceId) ? ack.plan.deviceId : undefined;
  return { hasPlan: true, deviceId, linkMode: ack.plan.linkMode };
}

/** Extract routing metadata (`deviceId` / `linkMode`) from a same-machine,
 *  well-formed on-disk power receipt (0.4.1 R8 P3-1). */
function readRoutingPowerReceiptCtx(
  root: string
): { hasPlan: boolean; deviceId?: string | null; linkMode?: 'legacy' | 'multi' } | undefined {
  const ack = readPowerAck(root);
  if (!ack || ack.corrupt || !ack.plan || ack.machine !== machineId()) return undefined;
  const deviceId = ack.plan.deviceId && !isTransientIndexDeviceId(ack.plan.deviceId) ? ack.plan.deviceId : undefined;
  return { hasPlan: true, deviceId, linkMode: ack.plan.linkMode };
}

/** Shared DAP-to-RV switching guidance text so every MCP error/hint/note states
 *  the exact preconditions: one-click native switch in MRVC requires exactly 1
 *  non-CH549 DAP probe with CommunicationLib available; >=2 DAP probes must
 *  disconnect extras first or use MounRiver Studio (R10-P3-4 / R10-P3-5). */
function formatDapSwitchGuidance(
  dapDevices: ReadonlyArray<Pick<WchLinkDevice, 'deviceId'>>,
  style: 'inline' | 'standalone' | 'list' | 'batch-skipped',
  hasRvProbes = false
): string {
  if (dapDevices.length === 0) return '';
  const ids = dapDevices.map((d) => d.deviceId).join(', ');
  if (style === 'inline') {
    return dapDevices.length === 1
      ? ` (the only connected WCH-Link [${dapDevices[0].deviceId}] is in DAP mode [1a86:8012] — ask the user whether to switch it to RV mode [1a86:8010] first; one-click native switch in MRVC "Select WCH-Link Debugger" / Download requires exactly 1 non-CH549 DAP probe with CommunicationLib available, or use MounRiver Studio)`
      : ` (${dapDevices.length} probes detected in DAP mode [1a86:8012]: ${ids} — leave only the single target non-CH549 DAP probe connected to switch in MRVC [requires CommunicationLib], or switch to RV mode [1a86:8010] in MounRiver Studio first)`;
  }
  if (style === 'standalone') {
    return dapDevices.length === 1
      ? `No RV-mode WCH-Link found, but the only connected WCH-Link (${dapDevices[0].deviceId}) is in DAP mode (1a86:8012) — ask the user whether to switch it to RV mode (1a86:8010) first (one-click native switch in MRVC "Select WCH-Link Debugger" / Download requires exactly 1 non-CH549 DAP probe with CommunicationLib available; legacy CH549 probes require MounRiver Studio).`
      : `No RV-mode WCH-Link found, but ${dapDevices.length} WCH-Link probes are in DAP mode (1a86:8012: ${ids}) — leave only the single target non-CH549 DAP probe connected to switch in MRVC ("Select WCH-Link Debugger" / Download, requires CommunicationLib), or switch them to RV mode (1a86:8010) in MounRiver Studio first.`;
  }
  if (style === 'list') {
    if (dapDevices.length === 1) {
      // R11-P3-4: when >=1 RV probe is connected, Download never prompts for DAP
      // (product Rule #3); only "Select WCH-Link Debugger" surfaces DAP items.
      const entryPoint = hasRvProbes
        ? `MRVC's "Select WCH-Link Debugger"`
        : `MRVC's "Select WCH-Link Debugger" / Download prompt`;
      return `1 WCH-Link probe (${dapDevices[0].deviceId}) is currently in DAP mode (1a86:8012) and cannot flash RISC-V chips until switched to RV mode (1a86:8010) — one-click native switch in ${entryPoint} requires exactly 1 non-CH549 DAP probe with CommunicationLib available (legacy CH549 probes require MounRiver Studio).`;
    }
    return `${dapDevices.length} WCH-Link probes are currently in DAP mode (1a86:8012: ${ids}) and cannot flash RISC-V chips until switched to RV mode (1a86:8010) — leave only the single target non-CH549 DAP probe connected to switch in MRVC (requires CommunicationLib), or switch in MounRiver Studio.`;
  }
  // batch-skipped
  return dapDevices.length === 1
    ? `Skipped 1 WCH-Link probe in DAP mode (${dapDevices[0].deviceId}) — to include it, switch it to RV mode (1a86:8010) first (one-click native switch in MRVC "Select WCH-Link Debugger" requires exactly 1 non-CH549 DAP probe with CommunicationLib available; legacy CH549 probes require MounRiver Studio).`
    : `Skipped ${dapDevices.length} WCH-Link probes in DAP mode (${ids}) — to include them, leave only one target non-CH549 DAP probe connected to switch in MRVC (requires CommunicationLib), or switch to RV mode (1a86:8010) in MounRiver Studio.`;
}

/** Best-effort DAP-only diagnosis after a legacy MCP hardware failure (R6-P3-8).
 *  Strict product rule: ONLY reports DAP when ZERO RV-mode WCH-Links are
 *  connected (if an active RV probe exists, returns null with zero interference). */
async function bestEffortDapOnlyHint(
  install: MrsInstall,
  signal?: AbortSignal
): Promise<{
  dapDevices: Array<{ deviceId: string; index: number; label: string; mode: 'dap' }>;
  hint: string;
} | null> {
  if (!isMultiLinkEffective(true, install).enabled || signal?.aborted) return null;
  try {
    const enumRes = await enumerateWchLinks(install, process.platform, signal);
    const dapDevices = enumRes.dapDevices ?? [];
    if (enumRes.devices.length > 0 || dapDevices.length === 0) return null;
    const summary = dapDevices.map((d) => ({
      deviceId: d.deviceId,
      index: d.index,
      label: d.label,
      mode: 'dap' as const,
    }));
    const hint = formatDapSwitchGuidance(dapDevices, 'standalone');
    return { dapDevices: summary, hint };
  } catch {
    return null;
  }
}

/** Acquire a per-device cross-process lock for an MCP hardware operation when
 *  multi-link mode is active, or fall back to acquiring the global lock if
 *  `callTool` delegated locking to the handler (0.4.1 P2-2 / P2-4). */
async function withMcpDeviceLock<T>(
  toolName: string,
  target: McpResolvedLink,
  projectRoot: string | undefined,
  fn: () => Promise<T>
): Promise<T> {
  // If `callTool` already acquired the legacy global link lock for this call
  // (e.g. a plain call that later matched a historical receipt `deviceId`), the
  // global lock already excludes every device lock and every other process —
  // never attempt a conflicting per-device lock on top of our own global lock.
  if (globalLockHeldStore.getStore() === true) return fn();
  const deviceId = target.multi ? target.deviceId : undefined;
  const lock = tryAcquireLinkLock({ owner: `mcp:${toolName}`, deviceId, projectRoot });
  if (!lock.acquired) {
    const holder = lock.owner ? ` (${lock.owner}${lock.pid ? `, pid ${lock.pid}` : ''})` : '';
    const msg =
      lock.reason === 'held'
        ? `another WCH-Link operation is already in progress${holder}; retry after it finishes (lock: ${lock.lockPath})`
        : `cannot acquire WCH-Link lock (${lock.lockPath}): ${lock.error ?? lock.reason}`;
    throw new ToolError(msg);
  }
  try {
    return await fn();
  } finally {
    lock.handle.release();
  }
}

/** the refusal that asks the user how to proceed with an UNVERIFIED plan:
 *  verify it by a manual download in the extension, or allow this one flash
 *  (`force`). The AI client relays the question — nothing reaches hardware
 *  before the user has chosen — and the structured fields let it branch
 *  without parsing the message. `plan` is the plan awaiting the decision,
 *  omitted when it cannot even be named. */
function unverifiedFlashError(
  message: string,
  unverified: 'missing' | 'stale' | 'legacy' | 'mismatch',
  plan?: Record<string, unknown>,
  toolName = 'mrvc_flash',
  opts?: {
    forcePreservesBoundReceipt?: boolean;
    forcePreserveMode?: 'legacy' | 'standalone' | 'non-bound-multi' | 'batch-bound';
  }
): ToolError {
  // R14-P3-4 / R15-P3-7..9: whenever force:true will preserve an existing
  // bound receipt instead of overwriting it, state that accurately instead of
  // promising silent subsequent calls.
  const mode = opts?.forcePreserveMode ?? 'legacy';
  const forceReceiptNote = opts?.forcePreservesBoundReceipt
    ? mode === 'standalone'
      ? '(a forced flash on a standalone toolchain preserves the existing deviceId-bound receipt and does not overwrite it, so repeated identical calls will still require confirmation — re-run Download in the MRVC extension in legacy mode or use a full MounRiver Studio IDE to avoid re-confirming).'
      : mode === 'non-bound-multi'
        ? '(a forced flash to a non-bound probe while multiple probes are attached preserves the existing deviceId-bound receipt and does not overwrite it, so repeated identical calls will still require confirmation — target the bound probe or re-run Download in the MRVC extension to update the receipt).'
        : mode === 'batch-bound'
          ? '(a forced batch flash preserves the existing bound receipt whenever the bound probe does not succeed among multiple attached probes, so repeated identical calls will still require confirmation while the bound probe is offline — reconnect the bound probe or re-run Download in the MRVC extension to update the receipt).'
          : '(a forced legacy flash preserves the existing deviceId-bound receipt and does not overwrite it, so repeated identical multiDevice: false calls will still require confirmation — drop multiDevice: false with deviceId or re-run Download in legacy mode to avoid re-confirming).'
    : '(a successful forced flash records the receipt for these parameters, so later silent flashes of the same plan need no confirmation).';
  const decision =
    ' The user has two ways forward — ask which one they want and do nothing else until they answer: ' +
    `(1) run Download in the MRVC extension once with the current parameters (project right-click → Download) — a successful download writes the receipt; then call ${toolName} again; ` +
    `(2) allow this flash without a verified receipt — call ${toolName} again with force: true, ONLY after the user explicitly chose to force ` +
    forceReceiptNote;
  const shown = plan ? ' Plan awaiting the user\u2019s decision: ' + Object.entries(plan).map(([k, v]) => k + '=' + String(v)).join(', ') + '.' : '';
  return new ToolError(message + decision + shown, {
    needsUserConfirmation: true,
    unverified,
    options: [
      { id: 'manual-download', how: `the user runs Download in the MRVC extension once (writes the receipt); ${toolName} is then called again without force` },
      { id: 'force', how: `${toolName} is called again with force: true — only after the user explicitly chose to force` },
    ],
    ...(plan ? { plan } : {}),
  });
}

/** board cfg without the vscode settings layer: explicit override → the
 *  dual-core cfg for .kernel projects → the install's wch-riscv.cfg */
function selectBoardCfgHeadless(install: MrsInstall, root: string, cp: Cproject, override?: string): string {
  if (typeof override === 'string' && override.trim()) return path.resolve(root, override.trim());
  const binDir = path.dirname(install.openocdCfg);
  if (isDualCoreProject(root)) return path.join(binDir, 'wch-dual-core.cfg');
  return install.openocdCfg;
}

/** dual-core detection headless: the authoritative .kernel file, else the
 *  .wvproj's basic.kernel block (mirrors the store-side kernel getter) */
function isDualCoreProject(root: string): boolean {
  try {
    const kernelFile = JSON.parse(fs.readFileSync(path.join(root, '.kernel'), 'utf-8')) as { kernelName?: unknown };
    if (typeof kernelFile.kernelName === 'string') return true;
  } catch {
    // no .kernel — fall through to the .wvproj
  }
  try {
    const wvprojName = fs
      .readdirSync(root)
      .find((f) => f.toLowerCase().endsWith('.wvproj'));
    if (wvprojName) {
      const wvproj = JSON.parse(fs.readFileSync(path.join(root, wvprojName), 'utf-8')) as {
        basic?: { kernel?: { kernelName?: unknown } };
      };
      if (wvproj.basic?.kernel && typeof wvproj.basic.kernel.kernelName === 'string') return true;
    }
  } catch {
    // not JSON or absent — single-core
  }
  return false;
}

/** the firmware to flash: explicit targetFile → .template Target Path
 *  (existing files only — EVT trees record artifacts of OTHER projects;
 *  the headless flow falls back with a note instead of interactive-heal)
 *  → the project's own artifact. Refuses when nothing exists. */
function resolveFirmware(
  root: string,
  cp: Cproject,
  tpl: { values: Record<string, string> },
  targetFile: string | undefined
): { file: string; note: string } {
  // the project's own artifact follows the generator's naming: the PREFIXED
  // image first (what the current build writes), then the prefix-less
  // legacy image — a bare targetName lookup handed a STALE prefix-less
  // image to the flasher while the current prefixed one sat next to it
  // (review round2 P2)
  const ext = cp.flashFormat === 'binary' ? 'bin' : 'hex';
  const ownCandidates = imageCandidates(cp.targetName, cp.outputPrefix, cp.flashFormat).map((f) => path.join(root, cp.configName, f));
  const own = ownCandidates[0];
  // EVERY candidate exits through ONE gate: the final image must be a
  // readable, non-empty regular file BEFORE OpenOCD starts. OpenOCD erases
  // the chip first and opens the image afterwards — a missing/empty image
  // discovered only then would leave the device erased (review P1). The
  // gate actually OPENS the file (round2 P1: statSync metadata alone passes
  // ACL-locked content whose read then fails mid-flash); a read failure
  // refuses while a successful read of NEW content stays allowed (rebuild
  // → re-flash the same path is the core flow this gate must keep open).
  const requireImage = (file: string): void => {
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      throw new ToolError(`firmware image not found: ${file} — run mrvc_build first (or pass targetFile)`);
    }
    if (!st.isFile() || st.size === 0) {
      throw new ToolError(`firmware image is not a readable non-empty file: ${file} — rebuild the project first`);
    }
    let fd: number | undefined;
    try {
      fd = fs.openSync(file, 'r');
      fs.readSync(fd, Buffer.alloc(1), 0, 1, 0);
    } catch (e) {
      throw new ToolError(`firmware image is not readable: ${file} (${e instanceof Error ? e.message : String(e)}) — fix access to the file, then retry`);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  };
  if (typeof targetFile === 'string' && targetFile.trim()) {
    const abs = path.resolve(root, targetFile.trim());
    requireImage(abs);
    return { file: abs, note: '' };
  }
  const targetRaw = (tpl.values['Target Path'] ?? '').trim();
  if (targetRaw) {
    const cand = path.resolve(root, targetRaw);
    if (fs.existsSync(cand)) {
      requireImage(cand);
      return {
        file: cand,
        note: ownCandidates.some((o) => path.resolve(o) === path.resolve(cand)) ? '' : `using .template Target Path (${targetRaw}) instead of the project artifact`,
      };
    }
    // fall back to the project artifact: the FIRST candidate that exists
    // (prefixed preferred, legacy accepted), else the prefixed path for the
    // error message
    const existing = ownCandidates.find((o) => fs.existsSync(o)) ?? own;
    requireImage(existing);
    return { file: existing, note: `.template Target Path (${targetRaw}) does not exist on this machine — using the project's own artifact` };
  }
  const existing = ownCandidates.find((o) => fs.existsSync(o)) ?? own;
  requireImage(existing);
  return { file: existing, note: '' };
}

/** toolchain for the project's stored rvGcc version + prefix */
function selectProjectToolchain(install: MrsInstall, cp: Cproject): ToolchainInfo | null {
  return selectToolchain(install, 'auto', cp.rvGccVersion, cp.storedPrefix);
}

function requireToolchain(install: MrsInstall, cp: Cproject): ToolchainInfo {
  const tc = selectProjectToolchain(install, cp);
  if (!tc) {
    throw new ToolError(
      `no usable RISC-V toolchain in ${install.root} for rvGcc version ${cp.rvGccVersion || '(default)'}`
    );
  }
  return tc;
}

function requireMake(install: MrsInstall): string {
  const makeExe = resolveMakeExe(install);
  if (!makeExe) {
    throw new ToolError(`make not found in the MRS install (${install.makeBin || 'no bundled make dir'}) nor on PATH`);
  }
  return makeExe;
}

function summarizeProject(abs: string, cp: Cproject): Record<string, unknown> {
  return {
    name: cp.projectName,
    dir: abs,
    activeConfig: cp.configName,
    configurations: cp.configurationNames,
    // duplicate names share ONE output directory (name = dir): a client must
    // not expect one artifact folder per configuration entry (0.3.7)
    duplicateConfigurations: cp.duplicateConfigurationNames,
    isCpp: cp.isCpp,
    rvGccVersion: cp.rvGccVersion,
    targetName: cp.targetName,
    artifactType: cp.artifactType,
    linkedFolders: [...cp.linkedFolders.entries()].map(([name, location]) => ({ name, location })),
  };
}

/** round4 P2 / round5 P3.2 / round6 P2: every spawned child is tracked with
 *  a promise that resolves on its REAL close event (error included), so the
 *  exit path can terminate the tree AND wait for the actual close instead
 *  of guessing. POSIX children spawn detached (own process group) so the
 *  group signal reaches make's gcc/objcopy children. On Windows the timeout,
 *  cancellation and exit paths kill the WHOLE tree through taskkill /T
 *  (round16 P3 #100) — proc.kill() alone left gcc/objcopy writing obj/ after
 *  the make process died — with the direct kill as the fallback. */
const activeChildren = new Map<ReturnType<typeof spawn>, Promise<void>>();

/** the abort signal of the tools/call being handled on this async chain.
 *  callTool runs every handler inside it; runProcess reads it so a
 *  notifications/cancelled request terminates the child tree and the tool's
 *  promise settles (round16 P3 #98). Undefined outside a tools/call. */
const currentCall = new AsyncLocalStorage<AbortSignal | undefined>();

/** the message every aborted path rejects with */
const CANCELLED_MESSAGE = 'the operation was cancelled by the client';

/** Kill `proc` AND its children. Windows: taskkill /PID <pid> /T /F — the
 *  pid is the one spawn returned (the make process), and /T walks make's
 *  gcc / objcopy / ld children (round16 P3 #100); a missing or refusing
 *  taskkill falls back to proc.kill(). POSIX: SIGKILL to the child's own
 *  process group (children are spawned detached). Never throws. */
function killProcessTree(proc: ReturnType<typeof spawn>): void {
  const pid = proc.pid;
  if (process.platform === 'win32') {
    if (pid) {
      let killer: ReturnType<typeof spawn> | undefined;
      try {
        killer = spawn(
          path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
          ['/PID', String(pid), '/T', '/F'],
          { windowsHide: true, stdio: 'ignore' }
        );
      } catch {
        killer = undefined;
      }
      if (killer) {
        // taskkill failing (unavailable, already gone, access denied) leaves
        // the direct kill as the last resort
        const direct = (): void => {
          try {
            proc.kill();
          } catch {
            // already gone
          }
        };
        killer.on('error', direct);
        killer.on('close', (code) => {
          if (code !== 0) direct();
        });
        return;
      }
    }
    try {
      proc.kill();
    } catch {
      // already gone
    }
    return;
  }
  try {
    if (pid) {
      process.kill(-pid, 'SIGKILL'); // whole process group
      return;
    }
  } catch {
    // group gone or not signalable — direct kill below
  }
  try {
    proc.kill();
  } catch {
    // already gone
  }
}

let serverShuttingDown = false;

/** Latch server shutdown so in-flight handlers cannot spawn new children
 *  (OpenOCD, make, PowerShell, or post-cancel power restore) after shutdown
 *  begins (R8-P2-4). Pass `false` only in unit tests to reset state. */
export function setServerShuttingDown(shuttingDown: boolean): void {
  serverShuttingDown = shuttingDown;
  setBridgeShuttingDown(shuttingDown);
}

/** terminate every running child and WAIT for the close events — the exit
 *  paths call this so a client disconnect never orphans a make/OpenOCD
 *  session or the compiler children under it (round6 P2, R8-P2-4). */
export async function terminateChildren(opts?: { shutdown?: boolean }): Promise<void> {
  if (opts?.shutdown) setServerShuttingDown(true);
  const deadline = Date.now() + 2500;
  for (;;) {
    const running = [...activeChildren.entries()];
    for (const [proc] of running) killProcessTree(proc);
    const remainingMs = Math.max(50, deadline - Date.now());
    await Promise.all([
      terminateBridgeChildren(),
      running.length > 0
        ? Promise.race([
            Promise.allSettled(running.map(([, closed]) => closed)),
            new Promise((r) => setTimeout(r, remainingMs)),
          ])
        : Promise.resolve(),
    ]);
    if (activeChildren.size === 0 || Date.now() >= deadline) break;
    // Yield once so any handler continuation that raced before shutdown flag
    // can be reaped in the next iteration before exiting.
    await new Promise((r) => setTimeout(r, 20));
  }
  activeChildren.clear();
}

function runProcess(
  cmd: string,
  args: string[],
  cwd: string,
  envPathDirs: string[],
  timeoutMs: number,
  maxChars: number
): Promise<{ exitCode: number | null; tail: string; output: string; truncated: boolean; timedOut: boolean }> {
  const MAX_CHARS = maxChars; // keep the response bounded for long builds
  return new Promise((resolve, reject) => {
    // cancellation: the signal the server attached to this tools/call (via
    // callTool); absent when runProcess runs outside one (tests, probes) —
    // behavior is identical then (round16 P3 #98)
    const signal = currentCall.getStore();
    if (serverShuttingDown || signal?.aborted) {
      reject(new Error(CANCELLED_MESSAGE));
      return;
    }
    const proc = spawn(cmd, args, {
      cwd,
      // POSIX: own process group so terminateChildren can signal the whole
      // tree; Windows children stay in the server's group and the tree is
      // killed through taskkill /T
      detached: process.platform !== 'win32',
      env: {
        ...process.env,
        PATH: [...envPathDirs, process.env.PATH ?? ''].filter(Boolean).join(path.delimiter),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = new Promise<void>((r) => {
      let done = false;
      const once = () => {
        if (!done) {
          done = true;
          activeChildren.delete(proc);
          r();
        }
      };
      proc.on('close', once);
      proc.on('error', once);
    });
    activeChildren.set(proc, closed);
    let out = '';
    let truncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | undefined;
    const tail = (): string => out.split(/\r?\n/).filter((l) => l.trim().length > 0).slice(-60).join('\n');
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      fn();
    };
    // After a kill the close event may never arrive (a surviving grandchild
    // keeping a pipe open) — FORCE the settled result after a short grace so
    // a stuck process cannot wedge the serialized queue forever.
    const settleAfterGrace = (): void => {
      setTimeout(() => {
        finish(() => {
          if (cancelled) reject(new Error(CANCELLED_MESSAGE));
          else resolve({ exitCode: null, tail: tail(), output: out, truncated, timedOut });
        });
      }, 1000);
    };
    const push = (chunk: Buffer | string) => {
      out += chunk.toString();
      if (out.length > MAX_CHARS) {
        // keep only the tail — make/openocd output is append-only for our purposes
        out = out.slice(out.length - MAX_CHARS);
        truncated = true;
      }
    };
    proc.stdout?.on('data', push);
    proc.stderr?.on('data', push);
    onAbort = (): void => {
      if (settled || cancelled) return;
      cancelled = true;
      killProcessTree(proc);
      settleAfterGrace();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        // round7 P3.3 + round16 P3 #100: terminate the WHOLE tree (POSIX
        // group signal — the child was spawned detached; Windows taskkill
        // /T reaches gcc/objcopy) and FORCE the result after a short grace
        // instead of waiting for close forever — a make that ignores
        // SIGTERM must not wedge the hardware mutex queue. The (possibly
        // surviving) tree stays tracked in activeChildren for
        // terminateChildren to reap.
        killProcessTree(proc);
        settleAfterGrace();
      }, timeoutMs);
    }
    proc.on('error', (e) => {
      finish(() => reject(e));
    });
    proc.on('close', (code) => {
      finish(() => {
        if (cancelled) reject(new Error(CANCELLED_MESSAGE));
        else resolve({ exitCode: code, tail: tail(), output: out, truncated, timedOut });
      });
    });
  });
}

/** round4 P2: make + both hardware operations share ONE in-server mutex — a
 *  pipelining MCP client must never run two link sessions (or a build
 *  against a flashing target) concurrently. Cross-PROCESS serialization
 *  (two servers, or the extension flashing while the MCP builds) stays the
 *  user's responsibility for now, same as the extension's own scope. */
let hardwareChain: Promise<unknown> = Promise.resolve();

function serializeHardware<T>(fn: () => Promise<T>): Promise<T> {
  const run = hardwareChain.then(fn, fn);
  hardwareChain = run.catch(() => undefined);
  return run;
}

/** Per-project in-process serialization queue (0.4.1 R2-P2-2): keeps
 *  multi-device hardware calls (which bypass `serializeHardware` for cross-
 *  probe concurrency) strictly mutually exclusive with builds, deletes,
 *  renames, and other flashes targeting the SAME project root, while distinct
 *  projects and probes continue running concurrently. Always acquired OUTSIDE
 *  `serializeHardware` to maintain a strict deadlock-free lock hierarchy. */
const projectChains = new Map<string, Promise<unknown>>();

function serializeProject<T>(projectRoot: string | undefined, fn: () => Promise<T>): Promise<T> {
  if (!projectRoot) return fn();
  // R8-P2-5: canonicalize mapped drive / UNC / junction / subst aliases via
  // `normalizeLockProjectRoot` so alias paths serialize on the exact same key.
  const key = normalizeLockProjectRoot(projectRoot) ?? foldPathOnPlatform(path.resolve(projectRoot));
  const prev = projectChains.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => undefined);
  projectChains.set(key, tail);
  void tail.finally(() => {
    if (projectChains.get(key) === tail) projectChains.delete(key);
  });
  return run;
}

const LINK_LOCK_TOOLS = new Set([
  'mrvc_flash',
  'mrvc_flash_all_wchlinks',
  'mrvc_power_off_reset',
  'mrvc_set_power_output',
  'mrvc_check_wchlink_firmware',
]);

// Note (R3-nit-1): synchronous config-write handlers (mrvc_repair_project,
// mrvc_set_config_option, mrvc_manage_configurations, mrvc_set_build_exclusion,
// and add/change/remove linked-folder tools) contain no `await`, so in
// single-threaded Node they execute atomically to completion without
// interleaving with in-process async builds/flashes and are intentionally kept
// outside `SERIALIZED_TOOLS`.
const SERIALIZED_TOOLS = new Set([
  ...LINK_LOCK_TOOLS,
  'mrvc_build',
  'mrvc_compile_file',
  'mrvc_delete_output',
  // project-structure writes join the in-process mutex too: a rename or type switch
  // racing a concurrent build's makefile generation would read half-moved
  // files (v0.3.8 review Low-3)
  'mrvc_rename_project',
  'mrvc_switch_project_type',
  // project CREATION joins the in-process mutex too: the multi-second
  // synchronous extraction writing a whole folder must not interleave with a
  // concurrent build or makefile generation. NOT in LINK_LOCK_PROBE_TOOLS —
  // it only ever writes a brand-new folder, never an existing project's
  // output tree
  'mrvc_create_project',
]);

/** Tools that READ the build output or rewrite the project while another
 *  process may be flashing it. They take no link lock themselves (they do not
 *  open the probe), but they PROBE it: a cross-process flash in flight must
 *  not lose the firmware image to a concurrent delete/rebuild (round16 P3
 *  #43). The WCH-LinkUtility owner is exempt — its GUI holds the lock while a
 *  human watches it, but it does not write the project's output tree, and
 *  exempting it keeps builds usable while the utility sits open (round16 P3
 *  #17). The hardware tools that ACQUIRE the lock are not in this set. */
const LINK_LOCK_PROBE_TOOLS = new Set([
  'mrvc_build',
  'mrvc_compile_file',
  'mrvc_delete_output',
  'mrvc_rename_project',
  'mrvc_switch_project_type',
]);

/** Resolve `segs` under `base` into the exact spelling the DISK uses: every
 *  step is a readdir + fold match. Windows accepts a case-variant spelling in
 *  existsSync, but the generated make rules are spelled from the disk entries
 *  — a target built from the caller's casing is a DIFFERENT goal ("No rule",
 *  or worse: an existing obj from a canonical build makes make answer
 *  "Nothing to be done" while the edited source is never compiled).
 *  Throws when a segment does not resolve: a wrong spelling must fail cleanly,
 *  never reach make (round16 P2 #3). */
function diskSpelling(base: string, segsIn: string[], raw: string): string[] {
  const segs = segsIn.filter((s) => s !== '' && s !== '.');
  const out: string[] = [];
  let dir = base;
  for (const seg of segs) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      throw new ToolError(`cannot read ${dir} to resolve the on-disk spelling of "${raw}"`);
    }
    const want = foldPathOnPlatform(seg);
    const hit = entries.find((e) => foldPathOnPlatform(e.name) === want);
    if (!hit) {
      throw new ToolError(
        `no such file or directory in the project: ${raw} (the disk spells no "${seg}" under ${dir}; linked-folder content starts with the link name — see mrvc_list_linked_folders)`
      );
    }
    out.push(hit.name);
    dir = path.join(dir, hit.name);
  }
  return out;
}

/** the exclusion / single-file tools take LOGIC paths: project-relative
 *  posix, or a linked-folder path whose first segment is the link name.
 *  Resolve and validate: refuse absolutes, ".." escapes and paths that exist
 *  nowhere — a write tool must not invent exclusions for what the caller
 *  misspelled. Returns the normalized posix logic path AND its absolute
 *  location (compile_file needs the file itself). The returned logic path is
 *  canonicalized to the DISK spelling (link names keep the linkedFolders key
 *  spelling — the same name the make rules use), so every consumer
 *  (objectTargetFor included) names the real build target (round16 P2 #3). */
function resolveLogicPath(root: string, cp: Cproject, raw: string): { logic: string; abs: string } {
  const norm = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const firstSeg = norm.split('/')[0] ?? '';
  if (!norm || /^([A-Za-z]:)?\//.test(norm) || /^[A-Za-z]:$/.test(firstSeg) || norm.split('/').some((s) => s === '..')) {
    throw new ToolError(`path must be a project-relative logic path without ".." escapes (got "${raw}")`);
  }
  const segs = norm.split('/');
  for (const [name, target] of cp.linkedFolders) {
    if (foldPathOnPlatform(segs[0]) !== foldPathOnPlatform(name)) continue;
    const base = path.resolve(target);
    const rest = diskSpelling(base, segs.slice(1), raw.trim());
    return {
      logic: [name, ...rest].join('/'),
      abs: rest.length ? path.join(base, ...rest) : base,
    };
  }
  const full = path.resolve(root, ...segs);
  const rootF = foldPathOnPlatform(root);
  const fullF = foldPathOnPlatform(full);
  if (fullF === rootF) throw new ToolError('path must be INSIDE the project — the root itself cannot be named');
  // the separator is elided when the fold already ends with one (a drive
  // root "C:\" would otherwise compose "C:\\") — same shape as output.ts
  const sep = rootF.endsWith(path.sep) ? '' : path.sep;
  if (!fullF.startsWith(rootF + sep)) throw new ToolError(`path resolves outside the project root: ${norm}`);
  // canonicalize against the disk BEFORE the existence gate: the segment walk
  // is the existence gate and the spelling source in one pass
  const canon = diskSpelling(root, segs, raw.trim());
  return { logic: canon.join('/'), abs: path.resolve(root, ...canon) };
}

/** a logic path hidden by filteredResources (the project tree's Remove
 *  command) — a removed FOLDER hides everything under it. Files in this
 *  state never reach the makefiles, so a compile request for one would end
 *  in an opaque make error (v0.3.8 review M7). */
function logicallyRemoved(root: string, logic: string): boolean {
  const f = foldPathOnPlatform(logic.replace(/\\/g, '/'));
  for (const r of listRemovedResources(root)) {
    const parent = r.parentLogic ? r.parentLogic.replace(/\\/g, '/') + '/' : '';
    const name = foldPathOnPlatform(parent + r.name);
    if (r.isFolder ? f === name || f.startsWith(name + '/') : f === name) return true;
  }
  return false;
}

// --------------------------------------------------------------- handlers --

/** round6 P3.1: build timeout — per-call seconds > MRVC_MCP_BUILD_TIMEOUT_SEC
 *  > 600 s (the same order as the extension's mrsBuild.timeoutSec), clamped
 *  to 5..3600. A hung make must not wedge the mutex queue forever. */
function buildTimeoutSec(v: unknown): number {
  const arg = typeof v === 'number' && v > 0 ? v : Number(process.env['MRVC_MCP_BUILD_TIMEOUT_SEC']);
  const raw = Number.isFinite(arg) && arg > 0 ? arg : 600;
  return Math.min(3600, Math.max(5, Math.round(raw)));
}

/** containment guard for configuration names composing on-disk paths: the
 *  Cproject loader already refuses traversal shapes ("unsafe configuration
 *  name"), but the all-configs loop composes paths from per-config data —
 *  prove every join stays inside the project root before touching disk. */
function containedJoin(root: string, ...segments: string[]): string {
  const target = path.resolve(root, ...segments);
  const r = path.resolve(root);
  // a DRIVE ROOT ("X:\") already ends with the separator — appending another
  // one made every in-project join look like an escape (round16 P3 #78)
  const sep = r.endsWith(path.sep) ? '' : path.sep;
  if (target !== r && !target.startsWith(r + sep)) {
    throw new ToolError(`configuration path escapes the project root: ${segments.join('/')}`);
  }
  return target;
}

/** the produced artifacts of one configuration — moved to core/makefile.ts
 *  (round4 P2: shared with the generator's naming; null-size for missing
 *  candidates instead of ENOENT) */
const productsFor = (cp: Cproject, buildDir: string) => coreProductsFor(cp, buildDir, flashExtensions(cp));

/** read every file matching `test` under buildDir (recursive). Files that
 *  vanish between readdir and read are skipped — a parallel Clean may be
 *  eating the tree (the same tolerance the extension's report viewer uses). */
function collectAnalysisFiles(buildDir: string, test: (name: string) => boolean): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (test(e.name)) {
        try {
          out.push(fs.readFileSync(p, 'utf-8'));
        } catch {
          /* vanished mid-walk */
        }
      }
    }
  };
  walk(buildDir);
  return out;
}

/** the configs:"all" orchestration — the headless shape of the extension's
 *  ReBuild-All / Clean-All flows (vscode/tasks.ts), minus everything VSCode:
 *  no tasks, no tree refresh, no build record (round6 P3: MCP build logs
 *  live in the return value only). MRS semantics kept:
 *  - clean: skip never-built configurations, failures do NOT stop the run
 *  - rebuild: clean phase stops at the first configuration without a
 *    makefile (and on a failed clean), then the build phase always runs
 *  - build: every configuration, first failure aborts the rest
 *  Per-configuration model: index 0 is the ACTIVE configuration; options /
 *  target name / toolchain follow each configuration (Cproject.loadConfigAt),
 *  the exclusion table still comes from the active one. */
async function buildAllConfigs(opts: {
  root: string;
  cp: Cproject;
  target: 'build' | 'clean' | 'rebuild';
  jobs: number;
  analysis: boolean;
  install: MrsInstall;
  timeoutSec: number;
}): Promise<Record<string, unknown>> {
  const { root, cp, target, jobs, analysis, install, timeoutSec } = opts;
  const names = cp.configurationNames;
  if (!names.length) {
    throw new ToolError('.cproject: no <cconfiguration> found');
  }
  const configs: Array<Record<string, unknown>> = [];
  const tailCap = 4000;
  const pushRun = (name: string, kind: 'clean' | 'build', run: Awaited<ReturnType<typeof runProcess>>, extra: Record<string, unknown> = {}): void => {
    configs.push({
      config: name,
      phase: kind,
      ok: run.exitCode === 0 && !run.timedOut,
      exitCode: run.exitCode,
      ...(run.timedOut ? { timedOut: true } : {}),
      ...extra,
      outputTail: run.tail.length > tailCap ? '…' + run.tail.slice(-tailCap) : run.tail,
    });
  };

  if (target === 'clean') {
    if (!names.some((n) => fs.existsSync(containedJoin(root, n, 'makefile')))) {
      return { ok: true, mode: 'all', target, configCount: names.length, configs: [], note: 'no configuration has been built yet — nothing to clean' };
    }
    const makeExe = requireMake(install);
    for (const name of names) {
      const dir = containedJoin(root, name);
      if (!fs.existsSync(containedJoin(dir, 'makefile'))) {
        configs.push({ config: name, phase: 'clean', skipped: true, note: 'never built (no makefile)' });
        continue;
      }
      const run = await runProcess(makeExe, ['clean', ...legacyPrintSizeCleanOverride(dir)], dir, [install.makeBin], timeoutSec * 1000, 96 * 1024);
      pushRun(name, 'clean', run);
    }
    return { ok: configs.every((c) => c['ok'] !== false), mode: 'all', target, configCount: names.length, configs };
  }

  // build / rebuild: make is always needed
  const makeExe = requireMake(install);
  if (target === 'rebuild') {
    // MRS: the first configuration without a makefile ends the clean phase —
    // later ones may never have been built; the build phase regenerates all
    for (const name of names) {
      const dir = containedJoin(root, name);
      if (!fs.existsSync(containedJoin(dir, 'makefile'))) break;
      const run = await runProcess(makeExe, ['clean', ...legacyPrintSizeCleanOverride(dir)], dir, [install.makeBin], timeoutSec * 1000, 96 * 1024);
      pushRun(name, 'clean', run);
      if (run.exitCode !== 0 || run.timedOut) break; // build phase still runs
    }
  }
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    let cpConfig: Cproject;
    let tc: ToolchainInfo;
    let generatedFiles = 0;
    let generated: ReturnType<typeof generateMakefiles> | undefined;
    try {
      cpConfig = Cproject.loadConfigAt(root, i, { repairProject: false });
      const selected = selectProjectToolchain(install, cpConfig);
      if (!selected) throw new Error(`no usable RISC-V toolchain for rvGcc ${cpConfig.rvGccVersion || '(default)'}`);
      tc = selected;
      generated = generateMakefiles(cpConfig, tc, { analysis });
      generatedFiles = generated.files.length;
    } catch (e) {
      throw new ToolError(`configuration [${name}]: ${e instanceof Error ? e.message : String(e)}`);
    }
    const buildDir = containedJoin(root, cpConfig.configName);
    // reuse the generation scan (round16 perf P1) instead of a second scan
    const candidateOutputs = generated?.outputs ?? buildOutputFiles(cpConfig);
    const preBuildSnap = snapshotExistingOutputs(buildDir, candidateOutputs);
    const run = await runProcess(makeExe, [`-j${jobs}`, 'all'], buildDir, [path.join(tc.dir, 'bin'), install.makeBin], timeoutSec * 1000, 192 * 1024);
    recordBuildOutputs(root, buildDir, candidateOutputs, preBuildSnap);
    const ok = run.exitCode === 0 && !run.timedOut;
    configs.push({
      config: name,
      phase: 'build',
      ok,
      exitCode: run.exitCode,
      ...(run.timedOut ? { timedOut: true } : {}),
      toolchain: tc.name,
      generatedMakefiles: generatedFiles,
      ...(ok ? { products: productsFor(cpConfig, buildDir) } : {}),
      outputTail: run.tail.length > tailCap ? '…' + run.tail.slice(-tailCap) : run.tail,
    });
    if (!ok) {
      return {
        ok: false,
        mode: 'all',
        target,
        configCount: names.length,
        abortedAt: name,
        configs,
        note: 'first build failure aborts the remaining configurations (MRS semantics)',
      };
    }
  }
  return { ok: true, mode: 'all', target, configCount: names.length, configs };
}

// ------------------------------------------------- config-write helpers --

/** the enumerated id MRS stores for the optimization level choice — the tool
 *  takes the MRS last-segment spellings and composes this prefix on write,
 *  exactly the composition the extension's Apply posts (configView enumBase) */
const OPT_LEVEL_ID = 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.optimization.level.';
const OPT_LEVELS = ['size', 'none', 'optimize', 'more', 'most', 'fast', 'debug', 'z'] as const;

/** field class → per-language option suffix (suffixIndex key, i.e. WITHOUT
 *  the ilg.gnumcueclipse…option. base). c/cpp twins are written together by
 *  default; the assembler include paths have no twin. */
const CONFIG_FIELD_SUFFIXES: Record<string, { c?: string; cpp?: string; asm?: string; paths: boolean }> = {
  includePaths: { c: 'c.compiler.include.paths', cpp: 'cpp.compiler.include.paths', asm: 'assembler.include.paths', paths: true },
  defines: { c: 'c.compiler.defs', cpp: 'cpp.compiler.defs', paths: false },
  linkerScript: { c: 'c.linker.scriptfile', cpp: 'cpp.linker.scriptfile', paths: true },
};

/** 0.3.8: the second batch of writable property-page fields — bools, enums,
 *  linker lists and the build identity. Enum choice tables are the EXACT
 *  configView FIELDS entries (options arrays) so what the tool accepts is
 *  what the property page offers. */
const ENUM_OPTION_BASE = 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.';
const DEBUG_LEVELS = ['default', 'none', 'minimal', 'max'] as const;
// the dialects list NO 'default' choice that can be written: configView maps
// 'default' to a value-clear, and clearing an enumerated value attribute is a
// PROTECTED no-op (the MRS reader crashes on a missing one, cproject P1
// guard) — so the tool accepts the real stored choices only
const C_STD_LEVELS = ['gnu99', 'c99', 'gnu11', 'c11', 'gnu17', 'c17', 'gnu90', 'iso9899.1994090', 'c2x', 'gnu2x', 'ansi'] as const;
const CPP_STD_LEVELS = [
  'ansi',
  'gnucpp98',
  'cpp0x',
  'cpp11',
  'gnucpp0x',
  'gnucpp11',
  'cpp1y',
  'cpp14',
  'gnucpp1y',
  'gnucpp14',
  'cpp1z',
  'cpp17',
  'gnucpp1z',
  'gnucpp17',
  'cpp2a',
  'gnucpp2a',
] as const;

type ExtraFieldSpec =
  | { kind: 'bool'; global?: string; c?: string; cpp?: string; defaults?: Record<string, boolean> }
  | { kind: 'enum'; suffix: string; enumBase: string; options: readonly string[]; onlyLanguage?: 'c' | 'cpp' }
  | { kind: 'list'; c: string; cpp: string; paths: boolean }
  | { kind: 'identity'; id: 'artifactName' | 'outputPrefix' };

const EXTRA_OPTION_FIELDS: Record<string, ExtraFieldSpec> = {
  warningsAll: { kind: 'bool', global: 'warnings.allwarn' },
  warningsExtra: { kind: 'bool', global: 'warnings.extrawarn' },
  // c.linker.gcsections defaults ON when the option is absent (MRS2's C
  // linker model, mirrored in flags.ts) — before/after must report that
  // default, or a false write would claim an already-off option
  gcSections: { kind: 'bool', c: 'c.linker.gcsections', cpp: 'cpp.linker.gcsections', defaults: { 'c.linker.gcsections': true } },
  functionSections: { kind: 'bool', global: 'optimization.functionsections' },
  dataSections: { kind: 'bool', global: 'optimization.datasections' },
  lto: { kind: 'bool', global: 'optimization.lto' },
  debugInfoLevel: { kind: 'enum', suffix: 'debugging.level', enumBase: ENUM_OPTION_BASE + 'debugging.level.', options: DEBUG_LEVELS },
  cDialect: { kind: 'enum', suffix: 'c.compiler.std', enumBase: ENUM_OPTION_BASE + 'c.compiler.std.', options: C_STD_LEVELS, onlyLanguage: 'c' },
  cppDialect: { kind: 'enum', suffix: 'cpp.compiler.std', enumBase: ENUM_OPTION_BASE + 'cpp.compiler.std.', options: CPP_STD_LEVELS, onlyLanguage: 'cpp' },
  userObjects: { kind: 'list', c: 'c.linker.otherobjs', cpp: 'cpp.linker.otherobjs', paths: false },
  linkedLibs: { kind: 'list', c: 'c.linker.libs', cpp: 'cpp.linker.libs', paths: false },
  libSearchPaths: { kind: 'list', c: 'c.linker.paths', cpp: 'cpp.linker.paths', paths: true },
  artifactName: { kind: 'identity', id: 'artifactName' },
  outputPrefix: { kind: 'identity', id: 'outputPrefix' },
};

/**
 * MRS storage spelling for path-ish list entries: a path inside the project
 * (absolute, or bare relative) becomes "${workspace_loc:/${ProjName}/rel}"
 * — the literal ${ProjName} macro, exactly the shape MRS2's dialogs write
 * (configView mok; EVT evidence). Values that already start with "$" and
 * outside-project absolutes pass through untouched.
 */
function normalizeStoredPath(root: string, value: string): string {
  const v = value.trim();
  if (!v || v.startsWith('$')) return v;
  const abs = path.resolve(root, v);
  const rootF = foldPathOnPlatform(root);
  const absF = foldPathOnPlatform(abs);
  if (absF === rootF) return '${workspace_loc:/${ProjName}}';
  // a DRIVE ROOT ("X:\") already ends with the separator — appending another
  // one would never match and the path stayed absolute (round16 P3 #78);
  // same separator-elision shape as containedJoin/output.ts
  const sep = rootF.endsWith(path.sep) ? '' : path.sep;
  if (absF.startsWith(rootF + sep)) {
    const rel = path.relative(path.resolve(root), abs).replace(/\\/g, '/');
    return '${workspace_loc:/${ProjName}/' + rel + '}';
  }
  return v;
}

/** files a config-write tool may touch, those present on disk. The project
 *  marker carries the project's OWN name (<name>.wvproj — the three-file
 *  contract), not a literal ".wvproj": find it the way the configuration
 *  manager does. .template joins when present — an active rename / set-active
 *  rewrites its Target Path, so it must be inside the same transaction. */
function projectWriteTargets(root: string): string[] {
  const names = ['.cproject', '.project'];
  try {
    const entries = fs.readdirSync(root);
    // EVERY .wvproj joins the backup: the rename flow deletes them all and
    // writes the new one — a second stray marker would be lost on rollback
    // (v0.3.8 review M6). EVERY .launch joins too: a rename migrates the
    // PROJECT_ATTR/MAPPED_RESOURCE_PATHS of all of them (round27 P2-3)
    for (const n of entries) {
      if (n.toLowerCase().endsWith('.wvproj') || n.toLowerCase().endsWith('.launch')) names.push(n);
    }
  } catch {
    // unreadable root: requireCproject would already have failed before us
  }
  if (fs.existsSync(path.join(root, '.template'))) names.push('.template');
  return names;
}

/** the write guard's post-check: every touched file must still parse */
function reparseWritten(root: string, basename: string, backupFile: string): void {
  if (basename === '.cproject') {
    // repair:false — the post-write check must VERIFY, never repair: the
    // default repairProject:true would ride the first-open stale-link
    // auto-repair on this load and silently rewrite .project outside the
    // transaction the caller asked for (v0.3.8 review H4)
    Cproject.load(root, { repairProject: false });
  } else if (basename === '.project') {
    readProjectFile(root, { repair: false });
  } else if (basename === '.template') {
    readTemplate(root);
  } else if (basename.toLowerCase().endsWith('.launch')) {
    // a CDT debug-launch configuration is plain XML; an untouched file
    // parses harmlessly, a rewritten one must too
    parseXml(fs.readFileSync(path.join(root, basename), 'utf-8'));
  } else {
    // the <name>.wvproj marker: the configuration manager rewrites it ONLY as
    // a snapshot row (a readWv failure means no write at all — core contract
    // "MRS2 never reads it"). A file the mutation did not touch (an XML
    // stand-in or a marker that never parsed) passes through untouched;
    // anything REWRITTEN must parse.
    const now = fs.readFileSync(path.join(root, basename));
    const was = fs.readFileSync(backupFile);
    if (!now.equals(was)) JSON.parse(now.toString('utf-8'));
  }
}

/** an in-process counter for backup directory names — two writes inside the
 *  same millisecond must still get distinct directories */
let backupSeq = 0;

/** Create a UNIQUE backup directory (round16 P3 #76). The old name carried
 *  one-second resolution plus pid%10000, so two writes in the same second
 *  shared a directory and the second pre-write snapshot silently replaced the
 *  first. Now: millisecond timestamp + pid + an in-process counter, created
 *  with an exclusive mkdir and a collision loop for two processes that still
 *  land on the same name. */
function newBackupDir(root: string): string {
  const parent = containedJoin(root, '.vscode', 'mrvc', 'mcp-backup');
  fs.mkdirSync(parent, { recursive: true });
  const base = new Date().toISOString().replace(/\D/g, '').slice(0, 17); // yyyymmddhhmmssSSS
  for (;;) {
    const stamp = `${base}-${String(process.pid % 10000).padStart(4, '0')}-${String(backupSeq++ % 100000).padStart(5, '0')}`;
    const dir = path.join(parent, stamp);
    try {
      fs.mkdirSync(dir);
      return dir;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw e;
    }
  }
}

/**
 * The guarded-write shell every config / linked-folder tool runs through:
 *  1. copy every file about to be touched into .vscode/mrvc/mcp-backup/<stamp>/
 *  2. run the mutation — each core call does its own FRESH load → edit → save
 *     (no stale in-memory model can overwrite an external edit)
 *  3. re-parse every written file; a parse failure restores all backups and
 *     re-raises, so the project is never left half-written
 */
function withBackup(root: string, mutate: () => Record<string, unknown>): Record<string, unknown> {
  const backupDir = newBackupDir(root);
  const targets = projectWriteTargets(root);
  for (const b of targets) fs.copyFileSync(path.join(root, b), path.join(backupDir, b));
  try {
    const result = mutate();
    for (const b of targets) reparseWritten(root, b, path.join(backupDir, b));
    return { ...result, backupDir, backedUp: targets };
  } catch (e) {
    for (const b of targets) fs.copyFileSync(path.join(backupDir, b), path.join(root, b));
    throw e;
  }
}

/** configIndex bound-checked against the live configuration list. Absent
 *  means "the active configuration"; anything PRESENT but invalid is an
 *  error — a write tool must not silently guess (round13 P3.1). */
function configIndexOrThrow(root: string, raw: unknown): { index: number; names: string[] } {
  const names = listConfigurations(root);
  if (raw === undefined || raw === null) return { index: 0, names };
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    throw new ToolError(`configIndex must be a non-negative integer (got ${JSON.stringify(raw)})`);
  }
  if (raw >= names.length) {
    throw new ToolError(`configIndex ${raw} out of range — the project has ${names.length} configuration(s): ${names.join(', ')}`);
  }
  return { index: raw, names };
}

/**
 * Best-effort ON pass after an attempted OFF pass did not succeed (round16
 * P3 #40): the rail command may already have run even though its evidence
 * failed, so the target must not be left unpowered. Mirrors the extension's
 * restore; capped at the same three attempts. Returns whether an ON pass
 * completed with a marker.
 */
async function bestEffortPowerOn(opts: {
  install?: MrsInstall;
  openocd: string;
  boardCfg: string;
  voltage: PowerVoltage;
  root: string;
  buildDir: string;
  logBase: string;
  target?: McpResolvedLink;
}): Promise<boolean> {
  if (serverShuttingDown) return false;
  if (opts.target?.useNativeDll && opts.target.linkIndex !== undefined && opts.install) {
    const res = await runWlinkPower(opts.install, {
      voltage: opts.voltage,
      state: 'on',
      linkIndex: opts.target.linkIndex,
      expectedDeviceName: opts.target.device?.deviceName,
      wchLinkDll: resolveWchLinkDll(opts.install) ?? undefined,
    });
    return res.ok;
  }
  const logTag = opts.target?.multi ? freshFlashScriptTag() : undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const logPath = freshLogPath(opts.root, opts.buildDir, opts.logBase, attempt, logTag);
    const passArgs = preparePowerPass({
      boardCfg: opts.boardCfg,
      voltage: opts.voltage,
      state: 'on',
      logPath,
      adapterSerial: opts.target?.adapterSerial,
    });
    let run: Awaited<ReturnType<typeof runProcess>>;
    let logText = '';
    try {
      // The restore must survive a CANCELLED call: `runProcess` refuses to
      // spawn under an aborted signal, so under the call's own context the ON
      // pass was skipped and the target stayed de-energized (the native-DLL
      // branch above never had that problem — it passes no signal). Run it
      // outside the cancellation context; it stays bounded by its own 60 s
      // timeout and is still reaped by `terminateChildren` on server exit.
      run = await currentCall.run(undefined, () => runProcess(opts.openocd, passArgs, opts.root, [], 60000, 64 * 1024));
      logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf-8') : '';
    } finally {
      if (logTag) cleanupFlashScript(logPath);
    }
    const verdict = powerPassVerdict('on', run.exitCode ?? undefined, logText, attempt);
    if (verdict.action === 'done') return true;
    if (verdict.action === 'fail') return false;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/** The catch-side restore shared by both MCP power tools: after any throw past
 *  the start of the OFF pass, power the target back ON once (`restoreOff` is
 *  at-most-once itself), and make a CLIENT CANCELLATION say whether that
 *  restore succeeded — the bare "cancelled" message used to leave the caller
 *  unaware that the rail could still be off. Non-cancellation errors already
 *  describe their own restore attempt and are rethrown untouched. */
async function restoreAfterPowerThrow(
  e: unknown,
  offAttempted: boolean,
  restoreOff: () => Promise<boolean>
): Promise<unknown> {
  if (!offAttempted) return e;
  let restored = false;
  try {
    restored = await restoreOff();
  } catch {
    /* the ON pass itself threw — reported as "not restored" below */
  }
  if (e instanceof Error && e.message === CANCELLED_MESSAGE) {
    return new ToolError(
      CANCELLED_MESSAGE +
        (restored
          ? ' — the power-off pass had started; an ON restore was executed, verify the target is powered'
          : ' — the power-off pass had started and the ON restore did not complete; the target may remain unpowered'),
      { cancelled: true, powerRestoreAttempted: true, powerRestored: restored }
    );
  }
  return e;
}

const handlers: Record<string, (args: Record<string, unknown>) => Promise<Record<string, unknown>>> = {
  async mrvc_discover_projects(args) {
    const root = path.resolve(
      typeof args['root'] === 'string' && args['root'].trim()
        ? args['root'].trim()
        : process.env['MRVC_MCP_DEFAULT_ROOT']?.trim() || process.cwd()
    );
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      throw new ToolError(`not a directory: ${root}`);
    }
    const depth = typeof args['depth'] === 'number' && args['depth'] > 0 ? Math.floor(args['depth']) : DEFAULT_DISCOVERY_DEPTH;
    const roots = findProjectRoots(root, depth);
    const projects = roots.map((abs) => {
      try {
        // repairProject:false — the scan is read-only (round14 P3.1)
        return summarizeProject(abs, Cproject.load(abs, { repairProject: false }));
      } catch (e) {
        return { dir: abs, error: e instanceof Error ? e.message : String(e) };
      }
    });
    return { root, count: projects.length, projects };
  },

  async mrvc_get_install_info(args) {
    const install = resolveInstall(typeof args['mrsInstallPath'] === 'string' ? String(args['mrsInstallPath']) : undefined);
    if (!install) {
      return {
        ok: false,
        error:
          'no valid MRS install found — pass mrsInstallPath, set MRVC_MRS_INSTALL_PATH, or install MRS at a conventional location (C:/D:\\MounRiver\\MounRiver_Studio2|3)',
      };
    }
    return {
      ok: true,
      label: install.label,
      generation: install.flavor,
      root: install.root,
      components: install.components,
      makeBin: install.makeBin || '(system PATH)',
      openocdExe: install.openocdExe,
      toolchains: install.toolchains.map((t) => t.name),
    };
  },

  async mrvc_get_project_config(args) {
    const root = toolRoot(args);
    const cp = requireCproject(root);
    const summary = summarizeProject(root, cp);
    // dangling named source entries are HINTS, not refusals (user ruling
    // 2026-11-25: MRS compiles the EVT V1_2 BLE projects whose shipped
    // .cproject carries a leftover dangling `Profile` entry) — build/export
    // proceed at MRS parity and the note lists what was skipped
    const dangling = danglingSourceEntries(cp);
    if (dangling.length) {
      summary['danglingSourceEntries'] = dangling.map(
        (d) => `${d.name} -> ${d.dir} (no resolvable directory — skipped at MRS parity, not an error)`
      );
    }
    const install = resolveInstall(typeof args['mrsInstallPath'] === 'string' ? String(args['mrsInstallPath']) : undefined);
    if (install) {
      const tc = selectProjectToolchain(install, cp);
      if (tc) {
        summary['toolchain'] = { name: tc.name, installLabel: install.label, compiler: tc.compilerC };
        try {
          const entries = buildCompileEntries(cp, tc);
          summary['compileEntryCount'] = entries.length;
          summary['sampleCommand'] = entries.length ? entries[0].arguments.join(' ') : '';
        } catch (e) {
          // round18: the stale-link gate refuses scanning — the READ tool still
          // returns its summary (the AI must be able to SEE the project to
          // diagnose it), carrying the refusal as a note instead of failing
          summary['sampleCommand'] = null;
          summary['scanNote'] = e instanceof Error ? e.message : String(e);
        }
      }
    } else {
      summary['toolchain'] = null;
      summary['note'] = 'no valid MRS install resolved — toolchain/sampleCommand omitted (see mrvc_get_install_info)';
    }
    return summary;
  },

  async mrvc_audit_project(args) {
    const root = toolRoot(args);
    // ONLY the three-file contract up front (round16 P3 #79): requireCproject
    // loads the .cproject and used to turn a damaged one into a bare isError —
    // exactly the project that most needs the structured report. The audit
    // core turns a load failure into a project-xml finding.
    requireProjectContract(root);
    const result = auditProjectConfig(root);
    const findings = result.findings.map((f) => ({ code: f.code, file: f.file, detail: f.detail, fixable: f.fixable }));
    const fixableCount = findings.filter((f) => f.fixable).length;
    // report-only findings (project-name, dangling entries, project-xml …)
    // need no automatic repair and must not make ok:false (round16 P3 #80)
    const reportOnly = findings.filter((f) => !f.fixable);
    return {
      ok: fixableCount === 0,
      findingCount: findings.length,
      fixableCount,
      reportOnlyCount: reportOnly.length,
      findings,
      reportOnly,
      note:
        fixableCount > 0
          ? 'run mrvc_repair_project to execute the fixable ones'
          : findings.length
            ? 'no fixable findings — the report-only findings above need no automatic repair'
            : '',
    };
  },

  async mrvc_repair_project(args) {
    const root = toolRoot(args);
    requireCproject(root); // three-file contract first
    const includeStaleLinks = args['includeStaleLinks'] === true;
    const report = auditProjectConfig(root);
    const fixable = report.findings.filter((f) => f.fixable);
    // a no-op must not leave a redundant backup directory behind (v0.3.8
    // review H4 + re-review #3): with nothing fixable and NO repairable stale
    // link (the planner only finds candidates, it never invents them) the
    // transaction would be zero-write — short-circuit instead
    const staleNow = includeStaleLinks ? staleLinkedFolders(root) : [];
    const staleWritable = staleNow.some((s) => !!s.suggestedFix);
    if (!fixable.length && !staleWritable) {
      const response: Record<string, unknown> = {
        ok: true,
        findingsTotal: report.findings.length,
        fixableCount: 0,
        repaired: [],
        note: 'nothing fixable and no repairable stale links — no backup taken',
      };
      if (includeStaleLinks) {
        response['staleLinksRemaining'] = staleNow.map((s) => ({ name: s.name, location: s.location }));
      }
      return response;
    }
    const written = withBackup(root, () => {
      // the STALE-LINK pass runs FIRST and owns the count (repairProjectConfig
      // no longer auto-repairs on load — audit.ts loads repair:false — so this
      // explicit pass is the only stale-link writer and its return value is
      // the truth)
      let staleRepaired = 0;
      if (includeStaleLinks) {
        const p = readProjectFile(root, { repair: false });
        staleRepaired = repairLinkedResources(root, p);
      }
      // repairProjectConfig keeps its own per-file backup (the extension's
      // Audit-And-Repair shares it); enum-value-missing removals and
      // .template Address clears happen here
      const outcome = fixable.length ? repairProjectConfig(root, fixable) : undefined;
      return {
        repairBackupDir: outcome?.backupDir ?? null,
        repairedFiles: outcome?.repairedFiles ?? [],
        staleLinksRepaired: staleRepaired,
      };
    });
    const response: Record<string, unknown> = {
      ok: true,
      findingsTotal: report.findings.length,
      fixableCount: fixable.length,
      repaired: fixable.map((f) => ({ code: f.code, file: f.file, detail: f.detail })),
      ...written,
    };
    if (includeStaleLinks) {
      // AFTER the repair: what the fixer could not resolve stays listed
      response['staleLinksRemaining'] = staleLinkedFolders(root).map((s) => ({ name: s.name, location: s.location }));
    }
    if (fixable.length === 0 && !includeStaleLinks) {
      response['note'] = 'nothing fixable found — report-only findings (if any) stay visible in mrvc_audit_project';
    }
    return response;
  },

  async mrvc_build(args) {
    const root = toolRoot(args);
    const cp = requireCproject(root);
    const target = args['target'] === 'clean' ? 'clean' : args['target'] === 'rebuild' ? 'rebuild' : 'build';
    if (target !== 'clean') requireLinkedTargets(root); // stale links must not silently shrink the source set
    const all = args['configs'] === 'all';
    const jobs = typeof args['jobs'] === 'number' && args['jobs'] > 0 ? Math.floor(args['jobs']) : 8;
    const analysis = args['analysis'] === true;
    const install = resolveInstall(typeof args['mrsInstallPath'] === 'string' ? String(args['mrsInstallPath']) : undefined);
    if (!install) {
      throw new ToolError('no valid MRS install found — pass mrsInstallPath, set MRVC_MRS_INSTALL_PATH, or install MRS at a conventional location');
    }
    const timeoutSec = buildTimeoutSec(args['timeoutSec']);
    if (all) {
      return buildAllConfigs({ root, cp, target, jobs, analysis, install, timeoutSec });
    }
    // ---- active configuration, extension-parity semantics (review F1–F5) ----
    // cleanOne: no makefile → deterministic no-op WITHOUT make or toolchain;
    // rebuild: clean with the OLD makefile FIRST, a failed clean ABORTS
    // (rebuildOne), then makefiles regenerate and the build runs — the same
    // ordering as the extension, so a changed source list really cleans the
    // old objects; build: generate + make. The toolchain is a build-phase
    // requirement only (a clean never needs it).
    const cwd = containedJoin(root, cp.configName);
    const hasMakefile = fs.existsSync(containedJoin(cwd, 'makefile'));
    const timeoutMs = timeoutSec * 1000;
    const makeOnly = (): string[] => [install.makeBin];
    const runClean = () =>
      runProcess(requireMake(install), ['clean', ...legacyPrintSizeCleanOverride(cwd)], cwd, makeOnly(), timeoutMs, 96 * 1024);
    if (target === 'clean') {
      if (!hasMakefile) {
        return { ok: true, target, config: cp.configName, skipped: true, note: 'no makefile — nothing to clean (never built)' };
      }
      const run = await runClean();
      return {
        ok: run.exitCode === 0 && !run.timedOut,
        target,
        exitCode: run.exitCode,
        timedOut: run.timedOut,
        config: cp.configName,
        outputTail: run.tail,
        outputTruncated: run.truncated,
        note: 'MCP build log is returned here only; it is not written to the extension build record',
      };
    }
    let cleanRun: Awaited<ReturnType<typeof runProcess>> | undefined;
    if (target === 'rebuild' && hasMakefile) {
      cleanRun = await runClean();
      if (cleanRun.exitCode !== 0 || cleanRun.timedOut) {
        // the extension's rebuildOne aborts on a failed clean — carry its
        // tail so the failure is diagnosable (review F4)
        return {
          ok: false,
          target,
          phase: 'clean',
          config: cp.configName,
          exitCode: cleanRun.exitCode,
          timedOut: cleanRun.timedOut,
          outputTail: cleanRun.tail,
          outputTruncated: cleanRun.truncated,
          note: 'clean failed — rebuild aborted before the build phase (extension semantics)',
        };
      }
    }
    const tc = requireToolchain(install, cp);
    const makeExe = requireMake(install);
    const gen = generateMakefiles(cp, tc, { analysis });
    // reuse the generation scan (round16 perf P1)
    const candidateOutputs = gen.outputs ?? buildOutputFiles(cp);
    const preBuildSnap = snapshotExistingOutputs(cwd, candidateOutputs);
    const buildRun = await runProcess(makeExe, [`-j${jobs}`, 'all'], cwd, [path.join(tc.dir, 'bin'), install.makeBin], timeoutMs, 192 * 1024);
    recordBuildOutputs(root, cwd, candidateOutputs, preBuildSnap);
    const result: Record<string, unknown> = {
      ok: buildRun.exitCode === 0 && !buildRun.timedOut,
      target,
      exitCode: buildRun.exitCode,
      timedOut: buildRun.timedOut,
      config: cp.configName,
      toolchain: tc.name,
      generatedMakefiles: gen.files.length,
      sources: gen.sourceCount,
      outputTail: buildRun.tail,
      outputTruncated: buildRun.truncated,
      ...(cleanRun ? { cleanExitCode: cleanRun.exitCode } : {}),
      ...(target === 'rebuild' && !hasMakefile ? { cleanSkipped: true } : {}),
      // round6 P3.1: the MCP build does NOT write the extension's build
      // record (the record feeds the download-target resolution and carries
      // the full instruction list that only the extension pipeline captures)
      // — this build's log lives ONLY in outputTail/output here
      note: 'MCP build log is returned here only; it is not written to the extension build record',
    };
    result['products'] = productsFor(cp, cwd);
    return result;
  },

  async mrvc_compile_file(args) {
    const root = toolRoot(args);
    requireCproject(root); // the three-file contract first (v0.3.8 review M7)
    const { index, names } = configIndexOrThrow(root, args['configIndex']);
    const cp = Cproject.loadConfigAt(root, index, { repairProject: false });
    const rawFile = typeof args['file'] === 'string' ? args['file'] : '';
    if (!rawFile.trim()) throw new ToolError('file is required — the logic path of the source file');
    const { logic, abs } = resolveLogicPath(root, cp, rawFile);
    if (!fs.statSync(abs).isFile()) {
      throw new ToolError(`"${logic}" is a directory — compile_file takes a single source file`);
    }
    // a tree-Removed file never reaches the makefiles — the make error for a
    // missing target would be opaque, refuse with the reason instead
    if (logicallyRemoved(root, logic)) {
      throw new ToolError(`"${logic}" is logically removed from the project (filteredResources) — restore it first`);
    }
    const cl = classifySourceExt(logic);
    if (!cl) {
      throw new ToolError(`"${logic}" is not a compilable source file (.c/.cpp/.cc/.cxx/.s/.S)`);
    }
    if (!cp.isCpp && cl.kind === 'cpp') {
      throw new ToolError(`the project is a plain-C project — there is no C++ tool to compile "${logic}" with (switch the project type first)`);
    }
    if (isOutputDirLogicPath(cp, logic)) {
      throw new ToolError(`"${logic}" is inside a build output directory — output directories are excluded from compilation`);
    }
    if (isLogicExcluded(cp, logic)) {
      throw new ToolError(`"${logic}" is excluded from the build — re-include it first (mrvc_set_build_exclusion action:"include")`);
    }
    const install = resolveInstall(typeof args['mrsInstallPath'] === 'string' ? String(args['mrsInstallPath']) : undefined);
    if (!install) throw new ToolError('no valid MRS install found (see mrvc_get_install_info)');
    requireLinkedTargets(root); // stale links must not silently shrink the source set
    const tc = requireToolchain(install, cp);
    const makeExe = requireMake(install);
    const buildDir = containedJoin(root, cp.configName);
    const gen = generateMakefiles(cp, tc, {});
    const objTarget = objectTargetFor(logic);
    const arg = singleFileSpawnArg(objTarget);
    if (arg.error || !arg.arg) throw new ToolError(`cannot hand the target to make safely: ${arg.error ?? 'invalid target'}`);
    const candidateOutputs = [objTarget, objTarget.slice(0, -2) + '.d', objTarget.slice(0, -2) + '.su'];
    const preBuildSnap = snapshotExistingOutputs(buildDir, candidateOutputs);
    const run = await runProcess(makeExe, [arg.arg], buildDir, [path.join(tc.dir, 'bin'), install.makeBin], buildTimeoutSec(args['timeoutSec']) * 1000, 192 * 1024);
    recordBuildOutputs(root, buildDir, candidateOutputs, preBuildSnap);
    return {
      ok: run.exitCode === 0 && !run.timedOut,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      file: logic,
      objectTarget: objTarget,
      config: cp.configName,
      toolchain: tc.name,
      generatedMakefiles: gen.files.length,
      outputTail: run.tail,
      outputTruncated: run.truncated,
      note: 'MCP result is returned here only; the extension build record is not written',
    };
  },

  async mrvc_delete_output(args) {
    const root = toolRoot(args);
    const cp = requireCproject(root);
    const scope = args['scope'] === 'all' ? 'all' : args['scope'] === 'active' ? 'active' : '';
    if (!scope) throw new ToolError(`scope must be "active" or "all" (got ${JSON.stringify(args['scope'])})`);
    const keepImages = args['keepImages'] === true;
    if (scope === 'active') {
      const dir = containedJoin(root, cp.configName);
      if (!fs.existsSync(dir)) {
        return { ok: true, scope, skipped: true, note: 'no output directory — the project has never been built' };
      }
      // (review round7 P1) file-level claimed set: only what the build writes
      // is deleted; linker inputs and stored data in the output dir survive
      // and come back as `survivors`
      const shared = activeDirSharedOutput(root, cp);
      const claimed = buildOutputFiles(cp);
      if (keepImages) {
        // keep lists and ownership targets share the generator's naming across
        // all configurations folding to the active output directory (round13 P2 #1, round14 P3 #1/#2)
        const { removed, kept: survivors } = clearOutputDir(root, dir, shared.keep, shared.targets, claimed);
        return { ok: true, scope, config: cp.configName, keepImages: true, kept: shared.keep, filesCleared: removed, survivors };
      }
      const r = removeOutputDir(root, dir, shared.targets, claimed);
      if (!r.removed) {
        return { ok: true, scope, config: cp.configName, keepImages: false, skipped: true, filesCleared: r.files, note: 'output directory was already absent' };
      }
      return { ok: true, scope, config: cp.configName, keepImages: false, removedDir: cp.configName, filesCleared: r.files };
    }
    const names = listConfigurations(root);
    const specs = names.map((cfg, i) => {
      const ci = Cproject.loadConfigAt(root, i, { repairProject: false });
      return {
        dir: containedJoin(root, cfg),
        keep: keepImages ? imageKeepNames(ci.targetName, ci.outputPrefix) : undefined,
        target: ci.outputPrefix + ci.targetName,
        claimed: buildOutputFiles(ci),
      };
    });
    const r = deleteConfigOutputs(root, specs);
    return { ok: true, scope, configs: names, keepImages, ...r };
  },

  async mrvc_check_preprocessor(args) {
    const cp = requireCproject(toolRoot(args));
    const divergences = ppDivergences(cp).map((d) => ({
      name: d.name,
      occurrences: d.occurrences.map((o) => ({ tool: o.tool, stored: o.raw, value: o.value })),
    }));
    return {
      ok: divergences.length === 0,
      divergenceCount: divergences.length,
      lists: ['c.compiler.defs', 'cpp.compiler.defs', 'assembler.defs'],
      divergences,
      note:
        divergences.length === 0
          ? 'all three preprocessor define lists agree'
          : 'the same macro is defined with different values in different preprocessor lists — align them in the extension properties page',
    };
  },

  async mrvc_set_config_option(args) {
    const root = toolRoot(args);
    requireCproject(root); // three-file contract first
    const field = String(args['field'] ?? '');
    const { index, names } = configIndexOrThrow(root, args['configIndex']);
    const language = typeof args['language'] === 'string' && args['language'] ? args['language'] : 'both';
    // an unknown language value must not fall through to the both-twins write
    // (it would touch two lists the caller never asked for — round13 P3.1)
    if (!['both', 'c', 'cpp', 'asm'].includes(language)) {
      throw new ToolError(`unknown language "${language}" — valid: both, c, cpp, asm`);
    }

    // ---- optimization level: enumerated, same id composition as Apply ----
    if (field === 'optimizationLevel') {
      if (language !== 'both') throw new ToolError('the optimization level has no language twins — drop "language"');
      const level = typeof args['value'] === 'string' ? args['value'].trim() : '';
      if (!(OPT_LEVELS as readonly string[]).includes(level)) {
        throw new ToolError(
          `unknown optimization level "${level}" — valid: ${OPT_LEVELS.join(', ')} ` +
            '(size=-Os, none=-O0, optimize=-O1, more=-O2, most=-O3, fast=-Ofast, debug=-Og, z=-Oz)'
        );
      }
      const before = Cproject.loadConfigAt(root, index, { repairProject: false }).optimizationLevel;
      const written = withBackup(root, () => {
        const cp = Cproject.loadConfigAt(root, index, { repairProject: false });
        cp.setOptionValue('optimization.level', OPT_LEVEL_ID + level);
        cp.save();
        return {};
      });
      return { ok: true, field, config: names[index], before, after: level, ...written };
    }

    // ---- second batch: bools / enums / linker lists / build identity ----
    const extra = EXTRA_OPTION_FIELDS[field];
    if (extra && extra.kind === 'bool') {
      const targets: string[] = [];
      if (extra.global) {
        if (language !== 'both') throw new ToolError(`"${field}" is a global option — it has no language twins, drop "language"`);
        targets.push(extra.global);
      } else {
        if (language === 'asm') throw new ToolError(`"${field}" has no assembler option`);
        for (const l of language === 'c' ? ['c'] : language === 'cpp' ? ['cpp'] : ['c', 'cpp']) {
          const sfx = l === 'c' ? extra.c : extra.cpp;
          if (sfx) targets.push(sfx);
        }
      }
      if (typeof args['value'] !== 'boolean') throw new ToolError(`value must be true or false for "${field}"`);
      const v = args['value'];
      const load = () => Cproject.loadConfigAt(root, index, { repairProject: false });
      const boolDefault = (sfx: string): boolean => (extra.kind === 'bool' ? (extra.defaults?.[sfx] ?? false) : false);
      const before: Record<string, boolean> = {};
      for (const sfx of targets) before[sfx] = load().optionBool(sfx, boolDefault(sfx));
      const written = withBackup(root, () => {
        const cp = load();
        for (const sfx of targets) cp.setOptionBool(sfx, v, true);
        cp.save();
        return {};
      });
      const after: Record<string, boolean> = {};
      for (const sfx of targets) after[sfx] = load().optionBool(sfx, boolDefault(sfx));
      return { ok: true, field, config: names[index], language, before, after, ...written };
    }
    if (extra && extra.kind === 'enum') {
      if (language !== 'both' && language !== extra.onlyLanguage) {
        throw new ToolError(`"${field}" belongs to the ${extra.onlyLanguage ?? 'global (language-independent)'} side — language "${language}" does not apply`);
      }
      const v = typeof args['value'] === 'string' ? args['value'].trim() : '';
      if (!(extra.options as readonly string[]).includes(v)) {
        throw new ToolError(
          `unknown value "${v}" for "${field}" — valid: ${extra.options.join(', ')}` +
            (extra.onlyLanguage
              ? ' ("default" is not accepted: MRS always keeps one stored choice — write a specific id)'
              : '')
        );
      }
      const load = () => Cproject.loadConfigAt(root, index, { repairProject: false });
      const before = load().optionEnum(extra.suffix) ?? null;
      const written = withBackup(root, () => {
        const cp = load();
        cp.setOptionValue(extra.suffix, extra.enumBase + v);
        cp.save();
        return {};
      });
      const after = load().optionEnum(extra.suffix) ?? null;
      return { ok: true, field, config: names[index], before, after: v, stored: after, ...written };
    }
    if (extra && extra.kind === 'list') {
      if (language === 'asm') throw new ToolError(`"${field}" has no assembler option`);
      const targets = (language === 'c' ? ['c'] : language === 'cpp' ? ['cpp'] : ['c', 'cpp']).map((l) => ({
        lang: l,
        suffix: l === 'c' ? extra.c : extra.cpp,
      }));
      const raw = args['value'];
      if (!Array.isArray(raw) || raw.some((v) => typeof v !== 'string')) {
        throw new ToolError(`value must be an array of strings for "${field}" (an empty array clears the list)`);
      }
      const cleaned = (raw as string[]).map((v) => v.replace(/^"(.*)"$/, '$1').trim()).filter((v) => v);
      // the same write guard the field-suffix branch applies: project data
      // may carry MRVC macros but never a make function or a make-escaped
      // shell substitution (round16 P3-1 follow-up — this list branch was
      // missing the check, so libSearchPaths/userObjects/linkedLibs could
      // smuggle one into the .cproject)
      for (const v of cleaned) {
        const fn = makeFunctionCallProblem(v);
        if (fn) throw new ToolError(`value "${v}" contains a ${fn} — make functions are not allowed in project options`);
      }
      const values = extra.paths ? cleaned.map((v) => normalizeStoredPath(root, v)) : cleaned;
      const load = () => Cproject.loadConfigAt(root, index, { repairProject: false });
      const before: Record<string, string[]> = {};
      for (const t of targets) before[t.lang] = load().listOption(t.suffix).values;
      const written = withBackup(root, () => {
        const cp = load();
        for (const t of targets) cp.setOptionList(t.suffix, values);
        cp.save();
        return {};
      });
      return { ok: true, field, config: names[index], language, before, after: values, ...written };
    }
    if (extra && extra.kind === 'identity') {
      if (language !== 'both') throw new ToolError(`"${field}" is build identity — it has no language twins, drop "language"`);
      const v = typeof args['value'] === 'string' ? args['value'].trim() : '';
      if (!v) throw new ToolError(`value must be a non-empty string for "${field}"`);
      const identityErr = validateBuildIdentityField(extra.id === 'artifactName' ? 'artifactName' : 'outputPrefix', v, {
        // the EVT canonical default: ${ProjName} is what every stock CH…EVT
        // .cproject stores, and the properties page accepts it verbatim
        // (round16 P3 #65) — only artifactName has the macro form
        allowProjNameMacro: extra.id === 'artifactName',
      });
      if (identityErr) throw new ToolError(identityErr);
      const load = () => Cproject.loadConfigAt(root, index, { repairProject: false });
      const beforeModel = load();
      const before =
        extra.id === 'artifactName'
          ? { artifactName: beforeModel.artifactNameRaw, targetName: beforeModel.targetName }
          : { outputPrefix: beforeModel.outputPrefix };
      const written = withBackup(root, () => {
        const cp = load();
        cp.setBuildIdentity(extra.id === 'artifactName' ? { artifactName: v } : { outputPrefix: v });
        // a minimal .cproject carries no C/C++ linker <tool> — the prefix
        // would silently no-op. Crisp refusal over a silent no-op.
        if (extra.id === 'outputPrefix' && cp.outputPrefix !== v) {
          throw new ToolError('the .cproject carries no C/C++ linker <tool> element to hold outputPrefix — open and Apply the properties page once to materialize the toolchain block');
        }
        cp.save();
        return {};
      });
      const afterModel = load();
      const after =
        extra.id === 'artifactName'
          ? { artifactName: afterModel.artifactNameRaw, targetName: afterModel.targetName }
          : { outputPrefix: afterModel.outputPrefix };
      const result: Record<string, unknown> = { ok: true, field, config: names[index], before, after, ...written };
      if (extra.id === 'artifactName') {
        result['note'] = 'the artifact name changed — re-check the .template Target Path (download resolution) before the next flash';
      }
      return result;
    }

    // ---- list fields ----
    const def = CONFIG_FIELD_SUFFIXES[field];
    if (!def) {
      throw new ToolError(
        `unknown field "${field}" — valid: ${Object.keys(CONFIG_FIELD_SUFFIXES).join(', ')}, optimizationLevel, ` +
          `${Object.keys(EXTRA_OPTION_FIELDS).join(', ')}`
      );
    }
    if (language === 'asm' && field !== 'includePaths') {
      throw new ToolError('language "asm" applies to includePaths only');
    }
    const langs: Array<'c' | 'cpp' | 'asm'> = language === 'c' ? ['c'] : language === 'cpp' ? ['cpp'] : language === 'asm' ? ['asm'] : ['c', 'cpp'];
    const targets = langs.map((l) => ({ lang: l, suffix: def[l as 'c' | 'cpp' | 'asm'] })).filter((t) => t.suffix);
    if (!targets.length) {
      throw new ToolError(`field "${field}" has no ${language} option to write`);
    }
    const raw = args['value'];
    if (!Array.isArray(raw) || raw.some((v) => typeof v !== 'string')) {
      throw new ToolError(`value must be an array of strings for "${field}" (an empty array clears the list)`);
    }
    // the extension's list round-trip: getters strip ONE surrounding quote
    // pair, setters trim and drop empties — mirror that so what
    // mrvc_get_project_config shows is exactly what a write-back stores
    const cleaned = (raw as string[]).map((v) => v.replace(/^"(.*)"$/, '$1').trim()).filter((v) => v);
    // project data may carry MRVC macros (${workspace_loc:...}, ${ProjName})
    // but never a make function — that would execute while make reads the
    // generated file on the next build (round16 P2 #15, write side)
    for (const v of cleaned) {
      const fn = makeFunctionCallProblem(v);
      if (fn) throw new ToolError(`value "${v}" contains a ${fn} — make functions are not allowed in project options`);
    }
    const values = def.paths ? cleaned.map((v) => normalizeStoredPath(root, v)) : cleaned;
    const beforeModel = Cproject.loadConfigAt(root, index, { repairProject: false });
    const before: Record<string, string[]> = {};
    for (const t of targets) before[t.lang] = beforeModel.listOption(t.suffix!).values;
    const written = withBackup(root, () => {
      const cp = Cproject.loadConfigAt(root, index, { repairProject: false });
      for (const t of targets) cp.setOptionList(t.suffix!, values);
      cp.save();
      return {};
    });
    return { ok: true, field, config: names[index], language, before, after: values, ...written };
  },

  async mrvc_manage_configurations(args) {
    const root = toolRoot(args);
    requireCproject(root); // three-file contract first
    const action = String(args['action'] ?? '');
    const strArg = (k: string): string | undefined => {
      const v = args[k];
      return typeof v === 'string' && v.trim() ? v.trim() : undefined;
    };
    const intArg = (k: string): number | undefined => {
      const v = args[k];
      return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined;
    };
    if (action === 'list') {
      const list = listConfigurations(root);
      return { ok: true, action, names: list, active: list[0] ?? null };
    }
    if (action !== 'add' && action !== 'rename' && action !== 'delete' && action !== 'setActive') {
      throw new ToolError(`unknown action "${action}" — valid: list, add, rename, delete, setActive`);
    }
    // the mutation runs INSIDE the guard: backup first, mutate, re-parse
    return withBackup(root, () => {
      let outcome: Record<string, unknown>;
      if (action === 'add') {
        const name = strArg('name');
        if (!name) throw new ToolError('add needs "name" — the new configuration name');
        outcome = { action, ...addConfiguration(root, name, strArg('copyFrom'), intArg('copyFromIndex')) };
      } else if (action === 'rename') {
        const name = strArg('name');
        const newName = strArg('newName');
        if (!name || !newName) throw new ToolError('rename needs "name" (existing) and "newName"');
        outcome = { action, ...renameConfiguration(root, name, newName, intArg('index')) };
      } else if (action === 'delete') {
        const name = strArg('name');
        if (!name) throw new ToolError('delete needs "name"');
        outcome = { action, ...deleteConfiguration(root, name, intArg('index')) };
      } else {
        // setActive: MRS 保存 semantics — the chosen block MOVES to index 0
        // (C,A,B order, never a swap), the .template Target Path follows and
        // the marker snapshot reorders with it; a no-op when already active
        const name = strArg('name');
        if (!name) throw new ToolError('setActive needs "name" — the configuration to make active');
        outcome = { action, ...switchConfiguration(root, name, intArg('index')) };
      }
      return { ok: true, ...outcome };
    });
  },

  async mrvc_set_build_exclusion(args) {
    const root = toolRoot(args);
    const cp = requireCproject(root);
    const action = args['action'] === 'exclude' ? 'exclude' : args['action'] === 'include' ? 'include' : args['action'] === 'check' ? 'check' : '';
    if (!action) throw new ToolError('action must be one of: exclude, include, check');
    const rawPath = typeof args['path'] === 'string' ? args['path'] : '';
    if (!rawPath.trim()) throw new ToolError('path is required — the logic path (project-relative, or LinkName/sub/path)');
    const logic = resolveLogicPath(root, cp, rawPath).logic;
    const isOutDir = isOutputDirLogicPath(cp, logic);
    if (action === 'check') {
      return {
        ok: true,
        action,
        path: logic,
        excluded: isOutDir || isLogicExcluded(cp, logic),
        ...(isOutDir ? { outputDirectory: true } : {}),
        rootTokens: exclusionTokens(cp).rootTokens,
        namedEntries: cp.sourceEntries.filter((e) => e.name !== '').map((e) => e.name),
        note: 'read-only',
      };
    }
    if (isOutDir) {
      throw new ToolError(`"${logic}" is inside a build output directory — output directories are always excluded from compilation and cannot be toggled`);
    }
    const wasExcluded = isLogicExcluded(cp, logic);
    const written = withBackup(root, () => {
      // the fresh load inside the guard: excludeResource/includeResource walk
      // the ACTIVE configuration's sourceEntries (entriesConfig = index 0,
      // MRS parity) and encode the marker semantics themselves — a named
      // entry is removed on exclude, re-created on include
      const fresh = Cproject.load(root, { repairProject: false });
      if (action === 'exclude') fresh.excludeResource(logic);
      else fresh.includeResource(logic);
      fresh.save();
      return {};
    });
    const after = Cproject.load(root, { repairProject: false });
    return {
      ok: true,
      action,
      path: logic,
      wasExcluded,
      excludedNow: isLogicExcluded(after, logic),
      rootTokens: exclusionTokens(after).rootTokens,
      namedEntries: after.sourceEntries.filter((e) => e.name !== '').map((e) => e.name),
      ...written,
    };
  },

  async mrvc_rename_project(args) {
    const root = toolRoot(args);
    requireCproject(root);
    const newName = typeof args['newName'] === 'string' ? args['newName'].trim() : '';
    if (!newName) throw new ToolError('newName is required — a single safe path segment');
    // validate BEFORE anything composes a path from it: the failure cleanup
    // below removes "<newName>.wvproj/.launch", and an unvalidated name could
    // make that rmSync reach outside the project root. The FULL safe-name
    // rule (dots, trailing dot/space, control characters, Windows device
    // names) plus no whitespace — a project name is a path segment
    // (v0.3.8 review M6)
    if (!isSafeLinkName(newName) || /\s/.test(newName)) {
      throw new ToolError(
        `newName must be a single safe path segment (no separators, whitespace, control characters, "."/"..", trailing dot/space, or Windows reserved device names): "${newName}"`
      );
    }
    // build identity charset: a project name feeds ${ProjName} — the EVT
    // default artifactName — so the metacharacters the makefile generator
    // refuses for the target/recipe text must be refused HERE, before the
    // rename leaves a project that cannot build (round16 P2 #8)
    if (/[=$`'&;]/.test(newName)) {
      throw new ToolError(
        `newName contains a make/shell metacharacter ($ = \` ' & ;) that the generated makefiles cannot express: "${newName}"`
      );
    }
    const oldName = readProjectFile(root, { repair: false }).name ?? path.basename(root);
    if (newName === oldName) {
      return { ok: true, oldName, newName, changed: false, note: 'same name — nothing written' };
    }
    // the GENERIC withBackup cannot wrap a rename: the transaction LEGITIMATELY
    // removes <old>.wvproj / <old>.launch and creates them under the new name —
    // re-parsing the backed-up old paths would ENOENT and roll a SUCCESSFUL
    // rename back. Same backup set, restore-on-failure, but the post-checks
    // run under the POST-rename spellings instead.
    const backupDir = newBackupDir(root);
    const targets = projectWriteTargets(root);
    for (const b of targets) fs.copyFileSync(containedJoin(root, b), path.join(backupDir, b));
    try {
      renameProject(root, newName);
      // post-checks: the .project must parse; the launch — when one existed —
      // must be valid XML under the new name; the new marker is an empty
      // snapshot by core contract (MRS never reads it), existence is enough
      readProjectFile(root, { repair: false });
      const newMarker = containedJoin(root, `${newName}.wvproj`);
      if (!fs.existsSync(newMarker)) {
        throw new ToolError(`rename did not produce the ${newName}.wvproj marker`);
      }
      // every .launch must still exist and parse under the new name. Only a
      // launch named after the OLD PROJECT follows the rename — custom-named
      // launches (a.launch/b.launch) keep their filenames, so demanding
      // `<newName>.launch` whenever ANY launch existed falsely failed
      // custom-launch-only projects (round28 P2-1)
      const launchesNow = fs.readdirSync(root).filter((f) => f.toLowerCase().endsWith('.launch'));
      for (const b of targets) {
        if (!b.toLowerCase().endsWith('.launch')) continue;
        const expected =
          b.toLowerCase() === `${oldName.toLowerCase()}.launch` ? `${newName.toLowerCase()}.launch` : b.toLowerCase();
        // look the REAL on-disk spelling back up: `expected` is fold-normalized
        // and reading it verbatim throws ENOENT on case-sensitive filesystems
        // (Linux / case-sensitive APFS) whenever the name carries an uppercase
        // letter — a SUCCESSFUL rename would then be rolled back (review H1)
        const actual = launchesNow.find((f) => f.toLowerCase() === expected);
        if (!actual) {
          throw new ToolError(`rename lost the launch configuration ${b}`);
        }
        parseXml(fs.readFileSync(containedJoin(root, actual), 'utf-8'));
      }
      return { ok: true, oldName, newName, backupDir, backedUp: targets };
    } catch (e) {
      for (const b of targets) fs.copyFileSync(path.join(backupDir, b), containedJoin(root, b));
      // remove the half-renamed marker/launch the byte restore cannot reach —
      // but never a file the restore just RECREATED (a same-named original)
      for (const stale of [`${newName}.wvproj`, `${newName}.launch`]) {
        try {
          if (targets.some((b) => foldPathOnPlatform(b) === foldPathOnPlatform(stale))) continue;
          const p = containedJoin(root, stale);
          if (fs.existsSync(p)) fs.rmSync(p, { force: true });
        } catch {
          /* best effort — the diagnostic error below matters more */
        }
      }
      throw e;
    }
  },

  async mrvc_switch_project_type(args) {
    const root = toolRoot(args);
    const cp = requireCproject(root);
    if (typeof args['cpp'] !== 'boolean') {
      throw new ToolError('cpp is required and must be true (convert to C++) or false (convert back to C)');
    }
    const want = args['cpp'];
    const is = cp.isCpp;
    if (want === is) {
      return { ok: true, cpp: is, changed: false, note: `the project is already ${is ? 'C++' : 'C'} — nothing written` };
    }
    const written = withBackup(root, () => {
      const mirrored = setProjectCpp(root, want);
      return { mirrored: mirrored.mirrored };
    });
    return { ok: true, cpp: want, changed: true, ...written };
  },

  async mrvc_list_linked_folders(args) {
    const root = toolRoot(args);
    requireCproject(root); // three-file contract first
    // STRICT read: repair:false keeps readProjectFile from rewriting stale
    // absolute links on our behalf (round13 P3.3 — a read-only tool must not
    // mutate the project, not even the auto-repair the extension does on
    // first open)
    const folders = readProjectFile(root, { repair: false }).linkedResources.map((l) => ({
      name: l.name,
      type: l.type,
      locationUri: l.locationUri,
      location: l.location,
      exists: fs.existsSync(l.location) && fs.statSync(l.location).isDirectory(),
    }));
    return { ok: true, count: folders.length, folders };
  },

  async mrvc_add_linked_folder(args) {
    const root = toolRoot(args);
    requireCproject(root);
    const name = typeof args['name'] === 'string' ? args['name'].trim() : '';
    const rawName = typeof args['name'] === 'string' ? args['name'] : '';
    if (!name) throw new ToolError('name is required — the link name shown in the project tree');
    // the FULL core safe-name rule (round21 P3-2): separators/controls,
    // dot-only names, trailing dot/space and Windows device names — the old
    // charset pre-check was a subset and the real refusal surfaced only
    // inside the backup transaction
    if (!isSafeLinkName(name)) {
      throw new ToolError(
        `link name "${name}" is not safe — a link name must be a single safe directory segment (no separators, control characters, "."/"..", trailing dot/space, or Windows reserved device names)`
      );
    }
    // the raw value must carry no trailing/leading dot/space either: a
    // silent trim would write a different name than the caller sent
    // (round23 P3-3 — "Trail " used to be accepted as "Trail")
    if (rawName !== name) {
      throw new ToolError(`link name must not have leading/trailing spaces ("${rawName}")`);
    }
    const location = typeof args['location'] === 'string' ? args['location'].trim() : '';
    if (!location) throw new ToolError('location is required — an absolute path to an existing directory');
    if (!path.isAbsolute(location)) {
      // a relative path would silently resolve against the SERVER working
      // directory — refuse instead of linking something the caller never
      // meant (round13 P3.3)
      throw new ToolError(`location must be an ABSOLUTE path (got "${location}")`);
    }
    const abs = path.resolve(location);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      throw new ToolError(`location is not an existing directory: ${abs}`);
    }
    // linking the project root (or an ancestor containing it) re-scans the
    // whole tree under the link name — refuse BEFORE any backup (round21 P2-2)
    assertSafeLinkTarget(root, abs);
    // crisp duplicate error BEFORE any backup is taken (addLinkedFolder throws
    // the same refusal, but only after its own fresh .project parse).
    // Case-folded on win32: "Foo" and "foo" are one physical directory, and
    // two links over it race their object files (round21 P2-1)
    const foldN = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s);
    const present = readProjectFile(root, { repair: false }).linkedResources;
    const existing = present.find((l) => foldN(l.name) === foldN(name));
    if (existing) {
      throw new ToolError(`a linked folder named "${name}" already exists as "${existing.name}" (${existing.locationUri})`);
    }
    const added = withBackup(root, () => {
      // addLinkedFolder composes the PARENT-N-PROJECT_LOC form itself (.project);
      // the .cproject integration below is the SAME set of updates the
      // extension's Add command makes (linkedFolders.ts): include paths for C,
      // the assembler and — on a C++ project — the cpp compiler list (C++ -I
      // and IntelliSense read only cpp.compiler.include.paths), the link
      // excluded from the root scan, and a named sourceEntry — otherwise the
      // linked headers would not resolve and the build semantics would differ
      // from the extension (round13 P2.2, round16 P2 #9)
      const r = addLinkedFolder(root, name, abs);
      const logic = '${workspace_loc:/${ProjName}/' + name + '}';
      // include lists go into EVERY configuration (round16 P2 #10): Rebuild
      // All Configurations generates and builds each <cconfiguration> from its
      // own option set, so a link wired only into the active one fails every
      // other configuration with missing headers
      const names = listConfigurations(root);
      // a .cproject with a bare <configuration> and no <cconfiguration>
      // wrappers has no NAMES but still one configuration (Cproject falls
      // back to it) — loop over index 0 instead of integrating nothing
      // (round16 follow-up)
      const configCount = Math.max(names.length, 1);
      for (let i = 0; i < configCount; i++) {
        const cp = Cproject.loadConfigAt(root, i, { repairProject: false });
        cp.addToListOption('c.compiler.include.paths', logic);
        cp.addToListOption('assembler.include.paths', logic);
        if (cp.isCpp) cp.addToListOption('cpp.compiler.include.paths', logic);
        // sourceEntry/excluding stay on configuration 0 only — MRS reads the
        // exclusion table from the ACTIVE configuration (entriesConfig)
        if (i === 0) {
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
      return { name: r.name, locationUri: r.locationUri, location: r.location, integratedIntoBuild: true };
    });
    return { ok: true, ...added };
  },

  async mrvc_change_linked_folder_target(args) {
    const root = toolRoot(args);
    requireCproject(root);
    const rawName = typeof args['name'] === 'string' ? args['name'].trim() : '';
    if (!rawName) throw new ToolError('name is required — the link name to re-target');
    const newTargetRaw = typeof args['newTarget'] === 'string' ? args['newTarget'].trim() : '';
    if (!newTargetRaw) throw new ToolError('newTarget is required — an absolute directory path');
    if (!path.isAbsolute(newTargetRaw)) throw new ToolError(`newTarget must be an ABSOLUTE path (got "${newTargetRaw}")`);
    const newTarget = path.resolve(newTargetRaw);
    // fold-match the link so a case-variant name resolves to the canonical
    // spelling the .project stores (core writes by EXACT name)
    const foldN = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s);
    const present = readProjectFile(root, { repair: false }).linkedResources;
    const link = present.find((l) => foldN(l.name) === foldN(rawName));
    if (!link) {
      throw new ToolError(`no linked folder named "${rawName}" — present: ${present.map((l) => l.name).join(', ') || '(none)'}`);
    }
    // crisp refusal BEFORE any backup — the same pre-check add_linked_folder runs
    assertSafeLinkTarget(root, newTarget);
    const written = withBackup(root, () => {
      const r = changeLinkedFolderTarget(root, link.name, newTarget);
      if (!r) throw new ToolError(`link "${link.name}" has no location element to rewrite`);
      return { name: r.name, locationUri: r.locationUri, location: r.location };
    });
    const usable = !unscannableLinkedTarget(newTarget);
    return {
      ok: true,
      ...written,
      ...(usable
        ? {}
        : {
            warning:
              'the new target is missing or not a readable directory — builds refuse until it resolves (mrvc_repair_project includeStaleLinks can re-point it)',
          }),
    };
  },

  async mrvc_remove_linked_folder(args) {
    const root = toolRoot(args);
    requireCproject(root);
    const name = typeof args['name'] === 'string' ? args['name'].trim() : '';
    if (!name) throw new ToolError('name is required — the link name to remove');
    const present = readProjectFile(root, { repair: false }).linkedResources;
    const before = present.find((l) => l.name === name);
    if (!before) {
      throw new ToolError(`no linked folder named "${name}" — present: ${present.map((l) => l.name).join(', ') || '(none)'}`);
    }
    const removed = withBackup(root, () => {
      // .project first, then clean the .cproject references the same way the
      // extension's Remove command does: the include-path entries (C,
      // assembler and — on a C++ project — the cpp compiler list), the named
      // sourceEntry and the root-scan excluding token (round13 P2.2,
      // round16 P2 #9/#10). No inner catch: an unreferenced folder makes
      // every step a silent no-op, so anything that throws here is a REAL
      // failure and must roll the whole transaction back through the guard.
      removeLinkedFolder(root, name);
      const logic = '${workspace_loc:/${ProjName}/' + name + '}';
      // include lists live in EVERY configuration (round16 P2 #10); the
      // sourceEntry/excluding table stays on configuration 0 (MRS reads it
      // from the ACTIVE configuration)
      const names = listConfigurations(root);
      // bare <configuration> fallback exactly like the add path (round16 follow-up)
      const configCount = Math.max(names.length, 1);
      for (let i = 0; i < configCount; i++) {
        const cp = Cproject.loadConfigAt(root, i, { repairProject: false });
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
      return { integratedIntoBuild: true };
    });
    return {
      ok: true,
      removed: { name: before.name, locationUri: before.locationUri, location: before.location },
      ...removed,
    };
  },

  async mrvc_stack_usage(args) {
    const root = toolRoot(args);
    const cp = requireCproject(root);
    const buildDir = containedJoin(root, cp.configName);
    const contents = collectAnalysisFiles(buildDir, (n) => n.endsWith('.su'));
    if (!contents.length) {
      throw new ToolError(
        `no .su files under ${buildDir} — stack usage needs a build with analysis enabled (mrvc_build analysis:true, or the extension's mrvc.build.analysis setting)`
      );
    }
    const records = parseStackUsage(contents);
    if (!records.length) {
      throw new ToolError('the .su files contain no parseable records');
    }
    const limit = typeof args['limit'] === 'number' && args['limit'] > 0 ? Math.min(2000, Math.max(1, Math.floor(args['limit']))) : 50;
    const sorted = [...records].sort((a, b) => b.size - a.size);
    return {
      ok: true,
      config: cp.configName,
      functionCount: records.length,
      totalOwnStack: records.reduce((s, r) => s + r.size, 0),
      dynamicFrames: records.filter((r) => !r.isStatic).map((r) => r.name),
      top: sorted.slice(0, limit),
      truncated: records.length > limit,
      note: 'totalOwnStack is the per-function own-size sum (no call-path weighting), not a worst-case path',
    };
  },

  async mrvc_call_analysis(args) {
    const root = toolRoot(args);
    const cp = requireCproject(root);
    const buildDir = containedJoin(root, cp.configName);
    const dumps = collectAnalysisFiles(buildDir, isExpandDump);
    if (!dumps.length) {
      throw new ToolError(
        `no -fdump-rtl-expand dumps under ${buildDir} — call analysis needs a build with analysis enabled (mrvc_build analysis:true, or the extension's mrvc.build.analysis setting)`
      );
    }
    // mergeDumpCalls dedupes caller+callee across TUs (round16 P3 #69): a
    // static inline function expanded in several dumps yields ONE edge.
    const calls = mergeDumpCalls(dumps);
    if (!calls.length) {
      throw new ToolError('the expand dumps contain no parseable call edges');
    }
    const limit = typeof args['limit'] === 'number' && args['limit'] > 0 ? Math.min(20000, Math.max(1, Math.floor(args['limit']))) : 200;
    const callers = new Set(calls.map((c) => c.caller));
    const callees = new Set(calls.map((c) => c.callee));
    return {
      ok: true,
      config: cp.configName,
      edgeCount: calls.length,
      callerCount: callers.size,
      calleeCount: callees.size,
      edges: calls.slice(0, limit),
      truncated: calls.length > limit,
    };
  },

  async mrvc_get_build_log(args) {
    const root = toolRoot(args);
    requireCproject(root);
    const record = buildRecordFile(root);
    const lines = typeof args['lines'] === 'number' && args['lines'] > 0 ? Math.floor(args['lines']) : 100;
    if (!fs.existsSync(record)) {
      return { ok: true, exists: false, recordFile: record, tail: '' };
    }
    const content = fs.readFileSync(record, 'utf-8');
    const all = content.split(/\r?\n/);
    return { ok: true, exists: true, recordFile: record, tail: all.slice(-lines).join('\n') };
  },

  async mrvc_export_cmake(args) {
    const root = toolRoot(args);
    const cp = requireCproject(root);
    requireLinkedTargets(root); // stale links must not silently shrink the exported source set
    const install = resolveInstall(typeof args['mrsInstallPath'] === 'string' ? String(args['mrsInstallPath']) : undefined);
    if (!install) throw new ToolError('no valid MRS install found (see mrvc_get_install_info)');
    const tc = requireToolchain(install, cp);
    const file = path.join(root, 'CMakeLists.txt');
    const overwrite = args['overwrite'] === true;
    if (fs.existsSync(file) && !overwrite) {
      throw new ToolError(
        `${file} already exists — a hand-maintained CMakeLists.txt is not silently replaced; pass overwrite: true to replace it`
      );
    }
    const built = buildCMakeContent(cp, tc, file, { forExport: false });
    return { ok: true, file: built.file, sourceCount: built.sourceCount, includeCount: built.includeCount };
  },

  async mrvc_generate_intellisense_db(args) {
    const root = toolRoot(args);
    const cp = requireCproject(root);
    requireLinkedTargets(root); // stale links must not silently shrink the database
    const install = resolveInstall(typeof args['mrsInstallPath'] === 'string' ? String(args['mrsInstallPath']) : undefined);
    if (!install) throw new ToolError('no valid MRS install found (see mrvc_get_install_info)');
    const tc = requireToolchain(install, cp);
    const entries: CompileCommandEntry[] = buildCompileEntries(cp, tc);
    const realVsDir = resolveContainedMetaDir(root, ['.vscode'], true)!;
    const fileInfo = assertContainedMetaFile(realVsDir, 'compile_commands.json', true);
    const tmp = path.join(realVsDir, `compile_commands.json.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
    try {
      fs.writeFileSync(tmp, serializeCompileDb(entries), { encoding: 'utf-8', flag: 'wx' });
      assertContainedMetaFile(realVsDir, 'compile_commands.json', true);
      for (let attempt = 0; ; attempt++) {
        try {
          fs.renameSync(tmp, fileInfo.path);
          break;
        } catch (e) {
          const code = (e as NodeJS.ErrnoException)?.code;
          if (attempt < 4 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
            continue;
          }
          throw e;
        }
      }
    } catch (e) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup failure
      }
      throw e;
    }
    return { ok: true, file: fileInfo.path, entryCount: entries.length };
  },

  async mrvc_flash(args) {
    assertNoMultiDeviceArgConflict(args);
    const root = toolRoot(args);
    const cp = requireCproject(root);
    // THE hardware gate: a verified manual download with the current parameters.
    // It stays FIRST, so its refusal keeps precedence over every later error.
    // `force` is the USER's explicit go-ahead for an UNVERIFIED plan: the
    // refusal below tells the AI client to ask the user (verify by a manual
    // download, or allow this flash) — only the user's choice may send it.
    const forced = args['force'] === true;
    const gate = checkFlashAck(root);
    // R7-P2-3: preserve routing metadata (`linkMode` / `deviceId`) from a valid
    // same-machine on-disk receipt even when `.template` changed (`stale`), so
    // `force: true` retries and unverified plan previews route to the same probe.
    const routingReceiptCtx =
      gate.ok && gate.ack.plan
        ? { hasPlan: true, deviceId: gate.ack.plan.deviceId, linkMode: gate.ack.plan.linkMode }
        : readRoutingFlashReceiptCtx(root);
    if (!gate.ok && !forced) {
      // the summary is best-effort: a project that cannot even name its
      // firmware still gets the plain gate refusal. Include target deviceId
      // hint when multi-link applies (0.4.1 P2-2 / R7-P2-3).
      let plan: Record<string, unknown> | undefined;
      let previewMultiEnabled = true;
      try {
        const previewInputs = flashPlanInputs(args, root, cp);
        previewMultiEnabled = isMultiLinkEffective(true, previewInputs.install).enabled;
        let hintDeviceId: string | undefined;
        if (args['multiDevice'] !== false && previewMultiEnabled) {
          const explicit = typeof args['deviceId'] === 'string' && args['deviceId'].trim() ? normalizeDeviceId(args['deviceId']) : '';
          const legacyOnly =
            !explicit && args['multiDevice'] !== true && routingReceiptCtx?.linkMode === 'legacy' && !routingReceiptCtx.deviceId;
          if (!legacyOnly) {
            const bound = readWchLinkBinding(root)?.deviceId;
            hintDeviceId = explicit || bound || routingReceiptCtx?.deviceId || undefined;
          }
        }
        plan = describeFlashPlanInputs(previewInputs, hintDeviceId);
      } catch {
        plan = undefined;
      }
      // R14-P3-4 / R15-P3-7: a multiDevice:false OR standalone-toolchain call
      // on a project whose same-machine receipt is bound to a deviceId will
      // preserve that receipt when forced — never promise silent later calls.
      const legacyFlag = args['multiDevice'] === false;
      const preservesOnEarlyForce = Boolean((legacyFlag || !previewMultiEnabled) && routingReceiptCtx?.hasPlan && routingReceiptCtx.deviceId);
      throw unverifiedFlashError(gate.message, gate.reason, plan, 'mrvc_flash', {
        forcePreservesBoundReceipt: preservesOnEarlyForce,
        ...(preservesOnEarlyForce ? { forcePreserveMode: legacyFlag ? 'legacy' : 'standalone' } : {}),
      });
    }
    const inputs = flashPlanInputs(args, root, cp);
    const target = await resolveMcpWchLink(inputs.install, args, root, routingReceiptCtx);
    const flashOpts = {
      buildDir: inputs.buildDir,
      address: inputs.address,
      verify: inputs.verify,
      reset: inputs.reset,
      boardCfg: inputs.boardCfg,
      firmware: inputs.fw.file,
      eraseAll: inputs.eraseAll,
      banks: inputs.banks,
      adapterSerial: target.adapterSerial,
    };
    // Pure in-memory script build BEFORE gate & device lock (0.4.1 R2-P2-2):
    // a refused or lock-busy call never overwrites `<buildDir>/mrvc_flash.cfg`.
    const builtPlan = buildFlashPlan(flashOpts);
    const legacyRequested = args['multiDevice'] === false;
    // round4 P1 / R12-P3-6: the receipt binds the plan that actually ran — the
    // MCP plan must fingerprint-match it field by field. Under explicit
    // `multiDevice: false` (`legacyRequested`), build `fp` with legacy metadata
    // (`deviceId: undefined, linkMode: 'legacy'`) so refusal text never prints
    // a routed Windows index>=1 `device=...` that cannot be passed alongside
    // `multiDevice: false`, while `samePhysicalDeviceId` below still checks
    // `target.device`/`target.deviceId` for physical-probe equivalence.
    const fp = fingerprintFlashPlan({
      scriptText: builtPlan.scriptText,
      firmware: inputs.fw.file,
      boardCfg: inputs.boardCfg,
      openocdExe: inputs.openocd,
      address: inputs.address,
      verify: inputs.verify,
      reset: inputs.reset,
      eraseAll: inputs.eraseAll,
      banks: inputs.banks,
      powerOn: null,
      deviceId: legacyRequested ? undefined : target.deviceId,
      linkMode: legacyRequested ? 'legacy' : target.multi ? 'multi' : 'legacy',
    });
    // how the plan stands against the receipt: `unverifiedPlan` false means
    // the receipt verifies this exact plan
    let unverifiedPlan = false;
    let unverified: 'missing' | 'stale' | 'legacy' | 'mismatch' = 'missing';
    let refusal = '';
    if (!gate.ok) {
      unverifiedPlan = true;
      unverified = gate.reason;
      refusal = gate.message;
    } else if (!gate.ack.plan) {
      unverifiedPlan = true;
      unverified = 'legacy';
      refusal =
        'the flash receipt lacks a plan fingerprint (legacy receipt) — ask the user to re-run Download in the MRVC extension once with the current build so the receipt records the verified plan';
    } else {
      const rec = gate.ack.plan;
      // R4-P3-2: when the verified receipt itself has no `deviceId` (unbound
      // project or single-probe fallback), explicit `deviceId` /
      // `multiDevice: true` calls must not be rejected solely on `deviceId`.
      // R8-P3-4: when duplicate USB serial demotion toggles the SAME physical
      // bound probe between `sn:<SERIAL>` and `loc:<LOCATION>`, treat them as
      // physically equivalent via the project binding while keeping strict
      // rejection for any different probe.
      const rawDiff = diffPlanFingerprint(fp, rec);
      const bindingForMatch = readWchLinkBinding(root);
      const samePhysDevice =
        !rec.deviceId || samePhysicalDeviceId(rec.deviceId, target.device, target.deviceId, bindingForMatch);
      const diff = samePhysDevice ? rawDiff.filter((f) => f !== 'deviceId') : rawDiff;
      if (diff.length > 0) {
        unverifiedPlan = true;
        unverified = 'mismatch';
        const hints: string[] = [];
        if (rec.powerOn) {
          hints.push(
            ' The verified download used the power-off-reset rail flow (powerOn=' +
              rec.powerOn +
              '), which this tool does not replicate — ask the user to download via the extension, or run mrvc_power_off_reset separately.'
          );
        }
        // the descriptions print folded paths, so a script-only mismatch looks
        // like two identical plans — say where such a mismatch comes from
        if (diff.length === 1 && diff[0] === 'script') {
          hints.push(
            ' Only the flash script differs while every recorded field matches. The script hash is taken over the lower-cased script text, so letter case is never the cause; common causes are a firmware HEX base address / bank offset change (e.g. linker script ORIGIN change), a receipt written before this rule (its hash was taken over the original text — one more manual Download records it anew), or an extension and MCP server build that generate different scripts — re-run Download in the MRVC extension and re-export the MCP server so both come from the same version.'
          );
        }
        // R12-P3-14 / R13-P3-7 / R13-P3-8 / R15-P3-7: when the caller requested
        // `multiDevice: false` OR fell back to legacy single-link mode under a
        // standalone toolchain (`!target.multi`), and the verified receipt is
        // bound to a specific `deviceId` that could not be matched as the same
        // physical probe, emit dedicated unambiguous guidance without recommending
        // an unpassable `deviceId`.
        const effectiveLegacy = legacyRequested || !target.multi;
        if (effectiveLegacy && rec.deviceId && !samePhysDevice) {
          const otherDiffs = diff.filter((f) => f !== 'deviceId');
          const otherNote = otherDiffs.length ? ` (also differing: ${otherDiffs.join(', ')})` : '';
          const mismatchDetail = target.deviceId ? ' — the currently attached probe does not match the bound receipt' : '';
          refusal = legacyRequested
            ? `the verified flash receipt is bound to WCH-Link "${rec.deviceId}", which cannot be satisfied in legacy single-link mode (multiDevice: false)${mismatchDetail}${otherNote}; ` +
              `deviceId cannot be passed together with multiDevice: false — drop multiDevice: false and pass deviceId: "${rec.deviceId}" (only if that verified probe is attached), re-run Download in the MRVC extension in legacy mode, or ask the user whether to proceed with force: true (which preserves the existing bound receipt).` +
              hints.join('')
            : `the verified flash receipt is bound to WCH-Link "${rec.deviceId}", which cannot be satisfied under a standalone toolchain install (multi-WCH-Link routing requires a full MounRiver Studio IDE)${otherNote}; ` +
              `re-run Download in the MRVC extension in legacy mode, switch to a full MounRiver Studio IDE installation, or ask the user whether to proceed with force: true (which preserves the existing bound receipt).` +
              hints.join('');
        } else {
          // R13-P3-7 / R15-P3-7: when legacy/standalone mode matched the same
          // physical probe (or cannot pass deviceId) while another plan field
          // differed, omit recorded `deviceId` from the summary and give accurate
          // guidance.
          const recForDesc = effectiveLegacy && rec.deviceId ? { ...rec, deviceId: undefined } : rec;
          const legacyDeviceNote =
            effectiveLegacy && rec.deviceId
              ? legacyRequested
                ? ' Note: deviceId cannot be passed together with multiDevice: false — align the differing fields while keeping multiDevice: false without deviceId, or drop multiDevice: false first.'
                : ' Note: standalone toolchain installs do not accept deviceId (requires a full MounRiver Studio IDE) — align the differing fields in legacy mode, or re-run Download in the MRVC extension.'
              : '';
          refusal =
            'the requested flash plan differs from the verified one (differing: ' +
            diff.join(', ') +
            ') — recorded plan: ' +
            describePlanFingerprint(recForDesc) +
            ' [computed: ' +
            describePlanFingerprint(fp) +
            ']' +
            '. Re-run Download in the MRVC extension with the current parameters, or pass exactly the recorded parameters (they were captured from the extension settings, which this server does not read).' +
            legacyDeviceNote +
            hints.join('');
        }
      }
    }
    // R11-P3-5 / R12-P3-6 / R15-P3-7 / R15-P3-8: compute the exact same
    // receipt-preservation decision that the forced branch will execute so the
    // refusal text never contradicts force:true (covers legacy, standalone, and
    // non-legacy non-bound multi-probe targets).
    if (unverifiedPlan && !forced) {
      const existingBoundReceipt = Boolean(routingReceiptCtx?.hasPlan && routingReceiptCtx.deviceId);
      const projectBinding = readWchLinkBinding(root);
      const previewDecision = resolveReceiptPolicy({
        targetDevice: legacyRequested ? undefined : target.device,
        targetDeviceId: legacyRequested ? undefined : target.deviceId,
        boundBinding: projectBinding,
        boundDeviceId: !projectBinding && existingBoundReceipt ? routingReceiptCtx?.deviceId ?? undefined : undefined,
        multiEnabled: !legacyRequested && target.multi,
        allowUnboundFallback: !legacyRequested && target.multi && target.deviceCount <= 1,
        allowLegacyOverwrite: (legacyRequested || !target.multi) && !existingBoundReceipt,
      });
      const forcePreserves = !previewDecision.write && Boolean(projectBinding || existingBoundReceipt);
      const forcePreserveMode: 'legacy' | 'standalone' | 'non-bound-multi' = legacyRequested
        ? 'legacy'
        : !target.multi
          ? 'standalone'
          : 'non-bound-multi';
      throw unverifiedFlashError(
        refusal,
        unverified,
        describeFlashPlanInputs(inputs, legacyRequested || !target.multi ? undefined : target.deviceId),
        'mrvc_flash',
        { forcePreservesBoundReceipt: forcePreserves, ...(forcePreserves ? { forcePreserveMode } : {}) }
      );
    }
    const execOutcome = await withMcpDeviceLock('mrvc_flash', target, root, async () => {
      const signal = currentCall.getStore();
      if (signal?.aborted) throw new ToolError(CANCELLED_MESSAGE);
      if (target.useNativeDll && target.linkIndex !== undefined) {
        const db = scanChipDb(chipDbRoot(inputs.install.resourcesDir));
        const control = db.available ? chipForTemplate(db, inputs.tpl.values) : undefined;
        const chipId = control && control.id > 0 ? control.id : 0;
        if (chipId <= 0) {
          throw new ToolError(
            `cannot flash via native WCH-Link DLL (index ${target.linkIndex}): target chip in .template is not recognized in the MRS chip database`
          );
        }
        const clk = Number((inputs.tpl.values['CLKSpeed'] ?? '1').trim());
        const clkSpeed = clk === 2 || clk === 3 ? clk : 1;
        const dbgMode = (inputs.tpl.values['DebugInterfaceMode'] ?? '0').trim() === '1' ? 1 : 0;
        const parsedAddr = /^0x/i.test(inputs.address) ? parseInt(inputs.address.slice(2), 16) : parseInt(inputs.address, 10);
        const addrNum = Number.isFinite(parsedAddr) ? parsedAddr : 0;
        // P1-1: honor .template Erase All (`inputs.eraseAll`), never hardcode `erase: true`.
        // P1-3: forward `flashType` and `signal` for External Flash guard & notifications/cancelled.
        const nativeRes = await runWlinkFlash(inputs.install, {
          chipId,
          clkSpeed,
          dbgMode,
          address: addrNum,
          firmwarePath: inputs.fw.file,
          erase: inputs.eraseAll,
          program: true,
          verify: inputs.verify,
          reset: inputs.reset,
          sdiPrint: false,
          flashType: inputs.tpl.values['Flash Type'],
          linkIndex: target.linkIndex,
          expectedDeviceName: target.device?.deviceName,
          wchLinkDll: resolveWchLinkDll(inputs.install) ?? undefined,
          signal,
        });
        if (nativeRes.cancelled || signal?.aborted) throw new ToolError(CANCELLED_MESSAGE);
        return {
          succeeded: nativeRes.ok,
          exitCode: nativeRes.ok ? 0 : (nativeRes.code ?? 1),
          timedOut: nativeRes.timedOut === true,
          tail: nativeRes.ok ? 'McuCompilerDll flash succeeded' : (nativeRes.error ?? `native flash failed (code ${nativeRes.code ?? '?'})`),
          truncated: false,
          transport: 'native-dll' as const,
        };
      }
      const scriptTag = target.multi ? freshFlashScriptTag() : undefined;
      const taggedScriptPath = scriptTag ? path.join(inputs.buildDir, `mrvc_flash.${scriptTag}.cfg`) : undefined;
      try {
        const diskPlan = prepareFlash({ ...flashOpts, scriptTag });
        const run = await runProcess(inputs.openocd, diskPlan.args, root, [], 300000, 192 * 1024);
        return {
          succeeded: run.exitCode === 0 && !run.timedOut,
          exitCode: run.exitCode,
          timedOut: run.timedOut,
          tail: run.tail,
          truncated: run.truncated,
          transport: 'openocd' as const,
        };
      } finally {
        if (taggedScriptPath) cleanupFlashScript(taggedScriptPath);
      }
    });
    const succeeded = execOutcome.succeeded;
    const result: Record<string, unknown> = {
      ok: succeeded,
      exitCode: execOutcome.exitCode,
      timedOut: execOutcome.timedOut,
      firmware: inputs.fw.file,
      address: inputs.address,
      boardCfg: inputs.boardCfg,
      verifiedBy: !unverifiedPlan && gate.ok ? gate.ack.time : '',
      outputTail: execOutcome.tail,
      outputTruncated: execOutcome.truncated,
    };
    if (target.multi) {
      result['deviceId'] = target.deviceId;
      result['linkIndex'] = target.linkIndex;
      result['transport'] = execOutcome.transport;
    }
    if (inputs.fw.note) result['note'] = inputs.fw.note;
    if (forced && unverifiedPlan) {
      // the user's go-ahead stands in for the manual download: a SUCCESSFUL
      // forced run verifies the plan using the unified `resolveReceiptPolicy`
      // (R4-P3-1: unbound or bound-mismatch sole probe writes a deviceId-less
      // receipt rather than baking a foreign probe's deviceId into a bound
      // project; matching bound probe writes its canonical deviceId).
      result['forced'] = true;
      const existingBoundReceipt = Boolean(routingReceiptCtx?.hasPlan && routingReceiptCtx.deviceId);
      const projectBinding = readWchLinkBinding(root);
      const receiptLinkMode: 'legacy' | 'multi' = legacyRequested ? 'legacy' : target.multi ? 'multi' : 'legacy';
      const receiptDecision = resolveReceiptPolicy({
        // R10-P3-2: when caller explicitly passed `multiDevice: false`, keep
        // legacy receipt/force semantics (preserving any existing deviceId-bound
        // receipt and tagging new receipts `linkMode: 'legacy'`) even when
        // Windows routed a sole RV probe at index >= 1 over native DLL.
        targetDevice: legacyRequested ? undefined : target.device,
        targetDeviceId: legacyRequested ? undefined : target.deviceId,
        boundBinding: projectBinding,
        // a project with no binding file can still carry a deviceId-bound receipt
        // (e.g. an earlier multi download); treat that receipt as the bound device
        // so a legacy / non-bound forced flash preserves it instead of downgrading it
        boundDeviceId: !projectBinding && existingBoundReceipt ? routingReceiptCtx?.deviceId ?? undefined : undefined,
        multiEnabled: !legacyRequested && target.multi,
        // R5-P3-1 + R6-P3-1 + R7-P3-2 + R10-P3-2:
        // - multi-device: only fall back to a deviceId-less receipt when <=1 probe is attached.
        // - legacy (`multiDevice: false` or !target.multi): allow writing a legacy receipt when
        //   NO existing `deviceId`-bound receipt is present (preventing a repeated force loop on
        //   bound projects with missing/legacy receipts), while preserving any existing
        //   `deviceId`-bound receipt against downgrade.
        allowUnboundFallback: !legacyRequested && target.multi && target.deviceCount <= 1,
        allowLegacyOverwrite: (legacyRequested || !target.multi) && !existingBoundReceipt,
      });
      const receiptFp =
        receiptDecision.deviceId === fp.deviceId && receiptLinkMode === fp.linkMode
          ? fp
          : fingerprintFlashPlan({
              scriptText: builtPlan.scriptText,
              firmware: inputs.fw.file,
              boardCfg: inputs.boardCfg,
              openocdExe: inputs.openocd,
              address: inputs.address,
              verify: inputs.verify,
              reset: inputs.reset,
              eraseAll: inputs.eraseAll,
              banks: inputs.banks,
              powerOn: null,
              deviceId: receiptDecision.deviceId,
              linkMode: receiptLinkMode,
            });
      const written = succeeded && receiptDecision.write && writeFlashAck(root, receiptFp) !== null;
      result['receiptWritten'] = written;
      if (succeeded && !receiptDecision.write) {
        const preservedMsg =
          legacyRequested || !target.multi
            ? 'existing deviceId-bound receipt was preserved — legacy forced flash did not downgrade it'
            : projectBinding
              ? 'existing project binding receipt was preserved — forced flash to a non-bound probe while multiple probes are attached did not overwrite it'
              : 'existing deviceId-bound receipt was preserved — forced flash to a non-bound probe while multiple probes are attached did not overwrite it';
        result['note'] = result['note'] ? `${String(result['note'])} ${preservedMsg}` : preservedMsg;
      } else if (succeeded && receiptDecision.write && !written) {
        result['note'] =
          (result['note'] ? String(result['note']) + ' ' : '') +
          'the verification receipt could not be written (.vscode/mrvc not writable or its .gitignore could not be confirmed) — the next silent flash will ask again';
      }
    }
    if (!result['ok']) {
      const baseHint =
        execOutcome.transport === 'native-dll'
          ? 'native WCH-Link DLL flash ended without success — see outputTail; common causes: target not powered, wrong chip in .template, or probe unplugged'
          : 'openocd ended without success — see outputTail; common causes: no WCH-Link attached / another tool holds it, wrong board cfg, target not powered';
      const dapDiag = !target.multi ? await bestEffortDapOnlyHint(inputs.install, currentCall.getStore()) : null;
      if (dapDiag) {
        result['dapDevices'] = dapDiag.dapDevices;
        result['hint'] = `${dapDiag.hint} (${baseHint})`;
      } else {
        result['hint'] = baseHint;
      }
    }
    return result;
  },

  async mrvc_flash_all_wchlinks(args) {
    const root = toolRoot(args);
    const cp = requireCproject(root);
    // Multi-WCH-Link batch flashing requires a full MounRiver Studio IDE
    // installation (standalone toolchain packages stay on legacy single-link).
    const install = resolveInstall(typeof args['mrsInstallPath'] === 'string' ? String(args['mrsInstallPath']) : undefined);
    if (!install) throw new ToolError('no valid MRS install found (see mrvc_get_install_info)');
    if (!isMultiLinkEffective(true, install).enabled) {
      throw new ToolError(
        'batch flashing to all WCH-Links requires a full MounRiver Studio IDE installation (standalone toolchain packages only support default single-link mode)',
        { reason: 'requires-ide', installKind: install.kind }
      );
    }
    // Same HARD GATE as mrvc_flash, except `deviceId` is exempted from the
    // fingerprint diff because batch flashing intentionally targets every
    // currently attached probe.
    const forced = args['force'] === true;
    const gate = checkFlashAck(root);
    const batchBinding = readWchLinkBinding(root);
    const batchRoutingReceiptCtx = readRoutingFlashReceiptCtx(root);
    const batchReceiptBoundDeviceId =
      !batchBinding && batchRoutingReceiptCtx?.hasPlan && batchRoutingReceiptCtx.deviceId
        ? batchRoutingReceiptCtx.deviceId
        : undefined;
    const batchHasBoundTarget = Boolean(batchBinding || batchReceiptBoundDeviceId);
    if (!gate.ok && !forced) {
      let plan: Record<string, unknown> | undefined;
      try {
        const previewInputs = flashPlanInputs(args, root, cp);
        plan = describeFlashPlanInputs(previewInputs);
      } catch {
        plan = undefined;
      }
      throw unverifiedFlashError(gate.message, gate.reason, plan, 'mrvc_flash_all_wchlinks', {
        forcePreservesBoundReceipt: batchHasBoundTarget,
        ...(batchHasBoundTarget ? { forcePreserveMode: 'batch-bound' as const } : {}),
      });
    }
    const inputs = flashPlanInputs(args, root, cp);
    const baseFlashOpts = {
      buildDir: inputs.buildDir,
      address: inputs.address,
      verify: inputs.verify,
      reset: inputs.reset,
      boardCfg: inputs.boardCfg,
      firmware: inputs.fw.file,
      eraseAll: inputs.eraseAll,
      banks: inputs.banks,
    };
    // Pure in-memory plan build before gate & per-device lock (0.4.1 R2-P2-2):
    // zero disk writes to `<buildDir>/mrvc_flash.cfg` if refused or no probes found.
    const basePlan = buildFlashPlan(baseFlashOpts);
    const baseFp = fingerprintFlashPlan({
      scriptText: basePlan.scriptText,
      firmware: inputs.fw.file,
      boardCfg: inputs.boardCfg,
      openocdExe: inputs.openocd,
      address: inputs.address,
      verify: inputs.verify,
      reset: inputs.reset,
      eraseAll: inputs.eraseAll,
      banks: inputs.banks,
      powerOn: null,
      linkMode: 'multi',
    });
    let unverifiedPlan = false;
    let unverified: 'missing' | 'stale' | 'legacy' | 'mismatch' = 'missing';
    let refusal = '';
    if (!gate.ok) {
      unverifiedPlan = true;
      unverified = gate.reason;
      refusal = gate.message;
    } else if (!gate.ack.plan) {
      unverifiedPlan = true;
      unverified = 'legacy';
      refusal =
        'the flash receipt lacks a plan fingerprint (legacy receipt) — ask the user to re-run Download in the MRVC extension once with the current build so the receipt records the verified plan';
    } else {
      const rec = gate.ack.plan;
      const diff = diffPlanFingerprint(baseFp, rec).filter((f) => f !== 'deviceId');
      if (diff.length > 0) {
        unverifiedPlan = true;
        unverified = 'mismatch';
        const hints: string[] = [];
        if (rec.powerOn) {
          hints.push(
            ' The verified download used the power-off-reset rail flow (powerOn=' +
              rec.powerOn +
              '), which this tool does not replicate — ask the user to download via the extension, or run mrvc_power_off_reset separately.'
          );
        }
        if (diff.length === 1 && diff[0] === 'script') {
          hints.push(
            ' Only the flash script differs while every recorded field matches. Re-run Download in the MRVC extension and re-export the MCP server so both come from the same version.'
          );
        }
        // R14-nit-7: batch flashing exempts `deviceId` (and the tool schema does
        // not accept it), so omit `device=` from the recorded-plan description.
        const recForDesc = rec.deviceId ? { ...rec, deviceId: undefined } : rec;
        refusal =
          'the requested flash plan differs from the verified one (differing: ' +
          diff.join(', ') +
          ') — recorded plan: ' +
          describePlanFingerprint(recForDesc) +
          ' [computed: ' +
          describePlanFingerprint(baseFp) +
          ']' +
          '. Re-run Download in the MRVC extension with the current parameters, or pass exactly the recorded parameters.' +
          hints.join('');
      }
    }
    if (unverifiedPlan && !forced) {
      throw unverifiedFlashError(refusal, unverified, describeFlashPlanInputs(inputs), 'mrvc_flash_all_wchlinks', {
        forcePreservesBoundReceipt: batchHasBoundTarget,
        ...(batchHasBoundTarget ? { forcePreserveMode: 'batch-bound' as const } : {}),
      });
    }
    const signal = currentCall.getStore();
    if (signal?.aborted) throw new ToolError(CANCELLED_MESSAGE);
    const enumRes = await enumerateWchLinks(inputs.install, process.platform, signal);
    if (signal?.aborted) throw new ToolError(CANCELLED_MESSAGE);
    if (enumRes.error && enumRes.devices.length === 0) {
      throw new ToolError(`failed to enumerate WCH-Link probes: ${enumRes.error}`, {
        reason: 'enum-failed',
      });
    }
    const devices = enumRes.devices;
    const dapDevices = enumRes.dapDevices ?? [];
    if (devices.length === 0) {
      const dapHint = formatDapSwitchGuidance(dapDevices, 'inline');
      throw new ToolError(
        `no RV-mode WCH-Link probe is connected${dapHint} — connect at least one WCH-Link and retry (or call mrvc_list_wchlinks)`,
        {
          reason: 'no-link',
          devices: [],
          ...(dapDevices.length
            ? {
                dapDevices: dapDevices.map((d) => ({
                  deviceId: d.deviceId,
                  index: d.index,
                  label: d.label,
                  mode: 'dap' as const,
                })),
              }
            : {}),
        }
      );
    }
    const isWin = process.platform === 'win32';
    // Lazy-scanned chip database shared between native DLL parameter lookup
    // and OpenOCD target-chip family guard (0.4.1 R2-P3-1).
    let batchChipDb: ChipDb | undefined;
    const getBatchChipDb = (): ChipDb => {
      if (!batchChipDb) batchChipDb = scanChipDb(chipDbRoot(inputs.install.resourcesDir));
      return batchChipDb;
    };
    // Resolve native DLL parameters once if any connected Windows probe uses index >= 1.
    let nativeChipId = 0;
    let nativeClkSpeed = 1;
    let nativeDbgMode = 0;
    let nativeAddrNum = 0;
    if (isWin && devices.some((d) => d.index >= 1)) {
      const db = getBatchChipDb();
      const control = db.available ? chipForTemplate(db, inputs.tpl.values) : undefined;
      nativeChipId = control && control.id > 0 ? control.id : 0;
      const clk = Number((inputs.tpl.values['CLKSpeed'] ?? '1').trim());
      nativeClkSpeed = clk === 2 || clk === 3 ? clk : 1;
      nativeDbgMode = (inputs.tpl.values['DebugInterfaceMode'] ?? '0').trim() === '1' ? 1 : 0;
      const parsedAddr = /^0x/i.test(inputs.address) ? parseInt(inputs.address.slice(2), 16) : parseInt(inputs.address, 10);
      nativeAddrNum = Number.isFinite(parsedAddr) ? parsedAddr : 0;
    }
    const results: Array<Record<string, unknown>> = [];
    const succeededIds = new Set<string>();
    let succeeded = 0;
    let failed = 0;
    let cancelledCount = 0;
    let skipped = 0;
    let cancelled = false;
    for (const dev of devices) {
      const baseEntry = {
        deviceId: dev.deviceId,
        linkIndex: dev.index,
        label: dev.label,
        serialPort: dev.serialPort ?? null,
      };
      if (cancelled || signal?.aborted) {
        cancelled = true;
        skipped++;
        results.push({ ...baseEntry, status: 'skipped', ok: false, error: CANCELLED_MESSAGE });
        continue;
      }
      const lock = tryAcquireLinkLock({ owner: 'mcp:mrvc_flash_all_wchlinks', deviceId: dev.deviceId, projectRoot: root });
      if (!lock.acquired) {
        const holder = lock.owner ? ` (${lock.owner}${lock.pid ? `, pid ${lock.pid}` : ''})` : '';
        const errMsg =
          lock.reason === 'held'
            ? `another WCH-Link operation is already in progress on this probe${holder} (lock: ${lock.lockPath})`
            : `cannot acquire WCH-Link lock (${lock.lockPath}): ${lock.error ?? lock.reason}`;
        failed++;
        results.push({ ...baseEntry, status: 'failed', ok: false, error: errMsg });
        continue;
      }
      try {
        // R2-P2-3: unified POSIX OpenOCD serial gate (unique `sn:` required when >=2
        // probes are attached, validated against ADAPTER_SERIAL_RE; sole probe
        // without a serial runs cleanly without `adapter serial`).
        const posixSer = resolvePosixAdapterSerial(dev, devices.length);
        if (!posixSer.ok) {
          failed++;
          results.push({
            ...baseEntry,
            status: 'failed',
            ok: false,
            transport: 'openocd',
            error: posixSer.message,
          });
          continue;
        }
        if (isWin && dev.index >= 1) {
          if (nativeChipId <= 0) {
            failed++;
            results.push({
              ...baseEntry,
              status: 'failed',
              ok: false,
              transport: 'native-dll',
              error: `cannot flash via native WCH-Link DLL (index ${dev.index}): target chip in .template is not recognized in the MRS chip database`,
            });
            continue;
          }
          const nativeRes = await runWlinkFlash(inputs.install, {
            chipId: nativeChipId,
            clkSpeed: nativeClkSpeed,
            dbgMode: nativeDbgMode,
            address: nativeAddrNum,
            firmwarePath: inputs.fw.file,
            erase: inputs.eraseAll,
            program: true,
            verify: inputs.verify,
            reset: inputs.reset,
            sdiPrint: false,
            flashType: inputs.tpl.values['Flash Type'],
            linkIndex: dev.index,
            expectedDeviceName: dev.deviceName,
            wchLinkDll: resolveWchLinkDll(inputs.install) ?? undefined,
            signal,
          });
          if (nativeRes.cancelled || signal?.aborted) {
            cancelled = true;
            cancelledCount++;
            results.push({
              ...baseEntry,
              status: 'cancelled',
              ok: false,
              transport: 'native-dll',
              error: CANCELLED_MESSAGE,
            });
            continue;
          }
          if (nativeRes.ok) {
            succeeded++;
            succeededIds.add(dev.deviceId);
          } else {
            failed++;
          }
          results.push({
            ...baseEntry,
            status: nativeRes.ok ? 'ok' : 'failed',
            ok: nativeRes.ok,
            exitCode: nativeRes.ok ? 0 : (nativeRes.code ?? 1),
            timedOut: nativeRes.timedOut === true,
            transport: 'native-dll',
            outputTail: nativeRes.ok
              ? 'McuCompilerDll flash succeeded'
              : (nativeRes.error ?? `native flash failed (code ${nativeRes.code ?? '?'})`),
          });
        } else {
          // R2-P3-1: because batch flashing exempts `deviceId` and visits every
          // attached probe, run the same target-chip family guard before OpenOCD
          // that the VS Code batch command runs (Windows index 0 and POSIX sole
          // probe; skipped on POSIX >=2 where libmcuupdate cannot target by index).
          const skipPosixMultiDll = !isWin && devices.length >= 2;
          if (!skipPosixMultiDll && fs.existsSync(wchlinkFirmwareCfgPath(inputs.install))) {
            const db = getBatchChipDb();
            if (db.available) {
              const mismatch = await guardLinkedChip(db, inputs.tpl.values, async () => {
                try {
                  const r = await runWlinkOp(inputs.install, 'queryMcuId', {
                    chipId: 0,
                    clkSpeed: 1,
                    dbgMode: 0,
                    linkIndex: dev.index,
                    signal,
                  });
                  return { result: r.result, initState: r.initState };
                } catch {
                  return {};
                }
              });
              if (signal?.aborted) {
                cancelled = true;
                skipped++;
                results.push({
                  ...baseEntry,
                  status: 'skipped',
                  ok: false,
                  transport: 'openocd',
                  error: CANCELLED_MESSAGE,
                });
                continue;
              }
              if (mismatch) {
                failed++;
                results.push({
                  ...baseEntry,
                  status: 'failed',
                  ok: false,
                  transport: 'openocd',
                  error: `target chip mismatch: connected chip is ${mismatch.connected}, expected ${mismatch.expected}`,
                });
                continue;
              }
            }
          }
          const devTag = freshFlashScriptTag();
          const devScriptPath = path.join(inputs.buildDir, `mrvc_flash.${devTag}.cfg`);
          try {
            // Write an invocation-isolated OpenOCD script INSIDE the per-device
            // lock (R3-P3-1 / R4-P3-4) so concurrent cross-process flashes of
            // the same project to distinct probes never overwrite each other's
            // script, and even a write failure cleans up the tagged path.
            const devPlan = prepareFlash({
              ...baseFlashOpts,
              adapterSerial: posixSer.adapterSerial,
              scriptTag: devTag,
            });
            const run = await runProcess(inputs.openocd, devPlan.args, root, [], 300000, 192 * 1024);
            const devOk = run.exitCode === 0 && !run.timedOut;
            if (devOk) {
              succeeded++;
              succeededIds.add(dev.deviceId);
            } else {
              failed++;
            }
            results.push({
              ...baseEntry,
              status: devOk ? 'ok' : 'failed',
              ok: devOk,
              exitCode: run.exitCode,
              timedOut: run.timedOut,
              transport: 'openocd',
              outputTail: run.tail,
              outputTruncated: run.truncated,
            });
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            if (msg === CANCELLED_MESSAGE || signal?.aborted) {
              cancelled = true;
              cancelledCount++;
              results.push({
                ...baseEntry,
                status: 'cancelled',
                ok: false,
                transport: 'openocd',
                error: CANCELLED_MESSAGE,
              });
            } else {
              failed++;
              results.push({
                ...baseEntry,
                status: 'failed',
                ok: false,
                transport: 'openocd',
                error: msg,
              });
            }
          } finally {
            if (devScriptPath) cleanupFlashScript(devScriptPath);
          }
        }
      } finally {
        lock.handle.release();
      }
    }
    const allOk = failed === 0 && skipped === 0 && cancelledCount === 0 && succeeded === devices.length;
    const dapSummary = dapDevices.map((d) => ({
      deviceId: d.deviceId,
      index: d.index,
      label: d.label,
      mode: 'dap' as const,
    }));
    const out: Record<string, unknown> = {
      ok: allOk,
      total: devices.length,
      succeeded,
      failed,
      cancelledCount,
      skipped,
      dapSkipped: dapDevices.length,
      cancelled,
      firmware: inputs.fw.file,
      address: inputs.address,
      boardCfg: inputs.boardCfg,
      verifiedBy: !unverifiedPlan && gate.ok ? gate.ack.time : '',
      results,
      ...(dapSummary.length ? { dapDevices: dapSummary } : {}),
    };
    if (inputs.fw.note) out['note'] = inputs.fw.note;
    if (dapDevices.length > 0) {
      const dapNote = formatDapSwitchGuidance(dapDevices, 'batch-skipped');
      out['note'] = out['note'] ? `${String(out['note'])} ${dapNote}` : dapNote;
    }
    if (forced && unverifiedPlan) {
      out['forced'] = true;
      const existingBinding = batchBinding;
      const receiptBoundDeviceId = batchReceiptBoundDeviceId;
      const hasBoundTarget = Boolean(existingBinding || receiptBoundDeviceId);
      let shouldWriteReceipt = false;
      let ackDeviceId: string | undefined;
      if (succeeded > 0) {
        if (!hasBoundTarget) {
          // R2-P2-1: truly unbound project (no wchlink-target.json and no
          // deviceId-bound receipt) writes a deviceId-less receipt iff EVERY
          // probe succeeded (never when cancelled).
          if (!cancelled && succeeded === devices.length) {
            shouldWriteReceipt = true;
            ackDeviceId = undefined;
          }
        } else if (devices.length === 1 && succeeded === 1) {
          // R4-P2-1 / R15-P3-10: single-probe operation on a bound project (or
          // receipt-only deviceId binding) uses unified `resolveReceiptPolicy`.
          const decision = resolveReceiptPolicy({
            targetDevice: devices[0],
            boundBinding: existingBinding,
            boundDeviceId: receiptBoundDeviceId,
            allowUnboundFallback: true,
          });
          shouldWriteReceipt = decision.write;
          ackDeviceId = decision.deviceId;
        } else {
          // R8-P3-5 / R15-P3-10: bound project (binding file OR receipt-only
          // deviceId) with >=2 probes writes the bound probe's receipt as soon
          // as the BOUND probe itself succeeded — never downgrading an existing
          // deviceId-bound receipt when only other probes succeeded.
          const boundDev = devices.find(
            (d) =>
              succeededIds.has(d.deviceId) &&
              (existingBinding
                ? matchesWchLinkBinding(d, existingBinding)
                : Boolean(receiptBoundDeviceId && matchesDeviceId(d, receiptBoundDeviceId)))
          );
          if (boundDev) {
            shouldWriteReceipt = true;
            ackDeviceId = boundDev.deviceId;
          }
        }
      }
      const receiptFp = ackDeviceId
        ? fingerprintFlashPlan({
            scriptText: basePlan.scriptText,
            firmware: inputs.fw.file,
            boardCfg: inputs.boardCfg,
            openocdExe: inputs.openocd,
            address: inputs.address,
            verify: inputs.verify,
            reset: inputs.reset,
            eraseAll: inputs.eraseAll,
            banks: inputs.banks,
            powerOn: null,
            deviceId: ackDeviceId,
            linkMode: 'multi',
          })
        : baseFp;
      const written = shouldWriteReceipt && writeFlashAck(root, receiptFp) !== null;
      out['receiptWritten'] = written;
      if (succeeded > 0 && hasBoundTarget && !shouldWriteReceipt) {
        const preservedMsg = existingBinding
          ? 'existing project binding receipt was preserved — forced batch flash without the bound probe succeeding did not overwrite it'
          : 'existing deviceId-bound receipt was preserved — forced batch flash without the bound probe succeeding did not overwrite it';
        out['note'] = out['note'] ? `${String(out['note'])} ${preservedMsg}` : preservedMsg;
      } else if (shouldWriteReceipt && !written) {
        out['note'] =
          (out['note'] ? String(out['note']) + ' ' : '') +
          'the verification receipt could not be written (.vscode/mrvc not writable or its .gitignore could not be confirmed) — the next silent flash will ask again';
      }
    }
    if (!allOk) {
      out['hint'] = cancelled
        ? 'batch flash was cancelled before all WCH-Link probes finished — inspect results[] to see which probes completed'
        : 'one or more WCH-Link probes failed during batch flash — inspect results[] for per-probe errors and outputTail';
    }
    return out;
  },

  async mrvc_power_off_reset(args) {
    assertNoMultiDeviceArgConflict(args);
    const root = toolRoot(args);
    const cp = requireCproject(root);
    // THE power gate (round5 P1) comes FIRST: a marker-verified MANUAL
    // Power-Off Reset with the SAME sequence (voltage / delay / board cfg /
    // openocd) — the flash receipt alone does not authorize rail switches.
    // checkPowerAck also reports corrupt receipts and receipts from another
    // machine (round6 P3.2/P3.3) with re-verify guidance
    const pGate = checkPowerAck(root);
    if (!pGate.ok) throw new ToolError(pGate.message);
    const pAck = pGate.ack;
    const install = resolveInstall(typeof args['mrsInstallPath'] === 'string' ? String(args['mrsInstallPath']) : undefined);
    if (!install) throw new ToolError('no valid MRS install found (see mrvc_get_install_info)');
    // openocdPath mirrors the extension's mrvc.openocd.path setting (round5 P2)
    const openocd =
      typeof args['openocdPath'] === 'string' && args['openocdPath'].trim()
        ? path.resolve(args['openocdPath'].trim())
        : install.openocdExe;
    if (!fs.existsSync(openocd)) throw new ToolError(`openocd not found: ${openocd}`);
    const boardCfg = selectBoardCfgHeadless(install, root, cp, typeof args['openocdCfg'] === 'string' ? args['openocdCfg'] : undefined);
    if (!fs.existsSync(boardCfg)) throw new ToolError(`board cfg not found: ${boardCfg}`);
    // Strict BEFORE fingerprinting (round16 P3 #81): only the exact schema
    // values are rails. "5V", "5v ", 5, "12v" must be a structured error —
    // silently falling back to 3v3 could power a 5V board off at the wrong
    // rail (and could fingerprint-match an existing 3v3 receipt).
    const voltageRaw = args['voltage'];
    let voltage: PowerVoltage;
    if (voltageRaw === undefined || voltageRaw === null) voltage = '3v3';
    else if (voltageRaw === '3v3' || voltageRaw === '5v') voltage = voltageRaw;
    else throw new ToolError(`voltage must be exactly "3v3" or "5v" (got ${JSON.stringify(voltageRaw)})`);
    const delayMs = clampPowerOffDelay(typeof args['delayMs'] === 'number' ? args['delayMs'] : 100);
    const target = await resolveMcpWchLink(install, args, root, {
      hasPlan: true,
      deviceId: pAck.plan.deviceId,
      linkMode: pAck.plan.linkMode,
    });
    // R4-P3-2 + R8-P3-4: when the verified power receipt itself has no `deviceId`,
    // omit deviceId; when duplicate-serial demotion toggles the SAME physical
    // bound probe between `sn:` and `loc:`, align to the receipt's deviceId.
    const powerBinding = readWchLinkBinding(root);
    // R11-P3-3: if caller explicitly passed `multiDevice: false` on a project
    // whose power receipt is bound to a specific `deviceId` and legacy mode did
    // not resolve that same physical probe, surface a dedicated actionable
    // error instead of a generic "power plan differs" mismatch.
    if (
      args['multiDevice'] === false &&
      pAck.plan.deviceId &&
      !samePhysicalDeviceId(pAck.plan.deviceId, target.device, target.deviceId, powerBinding)
    ) {
      const mismatchDetail = target.deviceId ? ' — the currently attached probe does not match the bound receipt' : '';
      throw new ToolError(
        `the verified power receipt is bound to WCH-Link "${pAck.plan.deviceId}", which cannot be satisfied in legacy single-link mode (multiDevice: false)${mismatchDetail}; deviceId cannot be passed together with multiDevice: false — drop multiDevice: false and pass deviceId: "${pAck.plan.deviceId}" (only if that verified probe is attached), or re-run Power-Off Reset in the MRVC extension in legacy mode`,
        { reason: 'device-bound-receipt', receiptDeviceId: pAck.plan.deviceId }
      );
    }
    const matchedPowerDevId = !pAck.plan.deviceId
      ? undefined
      : samePhysicalDeviceId(pAck.plan.deviceId, target.device, target.deviceId, powerBinding)
        ? pAck.plan.deviceId
        : target.deviceId;
    const reqFp = fingerprintPowerPlan({
      voltage,
      delayMs,
      boardCfg,
      openocdExe: openocd,
      deviceId: matchedPowerDevId,
    });
    if (!samePowerFingerprint(reqFp, pAck.plan)) {
      const legacyPowerRec = args['multiDevice'] === false && pAck.plan.deviceId ? { ...pAck.plan, deviceId: undefined } : pAck.plan;
      const legacyPowerNote =
        args['multiDevice'] === false && pAck.plan.deviceId
          ? ' Note: deviceId cannot be passed together with multiDevice: false — align the differing fields while keeping multiDevice: false without deviceId, or drop multiDevice: false first.'
          : '';
      throw new ToolError(
        'the requested power plan differs from the verified one — recorded plan: ' +
          describePowerFingerprint(legacyPowerRec) +
          '. Ask the user to run Power-Off Reset in the MRVC extension with the desired parameters first.' +
          legacyPowerNote
      );
    }
    await withMcpDeviceLock('mrvc_power_off_reset', target, root, async () => {
      const signal = currentCall.getStore();
      if (signal?.aborted) throw new ToolError(CANCELLED_MESSAGE);
      // only WCH-LinkE / DAPLink / LinkW can switch the rail — query the link
      // model (best-effort: skipped on POSIX with >=2 probes where libmcuupdate
      // cannot target by index, leaving OpenOCD passes as ground truth)
      const skipPosixMultiDll = process.platform !== 'win32' && target.multi && target.deviceCount >= 2;
      let fw: Awaited<ReturnType<typeof checkWCHLinkFirmware>> | undefined;
      if (!skipPosixMultiDll) {
        try {
          fw = await checkWCHLinkFirmware(install, undefined, process.platform, target.linkIndex, signal);
        } catch {
          fw = undefined;
        }
      }
      if (signal?.aborted) throw new ToolError(CANCELLED_MESSAGE);
      if (fw && fw.linkId !== undefined && linkSupportsPowerOutput(fw.linkId) === false) {
        throw new ToolError(`${fw.linkName ?? 'WCH-Link'} cannot switch the target power rail — only WCH-LinkE / DAPLink / LinkW can`);
      }
      const buildDir = path.join(root, cp.configName);
      let offAttempted = false;
      let offRestored = false;
      /** best-effort ON restore, at most once per call (round16 P3 #40) */
      const restoreOff = async (): Promise<boolean> => {
        if (offRestored) return false;
        offRestored = true;
        return bestEffortPowerOn({ install, openocd, boardCfg, voltage, root, buildDir, logBase: 'mrvc_power_on', target });
      };
      try {
        for (const state of ['off', 'on'] as const) {
          if (signal?.aborted) throw new ToolError(CANCELLED_MESSAGE);
          if (state === 'off') offAttempted = true;
          if (target.useNativeDll && target.linkIndex !== undefined) {
            const pRes = await runWlinkPower(install, {
              voltage,
              state,
              linkIndex: target.linkIndex,
              expectedDeviceName: target.device?.deviceName,
              wchLinkDll: resolveWchLinkDll(install) ?? undefined,
              signal,
            });
            if (pRes.cancelled || signal?.aborted) throw new ToolError(CANCELLED_MESSAGE);
            if (!pRes.ok) {
              const restored = state === 'off' ? await restoreOff() : false;
              throw new ToolError(
                `native power ${state} pass failed (${pRes.error ?? String(pRes.code ?? '?')})` +
                  (state === 'off'
                    ? restored
                      ? ' — an ON restore was executed; verify the target is powered'
                      : ' — the ON restore also failed; the target may remain unpowered'
                    : '')
              );
            }
            if (state === 'off') await new Promise((r) => setTimeout(r, delayMs));
            continue;
          }
          let done = false;
          const powerLogTag = target.multi ? freshFlashScriptTag() : undefined;
          for (let attempt = 0; attempt < 3 && !done; attempt++) {
            const logPath = freshLogPath(root, buildDir, state === 'off' ? 'mrvc_power_off' : 'mrvc_power_on', attempt, powerLogTag);
            const passArgs = preparePowerPass({ boardCfg, voltage, state, logPath, adapterSerial: target.adapterSerial });
            let run: Awaited<ReturnType<typeof runProcess>>;
            let logText = '';
            try {
              run = await runProcess(openocd, passArgs, root, [], 60000, 64 * 1024);
              logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf-8') : '';
            } finally {
              if (powerLogTag) cleanupFlashScript(logPath);
            }
            const verdict = powerPassVerdict(state, run.exitCode ?? undefined, logText, attempt);
            if (verdict.action === 'done') {
              done = true;
            } else if (verdict.action === 'fail') {
              const restored = state === 'off' ? await restoreOff() : false;
              const dapDiag = !target.multi ? await bestEffortDapOnlyHint(install, signal) : null;
              throw new ToolError(
                `power ${state} pass failed (exit ${run.exitCode}) — tail: ${run.tail.slice(-400)}` +
                  (state === 'off'
                    ? restored
                      ? ' — an ON restore was executed; verify the target is powered'
                      : ' — the ON restore also failed; the target may remain unpowered'
                    : '') +
                  (dapDiag ? ` — ${dapDiag.hint}` : ''),
                dapDiag ? { dapDevices: dapDiag.dapDevices } : undefined
              );
            }
            // retry → 500 ms backoff, next attempt (powerPassVerdict caps retries at 2)
            if (!done) await new Promise((r) => setTimeout(r, 500));
          }
          if (!done) {
            const restored = state === 'off' ? await restoreOff() : false;
            throw new ToolError(
              `power ${state} pass failed after retries` +
                (state === 'off'
                  ? restored
                    ? ' — an ON restore was executed; verify the target is powered'
                    : ' — the ON restore also failed; the target may remain unpowered'
                  : '')
            );
          }
          if (state === 'off') await new Promise((r) => setTimeout(r, delayMs));
        }
      } catch (e) {
        // a cancellation (or any other throw) between the OFF pass and the ON
        // pass must not leave the target unpowered (round16 P3 #40 × #98)
        throw await restoreAfterPowerThrow(e, offAttempted, restoreOff);
      }
    });
    const res: Record<string, unknown> = {
      ok: true,
      voltage,
      delayMs,
      verifiedBy: pAck.time,
      note: target.useNativeDll
        ? 'rail sequence off→delay→on completed (native McuCompilerDll)'
        : 'rail sequence off→delay→on completed (marker-verified)',
    };
    if (target.multi) {
      res['deviceId'] = target.deviceId;
      res['linkIndex'] = target.linkIndex;
    }
    return res;
  },

  async mrvc_set_power_output(args) {
    assertNoMultiDeviceArgConflict(args);
    const root = toolRoot(args);
    const cp = requireCproject(root);
    // the human go-ahead: ONE verified manual Power-Off Reset anchors every
    // MCP rail operation — the flash receipt alone does not authorize rail
    // switches (round5 P1)
    const pGate = checkPowerAck(root);
    if (!pGate.ok) throw new ToolError(pGate.message);
    const pAck = pGate.ack;
    const install = resolveInstall(typeof args['mrsInstallPath'] === 'string' ? String(args['mrsInstallPath']) : undefined);
    if (!install) throw new ToolError('no valid MRS install found (see mrvc_get_install_info)');
    const rail: PowerVoltage = args['rail'] === '5v' ? '5v' : args['rail'] === '3v3' ? '3v3' : ('' as PowerVoltage);
    if (!rail) throw new ToolError(`rail must be "3v3" or "5v" (got ${JSON.stringify(args['rail'])})`);
    // the receipt's plan anchors EVERYTHING here (v0.3.8 review H2) — checks
    // run BEFORE any binary/cfg resolution so the destructive dimension is
    // refused first: the rail must be one the user manually exercised (a
    // 3.3V-only board getting a 5V rail off a 3.3V receipt is hardware
    // damage), and the openocd binary + board cfg are bound too, so an
    // arbitrary openocdPath can never reach runProcess. Only delayMs stays
    // flexible. Comparisons fold case: the receipt stores normPath spellings
    // (lowercase drive) while the caller's args resolve to mixed case.
    if (pAck.plan.voltage !== rail) {
      throw new ToolError(
        `the verified Power-Off Reset receipt was recorded at ${pAck.plan.voltage} — switching to ${rail} needs the user to run Power-Off Reset in the MRVC extension at ${rail} once first (each rail is anchored to its own manual verification)`
      );
    }
    const target = await resolveMcpWchLink(install, args, root, {
      hasPlan: true,
      deviceId: pAck.plan.deviceId,
      linkMode: pAck.plan.linkMode,
    });
    const railBinding = readWchLinkBinding(root);
    // R11-P3-3 / R14-nit-6: run the deviceId-bound legacy guard BEFORE the
    // openocd binary deviation check so calling `multiDevice: false` on a
    // differently bound receipt consistently surfaces `device-bound-receipt`.
    if (
      args['multiDevice'] === false &&
      pAck.plan.deviceId &&
      !samePhysicalDeviceId(pAck.plan.deviceId, target.device, target.deviceId, railBinding)
    ) {
      const mismatchDetail = target.deviceId ? ' — the currently attached probe does not match the bound receipt' : '';
      throw new ToolError(
        `the verified power receipt is bound to WCH-Link "${pAck.plan.deviceId}", which cannot be satisfied in legacy single-link mode (multiDevice: false)${mismatchDetail}; deviceId cannot be passed together with multiDevice: false — drop multiDevice: false and pass deviceId: "${pAck.plan.deviceId}" (only if that verified probe is attached), or re-run Power-Off Reset in the MRVC extension in legacy mode`,
        { reason: 'device-bound-receipt', receiptDeviceId: pAck.plan.deviceId }
      );
    }
    const legacyRailRec = args['multiDevice'] === false && pAck.plan.deviceId ? { ...pAck.plan, deviceId: undefined } : pAck.plan;
    const legacyRailNote =
      args['multiDevice'] === false && pAck.plan.deviceId
        ? ' Note: deviceId cannot be passed together with multiDevice: false — align the differing fields while keeping multiDevice: false without deviceId, or drop multiDevice: false first.'
        : '';
    const openocdArg =
      typeof args['openocdPath'] === 'string' && args['openocdPath'].trim() ? path.resolve(args['openocdPath'].trim()) : install.openocdExe;
    // a deviating binary is a PLAN deviation, not a missing file — bind it
    // before the existence check so the refusal names the real reason
    if (foldPathOnPlatform(path.resolve(openocdArg)) !== foldPathOnPlatform(path.resolve(pAck.plan.openocdExe))) {
      throw new ToolError('the openocd binary differs from the verified one — recorded: ' + describePowerFingerprint(legacyRailRec) + legacyRailNote);
    }
    const openocd = openocdArg;
    if (!fs.existsSync(openocd)) throw new ToolError(`openocd not found: ${openocd}`);
    const boardCfg = selectBoardCfgHeadless(install, root, cp, typeof args['openocdCfg'] === 'string' ? args['openocdCfg'] : undefined);
    if (!fs.existsSync(boardCfg)) throw new ToolError(`board cfg not found: ${boardCfg}`);
    // everything beyond the rail locks to the receipt's plan via the SAME
    // fingerprint the manual verification recorded — openocd binary, board
    // cfg path AND its CONTENT hash (a .cfg tampered after the manual run is
    // caught here exactly like mrvc_power_off_reset catches it). Re-computing
    // with the RECEIPT's own delayMs keeps delayMs flexible (v0.3.8 re-review
    // #1: the path-only compare skipped boardCfgSha)
    const matchedRailDevId = !pAck.plan.deviceId
      ? undefined
      : samePhysicalDeviceId(pAck.plan.deviceId, target.device, target.deviceId, railBinding)
        ? pAck.plan.deviceId
        : target.deviceId;
    const reqFp = fingerprintPowerPlan({
      voltage: rail,
      delayMs: pAck.plan.delayMs,
      boardCfg,
      openocdExe: openocd,
      deviceId: matchedRailDevId,
    });
    if (!samePowerFingerprint(reqFp, pAck.plan)) {
      throw new ToolError('the power plan differs from the verified one — recorded: ' + describePowerFingerprint(legacyRailRec) + legacyRailNote);
    }
    const delayMs = clampPowerOffDelay(typeof args['delayMs'] === 'number' ? args['delayMs'] : 100);
    await withMcpDeviceLock('mrvc_set_power_output', target, root, async () => {
      const signal = currentCall.getStore();
      if (signal?.aborted) throw new ToolError(CANCELLED_MESSAGE);
      // only WCH-LinkE / DAPLink / LinkW can switch the rail — query the link
      // model (best-effort: an unresolved model leaves the passes as ground truth)
      const skipPosixMultiDll = process.platform !== 'win32' && target.multi && target.deviceCount >= 2;
      let fw: Awaited<ReturnType<typeof checkWCHLinkFirmware>> | undefined;
      if (!skipPosixMultiDll) {
        try {
          fw = await checkWCHLinkFirmware(install, undefined, process.platform, target.linkIndex, signal);
        } catch {
          fw = undefined;
        }
      }
      if (signal?.aborted) throw new ToolError(CANCELLED_MESSAGE);
      if (fw && fw.linkId !== undefined && linkSupportsPowerOutput(fw.linkId) === false) {
        throw new ToolError(`${fw.linkName ?? 'WCH-Link'} cannot switch the target power rail — only WCH-LinkE / DAPLink / LinkW can`);
      }
      const buildDir = path.join(root, cp.configName);
      let offAttempted = false;
      let offRestored = false;
      const restoreOff = async (): Promise<boolean> => {
        if (offRestored) return false;
        offRestored = true;
        return bestEffortPowerOn({ install, openocd, boardCfg, voltage: rail, root, buildDir, logBase: 'mrvc_rail_on', target });
      };
      try {
        for (const state of ['off', 'on'] as const) {
          if (signal?.aborted) throw new ToolError(CANCELLED_MESSAGE);
          if (state === 'off') offAttempted = true;
          if (target.useNativeDll && target.linkIndex !== undefined) {
            const pRes = await runWlinkPower(install, {
              voltage: rail,
              state,
              linkIndex: target.linkIndex,
              expectedDeviceName: target.device?.deviceName,
              wchLinkDll: resolveWchLinkDll(install) ?? undefined,
              signal,
            });
            if (pRes.cancelled || signal?.aborted) throw new ToolError(CANCELLED_MESSAGE);
            if (!pRes.ok) {
              const restored = state === 'off' ? await restoreOff() : false;
              throw new ToolError(
                `native power ${state} pass failed (${pRes.error ?? String(pRes.code ?? '?')})` +
                  (state === 'off'
                    ? restored
                      ? ' — an ON restore was executed; verify the target is powered'
                      : ' — the ON restore also failed; the target may remain unpowered'
                    : '')
              );
            }
            if (state === 'off') await new Promise((r) => setTimeout(r, delayMs));
            continue;
          }
          let done = false;
          const railLogTag = target.multi ? freshFlashScriptTag() : undefined;
          for (let attempt = 0; attempt < 3 && !done; attempt++) {
            const logPath = freshLogPath(root, buildDir, state === 'off' ? 'mrvc_rail_off' : 'mrvc_rail_on', attempt, railLogTag);
            const passArgs = preparePowerPass({ boardCfg, voltage: rail, state, logPath, adapterSerial: target.adapterSerial });
            let run: Awaited<ReturnType<typeof runProcess>>;
            let logText = '';
            try {
              run = await runProcess(openocd, passArgs, root, [], 60000, 64 * 1024);
              logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf-8') : '';
            } finally {
              if (railLogTag) cleanupFlashScript(logPath);
            }
            const verdict = powerPassVerdict(state, run.exitCode ?? undefined, logText, attempt);
            if (verdict.action === 'done') {
              done = true;
            } else if (verdict.action === 'fail') {
              const restored = state === 'off' ? await restoreOff() : false;
              const dapDiag = !target.multi ? await bestEffortDapOnlyHint(install, signal) : null;
              throw new ToolError(
                `power ${state} pass failed (exit ${run.exitCode}) — tail: ${run.tail.slice(-400)}` +
                  (state === 'off'
                    ? restored
                      ? ' — an ON restore was executed; verify the target is powered'
                      : ' — the ON restore also failed; the target may remain unpowered'
                    : '') +
                  (dapDiag ? ` — ${dapDiag.hint}` : ''),
                dapDiag ? { dapDevices: dapDiag.dapDevices } : undefined
              );
            }
            // retry → 500 ms backoff, next attempt (powerPassVerdict caps retries at 2)
            if (!done) await new Promise((r) => setTimeout(r, 500));
          }
          if (!done) {
            const restored = state === 'off' ? await restoreOff() : false;
            throw new ToolError(
              `power ${state} pass failed after retries` +
                (state === 'off'
                  ? restored
                    ? ' — an ON restore was executed; verify the target is powered'
                    : ' — the ON restore also failed; the target may remain unpowered'
                  : '')
            );
          }
          if (state === 'off') await new Promise((r) => setTimeout(r, delayMs));
        }
      } catch (e) {
        throw await restoreAfterPowerThrow(e, offAttempted, restoreOff);
      }
    });
    const res: Record<string, unknown> = {
      ok: true,
      rail,
      delayMs,
      verifiedBy: pAck.time,
      note: target.useNativeDll
        ? 'rail applied off→delay→on at the requested voltage (native McuCompilerDll); no MCP-side latch — mrvc_flash follows its own verified plan'
        : 'rail applied off→delay→on at the requested voltage (marker-verified); no MCP-side latch — mrvc_flash follows its own verified plan',
    };
    if (target.multi) {
      res['deviceId'] = target.deviceId;
      res['linkIndex'] = target.linkIndex;
    }
    return res;
  },

  async mrvc_check_wchlink_firmware(args) {
    assertNoMultiDeviceArgConflict(args);
    const install = resolveInstall(typeof args['mrsInstallPath'] === 'string' ? String(args['mrsInstallPath']) : undefined);
    if (!install) throw new ToolError('no valid MRS install found (see mrvc_get_install_info)');
    const optRoot = typeof args['root'] === 'string' && args['root'].trim() ? path.resolve(args['root'].trim()) : undefined;
    const target = await resolveMcpWchLink(install, args, optRoot, undefined, false);
    if (target.multi && process.platform !== 'win32' && target.deviceCount >= 2) {
      throw new ToolError(
        `on ${process.platform}, WCH libmcuupdate does not support selecting among multiple attached WCH-Links — leave only one WCH-Link connected for firmware checks`,
        { reason: 'posix-multi-dll-unsupported', deviceCount: target.deviceCount }
      );
    }
    const fw = await withMcpDeviceLock('mrvc_check_wchlink_firmware', target, optRoot, () => {
      const signal = currentCall.getStore();
      if (signal?.aborted) throw new ToolError(CANCELLED_MESSAGE);
      return checkWCHLinkFirmware(install, undefined, process.platform, target.linkIndex, signal);
    });
    if (currentCall.getStore()?.aborted) throw new ToolError(CANCELLED_MESSAGE);
    const response: Record<string, unknown> = {
      ok: fw.state !== 'error',
      state: fw.state,
      linkId: fw.linkId ?? null,
      linkName: fw.linkName ?? null,
      currentVersion: fw.currentVersion !== undefined ? formatLinkVersion(fw.currentVersion) : null,
      expectedVersion: fw.expectedVersion !== undefined ? formatLinkVersion(fw.expectedVersion) : null,
    };
    if (target.multi) {
      response['deviceId'] = target.deviceId;
      response['linkIndex'] = target.linkIndex;
    }
    if (fw.error) response['error'] = fw.error;
    if (fw.state === 'upgrade-needed') {
      response['guidance'] =
        `the link firmware ${formatLinkVersion(fw.currentVersion)} is older than the install expects (${formatLinkVersion(fw.expectedVersion)}) — update it with WCH-LinkUtility before downloading; MRVC never flashes the link firmware itself`;
    } else if (fw.state === 'no-link') {
      const dapDiag = !target.multi ? await bestEffortDapOnlyHint(install, currentCall.getStore()) : null;
      if (dapDiag) {
        response['dapDevices'] = dapDiag.dapDevices;
        response['note'] = dapDiag.hint;
      } else {
        response['note'] = 'no WCH-Link attached — attach one and retry';
      }
    }
    return response;
  },

  async mrvc_list_wchlinks(args) {
    const install = resolveInstall(typeof args['mrsInstallPath'] === 'string' ? String(args['mrsInstallPath']) : undefined);
    if (!install) throw new ToolError('no valid MRS install found (see mrvc_get_install_info)');
    if (!isMultiLinkEffective(true, install).enabled) {
      return {
        ok: false,
        multiLinkSupported: false,
        installKind: install.kind,
        reason: 'requires-ide',
        message:
          'Multi-WCH-Link support requires a full MounRiver Studio IDE installation (standalone toolchain packages only support default single-link mode).',
        count: 0,
        devices: [],
        projectBinding: null,
      };
    }
    const signal = currentCall.getStore();
    if (signal?.aborted) throw new ToolError(CANCELLED_MESSAGE);
    const enumRes = await enumerateWchLinks(install, process.platform, signal);
    if (signal?.aborted) throw new ToolError(CANCELLED_MESSAGE);
    const optRoot = typeof args['root'] === 'string' && args['root'].trim() ? path.resolve(args['root'].trim()) : undefined;
    const projectBinding = optRoot ? readWchLinkBinding(optRoot) : null;
    if (enumRes.error && enumRes.devices.length === 0) {
      return {
        ok: false,
        multiLinkSupported: true,
        installKind: install.kind,
        platform: process.platform,
        error: enumRes.error,
        count: 0,
        devices: [],
        projectBinding,
      };
    }
    const dapDevices = enumRes.dapDevices ?? [];
    const listOut: Record<string, unknown> = {
      ok: true,
      multiLinkSupported: true,
      installKind: install.kind,
      platform: process.platform,
      count: enumRes.devices.length,
      devices: enumRes.devices,
      dapCount: dapDevices.length,
      dapDevices,
      projectBinding,
    };
    if (dapDevices.length > 0) {
      listOut['hint'] = formatDapSwitchGuidance(dapDevices, 'list', enumRes.devices.length > 0);
    }
    return listOut;
  },

  async mrvc_list_project_templates(args) {
    const { catalog, install } = loadTemplateCatalog(args);
    const series = templateKeyArg(args, 'series');
    const rtos = templateKeyArg(args, 'rtos');
    const chip = templateKeyArg(args, 'chip');
    let seriesName: string | undefined;
    if (series) {
      seriesName = [...catalog.series.keys()].find((s) => foldPathOnPlatform(s) === foldPathOnPlatform(series));
      if (!seriesName) {
        throw new ToolError('unknown series "' + series + '" — available: ' + [...catalog.series.keys()].sort().join(', '));
      }
    }
    if (rtos && !series) {
      throw new ToolError('rtos filter requires series (the RTOS names exist per series)');
    }
    let osName: string | undefined;
    if (rtos && seriesName) {
      const osNames = [...(catalog.series.get(seriesName)?.keys() ?? [])].sort();
      osName = osNames.find((o) => foldPathOnPlatform(o) === foldPathOnPlatform(rtos));
      if (!osName) {
        throw new ToolError('unknown rtos "' + rtos + '" for series ' + seriesName + ' — available: ' + osNames.join(', '));
      }
    }
    // Maps are not JSON-serialisable — flatten into a plain nested object,
    // series/rtos keys and chip arrays each in the default string sort
    const templates: Record<string, Record<string, string[]>> = {};
    let count = 0;
    for (const s of [...catalog.series.keys()].sort()) {
      if (seriesName && s !== seriesName) continue;
      const osMap = catalog.series.get(s);
      if (!osMap) continue;
      for (const o of [...osMap.keys()].sort()) {
        if (osName && o !== osName) continue;
        const names = (osMap.get(o) ?? [])
          .map((c) => c.chip)
          .filter((n) => !chip || n.toLowerCase().includes(chip.toLowerCase()))
          .sort();
        if (!names.length) continue;
        (templates[s] ??= {})[o] = names;
        count += names.length;
      }
    }
    if (chip && count === 0) {
      let availHint = '';
      if (seriesName) {
        const osMap = catalog.series.get(seriesName);
        const scoped = osName
          ? (osMap?.get(osName) ?? []).map((c) => c.chip).sort()
          : [...(osMap?.values() ?? [])].flatMap((l) => l.map((c) => c.chip)).sort();
        if (scoped.length) {
          const shown = scoped.length > 30 ? scoped.slice(0, 30).join(', ') + `, ... (+${scoped.length - 30} more)` : scoped.join(', ');
          availHint = ' — available: ' + shown;
        }
      } else {
        availHint = ' — available series: ' + [...catalog.series.keys()].sort().join(', ') + ' (omit chip or filter by series)';
      }
      throw new ToolError('no template matches series="' + (series || '-') + '" rtos="' + (rtos || '-') + '" chip="' + chip + '"' + availHint);
    }
    return { sdkRoot: sdkRoot(install.resourcesDir), count, templates };
  },

  // the ONE write tool outside withBackup: it never touches an existing
  // project, and the core removes a half-made folder on failure
  async mrvc_create_project(args) {
    // validation order matters: every refusal below the name check must not
    // have written anything, and steps 1-6 touch no disk at all
    const name = templateKeyArg(args, 'name');
    if (!name) throw new ToolError('name is required');
    const parentRaw = templateKeyArg(args, 'parentDir');
    if (!parentRaw) throw new ToolError('parentDir is required and must be an absolute path');
    if (!isAbsoluteParentDir(parentRaw)) {
      throw new ToolError(
        'parentDir must be an absolute path (got "' + parentRaw + '") — a relative or drive-relative path would be created against this server\u2019s working directory'
      );
    }
    let artifactType: 'exe' | 'lib' = 'exe';
    if (args['artifactType'] !== undefined) {
      const rawType = args['artifactType'];
      if (rawType !== 'exe' && rawType !== 'lib') throw new ToolError('artifactType must be "exe" or "lib"');
      artifactType = rawType;
    }
    const { catalog } = loadTemplateCatalog(args);
    const template = matchProjectTemplate(catalog, templateKeyArg(args, 'series'), templateKeyArg(args, 'rtos'), templateKeyArg(args, 'chip'));
    let created;
    try {
      created = createProjectFromTemplate(template, { projectName: name, parentDir: path.resolve(parentRaw), artifactType });
    } catch (e) {
      // the core's messages are already user-facing — pass them through verbatim
      throw new ToolError(e instanceof Error ? e.message : String(e));
    }
    const result: Record<string, unknown> = {
      ok: true,
      projectRoot: created.projectRoot,
      name: created.finalName,
      template: { series: template.series, rtos: template.os, chip: template.chip },
      artifactType: created.artifactType,
      nextStep: 'mrvc_build with root = projectRoot',
    };
    if (created.warning !== undefined) result['warning'] = created.warning;
    return result;
  },
};

/** true only for a fully-anchored absolute path — on Windows path.isAbsolute
 *  returns true for drive-relative root paths ("\foo", "/foo"), which
 *  path.resolve would anchor to the server process's current working drive */
function isAbsoluteParentDir(p: string): boolean {
  if (process.platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(p) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(p) || /^\/\/[^\\/]+[\\/][^\\/]+/.test(p);
  }
  return path.isAbsolute(p);
}

/** the JSON body of a failed tools/call: the message plus any structured
 *  fields the error carried (duck-typed — a ToolError must stay recognisable
 *  whatever the compile target does to classes) */
function toolErrorBody(e: unknown): Record<string, unknown> {
  const message = e instanceof Error ? e.message : String(e);
  const extra = (e as { extra?: unknown } | null)?.extra;
  const fields = extra && typeof extra === 'object' ? (extra as Record<string, unknown>) : {};
  return { ...fields, ok: false, error: message };
}

/** a tool-execution error in the MCP result shape */
function toolErrorResult(extra: Record<string, unknown>): { content: Array<{ type: string; text: string }>; isError: true } {
  return { content: [{ type: 'text', text: JSON.stringify(extra, null, 2) }], isError: true };
}

/** dispatch one tools/call. Unknown tool names are a protocol-level error
 *  (returned as a thrown ToolError); handler failures become tool results
 *  with isError: true carrying the message — the MCP convention for tool
 *  execution errors. Build and both hardware operations funnel through the
 *  in-server mutex (round4 P2); the build-side tools additionally PROBE the
 *  cross-process link lock (round16 P3 #43), and every handler runs inside
 *  the cancellation context of its tools/call (round16 P3 #98). */
export async function callTool(
  name: string,
  args: Record<string, unknown>,
  options?: { signal?: AbortSignal }
): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> {
  const handler = handlers[name];
  if (!handler) {
    throw new ToolError(`unknown tool: ${name} (tools/list has the full set)`);
  }
  const invoke = (): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> =>
    currentCall.run(options?.signal, () =>
      handler(args ?? {}).then(
        (result) => ({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }),
        (e) => {
          return { content: [{ type: 'text', text: JSON.stringify(toolErrorBody(e), null, 2) }], isError: true };
        }
      )
    );
  /** a cancellation that arrived while the call waited in the queue must not
   *  start destructive work (a flash, a build) at all */
  const cancelledIfAsked = (): { content: Array<{ type: string; text: string }>; isError: true } | undefined =>
    options?.signal?.aborted ? toolErrorResult({ ok: false, error: CANCELLED_MESSAGE }) : undefined;
  try {
    const cancelledEarly = cancelledIfAsked();
    if (cancelledEarly) return cancelledEarly;
    const safeArgs = args ?? {};
    const optRoot = typeof safeArgs['root'] === 'string' && safeArgs['root'].trim() ? path.resolve(safeArgs['root'].trim()) : undefined;
    if (LINK_LOCK_TOOLS.has(name)) {
      // R9-P3-13: validate multi-device argument types & conflicts BEFORE
      // routing/queueing/locking so deterministic parameter errors are never
      // masked by a transient cross-process lock busy or project queue wait.
      if (name !== 'mrvc_flash_all_wchlinks') {
        assertNoMultiDeviceArgConflict(safeArgs);
      }
      // Multi-WCH-Link calls (and batch flash across all probes) bypass the
      // single in-process `serializeHardware` chain so one MCP server process
      // can drive two distinct probes/projects concurrently (0.4.1 P2-4);
      // `serializeProject(optRoot)` keeps operations on the SAME project
      // mutually exclusive with builds/deletes/flashes (0.4.1 R2-P2-2), while
      // per-device mutual exclusion is enforced by `withMcpDeviceLock` /
      // `tryAcquireLinkLock`.
      if (name === 'mrvc_flash_all_wchlinks' || wantsMultiLinkInArgs(name, safeArgs)) {
        return await serializeProject(optRoot, () => {
          const cancelled = cancelledIfAsked();
          if (cancelled) return Promise.resolve(cancelled);
          return globalLockHeldStore.run(false, invoke);
        });
      }
      return await serializeProject(optRoot, () =>
        serializeHardware(() => {
          const cancelled = cancelledIfAsked();
          if (cancelled) return Promise.resolve(cancelled);
          const lock = tryAcquireLinkLock({ owner: `mcp:${name}`, projectRoot: optRoot });
          if (!lock.acquired) {
            const holder = lock.owner ? ` (${lock.owner}${lock.pid ? `, pid ${lock.pid}` : ''})` : '';
            const error =
              lock.reason === 'held'
                ? `another WCH-Link operation is already in progress${holder}; retry after it finishes (lock: ${lock.lockPath})`
                : `cannot acquire WCH-Link lock (${lock.lockPath}): ${lock.error ?? lock.reason}`;
            return Promise.resolve(toolErrorResult({ ok: false, error }));
          }
          return globalLockHeldStore.run(true, invoke).finally(() => lock.handle.release());
        })
      );
    }
    if (SERIALIZED_TOOLS.has(name)) {
      return await serializeProject(optRoot, () => {
        const cancelledOuter = cancelledIfAsked();
        if (cancelledOuter) return Promise.resolve(cancelledOuter);
        return serializeHardware(() => {
          const cancelled = cancelledIfAsked();
          if (cancelled) return Promise.resolve(cancelled);
          if (LINK_LOCK_PROBE_TOOLS.has(name)) {
            // Read-only probe (round16 P3 #43; scoped to projectRoot in 0.4.1
            // P2-4): deleting/rebuilding the image while ANOTHER process is
            // flashing THAT project (or holding an unscoped/legacy lock) is
            // refused, while unrelated projects can still build concurrently.
            const probe = probeLinkLock({ projectRoot: optRoot });
            if (probe.held && probe.owner !== LINK_UTILITY_OWNER) {
              const holder = `${probe.owner ?? 'unknown owner'}${probe.pid ? `, pid ${probe.pid}` : ''}`;
              const error = `another WCH-Link operation is already in progress (${holder}); retry after it finishes (lock: ${probe.lockPath})`;
              return Promise.resolve(
                toolErrorResult({
                  ok: false,
                  error,
                  linkOpBusyBy: {
                    owner: probe.owner ?? null,
                    pid: probe.pid ?? null,
                    lockPath: probe.lockPath,
                    reason: probe.reason ?? 'held',
                  },
                })
              );
            }
          }
          return invoke();
        });
      });
    }
    return await invoke();
  } catch (e) {
    return { content: [{ type: 'text', text: JSON.stringify(toolErrorBody(e), null, 2) }], isError: true };
  }
}
