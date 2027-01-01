# MRVC 更新日志

## V0.4.2（2027-01-01）

- **MounRiver Studio 3.2.0 自动版本检测与新安装目录布局适配**：
  - 自动读取 `<appDir>/extensions/mrs-team.mrs-vscode/update/version.txt`（MRS 官方版本源）并结合 `IDE/registry.json`（`external_resources_path` / `components_folder`）与 `components/WCH/manifest.json` 区分 **MRS ≤ 3.1.0 经典布局**（`classic`）与 **MRS 3.2.0+ 新布局**（`mrs3.2`，Windows 拆分为 `IDE/` 与 `MRSResources/`，且 `components/WCH/` 扁平化为 `LinkUtility`、`ISPTool`、`CommunicationLib`、`Firmware_Link`、`WCHToolKit`、`WCHGUIDesigner`、`WCHTouchKeyTool`，不再嵌套 `Others/`；`others/Build_Tools`、`others/HexBinStudio`、`others/LinkDrv` 仍留在 `IDE/resources/app/resources/win32/others`）。
  - 所有调用 MRS 安装路径的模块统一透明适配（含启动门禁、构建与 `make`/工具链、OpenOCD 与原生 DLL 烧录/预检/固件检测/DAP 切换、多 WCH-Link 枚举、芯片库与 SVD、新建工程模板、MRS Tools 工具集、使用 MounRiver IDE 打开/编译/校验、Info 视图展示具体版本号及 MCP `mrvc_get_install_info`），并兼容用户直接将路径指向 `IDE/` 或 `MRSResources/` 子目录及目录拷贝迁移。
  - `Toolchain/sub_manifest.json` 自动跳过 MRS 3.2.0 中标记 `status < 0` 且磁盘未安装的可选工具链（如默认未下载的 GCC8/GCC12），并在 `selectToolchain` 中优先匹配磁盘实际存在的工具链（如 GCC15），避免旧工程配置命中不存在的编译器目录。
  - **编译前缺失工具链提醒与一键跳转属性页**：执行编译、重建、单文件编译、重建全部配置或批量编译时，若工程 `.cproject` 或 `mrvc.toolchain` 指定的工具链尚未安装，先自动重探一次当前 MRS 安装（在 MRS 内新装工具链后无需重启 VS Code 即可生效），仍缺失时中止编译（重建类先校验再清理，不误删既有产物）并弹出提醒列出当前已安装工具链，点击**打开工程属性**直接打开该工程的属性页并定位到 **Target Processor** 以便修改工具链（清理操作不受阻塞）；MCP 的 `mrvc_build`（含 `configs: "all"`，不含 `clean`）与 `mrvc_compile_file` 同步校验 `.cproject` 所需工具链并在缺失时先于清理/生成返回结构化拒绝（`reason: "toolchain-not-installed"`，附所需与已安装工具链清单）。
  - **新建工程适配 MRS 3.2.0 去重 SDK 模板（`SRC/` 合并）**：`scanTemplates` 自动忽略 `<series>/SRC` 共享源码目录；`createProjectFromTemplate` 在解压芯片模板后自动补齐 `<series>/SRC/`（含 `CH32V203CCT.zip` → `CH32V205/SRC` 映射）中缺失的 `Core/`、`Debug/`、`Peripheral/`、`Startup/` 等文件，同时保留芯片 zip 中的专属文件（如 `Ld/Link.ld`、`Peripheral/inc/ch32v30x.h`）。
- **架构瘦身与模块解耦**：
  - 将 `wlink.ts` 拆分为 `wlinkBridge.ts`（进程树管理、PE 位宽探测、CommunicationLib 解析、PowerShell 桥安全校验与程序集缓存）、`wlinkScripts.ts`（Windows P/Invoke 脚本生成）与 `wlink.ts`（统一门面与跨平台执行器，完整保留既有导出）。
  - 将 `mcp/tools.ts` 拆出 `toolSchemas.ts`（工具目录、JSON Schema 与编译选项表）与 `toolProcess.ts`（子进程追踪、中止上下文与串行队列）。
  - 回归测试按主题拆分为独立分组（随开发工具目录一起维护）。
- **烧录提速与预检合并**：
  - **合并下载前双次 DLL 预检**：新增 `runWlinkPreflight`（Windows 单次 PowerShell / POSIX 单次 koffi 会话），在同一次 `OpenDevice → CompareVersion → CloseDevice` 会话内完成固件版本检查与目标芯片型号校验（Windows 同步补齐 `expectedDeviceName` CH375 槽位实时核验；缺少 `wchlink.wcfg`/`McuCompilerDll.dll` 或脚本前置准备失败时仅对传统 index-0 OpenOCD 静默放行，原生通道与硬件错误始终 fail-closed），每次单设备下载与批量烧录逐台减少 1 次完整进程与 USB 往返。
  - **Windows PowerShell C# 桥接程序集缓存**：所有 WCH-Link 枚举、预检、烧录、上下电、DAP 切换与属性页硬件操作的 P/Invoke 封装（含 `Win32.Native.SetDllDirectory`）按位宽与源码哈希原子编译缓存到 `~/.mrvc/ps-cache/`（支持 `MRVC_PS_CACHE_DIR` 覆盖，缓存 DLL 损坏时自动删除自愈，异常时回退内联 `Add-Type`），热路径跳过 `csc.exe` 编译。
  - **`scanChipDb` 内存缓存**：按 SDK 目录、架构目录及各系列 `NoneOS` / `<series>-flash.json` 的 `mtime` 缓存芯片库解析结果，避免重复扫描 40+ 个 SDK JSON 文件且原地更新既有系列 SDK 时即时失效。
- **状态栏快捷入口与编译后 FLASH / RAM 占用对比**：
  - 新增可配置开关 `mrvc.statusBar.enabled`（默认开启）：底部状态栏提供**活动工程与编译配置秒切**（`mrvc.quickSwitchConfig`，点击直接 QuickPick 切换活动配置或工程，无需打开属性页）、一键 **Build / Download**、**WCH-Link 目标**与**最近编译 FLASH/RAM 占用与增减量**（`mrvc.showMemoryUsage`）。
  - 新增 `src/core/memoryUsage.ts`：解析工程链接脚本（`.ld`，含 CH32H417 括号 `ORIGIN`/`LENGTH` 表达式与 `RAM_CODE` 可执行 SRAM）`MEMORY` 区间与 GNU `size` 输出（优先取最后一张匹配产物的 Berkeley 表），自动计算 FLASH（`text + data`）与 RAM（`data + bss`）占比及相对上次编译的字节增减（如 `Flash 7.0% (+128B) · RAM 3.1% (-16B)`，快照持久化至 `~/.mrvc/memory-snapshots.json` 跨重启与扩展/MCP 共享），并同步在 MCP `mrvc_build`（含 `configs: "all"` 逐配置）成功响应中返回结构化 `memoryUsage` 与 `memorySummary`。
- **一键生成硬件调试配置（`launch.json`）**：
  - 新增命令与工程右键菜单 **MRVC: Generate Debug Configuration (launch.json)**（`mrvc.generateDebugConfig`，静态库工程自动拒绝），支持生成 **Cortex-Debug**（`marus25.cortex-debug`，单核工程）与内置 **C/C++ OpenOCD + GDB**（`cppdbg`，直接复用 `ms-vscode.cpptools`）两种配置；双核工程（CH32H417 `wch-dual-core.cfg`）仅提供 `cppdbg` 并提供**独立启动 OpenOCD**（主/从核均可单独 F5，同时配置双核端口、默认 3333/3334 可由 `.kernel` 自定义且校验互异）与**附着到对端已运行的 OpenOCD**（协同双核调试，不重复拉起 OpenOCD，从核自动附加 `set breakpoint always-inserted on`）两种模式——**双核同时调试时须一核选 Launch、对端核选 Attach**（若工作区或对端核的 `.vscode/launch.json` 已存在对端核的双核 Launch 配置，生成当前核时自动将 Attach 置于首位；支持多根工作区、`${workspaceFolder:<Name>}` 与 `${workspaceRoot}` 变量）；所有 `.kernel` 端口与 `openocd.config` 经严格校验防注入；自动带入当前配置主产物（统一规范自定义 `artifactExtension`）、GDB 路径、OpenOCD 及板级配置、经芯片库精准匹配的 MRS SDK `.svd` 文件（ARM 无 SVD 系列不跨架构误配 RISC-V），Linux/macOS 自动注入已绑定 WCH-Link 的 `adapter serial`（双核支持按 `.kernel` `mate` 相对或绝对路径回退继承合法对端核工程绑定）；采用无损 JSONC 片段合并原子写入 `.vscode/launch.json`（保留用户注释与已有配置、支持纯注释/UTF-8 BOM 文件、保留权限与重试、拒绝含悬空链接在内的符号链接）。
- **SDI PRINT 监视器多探针并发与自动重连**：
  - `sdiMonitor.ts` 由全局单终端升级为按串口隔离的多会话管理（macOS 归一 `/dev/cu.*` 与 `/dev/tty.*` 键），支持同时监控多台 WCH-Link 的 SDI PRINT 输出；停止命令在存在 ≥2 个会话时弹出选择框支持单独停止或一键全部停止。
  - 新增设置 `mrvc.sdiPrint.autoReconnect`（默认开启，串口因拔插或烧录复位意外断开时自动轮询重连）与 `mrvc.sdiPrint.timestamps`（默认关闭，按行附加本地 `HH:MM:SS.mmm` 时间戳，支持跨 chunk CRLF 归并）。
- **双/多 WCH-Link 配置作用域与 Windows 原生 DLL 烧录可靠性修复**：
  - **资源作用域与绑定优先路由**：`mrvc.wchlink.multiDevice` 与 `mrvc.wchlink.defaultDevice` 声明 `"scope": "resource"`，并新增包含性安全的 `resolveEffectiveWchLinkConfig(projectRoot)`（同时读取子工程本地 `.vscode/settings.json` JSONC），修复多根工作区或父目录下子工程在文件夹级开启 `multiDevice` 被 VS Code 丢弃回退 `index 0` 的问题；已写入 `.vscode/mrvc/wchlink-target.json` 稳定绑定的工程在接入 ≥ 2 台 RV 探针时始终按绑定探针路由（Info 视图、状态栏与 SDI 监视器同步生效），不再因未勾选开关而静默落到 `index 0` 空闲探针。
  - **Windows `McuCompilerDll` 原生通道时序、句柄生命周期与内核超时加固**：
    1. 烧录与上下电脚本在调用 `McuCompiler_Opt33VOut` / `Opt50VOut` 前先执行 `McuCompiler_GetDeviceVersion` 初始化 DLL 内部 `g_linkId`，修复 `linkIndex ≥ 1` 探针供电控制必返 `code = 100` 的问题；
    2. 在 `MRSFunc_FlashOperationExB`（及 `sdiPrint`）自管理会话前显式 `CloseDevice()` 并留出 USB 释放间隔，消除外层 `OpenDevice` 句柄未关导致的 0 µs 强制重开竞态；
    3. 直接绑定 `WCHLinkDll64.dll` / `WCHLinkDll.dll` 的 `CH375SetTimeoutEx($idx, 2500, 5000, 2500, 2500)`（`StdCall`），补齐 `McuCompilerDll` 硬编码只给 `index 0` 设置内核端点超时而导致 `linkIndex ≥ 1` 无超时的缺陷；
    4. `runWlinkPreflight` 回传重定位后的真实槽位 `matchedIndex` 并在 `flash.ts` 动态同步 `linkIndex` / `useNativeDll`（兼容 `index 0 ↔ index ≥ 1` 热插拔漂移），预检与正式烧录之间加入 100 ms USB/SDI 稳定间隔；
    5. 补全 `describeMrsFuncError`（`100..118`、`120..124`、`10002`、`10007`、`10009`）。
  - **芯片库 `ARM` / `RISC-V` 同名系列消歧与芯片 ID 回退**：修复 `chipdb.ts` 中 `seriesForTemplate` 按字母序扫描架构目录导致 `RISC-V/CH56X`（id=3）、`RISC-V/CH57X`（id=2）误命中 `ARM/CH56X`、`ARM/CH57X`（id=0）使原生通道芯片系列 ID 变 0 的问题；新增 `inferChipIdFromSources` 与预检 `mcuId` 兜底，兼容缺失 `.template` 芯片字段的 EVT 工程。
- **健壮性修复与细节校正**：
  - **内存占用读数与调试配置**：GNU `size` 输出同一张表内列出多个文件时按目标产物文件名选取对应行（不再固定取首行而误报其他产物）；链接脚本 `MEMORY` 域解析支持同一行多个区域、跨行 `ORIGIN`/`LENGTH` 表达式、位移/位运算与三元表达式及 GNU ld 合法区域名字符；内存占用快照在扩展与 MCP 侧改用非阻塞锁竞争等待与按主机/存活 PID 的安全过期回收，读写侧持久化失败均输出节流诊断提示；同一工作区存在同名工程时 `launch.json` 调试条目按工程相对目录自动区分，更改构建产物配置或重命名/移动工程目录（旧目录已不存在）后重复生成仍原地幂等更新条目，`.wvproj` 中以 Windows 反斜杠书写的 `mate` 相对路径在 Linux/macOS 上同样正确解析并继承对端核的 WCH-Link 绑定。
  - **电源/下载槽位校验、工具链同步与实时重载**：Windows 手动掉电复位、下载、固件检测与 MCP 电源/烧录工具对默认单探针 `slot 0` 同样执行 `CH375GetDeviceName` 实时槽位校验并在热插拔漂移至 `slot ≥ 1` 时自动提升到原生通道（缺失或校验失败均 fail-closed 且本地化提示）；属性页、跨工程同步与方案工具链更新在修改 `target.rvGcc` 时自动同步标准 WCH `*.command.prefix`（保留自定义前缀）；单工程编译/清理/单文件编译/清理全部配置与批量重建在执行前实时核验磁盘 `.cproject`，并在文件损坏或缺失时 fail-closed（绝不沿用过期内存模型或先清理再失败）；新建 `CH32V203CCT` 工程在 SDK 缺少 `CH32V205/SRC` 时明确返回警告提示；中文界面下原生通道预检 `mcuId ≥ 10000` 诊断信息全量本地化。
  - **设置、缓存与 SDI 监视器**：子工程 `.vscode/settings.json` 中嵌套对象形式的 `mrvc.wchlink.*` 同样生效；`MRVC_PS_CACHE_DIR` 仅接受绝对路径（相对值回退默认缓存目录）；临时 PowerShell 脚本写入失败时清理已创建的临时目录；SDI PRINT 监视器在串口先报 `error` 再关闭时仍按断开处理并自动重连，纯 `\r` 换行的输出每行也带时间戳。
  - **工具链与任务时序容错**：自定义工具链条目字段类型异常、安装路径/版本等设置值类型异常时按缺省值处理，不再中断扩展激活、安装自动填充或工具链选择；`artifactExtension` 读取时去除前导点并拒绝写入带点的值；C 与 C++ 切换时同步镜像非空的 `outputPrefix`，避免自定义输出前缀丢失；`.kernel` 的 GDB 端口只接受合法整数（1–65535）白名单字段；`*.wvproj` 先删后建的原子保存不再把工程逐出（较慢重建时自动恢复）；多配置重编译与构建按实时 `.cproject` 的配置名逐次重新定位，构建期间外部增删改名配置不会重复或漏编；工程树文件监视覆盖 `.kernel` / `*.wvproj`，外部修改即时刷新缓存的核信息。
  - **MCP 队列与拒绝细化**：只读的配置列表与排除检查不再排在建/烧录队列之后；工程结构写工具纳入串行队列与烧录互斥探测；独立工具链遇到显式多设备参数直接返回需完整 IDE 的说明而不要求确认无法成功的强制烧录；`mrvc_flash` 原生通道在 `.template` 缺芯片信息时优先使用 WCH-Link 实时返回的 MCU 家族 ID（缺失或异常一律拒绝），强制烧录的提示与凭据保留说明与实际行动保持一致。

## V0.4.1（2026-12-22）

- **IntelliSense 编译数据库轻量换行格式与孤儿清理**：`.vscode/mrvc/cc/*.json`（各工程库、`_shared.json`、`_active.json`）由整行紧凑 JSON 改为**每条编译记录一行**（`[\n  {...},\n  {...}\n]\n`），保持与单行几乎一致的文件体积与 `cpptools` 解析速度，同时避免编辑器打开超长单行卡顿并方便 `Ctrl+F` 检索；每次刷新自动清理 `.vscode/mrvc/cc/` 中已不存在工程（工程名与路径哈希均未匹配且非 `_shared.json`/`_active.json`）的残留 `.json` 文件。
- **多 WCH-Link 并发烧录与绑定支持（可选启用，需完整 MounRiver Studio IDE 安装）**：
  - 新增设置 `mrvc.wchlink.multiDevice`（默认 `false`）：**批量下载、单设备直走与工程右键设备菜单不依赖该开关（仅需完整 MounRiver Studio IDE 安装，`install.kind === 'ide'`）**；多台 WCH-Link 接入且未开启时沿用原有默认单 WCH-Link 行为（不弹选择器、不做按设备路由与并发）；**开启后多设备选择/按 `deviceId` 路由/独立锁并发等能力仅在完整 MounRiver Studio IDE 安装时生效**（纯工具链包仍停留在默认单 Link 模式，并在选择命令 / Info 视图 / MCP 中明确提示需要安装 MounRiver Studio IDE）。
  - **稳定硬件身份与按工程绑定**：Windows 通过 `CH375GetDeviceName(0..15)` + `cfgmgr32.dll` 解析每台 WCH-Link 的真实 USB 序列号（来自 USB 设备节点 `USB\VID_1A86&PID_8010\<SERIAL>`——复合设备取其 `MI_00` 接口的父节点，单接口设备取节点自身，不借用 Hub 的序列号与位置）、USB 物理拓扑路径及配对的 `MI_01` 串口（`COMx`），Linux/macOS 通过 `sysfs` / `ioreg` 解析；三平台均严格按 VID/PID 过滤（仅认 `1a86:8010` RV 模式为可用烧录探针、忽略无关 CH375 设备，并独立识别处于 `1a86:8012` DAP 模式的探针——仅在 **Select WCH-Link Debugger** 中展示 DAP 项并提示是否切换为 RV 模式，其它下载/操作场景在存在可用 RV 模式 WCH-Link 时不受 DAP 干扰，仅当当前无可用 RV 模式 WCH-Link 且检测到处于 DAP 模式的探针时（含仅接入 1 台 DAP 探针）提示是否切换；确认切换后（仅当当前恰好连接 1 台 DAP 探针时提供一键切换；接入 ≥ 2 台 DAP 探针时因 `McuCompiler_OpenDevice_DAP` 无目标选择器而拒绝盲切，提示仅保留目标探针后重试或改用 MounRiver Studio）直接调用与 MRS 相同的原生 `CommunicationLib` 接口（`McuCompiler_OpenDevice_DAP` → `McuCompiler_GetDeviceVersion_DAP` → `McuCompiler_SetDeviceToRV_DAP` → `McuCompiler_CloseDevice_DAP`）原地切回 RV 模式并等待重枚举后自动继续操作（旧版 CH549 探针因需刷写固件，明确提示改用 MounRiver Studio））；统一映射为稳定的 `deviceId`（优先 `sn:<SERIAL>`，跨模式/同模式同序列号或无序列号均自动降级为 `loc:<LOCATION>`，同一位置出现多条记录时也不再共用该标识；序列号与 USB 位置都无法解析的探针只能按枚举下标临时区分，该下标绝不写入工程绑定；已有 `sn:` 绑定在后续接入同序列号探针触发降级时，自动按绑定文件已记录的 `location`+`serial` 回退匹配原探针；选择器同时严格兼容 `wlink`/`probe-rs` 的 `1a86:8010:<SERIAL>` / `1a86:8012:<SERIAL>` 格式，拒绝非 WCH VID/PID，操作目标仍仅接受 RV 模式探针）。新增命令 **MRVC: Select WCH-Link Debugger（选择 WCH-Link 调试器）**、工作区默认设置 `mrvc.wchlink.defaultDevice` 与工程右键菜单 / Info 视图 `WCH-Link` 行，绑定保存在本机限定的 `.vscode/mrvc/wchlink-target.json`（复用 `machineId()`，自动维护 `.gitignore` 并 fail-closed 校验路径包含性）。**单设备免干扰策略**：当前仅接入 1 台可用 RV 模式 WCH-Link 时（不依赖 `mrvc.wchlink.multiDevice` 开关，需完整 IDE 安装；Windows 唯一 RV 探针处于 CH375 `index ≥ 1` 如 `index 0` 被 DAP 或无关 CH375 设备占用时自动走原生 DLL 命中真实槽位），下载/操作无需读取配置偏好、不弹提醒直接执行，且保持既有绑定配置不变（即便原配置指向已断开的旧设备）；开启多设备模式后接入 ≥ 2 台设备且未绑定或原配置设备已断开时，直接弹出设备选择器，选中后自动更新工程绑定配置（MCP 显式传 `deviceId` 仍严格校验，未绑定多台时拒绝并回列设备清单）。
  - **批量下载到所有 WCH-Link**：新增工程右键菜单与命令 **MRVC: Download to All WCH-Links（下载到所有 WCH-Link）**（不受 `mrvc.wchlink.multiDevice` 开关限制，需完整 MounRiver Studio IDE 安装）；枚举当前全部已连接的 RV 模式 WCH-Link 后依次烧录（自动跳过 DAP 模式探针），单台失败或芯片不匹配只记录原因、**绝不中断后续设备**，直到所有设备遍历完成，并在 `MRVC Download All` 输出面板及结束通知中汇总各设备结果与被跳过的 DAP 模式 WCH-Link 数量，取消时区分“烧录中被中断”与“尚未开始”的设备（若当前无可用 RV 探针且存在 DAP 模式探针（含仅 1 台）则提示是否切换；凭据统一按多设备语义写入 `linkMode: "multi"` 与绑定 `deviceId`，不改写工程原有 `wchlink-target.json` 绑定）。
  - **跨平台混合执行路由**：Windows 索引 0 继续走 OpenOCD（零回归），索引 ≥ 1 经 `McuCompilerDll.dll` 原生通道执行（`McuCompiler_SetLinkIndex` + `MRSFunc_FlashOperationExB` / `McuCompiler_Opt33VOut` / `McuCompiler_Opt50VOut`，绕过 WCH `openocd.exe` 上游写死 USB 读写端点索引 0 的限制，原生烧录桥的硬超时为 5 分钟、与 MCP 的 OpenOCD 下载超时一致，超时如实返回 `timedOut`）；Linux/macOS 全部设备烧录与电源控制经 OpenOCD `-c "adapter serial <SERIAL>"` 精准路由（传入 USB 序列号描述符原文），Download Settings / 固件检测等 `libmcuupdate` 操作在同时接入 ≥ 2 台设备时安全拒绝（fail-closed，因 POSIX `libmcuupdate` 未导出 `SetLinkIndex`）。开启多设备且 `mrvc.sdiPrint.port` 留空时，SDI PRINT 监视器优先自动选中当前工程绑定 WCH-Link 的配对 `MI_01` 串口。
  - **按设备隔离的跨进程硬件锁、按工程构建门禁与凭据绑定**：`linkLock.ts` 新增按 `deviceId` 隔离的锁文件（`~/.mrvc/link-op-<hash>.lock`），并在建锁后复核跨锁冲突，确保不同 WCH-Link 在跨进程与同进程均可并发操作，同时与全局锁（`WCH-LinkUtility` / 传统单设备模式）双向互斥；锁载荷携带 `projectRoot`（按真实路径归一，经 junction / 符号链接 / `subst` 盘符等别名进入的同一工程视为同一工程），使某台 WCH-Link 烧录工程 A 时仅阻断工程 A 自身的构建/清理/With-MRS 构建，不再误阻无关工程 B；多设备模式下 OpenOCD 烧录脚本（`mrvc_flash.<tag>.cfg`，并纳入输出辅助清理集防孤儿阻塞删除输出）与电源 pass 日志（`.vscode/mrvc/power/<base>.<tag>-<attempt>.log`）均按调用隔离且用后自动清理，扩展凭据直接对内存脚本文本计算哈希，避免并发烧录/电源脚本日志互相覆盖；Windows 原生 DLL 烧录通道同步遵循 `.template` 的 `Erase All` 开关、校验 `uint32` 无符号地址、显式拒绝 `Flash Type=External`、探针供电上电失败时立即中止并报明原因，并支持整棵进程树取消；扩展手工/批量/掉电复位与 MCP 强制烧录/批量路径统一经 `resolveReceiptPolicy` 写凭据并记录 `linkMode`（`"legacy"` / `"multi"`）——已绑定工程匹配绑定探针（或未绑定工程经 `mrvc.wchlink.defaultDevice` 选中特定探针）时绑定稳定 `deviceId`，扩展在 `mrvc.wchlink.multiDevice=false`（且 `index 0`）执行 legacy 下载/掉电复位时写 `linkMode: "legacy"` 无 `deviceId` 凭据，未绑定工程或已绑定工程单探针回退操作其他探针时写 `linkMode: "multi"` 无 `deviceId` 凭据；`.template` 变更导致凭据 `stale` 后，强制烧录仍保留同机有效凭据中的 `linkMode`/`deviceId` 路由元数据；当存在已有 `deviceId` 绑定凭据时，多设备强制异探针或 legacy 强制烧录均不降级原绑定凭据并在响应 `note` 中明确说明；同工程凭据文件为原子替换的单一 `flash-verified.json` / `power-verified.json`，多进程并发写盘时以后落盘者为准；MCP 服务退出时一并终止原生 DLL 烧录/电源与设备枚举使用的桥接子进程，不留占用调试器的孤儿进程；MCP `mrvc_power_off_reset` / `mrvc_set_power_output` 被客户端取消打断 OFF 阶段或断电延时后，仍会执行一次 ON 恢复上电，并在取消响应中说明目标是否已重新上电（`powerRestored`）。
  - **MCP 新增多 WCH-Link 支持与批量烧录（二十九个 → 三十一个工具）**：新增只读工具 `mrvc_list_wchlinks`（`count`/`devices` 列出全部可用 RV 模式 `1a86:8010` WCH-Link 的 `deviceId`/下标/配对串口及工程绑定，`dapCount`/`dapDevices`/`hint` 独立报告处于 DAP 模式 `1a86:8012` 的探针；纯工具链返回 `multiLinkSupported: false, reason: "requires-ide"`）与批量烧录工具 `mrvc_flash_all_wchlinks`（需完整 MRS IDE 安装；沿用烧录凭据门禁与 `force: true` 确认流并豁免 `deviceId` 差异，依次对当前全部可用 RV 模式 WCH-Link 按设备加锁烧录，自动跳过 DAP 模式探针并在结果中返回 `dapSkipped`/`dapDevices` 与提示，单台失败不中断，取消时区分正在烧录中被中断的设备（`cancelled` / `cancelledCount`）与尚未开始的剩余设备（`skipped`），返回逐设备结果，不改写 `wchlink-target.json`）；`mrvc_flash`、`mrvc_power_off_reset`、`mrvc_set_power_output`、`mrvc_check_wchlink_firmware` 均新增可选 `deviceId`（支持 `sn:`/`loc:` 与 `1a86:8010:<SERIAL>`，拒绝与 `multiDevice: false` 冲突）与 `multiDevice` 参数（多设备调用绕过进程内单串行链实现跨设备并发；纯工具链无显式多设备参数时回退单设备模式；存在活跃 RV 探针时解析错误不再输出 DAP 提示，传统单设备调用失败且无可用 RV 探针时尽力补报 DAP 模式提示）；其中带凭据门禁的 `mrvc_flash`、`mrvc_power_off_reset`、`mrvc_set_power_output` 支持按凭据 `linkMode` 路由（`linkMode: "legacy"` 凭据平滑回退单设备模式与扩展对齐，`linkMode: "multi"` 无 `deviceId` 凭据进入枚举路由而非短路 legacy `index 0`；`mrvc_check_wchlink_firmware` 不读凭据）；`mrvc_flash` 带 `multiDevice: false, force: true` 在无 `deviceId` 绑定凭据时写入 legacy 凭据，已有 `deviceId` 绑定凭据时保留原凭据并附 `note` 说明；`deviceId` / `multiDevice` 传错类型（非字符串 / 非布尔）时结构化拒绝（`reason: "invalid-args"`），不再当作未传而按绑定或凭据路由；`mrvc_generate_intellisense_db` 同步采用每条一行紧凑 JSON 格式。

- **多 WCH-Link 与构建/下载健壮性补充**：
  - **临时 `idx:<n>` 设备标识不再落盘**：序列号与 USB 位置都解析不到的探针（`idx:<n>`）不会被写入工程绑定、烧录/电源凭据或工作区默认设备；读取旧绑定文件时同样按无绑定处理，凭据里出现 `idx:` 判为损坏。
  - **DAP 模式一键切换的前置条件更明确**：当前 MRS 安装缺少 `CommunicationLib` 时只给出在 MounRiver Studio 中切回 RV 模式的指引，不显示切换按钮；同时连接 ≥ 2 台 DAP 探针时提示先断开其他探针或改用 MounRiver Studio；`mrvc_list_wchlinks` 与批量烧录的提示文案同步说明这些前置条件（有可用 RV 探针时不再提示「下载」入口会弹切换）。
  - **下载失败与取消的分类、断电恢复失败的上报**：掉电复位流程里的 ON 恢复失败会写入逐设备结果与结束通知（并自动展开输出面板），不再只体现在主失败或取消文案里；烧录失败后用户在恢复阶段点取消时保留该设备的主失败原因、把剩余设备记为 `skipped`；编译/清理任务结束却没有退出码（如终端被关闭）按失败处理——重建不会把没清干净的清理阶段当作成功继续。
  - **构建/清理任务启动失败有明确提示**：各构建命令在任务启动失败时给出本地化错误（而不是静默或误报退出码）；`ReBuild Project All Configurations` 的清理任务启动失败会继续编译阶段，单工程重建与清理失败则中止并提示。
  - **WCH-LinkUtility 的跨进程锁跟随 GUI 进程**：锁绑定到 WCH-LinkUtility 子进程的 PID，VS Code 重载/关闭时若 GUI 仍在运行则保留锁直到它退出（随后可立即回收）；瞬时绑定失败会在短暂窗口内重试，避免静默退回宿主退出即删锁。工程构建守卫同样按真实路径归一（经 junction / 符号链接 / `subst` 盘符进入的同一工程互斥）。
  - **SDI Printf 的 fail-closed 行为**：Linux/macOS 同时连接 ≥ 2 台 WCH-Link 时拒绝使能 SDI Printf（底层库不支持指定探针），并给出说明；监视器对已绑定/默认探针枚举失败或没有配对串口的情况不再回退到「第一个串口」，而是提示并放弃打开。
  - **Windows 上的文本编码与模板解压**：全部 WCH-Link PowerShell 桥脚本统一以 UTF-8 输出（含非 ASCII 字符的设备路径、序列号不再乱码）；新建工程模板解压固定使用 Windows PowerShell 5.1 并清洗继承的模块路径（父进程来自 PowerShell 7 时不再受其模块路径影响）。
  - **MCP 硬件工具的 `multiDevice: false` 语义收紧**：对绑定到具体 `deviceId` 的电源凭据，`multiDevice: false` 在无法匹配同一物理探针时返回专用结构化拒绝（`reason: "device-bound-receipt"`、`receiptDeviceId`）；对绑定到具体 `deviceId` 的烧录凭据，`mrvc_flash` 返回 `{ needsUserConfirmation: true, unverified }` 并附专用 legacy 指引文本，且提示文本不再泄漏无法与 `multiDevice: false` 同时传入的 `deviceId`；重复序列号导致同一探针在 `sn:` 与 `loc:` 之间降级时按同一物理探针匹配；Windows 上唯一 RV 探针位于 CH375 `index ≥ 1` 时，未显式启用多设备的调用也会走真实槽位/原生通道（凭据语义保持 legacy）；MCP 服务退出时先闩锁并中止在途工具调用，再回收子进程，退出期间不再派生新子进程。
  - **原生通道的终端进度**：Windows 原生 `McuCompilerDll` 通道（多 WCH-Link `index ≥ 1` 或单探针自动原生路由）的单设备下载与电源操作改为在 `mrvc-flash` 终端任务中显示目标、固件、参数与各阶段进度（与 OpenOCD 索引 0 下载同样的专用面板）；PowerShell 桥的进度行与最终 JSON 结果分离（结果解析不变），脚本首行不再混入 `SetDllDirectory` 的布尔返回值。批量下载（Download to All WCH-Links）同样逐台在 `mrvc-flash` 终端中输出：带 `[i/N]` 步标签、仅第一台清屏、后续追加，原生通道的阶段行同时写入 Download All 输出面板。

## V0.4.0（2026-12-15）

- **MCP 烧录凭据：烧录脚本的 SHA-256 改为对转小写后的脚本内容计算**：
  - 扩展手动下载与 MCP 客户端常把同一工程路径拼成不同大小写（例如盘符 `f:` 与 `F:`——VS Code 的工作区路径盘符恒为小写），而凭据里的脚本哈希取的是生成脚本的原始字节，脚本内嵌固件路径，以致参数相同却被判为计划不一致。现在计算该哈希前先把脚本文本统一转为小写（脚本文件本身不变；Windows 上先按系统代码页解码，不破坏双字节编码的字符），路径拼写的大小写不再影响指纹。固件路径本身仍由凭据的路径字段绑定（Windows 不区分大小写，Linux/macOS 区分）；`.template` 与 board cfg 的内容哈希不变，仍精确比对。
  - 拒绝消息现在**点名不一致的字段**（如 `differing: address, script`）并附脚本哈希缩写——此前回列的两份计划描述里路径是折叠后的，仅脚本不同时看上去完全一样；仅脚本不一致时列出常见原因（固件基址/链接脚本变更、旧版凭据或扩展/MCP 版本不一致）并提示重新手动下载（必要时重新导出 MCP 服务器）。
  - 本版之前写下的凭据记录的是原始大小写脚本的哈希：当脚本含大写字母或扩展与独立导出的 MCP 服务器副本版本不一致时，`mrvc_flash` 会因 `script` 不一致被拒绝——升级后在扩展里**重新手动下载一次**，并**重新导出正在使用的 MCP 服务器副本**即可恢复；损坏或不可读的 `flash-verified.json` / `power-verified.json` 现统一归为 `corrupt`（烧录侧门禁归 `stale`）而非 `missing`/“尚未验证”。
- **MCP 新增新建工程能力（两个工具，二十七个 → 二十九个）**：
  - `mrvc_list_project_templates`（只读）：列出 MRS 安装自带的新建工程模板，按系列 → RTOS → 芯片分组；`series`/`rtos` 按名称匹配（Windows 不区分大小写），`chip` 支持不区分大小写子串过滤，未命中时回列可用项。
  - `mrvc_create_project`：按系列/RTOS/芯片选模板，在调用方给定的绝对路径下新建工程目录（与扩展新建向导同一套核心流程，`artifactType=lib` 建静态库工程；改写保存失败时如实回报 `artifactType="exe"` 并附 `warning`，模板 `.cproject` 本身不可读时创建失败并清理）；只新建目录、从不覆盖（工程名跨平台统一拒绝尾点、纯点与保留设备名，Windows 上同步拒绝无盘符根相对 `parentDir` 及含尾点/纯点/保留设备名的路径段，防 Win32 归一化覆盖既有工程），名称非法、模板未知或参数不全时不动磁盘，失败时清理半成品目录；扩展新建工程向导同步上述名称首步校验规则与提示文案，并在位置输入中去掉末尾分隔符与首尾空白（裸盘符如 `C:` 归一为 `C:\`）；创建走进程内串行互斥，建出的工程可直接被 `mrvc_build` 等既有工具识别。
- **MCP 烧录：未验证时可由用户确认后强制烧录**：
  - `mrvc_flash` 在没有有效验证凭据时（凭据缺失、已失效、旧格式，或与本次参数不一致），拒绝消息升级为**需要用户确认**：返回体带 `needsUserConfirmation`、`unverified` 原因与本次烧录参数摘要，并给出两条出路——在扩展里手动下载一次生成凭据，或经用户明确同意后带 `force: true` 重新调用。
  - **强制烧录成功后同样写入验证凭据**，之后同参数的静默烧录不再提示；强制烧录失败不写凭据，且 `mismatch`/`legacy` 强制路径不再误回旧凭据 `verifiedBy`；凭据有效且与本次参数一致时 `force` 不产生任何效果。`force` 由 AI 客户端在征得用户同意后传递。
- **C/C++ IntelliSense 索引收敛与代码跳转加速（0.4.0）**：
  - `c_cpp_properties.json` 移除无边界的 `${workspaceFolder}/**` 递归通配符，改为精确输出已加载工程的 `-I`/`-isystem`（含双 token 形态的 picolibc 头目录）与工程根，并显式写入 `browse: { path: [...], limitSymbolsToIncludedHeaders: true }`（覆盖各已加载工程的非输出源码子目录、非递归工程根 `<root>/*`、链接目录与包含目录，跳过 `obj/` 等配置输出目录与无关目录；工具链解析失败的工程仍保留非输出子目录与显式 `-I`/`-isystem` 外部包含目录兜底，多根工作区中不含 MRS 工程的工作区文件夹（含主文件夹）继续保留其自身 `${workspaceFolder}/**` 与浏览根兜底）；编译数据库现按 `mrvc.toolchain` 设置解析工具链，强制工具链时 IntelliSense 与构建保持一致。
  - 编辑器切换上下文优先保持当前活动上下文（F12 跳入多工程共享的 `SRC/` 驱动文件时不再覆写 `_active.json` 触发 `cpptools` 来回重解析），跨工程切换增加 250 ms 防抖（无归属文件或点击解决方案根节点不取消待执行切换）；仅切换活动工程或常规构建结束不再全量重扫全部工程，改为仅在工程/配置/工具链设置/源文件增删变化（或异常工程构建恢复）时刷新；`ensureIntellisenseConfig` 增按工程增量缓存（`IntellisenseCache` + 作用域失效，百工程工作区修改单工程或增删单源文件仅重扫受影响工程）与按工程分片的异步化（工程之间按 16 ms 时间片让出主线程，大工作区冷启动与全局工具链切换期间界面保持响应；新的刷新请求可取消尚未落盘的旧轮次）；`.s`/`.S` 符号跳转（`asmNavigation`）缓存工程扫描结果与 `.ld`/兄弟 `.S` 符号表（按 `mtime/ctime/size/ino` 与打开文档对象+版本失效，LRU 有界淘汰），并与汇编置灰共用属主判定（支持 `.cproject` 隐式链接目录，无属主或无活动工程的歧义共享文件不猜测跨工程 `.ld`）；`.vscode/mrvc/cc/*.json` 改紧凑 JSON。
- **汇编预处理行完整着色（0.4.0，用户报告）**：`.s/.S` 里的 C 预处理器行此前只给指令前缀打一个 `meta.preprocessor` 作用域——主流主题对它没有颜色规则，前缀实际上不着色，`#if` 后面的宏名更完全不解析。现在条件编译行（`#if`/`#ifdef`/`#ifndef`/`#elif`/`#elifdef`/`#elifndef`）整行解析：指令关键字、`defined` 运算符与表达式里的宏名各有作用域；`#else`/`#endif`、`#define`/`#undef`（含宏名）、`#include`/`#include_next`、`#pragma`/`#line`/`#error`/`#warning` 同样识别。作用域名与 C/C++ 语法同族，任何主题都按它给 C 预处理器行的方式着色；以反斜杠续行的条件表达式保持解析（`//` 行注释末尾反斜杠按 C 续行语义在顶层与条件编译行内均保持注释作用域，不泄漏宏/代码作用域到下一行）；`#` 开头的注释行仍是注释（只匹配完整的指令字，大小写与 cpp 一致）。
- **汇编条件编译按工程宏求值，未启用的分支置灰（0.4.0，用户裁决）**：`.s/.S` 里的 `#if`/`#ifdef`/`#ifndef`/`#elif…`/`#else` 现在按工程**汇编器**的定义符号（`-D`）与取消定义（`-U`，活动配置）加文件内的 `#define`/`#undef` 求值，未选中的分支连同开头的那条指令整段降低不透明度（默认 0.55，与 C/C++ 扩展给未激活代码置灰的观感一致），`#endif` 不置灰。表达式支持 `defined`、整数（十进制/十六进制/八进制/二进制）与全部 C 算术、关系、逻辑、三目运算，宏可链式展开。**拿不准就不置灰**：文件不属于任何已加载工程（或尚未打开 MRVC 视图完成发现、或无活动工程且多工程共享同一链接文件）、汇编器关闭了预处理、或任一进入汇编命令行的自由文本选项（含 `target/optimization/warnings/debugging/assembler` 及 `-Wp,`/引号/`-x assembler`/`-fpreprocessed`/`-traditional-cpp`）夹带 `-D`/`-U`/`--define-macro`/`--undefine-macro` 时整文件不置灰；条件取决于编译器内建宏（`__` 开头及 rv64 的 `_LP64`）、`#include` 头文件或 `-include`/`--include`/`-imacros`/`--imacros` 预包含可能改写的宏（头文件不读取：生效的 `#include` 之后，以及带预包含的文件从头开始，此前由工程 `-D`/`-U` 与文件内 `#define`/`#undef` 确立的宏一律按未知处理，只有其后的 `#define`/`#undef` 才重新参与求值；位于未启用分支内的 `#include` 不计）、函数式宏、字符常量与带 `u`/`U` 后缀或超出有符号 64 位范围的整数（GCC 在 RISC-V 上把字符常量按无符号参与运算，不做无符号语义建模）、除零与语法错误——这些条件块一律保持原样。新增设置 `mrvc.asm.dimInactive`（默认开）与 `mrvc.asm.inactiveOpacity`。`#elifdef`/`#elifndef` 与 `#if`/`#ifdef` 同等地按标准条件分支参与着色与求值，不随工程所用工具链版本降级（旧工具链不认这两个指令时，界面仍按条件分支显示）。
- **汇编指示符补全（0.4.0，用户核对）**：汇编语法此前收录 75 个 GNU as 指示符，现两张指示符名单扩充至 168 个名称（数据类 57 个、控制类 111 个；其中 166 个为随附工具链 GCC8/GCC12/GCC15 汇编器实测接受，另 2 个为兼容保留）：数据类补 `.int`/`.hword`/`.octa`/`.single`/`.float16`/`.fill`/`.string8`…`.string64`/`.dtprelword`/`.dtpreldword`/`.dc.*`/`.dcb.*`/`.ds.*`；控制类补 `.abort`/`.err`/`.errif`/`.error`/`.warning`/`.fail`、`.ifeq`…`.ifnotdef` 条件汇编、`.irp`/`.irpc`/`.rept`/`.endr`/`.exitm`/`.purgem`、`.hidden`/`.internal`/`.protected`/`.weakref`/`.variant_cc`/`.common`、`.org`/`.offset`/`.struct`、`.line`/`.loc`/`.stabd`/`.stabn`/`.stabs` 等调试与列表控制指示符；并新增此前完全没有的 `.cfi_*` 调用帧信息家族（编译器输出里大量出现，按家族模式匹配，目标架构专属成员同样着色）。两类指示符沿用既有的 `storage.type`/`storage.modifier` 作用域，颜色不变。
- **汇编语言关联：识别工作区设置里嵌套形式的 `files.associations`（0.4.0）**：手写的 `.vscode/settings.json` 若把语言关联写成嵌套对象（`files` 对象内的 `associations`），此前只按顶层点分键读取既有条目，嵌套对象被当作空值，于是另外写入了一个新的顶层 `files.associations` 键——编辑器对同一设置的两处定义按「文件中靠后者生效」解析，原有嵌套关联被整体架空（打开的汇编文件退回其他扩展的语言模式）。现在按编辑器实际生效的形式读取（两处定义并存时以靠后的顶层键为准；生效形式被手改成数组等无法识别的形状或 `files` 非对象时仍如实上报且不动文件），写入时把受管的条目直接合并进已存在的嵌套对象内部（JSONC 中的单条 `null` 关联值按空位替换为目标语言，不产生混合对），不再产生第二个顶层定义；带注释的设置文件里注释、布局与未受管的兄弟条目原样保留。无论嵌套还是点分形式，「任何已有值都意味着放手」的规则不变。
- **工作区语言关联写入：修复单行对象被写坏的问题（0.4.0）**：带注释的 `.vscode/settings.json` 里，语言关联对象写成一行且右花括号前没有空格（如 `{"*.S":"riscv"}`）时，追加条目所用的分隔逗号会被放到新条目之后，整个文件不再能解析（工作区设置随之全部失效）；顶层键、嵌套对象与整份文件写成一行三种情况都已修正，写入后文件保持可解析，原有条目与注释不动。

## V0.3.9（2026-12-05）

- **内置 AI 技能包 `mrvc-skills` 与 MCP 导出安全闭环**：
  - 将面向 MounRiver Studio / MRVC 的 AI 技能包整合更名为 `mrvc-skills/`（包含 `SKILL.md`、`references/` 下的构建/工程格式/安装布局/烧录调试/踩坑清单/`mrvc-mcp` 二十七工具指引，以及 `scripts/mrs2.py`），随扩展 VSIX 一并打包；执行 **Export AI MCP Server（导出 AI MCP 服务器）** 时自动将 `mrvc-skills/` 同步导出到目标目录（过滤点目录、`__pycache__` 与 `*.pyc`）。
  - 导出目录（经真实路径解析，兼容 junction/符号链接目标）引入 `.mrvc-export.lock` 跨进程互斥锁（30 分钟租期并在同步阶段显式续租），锁内复核 foreign/降级覆盖确认；导出顺序统一为「预读全部载荷 → 写入载荷 → 清理已移除的旧技能文件 → 提交 `package.json` 标记 → 写入 `README.md`」，并在 `mrvc.skillFiles` 记录导出的技能清单。
  - 清理旧技能文件前逐级执行 `lstat`（`plainChain`）与 `realpathSync.native` 包含性核验，绝不跟随 junction/符号链接越界删除；结合真实路径与 bigint `dev:ino` 物理身份防止 Windows/macOS 及大小写不敏感挂载上仅大小写改名（如 `SKILL.md` → `skill.md`）被误删；单次 `unlink` 失败（如 `EBUSY`/`EACCES`）会中止提交新标记并保留旧清单供下次重试；从无 `skillFiles` 的旧版导出首次升级时保守保留原有未追踪文件并给出明确提示。
- **跨进程 WCH-Link 硬件锁、双向门禁与掉电复位/下载可靠性加固**：
  - 新增跨进程续租咨询锁 `src/core/linkLock.ts`（默认 `~/.mrvc/link-op.lock`，支持 `MRVC_LINK_LOCK_PATH` 覆盖）：统一互斥扩展下载、掉电复位（`powerOffReset`）、属性页 WCH-Link 硬件操作（`dlOp`）、`WCH-LinkUtility` 启动任务以及 MCP 侧 4 个硬件工具（`mrvc_flash`、`mrvc_power_off_reset`、`mrvc_set_power_output`、`mrvc_check_wchlink_firmware`）；锁实现支持活锁定时续租、空/半写锁 5 秒宽限与写失败即时回收/回拨 `mtime`、不可读文件瞬态等待预算、`takeStaleLock` 原子搬离+占位核对、`createLock` 暂存屏障防回收窗口双持有、`makeHandle.release` 预检防误删新持有者锁，以及死进程/旧格式锁 PID 复用判定；扩展侧按 `held`（附持有者/PID）与 `symlink`/`io_error` 区分错误提示。
  - **构建与链路双向门禁**：VS Code 侧构建/清理/删除/单文件编译、With-MRS 构建（`beginExternalBuild`/`anyBuildActive`）与 MCP 构建/清理/重构类工具只读探测跨进程链路锁（烧录/复位期间拒绝，`WCH-LinkUtility` 会话不提升 `linkOpDepth` 且对构建门禁豁免）；下载入口与同窗口构建互相拒绝；Clean All / Clean Solution 占用单构建守卫，Build All 在重载/生成 makefile 前即占守卫；固件升级弹窗选择打开 `WCH-LinkUtility` 时在下载锁释放后接力启动并持锁至其退出。
  - **掉电复位/电源恢复与日志迁移**：扩展与 MCP 四条电源路径在 OFF 阶段失败/取消/重试耗尽（含日志不可写导致 verdict 失败但 OpenOCD 已断电的路径）、`powerOffDelayMs` 等待窗口及主下载任务取消或非零退出时，均尽力执行 ON 恢复 pass 并按原因（`cancelled`/`failed`/`aborted`）提示；电源日志迁移至 `.vscode/mrvc/power/`（目录经逐级 `lstat`/`realpath` 守卫创建，链上出现 junction/符号链接、目标文件为链接/硬链接或不可创建时回退私有临时目录，绝不写入工程外，并写入 `.vscode/mrvc/.gitignore`），同时将 `*.expand` 与旧电源日志纳入输出归属，解决 `mrvc_delete_output` 被自身日志误拒的问题。
- **构建期注入防护、Makefile 转义与单文件编译修复**：
  - **构建期命令注入拦截**：`escapeMakeDollars` 经 `makeFunctionProblem` 拒绝 defines/选项中的 make 函数调用（`$(shell …)`、`$(eval …)`、`$(call …)` 等；按连续 `$` 段的奇偶判定 make 引用，`$$$(shell …)` 同样拒绝），仅放行合法变量引用、`$(@)` 与替换引用（选项文本连 `$$(...)` 也拒绝——make 折叠后由配方 shell 做命令替换，`$${a$(shell …)}`、`$${x:-$$(cmd)}` 一类嵌套写法同样拦下；build-step 脚本中合法的 `$$(date)` 仍保留）；`-D`/`-U` 值拒绝 `; & | < >`、反引号与换行；扫描到的源文件/目录与链接名含 `$`/反引号在生成期拒绝；MCP list 选项写入同步校验（放行 `${workspace_loc:…}` 宏；`userObjects`/`linkedLibs`/`libSearchPaths` 同步拒绝 `$$(`）。
  - **Pre-build 时序与多行配方**：配置 Pre-build 步骤时生成独立 `pre-build` 与 `main-build` 目标并在 `all` 中先执行 `pre-build`（不再吞掉失败）；多行 pre/postbuild 命令与 announce 按行生成配方，单行保持与 golden 字节一致。
  - **特殊字符转义、依赖文件与任务包装**：`ESC` 补全 `#` 转义；显式规则拆分为目标侧 `ESC_RULE_TARGET`（`% → \%`）与前置条件 / `SECONDARY_*` / `clean` 侧 `ESC`（保留裸 `%`），含 `%` 的源目录回退为逐文件显式规则；配方内裸用户 `$` 改用 `\$$` 双层转义（单引号内为 `$$`，反斜杠紧邻 `$` 拒绝）；含 `#`/`%` 文件名的依赖目标改用 `-MQ"$(subst %,\%,$(@))"`（普通文件名保留 `-MT"$(@)"` 维持 golden 一致性），确保二次构建与增量依赖正常；Windows 任务包装改用 `/d /c ""<cmd>""` 兼容含 `&<>()@^|` 的 `%TEMP%`，POSIX 包装改用 `awk`（`ENVIRON` 传根路径，兼容反斜杠与换行）。
  - **构建身份与名称全链路校验**：`validateBuildIdentityField`、属性页 Apply（落盘并重基线 `trim()` 规范值，`artifactName` 空白回退 `${ProjName}`，保存后复核 `outputPrefix` 落盘）、MCP `mrvc_set_config_option`（放行精确 `${ProjName}`）、`renameProject`、`newProject` 与 makefile 生成器统一拦截 `=`、`:`、`&`、`;`、`$`、反引号、单引号等非法字符。
  - **单文件编译修复**：MCP `mrvc_compile_file` 改用无 shell 引号、不翻倍 `%` 的 `singleFileSpawnArg`，并在 Windows 上按磁盘逐段规范化逻辑路径大小写（链接段用链接键名），消除 `No rule` 或旧 `.o` 假成功；`singleFileMakeArg` 与 `singleFileSpawnArg` 统一拒绝空串、NUL、首 `-` 与 `=`；单文件与非活动配置构建记录按工程唯一化。
- **CMake 导出保真度与安全加固**：
  - `forExport` 将 `-T` 链接脚本、`-L` 搜索路径与 `-Wl,-Map` 映射到导出树相对路径并锚定 `${CMAKE_CURRENT_SOURCE_DIR}`；位于配置输出目录内的 `USER_OBJS`/`-T`/`-L` 由导出命令显式复制（不跟随链接）；C++ 工程改用 `cppLinkerOptions`，补齐 `USER_OBJS` 与 WCH 辅助库（`-lIQmath_RV32`/`-lprintf` 等）；`TARGET_ARTIFACT` 纳入 `outputPrefix` 与 `artifactExtension`；强制包含锚定 `${CMAKE_CURRENT_SOURCE_DIR}`，objcopy 受 `createFlash` 门控，print-size 复用 MRS 参数；所有写入值拒绝反引号；复制过滤与扫描同源（跳过点号目录与 `.project`/`.cproject`/`*.wvproj`，点号 junction 直接跳过，保留点号文件并按配置名/realpath 跳过根输出目录）；`buildCMakeContent` 的 `esc()` 对每个插值复用同一 make 门禁（make 函数、非普通变量引用、`$$(` 命令替换），导出树经 make/sh 构建时不再执行工程数据，普通 `$(VAR)` 引用仍可导出。
- **工程模型、排除表、输出清理与配置管理修复**：
  - **排除表与扫描一致性**：根目录单文件 Exclude→Include 不再生成非法 `<entry>`（修复 `scanSources` 恒报 `ENOTDIR`）；顶层命名文件夹 Exclude→Include 经受包含性守卫的 `.vscode/mrvc/excluded-entries.json` 恢复原 `excluding`（EVT 双 startup 场景）；root entry 仅按完整逻辑路径删 token；`isLogicExcluded` 与 `exclusionFsPaths` 重写为覆盖式嵌套命名 entry 模型，与实际扫描一致；Exclude/Include 单次 fresh 加载完成判定与写入；`excluded-entries.json` 校验文件自身（拒绝符号链接、`nlink>1` 硬链接、realpath 越界）并写入 `.gitignore`。
  - **共享输出目录清理与历史锁加固**：新增 `activeDirSharedOutput` 按 `realpathSync.native` 合并共享同一物理输出目录的所有配置镜像保留名单与归属 target（兄弟配置无法加载时 fail-closed 报错）；makefile 缺失时允许凭 `output-history.json` 记录或目录 owned 标记确立归属；历史锁将 Windows 删除挂起窗口的 `EPERM`/`EACCES`/`EBUSY` 视作占用并进入有界等待，并发 `mkdir` `EEXIST` 继续校验，无硬链接卷 stale claim 用 `COPYFILE_EXCL` 非覆盖还原。
  - **配置管理、链接目录与 C↔C++ 切换**：`configSwitch` 写路径与属性页 Manage 读路径均传 `repairProject: false`（不捎带自动修复无关陈旧链接）；`copyFrom` 失配报错并返回实际 `copiedFrom`；仅大小写重命名配置放行；切换配置后重载新活动配置再写 `.template Target Path`；新增/移除链接目录遍历全部配置写入 include 且 C++ 工程同步更新 `cpp.compiler.include.paths`；`setProjectCpp` 先完成全部配置镜像保存再翻 `ccnature` 并拆块独立回滚 `.cproject`/`.project`；`optionEnum` 正确处理 `iso9899.1994090` 等带点 id；严格 XML 声明/属性文法收紧；审计遍历全部 `<cconfiguration>` 并按配置名定位修复。
- **MCP 协议、工具与安装解析增强**：
  - `resolveInstall` 两侧统一 `path.resolve` 折叠比较并支持资源层子路径，修复 Windows 正斜杠/尾分隔符/`\.` 被误判无效；`mrvc_audit_project` 将 `.cproject` 加载失败归入可修复 `project-xml` finding，`ok` 仅按可修复项计数判定；`mrvc_generate_intellisense_db` 统一经包含性/非链接校验与原子改名写盘；`mrvc_power_off_reset`/`mrvc_set_power_output` 严格校验电压仅限 `3v3`/`5v`；备份目录戳加入毫秒+序号防同秒冲突；无 `<cconfiguration>` 包裹的 `.cproject` 回退配置 0。
  - MCP 服务器仅对带 `id` 的请求应答，`initialize` 固定应答受支持协议版本，支持 `notifications/cancelled` 经 `AsyncLocalStorage` 取消并终止子进程树，Windows 超时采用 `taskkill /PID /T /F` 清理整棵进程树。
- **属性页、同步页、宏/汇编分析与扩展稳定性修复**：
  - **属性页与同步页**：脏页确认由 `window.confirm()`（VS Code webview 沙箱恒返回 `false`）改为页内异步确认层（Discard/Cancel/Escape）；属性页与同步页共享 `readBool`，`createflash` 缺省按开启渲染同步、`createlisting`/`printsize` 缺省与 `Cproject` 模型一致；Query Linked MCU 仅在 `initState ok` 时映射型号且无 `chipId` 也可查询；工程树深层目录 `rel` 保持 POSIX 可展开；芯片身份变化后刷新 `DL_CTX`；含字面 `}` 的合法路径放行。
  - **With-MRS 校验与工具链**：MRS3 识别 `Clean Finished`/`Clean Failed.`（失败标记优先于通过标记，干净失败返回独立状态 `clean-failed`）；扩展宿主关闭时的 `Canceled` 噪声不再误判崩溃；MRS 超时设置经 `Number.isFinite` 校验并钳制 `[30, 3600]` 秒；`selectInstall` 的 detected 候选先经启动门槛校验，安装门禁的「使用检测到的安装 / 交换两者 / 固定代次」写设置失败（只读设置、企业策略）时明确报错而非按钮看似无响应，「交换两者」按事务执行、一侧失败时回滚两侧原值；异常自定义工具链目录不再打断 `getInstall`；MRS 终端 ready 行加引号；clean 包装写失败不中断整批。
  - **宏、汇编跳转、调用分析与文件操作**：`convertLogicToFullPath` 补全裸 `${project}`、`${project}\...`、`${workspace_loc:/${ProjName}\...}`、file URI UNC/POSIX 绝对路径往返、`PARENT-N` 64 层上限与空段回退，宏反斜杠归一化按 `win32` 门控；汇编块注释状态机跳过字符串与行注释，相对/盘符相对 `-I` 按工程与构建目录解析（排除 UNC 误判）；C++ 调用分析支持 `operator new`/成员函数/转换运算符限定名解析并跨 TU 去重；工程发现跟随 junction 并防环；树右键搜索的范围路径含未配对 `{` 时跳过该路径并告警（避免 VS Code 把整个范围列表解析成一个损坏的 glob）；文件改名改用 `lstatSync`（悬空链接视为已存在），仅大小写改名仅在 `realpathSync.native` 物理同一时放行（防止区分大小写目录覆盖同名文件）；`preferredColor.json` 损坏拒绝静默重写；解决方案激活加载、`parseSolution` 与 `recoverSolutionPath` 区分「加载失败」与「设置写入失败」并异步捕获 `updateMrsSetting` 拒绝；新建工程失败统一清理，安装不含 SDK 模板树（纯工具链/精简 IDE）时明确提示原因而非停在空选择框；SDI 监视器补并发守卫与断开/失败关闭事件；`i18n.ts` 的 `t()` 改为单遍占位符替换并补齐缺失词条。
- **构建 / 重编译性能优化**：
  - **源码扫描**：`walk` 改为每个目录一次 `realpathSync.native`（原先每个源文件一次；8000 文件/400 目录实测扫描 3.0 s → 0.24 s），每逻辑目录用折叠名 `Set` 去重（取代 O(n²) 的 `arr.some`），excluding token 与命名 entry 前缀预折叠，文件级过滤资源只查精确项（另含 folder 型过滤与同名单文件的自匹配）；链接子工程 `configurationNames` 按目标 `.cproject` 的内容 SHA-256 缓存（同尺寸、同 mtime 改写也能识别），`unscannableLinkedTarget` 改用 O(1) 的 `opendir` 探测。
  - **候选输出复用**：`GenerateResult` 新增 `outputs`（由生成时那次扫描直接派生，与 `buildOutputFiles` 集合逐项一致）；单工程 Build/Rebuild、Build All、多配置 rebuild、MCP 构建全部复用，不再为候选输出做第二次全量扫描。
  - **输出历史**：生成器对写入的编码 Buffer 直接计算 SHA-256（不再回读 mk 文件）；`recordBuildOutputs` 先比较 mtime/size，仅在两者相同时才读内容校验，内容变化时只读一次并直接提交新哈希；`recordWrittenFiles` 在历史完全未变化、已证明归属且盘上文件仍完好时跳过整份 JSON 重写（外部删除/截断自动回退重写自愈，跳过时仍确认并修复 `.gitignore` 条目）；`recordDirOwned` 的跳过分支同样复核完整性与 `.gitignore`；`output-history.json` 改紧凑 JSON。
  - **构建竞态**：`runInner` / `compileFileInner` 在生成 makefile 前固定本次 `buildDir`，rebuild 的 clean 阶段发生外部配置切换时，wrapper、任务目录、构建前快照与历史记录仍落在同一输出目录；Build All / Build Solution 的成员构建同样固定 `buildDir`；Build And Download 固定构建前的 `cproject`/`template` 快照，下载时不再因 make 期间的外部配置切换而解析到另一配置目录的旧固件。
  - **刷新竞态**：构建/重编译/单文件编译结束后的静默刷新显式传入本次工程，不再依赖可能已被其他流程改写的 `store.active`。
  - **IntelliSense / 工程树 / 工程模型**：`buildCompileEntries` 的 `-D/-U/-I/-isystem` 按语言各计算一次（原每文件重算并对每条 include 做 `existsSync`）；工程树排序对每个条目只求一次排除状态（原比较器两边各求一次）；`Cproject.sourceEntries` / `configurationNames` / `configurationElements` 实例级缓存，并在 `excludeResource`/`includeResource` 中失效。
- **测试与开发工具可移植性**：`tools/` 下回归套件统一经 `tools/test-env.js` 解析真实工程语料与 MounRiver 安装（`MRVC_TEST_EVT_ROOT` / `MRVC_TEST_<家族>_EVT` / `MRVC_TEST_MRS2` / `MRVC_TEST_MRS3` / `MRVC_TEST_MAKE` 环境变量契约，见 README「开发」节）：任意电脑可直接运行，缺失语料或安装的套件打印 `SKIP` 并以 0 退出，不再因开发机固定路径产生假失败；显式变量指向无效路径时直接生效而不静默回退，MRS 安装按 WCH 组件清单与 `product.json`/启动器代次校验。全树批量回归可离线执行，并修复镜像工程的 `.project` 未按改写后内容序列化、导致链接改写丢失的问题；`build-all` / `restore-goldens` 必须显式给出隔离副本路径（无参运行直接拒绝，防误改真实工程树），`golden-check` 零比对与批测零工程不再视为通过。

## V0.3.8（2026-11-28）

- **构建输出目录清理安全加固（0.3.8 审查闭环）**：Print Size 目标改为 `.PHONY: mrvc-print-size` 且不再被 `clean` / 输出清理误删（对升级前旧 makefile 的 `clean`/`rebuild` 自动附加 `SECONDARY_SIZE=` 保护已有 `.siz` 报告）；新增工程外持久化 `.vscode/mrvc/output-history.json`（记录 SHA-256 写入历史与 ANSI 编码、原子写入、owner-safe 跨进程文件锁及原子 stale claim 防并发丢更新、历史损坏 fail-closed 保护与只追加 `.gitignore` 同时忽略 `output-history.json`/`output-history.lock`/`output-history.lock.stale.*`；`.vscode/mrvc/.gitignore` 写入确认失败时，`outputHistory` 与 `flashAck` 均 fail-closed 拒绝落盘未受保护的历史/凭据文件，下载/掉电复位凭据未保存时给出非阻塞 `receiptNotSaved` 警告提示，不影响已完成的硬件操作），用户外部编辑过的构建产物或改名/废弃源文件的历史残留均按 SHA-256 核验并拒绝误删；执行阶段在哈希校验后、`unlinkSync` 前即时二次复核中间子目录 `lstatSync`/`realpathSync.native` 防中间 junction/symlink 逃逸并记录纯 Node 路径 API 残余边界；`.vscode` 元数据写入（`outputHistory`/`flashAck`/`intellisense`/`asmAssociations`）统一校验包含性与非链接，并以临时文件+改名的原子方式落盘（`intellisense` 原子写入 `.vscode/settings.json` / `c_cpp_properties.json` 前校验可写性并在非 Windows 平台保留既有文件权限位，避免覆写只读文件或放宽 `0600` 权限）——Windows 上改名遇 EPERM/EBUSY/EACCES 短暂重试（最多 4 次×10ms）后按尽力而为放弃：凭据回执写入失败不影响已完成的下载，失败清理临时文件、既有凭据原样保留；跨进程历史锁最长同步等待 1 秒（慢盘/网络目录下会短暂阻塞界面线程的已知边界）；`scanSources`/工程树/单文件编译/MCP 排除接口将输出目录排除精确限定在工程根顶层配置目录及指向子工程的链接目录顶层配置目录（不误伤 `User/obj` 等源码子目录），并按目录类型校验路径（避免误拒与非活动配置同名的根级源文件），同时补齐入口拦截。
- **AI / MCP Server 扩至二十七个工具（0.3.8 批六，写面向补齐）**：在上批写工具的基础上按六组扩展——
  - **排除表写**：`mrvc_set_build_exclusion`——Exclude/Include From Build 的 MCP 化，path 取逻辑路径（工程相对或 `链接名/子路径`），与工程树同语义：排除带命名 sourceEntry 的顶层目录先移除该 entry（root token 与命名 entry 并存只是 CDT re-include 标记）、include 反向重建；`check` 只读回排除态与排除表。
  - **链接目录改目标**：`mrvc_change_linked_folder_target`——locationURI 改写为 PARENT-N-PROJECT_LOC 宏形态，链接名不动（.cproject 引用按名继续有效）；自环/祖先/越界目标拒绝，目标不可读在响应带 warning。
  - **审计修复执行**：`mrvc_repair_project`——enum 缺 value 选项删除、.template Address 异常清空；`includeStaleLinks:true` 时陈旧链接在就近祖先层级找得到原目标即改写为宏形态（找不到的回列不臆造）——build 的陈旧链接拒绝由此闭环为 AI 自服务修复。
  - **属性页字段扩批一（`mrvc_set_config_option` 增 14 个 field）**：警告开关（all/extras）、gc-sections、函数/数据分节、LTO、调试级别（含真实 default 档）、C/C++ 方言、USER_OBJS、链接库、库搜索路径、产物名与输出前缀（构建身份，产物名变更时响应提示复核下载 Target Path）；方言不接受 "default"（枚举值清空系受保护空操作——MRS 读取崩溃守卫）。
  - **工程级操作**：`mrvc_rename_project`（.project/调试 launch 改名/.wvproj 标记/.template Target Path 跟随）、`mrvc_switch_project_type`（C↔C++：nature + 选项全覆盖镜像 + C++ inputType；非纯 nature 切换）、`mrvc_compile_file`（编译单个文件，make 单目标，已排除/未知后缀/纯 C 工程 C++ 文件/陈旧链接拒绝）、`mrvc_delete_output`（删除输出目录四命令合一：active/all + keepImages 只留 hex/bin）。
  - **硬件辅助两具**：`mrvc_set_power_output`（电源轨立即切换 off→延时→on，门禁=扩展手动 Power-Off Reset 凭据 + 链接型号门；语义为立即生效、不做会话 latch）、`mrvc_check_wchlink_firmware`（链接固件只读检测，upgrade-needed 附 WCH-LinkUtility 指引）。
  - **With-MRS 构建三态与 mrsValidate 深度校验本批不做**（需新写无头 MRS 会话模块，裁决缓议）。写保护壳同步扩列：`*.launch` 入备份/还原事务（工程重命名覆盖）。
  - **守卫与语义收紧（并入以上工具实现）**：schema 枚举与 handler 同源派生；电源输出凭据按电压逐轨锚定、OpenOCD 与 board 配置绑定已验证计划；`gcSections:false` 对缺省开启选项可落盘关闭（读取按 flags 同源默认）；`linkedLibs`/`userObjects` 按 MRS2 模型裸存，`artifactName`/`outputPrefix` 拒路径分隔符/空白/shell 元字符；工程重命名全套 safe-name 校验（同名空跑、失败清理不误删原名文件）；`mrvc_compile_file` 补三文件契约与已移除文件拒绝；写保护壳的复解析与修复加载不捎带首开自动修复。
- **修复：无打开工程时 `…` 菜单不显示 MRS 工具组（0.3.8，用户报告）**：Windows GUI 工具
  （WCH-LinkUtility / WchIspStudio / TouchKeyTool / WCHGUIDesigner / HexBin Studio /
  COMTransmit / WCHToolKit）的菜单显隐此前还挂着「有已打开工程」的条件——但这七个命令只是
  拉起 MRS 安装内的独立 GUI 工具（命令面板一直可用、与工程无关），没开工程时整组消失属于
  过度门控。现显隐只按安装实际内容（逐工具探测 .exe 在盘 + WCHToolKit 额外要求 MRS3 代次），
  无打开工程照常显示；SDI PRINT 监视器等真正按工程工作的入口保持原门控不变。
- **新增汇编语法高亮（0.3.8，用户点名；此前「先不做」裁决随数据源到位翻转）**：`.s/.S` 内置
  **MRVC 自研** RISC-V 汇编 TextMate 语法（`syntaxes/qingke-risc-v.tmLanguage`，本仓编写，
  随包不携带任何第三方代码、出处说明或许可文件；指令/寄存器/CSR 数据依据开放的 RISC-V ISA
  手册与沁恒青稞内核手册整理）：按 ISA 扩展族逐条枚举指令——基础/A/M/F/D/C、privileged、
  Zicsr/Zifencei/Zicntr、Zba/Zbb/Zbc/Zbs/Zbkb/Zbkx 位操作、Zicbom/oz/op 缓存块、Zicond/Zawrs/
  Zfa/Zfh、标量加密（AES/SHA/SM 全集）与 **RVV 1.0 向量族**（配置/访存/整型与浮点运算/掩码/
  归约/转换逐族规则）、汇编伪指令（la/li/mv/…）；CSR 标准名（machine/supervisor/hypervisor/
  user/debug/PMP/性能计数）、寄存器（通用/ABI/浮点/向量）、GNU 伪指令、重定位、标签/数字/
  字符串/注释（`#` 与 `//` 与 `/* */`）/C 预处理器行；**WCH（青稞）块**：XW 自扩展压缩指令
  c.lbusp/c.lhusp/c.sbsp/c.shsp（c.lbu/c.lhu/c.sb/c.sh 由 C 规则覆盖）+ 17 个 WCH 自定义 CSR 名
  （gintenr/intsyscr/inestcr/corecfgr/cstrcr/cache_strtg_ctlr/cpmpocr/cache_pmp_ovr/cmcr/
  opcache_ctlr/cinfor/meminfo/hw_popdm_addr/memary_cfgr/tcm_rrduty_cfgr/dbgmcu_0/
  mcount_inhibit，出自青稞 V2/V3/V4/V5 手册寄存器表与用户自定义节）与 **V3B 自有指令
  mcpy/mrsl/mrslu/wexti**（块内存拷贝、移位乘法、64bit 提取——手册只写「配合 MRS 编译器」未给
  助记符，现从 WCH SDK 头文件内联汇编补齐）。
  **语言模式名 `mrvc-qingke`（显示名 MRVC QingKe），按文件夹选择启用（opt-in）**：语言贡献只
  注册模式（无 extensions），语法作用域用独立命名空间 `source.mrvc-qingke`（TextMate 语法按
  scopeName 全局索引，共享名会与已装 RISC-V 扩展互相覆盖）。多行 `/* */` 块注释整块着色
  （begin/end 状态规则），指令大小写不敏感，RV64 `*w` 指令与浮点伪指令/转换补齐，符号名内
  的点号不再误染关键字，预处理行只着色指令前缀。MRVC 使能且该文件夹含 MRS 工程时，向工作区
  `.vscode/settings.json` 写入 `files.associations`（`*.s`/`*.S` → mrvc-qingke，JSONC 注释
  逐键保留式合并）；已有任意关联值则完全不写——用户可自行改指其它模式，MRVC 永不回写；不含
  工程的文件夹（多根工作区里的文档/其它架构仓库）一律不碰。纯声明式语法 + 一次性关联写入，
  零激活开销；已装其它 RISC-V 高亮扩展的机器互不影响（语言 id 与 scopeName 都不同、无竞速）。
- **修正：缓存治理两键被拆开写入（0.3.8，用户报告）**：`mrvc.intellisense.cacheSize` 此前
  **单独生效**——schema 默认 5120 在激活时无请自来地落进每个工作区的 `.vscode/settings.json`
  （`C_Cpp.intelliSenseCacheSize: 5120`，cachePath 未设也照写）。现按用户口径改为**整体门禁**：
  cachePath 未设置（或值类型不是字符串）时 **`C_Cpp.intelliSenseCachePath` 与
  `C_Cpp.intelliSenseCacheSize` 两个键都不写**；cachePath 设置后 size 才跟随写入（0 仍是 size
  的单独 opt-out）。两设置项描述同步改写。
- **新增构建产物语法高亮（0.3.8）**：为两类只读构建输出内置两份 **MRVC 自研**（clean-room，
  无第三方归属）TextMate 语法——**objdump 反汇编 / GAS `-Wa,-adhlns` 编译清单**（语言模式
  MRVC Disassembly Listing，作用域 `source.mrvc-lst`）：着色文件横幅、Disassembly of section
  标题、入口地址、机器码、目标标注、重定位表、符号表与 `...` 零块省略行，**指令列直接 include
  `source.mrvc-qingke`**（青稞 XW/V3B 指令、WCH CSR、RVV 与标准 RISC-V 全集零重复维护），
  GAS 清单的 C 源码穿插行只着注释/字符串/数字；**GNU ld `-Map` 链接映射**（语言模式 MRVC
  GNU LD Map，作用域 `source.mrvc-ld-map`）：区块标题、内存区域、输出/输入 section（含跨行
  续行）、`*fill*`、PROVIDE/ASSERT/ALIGN 等脚本函数、`Discarded input sections` 整块弱化、
  目标文件路径（含静态库成员形态）。关联写入器随之改**分组模型**：汇编对保持全有或全无，
  `.lst` 与 `.map` 各自独立判定，每类文件互不牵连：用户改指任一 glob 后该 glob 永不回写、
  其余类型照常获得默认。**`.map` 按用户反馈定案为裸通配 `*.map`**——初版的按工程输出目录
  逐条生成在 EVT 式多工程树里会爆炸成几十行 settings.json 条目；本版同时自动清理早期版本
  写入的按目录条目（仅回收仍指向 mrvc-ld-map 的自有值，用户改指过的一律不动）。
- **新增汇编符号跳转 Go-to-Definition（0.3.8）**：`mrvc-qingke` 模式注册定义跳转——cpptools
  只对 c/cpp/cuda-cpp 提供定义服务、从不覆盖汇编语言模式，这是 `.S` 里 F12 跳不过去的根因；
  MRVC 通过 `vscode.executeWorkspaceSymbolProvider` **桥接 cpptools 已建好的符号库**（不自研
  C 解析器）并叠加自有解析：**链接脚本符号**（活动工程 `.cproject` 的 scriptfile 里
  `_eusrstack = …`/`PROVIDE(...)`/`PROVIDE_HIDDEN(...)` 赋值行，块注释 blank 掉但行号保真）、
  **头文件**（`#include`/`.include` 按当前目录 + assembler/C 的 `-I`/`-isystem` 解析）、**本地
  标签**（含 GAS 数字标签 `1b` 向上 / `1f` 向下、`.equ`/`.set`/`.equiv`/`.eqv`、`#define`）与
  **同工程其它 .s/.S 的全局标签**（含链接目录）。**多工程防串跳**：按 `logicPathOf` 找归属工程
  （轻量路径运算，不用整树扫描），本工程 `.c` 定义排最前、`.h` 次之、外工程垫底（EVT 几十个
  例程重复定义 `main`/`SystemInit`/中断服务的典型痛点），光标所在行的 `.weak` 自引用被剔除；
  注释（`#` 与 `//`，预处理行除外）、寄存器（含浮点 ABI 名）、立即数与零操作数助记符不触发查询；
  跨行 `/* */` 注释横幅内的字词同样不触发。cpptools 未装或建库未完成时 `.ld`/头文件/本地标签
  照常可用，查询为空静默返回；cpptools 的函数符号名带参数括号（`SystemInit(void)` 形态），
  排名器剥离参数列表再比对（类限定符保留——成员符号不冒答全局同名函数）。`package.json`
  增 `onLanguage:mrvc-qingke` 激活事件——该模式只由 MRVC 写入关联的 MRS 文件夹携带，打开
  `.S` 即懒激活，无需先点开 MRVC 视图；懒激活后的首次 F12 自动先完成轻量工程发现（重的
  IntelliSense 建库链不阻塞跳转）。
- **工程树 `…` 菜单调整（0.3.8，用户要求）**：**Search in All Projects** 单独成组、置于
  **Build All Projects** 之上，并绑定快捷键 **Ctrl+Shift+H**（与 Search in Project 的 Ctrl+H
  同一 `mrvc.hasActiveProject` 门控——活动工程存在时生效，未激活时不抢占系统默认键）；
  其余菜单组编号顺延为 1_build / 2_delete / 3_sync / 4_tools / 5_settings（原先空缺的
  编号补齐，各组相对顺序不变——Export AI MCP Server 仍在 Clear C/C++ IntelliSense Cache
  之上）。
- **修正：链接目录写工具不再捎带修复无关的陈旧链接（0.3.8，复审 P2-1）**：`mrvc_add_linked_folder` /
  `mrvc_remove_linked_folder` / `mrvc_change_linked_folder_target` / `mrvc_rename_project` /
  类型切换的内部工程读取此前走默认的首开自动修复——改一个链接会把**无关的**可修复陈旧链接一并
  改写（绕过 `mrvc_repair_project` 的显式授权）。现全部写流程内部加载改为不修复（与 0.3.7
  round14 的「MCP 零修复」不变量对齐）；修复只发生在显式入口（扩展首开 / `mrvc_repair_project`）。
- **修正：类型切换覆盖全部编译配置（0.3.8，复审 P2-2）**：C↔C++ 切换此前只转换首个配置——
  `.project` 的 ccnature 是工程级的，第二个配置会仍按 C 选项集构建 C++ 工程而失败。现 nature
  与 cpp 选项镜像、C++ inputType 增删对**每个配置**逐一执行（切回 C 时全配置移除 inputType，
  镜像值保留）。
- **修正：工程重命名迁移全部 .launch（0.3.8，复审 P2-3）**：多 launch 工程此前只有第一个
  `.launch` 跟随改名——其余 launch 的 PROJECT_ATTR/MAPPED_RESOURCE_PATHS 仍指向旧工程名。现
  全部 `.launch` 逐一迁移（仅工程同名的 launch 文件跟随改名，其余保留用户命名），MCP 备份集
  同步扩到全部 launch；新建工程向导同期补上「模板 launch 预改名为工程名」步骤。
- **修正：重命名后置校验与新建工程 launch 迁移（0.3.8，复审 P2-1/P2-2）**：**P2-1** 仅有
  自定义名 launch（a.launch/b.launch，无 `<工程名>.launch`）的工程执行重命名时，MCP 后置
  校验误 demand `<新名>.launch` 的存在而整体回滚——现按「旧工程同名 launch 跟随改名、自定义
  名 launch 保留原名」逐一核对存在性与可解析性；**P2-2** 新建工程向导此前重命名模板里
  `find()` 到的第一个任意 launch——多 launch 模板会丢失用户 launch。现按模板显示名精确迁移
  （`<模板名>.launch` 跟随改名；真 MRS 模板把 launch 命名为裸 `.launch`，同样覆盖），多个
  launch 时其余保留，且 `renameProject` 失败不再吞掉——以结构化 warning 呈现（新建的重复
  标记尽力清理）。
- **改进：汇编关联写入失败可见（0.3.8，复审 P3-1）**：`.vscode/settings.json` 无法解析或被
  锁定导致 `*.s`/`*.S` 关联写入失败时，此前被静默吞掉——现以一次性警告提示（同一消息不重复
  弹出），修复文件后下次激活恢复正常。
- **修正：launch 目标名冲突不再静默覆盖（0.3.8，复审 P2）**：工程重命名时若**另一个** launch
  配置已占用 `<新工程名>.launch`，此前 `renameSync` 会直接覆盖该文件（Windows 上改名即替换）
  ——用户自建的同名 launch 无声丢失。现改名前做大小写折叠预检：目标即改名源本身（大小写改写）
  放行，目标是别的现有文件则**拒绝改名并保留两个 launch**（MCP 事务在写入前抛错、备份原样
  还原，零写入）；新建工程向导的模板 launch 预改名同样处理——模板里已带用户命名的
  `<工程名>.launch` 时，模板 launch 改投唯一后备名（`<工程名>-template`、`-template-2`…），
  两个都保留，属性迁移照常覆盖全部 launch。
- **改进：新建工程 rename 失败恢复到模板原始状态（0.3.8，复审 P3）**：renameProject 中途
  失败（文件被锁等）此前留下半改名状态——launch 已是新名、`.project` 仍是旧名，违反「launch
  与 .project 名称一致」契约，仅靠 warning 提示。现在**在写入新 `.wvproj` 标记与 launch
  预改名之前**对全部 `.launch`（名称+内容）、`.project`、`.wvproj` 标记与 `.template` 做
  字节快照，失败时在 catch 里精确还原（删除创建过程与改名新增的 launch/标记文件、逐文件
  写回快照）——目录与模板原始文件集完全一致（单标记、launch 名与 .project 名一致），无需
  人工修复，warning 明示已回退。
- **修正：重命名后置校验在区分大小写文件系统上误回滚（0.3.8）**：MCP `mrvc_rename_project`
  的后置校验此前把折叠（全小写）后的文件名直接拿去读盘——Linux / 区分大小写 APFS 的 macOS
  上，工程名或自定义 launch 带大写字母时读盘 ENOENT，**刚刚成功的重命名被整单回滚**。现按
  折叠匹配找回磁盘真实拼写再读取解析（Windows 行为不变）。
- **修正：无标记模板回滚后补写 `.wvproj`（0.3.8）**：真实 MRS 模板 zip 不带 `.wvproj`（那个
  标记是向导新建的）——rename 失败回滚把它删掉后目录零标记，破坏三文件契约（工程进不了树、
  MRS 打不开）。现回滚后按恢复后的工程名补写一个空标记；新建工程向导同步防御 `store.add`
  跳过目录的情形（此前解引用 undefined 抛 TypeError、吞掉结构化 warning）。
- **修正：坏模板缺 `.project` 清理残留目录（0.3.8）**：第三方/损坏 zip 解压后缺 `.project`
  时，快照读取抛错会留下半创建目录（后续重试全撞「已存在」）——现清理目录并给出明确报错。
- **统一：`appendRemovedResource` 写路径零捎带修复（0.3.8）**：元素创建标志不再兼任修复
  标志——与全部写流程的「零捎带修复」不变量对齐（修复只在显式入口发生）。
- **文档同步（0.3.8）**：README 的 Switch Project Type 行改为多配置全量转换语义；快捷键
  清单补 `Ctrl+Shift+H`（在所有工程中搜索）及其接管说明；汇编关联写入失败的提示文案扩到
  `.lst` 与 `.map`。
- **新增：Properties 页多工程并行（0.3.8）**：右键工程的 Properties 此前全窗口单实例——打开
  第二个工程会**覆盖**第一个的标签页（标题、页面、未保存修改与 Apply 的 Diff 基准一并被替换）。
  现按工程路径会话化：每个工程独立 WebviewPanel（可拖入分栏并排对比），Apply 的 Diff 基准与
  下载设置芯片库快照逐面板隔离——后开面板不再污染先开面板未编辑过的选项；同工程再次打开只
  聚焦原面板、不重绘（未保存编辑与当前页签保留）；同工程重名（EVT 式多工程）标签标题自动附
  目录区分提示；工程重命名/移除时面板标题联动、孤儿面板随工程移除自动关闭（挂 ProjectStore
  事件）；WCH-Link 查询/擦除等硬件操作跨面板互斥（忙时面板内提示等待，避免双面板并发争用
  同一探针）；插件停用时统一回收面板与事件订阅（Disposable）。
- **安全：删除输出目录前验证真实构建产物（0.3.8）**：配置名即输出目录名——此前新增/重命名
  配置不检查工程内已有目录，删除命令也只验证目录存在且在工程内；一个与真实源码目录同名的
  配置会让"删除输出目录"把该源码目录递归删除。现在**新增/重命名配置时拒绝与既有工程目录
  同名**，删除端独立验证目录：**递归检查整棵树**，全部文件均为构建产物**且至少一个强产物**
  （makefile/目标文件/依赖文件/elf/链接映射/MRVC 烧录脚本——`.hex`/`.bin`/`.a` 属已知但
  非证据：导入工程把出厂固件或供应商库放进同名目录不得变为可删除）才允许删除——单个
  makefile 混在源码里不再构成放行理由（生成器在首次编译前就会写 makefile，"makefile+源码"
  是可达状态）；**生成的 makefile 还必须引用本配置的目标名**（outputPrefix+targetName）——
  供应商自带的 Makefile+保管库目录外形与构建产物相同，但不含本工程目标名，两种删除入口都
  拒绝；内容含未知文件或目录无法检查时一律拒绝；目录为空按普通 rmdir 删除；与配置同名的
  **普通文件**拒绝删除；**批量删除先整批校验后执行**（任一目录校验失败即整批拒绝，不出现
  删了一半才报错）；**"保留 hex/bin" 清理对已全在保留名单中的目录按无需改动成功返回**
  （紧接上次清理的重复执行不再误报）。
- **安全：固件镜像缺失、为空或不可读时不启动烧录（0.3.8）**：MCP 下载的固件解析此前只在
  部分路径检查存在性——`.template` 目标缺失而回落默认产物时不再检查；OpenOCD 先擦除后打开
  镜像，镜像不存在时芯片已被擦除。现在**两条下载入口共享同一出口验证**（扩展手动下载的
  校验下沉进核心 prepareFlash）：可读非空文件且实际打开读取成功（仅查元数据会放过 ACL
  锁死内容、写入阶段才失败的文件）；**Intel HEX 逐条记录校验和验证且至少一条记录**
  （全垃圾"hex"与坏校验和拒绝），验证失败不产生可执行的擦除计划（重建后用同路径新固件
  下载的既有设计不变）。
- **修正：默认下载跟随带前缀镜像（0.3.8）**：生成器按「输出前缀+目标名」命名镜像，而默认
  下载目标此前只按裸目标名查找——设了前缀时会把旁边的**陈旧无前缀旧镜像**交给烧录器。
  现在扩展默认下载、MCP 固件回落、MCP 构建产物报告（`mrvc_build` 与构建日志——此前报告的
  旧文件不存在时连大小都是空的）与"保留 hex/bin"清理共用同一命名：前缀镜像优先、旧版
  无前缀镜像兜底保留（不误删、也不再默认选中或报告）。
- **修正：取消全片擦除不再被忽略（0.3.8）**：下载设置写入的「仅提交改动字段」此前以面板
  **首次渲染**的 `.template` 为基准且成功后不刷新——同一属性页里先勾选 Erase All 保存（磁盘
  变 true）、再取消保存（界报成功），磁盘仍为 true，后续手动下载按模板值组装擦除计划。现在
  **每次成功保存后把基准重排为刚提交的值**，且 `savedDl` 回执携带合并后的磁盘值**同步刷新
  面板的下载控件**——另一窗口改过的字段当场显示新值，旧勾选状态不再潜伏等待被下一次 Apply
  重新提交。
- **修正：外部删除布尔键后不再凭空添回（0.3.8）**：另一编辑器**整行删除** `Erase All` 键
  （而非写 false）时，面板的显示基准仍把该键当作 true——两次 Apply 会把键凭空写回磁盘。
  现在下载页布尔键采用**显示模型**：缺失键与显式 false 一致渲染为未勾选、diff 基准与
  savedDl 刷新回执统一用同一模型——缺键在页面上表现为关，未被用户真正改动就永远不会被
  写回磁盘；用户在刷新后的面板上勾选 ON 才会写键。
- **安全：删除输出目录的归属验证收紧（0.3.8）**：生成的 makefile 必须以**整词**引用本配置
  目标名（注释里的 application 子串不再冒认 app 的归属）；「所有配置」批量路径与活动配置
  同样传入归属参数（此前批量分支漏传——导入配置 + 供应商 Makefile+保管库目录在批量入口
  仍会误删）；**子目录使用更窄的强产物判定**（仅编译器实际写入的 .o/.d 与子级 makefile）
  ——最终产物（.elf/.map）单独放在子目录属用户保管数据，不再构成删除证据；**保留模式的
  零改动快捷判定收紧到顶层条目**——子目录或大小写不同的镜像不再被「全部保留」吞掉。
- **修正：只含结束记录的 HEX 拒绝进入擦除流程（0.3.8）**：共享烧录门此前只查可读非空与记录
  校验和——EOF-only 的"hex"校验和完全正确却无任何字节可写，开启全片擦除时先擦 bank 再无镜像
  可写。现在烧录门对 HEX 做**单次全结构扫描**：记录形态、声明长度与实际一致、校验和、控制
  记录规则、**EOF 终止（EOF 之后不得再有记录）**、至少一条含数据字节的记录，并在同一次扫描
  中返回最低数据地址（不再单独重读推算基址）——EOF 在前数据在后的畸形镜像与短记录都拒绝，
  扩展线性地址记录的正则基址照常解析（扩展手动下载与 MCP 同门）。
- **修正：供应商静态库不再被当作构建产物（0.3.8）**：产物证明把任意 `.a` 当强证据——导入
  配置目录里用户保管的 `vendor.a` 会被整目录删除且"保留镜像"不保它。现在 `.a` 降为**已知但
  非证据**（与出厂 `.bin`/`.hex` 同级）：仅含输入库的目录拒绝删除，自产库目录因伴生
  makefile/目标文件仍可正常清理。
- **修正：MCP 构建产物报告跟随生成器真实清单（0.3.8）**：产物清单此前硬编码 ELF/HEX/BIN 三
  件套——自定义主产物扩展名（.axf 等）的工程报不存在的 .elf，仅输出 HEX 的工程列出旧 BIN。
  现在主产物命名**统一为一个函数**：静态库归档 `.a`（与 ar 配方实际输出一致——此前 elf 工程
  切换为静态库后 main-build 仍指向 .elf 而无对应配方），可执行文件按配置的 artifactExtension
  （缺省 .elf）；二次产物按 createFlash/createListing 与所选格式取——缺失项报 null 大小条目，
  绝不 ENOENT，也绝不把旧版无前缀文件并报为本次产物。
- **修正：同名配置共享输出目录时"保留所有配置镜像"不再互删（0.3.8）**：两配置共享一目录、
  各自生成不同镜像时，此前按配置逐次清理——第一次清掉第二次的镜像，最后只剩一份。现在**按
  解析后的实际目录合并**：保留名单取并集、每目录只执行一次清理；空目录（从未构建的配置）在
  保留模式下记为跳过，不再阻断其它配置的批量清理。
- **修正：外部切换配置后属性页不再误写（0.3.8）**：多面板化的「重开只聚焦」让外部切换
  （MRS / MCP）之后仍打开的属性页继续显示旧配置——Apply 会把旧草稿静默写进新的活动配置。
  现在渲染时记录活动配置的**内容指纹**（对空白布局规范化的结构哈希——手工导入工程的配置
  id 缺失或重复也能判别），Apply 前比对；已切换则弹窗提供「重新加载页面（放弃当前编辑）/
  取消」，绝不静默写入；每次成功保存后指纹随新内容重排，连续多次 Apply 不受影响。
- **修正：属性页 Apply 取消或失败不再留下已写的下载参数（0.3.8）**：Apply 此前先提交下载
  设置、后保存属性——include 路径确认里选「返回」或 `.cproject` 校验失败时，编译设置未保存
  但 `.template` 已写。现在先走属性保存的全部校验门，**成功后才提交下载设置**，且下载设置
  写入前再次校验配置身份（两次写入之间被外部切换时拒绝提交旧目标）；**只提交相对渲染时
  快照真正改过的下载字段**——另一窗口刚保存的 `.template` 同字段改动不会被未编辑的旧表单
  回写覆盖；脏状态基线在两段都落盘后才复位。下载设置页自身的单独 Apply 行为不变。
- **修正：配置管理对话框过期行不再误操作（0.3.8）**：同名两行配置在对话框打开期间被外部
  重排（另一窗口 / MCP setActive）后，按旧下标点击的切换/改名/删除/Set Active 会命中
  **另一行**。现在每行携带渲染时的内容指纹，操作先按指纹把行解析到当前位置——被外部移动
  的行按身份寻址、被外部删除或改写的行明确拒绝并提示重开对话框；切换配置的顶部下拉同样
  携带指纹。
- **改进：汇编符号跳转三项（0.3.8）**：`.L…` 本地标签此前被分词在点号处截断成 `Lloop` 而
  找不到（甚至误配裸名）定义——符号词保留点号；同一行 `1: j 1b` 的后向数字标签此前会跳过
  本行定义——按行列共同判定方向；EVT 多例程共享同一启动文件时，跳转归属现在**优先活动
  工程**（此前按登记顺序取第一个命中工程）。
- **修正：新建工程向导接受磁盘根目录（0.3.8）**：位置框输入盘符根/POSIX 根此前被误判为
  「工程名非法」（父目录加分隔符的前缀比较在根目录上失效——根目录自带结尾分隔符，拼接后
  的双分隔符匹配不到任何子路径）——改用 `path.relative` 的严格子路径判定，且仅拒绝真正的
  父目录段（`..` 与 `../` 前缀），`..Blink` 这类合法名字不再误拒。
- **改进：输出目录删除改为按构建模型逐文件清点（0.3.8）**：删除清单只来自工程构建模型
  确实会写出的文件（生成的 makefile 家族、每个源文件的目标文件与依赖、主产物、烧录镜像/
  反汇编/体积报告、烧录脚本）——通过 USER_OBJS 引入的链接输入库、手工存放的固件镜像与
  其他用户数据**不再被清除命令删除**（与 make clean 只删构建产物的语义一致）。目录归属
  改由「生成器 makefile（自动生成头）+ 目标名整词引用」证明，替代按扩展名猜测的产物分级；
  同名配置共享输出目录时先按目录分组合并（目标名与保留名单取并集）再校验执行——最后构建
  的配置不再阻塞整目录清理，两份镜像都保留。执行层逐文件删除、空目录仅用非递归 rmdir、
  整批先校验后执行；清除模式把非构建文件原样保留并在结果中报告（MCP `survivors`），
  删除目录模式遇到非构建文件明确拒绝并列出阻塞文件；嵌套任意深度的目标文件均可清理
  （中间目录不再承担整树证明）；构建目录内的链接（junction/symlink）一律拒绝；声明集
  随实现补齐链接器映射文件（默认 `<目标名>.map` 与配置的 map 文件名同源解析，仅声明落在
  输出目录内的相对路径）与每个编译单元的栈用量 `.su` 文件、遗留命名的烧录脚本——真实
  exe 工程构建后的整目录删除不再被 `.map` 挡住；仅含空子目录的目录在整目录删除模式下
  同样要求归属证明；批量清理在跳过未编译配置**之前**先做越界/链接预检（不存在的越界
  路径显式拒绝、同物理目录按真实路径归并分组），执行期对每个待删文件再做包含校验与
  条目类型复核（拒绝链接与非常规条目，仅单文件 unlink）。
- **修正：属性页 Target File 显示与存储分离（0.3.8）**：输入框绑定 `.template` 原始值，
  实际将下载的目标（跨工程失效路径会回落到本工程产物）改为单独只读提示行——未编辑的
  Apply 不再把失效的跨工程路径改写成本工程产物，原指向在目标恢复后仍然有效；模板缺
  Target Path 键时 Apply 也不会新增该键；保存回执带最新有效目标刷新提示行。下载设置
  的其余缺省控件（下载地址/Flash 类型/接口模式/CLK 速度）一并按页面显示默认值归一为
  基线——未编辑的 Apply 对缺键的最小模板**零写入**（不新增任何键），属性页的
  `.template` 段同样只在有实际改动时落盘。
- **修正：烧录固件路径校验顺序（0.3.8）**：路径含换行的拒绝（防 Tcl 注入）提前到固件
  存在性检查之前——换行路径现在报出明确校验错误，而不是先报「镜像不存在」。

## V0.3.7（2026-11-25）

### 变更

- **健壮性修复（安全与数据）**：JSONC 尾随逗号曾损坏 workspace 设置文件（改值拼接静默抹掉
  用户尾逗号与行尾注释、「改值+加新键」产出非法 JSONC）——手术编辑原语抽到 `src/core/jsonc.ts`
  并在尾逗号处截断值 span；OpenOCD 脚本参数转义 `"$\[]` 元字符并拒绝换行（含方括号的固件路径
  不再中断下载、常规路径逐字节不变）；PowerShell 桥拒绝弯引号参数、裸插值参数强制安全整数，
  临时脚本写入失败以结构化结果返回；输出目录清理改 Windows 大小写折叠比较，junction/symlink
  目标与「等于工程根自身」的路径一律拒绝（不再可能清空整个工程）；CMake 导出的 sources/
  includes/链接库/产物名/选项文本逐项过转义（引号/`$`/分号/反斜杠/换行，常规文件名逐字节
  不变），强制 `-include` 单次转义。
- **链接目录与源扫描门禁收紧（扩展与 MCP 同一套规则）**：构建/CMake 导出/编译数据库在链接
  目录目标缺失（拷贝来的工程指向打包机绝对路径）时**显式拒绝**并逐项回列可修复目标（指引扩展
  首开自动修复后重试），扩展侧构建/IntelliSense/导出入口与 MCP 共用同一门禁；链接名与目标
  安全——大小写折叠匹配、折叠重复链接名拒绝、self/祖先/盘符根等危险目标拒绝（逻辑折叠 +
  realpath 物理身份双层判定）、DOS 设备名/控制字符/前后空格拒绝；同一物理目录的多个链接
  （含项目内链接、父子重叠）按 MRS「链接名优先」语义去重，不再重复编译或竞写对象文件；
  排除语义全面贯通——根排除且无配对命名 entry 的链接、已在树里 Remove 的链接（目标随后被删）
  不再阻塞构建或误报，已移除子树的扫描整体跳过；不可读目录（网络共享/安全软件锁/ACL）以
  结构化 `ScanError` 显式失败，任意嵌套层级不再静默消失；无 `.project` 的工程不再崩溃；
  `get_project_config` 遇陈旧链接降级为摘要提示；既有工程 `.project` 里的问题链接
  （self/精确重名/物理同目标别名）全部报告。
- **悬空的命名源码条目降级为提示（用户实测 MRS 可编译后裁决）**：官方示例包部分工程的
  `.cproject` 带着目录已不存在的命名 entry（旧版布局遗留），此前会以「source entry 无可解析
  目录」拒绝构建；MRS 打开同样工程编译通过（对解析不到的命名 entry 静默跳过）——按 MRS
  对等放宽：构建/CMake 导出/编译数据库不再因此拒绝，改为提示呈现（`mrvc_get_project_config`
  回 `danglingSourceEntries` 说明、工程审计加 report-only 发现项）；链接目录目标缺失仍照旧
  拒绝（那才是真的会漏源）。
- **修正：问题面板的编译警告指向不存在的文件（用户报告）**：构建任务的 GCC 诊断按 make
  运行目录（构建目录）打印相对路径，问题匹配器默认拿工作区根目录解析，路径里的 `..` 恰好
  抵消工程文件夹名，条目指向工程外不存在的位置。现把诊断行开头的 `../` 在 wrapper 终端输出
  流里替换为工程根绝对路径（构建/重编/单文件编译/Build All 四条链路全覆盖；构建记录保持
  make 原文，「Show Full Build Output」不受影响），匹配器 `fileLocation` 定为 absolute——
  条目准确指向源文件，与工作区打开方式无关。
- **新增「导出 AI MCP 服务器」（用户要求）**：VS Code 每个版本把扩展装在各自目录，MCP 客户端
  直指扩展内路径会在升级后失效。工程树 `…` 菜单新增 **Export AI MCP Server**：把随包 stdio
  服务器复制到用户选定位置下的 `mrvc-mcp/` 文件夹（重复导出=原地更新；目标已存在且非 MRVC
  导出的需确认；选到扩展安装目录内部被拒绝）。写入为就地增量 + 临时文件原子改名（内容相同
  不碰、副本正被客户端运行也观察不到半写状态）；副本零插件目录依赖——插件升级乃至卸载都不
  影响；Windows 导出 mcp-server.js + 标记 package.json + README 配置说明，Linux/macOS 另带
  硬件桥 koffi 运行时。每次导出携带版本：升级后重新导出提示「从 A 更新到 B」与重写文件数，
  相同版本提示「已是该版本」，副本比当前扩展还新时先确认再覆盖；标记同时记录来源扩展目录与
  导出时的 MRS 安装路径设置/代次偏好（无头副本读不到 VS Code 设置时回退使用）。导出后可
  一键复制客户端配置 JSON。
- **MCP Server 扩至十八个工具（只读分析 + 多配置编排 + 配置写入三批）**：
  - **只读分析**：`mrvc_check_preprocessor`（C/C++/汇编预处理宏一致性检查）、
    `mrvc_stack_usage`（GCC `.su` 栈用量报告）与 `mrvc_call_analysis`（调用图边表）——后两者
    需 `mrvc_build` 新增的 `analysis` 埋点构建；`mrvc_build` 同时新增 `configs=active|all` 与
    `target=rebuild`（对齐扩展语义：活动配置 clean 无 makefile 即确定性空跑、rebuild 先用旧
    makefile 清理再重新生成编译、clean 失败/跳过显式回传；C++ 工程的 dump 文件后缀同样识别）。
  - **配置写入**：`mrvc_set_config_option`（include/宏/优化等级/链接脚本四类字段整表替换，
    路径自动转 MRS 宏存储拼写，C/C++ 默认成对写入防分叉）、`mrvc_manage_configurations`
    （配置增删改查 + setActive，rename 同步 `.template` Target Path，活动配置删除与重名拒绝）
    与 `mrvc_list/add/remove_linked_folder`（链接目录清单/新增/删除，同步 `.cproject` 的
    include/排除标记/命名 sourceEntry；工程外目标存 PARENT-N 宏形态保持可移植；非法链接名/
    相对路径/未知名拒绝，清单工具严格只读）。
  - **写保护壳**：四个写工具共用——涉及的 `.cproject`/`.project`/`<名>.wvproj`/`.template`
    先备份到 `.vscode/mrvc/mcp-backup/<时间戳>/`，改后重新解析、失败自动还原并报错，返回体
    带 before/after 与备份目录。
  - **零修复、零意外写入**：全部只读工具的工程加载不触发首开自动修复；陈旧链接显式拒绝并
    回列可修复目标（见上）；版本防串名校验放宽为 MRVC 家族双名（修复 mrvc-ai 包装被误拦的
    回归）。
- **工程树：编译输出目录按磁盘原样展开（用户要求）**：输出目录节点此前只列顶层文件——现
  文件与镜像子目录（`.o`/`.d`/`subdir.mk`）全部列出、递归展开，与 VS Code 资源管理器一致；
  子目录沿用通用文件操作菜单（不出现编译配置类命令），带可编译后缀的产物保持「产物」身份
  不变成单文件编译目标；非活动配置的输出目录同样按输出目录渲染。
- **同名编译配置：构建保持 MRS 语义，配置管理按行识别 + 同名提示（真实工程实测）**：两个
  配置同名（如 `["dbg","dbg"]`）时构建/清理成功是与 MRS 一致的预期行为（按配置下标构建、
  配置名即输出目录、排除表恒取首位）——不改构建语义；修的是配置管理对话框的错位：每行带
  下标身份，Set as Active/Rename/Delete/Copy from 按下标精确定位（外来同名工程名字有歧义且
  未带下标时明确报错拒绝、零写入；Add/Rename 仍拒绝制造新同名）；Manage 对话框顶部加同名
  警示条，ReBuild/Clean All Configurations 执行前发同名共享输出目录警告；
  `mrvc_get_project_config` 摘要新增 `duplicateConfigurations`。
- **MRS Tools 菜单项按安装实际内容自动显隐**：`…` 菜单 Tools 组的 Windows GUI 工具
  （WCH-LinkUtility / WchIspStudio / TouchKeyTool / WCHGUIDesigner / HexBin Studio /
  COMTransmit，WCHToolKit 额外要求 MRS3）此前在 Linux/macOS 安装与纯工具链配置下照样
  显示——点击只会报「找不到」。现按当前生效安装逐工具探测 .exe 在盘（每项独立上下文键，
  缺一个只隐藏自己），Linux/macOS 与纯工具链根目录整组自动隐藏，Windows IDE 照常显示；
  设置变更即时刷新，命令面板调用不受影响。

## V0.3.6（2026-11-22）

### 变更

- **安装路径自动探测 → 自动写入设置（0.3.6，用户点名）**：设置留空时的惯例位置探测（C:/D 盘 MRS2/MRS3）
  **命中后把检测到的根路径自动写入用户级设置**（`mrvc.mrs2InstallPath` / `mrvc.mrs3InstallPath`）——下次
  启动直接读设置、不再探测；写入以**非模态提示**告知（`已自动检测并写入 MounRiver 安装路径：MRS2: …
  MRS3: …`）。**两代并存时提示代次选择**：填充后若 MRS2 与 MRS3 都有效且 `mrvc.mrsVersion` 仍为
  `auto`，弹**非模态选择**（使用 MRS3 / 使用 MRS2 / 保持自动），选择写入 `mrsVersion`；整个提示每次
  安装**至多一次**（globalState 标记，选择"保持自动"也不再重弹），显式设置过版本偏好的永不弹。用户
  显式设置的路径永远不被探测覆盖（探测只填空槽位）。纯决策层在 `src/core/installFill.ts`
  （planInstallFill，7 项断言钉住），探测/写入/提示接线在 `src/vscode/installAutoFill.ts`，于启动门禁
  **之前**运行——首次激活即通过门禁，不再先报"未配置安装"再经设置变更重启。
- **新增 AI / MCP Server（随插件附带，独立 stdio 进程）**：vsix 现在附带 `<扩展安装目录>/mcp/mcp-server.js`
  ——一个**手工实现的 MCP stdio JSON-RPC 服务器**（零新依赖、零 vscode 导入），任何 MCP 客户端
  （ZCode / Claude / OpenCode / Cursor 等）以 `node <扩展安装目录>/mcp/mcp-server.js` 配置后即可驱动
  MRVC 的工程能力，**完全不需要打开 VSCode**。十个工具：**工程发现**（目录扫描）、**安装信息**
  （显式路径 > `MRVC_MRS_INSTALL_PATH` > C:/D: 惯例位置，显式路径无效时报错不静默回退）、
  **配置摘要**（配置清单/工具链/真实 -I/-D 示例命令行）、**配置体检**（只报告不修复）、
  **构建/清理**（现生成 makefile + MRS make，返回退出码+输出尾部+产物大小）、**构建记录读取**、
  **CMakeLists 生成**（已存在文件拒绝覆盖，需显式 overwrite）、**compile_commands.json 生成**
  （含被排除文件）。**硬件操作加入：`mrvc_flash`（OpenOCD 下载，跟随 .template 参数与双核 cfg）与
  `mrvc_power_off_reset`（掉电复位，仅 WCH-LinkE/DAPLink/LinkW）**，两类操作各挂**独立硬门禁**：
  ① `mrvc_flash`：扩展在每次**手动下载成功后**写入凭据 `.vscode/mrvc/flash-verified.json`：.template
  内容 SHA-256（改参数未重新手动下载即失效）+ **实际执行的 FlashPlan 指纹**（脚本 SHA + 固件路径 +
  地址 + verify/reset/eraseAll/banks + board cfg 路径与内容哈希 + openocd 路径 + powerOn 轨）——MCP
  侧计划指纹**逐字段一致才放行**；不一致时拒绝消息**原文回列已验证参数**，AI 按回列传参即可对齐
  （power-off 轨流程 MCP 不复刻，单独提示）。② `mrvc_power_off_reset`：凭据改由**手动 Power-Off Reset
  成功后写入的 `power-verified.json`**（电压/延时/board cfg 路径与哈希/openocd 指纹）授权——烧录凭据
  不为电源轨操作背书；请求计划与凭据指纹不一致同样**回列已验证序列**拒绝。两工具均接受
  `openocdPath` 显式参数（对齐扩展的 `mrvc.openocd.path` 自定义安装）。**其余边界（有意为之）**：
  不写工程配置；无头下载不含芯片不匹配对话/SDI printf/固件升级提示（由手动验证下载覆盖）；
  生成类写入仅限工程树内的 makefiles / CMakeLists / .vscode/compile_commands.json，与扩展自身
  行为一致。**round4/5 并发与生命周期修正**：build 与两个硬件操作共用**进程内互斥**（流水线客户端
  不会同时开两个 link 会话），server 退出/断开时统一终止存活子进程（POSIX 杀整组进程树；
  Windows 杀直接子进程——taskkill /T 的动态 pid 形态被本机安全策略拦截，树级清理记为
  Windows 已知限制）；`MRVC_MCP_DEFAULT_ROOT` 落地为 discover 的默认扫描根。固件**内容**哈希
  只记录不比对——重编译后同路径重烧是本门禁要放行的核心 AI 工作流，参数才是用户确认的对象。
  协议层与工具层共 46 项 stdio 端到端断言（握手/工具清单/各工具/hermetic 假安装/坏 JSON/
  未知工具/env 转向/烧录门禁四态：缺失/legacy 无指纹/参数过期/指纹不匹配+匹配放行/电源凭据独立）。
  **round7 补强**：`activate` 改为 **async 并 await 安装自动填充**（激活完成即命令/视图/门禁已就绪，
  消除启动竞态）；自动填充的代次选择对**已有非空设置路径也做有效性校验**（无效路径不计入"两代并存"，
  不再把无效一代作为选项）；凭据 `.gitignore` 维护改为**读取-追加缺失项**（用户已有条目保留、
  不重复）；`mrvc_build` 超时改为**终止整组进程（POSIX 组信号）并短宽限后强制返回** `timedOut:true`，
  不再无限等待 close（Windows 直接子进程终止为已知限制）。
  **round6 补强**：凭据**绑定本机**（hostname+user 哈希，工程被复制到别的机器即读作未验证）且
  `.vscode/mrvc/` 下**自动维护 .gitignore** 防凭据入库；损坏/旧格式凭据（plan 字段形状不对）报
  **corrupt** 并引导重新手动执行，不再以内部错误泛化；`mrvc_build` 增加 **timeoutSec** 硬超时
  （默认 600s / `MRVC_MCP_BUILD_TIMEOUT_SEC`，卡死的 make 不再永久占用互斥队列），并在描述中明确
  **MCP 构建日志只在返回值中、不写扩展构建记录**（记录承担下载目标解析与完整指令清单职责）。
- **Windows 默认探测路径增加 D 盘惯例位置**：设置留空时的自动探测在 `C:\MounRiver\MounRiver_Studio2|3`
  之外新增 **`D:\MounRiver\MounRiver_Studio2`** 与 **`D:\MounRiver\MounRiver_Studio3`**（各含其
  `resources\app\resources\win32` 工具链层）。C 盘在前：两处都存在安装时**先命中 C 盘**（0.2.4 以来的
  惯例保持不变）；显式设置（`mrvc.mrs2InstallPath` / `mrvc.mrs3InstallPath`）依旧最高优先。
- **内置快捷键门控定案（有活动工程即全局生效）**：`F7`（构建）/ `Shift+F7`（重新构建）/ `F8`（下载）/
  `Ctrl+H`（在工程中搜索，0.3.6 新增）的 when 为 **`mrvc.hasActiveProject`**——插件激活后、当前窗口存在
  活动工程时，四个键**窗口内全局生效**（编辑器/终端/任意面板均可），无活动工程的窗口按键回到 VSCode
  原生行为。活动工程持久化于 workspaceState，重开窗口立即恢复。注意 `Ctrl+H` 在有活动工程期间会
  **接管编辑器内的原生查找替换**（原生替换仍可从查找控件切换/命令面板使用）。曾尝试把键位收窄到
  「MRVC 视图聚焦」：`<viewId>.focus` 并非上下文键（是"聚焦视图"的命令 id），workbench 自有的
  `focusedView` 门控真机亦未生效，**按用户裁定放弃聚焦方案**，回归工程级门控；用户自定义键位
  （keybindings.json）依旧最高优先，可在键盘快捷方式 UI 改键。
- **`…` 菜单新增两项：删除所有配置输出目录 / 删除所有配置输出目录（保留hex/bin）**：原有
  **删除输出目录 / 删除输出文件（保留 hex/bin）**（仅活动配置）原样保留、位置不变，两项新命令排在
  其下——遍历每个工程的**全部配置**输出目录（MRS 约定：配置名即输出目录名），前者整目录删除、
  后者清空目录内容但按**各配置自己的目标名**保留各自的 `*.hex`/`*.bin`（多配置目标名可以不同）；
  从未编译过的配置目录（不存在）静默跳过，编译进行中的工程照旧跳过。
- **`…` 菜单新增「在所有工程中搜索」（Search in All Projects）**：打开 VSCode 搜索面板并预填
  **全部已加载工程**的范围——每个工程覆盖工程根 + 全部链接文件夹（与 0.3.3 的工程/文件夹搜索同一
  管线与转义规则），跨工程**展平去重**（嵌套工程根、指向同一目录的链接只保留外层条目）。仍不预填
  查询词：用户在聚焦的搜索框里自己输入。

### 修复

- **修复：ReBuild Project All Configurations 中文界面仍显示英文**：0.3.4 引入该命令时按 MRS 原文
  保留英文标签（查证 MRS2 自带扩展只有英文资源，其界面同样恒为英文）；现按 MRVC 自己的本地化风格
  译出——中文界面显示 **重新构建全部编译配置**（与「清理全部编译配置」对仗），英文界面保持
  MRS 原文不变。

## V0.3.5（2026-11-20）

### 变更

- **工程右键菜单调整**：构建簇按使用频率重排为 **构建工程 → 重新构建工程 → 下载 → 构建工程并下载 →
  清理工程 → ReBuild Project All Configurations → 清理全部编译配置**；工程管理簇收纳为 重命名工程 →
  从文件夹名同步工程名 → **『Other Operations』子菜单**（切换工程类型 C/C++ → 生成 CMakeLists 文件 →
  导出为 CMake 工程 → 静态栈使用分析 → 函数调用分析 → 检测预处理宏一致性 → 检测并修复工程配置 →
  恢复已移除的资源，子菜单内按 变换/分析/检查/恢复 分组）。只动分组与顺序，命令与可见条件不变。
- **链接文件夹整体 Exclude / Include From Build（新能力，对齐 MRS）**：工程树里**蓝色链接文件夹行**右键
  新增 **Exclude From Build / Include From Build**——此前只有链接内部的文件/子文件夹可逐个排除，整条链接
  没有入口（MRS 的虚拟文件夹右键有）。排除 = 移除该链接的命名 sourceEntry（如存在）并把**链接名 token**
  写进根 entry 的 `excluding`（MRS 同款存储），扫描器随下一次构建跳过整条链接（链接内部文件随之全部
  灰色 ×）；纳入 = 移除 token 恢复扫描。行状态随折叠值切换（已排除行出「纳入构建」），链接行的
  `×` 装饰自动跟随。

### 修复

- **修复：逻辑删除的文件夹不隐藏子文件、根级链接删除行仍显示**：`.project` filteredResources 的
  **文件夹**删除项此前只隐藏文件夹自身行——其子文件仍进构建与 IntelliSense 数据库（固件可能与
  用户看到的工程内容不一致）；根级**链接文件夹**删除行也不会从树中消失。现在文件夹删除项递归隐藏
  整个子树（构建扫描、IntelliSense、树三处一致，Windows 下大小写折叠与排除 token 同规），根级
  删除的链接行不再渲染；Exclude From Build 的可恢复性与逻辑删除的不可见性互不干扰。
- **修复：工程根内部链接文件夹的整体 Exclude 写错逻辑名**：链接目标位于工程根**内部**时，链接行
  的 Exclude From Build 走 `logicPathOf` 会解析成链接目标的**物理目录名**——排除写到物理目录上、
  链接逻辑树照常参与构建，界面却显示已排除。现在链接行及其**内部所有子孙行**的排除/纳入/折叠态/
  排序/标旗统一按行的**链接逻辑名**（如 `Alias/sub/x.c` 而非 `Shared/sub/x.c`）判定与写入——
  `linkedName` 随展开传播到每个子行，统一走 `nodeLogicPath`：token 写对、扫描跳过链接逻辑树而
  物理目录照常参与扫描、纳入恢复后链接重新扫描；链接下的逻辑删除项（`parentLogic=链接名`）也
  正确隐藏展开子行。树侧逻辑删除的比较全部大小写折叠，与扫描器同规。**第三轮复审补全**：同一行上的
  「Remove（逻辑删除）/ 复制工程相对路径 / 编译单个文件」也统一按链接逻辑名执行——逻辑删除写入
  `parentLogic=Alias/sub`、相对路径复制出 `${ProjName}/Alias/sub/x.c`、单文件编译目标是
  `obj/Alias/sub/x.o`（此前三者都落到物理目录）。
- **修复：被排除源文件失去 IntelliSense 精确解析**：IntelliSense 编译数据库（compile_commands.json）此前
  只覆盖**参与构建**的文件——Exclude From Build 的文件（如排除的 `*same_16bit_char.c` 变体）不在其中，
  cpptools 对它们回退到目录级 includePath，宏与头文件解析降级。现在数据库覆盖**包含被排除文件在内的
  全部源文件**：排除文件与同级文件享用同一套工程选项模型的宏/-I（逻辑删除的文件仍然不可见）；
  同时大小写变体（`.Cxx/.CPP` 等）的语言判定改用与构建相同的分类器——此前本模块的本地后缀表缺
  0.3.4 变体，会把这类变体交给 C 编译器解析。构建路径的扫描行为不变（排除文件照旧不进 makefile）。
- **修复：源文件右键丢失 Include/Exclude From Build（0.3.4 回归）**：0.3.4 为「编译单个文件」给可编译源文件
  引入 `file.src` 上下文值时，「从构建中排除 / 纳入构建」的菜单门控没有同步——`file.src` 匹配不到排除门控、
  已排除源文件折叠出的 `file.src.excluded` 匹配不到纳入门控，导致 **`.c/.cpp/.cc/.cxx/.s/.S` 及其大小写
  变体右键完全没有这两项**（头文件与文件夹不受影响；已排除的源文件从此无法再纳入构建）。两个门控已补齐
  `file.src` / `file.src.excluded` 变体；菜单打印工具同步修正转义变体的解析，回归断言钉住
  门控与树上下文值的完整对照。

## V0.3.4（2026-11-20）

### 变更

- **多字符 C++ 后缀大小写变体识别（新能力）**：`.cxx/.Cxx/.CXX`、`.cc/.Cc/.cC/.CC`、`.cpp/.CPP/.Cpp` 及
  `.cp/.c++` 的任意大小写组合现在**全平台识别为 C++ 源文件**——进入整工程构建（makefile 按文件的实际后缀
  拼写生成专属模式规则，g++ 对任何后缀都按 C++ 编译）、单文件编译右键菜单、IntelliSense 编译数据库与源文件
  自动监视器。同一目录混用两种拼写（如 `a.cxx` + `b.Cxx`，仅 Linux 可能）时 make 变量名自动去重，两组对象
  都进链接。依据：g++ 官方语义（任何传入文件按 C++ 编译，无论后缀）。**单字母后缀保持大小写敏感**——
  `.c`（C）与 `.C`（C++）、`.s`（汇编）与 `.S`（带预处理汇编）的区分正是 GCC 的语言判定规则，不折叠。
- **编译单个文件（新功能，与 MRS 同名功能对应）**：`.c/.cpp/.cc/.cxx/.s/.S` 源文件右键新增
  **Compile Single File（编译单个文件）**——按当前工程配置重新生成 makefile 后，在 obj/ 里对该文件的
  目标（`<逻辑目录>/<文件名>.o`，工程根文件无目录部分）跑一次 `make`，编译选项与整工程构建逐字节一致
  （工程根外链接目录文件同样支持，走显式规则；被 Exclude From Build 的文件菜单不出现）。产物与依赖文件
  落在 obj/ 常规位置，但**不写构建记录**（临时文件承接，不覆盖上次整构建记录、不影响下载目标解析）；
  成功后在任务终端打印完成行并弹提示，失败带 make 退出码；与工程构建共用"同一工程一次一个 make"互斥，
  含空格/`$`/括号/`%` 的文件名按平台安全传递（Windows：cmd 双引号包裹、批处理展开字符 `%` 以 `%%` 传入；
  POSIX：单引号包裹；`$` 按文件名字面量传递，不套用 makefile 规则里的 `$$` 写法），无法安全表达的
  换行/双引号文件名明确拒收；工程根文件走 `dir/%.o` 模式规则、外部文件走显式规则。触发细节：可编译源文件的
  树节点上下文值带 `.src`（仅它们出该菜单），命令面板调用回落当前活动工程（无则报错）。
- **工程树右键菜单重排（按使用频率）**：工程节点改为 构建(1) → 搜索/链接文件夹(2) → 文件操作(3) →
  MRS Operations 子菜单(4) → 工程管理(5) → 工程属性(6)；源文件菜单中「编译单个文件」移到文件操作组
  **之下**（原先在最上），文件/文件夹的「从构建中排除 / 纳入构建」同样移到文件操作组之下。只调整分组名与
  顺序，命令、可见条件、行内按钮均不变。
- **构建配置管理（新功能）**：工程属性页右上角 Configuration 由只读文本改为**下拉选择**（仅多配置
  工程出现；单配置保持只读），旁边新增 **Manage…** 按钮打开配置管理对话框——与 MRS2 的「配置管理」
  对应：列出全部配置与「Active」状态，**Add**（深拷贝选定的源配置、追加到末尾）、**Rename selected**
  （重命名；重命名活动配置时 Target Path 一并改为 `<新名>/<原 hex 文件名>`）、**Delete selected**
  （活动配置拒绝删除，与 MRS 同规；至少保留一个）、**Set as Active** / 双击行（即切换）。
  名称规则与 MRS 添加对话框一致：只允许字母/数字/中文/`_`/`-`，上限 10 个配置，重名（含大小写不同）
  拒绝；新增/重命名按 MRS 的规则重算配置级 CDT id（`sha1(名称)` 前 8 位十六进制转整数）。所有操作
  先校验后写、构建进行中拒绝，失败原因显示在对话框内（页面不刷新）；任何会重载页面的操作（切换、新增、
  重命名、删除）在页面有未 Apply 修改时都会先确认。
- **活动构建配置切换**：MRS2 的活动配置不是标记位而是 `.cproject` 里第一个 `<cconfiguration>`，
  切换因此是把目标配置块**移动到首位**（其余配置保持原相对顺序，块内字节不动；三配置以上与 MRS2 的
  `configurations[0] = current` 语义一致），并按 MRS 规则把 `.template` 的 Target Path 改写为
  `<新配置>/<原 hex 文件名>`、同步 `.wvproj` 快照；页面立即整页重载为新配置的选项，构建目录、下载目标、
  工程树产物节点与 Info 视图随之切换。未 Apply 的修改在切换前先确认；构建进行中拒绝切换；未知配置名
  零写入报错。
- **ReBuild Project All Configurations（新功能，与 MRS 同名菜单对应）**：工程右键构建簇在 Rebuild 与
  Clean 之间新增 **ReBuild Project All Configurations**（菜单名与 MRS 逐字一致——MRS 自身未提供该条目的
  中文翻译）——先把**全部编译配置**逐一 `make clean`（各配置在自己的输出目录里，目录名即配置名），再把
  全部配置逐一现生成 makefile 并 `make all`：每个配置用自己的编译选项、工具链（GCC8/12/15 按配置的
  rvGcc 选项逐配置解析）与目标名；排除表恒取**活动配置**（MRS 同款行为）。首个编译失败的配置中止其余
  配置；进度通知可取消；从未编译过的配置在清理阶段被跳过（MRS 同款：首个缺 makefile 的配置结束清理
  阶段），编译阶段照常现生成 makefile。**全程不切换活动配置**：.cproject/.template/下载目标零改动，
  完整构建记录只写活动配置这一次构建（其余配置进临时文件，"查看完整构建输出"与下载目标解析始终描述
  活动配置的最后一次构建）。单配置工程该菜单等价于 Rebuild。
- **Clean Project All Configurations（新功能，MRVC 独有——MRS 无对应项）**：工程右键构建簇在 Clean 之后
  新增 **Clean Project All Configurations / 清理全部编译配置**——把**全部编译配置**的输出目录（目录名即
  配置名）逐一 `make clean`：从未编译过的配置自动跳过，单个配置清理失败不中止其余配置（与 MRS 的
  "遇缺即停"不同，按 MRVC 批量清理的惯例），结束时汇总结果；全程静默（与单工程 Clean 一致，无进度
  弹窗），共用"同一工程一次一个 make"互斥，.cproject 与下载目标零改动。
- **修复：资源管理器被 MRVC 的树装饰污染**：链接目录蓝色、构建输出目录着色、排除项 `×`、Flag `●`
  这些装饰由窗口级 `FileDecorationProvider` 提供，VSCode 对**所有视图**都会查询它——默认资源管理器、
  搜索结果与打开的编辑器因此也出现同款颜色/徽标（无工程上下文的 URI 还退化成全部工程排除项的并集）。
  现在装饰只对资源 URI 带工程 key 的 MRVC 树行生效，Explorer 恢复原生外观；树内效果完全不变。
- **修复：多配置工程只有活动配置的输出目录被识别**：输出目录着色、products 节点与排除机制的判定都只认
  活动配置的目录（且按字面名 `obj` 硬编码隐藏）——双配置工程里**另一个配置的输出目录**显示成普通文件夹
  （没有红色），其内部文件还会误出「从构建中排除」菜单。现在**每个配置的输出目录**（目录名即配置名）都
  按输出目录处理：全部着色；非活动配置的目录保留为普通文件夹行；活动配置目录仍由 products 节点表示
  （配置名非 `obj` 时不再出现 products+文件夹重复行）；输出目录内部一律不出排除/纳入菜单。
- **修复：四个多配置边界（第四轮复审）**：① 配置名即构建输出目录名，旧白名单放行了 `..`——
  `path.join(工程根, '..')` 会把 makefile 写进工程**父目录**；现在配置名必须是**安全单段目录名**
  （拒绝 `.`/`..`、路径分隔符、Windows 保留字符、watcher 通配符、尾随点/空格；中文、字母、
  数字、`_`/`-`/内部点与空格照常允许），非法名**拒绝加载**并报错，不再静默回退 `obj`（现网 1445 个
  .cproject 实测全部合规，零破坏）；② 配置管理允许中文配置名，但读取侧用 ASCII `\w` 校验会把
  `中文配置` 折叠回 `obj`——下拉框出现重名、切换/删除命中错误配置、输出目录重复；读取侧改用同一套
  "安全目录名"判定，中文配置名现在**全链路可用**（列表/切换/Target Path/重命名/删除/输出目录）；
  ③ 扫描器只排除活动配置的输出目录——ReBuild All 时另一配置输出目录里的生成 .c/.s 会被误编入当前
  配置（重复目标/重复符号风险）；现在**全部配置的输出目录**都排除出扫描（Windows 下目录名大小写折叠
  比对）；④ 输出目录 watcher 只覆盖活动配置、`.cproject` 变更后也不重挂——现在**一个 watcher 覆盖
  全部配置目录**（事件按所在目录作用域刷新），`.cproject` 变更（切换/增删改配置）自动重建，且
  ReBuild/Clean All 结束后**每个**配置目录都触发各自作用域的树刷新。
- **修复：两个第五轮复审边界**：① **前导 `-` 的配置名是 MRS 合法名称**（MRS 输入规则不拒绝
  `-`，而配置目录只作为构建 wrapper 的 `cd` 目标、从不成为 make 参数）——读取侧不再拒绝
  （第四轮曾误拒），MRS 侧创建的 `-debug` 类配置在 MRVC 可正常打开、切换、增删，输出目录与
  watcher 通配均兼容；② **外部把 .cproject 改成非法配置名时给出可见警告**——此前 reload 失败被
  静默吞掉，用户会拿旧配置继续构建；现在"配置名非法"这类**解析成功但内容非法**的持久错误弹警告
  （同名缺陷去重、文件修复后重置），半写入/临时不可读仍然静默，旧模型保留直到文件修复。
- **修复：Windows 保留设备名与超长配置名（第六轮复审）**：`CON/PRN/AUX/NUL/COM1-9/LPT1-9`
  （大小写不敏感，含 `CON.txt`/`NUL.foo` 等带扩展名形态——按第一个点号前的主体判定）与超过
  **255 UTF-16 单元或 255 UTF-8 字节**的配置名此前能通过校验，但构建 wrapper 无法 `cd` 进入、
  `mkdir` 直接 EINVAL/ENAMETOOLONG——现在在校验阶段提前拒绝并给出**具体原因**（保留设备名/过长），
  打开工程与配置管理的添加/重命名同样拒绝；普通 `obj`、中文、`-debug` 名不受影响。

## V0.3.3（2026-11-19）

### 变更

- **首次使用免责声明（新功能）**：VSCode 安装扩展时不执行任何代码，声明在**首次激活**（第一次打开 MRVC
  工程树或执行任一 MRVC 命令）时以**模态弹窗**显示，每次安装仅一次（globalState 标记已读，窗口重载不重弹，
  卸载重装重新出现）；文案为双语（中英跟随界面语言）：「非官方独立项目——并非由 WCH 或 MounRiver 开发或
  提供支持。MRVC 在 VSCode 中直接打开、配置和构建面向 WCH MCU 的 MounRiver（MRS）工程，仅供开发与调试
  使用。」
- **预处理宏一致性检测（新功能，Apply 自动 + 工程右键手动）**：C / C++ / 汇编三份预处理器（Defined symbols
  (-D)）列表中，同一个宏名被定义成**不同值**时予以提示并支持一键统一——每个编译器各拿各的 -D 列表在语法上
  合法，但 C 与 C++ 翻译单元对特性开关/结构布局宏的取值不一致、汇编又看到第三种取值，是典型的一类隐蔽构建
  问题。检测采用与原属性页保存门禁一致的原文比较口径（裸 `FOO` 与 `FOO=1` 视为不同；同一列表内同名重复项
  按 GCC 语义取最后一条）。**触发时机**：① 工程右键 Properties 属性页点击 **Apply** 保存成功后自动检测——
  有发散宏时直接逐宏进入统一流程，三份一致则完全静默（Apply 高频操作不打扰）；② 工程右键新增
  **Check Preprocessor Macros（检测预处理宏一致性）**手动检测（读盘上的最新 .cproject）——有发散进统一
  流程，无发散明确报一致。**统一流程**：每个发散宏先选定要统一的值（列出当前各预处理器持有的取值与代表
  条目，可跳过），再勾选写入哪些预处理器（三项默认全选；缺失该宏的列表会补齐追加），每个宏确认即落盘并
  刷新工程，明细汇入 MRVC Preprocessor 输出面板；未提及的宏永不改动、未勾选的列表原样保留。**原属性页
  保存前的冲突二次确认模态随之移除**——同一发散改由统一流程处理（多出实际修复能力，且不再一次 Apply 弹
  两道提示）。
- **外部链接文件夹纳入自动监视（新功能）**：此前文件监视只覆盖**工程根目录**（配置三件套/源文件/obj）——
  EVT 类工程把 HAL/LIB/StdPeriphDriver 等源码树以**链接目录**形式放在工程根之外，那里新建/删除源文件
  树不会自动变化，必须手动刷新。现每个链接目录（解析后的物理路径，限工程根之外、去重）都有专属源文件
  监视器，增删源文件即时按目录作用域刷新；**链接目录被增删/改目标后自动重对齐监视器**（.project 变更
  触发，MRS2 侧外部编辑同样生效）；不存在的链接目录跳过（链接恢复后随下次 .project 变更补挂）。
- **工程树右键搜索（新功能）**：工程节点右键新增 **Search in Project（在工程中搜索）**、文件夹节点与**链接
  文件夹节点（蓝色条目）**右键新增 **Search in Folder（在文件夹中搜索）**——打开 VSCode 搜索视图并把"要
  包含的文件"预填为搜索范围，正则/大小写/替换与结果面板与手动搜索完全一致（引擎仍是 VSCode 自身搜索，
  MRVC 只做预限定）。**工程范围 = 工程根目录 + 全部外部链接文件夹的解析后物理目录**（EVT 类工程的
  HAL/LIB/StdPeriphDriver 常在工程目录之外；已在根目录内的链接与重复项自动去重），多路径以逗号
  预填进包含框。命令面板调用两个入口都会回落到当前活动工程的根（无活动工程时明确报错，不再静默无响应）；
  **包含框条目按 VSCode 搜索管线实证口径编码**（逐环核对安装内 workbench 产物：先反斜杠归一化为正斜杠、
  再按逗号拆分且中括号/大括号内的逗号不拆、含元字符的条目按 glob 解析）——路径一律转正斜杠，路径中的
  `, * ? [ ] ( ) { }` 以字符类形式（`[,]` `[*]` `[?]` `[[]` `[]]` 等，与 VSCode 自身把字面路径变 glob
  安全的内置函数同款）写入，普通路径逐字节不变；**不传查询词也不自动触发搜索**（空查询不会扫全范围，
  用户在聚焦的搜索框输入后回车即可）。

## V0.3.2（2026-11-18）

### 变更

- **修复静态库工程构建成功后终端无任何成功信息（真实库工程实测）**：静态库的归档规则（`ar`）是 `@` 静默
  的，且库工程没有 size/lst 等输出步骤——可执行工程末尾有 size 表可作成功标志，库工程则只打印
  make 命令行就结束。现构建包装器新增**成功完成行**：make 退出码为 0 时终端打印
  `编译完成：libX.a`（`Build finished: …`，仅库工程、仅终端——构建记录保持纯 make 输出；失败时不打印）。
  Windows PowerShell 链与 POSIX bash 链同步实现。

- **修复激活/展开工程时全部工程的文件图标闪烁（真实多工程工作区实测）**：文件装饰提供器（链接文件夹
  蓝色/输出目录红色/排除置灰/旗标）的三个喂入方法把"新旧**并集**非空"误当作"有变化"——只要工作区存在
  任何一个链接目录/输出目录/排除路径（常态如此），每次工程激活/展开触发的重喂**即使内容完全相同**也会
  发出"全部装饰失效"（`fire(undefined)`），VSCode 据此重绘**所有可见行**，读感即全工程文件图标闪烁，
  且一次喂入最多触发 4 次。现按**内容对称差**判定变化：相同喂入零触发；真实变化经批量窗口
  （`beginBatch/endBatch`）合并为**至多一次**失效。
- **Info 视图重排 + Flash 电源输出改会话状态（用户需求）**：**删除 GCC 工具链行与当前工作区行**
  （GCC 解析不再在该视图渲染；工作区在资源管理器本身可见）。新增 **Flash 电源输出行**：显示当前电源轨
  3.3 V / 5 V——掉电复位下载（`mrvc.flash.resetMode=powerOff`）与「掉电复位」行给目标重新上电时
  WCH-Link 实际输出的电压。**电压改为会话级状态（新 `mrvc.powerOutputRail` 命令/Info 行点击弹切换框）**：
  每个工作区/窗口打开时**默认必为 3.3 V**，只有手动切换才会到 5 V，**关闭窗口后恢复 3.3 V**——
  原 `mrvc.flash.powerOutput` 持久化设置**已移除**（设过 5 V 的用户每窗口回到 3.3 V，需重新手动切换）；
  `mrvc.flash.powerOffDelayMs` 断电时长设置不变。tooltip 注明仅 LinkE / DAPLink / LinkW 支持电源轨切换，
  且本行显示的是**下一次**操作将使用的电压——下载/电源操作进行中切换会被拒绝
  （该操作的电压在其开始时已固定）。
  新行序：配置 → 当前工程 → SDI Printf → Flash 电源输出 → 掉电复位。infotree-test 重写为
  24 断言（行序/图标/命令/会话语义/设置惰性/SDI 记账/无工程退化）。
- **修复工程根目录头文件编译报 `No such file or directory`（真实库工程实测发现）**：MRS 工程模板把
  工程根目录本身作为一条 C/C++ 包含路径存进 `.cproject`（裸形态
  `"${workspace_loc:/${ProjName}}"`，与 `.wvproj` 同目录的头文件全靠它命中；
  MRS 生成 makefile 时输出 `-I"<工程目录>"`）。MRVC 的路径解析里
  `${workspace_loc:/…}` 兜底正则先命中，把字面 `${ProjName}` 宏当成路径段解析成
  `<工程根>/${ProjName}`（永不存在的路径），再被“缺失目录丢弃”规则**静默丢弃** → 生成的 makefile
  缺根目录 `-I`，子目录源码包含根目录头文件全部失败。现裸根形态（含引号、尾斜杠变体）优先按工程根
  解析；该解析是**共用一条路径**——C / C++ / 汇编三族编译器的 `-I`、`-isystem`、`-include` 列表与
  链接脚本/其他目标文件/MAP 文件名等全部 consumers 同步修正（IntelliSense 编译数据库与 CMake 导出
  亦随之修正）。缺失目录仍按 MRS 行为丢弃（工程里不存在的目录条目）。
  由真实库工程实测：修复后头文件解析正常、构建产物与 MRS 一致。
- **修复静态库工程（`.a`）被当成可执行文件链接而失败**：MRS 静态库工程的
  `buildArtefactType` 是 CDT 的 `…buildArtefactType.staticLib`（本机 MRS 2.5.0 工程实证），旧判定
  只认 `staticLibrary` 拼写 → 库工程被判为 exe，生成的 makefile 用
  `riscv-wch-elf-gcc … -T "…/Ld/Link.ld"` 链接（静态库工程没有 `Ld` 目录）→ 构建报
  `cannot open linker script file …/Ld/Link.ld: Invalid argument`。现按 `staticLib`/`staticLibrary`
  两种拼写识别库工程，生成 `riscv-wch-elf-ar -cr "libX.a"` 归档规则（不再产生链接/二次输出规则）；
  新建库工程写回 MRS 的 `staticLib` 拼写。29 个金标字节不变。

## V0.3.1（2026-11-17）

### 变更

- **Build / Rebuild / Clean With MRS IDE（使用 MRS IDE 编译/重新编译/清理）**：工程右键新增三个**独立**的
  MRS 侧构建入口——与 MRVC 自身的 make 构建管线（F7/行内按钮/Build All）**完全并存、互不影响**，是
  “和在 MRS IDE 里点编译完全一致”的精确通道。机制与深度校验同一套：MRS 原生静默模式
  （`--mrsSilentType=build|rebuild|clean` + `.wvproj` 位置参数）+ 同一持久化隔离数据目录，但**编译日志
  实时流入专用的 `MRVC MRS <动作> - <工程>` 终端标签页**（gcc 诊断直接可见；MRS 启动噪声已过滤）。成败判读（探针实证）：`Build Finished/编译完成`=成功；
  `Build Failed/make 错误/gcc error`=**编译失败**（提示看终端）；exthost 崩溃签名=MRS 拒绝工程；
  无标记=无结果错误；`clean` 无标记即成功（与 MRS 行为一致）。取消/超时终止 MRS 进程——**三个时机
  实测杀根进程后零 MRS/make 残留**。设置 `mrvc.mrsBuild.timeoutSec`（默认 600，全量构建较慢）。
  **任务环境必须清洗（用户真机报告"编译卡住"后修复）**：扩展宿主环境里的 `ELECTRON_RUN_AS_NODE`
  会让 MRS 以纯 Node 模式启动（工作台不启动、构建不执行——探针复现：带毒环境秒退 code 9 零输出；
  清洗后 11s 构建成功），`VSCODE_IPC_HOOK` 还会把 MRS 指向宿主 VSCode——任务环境现复制宿主环境后
  删除 `ELECTRON_*`/`VSCODE_*` 两族再注入隔离目录。
  边界：不产生 MRVC 构建记录（buildContentRecord）；需要完整 IDE 安装（纯工具链配置下菜单自动
  隐藏）；同一隔离目录同时只允许一个 MRS 静默任务（校验/编译共用互斥锁，第二个触发时明确提示）；
  编译日志流入**专用的 `MRVC MRS <动作> - <工程>` 终端标签页**，少量 MRS 启动噪声
  （jump_list/env dump/`[main]` 空行）已过滤。
- **MRS 深度校验（使用 MRS 校验工程）**：工程右键新增 **Validate Project With MRS（使用 MRS 校验工程）**、
  命令面板另有 **Validate All Projects With MRS（使用 MRS 校验全部工程）**——**让 MounRiver 本体静默
  完整解析并构建一次工程**，以 MRS 自己的接受与否作为"工程在 MRS 侧合法"的最终判据（静态三文件
  契约与 XML 门禁之上的第三层校验；0.3.0 那个"MRS 读 rvGcc 无保护崩溃、静态检查查不出"的事故
  形态正是被这层覆盖的）。机制：MRS2/MRS3 原生静默模式（`--mrsSilentType=build` + 工程
  `.wvproj` 位置参数——实测只有这一形态触发静默构建，分离别名形态瞬间退出不构建）+ **独立
  VSCODE_PORTABLE 数据目录**（`~/.mrvc/mrs-validate/<mrs2|mrs3>`，持久化，首次约 45s 组件初始化
  一次性付清，之后为增量构建；实测 MRS 不改动 .project/.cproject/.template）。**判定读会话日志**：
  main.log（Main verbose 通道落盘）出现 `Build Finished / 编译完成` = 工程合法且构建成功；
  `Build Failed / 编译失败 / make 错误` = 工程合法、代码问题；exthost.log 出现崩溃签名
  （如 `TypeError reading 'match'`、`Invalid attribute name`）= **MRS 拒绝该工程**（附首个签名）；
  超时且无签名 = 无结论（可能只是慢，调 `mrvc.mrsValidate.timeoutSec`，默认 180s）。批量模式
  顺序跑全部工程，进度可取消，结果汇总进 "MRVC MRS Validate" 输出面板。已知边界：静默模式
  无 parse-only 动作（校验即真实构建，未编译工程首次会全量编译）；**POSIX 静态实证可用**——
  MRS3 Linux/mac 安装包核心 bundle 含同一套 `mrsSilentType` 处理器（cli.js / electron-main /
  workbench / ptyHost 四处齐全）、`VSCODE_PORTABLE` 隔离（electron-main 7 处）与 mrs-team
  静默命令（build/clean/rebuild Silent），启动器解析 Linux 根 ELF / mac Electron 均为 GUI 本体
  （`bin/` 下的 CLI shim 不会被解析到）；MRS2 代 Linux/mac 为纯工具链无 IDE，功能自动隐藏；
  真机未跑，首次运行若 MRS 弹隐藏模态会持续到超时——由超时终止兜底。
- **工程属性：链接器页与 MRS 对齐（用户报告）**：`GNU RISC-V Cross C/C++ Linker` 的
  **Script files (-T)** 改为 MRS2 同款 Add/Edit/Delete 列表——**Add 打开工程树/本机文件
  选择器**（本机对话框过滤 `.ld`），不再只有纯文本域；**页面归属按 MRS 重排**：General 仅
  Script files 与六个标准开关（nostartfiles/nodefaultlibs/nostdlib/gc-sections/print-gc-sections/-s），
  Libraries 仅库名（-l）与搜索路径（-L），**Miscellaneous 收纳其余全部**（Linker flags
  (-Xlinker [option])、Other objects、Generate map、Cross reference、Print link map、
  newlib-nano、float printf/scanf、nosys、Verbose、WCH printf/IQMath 与其余 flags）；
  Libraries/Linker flags 的 Add 为纯输入对话框（MRS 同款），Other objects 为文件选择。
  同时修复项目树选取的存储拼写：路径以 `${workspace_loc:/${ProjName}/rel}`（MRS 实际
  存储形态）写入，替换原 `${project}/rel` 意图——后者在渲染模板中未转义会输出
  `[object Object]`（include 路径列表的项目树添加因此从未生效，一并修复）。
  **未存储项显示 MRS 模型默认值（用户审计后修正）**：逐项核对 MRS2 的 EP 模型构造函数默认值后，
  `Generate map` 显示 `"${BuildArtifactFileBaseName}.map"`；Target 页 `Code model` / `Integer ABI`
  增加 MRS 同款 **Toolchain default** 选项（缺省即选中）、`Architecture` 同款 **Toolchain Default**、
  `Small data limit` 显示 8、`Tuning` 显示 `default`；C/C++ 语言标准增加 **Toolchain default** 选项，
  缺省显示 gnu11 / gnu++11；Create flash/listing/print size 三个开关缺省显示为**勾选**（EP 模型
  enabled=true）；Print size 的 Size format 缺省 Berkeley、Create flash 的 Output file format 缺省
  Intel HEX。反之 `Linker flags`（`c.linker.flags`）与 `Library search path`（`c.linker.paths`）在
  MRS 模型里默认就是**空表**——属性页截图里的 `-print-memory-usage` 与 `../`、`StdPeriphDriver`
  是该工程**实际存储**的行，并非默认值，故这两项保持空表显示。未改动时 Apply 不写盘，字节保持原样。
- **工程属性：Target Processor 页与 MRS 完全对齐（用户报告三项）**：补上遗漏的
  `Floating point`（None/RVF/RVFD/RVFDQ）下拉与 `Vector Cryptography extensions (RVV)` 勾选——
  RVV 在 CDT 里是枚举而非布尔，勾选写入 `...option.isa.rvv.zve64x_zvl64b_zvbb`、取消写入
  MRS 同款空后缀形态 `...option.isa.rvv.`；`Tuning` 从文本框改为 MRS 同款下拉
  （Toolchain default / Rocket / Generic / Size）；控件顺序按 MRS 重排为
  RVM、RVA、Floating point、RVC、RVXW、RVB、RVV、Zmmul，Tuning 移到 Code model 之前；
  各下拉选项补齐真实编译开关提示（`-march=`、`-mabi=`、`-mcmodel=`、`-mtune=`、`-mstrict-align`
  与 F 扩展命名），与 MRS 选项文案一致；`Code model` 仅保留 MRS 的三项
  （Toolchain default / Medium Any (-mcmodel=medany) / Medium Low (-mcmodel=medlow)，
  移除多余的 Medium Medium）；`Align` 的首项按 MRS 原文显示
  `Toolchain default (-mtune)`。**字符串控件区分单行/多行**：`Small data limit` 与
  `Generate map` 改为 MRS 同款单行输入框（此前误用多行文本框），其余 “Other ... flags”
  字段保持 MRS 同款多行文本框（Shift+Enter 换行）。
- **工程属性：C++ Compiler 五个页面与 MRS 对齐（用户报告）**：`Includes` 补上
  **Include system paths (-isystem)** 与 **Include files (-include)** 两个列表；`Optimization`
  按 MRS 重排——**Language standard**（补齐 MRS 全部 17 个 C++ 标准选项与真实 `-std=` 提示，
  含 `default` Toolchain default）、**ABI version**（选项标签按 MRS：`0 (most conforming)`、
  `1 (from G++3.2)` 等，含 Toolchain default）从 Miscellaneous 移入，四个 `-fno-*` 方言开关
  （exceptions/RTTI/__cxa_atexit/thread statics）同步移入；`Warnings` 按 MRS 顺序与文案重排
  （ABI violations → class privacy → no-except → virtual destructors → uncast NULL →
  sign promotion → Effective C++，如 `-Wctor-dtor-privacy` 拼写修正）；`Miscellaneous`
  补上 **Generate assembler listing / Save temporary files (Use with caution!) / Verbose**
  三个开关。**Defined/Undefined symbols 与 Include paths/system paths/files 全部改为
  MRS 同款 Add/Edit/Delete 列表控件**（此前是纯文本域），C/C++/汇编三处一致。
- **工程属性：C++ Linker 补齐为 C Linker 的完整镜像（round34 P3）**：`General` 补上
  nodefaultlibs / nostdlib / print-gc-sections / strip；`Miscellaneous` 补上
  **Linker flags (-Xlinker)**、**Generate map**（MRS 默认 `"${BuildArtifactFileBaseName}.map"`、
  单行输入）、Cross reference、Print link map、float printf/scanf、Verbose，页面归属与 C Linker
  一一对应。另修复符号列表对话框标题：Defined/Undefined symbols 等 text 模式的弹窗此前回退为
  “Add include file”，现按类别显示 “Add defined symbol / Add undefined symbol / Add include path”
  等正确文案。
- **工程属性：路径类列表在 Apply 时校验（用户请求）**：`${workspace_loc:/${ProjName}/…}`
  这类路径写错会静默断构建，故 Apply 前先校验**本次新增或修改的行**（工程里原有的行不复查，
  避免打开旧工程就被提示）：目录类（Include paths / system paths / Library search path 等）、
  文件类（Include files / Other objects）与链接脚本（Script files）分别按目录/文件/任意存在
  校验。**语法错误即硬错误**：`${` 未闭合、多余的 `}`、宏名非法、`workspace_loc` 缺 `:` ——
  聚合列出后直接拒绝写入（不弹确认、一个字节都不写）；**未知宏名**（不在
  `workspace_loc / ProjName / project / workspace_parent / build_type / config_name /
  PARENT-n-PROJECT_LOC` 之内）与**解析后不存在的路径**（支持 `workspace_loc:/${ProjName}/…`、
  `${ProjName}`、`${project}/…`、`${PARENT-n-PROJECT_LOC}/…`、绝对路径与相对工程根路径）
  则弹模态确认，逐条列出问题后再由用户选择 **仍然保存 / 返回修改**；返回即中止整次 Apply，
  不产生部分写入。符号/编译选项等文本列表不参与路径校验。
- **工程右键 MRS Operations 子菜单顺序（用户指定）**：`Open With MounRiver IDE` 移到
  `Validate Project With MRS` 之下——五项固定为 Build With MRS IDE → Clean With MRS IDE →
  Rebuild With MRS IDE → Validate Project With MRS → Open With MounRiver IDE（显式
  group/order 排序，不再按标题字母序）。
- **工程属性：链接器补上 `Use picolibc`（round35 P3）**：C/C++ Linker 的 Miscellaneous 页
  在 IQMath 之后新增 MRS2 同款枚举（存储 `c.linker.picolibc` / `cpp.linker.picolibc`，值
  `disabled / double / integer / minimal`，模型默认 `disabled`；选项文案用 MRS 原文
  `-Dformat-default=double|integer|minimal`）。未存储时显示 Disabled、未改动时 Apply
  不写盘；`cppld.libs` 的页面描述修正为仅 `-l` / `-L`（原描述误含 extra objects 与
  WCH 库，实际字段在 Miscellaneous）。
- **round37 复审修复**：①**picolibc 链接参数闭环**：构建侧 `linkerOptionsFor` 读取
  C/C++ 各自的 `picolibc`，启用时生成
  `-Wl,--defsym=vfprintf=__<d|i|m>_vfprintf -Wl,--defsym=vfscanf=__<d|i|m>_vfscanf
  --specs=picolibc.specs`，并抑制 newlib-nano / `-u _printf_float` / `-u _scanf_float`
  （`--specs=nosys.specs` 仍按独立开关）；makefile 与 CMake 共用该函数，两条链路均加断言。
  ②**C Linker 模型默认值**：未存储时 `-nostartfiles` / `--gc-sections` /
  `--specs=nano.specs` / `--specs=nosys.specs` 按 MRS2 的 CLinker 构造函数默认开启
  （C++ 保持关闭），属性页勾选与构建参数一致。③**CMake 导出路径守卫**：导出子目录名经
  `safeExportDirName` 校验（拒绝路径分隔符、`..`、Windows 保留字符、尾随点/空格）并
  `path.resolve` 复核必须位于用户所选目录下一层，防止恶意 `.project` 显示名越界删除。
  ④**POSIX 大小写身份**：新增 `foldPathOnPlatform()`（仅 Windows 折叠），构建锁、链接
  目录归属、IntelliSense 文件/上下文键、项目激活键与链接文件夹自检统一改用，
  `/work/Foo` 与 `/work/foo` 在 Linux 不再合并。⑤**新建工程父目录**：`/`（及 `//`）
  不再被规范化为空串，文件系统根目录可作为父目录。⑥**parallelJobs 运行时校验**：
  `mrvc.build.parallelJobs` 非整数/字符串/0/负数回退自动值，正整数上限 64；
  `build.verbose` 仅接受 normal/full/concise。
- **round38 复审修复**：①**picolibc 编译期闭环**：`cCompilerOptions` /
  `cppCompilerOptions` 在对应语言启用 picolibc 时追加 `--specs=picolibc.specs`
  （编译器据此加入 picolibc 的 `-isystem` 头文件目录，`<picolibc.h>` 可编译）；链接期
  参数不变，未启用 picolibc 的工程输出字节不变（golden 29 identical）。IntelliSense
  （compile_commands.json）无法理解 GCC specs，改为显式追加工具链的
  `riscv-wch-elf/picolibc/riscv-wch-elf/include` 目录（存在才加），不把 `--specs`
  交给 cpptools/clangd。②**CMake 自拷贝守卫大小写**：`copyTree` 的跳过判断改用
  `samePathOnDisk()`（平台折叠 + `realpathSync.native` 兜底），Windows 下 `EXPORT`
  与 `export` 同目录不再递归自拷。③**POSIX 去重收口**：`solutionCandidates()` 的
  `.wvsln` 去重与 `locateInstall()` 的安装候选去重改用 `foldPathOnPlatform()`，
  Linux 上仅大小写不同的候选不再合并。
- **round39 复审优化**：CMake 导出的自拷贝守卫不再逐条目 realpath——`copyTree`
  每次导出只预解析一次跳过目录的身份（平台折叠快速路径零系统调用），realpath 兜底
  仅对**目录**条目执行（junction/symlink 别名仍可识别）；240 文件探针从「每条目
  2 次 realpath」降为整棵树常数次，并加调用计数断言防回归。
- **round40 复审修复**：round39 把 realpath 兜底 gated 在 `isDirectory()` 上，而
  Windows junction / POSIX symlink 的 `Dirent` 是 `isDirectory()===false +
  isSymbolicLink()===true`——「别名指向导出目录」会落进 `copyFileSync` 并以 EPERM
  失败。兜底条件扩为**目录或符号链接**（`entry.isDirectory() || entry.isSymbolicLink()`），
  并加 junction 回归探针：真实导出目录被跳过、别名条目不复制、兄弟文件照常拷贝；
  普通文件依旧零 realpath 开销（round39 的计数断言原样保留）。
- **Linux 打开工程修复（用户报告「linux 上 Open With MounRiver IDE 失效」）**：
  ①启动环境**清洗 `ELECTRON_*` / `VSCODE_*` 两族变量**——扩展宿主的
  `ELECTRON_RUN_AS_NODE` 会把 MRS 的 GUI 启动器变成纯 Node 进程（窗口永不出现），
  `VSCODE_IPC_HOOK` 则指向本 VSCode（与构建路径 mrsTaskEnv 同源；此处**不**设置
  VSCODE_PORTABLE，GUI 使用 MRS 自己的配置档案）；②Linux 追加 **`--no-sandbox`**——
  .deb 桌面入口（MounRiverStudio3.desktop → beforeinstall/load.sh）官方启动恒带
  该参数，root 会话无它不启窗；③POSIX 启动补上 **cwd=工程根**（与 Windows 的
  -WorkingDirectory 对齐）；darwin 不加 --no-sandbox（官方 .app 双击不带）。
  **追加固化**：任务环境的 `env` 选项只会**合并**、无法移除宿主已注入的变量，
  故 POSIX 包装脚本自身先 `unset ELECTRON_RUN_AS_NODE / VSCODE_IPC_HOOK` 等
  十个已知毒变量（硬编码名单，dash/bash 通用）再后台启动——环境清洗不依赖
  任务 env 的合并语义。**再固化（真机 A/B 定案后）**：前台终端跑同一条命令
  能开、任务里不能，根因是**任务 pty 复用/关闭时的 SIGHUP**——后台子进程的
  stdin 还挂在任务终端上，pty 关闭即静默杀死 GUI（日志为空、无窗口）；
  包装脚本改为 **`nohup … </dev/null`**（stdin 脱离 pty + 忽略 HUP）并把
  输出写入 `/tmp/mrvc-open-mrs.*.log`（mktemp 每次新建，失败可诊断）。
  **终版固化（真机复刻定案 2026-11-17）**：桌面终端 1:1 复刻包装脚本
  （unset + setsid + nohup + `</dev/null`，cwd=~）**成功打开工程**，任务侧失败
  ——故任务启动强制与被证明可行的手动形态完全一致：①POSIX cwd 改为
  **`os.homedir()`**（原为工程根）；②GUI 用 **`env -i` 白名单环境**启动
  （HOME/USER/LOGNAME/PATH/LANG/DISPLAY/XDG_SESSION_TYPE/XDG_RUNTIME_DIR/
  DBUS_SESSION_BUS_ADDRESS，全部带会话缺省回退）——任务 env 的合并语义
  无法移除的注入变量从此不可能到达 GUI；③setsid/nohup/诊断日志保留。
  **前台化重构（env -i 仍失败后的最终形态 2026-11-17）**：五种后台化包装
  （nohup/setsid/env -i 变体）在任务里全部静默死亡、同一命令在桌面终端却能
  打开——VSCode 任务机制本身会回收后台化子进程，故 POSIX 改为**前台运行**：
  `sh -c 'exec env -i <白名单> "$1"…'`——任务进程就是 IDE 本体，任务存活期
  =MRS 窗口存活期（不再有后台堆积/回收问题），IDE 自身输出直接流入任务终端
  （失败自带诊断）；关闭窗口任务即结束（正常退出为 0 不弹错）。Windows 分支
  保持 PowerShell 分离启动不变。
  **✅ 2026-11-17 用户真机确认：Linux 上可正常打开 MRS 工程。**
- **round42 复审修复（2 P3）**：①**POSIX 启动环境改为「保留全桌面会话 +
  前缀式卸载毒变量」**——`env -i` 白名单会丢弃 `XAUTHORITY` / `WAYLAND_DISPLAY`
  / `TMPDIR`（及 macOS 会话变量），Wayland/XWayland 或 macOS 启动可能失败；
  改为 `for v in $(env | grep -oE "^(ELECTRON_|VSCODE_)[A-Za-z0-9_]*"); do
  unset "$v"; done` + `exec`——桌面会话环境原样保留，只按**前缀**卸载扩展宿主
  注入的毒变量（枚举不完备也不漏），参数与 cwd 不变；②README 的 Open With
  MounRiver IDE 行同步前台化形态（Windows 分离启动 cwd=工程根 / POSIX 前台
  exec + cwd=$HOME + Linux `--no-sandbox` / 任务存活期=MRS 窗口存活期）。
- **Sync Setting Across Projects 页修复（round43/44）**：①**枚举种子与属性页
  共享同一 `readEnum()`**（含 `option.base.*` 中缀识别与模型默认回退）——此前
  base 形态工程/未知枚举值会被下拉第一项静默改写（如 GCC12→GCC8）；未知完整 id
  渲染为 `(current)` 合成选项并在 Apply 时**原样回写**（`data-current` 标记，
  不再双拼 `enumBase`）；②**`(default)` 同步写模型默认选项**（fp→`none`、
  picolibc→`disabled`）——旧逻辑 `setOptionValue(undefined)` 对已有 enumerated
  值是设计性 no-op，目标工程保留旧值却报成功；无模型默认的字段明确跳过并计数
  上报，不再伪报 OK；③**Apply 增加 in-flight 互斥**（重叠 applySync 提示
  busy 后返回）；④Sync 页自动跟随属性页新增字段（含 RVV 这类自定义 get/set
  的枚举存储勾选框——走字段自身 setter，不走通用 setOptionBool）。
- **Sync 页（续，round45）**：枚举解码拆为 **`readEnumInfo()` 返回
  `{ value, verbatim }`**——`data-current` 标记只打在**完全外来 id**（verbatim）上，
  已知 `enumBase` 下的未知 suffix 渲染为普通 `(current)` 项且 Apply 正常合成
  `enumBase + suffix`（此前这类合法 id 会被剥掉前缀写成裸 suffix）。

（0.3.0 遗留真机验证项：WCH-LinkE/DAPLink/LinkW 电源轨、SDI 原生
reset+enable 的 CDC 实时输出、clean 阶段取消 rebuild 的终端行为、多工程集合的 Build All/
链接文件夹/编译/烧录。）

## V0.3.0（2026-11-13）

### 变更

- **树单击工程行即激活（0.3.0）**：Project Explorer 里**单击工程行即设为活动工程**（选择=激活，
  Info/编译/下载随动）；挂在既有的 500ms 防抖选择处理器上，同一工程重复选择不重复触发（root
  比对防重入）。
- **工程树作用域刷新（0.3.0）**：文件监视与编译结束后的刷新**不再整树重建**——watcher 事件只记录
  "发生变化的目录"，树只重读对应节点（源文件所在目录 / 编译输出目录）；编译任务运行期间树保持
  冻结，任务结束后只刷新被触及工程的输出目录节点。链接文件夹的蓝→白→蓝整树闪烁因此消失。
  全树刷新仅保留在：手动 Refresh、工程集合变化、配置文件（.project/.cproject/.template）变更
  （后者需要重新解析工程，属于必要的工程级刷新）。
- **编译/下载进度提示与手动结束（0.3.0）**：工程行内 **Build / Rebuild / Download**（含右键
  **Build Project And Download**）运行期间弹出可取消的进度通知（正在编译 / 重新编译 / 下载
  “工程名”）。通知覆盖 makefile 生成到任务结束的整个等待期；点取消会终止当前 `make` 或
  OpenOCD 任务——重建先终止 clean 阶段并跳过后续 build，编译并下载则同时停止后续下载。
  Clean 保持原有行为，不显示进度通知。
- **SDI PRINT 监视器（读取端）**：树标题工具组新增 **SDI PRINT Monitor**（命令面板含 停止 命令）。
  勾选 **SDI Printf** 的工程在**主下载成功后**自动执行 **WCH-Link 原生“复位+使能”pass**：通过
  MRS 同款 `MRSFunc_FlashOperationExB`（flags = RESET|SDIPrintf = 0x11）在**一次 DLL 会话**内
  复位目标并写入 SDI printf 开关（MRS 官方实现即此路径；`McuCompiler_SetSDIPrn` 的参数是
  **禁能位**，0 = 使能）。此前尝试的 OpenOCD `sdi_printf enable` **不可用**：它让 Link 重新
  枚举 USB、当场杀死所在会话（真机日志停在 `SDI_PRINTF ENABLE`，没有 init/reset），也无法在
  同一次会话里完成“复位 + 使能”。pass **不再自动打开 VSCode 串口监视器**（用户可能正用
  SSCOM 等外部串口工具占用 WCH-Link 的 CDC 口，自动开会与之冲突）；要抓复位后的启动输出，
  请在**下载前手动打开 SDI PRINT Monitor**（EVT 例程 banner 只在 main 开头打印，晚开会错过）。
  pass 失败只告警，不影响已成功的下载。之后芯片的 printf 经 Link
  解码从其 CDC 串口持续输出。监视器在 VSCode 终端里实时显示该输出：串口**只认
  `VID_1A86/PID_8010`（"WCH-Link SERIAL (COMx)"）**，板载/独立 CH343/CH340 等 USB 串口绝不会
  被自动选中；多台 Link 弹选择框；`mrvc.sdiPrint.port` 可显式指定、`mrvc.sdiPrint.baud`
  为打开参数（SDI 流与波特率无关）。读取实现内置 **serialport 11**（MRS2 自带串口终端同款，
  N-API 预编译 win32-x64 / linux-x64 / darwin，随包发货）。串口打不开时终端**保留错误信息**
  （并提示可能被其他串口工具占用），不再瞬间消失。**下载成功后只执行上述原生 pass，不自动
  打开监视器**；监视器由用户按需手动启动（下载前启动即可捕获启动输出）。
- **修复：下载设置复选框保存丢失**：下载设置页的导航项 `<div class="nav-item" data-page="dlset">`
  在 DOM 中先于页面容器，收集脚本的裸 `[data-page="dlset"]` 选择器命中导航项——复选框查找全空，
  8 个布尔**恒写 false** 却仍提示"保存成功"（下拉/文本走 getElementById 不受影响）。修复=选择器
  限定 `.page[data-page="dlset"]`，并加行为级回归（提取真实 emitted collectDl 对 nav-shadow DOM
  求值，裸选择器必 FAIL）。
- **修复：属性页 Apply 会删 enumerated 选项的 value 属性（导致 MRS 打不开工程）**：CDT/MRS 给
  enumerated 选择存的是 **base 中缀形态**（`…option.base.target.rvGcc.8`），MRVC 的枚举读取只认
  `…option.target.rvGcc.` 前缀、解析不出 → 下拉框回落到第一项"Project default"→ **Apply 时把
  `value` 属性整个删除**；而 MRS 自己的解析器对 rvGcc 选项**无保护地 `value.match(...)`**——属性
  缺失即扩展崩溃，工程树挂载失败，**该工程在 MRS2/MRS3 里也打不开**。已修复：枚举读取识别 base
  形态（下拉正确显示当前值）；enumerated 选项的清除**永不删除 value 属性**（MRS 硬约束）。
  受影响工程（属性页 Apply 过即中招）的 `.cproject` 已按其
  GCC8 工具链补回 `value` 属性，可直接打开。**本轮再加一道结构性保险**：Apply 先按渲染时的
  快照逐字段比对，**只写入用户真正改动的字段**——未改动选项在 `.cproject` 里保持逐字节不变
  （回归探针：整表原值回发后文件字节相同）；下拉框不认识的既有枚举值渲染为 `(current)` 并
  原值回写，绝不被第一项覆盖；原本不存在的选项在未触碰时也不会被"顺手创建"。**写前还有结构门禁**：
  `.cproject` 的原始 XML 先过严格校验（标签栈 + 根外文本/裸标记 + 标记位置 + 字符数据/属性值
  的词法规则：裸 `&`、未声明实体、属性值裸 `<`、字符数据 `]]>`、注释 `--`、非法 XML 1.0 字符与
  非法字符引用如 `&#0;`，以及**非法 UTF-8 字节**——按 fatal 模式解码，绝不把坏字节静默替换成
  U+FFFD 再写回），不合法时直接报错并指向「检测并修复工程配置」，一个字节都不写。
- **修复：工程树 Refresh 按钮不刷新工程内的文件列表**：刷新命令只重扫工作区的"工程根集合"，
  工程集合没变时不会发出变更事件，VS Code 继续显示缓存的子节点——在工程里新增/删除文件后
  （例如删掉旧日志）点刷新毫无效果。现在刷新结束**无条件**发事件，树对每个展开的目录重新
  `readdir`。
- **检测并修复工程配置**：工程右键/命令面板新增 **Audit And Repair Project Configuration
  （检测并修复工程配置）**。体检项：①enumerated 选项缺 `value` 属性（本次 MRS 打不开事故的
  通用化——**可自动修复**：移除该选项，CDT 语义=继承默认，MRS 读者不再看到坏元素）②`.template`
  Address 非 0x 格式（**可自动修复**：清空，下载回退自动推断）③rvGcc 值形态异常④`.project`/
  `.cproject` XML 结构/语法损坏（标签栈 + **根外文本/裸标记检查** + **CDATA/DOCTYPE/XML 声明
  的位置约束** + 重复属性 + **字符数据与属性值的词法规则**：裸 `&`、未声明实体、属性值裸 `<`、
  字符数据 `]]>`、注释 `--`、**非法 XML 1.0 字符**（原始控制字符、`&#0;`/surrogate/noncharacter
  等非法码点）与**非法 UTF-8 字节**——严格 XML 解析器拒绝、而宽松解析器"能读"的形态都会被报出；
  DOCTYPE 内部子集的 `<!ENTITY>` 声明会被识别，合法文档不误报）⑤`.project` name 与文件夹名不一致（③④⑤仅报告）。修复前**逐文件
  备份**到 `.vscode/mrvc/repair-backup/<时间戳>/`，模态列出全部问题、显式确认才写入。
- **使用 MounRiver IDE 打开**：工程右键新增 **Open With MounRiver IDE（使用 MounRiver IDE 打开）**——用当前生效的 MRS 安装
  打开该工程的 **`<工程名>.wvproj`**（MRS 以 .wvproj 工程文件为打开入口，而非文件夹）；
  启动参数与 MRS 安装器注册的 Shell 右键同款：**两个独立参数 `-m` + 工程文件**
  （扩展内部自用的 `-m=` 连写形态在真机只设标题、不挂工作区——窗口空载，已实证避开）。
  **Windows 实际形态**：PowerShell `Start-Process -WorkingDirectory <工程根> -ArgumentList
  '-m','"<.wvproj 绝对路径>"'`（绝对路径**带内嵌双引号**），脚本经 `-EncodedCommand`
  （base64 UTF-16LE）送达——PS 5.1 的 -ArgumentList 不给元素加引号，内嵌引号保证含空格的
  绝对路径仍作为单个参数到达；MRS 自身要求绝对路径（相对文件名会弹 "The following file path
  is not absolute"，真机实证），`-Command` 通道会剥掉内层引号，故必须走 EncodedCommand。
  **POSIX**：`sh -c '"$1" "$2" "$3" >/dev/null 2>&1 &'` 传**绝对路径**，引号天然支持空格。
  启动器自动解析：Windows `MounRiver Studio {2,3}.exe` / Linux `mounriver-studio {2,3}`
  （根或 bin/，名字带空格） / macOS `Contents/MacOS/Electron`。启动经**分离包装**——任务瞬间
  完成，MRS 独立存活，不在任务列表留下常驻实例（GUI 与窗口同寿命，常驻任务会堆叠并弹出旧实例
  选择框）；包装任务失败（含 executeTask 拒绝/瞬间退出）经执行身份缓冲的监听器可靠上报；
  当前生效配置为纯工具链（无 IDE）或工程缺 .wvproj 时明确报错。
- **掉电复位 + 电源输出**：**Info 视图 Power-Off Reset 行（点击即执行）/ 命令面板**新增 **Power-Off Reset（掉电复位）**——经 WCH-Link
  电源轨对目标 **断电 → 延时 → 上电**（OpenOCD `pow3v3/pow5v off|on`，本机 fork 实证；两路共用
  电源状态，只发实际供电一路）。设置 `mrvc.flash.resetMode=powerOff` 后**下载自动走断电流程**：
  断电一次 → 延时 → 上电与烧写在**同一 OpenOCD 会话**完成；`mrvc.flash.powerOutput` 选 3.3V/5V、
  `mrvc.flash.powerOffDelayMs`（0–10000，默认 100）控制断电时长。适用于 NRST 被调试接口复用的
  1/2-wire 芯片——模式切换由属性页 FFI dbgMode 完成，掉电复位使其生效。**型号门禁**：可控电源输出
  仅 WCH-LinkE / DAPLink / LinkW 支持（官方手册口径）——普通版 WCH-Link 在命令/下载前被模态明确拦截，
  不再跑两个注定失败的 OpenOCD 段；无 pow 命令的旧 fork 日志（`invalid command name`）按真失败处理。
  **成功证据**：断电/上电两段都以本次日志中的标记行（`MRVC_POWER_OFF_OK` / `MRVC_POWER_ON_OK`，
  紧跟在电源轨命令之后输出）为 done 判据，exit 0 本身不算——未编译工程没有 `obj/` 时 OpenOCD
  不写日志也会 exit 0，过去会被误判为"复位完成"而电源轨从未动过；日志目录现自动创建，日志被
  索引器/杀软占用时改用本次唯一文件名，旧日志不会污染判定。**任务未启动**（拿不到进程结束事件）
  一律判失败——即使日志里出现标记也只可能是陈旧内容。
- **下载瞬态重试**：**使能与掉电复位各内部段**经 OpenOCD `-l` 日志识别 WCH-Link 重新枚举类瞬态
  失败（`wlink open error` / `unknown wch-link` / USB 上下文的 open 失败），自动退避重试（最多
  2 次）；**主下载不带 `-l`**——`--log_output` 会把进度 echo 整体重定向进文件、任务终端只剩横幅
  （0.2.9 的"看起来没反应"回归），主下载保持终端实时进度、不重试（重枚举风险已由前置段的分类器
  与 1.2s 等待吸收）；传给 OpenOCD 的日志路径一律**正斜杠**（Jim Tcl 吃反斜杠——此前会在工程根
  落下扁平怪名日志文件）。已知边界：文件名含 "link" 的打开错误会被误判为瞬态（代价=内部段一次
  多余重试）。
- **Info 信息视图**：工程列表下方新增 **Info** 视图，五行显示 ①当前生效 MRS 配置（IDE 安装还是
  纯工具链、MRS2/MRS3、安装路径、偏好回退状态；点击行直达 MRVC 设置）②当前选中工程名
  ③该工程的工具链（名称与前缀；与构建链同源——`mrvc.customToolchains` 合并后的生效安装，
  自定义工具链也正确显示）④**SDI Printf 状态**：WCH-Link/CommunicationLib 只提供写命令
  （`McuCompiler_SetSDIPrn`）、**没有回读接口**，所以该行只反映 MRVC 本次会话下载时“复位+使能”
  步骤的结果（已使能 / 上次失败 / 本次下载未使能 / 未知；重载窗口后回到未知，打开监视器时
  若找不到 WCH-Link 串口也会重置为未知），点击行打开 SDI PRINT 监视器。⑤**Power-Off Reset
  行（0.3.1，点击即执行掉电复位）**。工程切换、`mrvc.*` 配置修改后**自动刷新**。
- **编译链路零重复解析**：生效安装的解析本就按设置键缓存（不改设置不重验）；本轮再补
  工程级工具链解析 memo（同输入直接复用，`mrvc.*` 配置变更即失效），并新增计数 seam
  断言"设置不变时重复编译不再触发安装重探测"。POSIX 架构核对保持每次编译执行（警告不消失）。

## V0.2.9（2026-11-10）

### 变更

- **Erase All 下载日志补齐进度输出**：勾选 **Erase All** 的工程走手工展开的 OpenOCD 脚本，
  此前 `flash write_image` / `verify_image` 在默认日志级别下一行输出都没有——任务窗口只有
  `device id` 与 `shutdown command invoked`，看起来像"点了没反应/没下载进去"（实际已写入并校验）。
  现在脚本在该分支输出与内置 `program` 命令同构的 `** Programming Started **` /
  `** Programming Finished **` / `** Verify Started **` / `** Verified OK **` /
  `** Resetting Target **`；失败时错误行照旧可见且任务以非零退出码结束（下载失败提示不受影响）。
- **下载前目标芯片一致性校验（对齐 MRS2/MRS3）**：此前把 CH32V307 工程下载到 CH32V407 芯片上
  会照常烧写（板子自然不运行），而 MRS2/MRS3 会拒绝这种系列不匹配的下载。现在下载前用
  `MRSFunc_GetLinkedMCUID`（与 Download Settings 的 Linked MCU Type 同一查询）取 WCH-Link 上
  芯片的 flash-control id，与工程 `.template` 目标芯片的 flash-control id（MRS2 `getFlashControl`
  同一语义：SDK `<series>-flash.json` 的 `id`，含 `special` 单型号覆盖——如 CH32V203CCT 实为
  CH32V205 的 id 206——以及 `mcu.slice(0,-1)` 的 zip 名容错）比对；两者都已知且不同时弹
  **模态警告**（显示的连接型号 vs 工程目标型号），只有显式选择"仍然下载"才继续，取消/Esc 中止
  下载。查询结果**只在初始化确认完成时采信**（设备打开且 CompareVersion 返回 0；裸查询可能返回
  Link 自身 id，6 恰好与 CH32V30x 撞号——初始化失败、需升级固件、无 `wchlink.wcfg` 等情形一律按
  "未知"静默放行）。查询在任何环节不可用（SDK 芯片库缺失、无 Link、FFI 桥失败、未知 id）时同样
  不改变既有下载流程。机制说明：MRS2/MRS3 是把工程 chipId 交给
  `MRSFunc_FlashOperationExB`、由 DLL 在烧写时报 10006 "Chip type mismatch."；MRVC 的烧写走
  OpenOCD，故把同一 id 比对前置到下载之前。共享 family id 的系列（如 78 = CH32M007 与
  CH32V002/4/5/6/7）在提示里全部列出，避免显示错别名。无 `.template` 的 EVT 工程（下载地址
  由源文件前缀推导）没有可比对的目标芯片，**不会发起一次无意义的 Link 查询**。
- **下载目标修正（.template Target Path，先询问不自动改）**：EVT 工程常记录跨工程的
  Target Path（如安装包工程记录的是同一工作区内**另一工程**的 `.hex` 相对路径，本机并不存在该文件），
  下载时虽已按回退链使用本工程产物，但 `.template` 仍留着失效值。现在**点下载时**若记录的
  Target Path 指向不存在的文件、而本工程构建产物存在，则**弹窗询问是否修改 `.template`**
  （默认不修改：取消则保留原值、按回退目标照常下载）；用户确认后回写为相对本工程的产物路径
  （MRS 惯例写法），并提示修改成功、可重新点击下载。目标文件存在的场景（包括有意共享其他产物、
  Merge.Bin 等）一律不改动；`.template` 其余行保持字节保真。
- **未编译提示**：工程从未编译、既没有 `.template` 指向的固件也没有本工程构建产物时，下载不再
  弹文件选择器，而是明确提示**先编译工程再下载**（应生成的产物路径随提示给出）。
- **Linked MCU Type 查询对齐 MRS2（0.2.9）**：Download Settings 的 **Linked MCU Type** 此前在
  LinkE 等新型号上查不到（`MRSFunc_GetLinkedMCUID` 无前置初始化时返回的是 Link 自身 id 2/6 而非
  MCU 家族号）。现按 MRS2 getChipID RPC 的顺序先做一次 OpenDevice → CompareVersion → CloseDevice
  初始化（POSIX 进程内 koffi 与 Windows PowerShell 桥同实现；Windows 侧 CompareVersion 以
  try/finally 保证关闭设备），再查询并用芯片库把 SDK 系列 id 解析成显示名（如 CH32V30x）回填；
  无 `wchlink.wcfg` 时保持旧的裸查询回退。
- **免责声明（非官方）**：README 顶部与扩展描述（package.json `description`）显式声明——MRVC 为
  个人独立开发项目，**非 WCH / MounRiver 官方开发或官方支持**，仅供开发调试使用。
- **市场图标去白边**：`resources/icon.png` 重绘为**透明圆角、黑底满铺**（此前为白底+四周留白，
  在扩展市场/扩展视图的图标块里会显示一圈白色）；图形与 0.2.8 定稿一致（黑底白图、四边引脚、
  MR/VC 方框内排布）。

## V0.2.8（2026-11-09）

### 变更

- **工程合法性收紧（三文件：`.wvproj` 打开标记 + `.project`/`.cproject` 附属文件，单一契约）**：明确
  工程语义——**MRS 工程通过「工程名.wvproj」打开（标记与入口），且 `工程名.wvproj`、`.project`
  （可解析工程描述）、`.cproject`（构建配置）三文件同时存在才进入发现树**（仅有 `.project` +
  `.cproject` 的 MRS1-era 旧目录不再进入树）。发现/加载/状态恢复/刷新/文件监听**五处共用同一判定**：
  三文件缺一的半删除/探针残留目录此前会在加载时以 ENOENT 崩出（"打开 MRS 工程失败：no such file
  or directory … .cproject"），现在发现阶段直接跳过、显式 `add()` 给出明确警告（列出实际缺失的
  文件，且目录消失/不可读也不再抛出中止整次扫描）、状态恢复同样要求三文件齐全；**已加载工程运行中
  删除任一必需文件不再留僵尸**——文件监听与 Refresh 都会把它从树里移除（此前只监控 `.project`
  删除）。Open MRS Project / Solution 的文件过滤器**只处理 `.wvproj` 与 `.wvsln`**（`.project`/
  `.cproject` 是附属文件，不是打开对象）。Solution 恢复探测（深度 0）语义随之澄清：合法工程根仍
  截停（工程目录永不含 solution），残缺目录不再算工程根——其直属 `.wvsln` 会被收集。
- **WCH-Link 固件版本检测（只读，烧录前）**：下载前对已连接的 WCH-Link 做一次**只读**固件版本
  核对（OpenDevice → CompareVersion → GetDeviceVersion → CloseDevice，零写入、零 IAP 切换，任何
  检测失败都静默放行绝不阻塞下载）——版本低于安装目录 `wchlink.wcfg` 的期望值时弹模态提示（显示
  Link 型号与当前/期望版本，语义与 MRS3 下载前的 doUpdate 检查一致），提供 **打开 WCH-LinkUtility**
  （由它完成固件升级）与 **仍要烧录** 两个选择；**只有显式点击"仍要烧录"才继续**——Esc/关闭对话框
  一律取消本次下载（与 MRS 的取消语义一致，绝不带着已知过旧的固件静默烧录）。设备版本不在有效
  10–99 区间（FFI 读到垃圾值）时静默跳过检测，绝不显示伪造版本号；Windows 检测脚本以 finally 保证
  CloseDevice（异常路径不占用 USB 设备）。版本判定依据 `wchlink.wcfg`（MRS3 安装自带，DLL
  自行解析）；MRVC **不实现固件刷写本身**——升级动作完全交给 WCH-LinkUtility。实现沿用既有
  wlink 桥（Windows PowerShell P/Invoke 新增 4 个只读声明；POSIX koffi 新增同款绑定，
  `int*` 出参以 Buffer 传递），新增只读导出与既有 8 个配置型操作互不影响。
- **懒激活（打开文件夹不再立刻扫描/建分析）**：`activationEvents` 从 `workspaceContains`（打开
  含 MRS 工程的文件夹即激活，激活后 800ms 自动扫描 + 生成编译数据库）改为 **`onView` + `onCommand`**
  ——打开文件夹后 MRVC 完全不启动、不占用扩展宿主；**点开活动栏 MRVC 视图**，或从命令面板执行
  `MRVC: Open MRS Project / Solution` 选中 `.wvproj`/`.wvsln`，才开始：扫描工程 → 生成
  `.vscode/c_cpp_properties.json` 与编译数据库 → 检查 cpptools。初始化为**一次性记忆化**
  （`ensureWorkspaceInit`），视图可见与**全部工程型命令入口**共享同一次运行——命令面板直接执行
  Build/Flash/属性页等（含快捷键与 `executeCommand` 调用）会先自动完成扫描，绝不误报"没有工程"；
  纯工具/设置/文件节点操作类命令豁免（不触发扫描）。首次扫描失败不缓存——下一次用户动作自动重试
  并报告原因。安装门禁与全部监听器随激活顺延，激活前零开销。注意：若上一次会话把 MRVC 视图留在
  展开状态，新窗口恢复布局时视图可见即视为"点击"（实现已消除创建时序竞态：注册监听器后补查
  `treeView.visible` 初始态）。
- **插件图标**：新增黑白「芯片 MRVC」图标（`resources/icon.png`，128×128）——黑色圆角底板 +
  白色 IC 封装（四边各 4 引脚）+ 框内 2×2 栅格 MR/VC，字母为手绘等线电路笔法路径（不依赖字体，
  任意分辨率不变形）；黑白配色保证深色/浅色主题下均可正常显示（暗色下白色图形承载对比、浅色下
  黑色底板承载对比）。`package.json` 增加 `icon` 字段，marketplace 与扩展列表使用。

## V0.2.7（2026-11-07）

### 变更

  - **新设置 `mrvc.intellisense.cachePath` / `mrvc.intellisense.cacheSize`（缓存位置与上限的工作区覆盖）**：
  MRVC 自动把 `C_Cpp.intelliSenseCachePath`（配置后）与 `C_Cpp.intelliSenseCacheSize`（默认即写，5120 =
  与 cpptools 通用默认一致）写进**每个工作区的 `.vscode/settings.json`**（工作区值覆盖用户级配置），让
  cpptools 的 ipch 缓存落到指定盘符并显式固定磁盘上限。写入是 JSONC 保护式的——注释、兄弟设置、尾逗号
  逐字节保留，只动这两个键；内容不变不落盘；settings.json 解析不了则原样不动并在结果中报告；
  cachePath **留空 = 不写路径键**、cacheSize **填 0 = 不写上限键**，已写入的值也不会被 MRVC 删除。
  cachePath 请填写任何已打开工程文件夹**之外**的目录（如 `F:\mrvc-cache`）。两个设置变更后**立即生效**
  （轻量写入路径，不重建编译数据库）；手工编辑 settings.json 产生的**非字符串路径 / 非数字、非整数或
  负数上限会被跳过并向用户警告**（不写该键、另一键照常、绝不让扩展宿主抛错；警告文案已本地化）——
  小数上限（如 0.5）不会被静默取整成 0，负数不会冒充"无上限"（0 = 显式不写上限键的语义保持不变）。
- **依赖项收窄**：`extensionDependencies` 从五项减为两项（**C/C++ Extension Pack** 与中文语言包）——
  书签、Hex 编辑器、Hex 悬停转换三项改为 README 推荐安装、不再随 MRVC 自动装入（已装用户不受影响）。
  卸载 MRVC 时仍不会连带卸载依赖项。
- **新命令 `MRVC: Clear C/C++ IntelliSense Cache`（清除 C/C++ IntelliSense 缓存）**：大工程文件夹下
  cpptools 的 ipch 缓存（默认上限 5120 MB）会膨胀到数 GB——本命令解析生效的 `C_Cpp.intelliSenseCachePath`
  （含 MRVC 写入工作区的覆盖值）与平台默认位置（Windows `%LOCALAPPDATA%\Microsoft\vscode-cpptools\ipch`；
  Linux `$XDG_CACHE_HOME\vscode-cpptools\ipch`（未设时 `~/.cache/...`）；macOS
  `~/Library/Caches/vscode-cpptools/ipch`——与 cpptools 官方默认一致），模态确认（逐路径列出体积与来源、
  合计 MB）后删除并报告释放空间。**自定义路径自适应识别**：cpptools 把设置值当缓存根（实际 PCH 在其下
  `ipch/`，可为 `ipch/<哈希>/<名>.ipch` 嵌套布局），MRVC 按两种读法探测、且只对**经有界扫描确认含
  `*.ipch` 内容**的目录提供删除——填错的路径永远不会成为删除目标；**安全护栏**：文件系统根、用户家
  目录本身及其**祖先**（删祖先会连带家目录）、任何工作区文件夹一律拒绝，删除前还会**再次校验**缓存
  内容（确认框停留期间目录被替换则放弃删除）；失败按**类型分级**：被运行中的 cpptools 锁住的路径
  （Windows 共享冲突 EBUSY）降级为逐路径失败并提供一键重载窗口完成剩余清理——内容校验失败、护栏
  拒绝与普通文件系统错误（EPERM 权限/ACL 等，重载无效）只显示原因、**不再误导性地提供重载按钮**，
  绝不中断其余路径；`C_Cpp.intelliSenseCachePath` 被**手工编辑成非字符串**（数字/布尔/对象/数组）时
  命令入口给出明确警告（该值已忽略、本次只尝试内置默认缓存路径）而不是静默回退，core 侧同样防御性
  丢弃、绝不让命令抛错；IntelliSense 配置链路的全部失败提示（无效缓存设置 / settings.json 与
  c_cpp_properties.json 不可读）已统一走中英文文案，且**多个问题同时存在时合并为一次多行报告**
  （不再修一个才能看到下一个）；浏览数据库（`.BROWSE.VC.DB`，本机实测可达 2 GB+）
  不在清理范围，确认框已注明。`ensureIntellisenseConfig` 的失败（如 settings.json 不可解析导致覆盖未
  生效）现在也会在激活路径上警告一次，不再静默。旧测试文件里的动态 `require(path.join(...))` 顺带改为
  静态字面量（与全库 require 约定一致）。

## V0.2.6（2026-11-06）

### 变更

- **捆绑语义 `extensionPack` → `extensionDependencies`**：五项扩展（C/C++ 扩展包、书签、中文语言包、Hex 编辑器、Hex 悬停转换）的安装行为不变（装 MRVC 时自动装齐），但**卸载 MRVC 不再连带卸载它们**——`extensionPack` 的市场语义是"套装"（卸载即整套退），与"我只想删 MRVC"的预期相反；改为 `extensionDependencies`（硬依赖）后卸载互不影响，代价是 MRVC 在装期间这些扩展不能被单独卸载（VSCode 对依赖项的规定行为）。
- **工程/Solution 自动发现的扫描深度 6 → 8 层**：有的用户会把整个大文件夹当工作区打开，工程混在其他文件里埋得更深——8 层在覆盖这类布局与避免扫整盘之间取平衡（工程根仍会截停下潜：CDT 模型不支持嵌套工程）。
- **跨平台支持（Linux / macOS）**：安装探测、启动门控与构建链路按宿主平台适配（Windows 行为零变化）。
  - **设置项**：`mrvc.mrs2InstallPath` / `mrvc.mrs3InstallPath` 的默认值改为空——VSCode 的 schema 默认值无法按平台变化，惯例位置改为运行时探测（Windows 仍是 `C:\MounRiver\MounRiver_Studio2|3`，零配置结果与 0.2.x 一致；Linux 认 .deb 的 `/usr/share/MRS3/MRS-linux-x64`，macOS 认 `/Applications/MounRiver Studio 3.app`）。新增 **`mrvc.toolchainOnlyPath`**——纯工具链根目录（`MRS_Toolchain_*` 解包内容：顶层 `Toolchain/` + `OpenOCD/`，无 IDE、无自带 make，使用系统 PATH 中的 make），可单独使用（Intel Mac 只有它可用）也可与 IDE 路径并存。`mrvc.mrsVersion` 偏好语义扩展：mrs2 → MRS2 IDE → 纯工具链 → MRS3；mrs3 → MRS3 → MRS2 → 纯工具链；auto → MRS3 → MRS2 → 纯工具链，回退照旧报告。
  - **启动器校验按平台**：Windows `MounRiver Studio N.exe`；Linux `mounriver-studio N`（根目录或 `bin/`，覆盖 tar 与 .deb 两种布局）；macOS 接受 `.app`（或其 `Contents/`），校验 `Contents/MacOS/Electron`，代次仍由 product.json 判定。启动门控文案/按钮同步三键化（`mrvc.toolchainOnlyPath` 纳入监听与"打开设置"）。
  - **架构门禁（Linux/macOS）两级判定**：启动时读各工具链 gcc 的二进制头（ELF `e_machine` / Mach-O `cputype`，universal FAT 直接通过），**只要有任一工具链与本机架构匹配即放行**；全部不匹配才 `wrong-arch` 拒绝（覆盖"arm64 专用 macOS MRS3 装在 Intel Mac"）。混合架构包（mac V2.4：GCC8=x86_64、GCC12/15=arm64）在 Apple Silicon 上不再被整包误拒——**实际选用的工具链在构建时再核一次**（`toolchainArchProblem`），选到异构的那支（如 arm64 上选 GCC8）会得到明确警告并拒绝该次构建，提示改用原生工具链；警告每次选用都会弹出（toolchain() 的调用频度即用户动作——构建/烧录/终端/属性页），不做会话去重以免后续尝试只剩误导性的"未找到工具链"。
  - **零配置语义**：所有字段为空时按平台惯例位置直接采用（fromDefault 标记，与 0.2.x 的"默认值即建议"体验等价）；字段已配置时惯例位置照旧只作 `detected` 一键采用，绝不静默顶替。
  - **构建包装 POSIX 分支**：单个 bash 脚本（`make 2>&1 | tee` 逐行实时进终端与记录；干跑 `>>` 追加只进记录——POSIX 重定向字节透明，不存在 Windows 的码页污染；`PIPESTATUS` 保退出码；开头 `mkdir -p` 重建记录目录，对临时目录清理免疫）。Windows 链的四个坑（SyncTextWriter AutoFlush、批量写延迟、Set-Location 不改子进程 cwd、cmd 按 ANSI 写记录）在 POSIX 均无对应物。任务启动 POSIX 走 `/bin/bash <script>`；make 解析改为"自带 make 或系统 PATH 的 make"（纯工具链形态没有自带 make）；两处 PATH 注入的硬编码 `;` 改 `path.delimiter`（Windows 等价）。
  - **Windows 专属能力按缺席降级**：MRS Tools 六工具与 WCH-LinkUtility 在 Linux/macOS 安装里本就不存在（MRS3 Linux/Mac 只有 CommunicationLib/Firmware_Link/IQMath/WCHAgent），沿用既有缺失降级。
  - **WCH-Link 硬件操作桥跨平台**（复审 round13-15 链路的收尾）：Download Settings 的读保护/调试保护/芯片 ID/擦除/Memory Assign 现在三平台都可用——Linux/macOS 走**进程内 koffi FFI** 调 CommunicationLib 的 `libmcuupdate.so/.dylib`（与 MRS 自家 mrs-vscode 扩展同款机制；符号表实证 61 个 `MRSFunc_*`/`McuCompiler_*` 导出与 Windows DLL 同族同名，签名表逐字共享）。koffi 作为正式依赖打包（静态 `require('koffi')`，随 vsix 带 linux_x64 + darwin_arm64 预编译件；esbuild external、`verify-vsix` 断言预编译件在包内）；首次 dlopen 失败自动预载同目录 libusb/hidapi 支持库后重试；FFI 抛错一律落为 error 结果。Windows 路径保持 0.2.x 的进程外 PowerShell P/Invoke 逐字节不变（MRS2 32 位 DLL 装不进 64 位扩展宿主）。POSIX 侧待实体机验证。
  - **新建工程向导支持 POSIX**（复审 round14 §3.1）：模板解压按平台分流——Windows 仍走 PowerShell `Expand-Archive`（行为逐字节不变）；Linux/macOS 走系统 `unzip`（macOS 自带），缺失时回退 `bsdtar`（macOS 原生 tar 能读 zip），两者都没有时给出"安装 unzip"的明确指引。解压调用一律纯参数列表，不拼 shell 串。
  - **`.wvsln` 工具链提示行按平台生成**（复审 round14 §3.2）：Windows 拼写逐字节不变（反斜杠 + `openocd.exe`）；POSIX 用正斜杠且无 `.exe` 后缀（`${eclipse_home}` 占位符保留，由读取方解析）——此前在 Linux/macOS 上生成的 solution 会写入指向不存在 Windows 路径的提示行。
  - **IntelliSense 的 `compilerPath` 改写真实文件名**（复审 round13 §4.4 / round14 §2.4）：清单里的编译器名不带 `.exe`——make 配方依赖 CreateProcess 的补全所以必须保持裸名，但 cpptools 会 stat `compilerPath`，Windows 上裸名背后没有文件。现在按平台补全真实拼写（`withRealSuffix`），POSIX 不变；编译数据库的 `command` 仍用裸名（clangd 走 PATH 解析，与 makefile 同一口径）。
  - 内部接口：`MrsInstall` 增加 `kind: 'ide' | 'toolchain'`，`resourcesWin32` 更名 `resourcesDir`（不再暗示 win32 专属）；`toolchain.ts` 增加 `setHostPlatformForTests` 测试缝。
- **测试**：`mrsinstall-test` 重写为多平台 fixture（win32/linux/darwin 三形态布局、架构门禁、独立工具链、三候选排名、零配置采用），`installgate-test` 在 linux 假宿主下隔离真机惯例路径并覆盖三键与独立工具链开局，`wrapper-test` 增加 POSIX 脚本形状断言并**经 bash 实跑**（首块 178 ms、进程 2.7 s 结束；记录内容、干跑只进记录、标签只进终端、失败退出码 7 透传全部成立）；`build-test.mjs` 的 make 调用与 PATH 注入平台化。用解包的真实 `MRS_Toolchain_Linux_X64_V240` 树验证：独立形态识别、GCC8/12/15 三工具链解析、linux 宿主架构门禁通过、IDE 字段指向工具链根正确报 `not-install`。
- **已知边界**：下载/烧录与硬件操作桥的 POSIX 通道已实现但未实测（OpenOCD 与 libmcuupdate FFI 路径都在位，USB 需真机或 usbipd 直通验证）。**POSIX 硬件桥与 MRS 自家实现有一处待真机分辨的差异**：MRS 每次目标操作前会 `SetTargetChip → doUpdate（连接/刷写器件参数）→ 操作`，MRVC 的 POSIX 桥目前只有 SetTargetChip → 操作——若真机上操作整体失败，优先对照 MRS 扩展补 doUpdate 等价导出；macOS 的 MRS3 IDE 为 arm64 专用包（Intel Mac 上无 CommunicationLib，硬件操作会得到明确的"未找到"错误）。

## V0.2.5（2026-10-23）

### 变更

- **构建输出改为实时显示**：此前构建包装脚本把 make 的全部输出重定向进"完整构建日志"
  （`%TEMP%/mrs-cache/<工程>-<md5>/buildContentRecord.txt`，供 `Show Full Build Output` 读取），
  等 make 退出后才用 `type` 整段回显——于是任务终端在整个编译期间一片空白、结束时才一次性刷出。
  现在构建任务跑的是 **.cmd 启动器 + PowerShell 脚本**：脚本用 .NET 管道逐行读取 make 的输出，
  **每行同时**写进日志与终端（终端逐行直写；`AutoFlush` 只在支持它的宿主上设置——Windows PowerShell
  5.1 的 `[Console]::Out` 是 `SyncTextWriter`，直接赋值会抛非终止错误、在终端顶部刷一条红字而构建
  照常进行；批量写也试过并弃用：读循环阻塞在 `ReadLine` 上时最后几行会被憋住，实测"首行到达"从 0.4 s
  退化到 1.6 s），`make -n -B` 干跑走同一个读取器且**只进日志**（记录里仍能回答"每个文件是怎么编译的"，
  也避免 cmd 重定向把 ANSI 字节写进 UTF-8 记录），退出码照常透传。`make clean` 路径本来就是实时的
  （无重定向），保持不变。
  实测（合成 2 万行输出）：旧实现 13,851 ms → 新实现 1,585 ms（**−89%**，约 0.7 ms/行 → 0.08 ms/行），
  记录内容逐字节相同；真实工程上"首行到达"约 0.4 s（构建期间持续滚动）。
  顺带改进：日志改写为 **UTF-8**（此前由 cmd 按系统代码页写，含中文路径的记录只能靠编辑器猜编码）；
  `.ps1` 以 UTF-8 BOM 落盘（Windows PowerShell 5.1 对无 BOM 文件按 ANSI 解码，非 ASCII 路径会读错）。
  生成逻辑抽到纯 Node 的 `src/core/taskWrapper.ts`，新增 `tools/wrapper-test.js`：既断言脚本形状
  （tee、干跑只进记录、退出码、BOM、两个相位 .cmd 的 `cd /d`、`AutoFlush` 的存在性守卫），也用
  **假 make（先输出一行、sleep 2 秒、再输出）实测"输出在进程结束前就已到达终端"**（首块 ~0.4 s、
  进程 ~2.8 s 结束），并验证记录内容、干跑不回显、标签只进终端、失败退出码 7 透传、"make 确实在
  构建目录里运行"，以及**包装脚本的 stderr 必须为空**（PowerShell 的非终止错误只出现在那里，
  正是它漏掉了 `AutoFlush` 那条红字）。
- **构建包装自给自足**：tee 脚本开头先重建记录目录（`New-Item -ItemType Directory -Force`）。
  此前若 `%TEMP%` 清理恰好落在"生成包装"与"启动"之间， StreamWriter 会因找不到路径直接抛错、
  构建以 exit 2 失败且 make 根本没跑（复审 round9 F2 实测复现）。`tools/wrapper-test.js` 钉住
  这一行为：内容断言要求 `New-Item` 出现在打开 StreamWriter 之前，功能断言则在生成包装后
  **真的删掉记录目录**再启动构建（构建照常 exit 0、记录被重建）。
- **树装饰与排除引擎同口径**（复审 round9 F3）：`exclusionFsPaths`（树装饰/灰色标记）此前仍按
  已废除的"深度无关基名"语义在链接目录里递归（深度 ≤6）找裸 token 的目标——引擎已改为严格路径
  语义后，装饰可能把**实际会编译**的文件标成灰色。现在裸 token 只解析链接根下的**直接子项**
  （真实工程"裸文件名写在链接根"的用法不受影响）；`taskWrapper.ts` 的模块头注释也改写为
  现状实现（逐行直写、干跑走同一读取器）。
- **工序与工具收尾**：README 写死发布工序为 `npx tsc`（测试产物）→ `node esbuild.js`（发布 bundle）→
  `npm run package` → `npm run verify`；并把"顺序陷阱"提示里过时的体积锚点（"10KB / ~978KB"，实际约
  24 KB / 近 1 MB）与仅 git-bash 可用的 `ls -la` 手工自查一并替换为 `npm run verify` 门禁（其体积哨兵
  会拦截 tsc 产物顶替 bundle 的事故）。`package.json` 新增 `verify` 脚本，指向 `tools/verify-vsix.mjs`
  （"发布前必跑"从此与文档同名）。

### 修复

- **排除匹配把"裸 token"当基名，导致整个目录被漏编译**：`excluding` 的 token 现在严格按 CDT 语义
  解析——**相对该 sourceEntry 目录的路径**（裸 token 即该目录下的直接子项）；此前的匹配器额外允许
  "任意层级的同名匹配"（`endsWith('/' + token)`），于是真实工程根条目里那个失效的
  token `lib` 把 `FRFXLL/src/lib`（指纹库 10 个 `.cpp`）整个排除掉了：MRS2 编译它们（其 `obj` 下有
  `FRFXLL/src/lib/*.o`），MRVC 不编译 → 链接期 `undefined reference to FRFXLLCreateFeatureSetFromRaw /
  FRFXLLExport / FRFXLLCloseHandle …`，构建失败。修掉基名匹配后：源文件 **57 → 67**，构建 **exit 0**，
  且产出的 `.hex` 与 MRS2 的构建结果**逐字节相同**（`02416e845fe9d7d4…`；`.elf` 仅因构建路径不同
  影响调试信息而略有差异）。
  回归面：对本地多棵芯片工作树共 **2,650 个真实工程**做"排除决策
  前后对比"，**只有一个工程的源集合发生变化**（正是被漏编译的那个），其余零变化。
  新增 7 条断言把语义钉住：嵌套 `FRFXLL/src/lib` 不被裸 token `lib` 误伤、该目录的文件确实被扫描、
  真实存在于根目录的 `lib/` 仍被该 token 排除、带斜杠的路径 token 照常排除其文件、以及"token 命名
  的是路径而非基名"的对照。

## V0.2.4（2026-10-23）

### 变更

- **启动前校验安装路径：路径不合法则不启动插件**。两个安装路径现在都带默认值
  （`C:\MounRiver\MounRiver_Studio2` / `C:\MounRiver\MounRiver_Studio3`），启动时**逐代次**校验：
  **目录存在** → **是 MounRiver 安装**（`components/WCH/manifest.json`） → **代次正确**
  （product.json/品牌判定，且该代次的启动程序 `MounRiver Studio 2.exe` / `MounRiver Studio 3.exe`
  就在安装根目录下）。任意一个通过就启动；**两个都不通过则不启动**——不注册工程树/命令/监视器，
  弹出提示逐条列出 `字段 = 取值 —— 原因`（文件夹不存在 / 不是 MounRiver 安装 / 该目录是 MRSx 的安装 /
  缺少启动程序），并给出 **[打开设置]**、**[使用检测到的 <安装>]**（把常规位置检测到的安装一键写入对应
  字段）；两个字段的值正好填反时另给 **[交换两者]**。修正后**自动启动，无需重载窗口**。
  旧行为的缺陷（已实测复现）：路径无效会被**静默替换**成常规位置扫描到的安装——把
  `mrvc.mrs2InstallPath` 填成一个不存在的目录，插件照样用 `C:\MounRiver\MounRiver_Studio2` 开工，
  全程没有任何提示，用户不知道自己在用哪一个安装。
- **`mrvc.mrsVersion` 由"固定"改为"偏好"**：两个路径都有效时 auto 优先 MRS3，`mrs2`/`mrs3` 指定偏好；
  所偏好的代次没有有效安装时，改用另一个**有效**的安装并明确提示（此前是报错且不启动）。
- 一个字段无效、另一个有效时照常启动，并提示被忽略的字段与原因。字段值现在必须与自己的代次匹配
  （此前"值填到别的字段也能凑合用"的静默错位处理已移除）。
- `mrvc.mrs3InstallPath` 的默认值由空字符串改为 `C:\MounRiver\MounRiver_Studio3`；两个安装设置与
  `mrvc.mrsVersion` 的说明同步更新。
- **MRS3 专属的"WCH 工具集"菜单项**：MRS3 自带 `components/WCH/Others/WCHToolKit`（MRS2 **没有**
  该组件）。当**当前生效的安装是 MRS3** 时，工程视图标题栏 `…`（更多）菜单的 Tools 组末尾会多出
  **WCH 工具集（MRS3）** 一项，点击启动 `WCHToolKit.exe`；MRS2 生效时该项不出现。菜单项挂在
  `mrvc.mrs3Active` 上下文键上，随生效安装与相关设置的变更实时同步（含启动门控采用/偏好按钮触发的
  变更，无需重载窗口）。命令、中英文标题（`WCH ToolKit (MRS3)` / `WCH 工具集（MRS3）`）与测试一并接入。

## V0.2.3（2026-10-22）

### 修复

- **C++ 工程从未真正按 C++ 编译**（0.1.x 起的缺陷）：判定工程是否 C++ 用的 nature ID
  是 `org.eclipse.cdt.core.cxxnature`——该 ID 在 CDT 中不存在（真实 ID 为
  `org.eclipse.cdt.core.ccnature`），于是 C++ 工程一律按 C 工程处理，`.cpp/.cc/.cxx/.C`
  源文件被整体跳过（真实 C++ 工程实测：两个源目录消失
  → 库符号未定义；链接器也从 g++ 退化为 gcc）。配套问题：MRVC 自己的
  「C++ 工程」开关写的也是这个假 ID（自写自读自测所以一直是绿灯，MRS2 并不认）。
  修法：以 `ccnature` 为准判定并继续接受旧假 ID（迁移），开关改写真 ID、切换时清掉
  假 ID。实测（MRS2 工具链真编译）：源文件 48 → 72，`.cpp` 走 `g++ -std=gnu++17`、
  `.c` 走 `gcc -std=gnu99`、链接走 `g++`，exit 0。
- **C/C++ 工程类型转换补全**：原开关只改 `.project` 的 C++ nature，而 C 工程的
  `.cproject` 里 C++ 选项集几乎是空的——转换后按 C++ 构建拿不到 include 路径与链接
  脚本（实测链接报 `cannot open linker script file Link.ld`：选项缺失时脚本名回退成
  了裸文件名）。现在转换会把 **C 选项整组镜像进 C++ 选项**（单值与列表都复制，缺失的
  选项按 CDT 规范创建；MRS2 对 C++ 工程读的正是这套 cpp 选项）。实测：C 版与转换后
  C++ 版的 `-T` 脚本参数逐字一致、链接走 `g++`、转换后的 LED 工程 exit 0（内存占用
  与 C 版相同）；切回 C 时镜像保留但被忽略。
- **转换镜像保留原写法（MRS2 侧兼容）**：列表选项原先经"剥引号 → 统一加引号"往返，
  会把库名 `m` 写成 `"m"`——而 MRS2 的读取器对 `libraries` / `defined_symbols` 是
  **原样进模型**（只有路径类值经过带剥引号的宏解析），引号会被带进它的模型与
  `USER_OBJS`（MRS2 自己还会再补一层引号）。现改为**逐属性原样克隆**：每个值保持
  源写法（库名不带引号、宏路径带引号），回归断言锁定"未加引号的值镜像后仍不加引号"。
- **旧版 C++ 标记自动迁移**：MRVC ≤0.2.2 转换过的工程带假 ID `cxxnature`
  （MRS2 视为 C、MRVC 视为 C++）；工程加载时现在一次性规范化为标准 `ccnature`
  并镜像 C 选项（附一次性提示），不再需要点两次"切换类型"才得到镜像。
- **转换新建选项的 MRS2 元数据保真**：新建的 C++ 选项现在从它的 C 孪生复制
  `name` / `useByScannerDiscovery` / `valueType` 与空值标记（此前是合成标签如
  `Paths`/`Libs` 加 `scan=false`），使 MRS2 打开转换后的工程时扫描索引与属性页
  标签与它自己保存的工程一致；转换到 C++ 时另补 C++ 编译器的 `<inputType>`
  （实测 MRS2 的 C++ 工程带它、固定 id `…tool.cpp.compiler.input.1079228323`，
  而 C 工程只有 assembler / c.compiler / c.linker 三个）。
- **重复转换／属性页编辑产生的空白漂移**：序列化用 `ws[i]` 保存"第 i 个子元素之前
  的空白"、用 `ws[children.length]` 保存闭合标签的缩进，而追加子元素时没有为它预留
  槽位——原先属于闭合标签的那条缩进被新子元素吃掉，于是**重复一次同样的操作**
  （再次转换，或在属性页给列表再加一条路径）会把新条目写得比同级浅一级（实测
  `listOptionValue` 9 → 8 个制表符、与父 `<option>` 齐平，`<inputType>` 比 `<option>`
  再浅一级），多出一处纯空白的 5 行 diff。修法：追加时插入空槽位，使新子元素回到
  "父级 +1"的文件层级约定、闭合标签缩进保持不变（元素顺序与属性未变，纯排版）。
  回归断言锁定"再次转换与首次转换逐字节一致"、"重复转换字节稳定"与"列表子条目缩进
  与同级一致"（含属性页路径）；负向探针确认旧行为下**两条缩进断言失败**（"字节稳定"
  那条对旧写法不敏感——旧写法每次写出的都是同一个偏浅结果，它守的是"重跑不改文件"
  这一失效模式）。
- **`.project` 建块导致的同级左移**（同一类缺陷的另外两个调用点）：对没有
  `<linkedResources>` 块的工程执行 Add Linked Folder 时，新块是用原始 `children.splice`
  插入的——没有预留空白槽位，于是**最后一个同级子元素**吃掉闭合标签的空白条目、整体
  左移一级（真实工程实测：`<filteredResources>` 由 1 个制表符变 0，而它自己的闭合标签
  仍是 1，层级写法自相矛盾）。改用同文件里早已存在的 ws 对齐入口 `insertChild()`，
  `addLinkedFolder` 与 removed-resources 建 `filteredResources` 两处都已修正（全树
  1,856 个工程中 4 个缺 `<linkedResources>`，低频但真实）。
- **`.project` 写回不再改写"显式空元素"写法**：MRS2 把空的 `<projects>` / `<comment>`
  写成跨行开闭对，而序列化器对"无内容元素"一律写自闭合——任何一次 `.project` 写入
  （加/删链接目录、排除、改名、类型切换）都会顺带改动文件里每一处这种写法（全树
  2,687 个 `.project` 中 1,485 个含此写法，示例文件 1,067 → 1,022 字节）。现在解析时
  记住源形态、写回时按原样输出，连自闭合标签里 ` />` 前的空格也一并保留（另有 8 个
  工程是这种写法）；只有"原本有子元素、被编辑清空"的元素才落到既有的 `<x/>` 形式
  （不把空块形态强加给新写入的选项）。实测口径：本地三棵芯片工作树
  （含各自 EXAM、开发与备份子树）共 5,372 个文件——
  `.project` 2,687 与 `.cproject` 2,685 全部"解析→序列化"逐字节还原（修前
  `.project` 有 1,485 个不符），单次写回不再产生无关的空白/形态 diff。

### 内部

- **工具链前缀读取加固**：`storedPrefix` 原先只认裸 `command.prefix`。全树普查
  （本地真实工程普查共 2,685 个 `.cproject`、2,919 个前缀选项）显示真实工程
  **全部**是裸形态，因此当前无实际影响；读取现同时接受 `c.command.prefix` /
  `cpp.command.prefix`（本语言优先，其次裸形态，再次另一语言），使"没有 `rvGcc`
  选项的工程"不会因为写法不同而静默落到 GCC8 默认值。普查另确认：625 个无
  `rvGcc` 的工程前缀均为 `riscv-none-embed-`（前缀表正确映射到 GCC8），所有
  `riscv-none-elf-` 工程都带 `rvGcc`，故不存在"未知前缀 + 无 rvGcc"的落空样本。
- **同步工具加两道复制前守卫**（`tools/sync-to-mrvc.mjs`）：① FILES 清单与版本化
  vsix 必须齐全；② FILES 之外的两树差异一律拒绝（行尾差异按内容归一后比较）——
  复审发现的"清单漏掉 `cproject.ts` 会同步出半新半旧的仓库"由此闭环；另加 `--dry`
  只跑守卫不复制（**严格**：缺包即失败，打包前预检用 `--dry --allow-missing`）。
  README 源码树补 `projectType.ts`，探针用法补可选 `[cpp]`。
- **转换链的回归加固与收尾**：元数据断言改为**期望值**形式（此前"与孪生相等"的断言
  在套件先做过一次镜像后会被架空），并用负向探针确认——回退旧行为时这两条确实失败；
  切回 C 时移除转换新增的 `<inputType>`（真实 C 工程只有 assembler / c.compiler /
  c.linker 三个；镜像的 C++ 选项值按设计保留）；单配置限制与"缺 C++ 工具元素"兜底
  写入 ROADMAP 已知限制；`setProjectCpp` 的"覆盖式镜像"契约写进文档注释——并注明
  **不能**按"工程已读作 C++"短路该镜像（旧假 ID 工程正是靠它修复）；空白不变量另覆盖
  `.project` 的建块路径与"未触碰即逐字节还原"。

## V0.2.2（2026-10-21）

### 新增

- **MRS3 支持（与 MRS2 二选一）**：新增 `mrvc.mrs3InstallPath` 安装路径与
  `mrvc.mrsVersion`（auto / mrs2 / mrs3）选择器——同一时刻只有一个安装生效；
  MRS3 路径非空即使用 MRS3（路径无效自动回退 MRS2），可用选择器显式固定。
  安装代次由 `product.json` 的 `mrsVersion` 键探测。实测 MRS3 与 MRS2 同构：
  工具链 manifest（GCC8/12/15 同名同前缀）、make 包、OpenOCD、WCH-LinkUtility、
  MRS Tools 路径全部一致，make/sh/openocd/GCC12/GCC15 二进制与 MRS2 逐字节
  相同。构建输出首行打印当前生效的安装；四类安装提示按场景给出操作——「两个
  路径都有效」可一键固定其一，「两字段填反」可一键交换，「路径填错字段」仅在
  目标字段为空时提供一键改填（目标已有值时只提示、不覆盖），「MRS3 路径无效
  已回退」为纯提示。**强制代次
  （`mrvc.mrsVersion`）只认所请求代次的安装**：字段指向另一代次时跳过、
  找不到时明确报错，绝不静默改用另一代次（未标注代次的安装仍接受）。
- **wlink 桥按 DLL 位数自适配**：MRS2 的 CommunicationLib 为 32 位 DLL、MRS3
  为 64 位（导出函数 106 个完全相同），桥改用与 DLL 同位数的 Windows
  PowerShell（System32 / SysWOW64）执行 P/Invoke。

### 修复

- **Download Settings 硬件操作此前从未真正执行**（0.1.2 起的缺陷）：PowerShell
  桥的 P/Invoke 声明名（`MRSFunc_*`）与脚本体调用名（裸名）不一致，DLL 实际
  从不被调用——查芯片 ID / 读保护读写 / 禁用调试接口 / 内存类型 / 清除 Code
  Flash 全部报「找不到方法」。改用调用名声明 + `EntryPoint` 绑定真实导出后，
  MRS2（32 位）与 MRS3（64 位）均实机进入 DLL（未接芯片时返回 DLL 的
  连接失败码，措辞正确）。回归不变量：脚本中每个被调用的方法必须在同脚本内
  有声明。
- **`-lm` 强制注入（MRS 2.3.0+ 行为）**：可执行工程配置库中没有 `m` 时，
  `objects.mk` 的 `LIBS` 行自动追加 `-lm`（实证：1.8.5–2.2.18 不加，
  2.3.0/2.4.0/2.5.0 全加；真实 RTOS 工程因 `libcjson` 缺 libm 链接失败即此故）。
- **WCH 助手库位置**：`-lIQmath_RV32` / `-lprintf` / `-lprintfloat` 从
  `objects.mk` 移到链接 recipe 的 `$(LIBS)` 之后（MRS 2.5.0 与 1.9.2 金标一致）。
- **工程树移除「工作区文件」节点**：树只显示扫描到的工程本身，不再列出工程
  父目录中的散落源文件。
- **解决方案窗口的路径自愈**：`.wvsln` 被改名/移动（或整个目录换机器）后，
  生成的 `.code-workspace` 里 `mrvc.solution` 的旧绝对路径此前会静默失效、
  窗口退化成普通文件夹；现窗口激活时在**工作区根目录直层**查找 `.wvsln`——
  唯一则自动接管并回写设置（有提示），多个则弹出选择，一个都没有才提示失效。
  搜索刻意不递归：静默套用无关 EVT 例程的解决方案比报告"找不到"更糟。
- **双安装提示的完整诊断**：两个路径字段都非空时，误填的字段现在照样被点名——
  例如 MRS3 路径里填了 MRS2 目录，会提示该字段填错，而不是误报"检测到两个安装"
  （字段级诊断与另一字段是否填写无关；真正的两个安装才提示二选一）；
  强制代次（`mrvc.mrsVersion`）找不到安装时的提示固定使用**所固定代次的名称**，
  不再写成字段里另一代次的名称（"固定 MRS3 却提示 MRS2"的自相矛盾已消除）。

### 内部

- 新增 `tools/mrsinstall-test.js`（安装探测与二选一策略全断言）；`wlink-test`
  增 PE 位数判定与方法声明覆盖不变量；`enhancements-test` 增 auto `-lm` 回归。
- 新增常驻探针 `tools/mrs-install-probe.mjs`：钉住指定安装（MRS2 / MRS3）
  构建工程并支持 PARENT-N 链接工程；双安装真机回归（LED / tcp_client）通过。
- 新增发布工具 `tools/sync-to-mrvc.mjs`（逐文件哈希校验的 develop→MRVC 同步；
  **仅 develop，不入发布仓库**——它操作的是 develop 同级的 MRVC 克隆）；
  `.gitattributes` 声明 `tools/enhancements-test.js` 为文本——该文件前 8 KB 中文
  占比越过 git 的二进制嗅探阈值，此前每次改动都会在 `git diff --check` 里报
  行尾空白（CR），声明后恢复与其他文件一致的 LF 索引 / CRLF 工作区处理。

## V0.2.1（2026-10-19）

### 修复

- **含括号的工程路径可编译**：路径段含 `(` / `)` 的 EVT 发布目录（带括号版本后缀的
  发布包目录名）此前被 makefile 前置检查误判拒绝；经真实工程 + 打包
  make 实证后放行（括号在 make 规则词与引号参数中均为字面量）。
- **路径字符支持加固**（真实工程逐字符复制 + 打包 make 实编验证）：
  - **工程根**（无链接目录）`( ) ; % #` 全支持，反引号一律拒绝；
  - **链接目录路径**（解析后绝对位置，含工程根与祖先）带 `;` / `#` / 反引号时拒绝
    ——链接文件的依赖是绝对路径，这些字符进 make 规则词不可表达（MRS2 生成同形态
    makefile 同样无法构建，其自身还会把根路径中的 `#` 误改写为 `%` 产出错误路径）；
  - **Other Objects (USER_OBJS) 路径**含 `;`/`#`/反引号/`&`/`(`/`)`/单引号/`[`/`]`
    时拒绝（无引号展开会拆命令、破引号、glob 到错误对象；工程根的 `;`/`#` 本身
    不拒绝，随对象解析路径进入则随之拒）；
  - **库（LIBS）条目**仅允许字母/数字/`._+-`（库名是数据不是命令文本，`;` 等字符
    会在链接配方 shell 中执行命令）；
  - **反引号全通道最终拒绝**：生成终检（writeMk）扫描全部生成字节——旗标路径、库名、
    后处理选项、源文件名、Build Steps 无一例外（配方经 make 自带 sh，引号内反引号
    仍会命令替换）；
  - 边界明确：**源文件名**含 `( ) ; #` 与反引号不在支持范围（EVT 全系无此命名）。
- **中文界面语言包 ID 更正**：`MS-CEINTL.vscode-language-pack-zh-hans`（0.2.0 声明的
  `...pack-zh` 是不存在的旧 ID，会导致中文界面语言包无法安装；按 MRS2 内置实物核实）。

### 内部

- `enhancements-test` 增路径字符永久回归：真实工程含链接布局逐字符复制→重新
  生成→打包 make 实编的字符矩阵（第 8 节），以及 USER_OBJS / LIBS / 源文件名 / 根
  反引号的边界负向断言（第 9-12 节）；路径字符审查六轮复审闭环。

## V0.2.0（2026-10-17）

### 新增

- **extensionPack 扩充：随包安装/推荐五项扩展**——`ms-vscode.cpptools-extension-pack`
  （C/C++ 套装：元包，市场安装时自动拉取 cpptools 本体与 CMake Tools；代码跳转的必要
  消费端——MRVC 生成的 IntelliSense 数据库由 cpptools 读取）、`koalamer.labeled-bookmarks`
  （书签/注释，0.1.9 已有）、`MS-CEINTL.vscode-language-pack-zh`（中文界面语言包——MRVC
  的中文菜单跟随 VSCode 显示语言）、`ms-vscode.hexeditor`（hex 文件查看/编辑）、
  `maziac.hex-hover-converter`（悬停即进制转换）。从市场安装/升级 MRVC 时一并自动安装；
  **VSIX 侧载场景由 VSCode 弹出一次安装提示，可跳过**（不强制）。已知边界：离线机侧载
  元包 VSIX 不会自动带出 cpptools 本体——需按提示单独安装本体（win-x64 VSIX），
  MRVC 检测到 clangd 时不再提示、配置行为不变。侧载跳过后仍有运行时兜底提示
  （打开工程时，"不再提示"可永久关闭，Reset Extension Install Guidance 可重开）。

### 修复

- **构建并行度留一核**：传给 make 的并行任务数从全部逻辑核（`cpus()`）改为 `cpus - 1`，
  满核编译时 VSCode 界面不再卡顿（编译时长影响约百分之几）。

### 内部

- ROADMAP 与 MRS2 功能对照文档刷新：宏定义批量同步（0.1.8）、文件标旗与批量修改工具链、
  书签/注释推荐（0.1.9）等已落地项从"候选"清单勾销，剩余差距按 0.2.x/0.3.0 分档重排。
- `tools/print-menus.mjs` 开发辅助脚本读 NLS 文件解析 `%command.*.title%` 占位符，
  打印的菜单恢复为可读的中英文标题（中文化以来一直显示占位符原文）。

## V0.1.9（2026-10-11）

### 新增

- **Bookmark / Note（书签与注释）**：通过 `extensionPack` 推荐 MRS2 内置的同款开源扩展
  **Labeled Bookmarks**（`koalamer.labeled-bookmarks`，即 MRS2 书签/注释功能的实际来源）——
  从市场安装/升级 MRVC 时该扩展**随之自动安装**（VSIX 侧载场景则在安装后提示一次，可跳过）：
  编辑器行级书签、带文字注释的书签（Note）、分组/颜色/导航与书签树视图；不需要可在扩展页
  单独禁用/卸载。离线机器可侧载 MRS2 安装目录内置的同款扩展副本
  （`resources/app/extensions/koalamer.labeled-bookmarks-*/`）。
- **Modify Projects Toolchain（批量修改工程工具链）**（MRS2 同名命令对齐）：Solution 右键
  与命令面板入口——QuickPick 选工具链（GCC8/12/15，预选 GCC15 与 MRS2 默认一致）→ 模态确认 →
  把全部已加载 **RISC-V** 工程的 `target.rvGcc` 改写为所选值（ARM 工程跳过并计数；当前写入
  活动（第一个）配置——多配置工程的其余配置待多配置改造后再覆盖，与 MRVC 全局单配置构建
  模型一致）。工具链解析器读该选项，**在 `mrvc.toolchain=auto`（默认）时下次编译即生效**；
  显式设置 `mrvc.toolchain` 为 GCC8/12/15 者以该设置优先（既有设计）；输出频道逐工程
  `[OK]/[SKIP]/[FAIL]`。
- **文件标旗（Flag / Clear Flag）**（MRS2 "Flag" 对齐）：文件右键 → **标旗** → 20 色
  QuickPick（与 MRS2 `getSupportedColors` 全量一致：Red/Orange/Peach/Green/Teal/Olive/Blue/
  Purple/Maroon/DarkSteel/Gray + Dark×9，别名与色值逐项照抄）→ 树中该文件带
  ● 色点装饰（按旗色映射最接近的主题色）；**清除标旗**移除。存储与 MRS2 **完全互通**（工程目录
  `.mrs/preferredColor.json`，`{logic_file, color}` 列表）——同一工程在 MRS2 与 MRVC 里
  标旗互相可见（含 MRS2 用任意颜色标的旗）。排除编译的文件同样可标旗。

### 勘误

- **"链接目录深层拆分只识别第 1 层"系误判，撤销该已知限制**：经挖取 MRS2 扫描器源码
  （`getLogicDirFilesMap`，对工程根与全部链接目录走同一无深度限制的完整递归）并与 MRVC
  实证对照（三层嵌套链接目录探针：L1/L2/L3 全部扫进），MRVC 的构建扫描从头就是完整递归，
  与 MRS2 语义一致——972 工程 mass 全绿从未暴露问题与此相符。原表述混淆了**构建扫描**与
  **工程树的链接目录深层展开**两回事：若树视图存在深层展开受限，仅影响浏览不影响编译。

## V0.1.8（2026-10-10）

### 新增

- **跨工程修改宏定义**（独立功能，`mrvc.batchMacros`）：工程树 `…` 菜单新组与命令面板入口
  打开专用页面，三段式布局（按用户定稿的"形态 A"交互重做）：
  ①**按工程的只读汇总**——每个工程一个小节列出自己的全部宏（C/C++/ASM 标注），跨工程
  取值不一致的宏行高亮标注 ≠，支持按宏名过滤快速聚焦；
  ②**目标宏编辑区**——C / C++ / Assembler 三个文本框（**默认为空**，由用户输入要设置的
  宏），每行一条宏（`NAME=VALUE` 或裸 `NAME`，与属性页同规则），栏头统计显示全部工程的
  宏名数与分歧数，每栏独立勾选（默认不勾），两个全局开关：「为尚未定义这些宏的工程新增」
  与「跳过逐工程确认，直接应用」（均默认不勾）；
  ③**目标工程勾选**——逐工程 checkbox（默认全不勾，防误操作），带「全选/全不选」与工程名
  过滤，Apply 只写勾选的工程。
  **逐工程确认（写前审阅）**：Apply 后逐工程弹出 QuickPick——显示该工程每一栏**修改前/修改后**
  的完整宏列表与逐条变更明细（`旧值 ⇒ 新值` / `+ 新增`，C++ 栏对 C 工程标注跳过），键盘选择
  「应用此工程 / 跳过此工程 / 应用此工程并对其余全部应用 / 跳过此工程其余全部跳过」，Esc 取消
  其余全部。两阶段执行：先逐工程确认收集决策（无变更的工程自动跳过不询问），确认完成后一次性
  批量写入（进度可取消）；勾选「跳过逐工程确认，直接应用」则跳过确认循环直接批量写入
  （撤销快照照常记录，误操作仍可一键恢复）。
  **撤销上次应用**：写入前捕获每工程原宏列表，页面底部「撤销上次应用」一键把所有被写工程恢复
  到应用前状态（确认模态后执行；快照单次有效，可再次执行新 Apply）。
  输出频道 `MRVC Batch Macros` 逐工程 `[CONFIRMED]/[SKIP]/[no changes]/[OK]/[FAIL]/[UNDO]` +
  更新/新增计数汇总。核心解析/合并
  在 `src/core/macroDefs.ts`（纯 Node）：parseMacroLines / macroNameConflicts /
  macroStats / mergeMacroList（原位替换、保序、不删除）——新套件
  `macro-batch-test` 25 断言（含 scratch 工程端到端：改值、新增开关两态、私有宏保留、
  C 工程跳过 C++ 栏、CDT 引号存储形态），`webview-test` 增页面渲染与 applyMacros 协议
  24 断言（含选择性同步：未勾选工程零写入；逐工程确认四路决策——应用/跳过/对其余全部
  应用/Esc 取消；编辑框默认空；撤销上次应用与其快照消费；跳过确认快速模式（QuickPick
  零调用 + 撤销仍有效）；空 targets 拒绝）。
  **菜单顺序调整**：工程树 `…` 菜单中 Sync Setting Across Projects → 跨工程修改宏定义 →
  Generate Solution from All Projects 依次相邻（工具组顺序不变）。
  **新增「打开 MRVC 设置」**（`mrvc.openSettings`）：工程树 `…` 菜单末尾与命令面板入口，
  打开 VS Code 设置页并按 `@ext:<publisher>.<name>` 过滤——只显示 MRVC 贡献的选项
  （扩展 ID 动态取自 context.extension.id，publisher 变更免疫）。
  **修复 `mrvc.build.verbose` 设置无实现**（用户实测反馈：首版即声明但从未接线）：现按三档
  作用于 make 命令行——`full` = `make --trace + VERBOSE=1`（生成的 makefile 用 `@` 抑制命令
  回显，外部无法翻转；`--trace` 让每条被抑制的 recipe 照样打印，即所宣称的"逐条命令回显"）、
  `concise` = `make -s`、`normal` = 现状；构建/批量构建/Rebuild 三条链路一致（clean 永不
  加 `-j`），未知取值回落 normal。设置描述同步改为与实际行为一致。
  **发布前审查修复**（第六项独立审查：P1×0、P2×2、P3×6 全部处理）：①Apply/撤销加 busy
  重入守卫——连点 Apply 或写入进行中点撤销不再交错写同一批文件（第二趟提示"已有批量宏操作
  正在进行"）；②阶段 2 写入改为 fresh load 后**重跑合并**而非盲写阶段 1 快照——确认队列
  行走期间用户/属性页/MRS2 对目标工程的外部宏修改不再被静默丢弃（与"不删除任何宏"承诺
  一致）；③撤销语义改为严格"撤销最后一次应用"（此前连续多次应用后撤销会把更早应用的工程
  一并回退）；④撤销部分失败（如杀软锁定）不再丢弃剩余工程的恢复快照，可修复后重试；⑤阶段 1
  单工程 .cproject 损坏不再整批静默失败（记 [FAIL] 继续）；⑥页头提示文案与"编辑框默认空"
  定稿行为对齐；⑦清理 core 过期导出与注释；⑧阶段 2 重合并后已与目标一致的工程跳过写盘
  （不再产生无意义写与幻影 written 条目）；⑨「全选」只勾选过滤后**可见**的工程（过滤激活时
  不再隐式目标被隐藏的工程）；⑩端到端断言补真实"未提及宏保留"覆盖（夹具预置私有宏）。
  `webview-test` 宏段断言增至 28 条。
  **整体复审（三组并行：0.1.7 专项 / 宏功能复审 / 长尾+新代码）**：P1×0、P2×1、P3×10，
  除 publisher 事项（见 V0.1.7 段破坏性提示）外全部修复：①0.1.7 的状态键改名补**一次性真迁移**
  （activate 早期把 4 个旧 `mrs2.*` 键值搬入新键并清除——"不再提示"标记不再丢失、创建位置
  记忆可保留）；②下载前旧 `mrs2_flash.cfg` 清理改为尽力而为（文件被锁时不再中止下载）；
  ③Clean/Clean All/Rebuild 的 clean 阶段现在同样遵循 `mrvc.build.verbose`（此前 clean wrapper
  不接收该设置）；④Generate CMakeLists File（原地生成）对已存在的 CMakeLists.txt 补覆盖
  确认（与导出路径对齐）；⑤清理 5 处历史语句粘连格式。长尾 21 文件与命令/i18n 一致性
  全量复核通过（61 命令注册与声明严格 1:1、205 个 i18n 键零死键零缺失）。
  **打包核对脚本**（`tools/verify-vsix.mjs`，发布工序固定为 esbuild → package → verify）：
  解包 vsix 与仓库源逐项断言——manifest/两份 NLS/changelog/bundle 逐字节一致、版本号四处
  相等（package.json / lock / vsix 文件名 / vsixmanifest Identity）、publisher 一致、无
  docs/tools/src 泄漏；阴性验证确认能拦住"仓库内 vsix 被回退成旧二进制"这类发布产物漂移。
  复审加固（第八轮两 P3）：①脚本先自行 `node esbuild.js` 从源码**重建再比对**——`npm run
  package` 本身不跑 esbuild，"改了 src 忘重建就打包"的静默盲区（包与陈旧 out 一致、与源码
  不符）现在同样被拦（实测真实代码改动触发 FAIL、还原后回绿）；②`out/` 缺失（fresh clone、
  无 node_modules）时温和报错给出指引，不再栈溢出崩溃。③链接式 `node_modules`（junction/
  pnpm/npm link）环境下重建产物的内嵌模块路径形态不同（路径注释与 `__commonJS` 缓存键
  带 `../` 前缀）——该环境确实无法逐字节复现发布包，守卫仍判 FAIL，但失败详情会明确指出
  "node_modules 是 junction/symlink，请在真实安装上打包"而非泛泛的重建提示（诊断签名只认
  路径形态：指令头/codegen 级差异不会被误标为链接——第十轮修正，实测翻转 tsconfig strict
  不再误指）。诊断时发现另一真坑：副本缺 tsconfig.json 会让 esbuild 不按 tsconfig 降级
  class fields——这是语义级差异，与链接无关，fresh clone 不受影响。

## V0.1.7（2026-10-08）

### 修复

- **clangd 检测的扩展 ID 修复**：安装引导的"已装 clangd 则不打扰"分支此前引用了不存在的
  扩展 ID，检测永远不生效（装了 clangd 的用户仍会被提示装 cpptools）；现更正为
  `llvm-vs-code-extensions.vscode-clangd`。
- **安装引导的收尾打磨**（定版后收尾）：新增 Reset Extension Install Guidance
  命令——误点"不再提示"后有撤销入口（清除标记并立即重新评估提示）；扩展页打开失败
  （离线/市场异常）时给出手动安装指引而非无声失败；package-lock.json 的 version 字段
  对齐 package.json（0.1.5 起的漂移清零）；versionAtLeast 补 5 条单测
  （数值比较防字符串排序误判：1.9.0 实际低于 1.23.5）；清理 11 个未使用的界面文案键，
  并补 flash 旧文件名清理的回归断言。

### 变更

- **命令与视图 ID 统一为 `mrvc.*`**（原 `mrs2.*` 历史前缀退役）：59 条命令、工程树视图
  （`mrvc.projectExplorer`）、上下文键（`mrvc.hasActiveProject`/`mrvc.hasProjects`）与菜单
  分组全部迁移。**破坏性提示**：在 `keybindings.json` 自定义过 `mrs2.*` 快捷键、或从外部
  任务/脚本调用过 `mrs2.*` 命令的用户需要同步更新；**持久化状态键同步改名**
  （`mrs2.projects`/`mrs2.active`/`mrs2.lastCreateDir`/`mrs2.cpptoolsDontAsk` → `mrvc.*`）——
  升级后工程列表会自动重新发现，但活动工程选择、"上次创建位置"记忆与安装引导"不再提示"
  标记会重置一次（0.1.8 起升级自动迁移这些旧键值，不再重置）；设置键
  `mrvc.*` 与 `mrvc.mrs2InstallPath` 不变。生成文件改名：`mrs2_flash.cfg` → `mrvc_flash.cfg`，
  makefile 头部签名 "Generated by mrvc"（内部临时目录 `%TEMP%\mrs-build`/`mrs-cache` 名不变）。
  **扩展 ID 变更提示**：自 smartmx 接管发布起扩展 ID 为 `smartmx.mrvc`（此前 vsix 为
  `mrvc.mrvc`）——VS Code 按 ID 隔离存储，从旧 ID 升级需**先卸载旧版再安装新版**（两部分
  可能并存）；发布说明中的状态重置提示按 ID 变更各生效一次。

## V0.1.6（2026-10-07）

相对 V0.1.5。五轮代码审查（core 文件格式层 / core 工具进程层 / vscode 集成层 / 开发机复审 +
10-07 第四轮全量复审）发现的缺陷全部修复；编译旗标按 MRS2 生成器源码逐键对齐（浮点双键拆分）；
IntelliSense 配置改外科手术式写入并支持多根工作区。回归：18 个断言套件 + mass 全树比对
（5 棵 EVT 树 972 工程、37094 源文件）全部通过。

### 修复

- **重命名工程的写盘顺序以 `.launch` 为先**（开发机第六轮复审发现）：读入内存的原子化修复
  消除了"读/解析失败"窗口，但写盘仍是 `.project` 先落盘、`.launch` 后写——若 `.launch`
  写入失败（如杀软锁定），`.project` 已是新名而 `MAPPED_RESOURCE_PATHS` 仍旧名，重试按新名
  匹配永远无法补正。现 `.launch` 先写（最可能失败的写），`.project` 作为提交点最后写：
  前置失败整体未发生、可直接重试；后置失败重试自愈（`core/projectFile.ts`；rename-test
  全绿回归）。
- **第四轮复审遗留 P3 全量清零（18 条，逐条复核属实后修复）**：
  - `.template` 写回兑现"未改动行字节不动"承诺：原实现对**每个**可识别行重写规范形
    （`Vendor = WCH`→`Vendor=WCH`、值尾随空格丢失），"keep spacing style"的 pad 判断因正则
    懒惰分组恒为空串（死代码）。现 KEY_RE 捕获等号前空白组，未变化行原样返回、变化行保留
    原间距风格（`core/templateFile.ts`；roundtrip 新增 6 断言）。
  - `.wvsln` 写回不再把 LF 文件归一为 CRLF：按文件自身行尾写回，与"byte-identical"注释一致
    （`core/solution.ts`；solution-test 新增 2 断言）。
  - 缩进的 `BuildOrder=` 行不再失效累积：写侧探测原用原始行前缀匹配而解析侧先 trim——手写
    缩进行导致每次"设置编译顺序"都插入新行且顺序永不生效。现写侧按 trim 探测、原位重写并
    保留原缩进（`core/solution.ts`；solution-test 新增 4 断言）。
  - 重命名工程原子化 + PROGRAM_NAME 扩展名自适应：`.project` 此前先落盘，`.launch` 读取/
    解析失败后重试时旧名已被覆盖，MAPPED_RESOURCE_PATHS 永久指旧工程；PROGRAM_NAME 替换
    硬编码 `(\.elf)$`，axf 等非 elf 产物工程改名后调试配置指向旧可执行文件。现全部读入内存
    完成编辑后再统一写盘（失败即整体未发生），扩展名按实际产物保留（`core/projectFile.ts`；
    rename-test 新增 5 断言，含损坏 .launch 的回滚路径）。
  - `c.compiler.otheroptimizations` 与 `assembler.otherwarnings` 补宏解析：与 C/C++ 孪生字段
    对齐，`${ProjName}` 等宏不再原样进 makefile 被 make 吞掉（`core/flags.ts`；flags-fp-test
    新增 1 断言）。
  - 真实文件夹命名 entry 大小写错拼不再双扫：step 1.5 此前用 **entry 的拼写**当逻辑前缀，
    与根遍历的磁盘拼写差一个大小写就把同一份源文件加两遍（重复 .o → 链接期符号重定义）；现
    按磁盘真实拼写解析前缀（`core/scan.ts`；exclude-test 新增 3 断言）。
  - makefile 逻辑目录内外部判定改按"目录内任一文件"：链接名与真实目录同名的混合目录此前按
    首文件二选一，模式规则对外部成员报 No rule to make target；现含任一外部文件即走逐文件
    规则（`core/makefile.ts`）。
  - pre/post-build 回显使用 Build Steps 页填写的 Description（pre/postannouncebuildStep），
    未填时保持 CDT 默认文案（`core/makefile.ts`）。
  - `macros.ts` 的链接名查找折叠大小写：选项值首段与 .project 链接名大小写不一致时 `-I`/`-T`
    不再被静默丢弃（`core/macros.ts`）。
  - `selectToolchain` 按名匹配兑现注释宣称的大小写不敏感（设置键入 `gcc12` 可命中 `GCC12`），
    与自定义工具链合并去重的折叠规则一致（`core/toolchain.ts`）。
  - i18n 清理 19 个无引用死键（脚本全代码引用扫描核实，无动态键名构造）（`core/i18n.ts`）。
  - 任务结束监听竞态加固（5 处）：executeTask 兑现前到达的同类型结束事件此前会错配退出码/
    提前释放构建护栏——现缓冲该窗口内的事件，身份就绪后精确匹配（`vscode/tasks.ts` +
    `vscode/flash.ts`）。
  - Rebuild 的 clean 阶段可真实终止：护栏条目此阶段无执行句柄，"结束编译"静默无效——现
    executeAndWait 支持把执行句柄回写护栏条目（`vscode/tasks.ts`）。
  - 静态分析报告收集对"扫描与读取之间文件被 Clean 删除"容错，不再裸 ENOENT
    （`vscode/analysisReport.ts`）。
  - 删除确认"工程外"提示按折叠路径比较：盘符/大小写拼写差异不再误报/漏报提示行
    （`vscode/fileOps.ts`）。
  - Sync Setting 页未设置枚举改种 `(default)` 显式选项：与属性页 readEnum 及 0.1.3 变更记录
    宣称一致，Apply 选择 default 即保持未设置而非写入首选项值（`vscode/syncPage.ts`；
    webview-test 新增 2 断言）。
  - `isSafeLinkName` 拒绝尾点/尾空格（Windows 落盘剥离导致目录合并）与 DOS 保留设备名
    （CON/NUL/COM1 等，mkdir 失败会中止整个导出）（`vscode/cmakeExport.ts`；cmake-test
    新增 3 断言）。
  - removedresources-test 树过滤段异常不再静默按通过退出：树段正是该套件守护对象，异常计入
    失败并以非零退出（`tools/removedresources-test.js`）。

- **JSONC 尾逗号后的行尾注释不再被替换路径吞掉**（开发机第五轮复审发现）：数组级尾逗号被
  `stripJsonc` 抹成空格保偏移后，`arrayElements` 在剥离视图上看不到它——最后一个元素的
  span 一路吞到闭合括号，替换 MRVC 条目时把原文尾逗号与其后的行尾注释一并抹掉（JSONC
  仍可解析，但用户注释丢失）。现 `arrayElements` 把被记录的尾逗号位置同样视作元素边界，
  元素 span 精确终止于其自身容器的逗号（`vscode/intellisense.ts`；`intellisense-test`
  新增 5 断言；既有 JSONC 断言的校验器升级为完整 JSONC 口径——剥 BOM/注释/尾逗号后比对，
  与 cpptools 消费语义一致）。
- **c_cpp_properties.json 的 includePath 不再携带悬空 include 路径**（用户实测反馈）：EVT 模板
  工程自带"超集"include 列表——.cproject 引用了工程既没有链接也没有目录的路径（如
  BackupUpgrade_IAP 引用 HAL/LIB/Profile、BLE_UART 引用 APP/2g4，全树皆然）。IntelliSense
  链路的 `intellisenseArgs` 与 makefile 链路不同，没有 dropMissing 过滤，这些悬空路径进入
  compile commands 后被收进 MRVC 条目的 includePath 兜底数组，而 cpptools 会逐条校验
  includePath 并在问题面板报一条 "Cannot find"——打开多工程工作区（EVT 包典型形态）时
  报几十条。现三处 resolveList（include.paths/systempaths/include.files）与 makefile 链路
  一样补上 dropMissing 过滤，真实链接目标路径不受影响（`core/flags.ts`；`intellisense-test`
  新增 4 断言）。
- **不再写入 cpptools 架构不认识的 `cppCompilerPath` 属性**（用户实测反馈，同源问题面板噪音）：
  MRVC 条目此前附带该键，cpptools 的 c_cpp_properties schema 无此属性，逐次报
  "Property cppCompilerPath is not allowed"。现不再写入；已生成文件中的残留键在合并时显式
  清除（合并语义是保留旧键，不删除则旧值永久残留）——普通 JSON 与 JSONC 外科两条写路径
  同步处理（`vscode/intellisense.ts`；`intellisense-test` 新增 3 断言，含旧条目残留键清理）。
  已生成的 c_cpp_properties.json 在下次触发 IntelliSense 时自动重写自愈（EXAM 工作区实测：
  206 条绝对 includePath 全部存在、残留键清零）。

- **c_cpp_properties.json 嵌套尾逗号误判为数组分隔符**（第四轮审查 P1，编译产物直调复现）：
  上一轮尾逗号保护用"区间内出现过被抹除的逗号"判定，但元素对象内部的尾逗号（比数组级尾逗号
  更常见的手写形态）也会命中——向 configurations 插入 MRVC 条目时不再加分隔符，两个对象之间
  无逗号，文件当场损坏并永久触发 'unreadable' 哨兵。现 stripJsonc 记录每个尾逗号**自身容器的
  闭合括号偏移**，仅当闭合位置与目标容器一致时才省略分隔符（`intellisense.ts`；新增 6 断言，
  含数组插入/根级追加两路径）。
- **空根对象写入前导逗号**（第四轮审查 P1，复现）：`{ /* 注释 */ }` 或带 BOM 的 `{}`（BOM 被替换
  为空格后走 JSONC 外科路径）在追加 configurations 时输出 `{,`——文件不可解析且此后永不再更新。
  现根对象无属性时不加分隔符（`intellisense.ts`；新增 3 断言：纯注释/BOM/注释+BOM）。
- **属性页 Apply 不再回滚下载地址**（第四轮审查 P2）：Chip 页与 Download Settings 页的地址输入框
  写同一个 .template "Address" 键，Apply 先发 saveDl 后发 save——save 收集到的 Chip 页输入框仍是
  打开时的旧值，把刚写入的新地址静默回滚且提示"已保存"。现两个输入框 input 事件双向镜像，
  无论编辑哪一侧，两次写盘值一致（`configView.ts`）。
- **CMake 导出：链接目录目标自嵌套**（第四轮审查 P2，上轮修复的盲区）：导出目录选在链接目录
  目标内部时，链接目标的 copyTree 未跳过导出目录，递归自拷贝直到路径超长失败、在共享目录留下
  嵌套垃圾。现提取 copyLinkedFolders 助手并同样传入 skipDir（`cmakeExport.ts`；新增 3 断言）。
- **Exclude/Include From Build 写路径大小写折叠**（第四轮审查 P2）：查询/扫描侧已折叠比较，写回
  却是字面比较——token 与磁盘拼写大小写不一致的工程"恢复编译"静默无效、重复
  "排除"追加大小写变体重复 token。现 excludeResource/includeResource 按 win32 折叠匹配
  （`cproject.ts`；`exclude-test` 新增 7.5 组 5 断言）。
- **扫描器对链接目录命名 entry 的令牌查找折叠大小写**（第四轮审查 P2）：.cproject 命名 entry 名与
  .project 链接名大小写错拼时，dirTokens.get 原样键查找落空，excluding 令牌被静默丢弃（排除报告
  成功、构建照常编译——顶层文件夹修复的残余路径）。现按折叠匹配收集令牌（`scan.ts`）。
- **XML 混合内容保文本**（第四轮审查 P2）：解析把元素内文本挂到 el.text，序列化在有子元素时从不
  输出文本——`<name>My <!--note--> Proj</name>` 这类手写混合内容在任意写回后名字被清空。现有
  子元素时先输出文本（`xml.ts`；`roundtrip-test` 新增 3 断言，含纯文本文档字节不变校验）。
- **makefile 的 common 选项串过 `$` 转义**（第四轮审查 P2）：target/optimization/warnings/debugging
  四个 "other" 用户文本经 commonOptions 直通配方，而 per-tool 串已转义——同一 `$` 输入两种命运，
  make 把它当变量展开后旗标静默变错。现 common 同样过 escapeMakeDollars（`makefile.ts`；
  `makefile-dollar-test` 新增管线级 2 断言）。
- **CMake 导出补齐 include 三形态 + 静态库目标**（第四轮审查 P2）：①提取正则只认裸 `-I`，
  `-isystem`（系统路径）与 `-include`（强制包含文件）被静默丢弃（skipIncludes 已把它们从旗标串
  移除）、汇编器 include 更是从未收集——CMake 构建缺头文件路径；现三形态全收割，-I/-isystem 进
  include_directories，-include 按语言保留在 CMAKE_*_FLAGS。②isExecutable 硬编码 true，静态库
  工程走 add_executable + 链接脚本 + hex/bin 后处理，链接期必报 undefined reference to 'main'；
  现按 cp.artifactType 分支：库工程 add_library + CMAKE_AR 归档配方，跳过链接与后处理
  （`cmake.ts`；`cmake-test` 新增 10 断言）。
- **新建工程名拒绝空白字符**（第四轮审查 P2）：core 校验与 renameProject 的 `\s` 拒绝规则脱节，
  含空格名走完解压/建目录才在改名一步抛错，落成双 .wvproj 半改名态。现 core 与前端向导校验
  同步补 `\s`，第一步即拒（`core/newProject.ts` + `vscode/newProject.ts`；新增 2 断言）。
- **模板解压失败不再留下半成品目录**（第四轮审查 P2）：缺 zip 原本在建目录后才报错、坏 zip/超时/
  杀软锁定后残留半提取目录，同名重试永久 "already exists"。现 zip 校验前置到建目录之前，解压
  失败尽力清理 projectRoot 再抛错。附带修复：Windows PowerShell 5.1 对坏 zip 报**非终止错误且退出
  码为 0**，解压失败被整体吞掉、"成功"创建空工程——现 PS 命令包 try/catch + `-ErrorAction Stop`，
  失败显式 exit 1（`core/newProject.ts`；新增 4 断言）。
- **批量 Clean All / Delete Output Files 尊重构建护栏**（第四轮审查 P2）：两项批量操作不查
  building 表，make all 进行中可对同一工程并发 make clean / 删 obj/，编译期产物被抽走。现与
  run()/buildOne 共用护栏，命中跳过并在汇总中注明（`tasks.ts`；新增 i18n 键 buildBusySkip；
  `webview-test` 新增 3 断言）。
- **webview-test 不再改写真实 EVT 工程**（第四轮审查 P2，测试基建）：批量同步断言的成员列表
  原以真实 LED 工程为首成员且结束不还原——参考树 .cproject 被永久改写（本机 TEST 树 LED 的
  gcsections 被写成 false，全树 105 工程中唯一孤例，已按树内标准值还原），断言也在首跑后退化为
  恒真。现两个成员均为 .scratch 副本（`tools/webview-test.js`）。

- **打开 `.wvsln` 不再静默覆盖同名 `.code-workspace`**（复审 P2）：重复打开解决方案时，
  手工维护过的多根工作区文件（自加的文件夹/设置）此前被 4 行生成内容直接替换、不可恢复。
  现存在即弹模态确认（与 Generate Solution 同款 overwriteConfirm），取消即不动（`projects.ts`）。
- **CMake 导出三处加固**（复审 P3）：①导出目标选在工程根内时，copyTree 会把刚生成的导出树
  递归拷进自身形成嵌套垃圾副本——现跳过导出目录自身；②`.project` 链接名未校验即作导出内
  路径段，恶意工程可以 `..\` 逃逸导出目录——现按向导同款规则拒绝分隔符/Windows 非法字符/
  纯点名字；③exportAsCMakeCmd 全程无错误处理，`.cproject` 损坏时静默失败——现与 Generate
  路径同款 try/catch + 明确报错（`cmakeExport.ts`；`cmake-test` 新增 6 断言）。
- **New MounRiver Static Library 落实静态库身份**（复审 P3）：向导此前把 `artifactType='lib'`
  丢弃，产物仍是 exe 工程（链接 ELF + hex/bin 后处理）。现创建时写 `buildArtefactType=
  staticLibrary`（standalone 属性与 buildProperties 双写，MRS2 读取序兼容）并把产物扩展名
  翻转为 CDT 静态库默认 `a`——makefile 随之走 ar 归档配方、跳过 hex/bin/lst/size；翻转失败
  不阻塞创建（`core/newProject.ts`；`newproject-test` 新增 5 断言，真实 SDK 模板端到端）。
- **新建向导模板扫描容错**（复审 P3）：`scanTemplates` 三层 readdirSync 均未捕获，SDK 子目录
  ACL 拒读时整条向导链路 unhandled rejection——现逐层跳过不可读目录（与 chipdb 同款写法）。
- **新建工程名前后端校验对齐**（复审 P3）：向导输入框此前放行 `$`、反引号、引号，用户走完
  全部步骤才被 core 拒绝——现前端即拒（`vscode/newProject.ts`）。
- **`c_cpp_properties.json` 尾逗号兼容**（开发机复审发现）：用户的 configurations 数组
  （或根对象末属性）带尾逗号时，首次插入 MRVC 条目会在原文上追加多余分隔符产生 `", ,"`、
  文件此后无法解析并触发"永久不可读"哨兵——正是注释保护改造要消灭的故障模式。现
  `stripJsonc` 记录被抹除的尾逗号位置，外科拼接遇其存在则不再追加分隔符（`vscode/intellisense.ts`；
  `intellisense-test` 新增 8 条断言，含数组/根级、纯尾逗号与"尾逗号+注释"变体）。
- **BuildOrder 行不再累积重复**（Set Build Order）：`recordBuildOrder` 原实现无条件在首行后
  插入新行、循环到旧行又替换一次——对已有 `BuildOrder=` 的 solution 调用一次产生 2 行，
  每点一次"设置编译顺序"再多 1 行。现先探测已有行、原位重写并收敛历史重复行，缺失时仍按
  MRS2 惯例插在首行之后（`solution.ts`；`solution-test` 新增 8 条幂等断言）。
- **"生成汇编清单"恢复生效**：`flags.ts` 的 `-Wa,-adhlns="$@.lst"` 含 make 自动变量 `$@`，
  makefile 生成器把整条选项串的 `$` 一律翻倍成 `$$@`，make 展开后 shell 收到空 `$@`——每个
  文件的 `.lst` 静默坍缩成同一个 `.lst`，且与 MRS2 的单 `$` 字节失配。新转义函数
  `escapeMakeDollars` 只翻倍用户文本里的 `$`，`$@ $< $^ $* $? $( ${` 等 make 语法原样保留
  （`makefile.ts`；新增 `makefile-dollar-test` 11 条断言）。
- **静态调用分析的 caller 名不再携带 GCC 簿记后缀**：真实 GCC 的 RTL dump 函数头是
  `;; Function main (main, funcid=1)`，解析器此前整段取用，caller 变成
  `main (main, funcid=1)`，与 `.su` 报告和 UI 函数列表全部失配。现截断括号部分并容忍裸头；
  测试夹具从合成裸头换成真实 GCC 头（`analysis.ts`）。
- **单工程构建并发护栏**：F7 连按、行内按钮双击、或 Build All 进行中对同一工程再点 Build，
  会启动两个 `make -jN` 写同一 `obj/` 与同一构建记录文件。现按工程根（小写）登记运行中的
  任务执行——重复触发弹提示并可"结束编译"真实终止（单构建与批量成员双入口共用护栏），
  任务结束/启动失败均正确释放（`tasks.ts`）。
- **构建并下载的下载失败不再静默**：`.template` 地址非法（手填错值）时 `prepareFlash` 抛错，
  Build And Download 链路裸 `await` 使其成为 unhandled rejection——编译成功后下载没发生且
  无任何提示。现 `prepareFlash` 失败弹明确错误（`flashAddressInvalid`），调用点再兜一层
  （`downloadThrew`），独立 Download 路径不会双重弹窗（`flash.ts` + `tasks.ts`）。
- **Export As CMake 不再被旧 CMakeLists 覆盖**：导出先拷贝工程文件再生成便携版
  CMakeLists.txt，而 copyTree 不跳过 `CMakeLists.txt`——凡原地生成过 CMakeLists 的工程，
  导出产物被含本机绝对路径的旧文件静默覆盖。现调换顺序：先 copyTree 后生成
  （`cmakeExport.ts`）。
- **带命名 sourceEntry 的顶层文件夹 Exclude From Build 真实生效**（真实工程实测形态）：CDT 联合
  语义下根 entry 里与目录同名的 token 只是"防双扫标记"，扫描器经命名 entry 把文件夹重新
  纳入——排除命令报告成功、构建照常编译。现排除 = 删除该命名 entry 并在根 entry 写入
  token（entry 不在时 token 即真实排除），恢复 = 重建 entry（MRS2 手写形态
  `flags="VALUE_WORKSPACE_PATH|RESOLVED"`）并清 token；扫描器三处 marker 判别统一改为
  "仅当 entry 仍存在才当标记"（`cproject.ts` + `scan.ts`；`exclude-test` 新增顶层文件夹与
  大小写变体两组用例）。entry 名与链接名大小写不一致的 EVT 文件也能正确命中（比较折叠）。
- **`c_cpp_properties.json` 不再销毁用户注释**：原实现把整个文件以纯 JSON 重写——JSONC 注释
  全丢；行尾注释更会触发"永久不可读"哨兵、此后配置不再更新。现用保偏移的 JSONC 剥离器 +
  外科手术式编辑：纯 JSON 文件维持整文件重写（字节稳定），带注释文件只替换/插入 MRVC 那
  一个 configuration 块，用户注释逐字保留（`vscode/intellisense.ts`；`intellisense-test`
  新增 8 条断言）。
- **Exclude/Include 不再用过期快照覆盖磁盘**：写路径改为先 fresh-load `.cproject` 再改再存
  （与属性页/同步页同纪律），外部编辑器或 MRS2 刚保存的修改不再被内存缓存冲掉
  （`vscode/exclude.ts`）。
- **浮点编译旗标按 MRS2 生成器逐键对齐**：真实 `.cproject` 同时携带 `target.isa.fp`
  （"Floating point"）与 `target.abi.fp`（"Floating point ABI"）两个独立选项，MRS2 构建器
  （extensions/mrs-team.mrs-vscode 源码实证）用 **isa.fp** 拼 `-march` 的 F 后缀
  （single→f、double→fd、quad→fdq）、用 **abi.fp** 拼 `-mabi` 后缀（single→f、double→d）。
  此前 MRVC 只读 abi.fp 且同一后缀两处共用——两键取值不一致的工程会拼错旗标。现
  `-march` 跟随 isa.fp（补 quad 分支）、`-mabi` 跟随 abi.fp（`flags.ts`；新增
  `flags-fp-test` 10 条断言，含 CH32V307 FPU 例程实测 `-march=rv32imafc_xw -mabi=ilp32f`；
  发售 EVT 树两键恒同值，makefile 字节不变）。

### 新增

- **多根工作区 IntelliSense**：此前只有第一个 workspace folder 拿到 `c_cpp_properties.json`，
  `.code-workspace` 多文件夹时其余 folder 的文件走 cpptools 默认配置。现每个 folder 都写入
  MRVC 配置项，次级 folder 用绝对路径指向主 folder 的 `.vscode/mrvc/cc` 编译数据库
  （`vscode/intellisense.ts`；`intellisense-test` 新增多根用例）。

### 变更

- **构建输出（products）节点不再提供"重命名"**（复审 P3）：obj 目录名由 `.cproject` 决定，
  改名会与构建配置、目录监视、`.template` Target Path 全面脱钩——右键菜单移除该项
  （`package.json`）。
- **链接目录内资源的删除确认补充位置提示**（复审 P3）：链接文件夹目标位于工程之外，
  删除会真实移除外部磁盘文件——确认弹窗 detail 追加一行明确提示（双语，`fileOps.ts`）。
- **webview CSP 收紧**：属性页与 Sync Setting 页的脚本改随机 nonce 门控（每次渲染新
  nonce），`script-src` 移除 `'unsafe-inline'`——所有插值本已转义，此变更提供第二道防线
  （`configView.ts` + `syncPage.ts`；`webview-test` 新增 nonce 断言）。
- **`mrvc.solution` 设置正式声明**：打开 `.wvsln` 时写入生成的 `.code-workspace` 的该键此前
  未在 package.json 声明，设置页显示"未知配置"警告；现声明为扩展托管项（说明勿手改）。
- **文档勘误**：README 工程发现深度实为 6 层（原写 4）；排除说明改为"活动配置（首个
  `cconfiguration`）"并写明顶层文件夹排除的新语义；`discover.ts` 注释与常量对齐。

### 测试

- 开发机终态（10-07 第四轮后复跑）：18 个断言套件全绿（第四轮新增 46 断言：嵌套尾逗号/空根
  对象 15 + 大小写写路径 5 + XML 混合内容 3 + common 转义管线 2 + CMake includes/静态库/自嵌套
  11 + 向导校验/解压清理 6 + 地址双向同步与清理护栏 4）+ mass 全树 972 工程 / 37094 源文件
  0 错误、逐工程字节稳定。
- **金标比对缺口记录在案**：真 MRS2 金标树 `.goldens/` 未随仓库/机器迁移，本机 EVT 树中
  的 `obj/makefile` 均为早期原型产物（头部 `# Generated by mrs2-vscode`），无比对裁决力。
  本轮 `$` 转义改动（`escapeMakeDollars`，新增 common 串覆盖）的字节稳定性由
  `makefile-dollar-test` 13 断言（金标路径不含 `$`、转义为 no-op）+ mass 全树逐工程字节稳定
  覆盖；待金标树恢复后 `npm run golden` 可直接复验。

## V0.1.5（2026-09-30）

相对 V0.1.4。金标回归 29/29 全绿（2.x 配方完全对齐）；运行时 makefile 生成默认切换为
现行 MRS 2.1.0 风格；命令与运行时消息全面中文化。

### 新增

- **Build Project And Download**（`mrs2.buildAndDownload`，对齐 MRS2 同名命令）：编译 + 下载
  一条龙——编译成功才下载，编译失败/取消即止，不再需要先 Build 再 Download 两步操作。
  入口：工程右键菜单（Build 项之后）与命令面板（需活动工程）。
- **依赖扩展安装引导**：检测到未安装或版本过旧（<1.23.5，双数据库机制的硬要求）的
  "C/C++" 扩展（ms-vscode.cpptools）时，加载工程后提示安装/更新，可一键打开扩展页，
  可选"不再提示"；已安装 clangd 的用户不打扰。离线机器请按提示在有网的电脑下载
  cpptools 的平台 VSIX（win-x64）后用 Install from VSIX 安装。
- **新建工程记忆上次创建位置**（对齐 MRS2 HistroyManager.lastCreateProjectPath）：新建
  工程/静态库的位置选择步骤升级为可编辑路径框——预填上次创建工程所在的目录（跨窗口记忆；
  无历史时定位到当前工作区），**可直接键入/粘贴任意新路径**（目录不存在会自动创建，与 MRS2
  向导的文本框语义一致），也可点"浏览文件夹…"打开系统对话框选择；创建成功后记录本次位置。

### 变更

- **命令菜单全面中文化**（随 VSCode 界面语言）：58 条命令标题改为 `%key%` 占位符并新增
  `package.nls.json`（英文）与 `package.nls.zh-cn.json`（中文，MRS2 同款用语），中文界面下
  全部右键菜单/命令面板显示中文。注意：菜单标题跟随 **VSCode 显示语言**（VSCode 内置机制），
  `mrvc.language` 设置继续驱动运行时消息（提示/报错等）。工程树视图头仍为 "Project Explorer"。

- **运行时 makefile 生成默认切换为 MRS 2.1.0（现行 MRS2）风格**。此前沿用最初逆向所依的
  MRS 1.9.2 布局；1.9.2 已停止维护，且 2.x 布局本版本已与 MRS2 金标字节级对齐，运行时没有
  理由继续产出旧风格。对构建结果无影响（make 语义等价），首次构建会因 makefile 再生成而
  全量重编一次；与现行 MRS2 打开同一工程时的 makefile 差异降到零。1.9.2 布局仍可通过
  `generateMakefiles(…, { mrs2Style: false })` 复现（金标比对在用）。
- **平台范围声明**（自 V0.1.4 起，README 已注明）：MRVC 当前仅支持 Windows（10/11）——
  工具链/烧录组件取自 MRS2 Windows 版，WCH-Link 桥接依赖 32 位 DLL。Linux/macOS 暂不支持。

### 修复

- **构建路径字符类系统化加固**（系统矩阵测试：空格/`&`/`+`/撇号/`^`/`$`/方括号/感叹号/波浪号/
  逗号/中文/日文假名 13 类，全部真机编译通过）：`$` 在 make 层被变量展开（编译器收不到正确
  路径）已转义；`%` 在包装脚本中被变量展开已转义；Clean All / Rebuild 的清理步骤与单工程
  Clean 同样改走零元字符包装脚本（此前仍携带含元字符的 cwd）；编码失败（如路径含 emoji，
  系统码页无法表示）由静默替换 `?` 改为明确报错；**CJK 码页对齐 MRS2**——日文(932)/韩文(949)/
  繁体(950) 系统的构建产物分别以 Shift-JIS/EUC-KR/Big5 编码（与 MRS2 的"匹配编码"行为一致，
  此前错误地写 UTF-8）。已知限制（与 MRS2 逐字节一致、无法绕过）：路径含 `( ) ; % #` 任一
  字符时 makefile 无法表达，构建会失败。
- **构建包装脚本挪出工程目录**（外部用户报 `EVT-IPV4&6` 目录启动失败）：工程路径含 cmd
  元字符（`&` 等，`IPV4&6` 是以太网例程常见命名）时，VSCode 把任务命令行未经引用地交给
  终端 shell，cmd 在 `&` 处把命令拆成多条碎片（"不是内部或外部命令"）。包装脚本现生成到
  `%TEMP%\mrs-build\<md5>.cmd`（纯 ASCII 零元字符），内部以带引号的 `cd /d "<构建目录>"`
  进入工程——引号内的 `&` 是字面量，实测含 `&` 的完整路径可正常编译。
- **新建工程路径选择的边界加固**（外部复审发现）：父目录此前直接内插进 `Expand-Archive`
  的 `-Command` 字符串，含 `$`/反引号的路径会被 PowerShell 先行展开，导致解压落点与登记
  路径不一致——现改用单引号字面量并对内层单引号转义；同时补 `normalizeParentDirInput()`，
  避免把盘根（`C:\`）裁剪成 `C:` 后 `path.resolve` 落到"该盘当前目录"（裸盘符与双分隔符
  形态一并归一为盘根）。生成 makefile 前对 `( ) ; % #` 做前置检查，命中直接报明确错误
  （不再让用户面对 make 的晦涩报错）。
- **`mrvc.build.analysis` 对 Build All / Build Solution / Rebuild All 生效**
  （外部复审发现）：此前只有单工程构建注入分析旗标，批量构建后静态栈分析报
  "no .su files found"。
- **运行时消息中文化补全**（外部复审发现）：属性页保存提示、静态分析报告提示、
  新建向导、MRS Tools 启动器、链接文件夹、文件操作对话框（移除/删除双按钮）、
  解决方案生成、批量构建进度提示等此前硬编码英文的消息全部接入 `mrvc.language`
  （复审口径 50 条字面量 → 9 处调用点，2 种通用错误转发写法）；清理 14 个随
  EVT 功能移除而失效的字典键。
- **2.x 配方完全对齐：金标回归 29/29 全绿**（此前 18 identical / 11 different）。对 MRS 2.1.0
  代次（2.1.0 金标样本）补齐全部行级模板差异：链接/objcopy/lst 配方单 `@` 前缀且不再有配方
  尾行、size 行无 `@`（构建输出可见）且尾行为空行、链接行携带 `-fmax-errors=20`、objcopy 参数
  单空格、clean 变量序（`$(OBJS)` 提前）且尾行为空行、objects.mk/sources.mk 头部布局与变量声明
  顺序（DEPS 组提前、`:=` 无尾随空格）、objects.mk 与 makefile 无文件尾换行、外链目录 subdir
  规则块保留尾空行而工程内目录不带。路径全部按 2.x 代次习惯输出：盘符小写、宏解析路径正斜杠
  （-I/-T/-L），普通相对 `-L"../"` 解析为工程目录绝对路径（原生反斜杠）。`.cproject` 的
  `target.other` 尾随空格保真拼接（金标 "…=1  -Os" 双空格是数据不是代码）。1.9.2 代次输出
  逐字节不变。

- **Show Full Build Output 现在包含每个文件的编译指令**。此前记录里只有链接/size 尾段：
  MRS 生成的 makefile 配方带 `@` 静音前缀（与 MRS2 逐字节一致），make 的输出天然不含编译
  命令行，且 Build All / Build Solution 路径此前根本不写构建记录。现在所有构建路径（单工程、
  批量、解决方案、编译并下载）统一写入 MRS2 同款记录文件，并在记录尾部追加 `make -n -B`
  干跑清单——列出每个源文件的完整编译指令及链接、objcopy 命令。Clean 不再覆盖上一次构建
  的记录；包装脚本改按系统 ANSI 码页写盘（修复中文用户名机器上 %TEMP% 路径损坏的隐患）。
- **全片擦除已实现**（.template 的 Erase All=true，MRS2 属性页 Chip 页同名勾选）：下载前
  擦除全部 flash bank（双核工程擦两个 bank），其余行为（地址双传/校验/复位）不变。注意
  OpenOCD 的 program 内建流程自带无条件 init，擦除模式改为显式展开等价步骤（init →
  reset init → erase_sector → write_image erase → verify_image → reset → shutdown）。
- **IntelliSense 加固**：单工程工具链解析失败时，其私有数据库此前会永远停留旧内容（重选
  工程也不自愈）；现在失败工程也会重写数据库为全量 canonical 回退库，切换上下文永远拿到
  当前内容。
- **Show Full Build Output 补挂输出面板右键**（对齐 MRS2 的 editor/context 挂载点）：在
  输出面板文字区右键即可打开完整构建输出，不再只有命令面板一个入口。

## V0.1.4（2026-09-29）

相对 V0.1.3。IntelliSense 分类模型按引用计数重做；修复 CH32 系列下载失败。

### 新增

- **构建后静态分析**（开源方案替代 MRS2 的闭源解析器）：设置
  `mrvc.build.analysis` 开启后，构建自动注入 `-fstack-usage`（每个函数
  一个 .su 栈帧文件）与 `-fdump-rtl-expand`（调用关系转储）；工程右键
  **Static Stack Usage / Function Call Analysis** 汇总生成 Markdown 报告
  （按栈帧大小排序、动态栈帧告警、调用边列表）。MRS2 的静态栈分析依赖
  闭源 static-stack-usage.exe、调用图依赖 perl/egypt——MRVC 方案仅用
  GCC 自带能力，无外部依赖
- **自定义工具链**（`mrvc.customToolchains` 设置）：name/path(/prefix)
  数组，构建/IntelliSense/烧录/CMake 全链路生效——同名（大小写不敏感）
  覆盖 MRS2 安装的工具链，prefix 可从 bin/ 自动探测（含 .exe 感知）。
  对齐 MRS2 的 Local Toolchain 功能（其存储为 toolchain_local.json +
  `${Local:Toolchain:名}` 标记），MRVC 用设置承载、按名匹配
- **逻辑移除与恢复**（对齐 MRS2 Remove 命令语义，补齐其缺失的恢复入口）：
  树右键 **Delete** 弹窗改为双按钮——**Remove**（逻辑移除：从树和编译中
  隐藏，文件留在磁盘，存储写入 `.project` 的 `filteredResources`（Eclipse
  标准 multiFilter 结构，与 MRS2 Remove 完全互读））/**Delete**（真删磁盘，
  原行为）；新增 **Restore Removed Resources** 命令（工程右键 +
  命令面板，多选恢复——MRS2 无恢复入口，只能重新添加同名文件间接触发）。
  被移除资源对构建扫描/IntelliSense/树三层同时生效；外部 Eclipse 过滤器
  原样保留；恢复后扫描器立即可见
- **新建工程向导**（对齐 MRS2 createProject / createStaticLib 初步能力）：
  树标题栏 `…` 菜单新增 **New MounRiver Project / New MounRiver Static
  Library**——三步 QuickPick 选芯片（系列 → RTOS → 器件模板，扫 MRS2 SDK
  的 `<SDK>/<架构>/<系列>/<RTOS>/<芯片>.zip` 模板库，本机 202 个模板），
  输入工程名并选位置后生成完整可编译工程：解压模板（自带
  .project/.cproject/.launch/.template + 全部源码）→ 写空 `<名>.wvproj`
  标记 → 按 MRS2 renameProject 语义改名（.template Target Path/.launch/
  .wvproj 全套联动，目录不动）→ 自动载入树并设为活动工程。同名目录/非法名/
  路径穿越拒绝；改名失败降级为模板名（工程仍可用）
- **界面语言设置 `mrvc.language`**（`auto`/`en`/`zh-cn`，默认 auto 跟随
  VSCode 显示语言，重载窗口生效）：运行时消息、输入框提示、树描述的
  中英文切换；译文参考 MRS2 的中文用语（请选择文件夹/确定/取消/已从编译中
  排除等）。设置变更即提示一键重载窗口。
  覆盖范围（0.1.5 如实修订）：主要运行时消息——文件管理/重命名工程/同步
  工程名/排除恢复/同步页/树节点描述/属性页与分析报告提示/新建向导/链接
  文件夹/解决方案生成（约 18 模块 150+ 键）；命令面板标题在 0.1.5 起改由
  manifest NLS 机制提供中文（跟随 VSCode 界面语言）。个别低频路径仍为英文。
- **Show Full Build Output**（对齐 MRS2 showFullBuildOutput）：单工程构建的
  完整 make 输出同步写入 MRS2 同款位置
  （`%TEMP%/mrs-cache/<工程名>-<md5(工程路径)>/buildContentRecord.txt`），
  命令面板/输出面板菜单随时在编辑器打开该完整日志（此前问题面板只收错误，
  完整编译命令行无处可查）。实现：构建经生成的 `mrs2-build.cmd` 包装脚本
  执行（重定向 + `type` 回显 + `exit /b %errorlevel%` 传播退出码）——
  包装文件引号固定，规避 ShellExecution 字符串在 cmd 下的嵌套引号断裂
  （"文件名、目录名或卷标语法不正确"）；进程级重定向才能捕获 `-jN` 下
  编译器子进程的 stderr；`$mrvcgcc` problemMatcher 解析 `type` 回显，
  问题面板不受影响
- **CMake 导出**（工程右键，对齐 MRS2 的 generateCMakeList/exportAsCMake）：
  **Generate CMakeLists File** 在工程根生成 `CMakeLists.txt` 并打开——双语
  使用说明（MRS2 原文）、工具链 set 块（GCC/OBJCOPY/OBJDUMP/SIZE/AR，
  `CMAKE_*_COMPILER_WORKS=TRUE` 跳过编译器探测）、相对路径源清单与
  include_directories（链接文件夹内容以 `<链接名>/<相对路径>` 呈现——与导出
  目录的"链接目标拷入同名子目录"布局一致，跨机器可构建）、C/C++/ASM 旗标取自
  与 makefile 同一套选项模型（-march/-D/-T 完全一致）、POST_BUILD 产物步骤
  （hex/bin 按 createflash 配置、lst、size）；**Export As CMake Project**
  把工程拷贝到用户选定目录（跳过 obj/.git/.vscode 等）+ 链接目标拷入同名
  子目录 + 可移植 CMakeLists——纯 cmake 环境即可构建（Linux CI 友好）
- **Solution 生命周期补全**（对齐 MRS2 的 addProjectToSolution(ByBatch) /
  setBuildOrder / closeSolution）：solution 节点右键新增四项——
  **Add MRS Project to Solution**（选择任意 .wvproj/.project 追加为成员，
  现有文件内容逐字节保留、重复成员自动跳过）、**Batch Import of Projects**
  （选一个目录，其下发现的全部工程批量追加）、**Identify Build Order**
  （QuickPick 逐轮选出编译顺序，仅重写 `BuildOrder=` 行——其余行逐字节保留、
  行位置与 MRS2 相同=首行之后；Build Solution / Clean Solution 立即按新序执行）、
  **Close Solution**（关闭当前窗口，MRS2 closeExplorer 同款）。
  MRS2 的拖拽排序对话框在 VSCode 扩展语境下以多轮 QuickPick 等价实现
- **Change Linked Location**（链接文件夹右键，对齐 MRS2 的
  changelinkedFolderPath）：把已链接的外部文件夹重新指向新目录——**链接名与
  `.cproject` 中以它为键的全部引用（include 路径、logic 路径、sourceEntries）
  一律不动**，构建配置无缝重定向；InputBox 预填旧位置，支持尚未创建的目标目录
  （树中以未折叠节点渲染），MRS1 式 `<location>` 元素自动升级为 `<locationURI>`
  可移植形式。链接节点右键第 3 项（`mrs2link@3`）

### 修复

- **CH32 系列下载失败**（日志特征：`no flash bank found for address 0x00000000` +
  `checksum mismatch / Verify Failed`，实际一个字节未写入）：OpenOCD 的
  `wlink_set_address` 设定的是 flash bank 基址，而 `program` 的镜像偏移需单独
  传入——旧配置只设 bank 基址不带偏移，WCH hex（链接在 0x00000000）的段落在
  bank 之外，写入被静默跳过后校验必然失败（CH58x 地址为 0，偏移 0 恰好等价，
  因此未暴露）。现在 `mrs2_flash.cfg` 双传地址：
  `wlink_set_address <addr>` + `program "<固件>" <addr> verify reset exit`
- **非 0 ORIGIN 链接脚本的固件**：`program` 偏移按"下载地址 − hex 自身基址"
  计算（解析 Intel HEX 数据记录取最低装载地址）——hex 已链接在物理基址时偏移
  归 0，不再被二次平移抛出 bank；bin 固件与基址为 0 的 hex 行为不变
- **配置变更后当前上下文参数滞后**：修改宏/包含路径（Apply、同步页批量写入）
  后，当前工程的 context 类条目在 `_active.json` 里沿用旧值直到手动切换工程。
  现在配置重算完成后自动把当前上下文工程的再生数据库刷入 `_active.json`
  （switchContext 内容门控：无变化零写入、不重启 IntelliSense）；工程被移除时
  自动清除上下文
- **非 0 ORIGIN 组合的 bank 窗口加固**：下载地址低于 hex 自身基址时（如受芯片
  别名机制启发把模板 Address 写 0 而 ld 用 0x08000000），`wlink_set_address`
  自动上移到镜像基址、偏移归 0——下载地址在 WCH 驱动里纯属 OpenOCD 查表簿记
  （物理落点 = chipiaddr + R − hexBase，与它无关），移窗后四种组合全通
- **中文路径工程编译失败**（日志特征：所有 `-I` 头文件报
  `No such file or directory`，同一工程在英文路径机器正常）：makefile 产物
  此前以 UTF-8 写盘，而 make/gcc 经系统 ANSI 码页（中文 Windows = GBK）读取，
  路径含中文时命令行字节变乱码。现 makefile 与 `mrs2_flash.cfg` 按**系统 ANSI
  码页写盘，完整对齐 MRS2 的 `getSystemANSIEncoding` 条件分支**：
  ACP 936（中文）→ GBK；其它码页（含 UTF-8 Beta 65001、西文 1252）→ UTF-8；
  非 Windows → UTF-8；检测失败回退 GBK（同 MRS2 兜底）。检测经注册表
  `HKLM\...\Nls\CodePage\ACP`（MRS2 用原生 DLL 调 GetACP，此处无原生依赖）。
  ASCII 内容字节不变（金标比对基线不变）。实验证据：同一份中文路径 makefile，
  UTF-8 编译失败 / GBK 编译成功（真 make + GCC8）。引入首个运行时依赖
  iconv-lite（esbuild 已打入 bundle）
- **金标比对一处未通过**（外部审查发现）：EVT 工程的 include 列表可含
  磁盘上不存在的目录条目，MRS 金标生成器会丢弃该条目
  （8 条 -I 只输出 7 条），MRVC 此前全量输出导致逐字节比对失败。现 include
  类路径（C/C++/ASM 的 include.paths）对解析成功但磁盘不存在的目录按 MRS
  行为丢弃；金标恢复逐字节一致（18 identical，比基线多 5 个文件）
- **2.1.0 模板对齐**（外部审查发现）：CDT 不同代次的 subdir.mk
  变量块顺序不同——MRS 1.9.2 金标为 SRCS → OBJS → DEPS 分组，MRS 2.1.0
  金标为每个 SRCS 后紧跟 DEPS。makefile 生成器新增 `blocksFirst` 模式，
  golden-check 按金标 header 的 MRS Version 选择（1.x=分组式 / 2.x=交错式）。
  同轮按金标逐行比对将 2.1.0 代次的头部布局（header 后无空行、`RM :=` 前
  单空行）、`all:` → `main-build` 递归目标、配方单 `@` 前缀、
  `-fmax-errors=20` 位置、SECONDARY 块行尾一并对齐——2.1.0 金标剩余差异
  为 2.x 模板的行级细节（配方尾行、`size` 前缀、`objects.mk` 空行、
  `sources.mk` 声明顺序）与两处命令内空格，选项序列本身已一致。
  工具修复：golden-check 工具链前缀改为从金标文本推断（消除固定前缀假象）、
  `--loose` 计数改互斥三计数；mass-test 零工程时 `SKIPPED` + exit 2
- **删除 obj 后 MRVC 树不刷新**：obj 节点此前无论目录是否存在都无条件渲染，
  删除（MRVC 右键删除或批量命令）后即使重扫仍显示。现在：obj 节点仅在目录
  存在时渲染；溢出菜单 Delete Output Files / Delete Output Directories 批量
  完成后显式刷新树（输出目录不在任何文件监听覆盖内）；单工程 Clean 任务
  （mrvc-clean）结束补入树刷新名单；每个工程新增**输出目录监听**
  （`{obj,obj/**}`，与源码变更同用 400ms 防抖）——在 VSCode 资源管理器或系统
  里直接删除/新建 obj 及其内容也会自动刷新，陈旧节点点击报"找不到文件"的
  场景消除（编译期间的文件风暴折叠为一次刷新）

### 变更

- **浏览兜底**：MRVC 配置补 `includePath`（`${workspaceFolder}/**` 递归通配 +
  全部工程引用的绝对 include 目录并集）——不在编译数据库里的文件（被排除、
  未挂接工程）降级浏览时头文件可解析、符号可跳转（cpptools 的降级提示无法
  关闭，但不再裸奔；`C_Cpp.mergeConfigurations` 保持默认 false 不混入精确条目）
- **下载地址来源链**：设置 → 工程 `.template` 的 Address →
  **按源文件名芯片前缀推导**（EVT 树不带 .template；规则取自 MRS2 SDK 各系列
  flash.json：CH5xx 无线家族 = 0x00000000，其余 ch32*/CH564/CH64x = 0x08000000）→
  兜底 0x00000000
- **IntelliSense 分类重做（引用计数模型）**：`_shared.json` 改为收纳**仅被一个
  工程编译的文件**（参数确定，任何上下文都能正确解析）；被多个工程引用、参数
  可能不同的文件（共享 SRC/HAL/LIB 树）归入各工程私有库（本工程条目 + canonical
  回退补齐整个 context 类），随工程切换进入 `_active.json`。任何时刻
  `_shared ∪ _active` 覆盖全部源文件——切换上下文不会出现
  "在 compile_commands.json 中找不到"。compileCommands 保持两项
  `[_shared.json, _active.json]`

## V0.1.3（2026-09-27）

相对 V0.1.2。核心新增：静态分析配置注入、批量设置同步页面、MRS Tools 工具集；
定版审查修复 1 高 + 4 中问题（含一个 0.1.2 就存在的 Windows 烧录路径致命 bug）。

### 新增

- **IntelliSense 配置注入 + 按工程切换上下文**（修复"c 文件解析报错"）：
  为每个工程生成独立的**私有**编译数据库
  `.vscode/mrvc/cc/<工程名>-<路径哈希>.json`（工程根下每个源文件一条真实编译命令：工程自己的
  -D 宏、解析为绝对路径的 -I/-isystem/-include、-std；编译器为工具链 gcc 绝对路径；
  工程名重复用路径哈希消歧）；全部工程链接的共享文件（SRC 树）归并为
  `.vscode/mrvc/cc/_shared.json`（define/include 并集，头文件守卫保证安全）。
  `c_cpp_properties.json` 的 `MRVC` configuration 以 **compileCommands 数组**同时指向
  `_shared.json` 与 `_active.json`（cpptools ≥1.23.5 多数据库；不触碰用户其他配置；
  JSONC 解析失败时绝不覆写）。**在工程树中点选工程时，该工程的私有库自动复制为
  `_active.json`**——cpptools 检测文件变化重新解析，c 文件的宏/头文件上下文切换为
  选中工程的。触发：工程发现完成后 / 配置变更后（1s 防抖）/ 构建结束后 /
  手动命令 **Update IntelliSense Configuration**；全部写入经内容哈希门控——
  纯源文件保存不重写、不重启 IntelliSense 索引
- **Sync Setting Across Projects 页面**（`…` 菜单）：Properties 同款两级导航树，
  123 个可同步编译开关（bool/enum）逐行带同步选择框（默认不勾）与值控件（值取自
  活动工程）；勾选后 Apply 批量写入全部工程（C++ 选项自动跳过 C 工程并计数、可取消、
  输出频道逐工程 [OK/FAIL] 汇总）；enum 未设置项种子为 default（与属性页一致）
- **MRS Tools 工具集**（`…` 菜单 → Tools 组，对齐 MRS2 Tools 菜单）：一键拉起
  WCH-LinkUtility / WCH In-System Programmer (WchIspStudio) / WCH Touchkey Calibrate
  Tool / WCHGUIDesigner / HexBin Studio / Serial Port Debug Tool (COMTransmit)——
  路径复刻 MRS2 的组件/固定两层布局，分离进程启动
- **宏定义冲突检测**：属性页三处 Preprocessor（C/C++/Assembler）的 -D 宏在 Apply 时
  跨页比对，同名不同值弹出模态警告（列出冲突双方页面与值），Apply anyway / Go back
- **F8 下载快捷键**（与 MRS 一致；会覆盖 VSCode 默认的 Go to Next Problem，
  仅在有活动工程时生效）
- 行内按钮顺序调整为 **Download（蓝色箭头，MRS2 同色）→ Build → Rebuild**

### 修复（定版审查）

- **[P1] Windows 烧录路径**：OpenOCD cfg 的 `program` 路径正斜杠化——Jim Tcl 在双引号
  内吞反斜杠，`E:\x\y.hex` 会变成 `E:xy.hex`（0.1.2 起即存在，Windows 烧录实际从未
  通过此路径成功过）；空格保护（引号）保留。测试补反斜杠 fixture 锁定
- **[高] c_cpp_properties.json 数据保护**：按 JSONC 解析（剥注释/尾逗号/BOM），
  仍失败时完全不触碰用户文件（原实现会以仅含 MRVC 条目的内容整体覆写）
- **[中] Sync 批量循环让出事件循环**：取消按钮真正可响应、进度条重绘、扩展宿主
  不再阻塞；取消后文案如实显示 Cancelled；C++ 跳过逐工程计数并体现在 [OK] 行
- **[中] enum 种子值**：未设置的枚举选项种子为 default 而非首选项（同步不再把
  "未设置"写成显式值）
- **[中] IntelliSense 空工程早退**：未解析出任何工程时不写 .vscode（避免污染泛
  Eclipse 工作区）；cStandard 仅输出 cpptools 合法值（ansi/iso9899 回退 gnu11）
- **[中] IntelliSense 汇编参数组**：`-x assembler-with-cpp` 死三元修正——
  usepreprocessor=false 的工程 IntelliSense 与 makefile 一致使用 `-x assembler`
- 清理：mrs2.nop 死注册移除；Sync 输出频道复用（不再每次 Apply 泄漏同名频道）

### 已知限制（记录在案）

- 共享 SRC 文件的 IntelliSense 上下文跟随**工程树点选**或**正在编辑的文件所属工程**
  （MRS2 同款归属模型：文件位于工程根或其链接文件夹内即归属）
- 宏冲突检测不剥离 `-D` 前缀/引号形式（该输入本身会破坏构建）
- F8 覆盖 VSCode 默认 Go to Next Problem（有活动工程时）

### 测试

- 新增 `tools/intellisense-test.js`（18 断言：条目/宏/路径/哈希门控/用户配置保留/
  配置变更再生）、`tools/mrstools-test.js`（8 断言：六工具真实路径/缺失降级）、
  webview-test 扩至 28 断言（Sync 页面渲染/注入探针/双工程批量写回/宏冲突边界）、
  flash-test 扩至 29（反斜杠 fixture）
- 12 套件全绿；mass-test 972 工程无回归；真实工具链编译验证（两个芯片家族、含双核工程）通过

## V0.1.2（2026-09-26）

相对 V0.1.1 的全部变更。核心改进：新增下载/烧录能力、属性页对齐 MRS2、全代码审查修复（11 个 P1、35 个 P2）、
972 个真实工程回归验证与三个芯片族真实工具链编译通过。

### 新增

- **Download Settings 页**（属性页 → Download → Download Settings，镜像 MRS2 布局）：
  - Operations 区：读保护状态查询 / 使能 / 解除、调试保护、Linked MCU Type 查询、
    Erase Code Flash（By Pin NRST / By Power off）、MCU Memory Assign（Query/Apply，A-F 组容量选项自动填充）、
    Operation Record 操作日志
  - Download Parameters 区：MCU Type、Memory Type、Program Address、Debug Interface Mode、
    CLK Speed、Target File（文件选择）、Main Operations 八个勾选项——全部写回 `.template`，MRS2 可无损打开
  - 硬件操作通过系统自带 32 位 PowerShell（SysWOW64）P/Invoke 调用 MRS2 的 McuCompilerDll.dll，
    零新增依赖；芯片 ID 与能力开关自动来自芯片库
  - 绑定 **F8** 快捷键（与 MRS 一致）
- **Chip / Target 页**：MRS2 同款"Target MCU Type"芯片选择器——系列树（按 RISC-V/ARM 分组）→
  型号列表 → 信息区，数据实时扫描 MRS2 的 SDK 组件目录（40+ 系列），选中后自动填充
  Series / MCU / Mcu Type / Address 并写入 `.template`；SDK 缺失时回退文本编辑
- **Build Steps 页**：Pre-build / Post-build 的 Command 与 Description
  （CDT 属性名 `prebuildStep`/`preannouncebuildStep` 等与 MRS2 完全一致），命令进入生成的 makefile
- **Build Artifact 页**：Artifact Type（Executable / Static Library，makefile 同步切换链接/归档规则）、
  Artifact name（按 MRS 变量形式显示 `${ProjName}`）、Artifact extension、Output prefix（产物名前缀生效）
- **Switch Project Type (C/C++)** 工程右键命令：切换 CDT cxx nature——C++ 属性页显隐、
  `.cpp` 扫描与 makefile 生成联动（与 MRS2 的判定键完全一致）
- **Workspace Files 树节点**：工程同级目录的散落源文件（`.c/.h/...`）列出并可编辑，随文件系统自动刷新
- **工程根级文件显示**：`11.c` 这类根级源文件出现在工程节点中（管理文件 `.wvproj/.template/.launch` 保持隐藏）
- **属性页 Includes 页表格编辑器**：Include paths / system paths / files 三组均为
  Add / Edit / Delete 表格；Add 弹出 Project（工程内复选框树，任意深度懒加载，链接目录与 obj 外
  一切可选，排除输出目录）/ Local Folder 双模式浏览，工程内路径自动写成 `${project}/…` 短宏
- **属性页字符串选项大文本框**：Other flags 等单行输入升级为可拖拽调整的多行编辑框（Apply 时折叠换行）

### 改进

- **属性页结构对齐 MRS2**：Target Processor / Optimization / Warnings / Debugging 为顶层页；
  Assembler 补 Warnings 子页与 `-nostdinc`/`-E` 开关；Create Flash Image / Listing / Print Size 拆为独立页；
  C++ Compiler / C++ Linker 重组为分组子页并补 `-nostdinc++`、C++ 特有警告等选项；仅 C++ 工程（cxx nature）
  显示 C++ 页
- **树**：每类节点（工程/文件/文件夹/链接目录/输出目录/产物文件/解决方案）右键菜单独立声明，
  顺序按工程操作 → 文件操作 → Add Linked Folder → Properties 重排；工程行内按钮为 Build / Rebuild / Download
- **自动刷新**：工作区级 + 每工程源文件 watcher（400ms 防抖）——新建/删除/改名源文件即时反映到树，
  无需手动刷新；Build All / Clean All / Download 结束同样刷新
- **芯片数据库**（`chipdb`）：运行时扫描 MRS2 SDK 目录得到 40+ 系列的型号表、下载地址、
  WCH-Link chipID 与能力开关，MRS2 更新 SDK 后自动同步
- 菜单 ID 与设置键沿用 `mrs2.*` / `mrvc.*`；task definitions 补全 `mrvc-flash` / `mrvc-clean-all`

### 修复

- **MRS2 兼容性（P1）**：
  - Build Artifact / configName 等属性的读写宿主元素修正（真实文件在内层 `<configuration>`，此前读写外层包装）
  - Pre/Post-build 描述属性名改为 CDT 真实的 `preannouncebuildStep` / `postannouncebuildStep`
  - outputPrefix 读写移至 C/C++ Linker `<tool>` 元素（MRS2 的真实位置）
  - 切换 Artifact Type 时同步 `buildArtefactType` 独立属性（MRS2 读取优先）
  - 新建 `<sourceEntries>` 挂到正确父元素（内层 configuration）
  - 修复打包残留链接时把 PARENT URI 写进 `<location>`（现转换为 `<locationURI>`，MRS2 不再显示坏链）
- **稳定性（P1）**：
  - 工程重复发现时复用实例，`active` 工程不再被孤儿化（烧录/属性页读到陈旧数据）
  - 批量构建中任务启动失败不再挂死进度条与互斥锁
- **其他（P2 摘要）**：
  - 烧录 `program` 路径加 Tcl 引号（含空格工程名不再失败）
  - XML 序列化无损化：文档级空白/CRLF 缩进/新建节点格式/闭合标签容错/CDATA/十六进制实体；
    `.template` 重写保留注释与空行
  - makefile：根目录源文件时 subdir.mk 不再重复 include；clean 目标对 C++ 工程包含全部依赖变量
    （C 工程保持金标逐字节一致）；configName 路径逃逸净化
  - 属性页 webview：内联 JSON 全部转义 + CSP（防工程名注入）；路径浏览加工程根包含校验
  - 并发任务按 execution 身份匹配退出码（批量构建/烧录不再互相错配）；烧录监听器失败路径释放
  - Exclude 状态查询与扫描器大小写折叠一致化；裸 token 排除装饰覆盖链接目录深层
  - 自粘贴守卫大小写折叠；重命名校验空格；reveal 产物不存在时定位目录；跨盘链接生成 `file:/` URI；
    toolchain 的 win32 目录直配修复；`repairLinkedResources` 不再丢子路径
  - WCH-Link 桥脚本加 UTF-8 BOM（中文安装路径）、整片擦除超时放宽至 120s、ok 语义纯净化

### 定版前第二轮复审修复（同日）

- **XML 序列化 P1 回归修复**：上一轮 #doc 空白修复引入"声明前多一个换行"（prolog 违例，MRS2 可能拒开）——
  根因是 flushWs 紧凑数组与序列化索引失配，改为无条件压栈对齐（`ws[i]` 严格等于 children[i] 前导空白）；
  补记文件尾换行。**1946 个真实 XML 文件往返复测：1773 个逐字节一致**，余 173 个为空元素折叠/属性规整
  （0.1.1 已存在的语义等价形态）
- 属性值换行回写为 `&#xD;/&#xA;/&#x9;` 实体（重写 .launch 不再破坏 GDB 多行命令）
- `.launch` MAPPED_RESOURCE_PATHS 兼容 bare 形态（真实文件无前导 `/`，上一轮修复实际不生效）
- macros 跨盘 `file:/` URI 分支从死分支转为可达，resolveLocationUri 补 file:/ 逆解析
- 属性页目录树节点名/路径 HTML 转义（nodeHtml）；粘贴守卫前缀比较折叠大小写
- 新增 `tools/webview-test.js`：stub vscode 真实渲染属性页，对浏览器实际收到的全部脚本块做语法与注入校验
- **构建顺序陷阱修复**：确认 `npx tsc` 会以 10KB 模块产物覆盖 esbuild 的 235KB bundle——
  正确顺序为 tsc 在前 esbuild 在后（README 已警示）

### 测试与工具

- `tools/mass-test.mjs`：TEST 全树 972 工程（五棵 EVT）批量回归——解析/扫描/排除/芯片库/
  makefile 双次生成字节稳定性/.template 地址与系列默认值核对
- `tools/wlink-test.mjs`：PowerShell 桥脚本生成、load.wcfg 解析、真实 DLL 存在性、降级路径
- `tools/flash-test.mjs`：cfg 内容/地址覆盖/verify-reset 组合/非法地址/真实模板形态
- `tools/print-menus.mjs`：按节点类型打印右键菜单排序（开发辅助）
- 既有测试全部更新并通过；真实工具链编译验证覆盖多个芯片家族（含双核工程）
