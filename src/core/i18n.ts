/**
 * Minimal i18n for MRVC's runtime UI strings (messages, prompts, tree
 * descriptions). English is the source; `zh` translations follow MRS2's
 * wording where its lang/i18n.js and NLS titles cover the same concept
 * (构建工程/重新加载工程/请选择文件夹/...).
 *
 * package.json titles (commands/menus) are static manifests and stay
 * English — matching MRS2's English titles; only runtime strings switch.
 * Selection: mrvc.language setting ('auto' follows VSCode's UI language,
 * 'en' / 'zh-cn' force one), read once at activation.
 */
let current: 'en' | 'zh-cn' = 'en';

export type Lang = 'en' | 'zh-cn';

/** apply the effective language (called once at activation) */
export function setLanguage(lang: Lang): void {
  current = lang;
}

export function getLanguage(): Lang {
  return current;
}

/** true when VSCode's UI language is Chinese (for mrvc.language=auto) */
export function vscodeLanguageIsChinese(envLanguage: string | undefined): boolean {
  return !!envLanguage && /^zh/i.test(envLanguage);
}

const strings: Record<string, { en: string; 'zh-cn': string }> = {
  // generic
  overwrite: { en: 'Overwrite', 'zh-cn': '覆盖' },
  relPathNoProject: {
    en: 'MRVC: "{0}" is outside the project and not under any linked folder — no project-relative path exists.',
    'zh-cn': 'MRVC：" {0} "在工程之外且不在任何链接文件夹下——不存在工程相对路径。',
  },
  noToolchainFound: {
    en: 'No RISC-V toolchain found. Check the "mrvc.mrs2InstallPath" / "mrvc.mrs3InstallPath" setting — it must point to your MounRiver Studio installation folder.',
    'zh-cn': '未找到 RISC-V 工具链。请检查 "mrvc.mrs2InstallPath" / "mrvc.mrs3InstallPath" 设置——它必须指向您的 MounRiver Studio 安装文件夹。',
  },
  openProjectProperties: {
    en: 'Open Project Properties',
    'zh-cn': '打开工程属性',
  },
  openToolchainSettings: {
    en: 'Open Toolchain Settings',
    'zh-cn': '打开工具链设置',
  },
  toolchainNoneInstalled: {
    en: 'none',
    'zh-cn': '无',
  },
  toolchainNotInstalledProject: {
    en: 'MRVC: toolchain "{0}" configured for "{1}" is not installed (installed: {2}). Click "Open Project Properties" to change the toolchain, or install "{0}" in MounRiver Studio.',
    'zh-cn': 'MRVC：工程“{1}”当前配置的工具链 {0} 未安装（当前已安装：{2}）。点击“打开工程属性”修改工具链，或在 MounRiver Studio 中安装 {0}。',
  },
  toolchainNotInstalledSetting: {
    en: 'MRVC: setting "mrvc.toolchain" selects "{0}", which is not installed (installed: {1}). Open Project Properties or Toolchain Settings to change it.',
    'zh-cn': 'MRVC：设置项 "mrvc.toolchain" 指定的工具链 {0} 未安装（当前已安装：{1}）。请打开工程属性或工具链设置进行修改。',
  },
  toolchainMissingBatchDetail: {
    en: 'toolchain "{0}" is not installed (installed: {1})',
    'zh-cn': '工具链 {0} 未安装（已安装：{1}）',
  },
  toolchainArchMismatch: {
    en: 'Toolchain "{0}" is built for {1}, but this machine runs {2} — select a native toolchain instead (e.g. GCC12/GCC15 on Apple Silicon with the mac V2.4 package).',
    'zh-cn': '工具链 "{0}" 是 {1} 架构，本机是 {2}——请改用本机原生的工具链（如 Apple Silicon 上使用 mac V2.4 包时选 GCC12/GCC15）。',
  },
  cacheClearNone: {
    en: 'No C/C++ IntelliSense cache directories found — nothing to clear.',
    'zh-cn': '未找到 C/C++ IntelliSense 缓存目录——无需清理。',
  },
  cacheClearAllGuarded: {
    en: 'Cache directories were found, but every one of them was refused by the safety guard (home/workspace collision):\n{0}',
    'zh-cn': '找到了缓存目录，但全部被安全护栏拒绝（与家目录/工作区冲突）：\n{0}',
  },
  cacheClearGuardedNote: {
    en: 'Note: these discovered directories are NOT part of this cleanup — the safety guard refused them:\n{0}',
    'zh-cn': '注意：以下发现的目录被安全护栏拒绝，不在本次清理范围：\n{0}',
  },
  cacheClearConfirm: { en: 'Clear', 'zh-cn': '清除' },
  cacheClearConfirmDetail: {
    en: 'Delete the C/C++ IntelliSense cache? cpptools regenerates it on demand.\n{0}\nTotal: {1} MB\nNote: the browse database (.BROWSE.VC.DB) is not part of this cleanup.',
    'zh-cn': '删除 C/C++ IntelliSense 缓存？cpptools 会在需要时自动重建。\n{0}\n合计：{1} MB\n注意：浏览数据库（.BROWSE.VC.DB）不在本次清理范围。',
  },
  cacheClearProgress: {
    en: 'Clearing the C/C++ IntelliSense cache…',
    'zh-cn': '正在清除 C/C++ IntelliSense 缓存…',
  },
  cacheClearDone: {
    en: 'C/C++ IntelliSense cache cleared — {0} MB freed.',
    'zh-cn': 'C/C++ IntelliSense 缓存已清除——释放 {0} MB。',
  },
  cacheClearPartial: {
    en: 'The cache was partially cleared — these directories could not be removed:\n{0}',
    'zh-cn': '缓存已部分清除——以下目录未能删除：\n{0}',
  },
  wchLinkFwUpdateNeeded: {
    en: 'The connected {0} firmware is {1}, but the MounRiver installation expects {2} — an old link firmware can misbehave during flashing. Upgrade it with WCH-LinkUtility (Firmware → Upgrade).',
    'zh-cn': '已连接的 {0} 固件为 {1}，而 MounRiver 安装期望 {2}——旧固件可能导致烧录异常。请使用 WCH-LinkUtility 升级固件（固件 → 升级）。',
  },
  wchLinkFwOpenUtility: {
    en: 'Open WCH-LinkUtility',
    'zh-cn': '打开 WCH-LinkUtility',
  },
  wchLinkFwContinue: {
    en: 'Flash anyway',
    'zh-cn': '仍要烧录',
  },
  cacheClearMalformedPath: {
    en: 'C_Cpp.intelliSenseCachePath is a {0}, not a string — it has been ignored; this cleanup will only offer the built-in default cache location. Fix the value in your settings to have it cleared too.',
    'zh-cn': 'C_Cpp.intelliSenseCachePath 的值是 {0}，不是字符串——已忽略该配置，本次清理只尝试内置默认缓存路径。修正设置中的值后才会一并清理。',
  },
  invalidCacheSettings: {
    en: 'Invalid MRVC cache settings — skipped: {0}',
    'zh-cn': '无效的 MRVC 缓存设置——已跳过：{0}',
  },
  cacheSettingsUnreadable: {
    en: 'settings.json unreadable in: {0} — left untouched',
    'zh-cn': '以下位置的 settings.json 无法读取：{0}——未做修改',
  },
  asmAssocUnreadable: {
    en: 'could not write the language associations for assembly/listing/map files — settings.json unreadable in: {0} (assembly, .lst and .map highlighting stays off there until the file is fixed)',
    'zh-cn': '无法写入汇编/编译清单/链接映射的语言关联——以下位置的 settings.json 无法读取：{0}（修复前这些文件夹的汇编、.lst 与 .map 高亮不会生效）',
  },
  cppPropertiesUnreadable: {
    en: 'c_cpp_properties.json unreadable in: {0} — left untouched',
    'zh-cn': '以下位置的 c_cpp_properties.json 无法读取：{0}——未做修改',
  },

  // batch progress titles (notification popups)
  progressBuildAll: { en: 'MRVC: Build All', 'zh-cn': 'MRVC：构建全部工程' },
  progressBuildSolution: { en: 'MRVC: Build Solution - {0}', 'zh-cn': 'MRVC：构建解决方案 - {0}' },
  progressRebuildAll: { en: 'MRVC: Rebuild All', 'zh-cn': 'MRVC：重新构建全部工程' },
  progressDeleteKeep: { en: 'MRVC: Delete Output Files (Keep hex/bin)', 'zh-cn': 'MRVC：删除输出文件（保留 hex/bin）' },
  progressDeleteDirs: { en: 'MRVC: Delete Output Directories', 'zh-cn': 'MRVC：删除输出目录' },
  progressDeleteAllKeep: { en: "MRVC: Delete All Configurations' Output Files (Keep hex/bin)", 'zh-cn': 'MRVC：删除所有配置输出目录（保留 hex/bin）' },
  progressDeleteAllDirs: { en: "MRVC: Delete All Configurations' Output Directories", 'zh-cn': 'MRVC：删除所有配置输出目录' },
  progressCleanAll: { en: 'MRVC: Clean All', 'zh-cn': 'MRVC：清理全部工程' },
  progressCleanSolution: { en: 'MRVC: Clean Solution - {0}', 'zh-cn': 'MRVC：清理解决方案 - {0}' },
  // one-project progress (project list inline Build / Rebuild / Download)
  progressBuildProject: { en: 'MRVC: Compiling "{0}"', 'zh-cn': 'MRVC：正在编译“{0}”' },
  progressRebuildProject: { en: 'MRVC: Rebuilding "{0}"', 'zh-cn': 'MRVC：正在重新编译“{0}”' },
  progressBuildDownloadProject: {
    en: 'MRVC: Compiling and downloading "{0}"',
    'zh-cn': 'MRVC：正在编译并下载“{0}”',
  },
  progressDownloadProject: { en: 'MRVC: Downloading "{0}"', 'zh-cn': 'MRVC：正在下载“{0}”' },

  // wizard prompts / placeholders
  wizardSeries: { en: 'New MounRiver Project — chip series (1/3)', 'zh-cn': '新建 MounRiver 工程——芯片系列（1/3）' },
  wizardRtos: { en: 'New MounRiver Project — RTOS (2/3)', 'zh-cn': '新建 MounRiver 工程——RTOS（2/3）' },
  wizardChip: { en: 'New MounRiver Project — device template (3/3)', 'zh-cn': '新建 MounRiver 工程——器件模板（3/3）' },
  wizardLocationTitle: { en: 'Parent folder for the new project', 'zh-cn': '新工程的父文件夹' },
  wizardLocationPlaceholder: {
    en: 'Type or paste the full folder path (it will be created), or pick Browse',
    'zh-cn': '键入或粘贴完整的文件夹路径（不存在会自动创建），或选择浏览',
  },
  wizardBrowse: { en: 'Browse for folder…', 'zh-cn': '浏览文件夹…' },
  wizardCreateHere: { en: 'Create here', 'zh-cn': '在此创建' },
  solutionSaveAs: { en: 'Save solution as (in {0})', 'zh-cn': '解决方案另存为（位于 {0}）' },
  solutionFileName: { en: 'solution file name', 'zh-cn': '解决方案文件名' },
  invalidFileName: { en: 'Invalid file name', 'zh-cn': '文件名无效' },
  remove: { en: 'Remove', 'zh-cn': '移除' },
  delete: { en: 'Delete', 'zh-cn': '删除' },

  // projects / store
  noActiveProject: { en: 'No active MRS project.', 'zh-cn': '没有活动 MRS 工程。' },
  pickProject: { en: 'Select project', 'zh-cn': '选择工程' },
  installNotFound: {
    en: 'No MounRiver installation found — point "mrvc.mrs2InstallPath" (MRS2 IDE), "mrvc.mrs3InstallPath" (MRS3 IDE) or "mrvc.toolchainOnlyPath" (standalone toolchain) at your folder.',
    'zh-cn': '未找到 MounRiver 安装——请在 "mrvc.mrs2InstallPath"（MRS2 IDE）、"mrvc.mrs3InstallPath"（MRS3 IDE）或 "mrvc.toolchainOnlyPath"（纯工具链）中指定文件夹。',
  },
  dlOpFailed: {
    en: 'WCH-Link operation failed: {0}',
    'zh-cn': 'WCH-Link 操作失败：{0}',
  },
  installSwappedFields: {
    en: 'The two install paths look swapped — "mrvc.mrs2InstallPath" points at {0} and "mrvc.mrs3InstallPath" at {1}.',
    'zh-cn': '两个安装路径看起来填反了："mrvc.mrs2InstallPath" 指向 {0}，"mrvc.mrs3InstallPath" 指向 {1}。',
  },
  installSwapValues: { en: 'Swap them', 'zh-cn': '交换两者' },
  installGateNotConfigured: {
    en: 'MRVC did not start: no MounRiver installation path is configured. Set "mrvc.mrs2InstallPath" (MRS2 IDE), "mrvc.mrs3InstallPath" (MRS3 IDE) or "mrvc.toolchainOnlyPath" (standalone toolchain) to a valid folder.',
    'zh-cn':
      'MRVC 未启动：尚未配置 MounRiver 安装路径。请把 "mrvc.mrs2InstallPath"（MRS2 IDE）、"mrvc.mrs3InstallPath"（MRS3 IDE）或 "mrvc.toolchainOnlyPath"（纯工具链）设置为有效的文件夹。',
  },
  installGateNoInstall: {
    en: 'MRVC did not start: no valid MounRiver installation was found. {0} Configure a correct folder in "mrvc.mrs2InstallPath" (MRS2 IDE), "mrvc.mrs3InstallPath" (MRS3 IDE) or "mrvc.toolchainOnlyPath" (standalone toolchain).',
    'zh-cn':
      'MRVC 未启动：没有检测到有效的 MounRiver 安装。{0} 请把 "mrvc.mrs2InstallPath"（MRS2 IDE）、"mrvc.mrs3InstallPath"（MRS3 IDE）或 "mrvc.toolchainOnlyPath"（纯工具链）配置为正确的文件夹。',
  },
  installReasonMissing: { en: 'the folder does not exist', 'zh-cn': '文件夹不存在' },
  installReasonNotInstall: { en: 'not a MounRiver Studio installation', 'zh-cn': '不是 MounRiver 安装目录' },
  installReasonNotToolchain: {
    en: 'not a standalone MRS toolchain root (needs Toolchain/ + OpenOCD/ with a RISC-V gcc)',
    'zh-cn': '不是纯工具链根目录（需要顶层 Toolchain/ 与 OpenOCD/，且能解析出 RISC-V gcc）',
  },
  installReasonWrongGeneration: { en: 'it is a {0} installation', 'zh-cn': '该目录是 {0} 的安装' },
  installReasonNoLauncher: {
    en: 'the launcher program "{0}" is missing there',
    'zh-cn': '该目录缺少启动程序 "{0}"',
  },
  installReasonWrongArch: {
    en: 'its toolchain binaries are built for {0}, but this machine runs {1}',
    'zh-cn': '其工具链二进制是 {0} 架构，本机是 {1}',
  },
  installOpenSettings: { en: 'Open settings', 'zh-cn': '打开设置' },
  installUseDetected: { en: 'Use detected {0}', 'zh-cn': '使用检测到的 {0}' },
  installAutoFilled: {
    en: 'MRVC auto-detected and saved the MounRiver install path(s): {0} (the next launch skips the probe).',
    'zh-cn': 'MRVC 已自动检测并写入 MounRiver 安装路径：{0}（下次启动不再探测）。',
  },
  installChooseGeneration: {
    en: 'Both MRS2 and MRS3 installations are available — which generation should MRVC use by default?',
    'zh-cn': '同时检测到 MRS2 与 MRS3 安装——默认使用哪一代？',
  },
  installUseMRS3: { en: 'Use MRS3', 'zh-cn': '使用 MRS3' },
  installUseMRS2: { en: 'Use MRS2', 'zh-cn': '使用 MRS2' },
  installKeepAuto: { en: 'Keep auto', 'zh-cn': '保持自动' },
  installGateStarted: {
    en: 'Installation paths are valid now — MRVC started.',
    'zh-cn': '安装路径已修正，MRVC 已启动。',
  },
  installFieldIgnored: {
    en: '"{0}" = {1} is unusable ({2}) — ignored, the other installation is used.',
    'zh-cn': '"{0}" = {1} 不可用（{2}），已忽略（改用另一个有效安装）。',
  },
  installPinnedFallbackFrom: {
    en: '"mrvc.mrsVersion" prefers {0}, but no valid {0} installation exists — using {1} instead.',
    'zh-cn': '"mrvc.mrsVersion" 偏好 {0}，但没有有效的 {0} 安装——已改用 {1}。',
  },
  installBothValid: {
    en: 'Two MounRiver installations are present — active: {0}. Pin one with "mrvc.mrsVersion".',
    'zh-cn': '检测到两个 MounRiver 安装，当前生效：{0}。可用 "mrvc.mrsVersion" 固定其一。',
  },
  installPinMRS2: { en: 'Use MRS2', 'zh-cn': '改用 MRS2' },
  installPinMRS3: { en: 'Use MRS3', 'zh-cn': '改用 MRS3' },
  makeNotFound: {
    en: 'make not found — looked for the bundled make under {0} and for a system make on PATH',
    'zh-cn': '未找到 make——已查找 {0} 下的自带 make 与 PATH 中的系统 make',
  },
  makefileGenFailed: { en: 'Makefile generation failed: {0}', 'zh-cn': 'Makefile 生成失败：{0}' },
  // the terminal success line for static libraries (their archive recipe is
  // @-silent and libs have no size/lst output — nothing else shows success)
  buildFinished: { en: 'Build finished: {0}', 'zh-cn': '编译完成：{0}' },
  neverBuilt: { en: 'MRVC: "{0}" has never been built — nothing to clean.', 'zh-cn': 'MRVC：" {0} " 尚未编译过——没有可清理的内容。' },
  rebuildCleanFailed: { en: 'MRVC: rebuild aborted — clean failed (exit {0}).', 'zh-cn': 'MRVC：重建中止——清理失败（退出码 {0}）。' },
  // "ReBuild Project All Configurations" (MRS menu label verbatim)
  progressRebuildAllConfigs: {
    en: 'MRVC: Rebuilding all configurations of "{0}"',
    'zh-cn': 'MRVC：正在重建“{0}”的全部编译配置',
  },
  rebuildAllCleanFailed: {
    en: 'MRVC: clean of configuration "{0}" failed (exit {1}) — continuing with the build phase.',
    'zh-cn': 'MRVC：配置“{0}”清理失败（退出码 {1}）——继续执行编译阶段。',
  },
  rebuildAllBuildFailed: {
    en: 'MRVC: build of configuration "{0}" failed (exit {1}) — the remaining configurations were skipped.',
    'zh-cn': 'MRVC：配置“{0}”编译失败（退出码 {1}）——其余配置不再编译。',
  },
  rebuildAllConfigsDone: {
    en: 'MRVC: rebuilt {1} configuration(s) of "{0}".',
    'zh-cn': 'MRVC：已完成“{0}”全部 {1} 个编译配置的重建。',
  },
  // MRVC-specific standalone "clean every configuration's output"
  cleanAllConfigsDone: {
    en: 'MRVC: cleaned the output of {1} configuration(s) of "{0}".',
    'zh-cn': 'MRVC：已清理“{0}”{1} 个编译配置的输出。',
  },
  cleanAllConfigsFailed: {
    en: 'MRVC: clean failed for configuration(s) {0} of "{1}".',
    'zh-cn': 'MRVC：“{1}”的编译配置 {0} 清理失败。',
  },
  // externally edited .cproject whose configuration name cannot be a safe
  // output directory — the stale model stays until the file is fixed
  projectConfigRejected: {
    en: 'MRVC: "{0}" was changed to an invalid .cproject ({1}) — the previous configuration stays until the file is fixed.',
    'zh-cn': 'MRVC：“{0}”的 .cproject 已非法（{1}）——文件修复前继续使用旧配置。',
  },
  nothingToClean: { en: 'nothing to clean', 'zh-cn': '无可清理内容' },
  noOutputDir: { en: 'no output directory', 'zh-cn': '无输出目录' },
  outputDirRemoved: { en: 'output directory removed', 'zh-cn': '输出目录已删除' },
  outputDirsRemoved: { en: '{0} output directories removed', 'zh-cn': '已删除 {0} 个输出目录' },
  entriesRemoved: { en: '{0} entries removed', 'zh-cn': '已删除 {0} 项' },
  receiptNotSaved: {
    en: '"{0}" succeeded, but the local MCP verification receipt was not saved because .vscode/mrvc/.gitignore could not be confirmed (another MRVC task is busy). Re-run once it finishes if MCP tools need verification.',
    'zh-cn': '“{0}”操作已成功，但因无法确认 .vscode/mrvc/.gitignore 忽略规则（可能有其他 MRVC 任务正在运行），未写入本地 MCP 验证凭据；若需使用 MCP 硬件工具，请在空闲后重跑一次。',
  },

  // tree
  noMrsProjectNode: { en: 'No MRS project', 'zh-cn': '无 MRS 工程' },

  // open project / folder

  // solution lifecycle
  cppNatureMigrated: {
    en: 'MRVC: "{0}" used the legacy C++ marker — normalized to the standard CDT nature and mirrored its C options into the C++ set.',
    'zh-cn': 'MRVC："{0}" 使用了旧版 MRVC 的 C++ 标记——已规范化为标准 CDT nature，并把 C 选项镜像进 C++ 选项集。',
  },
  needSolution: { en: 'To add a project, open a solution first!', 'zh-cn': '请先打开解决方案，然后才能添加工程！' },
  solutionRecovered: {
    en: 'The solution was moved or renamed — this window now uses "{0}".',
    'zh-cn': '解决方案已被移动或改名——本窗口已切换为"{0}"。',
  },
  solutionPickOne: {
    en: 'Several solutions are in this folder — pick the one this window uses',
    'zh-cn': '该文件夹下有多个解决方案——请选择本窗口使用的那个',
  },
  solutionPathStale: {
    en: 'The solution this window was opened for no longer exists: {0}',
    'zh-cn': '本窗口原先打开的解决方案已不存在：{0}',
  },
  needSolutionOrder: { en: 'To set the build order, open a solution first!', 'zh-cn': '请先打开解决方案，然后才能设置编译顺序！' },
  alreadyMember: { en: 'MRVC: those projects are already solution members.', 'zh-cn': 'MRVC：这些工程已经是解决方案成员。' },
  addedToSolution: { en: 'MRVC: {0} project(s) added to "{1}".', 'zh-cn': 'MRVC：已将 {0} 个工程添加到" {1} "。' },
  orderNeedTwo: { en: 'MRVC: a build order needs at least two members.', 'zh-cn': 'MRVC：设置编译顺序至少需要两个成员工程。' },
  orderPick: { en: 'Build order — pick #{0} ({1} left; press Escape to finish with the current order)', 'zh-cn': '编译顺序——选择第 {0} 个（剩 {1} 个；按 Esc 以当前顺序结束）' },
  orderUnchanged: { en: 'MRVC: build order unchanged.', 'zh-cn': 'MRVC：编译顺序未变化。' },
  orderRecorded: { en: 'MRVC: build order recorded — {0}', 'zh-cn': 'MRVC：编译顺序已记录——{0}' },
  orderRecordFailed: { en: 'MRVC: recording build order failed — {0}', 'zh-cn': 'MRVC：记录编译顺序失败——{0}' },
  addFailed: { en: 'MRVC: adding to solution failed — {0}', 'zh-cn': 'MRVC：添加到解决方案失败——{0}' },
  openProject: { en: 'Open Project', 'zh-cn': '打开工程' },
  openFolderTitle: { en: 'Open Folder', 'zh-cn': '打开文件夹' },
  searchProjects: { en: 'MRVC: searching projects…', 'zh-cn': 'MRVC：正在搜索工程…' },

  // cmake
  cmakeNoToolchain: { en: 'No RISC-V toolchain found — check "mrvc.mrs2InstallPath" / "mrvc.mrs3InstallPath".', 'zh-cn': '未找到 RISC-V 工具链——请检查 "mrvc.mrs2InstallPath" / "mrvc.mrs3InstallPath"。' },
  cmakeGenerated: { en: 'MRVC: CMakeLists.txt generated ({0} sources, {1} include dirs).', 'zh-cn': 'MRVC：CMakeLists.txt 已生成（{0} 个源文件，{1} 个包含目录）。' },
  cmakeGenFailed: { en: 'MRVC: CMake generation failed — {0}', 'zh-cn': 'MRVC：CMake 生成失败——{0}' },
  cmakeExportTitle: { en: 'Export folder for "{0}" (a subfolder is created)', 'zh-cn': '为" {0} "选择导出位置（将创建子文件夹）' },
  cmakeExportHere: { en: 'Export here', 'zh-cn': '在此导出' },
  cmakeBadName: {
    en: 'MRVC: the project name cannot be used as a folder name (path separators / reserved characters) — export cancelled: {0}',
    'zh-cn': 'MRVC：工程名不能用作文件夹名（含路径分隔符/保留字符），已取消导出：{0}',
  },
  cmakeExists: { en: '"{0}" already exists. Overwrite?', 'zh-cn': " {0} 已存在。是否覆盖？" },
  cmakeExported: { en: 'MRVC: exported to {0} — builds with cmake -B build -G "Unix Makefiles".', 'zh-cn': 'MRVC：已导出到 {0}——使用 cmake -B build -G "Unix Makefiles" 构建。' },
  cmakeOpenFolder: { en: 'Open Folder', 'zh-cn': '打开文件夹' },
  cmakeProgress: { en: 'MRVC: exporting {0} as CMake project…', 'zh-cn': 'MRVC：正在将 {0} 导出为 CMake 工程…' },

  // linked folders
  linkedAdded: { en: 'MRVC: linked folder "{0}" added ({1})', 'zh-cn': 'MRVC：链接文件夹" {0} "已添加（{1}）' },
  linkedSelectRemove: { en: 'Select linked folder to remove', 'zh-cn': '选择要移除的链接文件夹' },
  linkedSelectChange: { en: 'Select linked folder to change', 'zh-cn': '选择要修改的链接文件夹' },
  linkedNone: { en: 'This project has no linked folders.', 'zh-cn': '该工程没有链接文件夹。' },
  linkedRemoveConfirm: {
    en: 'Remove linked folder "{0}" from {1}? (files on disk are not deleted)',
    'zh-cn': '从 {1} 移除链接文件夹" {0} "？（不会删除磁盘上的文件）',
  },
  linkedChanged: { en: 'MRVC: linked folder "{0}" re-pointed to {1}', 'zh-cn': 'MRVC：链接文件夹" {0} "已重新指向 {1}' },
  linkedNotFound: { en: 'MRVC: linked folder "{0}" not found in {1}.', 'zh-cn': 'MRVC：在 {1} 中未找到链接文件夹" {0} "。' },
  linkedPrompt: {
    en: 'New location for linked folder "{0}" — the name (and build references to it) stays unchanged',
    'zh-cn': '链接文件夹" {0} "的新位置——名称（及其构建引用）保持不变',
  },
  cannotLinkSelf: { en: 'Cannot link the project folder itself.', 'zh-cn': '不能链接工程文件夹本身。' },
  linkFolderName: { en: 'Folder name as shown (and referenced) inside the project', 'zh-cn': '工程内显示（及引用）的文件夹名称' },
  invalidName: { en: 'Invalid folder name', 'zh-cn': '文件夹名称无效' },
  addExternalLinked: { en: 'Add external linked folder', 'zh-cn': '添加外部链接文件夹' },
  linkFolder: { en: 'Link folder', 'zh-cn': '链接文件夹' },

  // file ops
  nameExists: { en: '"{0}" already exists.', 'zh-cn': '" {0} " 已存在。' },
  enterName: { en: 'Enter a name', 'zh-cn': '请输入名称' },

  // exclude

  // rename project
  syncFolderSpaces: {
    en: 'The folder name contains spaces — rename the folder first (spaces break make targets).',
    'zh-cn': '文件夹名称包含空格——请先重命名文件夹（空格会破坏 make 目标）。',
  },
  syncAlreadySame: { en: 'MRVC: project name already matches the folder name.', 'zh-cn': 'MRVC：工程名已与文件夹名一致。' },

  // flash
  templateTargetStalePrompt: {
    en: "The .template Target Path points at a file that does not exist ({0}), while this project's build artifact exists ({1}). Modify the .template file?",
    'zh-cn': '工程的 .template 中 Target Path 指向的文件不存在（{0}），而本工程的构建产物存在（{1}）。是否修改 .template 文件？',
  },
  templateTargetFix: { en: 'Modify', 'zh-cn': '修改' },
  templateTargetKeep: { en: 'Keep as is', 'zh-cn': '不修改' },
  templateTargetHealed: {
    en: 'MRVC: the .template was updated successfully ({0} → {1}). You can click Download again.',
    'zh-cn': 'MRVC：.template 已修改成功（{0} → {1}）。请重新点击下载。',
  },
  projectNotBuilt: {
    en: 'No firmware found — the project has not been built yet (expected {0}). Build the project first, then download.',
    'zh-cn': '未找到固件——当前工程尚未编译（应生成 {0}）。请先编译工程，再点击下载。',
  },
  chipMismatchPrompt: {
    en: 'The chip on the WCH-Link ({0}) does not match the project target chip ({1}). MRS refuses such a download; flashing another chip family may result in a board that does not run. Download anyway?',
    'zh-cn': 'WCH-Link 连接的芯片（{0}）与工程的目标芯片（{1}）不一致。MRS 会拒绝此类下载；烧写不匹配的芯片可能导致程序无法运行。是否仍要下载？',
  },
  chipMismatchContinue: { en: 'Download anyway', 'zh-cn': '仍然下载' },
  chipMismatchCancel: { en: 'Cancel download', 'zh-cn': '取消下载' },
  openocdNotFound: { en: 'openocd.exe not found: {0}', 'zh-cn': '未找到 openocd.exe：{0}' },
  openocdCfgNotFound: { en: 'OpenOCD config not found: {0}', 'zh-cn': '未找到 OpenOCD 配置：{0}' },
  linkUtilityNotFound: { en: 'WCH-LinkUtility.exe not found under the MounRiver installation.', 'zh-cn': '在 MounRiver 安装目录下未找到 WCH-LinkUtility.exe。' },

  // open with MRS
  openWithMrsNoIde: {
    en: 'The effective configuration is a standalone toolchain (no IDE to open): {0}',
    'zh-cn': '当前生效配置为纯工具链（无 IDE 可打开）：{0}',
  },
  openWithMrsNotFound: {
    en: 'MRS IDE launcher not found under: {0}',
    'zh-cn': '未找到 MRS IDE 启动器：{0}',
  },
  openWithMrsNoWvproj: {
    en: 'No .wvproj project file found in: {0}',
    'zh-cn': '该目录下未找到 .wvproj 工程文件：{0}',
  },
  openWithMrsFailed: { en: 'MRVC: failed to launch the MRS IDE ({0}).', 'zh-cn': 'MRVC：启动 MRS IDE 失败（{0}）。' },

  // MRS deep project check (0.3.1): the real MRS silent build decides
  mrsValidateNoIde: {
    en: 'The current MRS configuration is a standalone toolchain (no IDE to validate with): {0}',
    'zh-cn': '当前生效配置为纯工具链（无 IDE 可用于校验）：{0}',
  },
  mrsValidateNoLauncher: {
    en: 'MRS IDE launcher not found under: {0}',
    'zh-cn': '未找到 MRS IDE 启动器：{0}',
  },
  mrsValidateNoWvproj: {
    en: 'No .wvproj project file found in: {0}',
    'zh-cn': '该目录下未找到 .wvproj 工程文件：{0}',
  },
  mrsValidateProgress: { en: 'MRVC: validating "{0}" with MRS…', 'zh-cn': 'MRVC：正在用 MRS 校验“{0}”…' },
  mrsValidateProgressAll: { en: 'MRVC: validating all projects with MRS…', 'zh-cn': 'MRVC：正在用 MRS 校验全部工程…' },
  mrsValidateBuilt: {
    en: 'MRVC: MRS accepted "{0}" — the project parsed and built successfully ({1}s).',
    'zh-cn': 'MRVC：MRS 接受了“{0}”——工程解析并构建成功（{1} 秒）。',
  },
  mrsValidateParsed: {
    en: 'MRVC: MRS accepted "{0}" (project parsed OK) but the build failed ({1}) — the project is legal; check the code/build errors.',
    'zh-cn': 'MRVC：MRS 接受了“{0}”（工程解析正常）但构建失败（{1}）——工程本身合法，请检查代码/构建错误。',
  },
  mrsValidateRejected: {
    en: 'MRVC: MRS REJECTED "{0}" — {1}',
    'zh-cn': 'MRVC：MRS 无法接受“{0}”——{1}',
  },
  mrsValidateInconclusive: {
    en: 'MRVC: validation of "{0}" was inconclusive {1}— no completion marker and no error signature. The build may simply be slow; try a longer "mrvc.mrsValidate.timeoutSec".',
    'zh-cn': 'MRVC：“{0}”的校验无结论{1}——既没有完成标记也没有错误签名。可能只是构建较慢，请调大 "mrvc.mrsValidate.timeoutSec" 后重试。',
  },
  mrsValidateTimedOutHint: {
    en: '(terminated at the timeout) ',
    'zh-cn': '（超时后已终止进程）',
  },
  mrsValidateAllCancelled: {
    en: 'MRVC: MRS validation cancelled — {0}/{1} projects validated.',
    'zh-cn': 'MRVC：MRS 校验已取消——已校验 {0}/{1} 个工程。',
  },
  mrsValidateAllRejected: {
    en: 'MRVC: MRS validation finished — {0} of {1} projects were REJECTED by MRS (see the "MRVC MRS Validate" output).',
    'zh-cn': 'MRVC：MRS 校验完成——{1} 个工程中有 {0} 个被 MRS 拒绝（详见 "MRVC MRS Validate" 输出）。',
  },
  mrsValidateAllDone: {
    en: 'MRVC: MRS validation finished — all {0} projects accepted by MRS ({1}s).',
    'zh-cn': 'MRVC：MRS 校验完成——全部 {0} 个工程均被 MRS 接受（{1} 秒）。',
  },
  mrsValidateAllInconclusive: {
    en: 'MRVC: MRS validation finished, but {0} of {1} projects had NO clear verdict (timeout / no marker) — see the "MRVC MRS Validate" output and try a larger "mrvc.mrsValidate.timeoutSec".',
    'zh-cn': 'MRVC：MRS 校验完成，但 {1} 个工程中有 {0} 个没有明确结论（超时/无标记）——详见 "MRVC MRS Validate" 输出，可尝试调大 "mrvc.mrsValidate.timeoutSec"。',
  },
  mrsValidateSetupFailed: {
    en: 'MRVC: failed to prepare the MRS validation run ({0}).',
    'zh-cn': 'MRVC：MRS 校验运行准备失败（{0}）。',
  },
  mrsSilentBusy: {
    en: 'MRVC: another MRS silent task is already running (validation or MRS IDE build) — wait for it to finish first.',
    'zh-cn': 'MRVC：已有 MRS 静默任务在运行（校验或 MRS IDE 编译）——请先等它结束。',
  },
  mrsLockInitFailed: {
    en: 'MRVC: the MRS task lock could not be created ({0}) — check permissions/disk space, then retry.',
    'zh-cn': 'MRVC：MRS 任务锁创建失败（{0}）——请检查权限/磁盘空间后重试。',
  },
  mrsBuildTitleBuild: { en: 'MRVC: MRS IDE build — "{0}"…', 'zh-cn': 'MRVC：MRS IDE 编译“{0}”…' },
  mrsBuildTitleRebuild: { en: 'MRVC: MRS IDE rebuild — "{0}"…', 'zh-cn': 'MRVC：MRS IDE 重新编译“{0}”…' },
  mrsBuildTitleClean: { en: 'MRVC: MRS IDE clean — "{0}"…', 'zh-cn': 'MRVC：MRS IDE 清理“{0}”…' },
  mrsBuildOk: {
    en: 'MRVC: MRS IDE finished "{0}" successfully ({1}s).',
    'zh-cn': 'MRVC：MRS IDE 已成功完成“{0}”（{1} 秒）。',
  },
  mrsBuildCompileFailed: {
    en: 'MRVC: MRS IDE build of "{0}" failed — see the "MRVC MRS build" terminal for the compiler errors.',
    'zh-cn': 'MRVC：MRS IDE 编译“{0}”失败——编译错误见 "MRVC MRS build" 终端。',
  },
  mrsBuildCleanFailed: {
    en: 'MRVC: MRS IDE clean of "{0}" FAILED — MRS reported "Clean Failed." (see the "MRVC MRS build" terminal); the output directory may be partially cleaned.',
    'zh-cn': 'MRVC：MRS IDE 清理“{0}”失败——MRS 报告了 "Clean Failed."（详见 "MRVC MRS build" 终端），输出目录可能只清理了一部分。',
  },
  mrsBuildNoResult: {
    en: 'MRVC: MRS IDE run for "{0}" ended without a result marker {1}— no completion marker and no error signature. It may simply be slow; try a longer "mrvc.mrsBuild.timeoutSec".',
    'zh-cn': 'MRVC：“{0}”的 MRS IDE 运行无结果标记{1}——既没有完成标记也没有错误签名。可能只是较慢，请调大 "mrvc.mrsBuild.timeoutSec" 后重试。',
  },

  // info view
  infoNone: { en: '—', 'zh-cn': '—' },
  infoNoConfig: { en: 'No effective MRS configuration', 'zh-cn': '无生效 MRS 配置' },
  infoKindToolchain: { en: 'Standalone toolchain', 'zh-cn': '纯工具链' },
  infoPinFallback: { en: ' preference fell back', 'zh-cn': '（偏好未满足，已回退）' },
  infoOpenSettings: { en: 'Open MRVC Settings', 'zh-cn': '打开 MRVC 设置' },
  infoProjectCat: { en: 'Active project', 'zh-cn': '当前工程' },
  infoSdiCat: { en: 'SDI Printf', 'zh-cn': 'SDI Printf' },
  infoSdiEnabled: {
    en: 'SDI print enabled',
    'zh-cn': 'SDI print 已使能',
  },
  infoSdiFailed: { en: 'Last enable attempt failed', 'zh-cn': '上次使能失败' },
  infoSdiUnknown: {
    en: 'Unknown — WCH-Link cannot be read back',
    'zh-cn': '未知——WCH-Link 不支持回读',
  },
  infoSdiNotRequested: {
    en: 'SDI print not enabled by this download',
    'zh-cn': '本次下载未使能 SDI print',
  },
  infoSdiTooltip: {
    en:
      'WCH-Link/CommunicationLib offers only the SDI set command (McuCompiler_SetSDIPrn), no getter. ' +
      'This row reflects only MRVC\'s own write in this session; it returns to Unknown after a window reload, or when the monitor starts and finds no WCH-Link port. ' +
      'Click to open the SDI PRINT monitor.',
    'zh-cn':
      'WCH-Link/CommunicationLib 只提供 SDI 写命令（McuCompiler_SetSDIPrn），没有读取接口。' +
      '此处只反映 MRVC 本次会话自己的写入；重载窗口后回到未知，打开监视器时若找不到 WCH-Link 串口也会重置为未知。点击打开 SDI PRINT 监视器。',
  },
  infoSdiTooltipNotRequested: {
    en:
      'This download did not request SDI Printf (the .template checkbox is off), so MRVC did not touch the link switch. ' +
      'The switch is sticky — the DLL never disables it on a plain download, so a Link enabled earlier may still be enabled. ' +
      'Only a link power-cycle or an external tool (WCH-LinkUtility) clears it.',
    'zh-cn':
      '本次下载未勾选 SDI Printf，MRVC 没有动 WCH-Link 的开关。' +
      '该开关是粘滞的——DLL 在普通下载时不会关闭它，所以之前使能过的 Link 可能仍处于使能状态；' +
      '只有 Link 重新上电或使用 WCH-LinkUtility 等外部工具才会清除。',
  },
  infoSdiOpenMonitor: { en: 'Open SDI PRINT Monitor', 'zh-cn': '打开 SDI PRINT 监视器' },
  infoPowerOffReset: { en: 'Power-Off Reset', 'zh-cn': '掉电复位' },
  infoPowerCat: { en: 'WCH-Link power rail', 'zh-cn': 'WCH-Link 电源轨' },
  infoPowerOutputCat: { en: 'Flash power output', 'zh-cn': 'Flash 电源输出' },
  infoPowerOutput3v3: { en: '3.3 V', 'zh-cn': '3.3 V' },
  infoPowerOutput5v: { en: '5 V', 'zh-cn': '5 V' },
  infoPowerOutputSwitch: { en: 'Switch Flash Power Output Rail', 'zh-cn': '切换 Flash 电源输出电压' },
  infoPowerOutputTooltip: {
    en:
      'The rail voltage the WCH-Link feeds the target with during a power-off-reset download (mrvc.flash.resetMode=powerOff) ' +
      'and the Power-Off Reset row below. Session state: every window opens at 3.3 V, only a manual switch (click this row) ' +
      'raises it to 5 V, and closing the window restores 3.3 V — the rail is never persisted. What this row shows is what ' +
      'the NEXT operation will use; while a download or power pass is running the switch is refused (that operation\'s ' +
      'voltage was fixed when it started). ' +
      'Only LinkE / DAPLink / LinkW can switch rails; the plain WCH-Link is blocked with a notice by the operations themselves.',
    'zh-cn':
      '掉电复位下载（mrvc.flash.resetMode=powerOff）与下方「掉电复位」行给目标重新上电时，WCH-Link 输出的电源轨电压。' +
      '会话级状态：每个窗口打开时都是 3.3 V，只有手动切换（点击本行）才会到 5 V，关闭窗口后恢复 3.3 V——不持久化。' +
      '本行显示的是**下一次**操作将使用的电压；下载/电源操作进行中切换会被拒绝（该操作的电压在其开始时已固定）。' +
      '仅 LinkE / DAPLink / LinkW 支持电源轨切换；普通版 WCH-Link 会被操作自身拦截并弹窗说明。',
  },
  powerRailPickTitle: { en: 'Flash power output rail', 'zh-cn': 'Flash 电源输出电压' },
  powerRailPickPlaceholder: {
    en: '3.3 V is the default of every window; 5 V lasts until the window closes.',
    'zh-cn': '每个窗口默认 3.3 V；5 V 只保留到窗口关闭。',
  },
  powerRailPick3v3: { en: '3.3 V', 'zh-cn': '3.3 V' },
  powerRailPick5v: { en: '5 V', 'zh-cn': '5 V' },
  powerRailCurrent: { en: 'current', 'zh-cn': '当前' },
  powerRailBusy: {
    en:
      'A download or power operation is running — its voltage was fixed when it started. Switch the rail after it finishes; the Info row shows what the NEXT operation will use.',
    'zh-cn':
      '下载或电源操作进行中——本次操作的电压在其开始时已固定。请等它结束后再切换电源轨；Info 行显示的是下一次操作将使用的电压。',
  },
  infoPowerTooltip: {
    en:
      'Click to power-cycle the target through the WCH-Link rail (OFF → delay → ON). ' +
      'Only LinkE / DAPLink / LinkW support rail switching; the plain WCH-Link is blocked with a notice.',
    'zh-cn':
      '点击经 WCH-Link 电源轨对目标断电→延时→上电。' +
      '仅 LinkE / DAPLink / LinkW 支持电源轨切换；普通版 WCH-Link 会弹窗说明。',
  },

  // SDI PRINT monitor
  sdiNoPort: {
    en: 'No WCH-Link serial port found. Connect the WCH-Link (its port is "WCH-Link SERIAL (COMx)") — a board-level CH343/CH340 USB-serial port is not the link.',
    'zh-cn': '未找到 WCH-Link 串口。请连接 WCH-Link（其串口显示为 "WCH-Link SERIAL (COMx)"）——板载 CH343/CH340 等 USB 串口不是 WCH-Link。',
  },
  sdiPickTitle: { en: 'Select the WCH-Link serial port', 'zh-cn': '选择 WCH-Link 串口' },
  sdiStopNone: { en: 'MRVC: the SDI PRINT monitor is not running.', 'zh-cn': 'MRVC：SDI PRINT 监视器未在运行。' },
  sdiOpenError: { en: 'serial port error: {0}', 'zh-cn': '串口错误：{0}' },
  sdiListError: { en: 'failed to list serial ports: {0}', 'zh-cn': '枚举串口失败：{0}' },
  sdiSerialMissing: {
    en: 'MRVC: the serialport module is missing from this installation.',
    'zh-cn': 'MRVC：本安装缺少 serialport 模块。',
  },
  sdiConnected: { en: 'connected — waiting for SDI printf output', 'zh-cn': '已连接——等待 SDI printf 输出' },
  sdiClosed: { en: 'serial port closed', 'zh-cn': '串口已关闭' },
  sdiPortBusyHint: {
    en: 'if another serial tool (or a previous monitor) holds this port, close it and start the monitor again.',
    'zh-cn': '若有其他串口工具（或上一个监视器）正占用该端口，请先关闭后再启动监视器。',
  },

  // build output
  noBuildRecord: {
    en: 'MRVC: no build output recorded for "{0}" yet — build the project first.',
    'zh-cn': 'MRVC：" {0} " 还没有构建输出记录——请先编译该工程。',
  },

  // intellisense
  intellisenseOk: { en: 'MRVC: IntelliSense configuration updated ({0} files from {1} projects).', 'zh-cn': 'MRVC：IntelliSense 配置已更新（来自 {1} 个工程的 {0} 个文件）。' },
  intellisenseFail: { en: 'MRVC: IntelliSense configuration failed — {0}', 'zh-cn': 'MRVC：IntelliSense 配置失败——{0}' },
  cpptoolsMissing: {
    en: 'MRVC: code navigation (Go to Definition) needs the "C/C++" extension (ms-vscode.cpptools) — install it from the Extensions view.',
    'zh-cn': 'MRVC：代码跳转需要 "C/C++" 扩展（ms-vscode.cpptools）——请在扩展面板安装。',
  },
  cpptoolsTooOld: {
    en: 'MRVC: the "C/C++" extension (ms-vscode.cpptools) is version {0} — code navigation needs 1.23.5 or later. Please update it.',
    'zh-cn': 'MRVC："C/C++" 扩展（ms-vscode.cpptools）当前版本 {0}——代码跳转需要 1.23.5 或更高版本，请更新。',
  },
  installCpptools: { en: 'Open "C/C++"', 'zh-cn': '打开 "C/C++"' },
  cpptoolsDontAsk: { en: "Don't ask again", 'zh-cn': '不再提示' },
  cpptoolsOpenFailed: {
    en: 'MRVC: could not open the extension page — install "ms-vscode.cpptools" (win-x64 VSIX) manually from the Extensions view.',
    'zh-cn': 'MRVC：无法打开扩展页面——请在扩展面板手动安装 "ms-vscode.cpptools"（win-x64 VSIX）。',
  },
  guidanceReset: { en: 'MRVC: install guidance prompt re-enabled.', 'zh-cn': 'MRVC：安装引导提示已重新启用。' },
  // build / batch
  solutionNoMembers: { en: 'MRVC: solution "{0}" has no loadable projects.', 'zh-cn': 'MRVC：解决方案" {0} "没有可加载的工程。' },
  batchRunning: { en: 'MRVC: another batch operation is already running.', 'zh-cn': 'MRVC：已有批量操作在执行中。' },
  batchCancelled: { en: 'MRVC: {0} cancelled — {1}/{2} OK, {3} failed.', 'zh-cn': 'MRVC：{0} 已取消——{1}/{2} 成功，{3} 失败。' },
  batchFinishedFailed: {
    en: 'MRVC: {0} finished — {1}/{2} OK, {3} failed ({4}). See Problems panel and "MRVC Build All" output.',
    'zh-cn': 'MRVC：{0} 已完成——{1}/{2} 成功，{3} 失败（{4}）。请查看问题面板和"MRVC Build All"输出。',
  },
  batchFinishedAll: { en: 'MRVC: {0} finished — all {1} projects OK ({2}s).', 'zh-cn': 'MRVC：{0} 已完成——全部 {1} 个工程成功（{2} 秒）。' },
  noProjectsLoaded: {
    en: 'No MRS project loaded. Use "MRVC: Open MRS Project" first.',
    'zh-cn': '尚未加载任何 MRS 工程。请先使用"MRVC: Open MRS Project"。',
  },
  flashAddressInvalid: {
    en: 'MRVC: download aborted for "{0}" — {1}',
    'zh-cn': 'MRVC：" {0} " 的下载已中止——{1}',
  },
  buildAlreadyRunning: {
    en: 'MRVC: "{0}" is already building — wait for it to finish or terminate the running task.',
    'zh-cn': 'MRVC：" {0} " 正在编译中——请等待完成，或结束正在运行的任务。',
  },
  buildBusySkip: {
    en: 'skipped — the project is building right now',
    'zh-cn': '已跳过——该工程正在编译中',
  },
  terminateBuild: { en: 'Terminate Build', 'zh-cn': '结束编译' },
  buildCancelled: {
    en: 'MRVC: build of "{0}" was cancelled.',
    'zh-cn': 'MRVC：已取消编译“{0}”。',
  },
  downloadCancelled: {
    en: 'MRVC: download of "{0}" was cancelled.',
    'zh-cn': 'MRVC：已取消下载“{0}”。',
  },
  downloadThrew: {
    en: 'MRVC: download did not run for "{0}" — {1}',
    'zh-cn': 'MRVC：" {0} " 的下载未执行——{1}',
  },
  downloadFailed: {
    en: 'MRVC: download failed for "{0}" (exit code {1}) — see the task output.',
    'zh-cn': 'MRVC：" {0} "下载失败（退出码 {1}）——请查看任务输出。',
  },

  // power-off reset (掉电复位) + transient link-open retry
  powerStageOff: {
    en: 'power-off',
    'zh-cn': '断电',
  },
  powerStageOn: {
    en: 'power-on',
    'zh-cn': '上电',
  },
  powerResetDone: {
    en: 'MRVC: power-off reset completed ({0}).',
    'zh-cn': 'MRVC：掉电复位完成（{0}）。',
  },
  powerResetFailed: {
    en: 'MRVC: power-off reset failed — the {0} pass exited with {1}.',
    'zh-cn': 'MRVC：掉电复位失败——{0} 阶段退出码 {1}。',
  },
  powerRetry: {
    en: 'MRVC: WCH-Link re-enumerating — retrying ({0}/{1})…',
    'zh-cn': 'MRVC：WCH-Link 重新枚举中，正在重试（{0}/{1}）…',
  },
  powerLinkUnsupported: {
    en: 'MRVC: {0} has no power-output control — the power-off reset needs WCH-LinkE / WCH-DAPLink / WCH-LinkW (per WCH\'s manuals the plain WCH-Link cannot switch its target rail).',
    'zh-cn': 'MRVC：{0} 不支持电源输出控制——掉电复位需要 WCH-LinkE / WCH-DAPLink / WCH-LinkW（官方手册：普通版 WCH-Link 无法开关目标供电）。',
  },
  sdiPrintfPassFailed: {
    en: 'MRVC: download of "{0}" succeeded, but the SDI Printf reset pass failed ({1}) — the monitor may stay empty.',
    'zh-cn': 'MRVC：" {0} " 下载成功，但 SDI Printf 复位使能失败（{1}）——监视器可能没有输出。',
  },
  sdiPrintfNoChipId: {
    en: 'MRVC: download of "{0}" succeeded, but the chip id is unknown — skipped the SDI Printf reset pass.',
    'zh-cn': 'MRVC：" {0} " 下载成功，但无法确定芯片 ID——已跳过 SDI Printf 复位使能。',
  },

  // project-configuration audit & repair
  auditClean: {
    en: 'MRVC: project configuration of "{0}" looks healthy — no issues found.',
    'zh-cn': 'MRVC：" {0} " 的工程配置检查通过，未发现问题。',
  },
  auditFound: {
    en: 'MRVC: {1} configuration issue(s) found in "{0}".',
    'zh-cn': 'MRVC：" {0} " 发现 {1} 项配置问题。',
  },
  auditRepairBtn: {
    en: 'Repair {0} item(s)',
    'zh-cn': '修复 {0} 项',
  },
  auditRepaired: {
    en: 'MRVC: repaired {0}. Pre-repair backups: {1}',
    'zh-cn': 'MRVC：已修复 {0}。修复前备份：{1}',
  },
  auditNotFixable: {
    en: '(report only — no automatic fix)',
    'zh-cn': '（仅报告，不自动修复）',
  },
  'auditF_enum-value-missing': {
    en: 'Enumerated option "{0}" has no value attribute — MRS\'s reader crashes on it (project unopenable). Fix: remove the option (inherits the default).',
    'zh-cn': 'enumerated 选项 " {0} " 缺少 value 属性——MRS 解析会崩溃（工程打不开）。修复：移除该选项（继承默认值）。',
  },
  'auditF_rvgcc-form': {
    en: 'rvGcc option value is in an unknown form: {0}',
    'zh-cn': 'rvGcc 选项的 value 形态无法识别：{0}',
  },
  'auditF_project-xml': {
    en: 'XML not parseable: {0}',
    'zh-cn': 'XML 无法解析：{0}',
  },
  'auditF_project-name': {
    en: '.project name "{0}" differs from the folder name.',
    'zh-cn': '.project 的 name " {0} " 与文件夹名不一致。',
  },
  'auditF_template-address': {
    en: '.template Address "{0}" is not 0x-formatted. Fix: clear it (download falls back to inference).',
    'zh-cn': '.template 的 Address " {0} " 不是 0x 格式。修复：清空（下载回退为自动推断）。',
  },
  'auditF_dangling-entry': {
    en: 'Dangling source entry: {0} — MRS skips it and the build proceeds (report only, not an error).',
    'zh-cn': '悬空的 source entry：{0}——MRS 同样跳过、构建照常进行（仅报告，不是错误）。',
  },
  buildFailedNoDownload: {
    en: 'MRVC: build failed for "{0}" (exit code {1}) — download skipped.',
    'zh-cn': 'MRVC：" {0} " 编译失败（退出码 {1}）——已跳过下载。',
  },

  // remove / restore (filteredResources)
  removedHidden: {
    en: 'MRVC: "{0}" removed from the project (restorable via Restore Removed Resources).',
    'zh-cn': 'MRVC：" {0} " 已从工程中移除（可通过"恢复已移除的资源"找回）。',
  },
  nothingRemoved: { en: 'MRVC: "{0}" has no removed resources.', 'zh-cn': 'MRVC：" {0} " 没有已移除的资源。' },
  restorePick: { en: 'Select removed resources of "{0}" to restore (multi-select)', 'zh-cn': '选择要恢复的" {0} "已移除资源（可多选）' },
  restoredCount: { en: 'MRVC: {0} resource(s) restored.', 'zh-cn': 'MRVC：已恢复 {0} 个资源。' },
  renameKeyRestore: { en: 'Rename "{0}"', 'zh-cn': '重命名" {0} "' },

  // file ops
  copied: { en: 'MRVC: copied "{0}" (use Paste on a folder)', 'zh-cn': 'MRVC：已复制" {0} "（在文件夹上使用粘贴）' },
  pasted: { en: 'MRVC: pasted {0}', 'zh-cn': 'MRVC：已粘贴 {0}' },
  pasteFailed: { en: 'MRVC: paste failed — {0}', 'zh-cn': 'MRVC：粘贴失败——{0}' },
  newFileIn: { en: 'New file in {0}', 'zh-cn': '在 {0} 中新建文件' },
  newFolderIn: { en: 'New folder in {0}', 'zh-cn': '在 {0} 中新建文件夹' },
  fileNameHint: { en: 'file name (e.g. main.c)', 'zh-cn': '文件名（如 main.c）' },
  folderName: { en: 'folder name', 'zh-cn': '文件夹名称' },
  invalidNameKey: { en: 'Invalid name', 'zh-cn': '名称无效' },
  deletedMsg: { en: 'MRVC: deleted {0}', 'zh-cn': 'MRVC：已删除 {0}' },
  newProjectName: { en: 'new project name', 'zh-cn': '新工程名称' },
  invalidProjectName: {
    en: "Invalid project name (no spaces, \\ / : * ? \" < > | & ; = $ ` ' \", pure-dot names, trailing dots, or reserved names like CON/AUX/NUL)",
    'zh-cn': "工程名称无效（不能含空格、特殊符号、结尾句点、纯句点或 CON/AUX/NUL 等保留名称）",
  },
  invalidRenameProjectName: {
    en: "Invalid project name (no spaces or \\ / : * ? \" < > | & ; = $ ` ')",
    'zh-cn': "工程名称无效（不能含空格或 \\ / : * ? \" < > | & ; = $ ` '）",
  },

  // analysis reports
  analysisNoBuildDir: {
    en: 'MRVC: no build directory yet — build with "mrvc.build.analysis" enabled first.',
    'zh-cn': 'MRVC：尚无构建目录——请先开启 "mrvc.build.analysis" 构建一次。',
  },
  analysisNoSu: {
    en: 'MRVC: no .su files found — enable "mrvc.build.analysis" and rebuild.',
    'zh-cn': 'MRVC：未发现 .su 文件——请开启 "mrvc.build.analysis" 并重新构建。',
  },
  analysisNoRecords: { en: 'MRVC: .su files found but no usable records.', 'zh-cn': 'MRVC：已找到 .su 文件，但没有可用记录。' },
  analysisNoDumps: {
    en: 'MRVC: no expand dumps found — enable "mrvc.build.analysis" and rebuild.',
    'zh-cn': 'MRVC：未发现调用图转储文件——请开启 "mrvc.build.analysis" 并重新构建。',
  },
  analysisNoCalls: { en: 'MRVC: expand dumps found but no call edges extracted.', 'zh-cn': 'MRVC：已找到调用图转储文件，但未能提取调用关系。' },

  // MRS Tools launchers
  mrsToolsNoInstallStart: {
    en: 'MRVC: cannot start {0} — MounRiver installation not found (set mrvc.mrs2InstallPath or mrvc.mrs3InstallPath).',
    'zh-cn': 'MRVC：无法启动 {0}——未找到 MounRiver 安装（请设置 mrvc.mrs2InstallPath 或 mrvc.mrs3InstallPath）。',
  },
  mrsToolsNotFound: {
    en: 'MRVC: {0} not found under the MounRiver installation ({1}).',
    'zh-cn': 'MRVC：在 MounRiver 安装目录下未找到 {0}（{1}）。',
  },
  mrsToolsStartFailed: { en: 'MRVC: failed to start {0} — {1}', 'zh-cn': 'MRVC：启动 {0} 失败——{1}' },

  // new project wizard
  newProjectScanning: { en: 'MRVC: scanning project templates…', 'zh-cn': 'MRVC：正在扫描工程模板…' },
  newProjectNamePrompt: {
    en: 'Project name (folder created inside the chosen location) — template: {0}',
    'zh-cn': '工程名称（将在所选位置创建文件夹）——模板：{0}',
  },
  newProjectCreated: {
    en: 'MRVC: project "{0}" created at "{1}" from {2} ({3} / {4}).',
    'zh-cn': 'MRVC：已从 {2}（{3} / {4}）在" {1} "创建工程" {0} "。',
  },
  openInNewWindow: { en: 'Open in New Window', 'zh-cn': '在新窗口打开' },
  // store / solution misc
  noProjectInFolder: {
    en: 'No .project found in the selected folder (not an MRS project?).',
    'zh-cn': '所选文件夹中没有 .project（不是 MRS 工程？）。',
  },
  wsFileWriteFailed: { en: 'MRVC: cannot write workspace file — {0}', 'zh-cn': 'MRVC：无法写入工作区文件——{0}' },
  openProjectFailed: { en: 'Failed to open MRS project: {0}', 'zh-cn': '打开 MRS 工程失败：{0}' },
  cprojectMissingSkipped: {
    en: '{0} is not a valid MRS project — missing {1}; skipped. A project opens through its 工程名.wvproj marker, and the companion files .project and .cproject must all be present.',
    'zh-cn': '{0} 不是合法的 MRS 工程——缺少 {1}，已跳过。工程以「工程名.wvproj」打开，附属文件 .project 与 .cproject 必须全部存在。',
  },
  openFolderFirst: {
    en: 'MRVC: open a workspace folder first — the solution is saved in it.',
    'zh-cn': 'MRVC：请先打开一个工作区文件夹——解决方案将保存在其中。',
  },
  solutionWriteFailed: { en: 'MRVC: writing solution failed — {0}', 'zh-cn': 'MRVC：写入解决方案失败——{0}' },
  solutionCreated: {
    en: 'MRVC: solution "{0}" created with {1} projects.',
    'zh-cn': 'MRVC：解决方案" {0} "已创建，共 {1} 个工程。',
  },
  switchTypeFailed: { en: 'MRVC: switching project type failed — {0}', 'zh-cn': 'MRVC：切换工程类型失败——{0}' },
  languageReload: {
    en: 'MRVC: the UI language setting changed — reload the window to apply it.',
    'zh-cn': 'MRVC：界面语言设置已更改——请重载窗口以生效。',
  },
  reloadWindow: { en: 'Reload Window', 'zh-cn': '重载窗口' },

  // properties / download settings pages
  downloadSettingsSaved: { en: 'MRVC: download settings saved ({0})', 'zh-cn': 'MRVC：下载设置已保存（{0}）' },
  downloadSettingsSaveFailed: { en: 'MRVC: failed to save download settings ({0})', 'zh-cn': 'MRVC：保存下载设置失败（{0}）' },
  // preprocessor consistency check (C / C++ / Assembler define lists) —
  // triggered by the properties page's Apply + project right-click (user decision)
  ppToolC: { en: 'C', 'zh-cn': 'C' },
  ppToolCpp: { en: 'C++', 'zh-cn': 'C++' },
  ppToolAsm: { en: 'Assembler', 'zh-cn': '汇编' },
  ppValueEmpty: { en: '(no value)', 'zh-cn': '（无值）' },
  ppCheckFailed: { en: 'MRVC: preprocessor check failed ({0})', 'zh-cn': 'MRVC：预处理宏一致性检测失败（{0}）' },
  ppFlowBusy: {
    en: 'A preprocessor unify flow is already open — finish it first.',
    'zh-cn': '预处理宏统一流程已在进行中，请先完成当前流程。',
  },
  ppAllConsistent: {
    en: '{0}: the C / C++ / Assembler preprocessor lists have no divergent macros.',
    'zh-cn': '{0}：C / C++ / 汇编三份预处理宏列表无同名不同值宏。',
  },
  ppPickValueTitle: { en: 'Unify macro {0} — pick the value to write everywhere', 'zh-cn': '统一宏 {0} —— 选择要统一写入的值' },
  ppPickValuePh: { en: 'Holders shown per value', 'zh-cn': '每个值旁标注当前使用的预处理器' },
  ppFixSkip: { en: 'Skip this macro', 'zh-cn': '跳过该宏' },
  ppPickToolsTitle: { en: 'Write {0} to which preprocessors?', 'zh-cn': '将 {0} 写入哪些预处理器？' },
  ppPickToolsPh: {
    en: 'Enter confirms — uncheck a list to skip it (absent macros are appended)',
    'zh-cn': '回车确认；取消勾选可跳过某份列表（缺失的列表会补齐该宏）',
  },
  ppUnified: {
    en: '{0} macro(s) unified in {1} — details in the MRVC Preprocessor output.',
    'zh-cn': '已在 {1} 中统一 {0} 个宏的值，详情见 MRVC Preprocessor 输出。',
  },
  ppNoChange: { en: 'Nothing was changed.', 'zh-cn': '未做任何修改。' },
  // compile single file (0.3.4, the MRS 编译单个文件 counterpart)
  compileFileTaskTitle: { en: 'MRVC: Compile Single File', 'zh-cn': 'MRVC：编译单个文件' },
  compileFileNotSource: {
    en: '{0}: not a compilable source file (.c/.cpp/.cc/.cxx/.s/.S).',
    'zh-cn': '{0}：不是可编译的源文件（.c/.cpp/.cc/.cxx/.s/.S）。',
  },
  compileFileOutside: { en: '{0} is outside any project scope.', 'zh-cn': '{0} 不在任何工程范围内。' },
  compileFileExcluded: {
    en: '{0} is excluded from the build — restore it first (Include From Build).',
    'zh-cn': '{0} 已被排除出编译，请先恢复（Include From Build）。',
  },
  compileFileBadName: {
    en: '{0}: the file name contains a quote character and cannot be passed to make safely.',
    'zh-cn': '{0}：文件名含引号字符，无法安全传给 make。',
  },
  progressCompileFile: { en: 'MRVC: compiling {0} ({1})', 'zh-cn': 'MRVC：正在编译 {0}（{1}）' },
  compileFileDone: { en: '{0} compiled.', 'zh-cn': '{0} 编译完成。' },
  compileFileFailed: { en: 'Compiling {0} failed (make exit {1}).', 'zh-cn': '编译 {0} 失败（make 退出码 {1}）。' },
  // first-run disclaimer (shown once per installation, on first activation)
  disclaimerTitle: {
    en: 'Unofficial, independent project — not developed or supported by WCH or MounRiver.',
    'zh-cn': '非官方独立项目——并非由 WCH 或 MounRiver 开发或提供支持。',
  },
  disclaimerDetail: {
    en: 'MRVC opens, configures and builds MounRiver (MRS) projects for WCH MCUs directly in VSCode; for development and debugging use.',
    'zh-cn': 'MRVC 在 VSCode 中直接打开、配置和构建面向 WCH MCU 的 MounRiver（MRS）工程，仅供开发与调试使用。',
  },
  disclaimerAck: { en: 'I understand', 'zh-cn': '我已知晓' },
  propertiesSaved: { en: 'MRVC: project properties saved ({0})', 'zh-cn': 'MRVC：工程属性已保存（{0}）' },
  propertiesSaveFailed: { en: 'MRVC: failed to save configuration ({0})', 'zh-cn': 'MRVC：保存配置失败（{0}）' },
  propertiesConfigChanged: {
    en: 'The active configuration changed after this page was rendered (switched from MRS or another tool). Applying now would write these edits into the NEW active configuration.',
    'zh-cn': '页面渲染后活动配置已被外部切换（MRS 或其他工具）——继续应用会把当前编辑写入新的活动配置。',
  },
  propertiesConfigChangedReload: { en: 'Reload the page (discard these edits)', 'zh-cn': '重新加载页面（放弃当前编辑）' },
  propertiesConfigChangedCancel: { en: 'Cancel', 'zh-cn': '取消' },
  propertiesConfigChangedShort: {
    en: 'the active configuration changed after this page was rendered — reload the Properties page and re-apply',
    'zh-cn': '页面渲染后活动配置已被外部切换——请重新打开属性页再应用',
  },
  configSwitched: { en: 'MRVC: active configuration switched to {0}', 'zh-cn': 'MRVC：活动配置已切换为 {0}' },
  configSwitchFailed: { en: 'MRVC: failed to switch configuration ({0})', 'zh-cn': 'MRVC：切换配置失败（{0}）' },
  cfgDuplicateNames: {
    en: 'Duplicate configuration name(s): "{0}".',
    'zh-cn': '存在同名编译配置：“{0}”。',
  },
  cfgDuplicateNamesHint: {
    en: 'Each configuration name is also its output directory, so these configurations share one folder — a rebuild regenerates its makefiles once per row and the last row wins (MRS behaves the same way). Rename one of them to give each its own output.',
    'zh-cn': '配置名同时就是输出目录名，因此这些配置共用一个目录——重建会逐行重新生成 makefile，最后一行生效（MRS 行为相同）。重命名其中一项即可让各自拥有独立输出。',
  },
  cfgDuplicateBuildNotice: {
    en: 'MRVC: "{1}" has configuration name(s) used more than once: "{0}" — those configurations share ONE output directory, so each rebuild overwrites it once per row (last row wins, same as MRS). Rename one to separate the outputs.',
    'zh-cn': 'MRVC：“{1}”存在重复使用的配置名：“{0}”——这些配置共用一个输出目录，每次重建会逐行覆盖（最后一行生效，MRS 行为相同）。重命名其中一项即可分开输出。',
  },
  configAdded: { en: 'MRVC: configuration {0} added', 'zh-cn': 'MRVC：已添加配置 {0}' },
  configRenamed: { en: 'MRVC: configuration renamed to {0}', 'zh-cn': 'MRVC：配置已重命名为 {0}' },
  configDeleted: { en: 'MRVC: configuration {0} deleted', 'zh-cn': 'MRVC：已删除配置 {0}' },
  propertiesXmlInvalid: {
    en: 'MRVC: the .cproject XML is damaged ({0}) — nothing was written. Run "Audit And Repair Project Configuration" first.',
    'zh-cn': 'MRVC：.cproject XML 结构已损坏（{0}），未写入任何内容。请先运行「检测并修复工程配置」。',
  },
  propertiesPathMalformed: {
    en: 'MRVC: malformed path entries — nothing was written:\n{0}',
    'zh-cn': 'MRVC：以下路径格式有误，未写入任何内容：\n{0}',
  },
  propertiesPathUnknown: {
    en: '{0} new path entr(y/ies) use an unknown macro — a typo silently breaks the build:',
    'zh-cn': '有 {0} 条新路径使用了未知宏（拼写错误会让构建静默失败）：',
  },
  propertiesPathMissing: {
    en: '{0} new path entr(y/ies) point to a file or folder that does not exist right now (build artifacts may appear after a build):',
    'zh-cn': '有 {0} 条新路径指向的文件/目录当前不存在（构建产物路径可能在编译后才出现）：',
  },
  propertiesPathContinue: { en: 'Continue', 'zh-cn': '仍然保存' },
  propertiesPathBack: { en: 'Go back', 'zh-cn': '返回修改' },

  // linked folders
  linkedCpUpdateFailed: {
    en: 'MRVC: linked folder added to .project, but .cproject update failed: {0}',
    'zh-cn': 'MRVC：链接文件夹已写入 .project，但 .cproject 更新失败：{0}',
  },
  linkedRemoved: { en: 'MRVC: linked folder "{0}" removed', 'zh-cn': 'MRVC：链接文件夹" {0} "已移除' },

  // file ops leftovers
  clipboardEmpty: {
    en: 'MRVC: clipboard is empty — use "Copy" on a file or folder first.',
    'zh-cn': 'MRVC：剪贴板为空——请先对文件或文件夹使用"复制"。',
  },
  pasteIntoSelf: { en: 'MRVC: cannot paste a folder into itself.', 'zh-cn': 'MRVC：无法将文件夹粘贴到其自身内部。' },
  nodeNotInProject: { en: 'MRVC: node is not attached to a project.', 'zh-cn': 'MRVC：该节点未挂接到任何工程。' },
  removeOrDeletePrompt: { en: 'Remove or delete "{0}"?', 'zh-cn': '移除还是删除" {0} "？' },
  removeOrDeleteDirDetail: {
    en: 'Remove hides it from the project (files stay on disk, restorable). Delete removes the files from disk.',
    'zh-cn': '移除会将其从工程中隐藏（文件保留在磁盘上，可恢复）；删除会从磁盘上移除这些文件。',
  },
  removeOrDeleteFileDetail: {
    en: 'Remove hides it from the project (the file stays on disk, restorable). Delete removes the file from disk.',
    'zh-cn': '移除会将其从工程中隐藏（文件保留在磁盘上，可恢复）；删除会从磁盘上移除该文件。',
  },
  removeOrDeleteOutsideHint: {
    en: 'Note: this item lives OUTSIDE the project folder (linked-folder target) — Delete removes the real files on disk.',
    'zh-cn': '注意：该项位于工程文件夹之外（链接文件夹目标）——删除将真实移除磁盘上的文件。',
  },
  overwriteConfirm: { en: '"{0}" already exists. Overwrite?', 'zh-cn': '" {0} "已存在。是否覆盖？' },

  // rename project
  renameProjectTitle: { en: 'Rename project "{0}"', 'zh-cn': '重命名工程" {0} "' },
  renameFailed: { en: 'MRVC: rename failed — {0}', 'zh-cn': 'MRVC：重命名失败——{0}' },
  projectRenamed: { en: 'MRVC: project "{0}" renamed to "{1}".', 'zh-cn': 'MRVC：工程" {0} "已重命名为" {1} "。' },
  folderNameInvalid: { en: 'MRVC: the folder name "{0}" contains characters not allowed in a project name.', 'zh-cn': 'MRVC：文件夹名称" {0} "包含工程名不允许的字符。' },
  syncFailed: { en: 'MRVC: sync failed — {0}', 'zh-cn': 'MRVC：同步失败——{0}' },
  syncDone: { en: 'MRVC: project name synced to folder name ("{0}").', 'zh-cn': 'MRVC：工程名已同步为文件夹名（" {0} "）。' },

  // exclude / include
  excludeApplies: {
    en: 'MRVC: Exclude From Build applies to source files and folders in a project.',
    'zh-cn': 'MRVC：Exclude From Build 仅适用于工程内的源文件和文件夹。',
  },
  includeApplies: {
    en: 'MRVC: Include From Build applies to excluded files and folders.',
    'zh-cn': 'MRVC：Include From Build 仅适用于已排除的文件和文件夹。',
  },
  alreadyExcluded: { en: 'MRVC: "{0}" is already excluded from build.', 'zh-cn': 'MRVC：" {0} " 已从编译中排除。' },
  excludeFailed: { en: 'MRVC: exclude failed — {0}', 'zh-cn': 'MRVC：排除失败——{0}' },
  notExcluded: { en: 'MRVC: "{0}" is not excluded from build.', 'zh-cn': 'MRVC：" {0} " 不在编译排除清单中。' },
  includeFailed: { en: 'MRVC: include failed — {0}', 'zh-cn': 'MRVC：恢复编译失败——{0}' },

  // sync page
  syncingSettings: { en: 'MRVC: syncing {0} setting(s)', 'zh-cn': 'MRVC：正在同步 {0} 项设置' },
  syncBusy: {
    en: 'MRVC: a Sync Setting batch is already running — wait for it to finish',
    'zh-cn': 'MRVC：已有一轮 Sync Setting 正在执行，请等它结束后再操作',
  },

  // macro batch page
  macroBatchHint: {
    en: '{0} project(s) loaded — type the macros to set below; the stats show what every project currently defines',
    'zh-cn': '已加载 {0} 个工程——在下方输入要设置的宏；统计信息展示各工程当前的宏定义情况',
  },
  macroBatchRules: {
    en: 'One macro per line (NAME=VALUE or bare NAME). Only macros WRITTEN here are touched: same-name entries are updated in place, everything a project already has that is not listed stays untouched — nothing is deleted.',
    'zh-cn': '每行一条宏（NAME=VALUE 或裸 NAME）。只会修改此处写出的宏：同名宏原位更新，工程中已有但此处未列出的宏保持原样——不会删除任何宏。',
  },
  macroBatchStats: {
    en: '{0} macro name(s), {1} with differing values across projects',
    'zh-cn': '{0} 个宏名，{1} 个跨工程取值不一致',
  },
  macroBatchCppOnly: { en: '(C++ projects only)', 'zh-cn': '（仅 C++ 工程）' },
  macroBatchAddMissing: {
    en: 'Add these macros to projects that do not define them yet',
    'zh-cn': '为尚未定义这些宏的工程新增',
  },
  macroBatchSkipReview: {
    en: 'Skip the per-project review and apply directly',
    'zh-cn': '跳过逐工程确认，直接应用',
  },
  macroBatchNothingSelected: {
    en: 'Nothing selected — tick the checkbox of the panes to apply.',
    'zh-cn': '未选择任何栏——请勾选要应用的编译器栏。',
  },
  macroBatchApply: { en: 'Apply to Selected Projects', 'zh-cn': '应用到勾选的工程' },
  macroBatchProgress: { en: 'MRVC: applying macros to {0} project(s)', 'zh-cn': 'MRVC：正在将宏应用到 {0} 个工程' },
  macroBatchSummaryHead: { en: 'Macro definitions by project', 'zh-cn': '按工程的宏定义汇总' },
  macroBatchEditorHead: { en: 'Target macros', 'zh-cn': '目标宏定义' },
  macroBatchDivLegend: {
    en: 'highlighted rows differ in value across projects',
    'zh-cn': '高亮行 = 该宏跨工程取值不一致',
  },
  macroBatchFilterMacro: { en: 'Filter by macro name…', 'zh-cn': '按宏名过滤…' },
  macroBatchNoMacros: { en: '(no macros defined)', 'zh-cn': '（无宏定义）' },
  macroBatchCount: { en: '{0} macro(s)', 'zh-cn': '{0} 条宏' },
  macroBatchTargets: { en: 'Target projects', 'zh-cn': '目标工程' },
  macroBatchSelectAll: { en: 'Select all', 'zh-cn': '全选' },
  macroBatchSelectNone: { en: 'Select none', 'zh-cn': '全不选' },
  macroBatchFilterProject: { en: 'Filter projects…', 'zh-cn': '过滤工程…' },
  macroBatchNoTargets: {
    en: 'No target project selected — tick at least one project.',
    'zh-cn': '未选择目标工程——请至少勾选一个工程。',
  },
  macroBatchUndo: { en: 'Undo last apply', 'zh-cn': '撤销上次应用' },
  macroBatchUndoConfirm: {
    en: 'Restore {0} project(s) to their pre-apply macro definitions?',
    'zh-cn': '将 {0} 个工程恢复到上次应用前的宏定义？',
  },
  macroBatchNoUndo: {
    en: 'MRVC: nothing to undo — no batch macro apply has been made in this window.',
    'zh-cn': 'MRVC：没有可撤销的操作——本窗口尚未执行过批量宏应用。',
  },
  macroBatchBusy: {
    en: 'MRVC: a batch macro operation is already running — wait for it to finish.',
    'zh-cn': 'MRVC：已有批量宏操作正在进行——请等待其完成。',
  },
  // per-project review (QuickPick before writing)
  macroBatchReviewTitle: {
    en: '"{0}" — review macro changes ({1}/{2})',
    'zh-cn': '“ {0} ”——确认宏修改（{1}/{2}）',
  },
  macroBatchReviewHint: {
    en: 'Compare macros before/after, then choose. Esc cancels ALL remaining projects.',
    'zh-cn': '对比修改前后的宏定义后选择。Esc 取消其余全部工程。',
  },
  macroBatchBefore: { en: 'Before', 'zh-cn': '修改前' },
  macroBatchAfter: { en: 'After', 'zh-cn': '修改后' },
  macroBatchEmpty: { en: '(empty)', 'zh-cn': '（空）' },
  macroBatchCppSkipRow: { en: 'C++ pane — skipped (C project)', 'zh-cn': 'C++ 栏——C 工程跳过' },
  macroBatchKeepHint: { en: 'macros not listed in the editor stay untouched', 'zh-cn': '编辑区未提及的宏保持不变' },
  macroBatchActionsSep: { en: 'Actions', 'zh-cn': '操作' },
  macroBatchActApply: { en: 'Apply this project', 'zh-cn': '应用此工程' },
  macroBatchActSkip: { en: 'Skip this project', 'zh-cn': '跳过此工程' },
  macroBatchActApplyRest: { en: 'Apply this and ALL remaining', 'zh-cn': '应用此工程，其余全部应用' },
  macroBatchActSkipRest: { en: 'Skip this and ALL remaining', 'zh-cn': '跳过此工程，其余全部跳过' },

  // batch toolchain (solution menu) + file flags
  toolchainPick: { en: 'Select the toolchain for ALL projects (RISC-V only)', 'zh-cn': '选择全部工程（仅 RISC-V）使用的工具链' },
  toolchainConfirm: {
    en: 'Set the toolchain of {0} project(s) to {1}? Takes effect on the next build.',
    'zh-cn': '将 {0} 个工程的工具链设置为 {1}？下次编译时生效。',
  },
  toolchainGo: { en: 'Modify', 'zh-cn': '修改' },
  flagPickColor: { en: 'Select a flag color', 'zh-cn': '选择标旗颜色' },
  flagApplied: { en: 'MRVC: "{0}" flagged ({1})', 'zh-cn': 'MRVC：已标旗“{0}”（{1}）' },
  flagNotInProject: {
    en: 'MRVC: this file does not belong to a loaded project.',
    'zh-cn': 'MRVC：该文件不属于任何已加载的工程。',
  },

  // "Export AI MCP Server" (Project Explorer ... menu, 0.3.7)
  mcpExportTitle: { en: 'Export the MRVC MCP server — choose a folder', 'zh-cn': '导出 MRVC MCP 服务器——选择位置' },
  mcpExportHere: { en: 'Export here', 'zh-cn': '导出到此处' },
  mcpExportNoServer: {
    en: 'MRVC: this installation has no MCP server bundle (mcp/mcp-server.js).',
    'zh-cn': 'MRVC：本安装缺少 MCP 服务器文件（mcp/mcp-server.js）。',
  },
  mcpExportNoManifest: { en: 'MRVC: the extension package.json is missing or unreadable.', 'zh-cn': 'MRVC：扩展的 package.json 缺失或无法读取。' },
  mcpExportInsideExt: {
    en: 'MRVC: choose a folder outside the extension installation directory.',
    'zh-cn': 'MRVC：请选择扩展安装目录以外的位置。',
  },
  mcpExportForeign: {
    en: '"{0}" already exists and was not created by MRVC. Write the MCP server into it anyway?',
    'zh-cn': '“{0}”已存在且不是 MRVC 导出的目录。仍要写入 MCP 服务器吗？',
  },
  mcpExportFailed: { en: 'MRVC: MCP server export failed: {0}', 'zh-cn': 'MRVC：MCP 服务器导出失败：{0}' },
  mcpExported: {
    en: 'MRVC: MCP server exported to {0}. Point your MCP client at this file — the path survives MRVC upgrades.',
    'zh-cn': 'MRVC：MCP 服务器已导出到 {0}。将 MCP 客户端指向该文件——MRVC 升级后此路径仍然有效。',
  },
  mcpExportUpdated: {
    en: 'MRVC: MCP server at {0} updated to {1} ({2} file(s) rewritten).',
    'zh-cn': 'MRVC：{0} 处的 MCP 服务器已更新到 {1}（重写 {2} 个文件）。',
  },
  mcpExportUpgrade: {
    en: 'MRVC: MCP server at {0} updated {1} → {2} ({3} file(s) rewritten).',
    'zh-cn': 'MRVC：{0} 处的 MCP 服务器已从 {1} 更新到 {2}（重写 {3} 个文件）。',
  },
  mcpExportDowngrade: {
    en: 'The exported MCP server at {0} is version {1} — NEWER than this extension ({2}). Overwrite it with {2}?',
    'zh-cn': '{0} 处导出的 MCP 服务器是 {1} 版本——比当前扩展（{2}）更新。仍要覆盖为 {2} 吗？',
  },
  mcpExportSame: { en: 'MRVC: the MCP server at {0} already is version {1}.', 'zh-cn': 'MRVC：{0} 处的 MCP 服务器已是 {1} 版本。' },
  mcpExportCopyConfig: { en: 'Copy client config', 'zh-cn': '复制客户端配置' },
  mcpExportConfigCopied: {
    en: 'MRVC: MCP client config (command + args) copied to the clipboard.',
    'zh-cn': 'MRVC：MCP 客户端配置（command + args）已复制到剪贴板。',
  },
  macroConflictTitle: {
    en: '{0} macro(s) are defined with different values across panes — apply anyway?',
    'zh-cn': '有 {0} 个宏在不同栏中取值不一致——仍要继续应用吗？',
  },
  macroConflictApply: { en: 'Apply anyway', 'zh-cn': '仍然应用' },
  macroConflictBack: { en: 'Go back', 'zh-cn': '返回修改' },
  powerCancelRestored: {
    en: 'MRVC: download cancelled after power-off — target power for "{0}" has been restored.',
    'zh-cn': 'MRVC：下载在断电后已取消——已为“{0}”恢复目标供电。',
  },
  powerCancelStillOff: {
    en: 'MRVC: download cancelled after power-off and restoring power for "{0}" failed — target may remain unpowered.',
    'zh-cn': 'MRVC：下载在断电后取消且恢复“{0}”供电失败——目标板可能仍处于断电状态。',
  },
  powerRestoreAfterAbort: {
    en: 'MRVC: {0} after power-off — target power for "{1}" has been restored.',
    'zh-cn': 'MRVC：断电后{0}——已为“{1}”恢复目标供电。',
  },
  powerRestoreAfterAbortFailed: {
    en: 'MRVC: {0} after power-off and restoring power for "{1}" failed — target may remain unpowered.',
    'zh-cn': 'MRVC：断电后{0}且恢复“{1}”供电失败——目标板可能仍处于断电状态。',
  },
  linkOpBusy: {
    en: 'Another WCH-Link operation is already in progress. Please wait.',
    'zh-cn': '已有另一项 WCH-Link 硬件操作正在进行，请稍候。',
  },
  linkOpBusyBy: {
    en: 'Another WCH-Link operation is already in progress ({0}). Please wait.',
    'zh-cn': '已有另一项 WCH-Link 硬件操作正在进行（{0}），请稍候。',
  },
  linkLockError: {
    en: 'Cannot acquire WCH-Link lock ({0}): {1}. Check or remove the lock file (or set MRVC_LINK_LOCK_PATH) and retry.',
    'zh-cn': '无法获取 WCH-Link 锁（{0}）：{1}。请检查或删除锁文件（或设置 MRVC_LINK_LOCK_PATH）后重试。',
  },
  mcpExportLegacySkills: {
    en: 'MRVC: upgraded from an older export without skill tracking — pre-existing files in mrvc-skills/ were kept untouched ({0}). Remove unused old files manually if needed.',
    'zh-cn': 'MRVC：已从旧版导出升级（原导出未记录技能清单），mrvc-skills/ 中原有文件已保留未删（{0}），如不再需要请手动清理。',
  },
  solutionLoadFailed: {
    en: 'MRVC: failed to load solution "{0}" ({1}). Falling back to folder mode.',
    'zh-cn': 'MRVC：加载解决方案“{0}”失败（{1}），已回退为普通文件夹模式。',
  },
  // multi-WCH-Link (0.4.1)
  infoWchLinkCat: { en: 'WCH-Link', 'zh-cn': 'WCH-Link' },
  infoWchLinkAuto: { en: 'Auto (unbound)', 'zh-cn': '自动（未绑定）' },
  infoWchLinkRequiresMrs: { en: 'Requires MounRiver IDE', 'zh-cn': '需安装 MounRiver IDE' },
  infoWchLinkSelect: { en: 'Select WCH-Link Debugger', 'zh-cn': '选择 WCH-Link 调试器' },
  infoWchLinkTooltip: {
    en: 'Target WCH-Link bound to the active project (click to switch or clear). Stored locally in .vscode/mrvc/wchlink-target.json.',
    'zh-cn': '当前活动工程绑定的目标 WCH-Link（点击切换或清除）。本地保存在 .vscode/mrvc/wchlink-target.json（不入库）。',
  },
  infoWchLinkTooltipRequiresMrs: {
    en: 'mrvc.wchlink.multiDevice is enabled, but multi-WCH-Link mode requires a full MounRiver Studio IDE installation (not standalone toolchain). Currently using default single-link behavior.',
    'zh-cn': '已开启 mrvc.wchlink.multiDevice，但多 WCH-Link 模式必须安装完整 MounRiver Studio IDE（纯工具链包不生效）。当前仍按默认单设备方式运行。',
  },
  wchLinkMultiRequiresMrs: {
    en: 'MRVC: Multi-WCH-Link support requires a full MounRiver Studio IDE installation (MRS2/MRS3). Standalone toolchain packages are not supported for multi-link mode.',
    'zh-cn': 'MRVC：启用多 WCH-Link 支持必须安装完整的 MounRiver Studio IDE（MRS2/MRS3），纯工具链包不生效。',
  },
  wchLinkScanning: { en: 'MRVC: scanning connected WCH-Link debuggers…', 'zh-cn': 'MRVC：正在枚举已连接的 WCH-Link 调试器…' },
  wchLinkEnumFailed: { en: 'MRVC: failed to enumerate WCH-Link devices — {0}', 'zh-cn': 'MRVC：枚举 WCH-Link 设备失败——{0}' },
  wchLinkNoneFound: { en: 'MRVC: no WCH-Link debugger found. Check the USB connection and retry.', 'zh-cn': 'MRVC：未检测到已连接的 WCH-Link 调试器，请检查 USB 连接后重试。' },
  wchLinkDapOnlyFound: {
    en: 'MRVC: no RV-mode WCH-Link found, but {0} probes are connected in DAP mode ({1}). Disconnect the others so only the target DAP probe remains to switch to RV mode (1a86:8010), or switch in MounRiver Studio.',
    'zh-cn': 'MRVC：未检测到 RV 模式的 WCH-Link，但检测到 {0} 台处于 DAP 模式的探针（{1}）。为避免切错设备，请仅保留目标 DAP 探针后再切换为 RV 模式（1a86:8010），或在 MounRiver Studio 中切换。',
  },
  wchLinkDapOnlyWithBinding: {
    en: 'MRVC: no RV-mode WCH-Link connected (project is bound to {0}), but {1} probes are connected in DAP mode ({2}). Disconnect the others so only the target DAP probe remains to switch to RV mode, or switch in MounRiver Studio.',
    'zh-cn': 'MRVC：当前未检测到 RV 模式的 WCH-Link（本工程已绑定到 {0}），但检测到 {1} 台处于 DAP 模式的探针（{2}）。为避免切错设备，请仅保留目标 DAP 探针后再切换为 RV 模式，或在 MounRiver Studio 中切换。',
  },
  wchLinkDapSinglePrompt: {
    en: 'MRVC: the only connected WCH-Link ({0}) is in DAP mode (1a86:8012) and cannot flash RISC-V firmware. Switch it to RV mode (1a86:8010)?',
    'zh-cn': 'MRVC：当前仅检测到 1 台 WCH-Link（{0}）且处于 DAP 模式（1a86:8012），无法下载 RISC-V 固件。是否切换为 RV 模式（1a86:8010）？',
  },
  wchLinkDapSinglePromptWithBinding: {
    en: 'MRVC: the only connected WCH-Link ({0}) is in DAP mode (1a86:8012) (project is bound to {1}). Switch it to RV mode (1a86:8010)?',
    'zh-cn': 'MRVC：当前仅检测到 1 台 WCH-Link（{0}）且处于 DAP 模式（1a86:8012）（本工程已绑定到 {1}）。是否切换为 RV 模式（1a86:8010）？',
  },
  wchLinkDapSingleNoCommLib: {
    en: 'MRVC: the only connected WCH-Link ({0}) is in DAP mode (1a86:8012) and cannot flash RISC-V firmware. WCH CommunicationLib is missing from the current MRS installation, so automatic switching is unavailable — switch it to RV mode (1a86:8010) in MounRiver Studio or verify the MRS installation.',
    'zh-cn': 'MRVC：当前仅检测到 1 台 WCH-Link（{0}）且处于 DAP 模式（1a86:8012），无法下载 RISC-V 固件。当前 MRS 安装缺少 CommunicationLib，无法自动切换——请在 MounRiver Studio 中切回 RV 模式（1a86:8010）或检查安装完整性。',
  },
  wchLinkDapSingleNoCommLibWithBinding: {
    en: 'MRVC: the only connected WCH-Link ({0}) is in DAP mode (1a86:8012) (project is bound to {1}). WCH CommunicationLib is missing from the current MRS installation, so automatic switching is unavailable — switch it to RV mode (1a86:8010) in MounRiver Studio.',
    'zh-cn': 'MRVC：当前仅检测到 1 台 WCH-Link（{0}）且处于 DAP 模式（1a86:8012）（本工程已绑定到 {1}）。当前 MRS 安装缺少 CommunicationLib，无法自动切换——请在 MounRiver Studio 中切回 RV 模式（1a86:8010）。',
  },
  wchLinkDapItemNotUsable: {
    en: 'MRVC: WCH-Link "{0}" is in DAP mode (1a86:8012) and cannot flash RISC-V firmware. Switch it to RV mode (1a86:8010)?',
    'zh-cn': 'MRVC：WCH-Link “{0}” 当前处于 DAP 模式（1a86:8012），无法下载 RISC-V 固件。是否切换为 RV 模式（1a86:8010）？',
  },
  wchLinkDapItemNoCommLib: {
    en: 'MRVC: WCH-Link "{0}" is in DAP mode (1a86:8012) and cannot flash RISC-V firmware. WCH CommunicationLib is missing from the current MRS installation, so automatic switching is unavailable — switch it to RV mode (1a86:8010) in MounRiver Studio.',
    'zh-cn': 'MRVC：WCH-Link “{0}” 当前处于 DAP 模式（1a86:8012），无法下载 RISC-V 固件。当前 MRS 安装缺少 CommunicationLib，无法自动切换——请在 MounRiver Studio 中切回 RV 模式（1a86:8010）。',
  },
  wchLinkDapItemMultiRefused: {
    en: 'MRVC: WCH-Link "{0}" is in DAP mode (1a86:8012) and cannot flash RISC-V firmware. {1} DAP-mode probes are connected ({2}); disconnect the others so only the target DAP probe remains before switching to RV mode (or switch in MounRiver Studio).',
    'zh-cn': 'MRVC：WCH-Link “{0}” 当前处于 DAP 模式（1a86:8012），无法下载 RISC-V 固件。当前同时连接了 {1} 台 DAP 模式探针（{2}），为避免切错设备，请仅保留目标 DAP 探针后再切换为 RV 模式（或在 MounRiver Studio 中切换）。',
  },
  wchLinkDapSwitchToRv: {
    en: 'Switch to RV Mode',
    'zh-cn': '切换为 RV 模式',
  },
  wchLinkDapSwitching: {
    en: 'MRVC: switching WCH-Link from DAP mode to RV mode…',
    'zh-cn': 'MRVC：正在将 WCH-Link 从 DAP 模式切换为 RV 模式…',
  },
  wchLinkDapSwitchDone: {
    en: 'MRVC: switched {0} to RV mode (1a86:8010).',
    'zh-cn': 'MRVC：已将 {0} 切换为 RV 模式（1a86:8010）。',
  },
  wchLinkDapSwitchDoneReenumPending: {
    en: 'MRVC: switch-to-RV command succeeded for {0}, but the RV probe has not re-enumerated yet — wait a moment or replug USB and retry.',
    'zh-cn': 'MRVC：已向 {0} 发送切回 RV 模式指令，但系统尚未完成重枚举——请稍候或重新插拔 USB 后重试。',
  },
  wchLinkDapSwitchFailed: {
    en: 'MRVC: failed to switch WCH-Link to RV mode — {0}',
    'zh-cn': 'MRVC：将 WCH-Link 切换为 RV 模式失败——{0}',
  },
  wchLinkDapSwitchCh549Unsupported: {
    en: 'MRVC: legacy CH549 WCH-Link does not support command-based mode switching — reflash RV firmware in MounRiver Studio.',
    'zh-cn': 'MRVC：旧版 CH549 WCH-Link 不支持指令切换模式，请在 MounRiver Studio 中刷写 RV 固件。',
  },
  wchLinkDapSkippedNote: {
    en: 'Skipped {0} WCH-Link probe(s) in DAP mode ({1}) — switch to RV mode to include them.',
    'zh-cn': '已跳过 {0} 台处于 DAP 模式的 WCH-Link（{1}）——切换为 RV 模式后即可参与下载。',
  },
  wchLinkDapItemDesc: {
    en: 'DAP mode — switch to RV mode first',
    'zh-cn': 'DAP 模式——请先切换为 RV 模式',
  },
  wchLinkNoneFoundWithBinding: {
    en: 'MRVC: no WCH-Link connected (project is currently bound to {0}).',
    'zh-cn': 'MRVC：当前未检测到已连接的 WCH-Link（本工程已绑定到 {0}）。',
  },
  wchLinkBoundMissing: {
    en: 'MRVC: project "{0}" is bound to WCH-Link "{1}", which is not connected. Refusing to fall back to another debugger.',
    'zh-cn': 'MRVC：工程“{0}”绑定的 WCH-Link“{1}”当前未连接，已拒绝静默回退到其他调试器。',
  },
  wchLinkAmbiguous: {
    en: 'MRVC: {0} WCH-Link debuggers are connected and no target device is bound. Select a WCH-Link first.',
    'zh-cn': 'MRVC：检测到 {0} 台 WCH-Link 且尚未绑定目标设备，请先选择要使用的 WCH-Link。',
  },
  wchLinkPosixNoSerial: {
    en: 'MRVC: "{0}" has no unique USB serial number — OpenOCD on Linux/macOS requires a unique USB serial to distinguish multiple WCH-Links.',
    'zh-cn': 'MRVC：“{0}”没有唯一 USB 序列号——Linux/macOS 上 OpenOCD 需要唯一 USB 序列号才能区分多台 WCH-Link。',
  },
  wchLinkPickTitle: { en: 'Select WCH-Link for "{0}"', 'zh-cn': '为工程“{0}”选择 WCH-Link' },
  wchLinkPickPlaceholder: {
    en: 'Pick a connected WCH-Link (saved locally for this project when it has a stable USB ID)',
    'zh-cn': '选择一台已连接的 WCH-Link（具有稳定 USB 标识时将自动保存到工程配置）',
  },
  wchLinkPickPlaceholderRebind: {
    en: 'Previously bound WCH-Link ({0}) is not connected — pick a connected WCH-Link (updates project binding when it has a stable USB ID)',
    'zh-cn': '原配置的 WCH-Link（{0}）当前未连接——请选择一台已连接的 WCH-Link（具有稳定 USB 标识时将自动更新工程绑定配置）',
  },
  wchLinkCurrent: { en: '(bound)', 'zh-cn': '（当前绑定）' },
  wchLinkClearBinding: { en: 'Clear Project Binding (Auto)', 'zh-cn': '清除工程绑定（恢复自动）' },
  wchLinkClearBindingDesc: { en: 'Remove .vscode/mrvc/wchlink-target.json', 'zh-cn': '删除 .vscode/mrvc/wchlink-target.json' },
  wchLinkBindingCleared: { en: 'MRVC: cleared WCH-Link binding for "{0}".', 'zh-cn': 'MRVC：已清除工程“{0}”的 WCH-Link 绑定。' },
  wchLinkBindingSaveFailed: { en: 'MRVC: failed to save WCH-Link binding for "{0}".', 'zh-cn': 'MRVC：保存工程“{0}”的 WCH-Link 绑定失败。' },
  wchLinkBoundDone: { en: 'MRVC: bound "{0}" to {1}.', 'zh-cn': 'MRVC：已将工程“{0}”绑定到 {1}。' },
  wchLinkBindNoStableId: {
    en: 'MRVC: {1} has no stable identity (no USB serial number and no resolvable USB port), so "{0}" uses it for this session only — the selection is not saved; pick the device again next time.',
    'zh-cn': 'MRVC：{1} 没有稳定标识（无 USB 序列号，也无法解析 USB 端口位置），工程“{0}”仅在本次会话使用它，选择不会保存；下次需要重新选择。',
  },
  wchLinkNativeFlashNoChipId: {
    en: 'MRVC: flashing "{0}" on WCH-Link #{1} requires a resolvable chip ID from the project .template and MounRiver SDK (Windows OpenOCD only supports index 0). Configure Target MCU in Project Properties or move the target link to index 0.',
    'zh-cn': 'MRVC：向第 #{1} 号 WCH-Link 烧录工程“{0}”需要从 .template 与 MounRiver SDK 解析出芯片 ID（Windows OpenOCD 仅支持 0 号索引）。请在工程属性中配置目标芯片，或仅连接目标调试器。',
  },
  wchLinkNativeFlashNoChipIdDiag: {
    en: 'MRVC: flashing "{0}" on WCH-Link #{1} aborted because chip ID could not be resolved ({2}). Configure Target MCU in Project Properties or check the WCH-Link / target MCU connection.',
    'zh-cn': 'MRVC：向第 #{1} 号 WCH-Link 烧录工程“{0}”已中止，无法解析目标芯片 ID（{2}）。请在工程属性中配置目标芯片，或检查 WCH-Link 与目标芯片连接。',
  },
  preDiagUpgradeSkipped: {
    en: 'WCH-Link firmware upgrade was skipped so target MCU family could not be queried',
    'zh-cn': '已跳过 WCH-Link 固件升级，未能查询目标芯片系列',
  },
  preDiagNoLink: {
    en: 'no WCH-Link probe responded on the target slot while querying connected MCU family',
    'zh-cn': '查询连接的目标芯片系列时目标槽位无 WCH-Link 响应',
  },
  preDiagPreflightFailed: {
    en: 'WCH-Link preflight failed while querying connected MCU family',
    'zh-cn': '查询连接的目标芯片系列时 WCH-Link 预检失败',
  },
  preDiagUnknownMcuFamily: {
    en: 'connected MCU family id {0} is not present in the MRS chip database',
    'zh-cn': '已连接芯片的系列 ID {0} 不在 MRS 芯片数据库中',
  },
  preDiagMcuNotIdentified: {
    en: 'target MCU family could not be identified by WCH-Link (check target power and SWD/SDI connection)',
    'zh-cn': 'WCH-Link 未能识别目标芯片系列（请检查目标板供电与 SWD/SDI 连接）',
  },
  mrsFuncErr10001: {
    en: 'target MCU not connected or debug interface disabled',
    'zh-cn': '目标芯片未连接或调试接口已禁用',
  },
  mrsFuncErr10002: {
    en: 'communication timeout with target MCU (code 10002)',
    'zh-cn': '与目标芯片通信超时（错误码 10002）',
  },
  mrsFuncErr10006: {
    en: 'chip type mismatch between project target and connected MCU',
    'zh-cn': '工程目标芯片与已连接芯片型号不匹配',
  },
  mrsFuncErr10007: {
    en: 'programming address exceeds target chip flash range (code 10007)',
    'zh-cn': '烧录地址超出目标芯片 Flash 范围（错误码 10007）',
  },
  mrsFuncErr10009: {
    en: 'invalid programming address (code 10009)',
    'zh-cn': '无效的烧录地址（错误码 10009）',
  },
  mrsFuncErrGeneric: {
    en: 'MRSFunc error code {0}',
    'zh-cn': 'MRSFunc 错误码 {0}',
  },
  wchLinkSlotMissing: {
    en: 'MRVC: target WCH-Link is no longer present at the expected device path (hotplug mismatch).',
    'zh-cn': 'MRVC：目标 WCH-Link 已不在预期设备路径上（热插拔变更）。',
  },
  wchLinkSlotMissingDetail: {
    en: 'MRVC: target WCH-Link is no longer present at the expected device path ({0}).',
    'zh-cn': 'MRVC：目标 WCH-Link 已不在预期设备路径上（{0}）。',
  },
  wchLinkSlotLookupError: {
    en: 'MRVC: could not verify target WCH-Link device path in CH375 slots ({0}).',
    'zh-cn': 'MRVC：无法在 CH375 槽位中校验目标 WCH-Link 设备路径（{0}）。',
  },
  wchLinkSlotVerifyFailedPower: {
    en: 'MRVC: could not verify target WCH-Link device path before power reset ({0}).',
    'zh-cn': 'MRVC：掉电复位前无法校验目标 WCH-Link 设备路径（{0}）。',
  },
  wchLinkSlotVerifyFailedDownload: {
    en: 'MRVC: could not verify target WCH-Link device path before download ({0}).',
    'zh-cn': 'MRVC：下载前无法校验目标 WCH-Link 设备路径（{0}）。',
  },
  wchLinkSlotCheckUnavailable: {
    en: 'preflight slot check unavailable',
    'zh-cn': '预检槽位校验不可用',
  },
  wchLinkSlotLookupReason: {
    en: 'lookup error',
    'zh-cn': '槽位查询失败',
  },
  openProjectPropertiesCount: {
    en: 'Open Project Properties ({0})',
    'zh-cn': '打开工程属性（{0}）',
  },
  pickMissingToolchainProject: {
    en: 'Select a project with a missing toolchain to open its Target Processor settings',
    'zh-cn': '选择缺少工具链的工程以打开其 Target Processor 属性页',
  },
  wchLinkNativeFlashDone: { en: 'MRVC: downloaded "{0}" via {1}.', 'zh-cn': 'MRVC：已通过 {1} 完成工程“{0}”下载。' },
  wchLinkNativeFlashFailed: { en: 'MRVC: download "{0}" via {1} failed — {2}', 'zh-cn': 'MRVC：通过 {1} 下载工程“{0}”失败——{2}' },
  wchLinkNativePowerFailed: { en: 'MRVC: power {0} via {1} failed — {2}', 'zh-cn': 'MRVC：通过 {1} 执行电源{0}失败——{2}' },
  progressDownloadAllLinks: {
    en: 'Downloading "{0}" to all WCH-Links…',
    'zh-cn': '正在将“{0}”依次下载到所有 WCH-Link…',
  },
  downloadAllStartHeader: {
    en: '=== Download "{0}" to {1} WCH-Link device(s) ===',
    'zh-cn': '=== 开始将“{0}”依次下载到 {1} 台 WCH-Link 设备 ===',
  },
  downloadAllDoneOk: {
    en: 'MRVC: downloaded "{0}" to all {1} WCH-Link device(s).',
    'zh-cn': 'MRVC：已将“{0}”成功下载到全部 {1} 台 WCH-Link 设备。',
  },
  downloadAllDonePartial: {
    en: 'MRVC: download "{0}" to all WCH-Links finished — {1}/{2} succeeded, {3} failed (see "MRVC Download All" output).',
    'zh-cn': 'MRVC：“{0}”批量下载完成——成功 {1}/{2}，失败 {3} 台（详情见“MRVC Download All”输出面板）。',
  },
  downloadAllCancelled: {
    en: 'MRVC: download "{0}" to all WCH-Links cancelled ({1} succeeded, {2} failed, {3} interrupted, {4} skipped).',
    'zh-cn': 'MRVC：“{0}”批量下载已取消（成功 {1}，失败 {2}，中断 {3}，未开始 {4}）。',
  },
  downloadAllDapSkippedSuffix: {
    en: ' ({0} DAP-mode WCH-Link(s) skipped)',
    'zh-cn': '（已跳过 {0} 台 DAP 模式 WCH-Link）',
  },
  downloadAllRestoreFailedSuffix: {
    en: ' — power restore failed on one or more probes (target may remain unpowered; see "MRVC Download All" output)',
    'zh-cn': '——部分设备断电恢复失败（目标板可能仍处于断电状态，详见“MRVC Download All”输出面板）',
  },
  powerOffPassFailed: {
    en: 'power-off pass failed',
    'zh-cn': '断电阶段失败',
  },
  taskStartFailed: {
    en: 'MRVC: failed to start {0} task for "{1}": {2}',
    'zh-cn': 'MRVC：启动工程“{1}”的 {0} 任务失败：{2}',
  },
  taskStartFailedDefault: {
    en: 'task failed to start',
    'zh-cn': '任务启动失败',
  },
  buildKindBuild: { en: 'build', 'zh-cn': '编译' },
  buildKindRebuild: { en: 'rebuild', 'zh-cn': '重建' },
  buildKindClean: { en: 'clean', 'zh-cn': '清理' },
  rebuildAllCleanStartFailed: {
    en: 'MRVC: failed to start clean task for configuration "{0}" ({1}) — proceeding to build.',
    'zh-cn': 'MRVC：配置“{0}”的清理任务启动失败（{1}）——继续执行编译阶段。',
  },
  rebuildAllBuildStartFailed: {
    en: 'MRVC: failed to start build task for configuration "{0}" ({1}) — remaining configurations skipped.',
    'zh-cn': 'MRVC：配置“{0}”的编译任务启动失败（{1}）——已跳过其余配置。',
  },
  cleanAllConfigsStartFailed: {
    en: 'MRVC: failed to start clean task for configuration(s) {0} of "{1}": {2}',
    'zh-cn': 'MRVC：工程“{1}”的配置 {0} 清理任务启动失败：{2}',
  },
  rebuildCleanStartFailed: {
    en: 'MRVC: rebuild aborted — clean task failed to start ({0}).',
    'zh-cn': 'MRVC：重建中止——清理任务启动失败（{0}）。',
  },
  buildStartFailedNoDownload: {
    en: 'MRVC: build task for "{0}" failed to start ({1}) — download skipped.',
    'zh-cn': 'MRVC：工程“{0}”的编译任务启动失败（{1}）——已跳过下载。',
  },
  compileFileStartFailed: {
    en: 'MRVC: compile task for "{0}" failed to start ({1}).',
    'zh-cn': 'MRVC：文件“{0}”的编译任务启动失败（{1}）。',
  },
  downloadAllChipMismatch: {
    en: 'chip family mismatch (connected: {0}, project: {1})',
    'zh-cn': '目标芯片型号不匹配（已连接：{0}，工程配置：{1}）',
  },
  downloadAllFwWarn: {
    en: 'firmware {0} older than expected {1} (continuing)',
    'zh-cn': '调试器固件 {0} 低于期望版本 {1}（继续尝试下载）',
  },
  sdiPrintfPosixMultiUnsupported: {
    en: 'MRVC: download of "{0}" succeeded, but enabling SDI Printf is not supported on Linux/macOS while {1} WCH-Links are connected (libmcuupdate has no probe selector) — leave only the target WCH-Link connected to enable SDI Printf.',
    'zh-cn': 'MRVC：工程“{0}”已下载成功，但 Linux/macOS 同时连接 {1} 台 WCH-Link 时无法安全使能 SDI Printf（libmcuupdate 不支持指定探针）——如需使能请仅保留目标 WCH-Link 后重试。',
  },
  sdiBoundProbeNoPort: {
    en: 'MRVC: bound WCH-Link "{0}" has no available paired MI_01 serial port — check USB CDC drivers or configure "mrvc.sdiPrint.port" explicitly.',
    'zh-cn': 'MRVC：已绑定的 WCH-Link “{0}” 未检测到可用的配对 MI_01 串口——请检查串口驱动，或在设置中显式配置 "mrvc.sdiPrint.port"。',
  },
  sdiBoundProbeEnumError: {
    en: 'MRVC: failed to enumerate WCH-Links for the configured probe ({0}) — refusing to guess another serial port. Fix the connection or configure "mrvc.sdiPrint.port" explicitly.',
    'zh-cn': 'MRVC：无法枚举已配置的 WCH-Link（{0}），已拒绝盲猜其他串口——请检查连接或在设置中显式配置 "mrvc.sdiPrint.port"。',
  },
  // 0.4.2 status bar, quick config switch, memory usage, debug config, SDI multi-monitor
  statusBarProjectTooltip: {
    en: 'MRVC Active Project: {0} [{1}] — click to switch configuration or project',
    'zh-cn': 'MRVC 当前活动工程：{0} [{1}] —— 点击快速切换配置或工程',
  },
  statusBarBuildTooltip: {
    en: 'MRVC: Build "{0}"',
    'zh-cn': 'MRVC：编译工程“{0}”',
  },
  statusBarFlashTooltip: {
    en: 'MRVC: Download "{0}"',
    'zh-cn': 'MRVC：下载工程“{0}”',
  },
  quickSwitchPlaceholder: {
    en: 'Switch active build configuration for "{0}" (or pick another project)',
    'zh-cn': '切换工程“{0}”的活动编译配置（或选择其它工程）',
  },
  quickSwitchActiveConfig: {
    en: 'active configuration',
    'zh-cn': '当前活动配置',
  },
  quickSwitchSelectConfig: {
    en: 'set as active configuration',
    'zh-cn': '设为活动配置',
  },
  quickSwitchOtherProjects: {
    en: 'Other Projects',
    'zh-cn': '其它工程',
  },
  quickSwitchOpenProperties: {
    en: 'Open Project Properties…',
    'zh-cn': '打开工程属性页…',
  },
  quickSwitchDone: {
    en: 'MRVC: active configuration of "{0}" switched to "{1}".',
    'zh-cn': 'MRVC：工程“{0}”的活动配置已切换为“{1}”。',
  },
  memoryUsageNoReport: {
    en: 'MRVC: no FLASH/RAM measurement yet for the active project — build the project first.',
    'zh-cn': 'MRVC：当前活动工程尚无 FLASH/RAM 占用统计——请先编译工程。',
  },
  debugConfigPickMode: {
    en: 'Select debug configuration style to write into .vscode/launch.json',
    'zh-cn': '选择要写入 .vscode/launch.json 的调试配置类型',
  },
  debugConfigDualCorePickMode: {
    en: 'Dual-core project ({0}, ports {1}/{2}): only C/C++ Extension (cppdbg + OpenOCD + GDB) is supported with wch-dual-core.cfg',
    'zh-cn': '双核工程（{0}，端口 {1}/{2}）：wch-dual-core.cfg 仅支持 C/C++ 扩展（cppdbg + OpenOCD + GDB）调试配置',
  },
  debugConfigCppdbgDualLaunchLabel: {
    en: 'C/C++ Extension — Launch with OpenOCD (port {0}, standalone or primary server)',
    'zh-cn': 'C/C++ 扩展 —— 启动 OpenOCD 调试（端口 {0}，可独立 F5 或作为双核服务端）',
  },
  debugConfigCppdbgDualLaunchDesc: {
    en: 'Starts OpenOCD serving both ports {0}/{1} (for simultaneous two-core debugging, use Launch on one core and Attach on the mate core)',
    'zh-cn': '启动唯一 OpenOCD 实例同时监听 {0}/{1} 双端口（双核同时调试时请一核选 Launch、另一核选 Attach）',
  },
  debugConfigCppdbgDualAttachLabel: {
    en: 'C/C++ Extension — Attach to Running OpenOCD (port {0}, dual-core mate)',
    'zh-cn': 'C/C++ 扩展 —— 附着到已运行的 OpenOCD（端口 {0}，双核协同从属会话）',
  },
  debugConfigCppdbgDualAttachDesc: {
    en: 'Connects to the mate core ({0}) OpenOCD session without starting a second server',
    'zh-cn': '连接对端核心（{0}）已启动的 OpenOCD 会话，不重复启动第二个 OpenOCD',
  },
  debugConfigCortexLabel: {
    en: 'Cortex-Debug (OpenOCD + GDB — recommended, requires marus25.cortex-debug)',
    'zh-cn': 'Cortex-Debug（OpenOCD + GDB —— 推荐，需安装 marus25.cortex-debug 扩展）',
  },
  debugConfigCppdbgLabel: {
    en: 'C/C++ Extension (cppdbg + GDB + OpenOCD — uses built-in ms-vscode.cpptools)',
    'zh-cn': 'C/C++ 扩展（cppdbg + GDB + OpenOCD —— 直接复用已安装的 ms-vscode.cpptools）',
  },
  debugConfigGenerated: {
    en: 'MRVC: debug configuration "{0}" written to {1}.',
    'zh-cn': 'MRVC：调试配置“{0}”已写入 {1}。',
  },
  debugConfigNoToolchain: {
    en: 'MRVC: cannot generate debug configuration — no RISC-V/ARM GDB toolchain resolved for "{0}".',
    'zh-cn': 'MRVC：无法生成调试配置——工程“{0}”未能解析到对应的 GDB 工具链。',
  },
  debugConfigStaticLib: {
    en: 'MRVC: "{0}" is a static library project (.a) — debug configuration generation is only available for executable projects.',
    'zh-cn': 'MRVC：工程“{0}”为静态库工程（.a）——仅可执行工程支持生成调试配置。',
  },
  debugConfigWriteFailed: {
    en: 'MRVC: failed to write {0} — {1}',
    'zh-cn': 'MRVC：写入 {0} 失败——{1}',
  },
  sdiReconnecting: {
    en: 'port disconnected — waiting to auto-reconnect…',
    'zh-cn': '串口已断开——正在等待自动重连…',
  },
  sdiReconnected: {
    en: 'reconnected.',
    'zh-cn': '已自动重连。',
  },
  sdiStopPickPlaceholder: {
    en: 'Select SDI PRINT Monitor session to stop',
    'zh-cn': '选择要停止的 SDI PRINT 监视器会话',
  },
  sdiStopAll: {
    en: 'Stop All SDI PRINT Monitors ({0} active)',
    'zh-cn': '停止全部 SDI PRINT 监视器（共 {0} 个）',
  },
  sdiPortActive: {
    en: 'active',
    'zh-cn': '运行中',
  },
};

/** translate a key with optional {0}/{1} substitution */
export function t(key: string, ...args: (string | number)[]): string {
  const entry = strings[key];
  const text = entry ? entry[current] : key;
  // ONE regex pass over the template (round16 #57): replacing per argument
  // with split/join rescanned already-inserted text, so an argument that
  // contains `{1}`/`{3}` literals (file/project names) was substituted again.
  // Unknown or missing placeholders stay verbatim.
  return text.replace(/\{(\d+)\}/g, (whole: string, digits: string) => {
    const index = Number(digits);
    // reject non-canonical spellings like {01} (the old split/join never
    // matched them) and out-of-range arguments
    if (!Number.isInteger(index) || index < 0 || index >= args.length || String(index) !== digits) return whole;
    return String(args[index]);
  });
}
