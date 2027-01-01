/**
 * MCP tool catalog, JSON schemas, and config-option tables (pure Node — split
 * from mcp/tools.ts in 0.4.2).
 */
import { DEFAULT_DISCOVERY_DEPTH } from '../core/discover';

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

/** the enumerated id MRS stores for the optimization level choice — the tool
 *  takes the MRS last-segment spellings and composes this prefix on write,
 *  exactly the composition the extension's Apply posts (configView enumBase) */
export const OPT_LEVEL_ID = 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.optimization.level.';
export const OPT_LEVELS = ['size', 'none', 'optimize', 'more', 'most', 'fast', 'debug', 'z'] as const;

/** field class → per-language option suffix (suffixIndex key, i.e. WITHOUT
 *  the ilg.gnumcueclipse…option. base). c/cpp twins are written together by
 *  default; the assembler include paths have no twin. */
export const CONFIG_FIELD_SUFFIXES: Record<string, { c?: string; cpp?: string; asm?: string; paths: boolean }> = {
  includePaths: { c: 'c.compiler.include.paths', cpp: 'cpp.compiler.include.paths', asm: 'assembler.include.paths', paths: true },
  defines: { c: 'c.compiler.defs', cpp: 'cpp.compiler.defs', paths: false },
  linkerScript: { c: 'c.linker.scriptfile', cpp: 'cpp.linker.scriptfile', paths: true },
};

/** 0.3.8: the second batch of writable property-page fields — bools, enums,
 *  linker lists and the build identity. Enum choice tables are the EXACT
 *  configView FIELDS entries (options arrays) so what the tool accepts is
 *  what the property page offers. */
export const ENUM_OPTION_BASE = 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.';
export const DEBUG_LEVELS = ['default', 'none', 'minimal', 'max'] as const;
export const C_STD_LEVELS = ['gnu99', 'c99', 'gnu11', 'c11', 'gnu17', 'c17', 'gnu90', 'iso9899.1994090', 'c2x', 'gnu2x', 'ansi'] as const;
export const CPP_STD_LEVELS = [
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

export type ExtraFieldSpec =
  | { kind: 'bool'; global?: string; c?: string; cpp?: string; defaults?: Record<string, boolean> }
  | { kind: 'enum'; suffix: string; enumBase: string; options: readonly string[]; onlyLanguage?: 'c' | 'cpp' }
  | { kind: 'list'; c: string; cpp: string; paths: boolean }
  | { kind: 'identity'; id: 'artifactName' | 'outputPrefix' };

export const EXTRA_OPTION_FIELDS: Record<string, ExtraFieldSpec> = {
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
        'Resolve the MounRiver Studio installation MRVC would use (explicit path > MRVC_MRS_INSTALL_PATH > conventional C:/D: locations > the install paths recorded when this server was exported) and report its generation, detected MRS version/layout (e.g. 3.1.0 classic vs 3.2.0 split IDE/MRSResources), toolchains and make/openocd paths. Read-only.',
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
        'Build, clean or rebuild one MRS project headlessly. Build/rebuild regenerate the CDT-style makefiles from .cproject (byte-identical to the extension) and run the MRS-bundled make; clean runs make clean on the EXISTING makefile and is a deterministic no-op on a never-built project (extension parity — no regeneration, no toolchain needed). Build/rebuild refuse before cleaning or generating makefiles when the toolchain requested by .cproject is not installed (reason:"toolchain-not-installed", listing requestedToolchain and availableToolchains; clean is exempt). Rebuild = clean with the old makefile first (a failed clean aborts before building), then regenerate and build. Returns the exit code, the output tail, the produced artifact sizes, and (for succeeded executable builds, including per-configuration entries under configs:"all") optional memoryUsage (FLASH/RAM bytes, percentages, and deltas vs previous build) and memorySummary. With configs:"all" it orchestrates every configuration listed in .cproject (index 0 is the active one): build = build each, first failure aborts; clean = clean each built configuration, failures do not stop; rebuild = the MRS ReBuild-All sequence (clean phase, then build each, first failure aborts). No download — hardware operations are not exposed.',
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
        '"file" is the LOGIC path: project-relative, or under a linked folder (LinkName/sub/file.c). On Windows the path is matched case-insensitively and compiled under the ON-DISK spelling (the make rule names the disk casing, not the caller\'s). Refused for excluded files, unknown source extensions, a C++ file on a plain-C project, stale-linked projects, and when the toolchain requested by .cproject is not installed (reason:"toolchain-not-installed", same gate as mrvc_build). ' +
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
