# MRVC MCP 服务器（`mrvc-mcp`，V0.4.2 三十一个工具）

当 AI 客户端通过 stdio 挂载了 `mrvc-mcp`（由 MRVC 扩展导出的独立 MCP 服务器，零 `vscode` 依赖）时，**优先使用 `mrvc_*` MCP 工具**完成工程发现、读写、构建、分析、导出与硬件烧录控制——无需手改 `.cproject`/`.project` XML 或手拼命令行。

## 导出目录结构与客户端配置

在 VS Code 的 MRVC `Project Explorer` 标题栏 `…` 菜单执行 **Export AI MCP Server（导出 AI MCP 服务器）** 后，会在目标目录下生成：

```
<导出位置>/mrvc-mcp/
├── mcp-server.js          # 独立 stdio JSON-RPC MCP 服务器（31 工具）
├── package.json           # 导出标记（name=mrvc-mcp-server、version、mrvc.installPaths、mrsVersion）
├── README.md              # 客户端配置说明与环境变量指南
├── mrvc-skills/           # 随导出的同名 Skill 包（可直接复制/链接到 AI 客户端 skills 目录）
└── node_modules/koffi/    # 仅 Linux/macOS 携带：POSIX 硬件桥 FFI 运行时（Windows 走 P/Invoke，不携带）
```

MCP 客户端（Claude Code / ZCode / OpenCode / Cursor 等）标准配置：

```json
{
  "command": "node",
  "args": ["<导出位置>/mrvc-mcp/mcp-server.js"]
}
```

## 环境变量与 MRS 安装解析优先级

1. 每次工具调用显式传入 `mrsInstallPath` 参数（正/反斜杠、尾分隔符、`\.` 与资源层子路径均自动规范化识别；不合法即报错，不静默回退）；
2. 环境变量 `MRVC_MRS_INSTALL_PATH`（同上规范化规则；不合法同样报错）；
3. 本机惯例安装位置（Windows `C:\MounRiver\MounRiver_Studio2` / `Studio3`、Linux `/usr/share/MRS3/MRS-linux-x64`、macOS `/Applications/MounRiver Studio 3.app`）；
4. 导出目录 `package.json` 的 `mrvc.installPaths` + `mrvc.mrsVersion` 代次偏好（headless 进程读不到 VS Code 设置，由导出命令自动刻入）。

其余可选环境变量：
- `MRVC_MCP_DEFAULT_ROOT`：`mrvc_discover_projects` 默认扫描根目录（缺省为服务器工作目录）。
- `MRVC_MCP_BUILD_TIMEOUT_SEC`：单次 `make` 构建超时秒数（默认 `600`）。
- `MRVC_LINK_LOCK_PATH`：覆盖跨进程 WCH-Link 咨询锁文件路径（缺省为 `~/.mrvc/link-op.lock`，多 WCH-Link 模式下按 `deviceId` 派生 `~/.mrvc/link-op-<hash>.lock` 并与全局锁双向互斥，与 VS Code 扩展下载/批量下载/掉电复位/属性页硬件操作/WCH-LinkUtility 及 MCP 的 5 个硬件工具共享互斥；构建/清理/重构类 MCP 工具走进程内串行互斥，并按目标工程 `projectRoot` 只读探测跨进程链路锁以避开针对同一工程进行中的烧录/复位，不影响无关工程，WCH-LinkUtility 会话豁免）。
- 导出目录下的 `package.json` 会记录 `mrvc.skillFiles`，重新导出在目标真实路径的 `.mrvc-export.lock`（30 分钟租期并显式续租）下按 `payload → prune → marker → README` 顺序执行，并在锁内复核 foreign/降级确认；单次删除失败会保留旧标记供下次重试，升级自无记录旧导出时保守保留原有文件并提示手动检查。

## 三十一个工具清单（按工作流分组）

### 1. 工程发现与只读检查（12 个，严格零写入）

| 工具 | 用途 |
|---|---|
| `mrvc_discover_projects` | 递归发现合法工程（必须同时具备 `*.wvproj` + `.project` + `.cproject`，跟随 junction/符号链接并防环），返回摘要 |
| `mrvc_get_install_info` | 解析当前生效 MRS 安装（MRS2/MRS3/纯工具链），返回精确 `version`（MRS 3.2.0+ 来自 `update/version.txt`）、`layout`（`classic` / `mrs3.2`）、`ideRoot`/`resourcesDir`/`appResourcesDir`（拆分布局时）、`toolchains`（仅列 RISC-V 且磁盘存在编译器的可用工具链，含 `status < 0` 但文件齐全者；`status < 0` 且无编译器者两列表均不列；ARM 工具链不在该清单内）、`missingToolchains`（仅在存在时单列状态正常但磁盘缺失编译器文件的组件）、make 与 OpenOCD 路径 |
| `mrvc_list_project_templates` | 列出 MRS 安装自带的新建工程模板（SDK 模板树，按系列 → RTOS → 芯片分组）；`series`/`rtos` 按名称匹配（Windows 不区分大小写）、`chip` 不区分大小写子串过滤，未命中回列可用项；严格只读 |
| `mrvc_get_project_config` | 读取活动配置、全部配置名、C/C++ 模式、工具链、产物名、链接目录与真实 `-I/-D` 编译示例行（并提示悬空 sourceEntry） |
| `mrvc_audit_project` | 只读体检全部 `<cconfiguration>`（无 value 的枚举选项、非法 `.template` Address、`rvGcc` 形态、XML 结构、`.cproject` 解析失败归入可修复 `project-xml`、`.project`/`.cproject` 同名及陈旧链接）；`ok` 仅按可修复项计数判定，report-only 单列 |
| `mrvc_check_preprocessor` | 检查活动配置 C / C++ / Assembler 三份 `-D` 列表的同名异值分歧（只读报告） |
| `mrvc_list_linked_folders` | 列出所有链接文件夹（名称、`locationURI`、解析后路径、磁盘存在性），不做自动修复 |
| `mrvc_get_build_log` | 读取最近一次扩展构建记录（`buildContentRecord.txt` 位置，无记录时结构化返回） |
| `mrvc_stack_usage` | 解析活动配置输出目录下的 `.su` 文件，统计函数自用栈总量、动态帧函数及 Top N |
| `mrvc_call_analysis` | 解析 `-fdump-rtl-expand` 转储（兼容 `.cpp/.cc/.Cxx` 等全部后缀变体），跨 TU 去重并按函数头还原 C++ 成员函数/转换运算符限定名，输出 `caller → callee` 调用边表 |
| `mrvc_check_wchlink_firmware` | 只读探测已连接 WCH-Link 固件版本与期望版本（`wchlink.wcfg`），`upgrade-needed` 时附 WCH-LinkUtility 升级指引；可选 `deviceId`/`multiDevice`/`root` 支持多设备路由（需完整 MRS IDE 安装）；Windows 下（含默认单探针 `slot 0`）执行 CH375 实时槽位校验防热插拔漂移 |
| `mrvc_list_wchlinks` | 只读列出已连接 WCH-Link：`count`/`devices` 为可用 RV 模式（`1a86:8010`）探针的 `deviceId`（稳定 `sn:<SERIAL>` / `loc:<LOCATION>`，无稳定标识时回退临时不可持久化的 `idx:<n>`）、下标、配对串口与可选工程绑定（`.vscode/mrvc/wchlink-target.json`），`dapCount`/`dapDevices`/`hint` 独立报告处于 DAP 模式（`1a86:8012`；恰好 1 台非 CH549 探针且 `CommunicationLib` 可用时可在扩展 **Select WCH-Link Debugger** / 下载提示中一键原生切回 RV 模式，≥ 2 台请先断开其他 DAP 探针或使用 MounRiver Studio，CH549 需在 MounRiver Studio 刷写固件）的探针；需完整 MounRiver Studio IDE 安装（纯工具链拒绝枚举并返回 `ok: false, multiLinkSupported: false, reason: "requires-ide", count: 0, devices: []`） |

### 2. 受保护的工程写工具（9 个，均走备份+重解析回滚壳）

| 工具 | 用途与关键约束 |
|---|---|
| `mrvc_repair_project` | 按配置名定位修复缺 value 的枚举选项、清零异常 Address；传 `includeStaleLinks: true` 时可把附近能定位的陈旧链接改写为 `PARENT-N-PROJECT_LOC`（找不到则原样回列，不臆造） |
| `mrvc_set_config_option` | 按 `field`（共 18 类）与 `configIndex` 修改配置；`language` 默认 `"both"`（C/C++ 成对写），可选 `"c"`/`"cpp"`/`"asm"`。18 个字段：`includePaths`、`defines`、`optimizationLevel`、`linkerScript`、`warningsAll`、`warningsExtra`、`gcSections`、`functionSections`、`dataSections`、`lto`、`debugInfoLevel`（支持 `default`/`none`/`minimal`/`max`）、`cDialect` / `cppDialect`（禁止传 `"default"`）、`userObjects`、`linkedLibs`、`libSearchPaths`、`artifactName`、`outputPrefix`（`artifactName` 允许精确 `${ProjName}`，其余构建身份只接受纯段名，拒绝路径分隔符、空白、shell 元字符及 `# % : =`；list 字段拒绝 make 函数调用 `$(shell ...)` 等与 `-D`/`-U` 注入字符） |
| `mrvc_manage_configurations` | `action` 支持 `list`（严格只读，不探测硬件锁）、`add`（按 `copyFrom`/`copyFromIndex` 深拷贝，`copyFrom` 不存在报错并返回实际 `copiedFrom`）、`rename`（仅大小写改名放行，活动配置同步更新 `.template Target Path`）、`delete`（拒绝删活动配置，至少保留一个）、`setActive`（重排 `.cproject` 至索引 0 并按新活动配置更新 `.template Target Path`）；全部读写入口不触发 `.project` 自动修复，支持 `index` 消歧同名配置；写操作同步探测目标工程跨进程硬件锁 |
| `mrvc_set_build_exclusion` | 对应 IDE 的 Exclude/Include From Build（`action`: `exclude`/`include`/`check`），按逻辑路径写入活动配置 `sourceEntries`；根目录单文件 Include 仅删 token 不建非法 entry，顶层命名文件夹 Exclude→Include 经 `.vscode/mrvc/excluded-entries.json` 恢复原 excluding |
| `mrvc_rename_project` | 同步改名 `.project` 显示名、`<新名>.wvproj` 标记、全部 `*.launch` 属性与 `<原工程名>.launch` 文件名、`.template Target Path`（目标 `.launch` 已存在则原子拒绝；名称统一拒绝 `& ; = $` 反引号单引号等非法字符） |
| `mrvc_switch_project_type` | C ↔ C++ 转换：`toCpp` 时先处理全部 `<cconfiguration>`（镜像 `c.*` 选项 + 补 `<inputType>`）最后再翻 `.project ccnature`，任一配置失败自动独立回滚；切回 C 移除新增 `<inputType>` |
| `mrvc_add_linked_folder` | 新增外部链接文件夹（必须传绝对且存在的目录），以 `PARENT-N-PROJECT_LOC` 宏写 `.project` 并遍历全部配置同步写入 C/Asm（C++ 工程含 C++）include、根扫描 token 与命名 `sourceEntry` |
| `mrvc_change_linked_folder_target` | 改写已有链接的 `locationURI` 为 `PARENT-N-PROJECT_LOC`（不改链接名）；禁止自环、祖先目录与工程根；目标可暂不存在但响应附 warning |
| `mrvc_remove_linked_folder` | 按链接名删除 `.project` 链接并遍历全部配置同步清理 `.cproject` 引用（C/C++/Asm include、命名 `sourceEntry`、根排除标记） |

### 3. 新建工程（1 个，只新建目录、不走备份壳）

| 工具 | 用途与关键约束 |
|---|---|
| `mrvc_create_project` | 按 `series`/`rtos`/`chip` 选模板（拼写以 `mrvc_list_project_templates` 为准，Windows 上不区分大小写），在 `parentDir`（须为绝对路径）下新建 `<name>` 工程目录；`artifactType=lib` 建静态库工程。只新建目录、从不覆盖已有目录；名称非法、模板未知、参数不全时不动磁盘，解压失败时清理半成品目录；走进程内串行互斥（不探测链路锁）。解压阶段同步执行（数秒），期间不响应取消通知；返回 `projectRoot`，可直接 `mrvc_build` |

### 4. 构建、单文件编译、清理与导出（5 个）

| 工具 | 用途与关键约束 |
|---|---|
| `mrvc_build` | 支持 `target`: `build`/`rebuild`/`clean`，`configs`: `active`/`all`，`analysis: true`（注入 `-fstack-usage` 与 `-fdump-rtl-expand`），`timeoutSec`。`build`/`rebuild` 前执行**陈旧链接门禁**、**缺失工具链预检**（若 `.cproject` 显式请求的 `rvGcc`/`command.prefix` 工具链未落盘，在清理与生成 makefile 前直接拒绝并返回 `reason: "toolchain-not-installed"`、`requestedToolchain`、`availableToolchains`、`config`；MRS 内新装工具链后免重启即时放行；`clean` 豁免）与链路锁只读探测；支持 `notifications/cancelled` 取消并清理子进程树；`clean` 不扫源、未构建工程确定性空跑；可执行工程构建成功时附带结构化 `memoryUsage`（FLASH/RAM 占用字节、占比及相对上次构建的 `flashDelta`/`ramDelta`）与 `memorySummary` 文本；输出仅随响应返回，**不写扩展构建记录** |
| `mrvc_compile_file` | 生成 makefile 后按磁盘逐段规范化逻辑路径大小写（链接段用链接键名），直接无 shell `spawn` make 单个 `<logicDir>/<base>.o` 目标（传未加引号的原始 `objTarget`，不翻倍 `%`）；自动拒绝非编译后缀、输出目录内路径、已排除文件、纯 C 工程里的 C++ 文件、陈旧链接工程与缺失指定工具链（`reason: "toolchain-not-installed"`，同 `mrvc_build`） |
| `mrvc_delete_output` | 删除输出目录（`scope`: `active`/`all`，`keepImages: true/false`）。基于构建模型 + `.vscode/mrvc/output-history.json`（SHA-256 核验；MRVC 自身辅助文件 `*.expand` 与旧电源日志纳入归属），保留 `USER_OBJS` / 外部修改产物并在 `survivors` 回列；`scope:"active"` 会按真实物理路径（fail-closed）合并同一输出目录下所有配置的镜像保留名单与归属 target |
| `mrvc_export_cmake` | 生成 `CMakeLists.txt`（已存在时需传 `overwrite: true`）；C++ 工程使用 C++ 链接选项，纳入 `USER_OBJS` 与 WCH 辅助库，`-T`/`-L`/`-Wl,-Map` 映射进导出树相对路径，跨盘链接导出为 `Shared/...`，全部写入值拒绝反引号 |
| `mrvc_generate_intellisense_db` | 生成 `.vscode/compile_commands.json`（包含已排除文件以便编辑器跳转，每条编译记录一行紧凑 JSON 格式）；先经 `resolveContainedMetaDir` / `assertContainedMetaFile` 校验 `.vscode` 非符号链接/junction 且路径受限于工程根内，再原子 `.tmp` + `rename` 写盘 |

### 5. 硬件操作与强安全门禁（4 个）

| 工具 | 门禁条件 |
|---|---|
| `mrvc_flash` | 必须存在本机由扩展**手动下载成功**后写入的 `.vscode/mrvc/flash-verified.json`，且 `.template` SHA-256 与整套 FlashPlan 指纹（固件路径/地址/verify/reset/eraseAll/banks/board cfg 路径与内容哈希/openocd 路径/powerOn 轨/多设备模式下的稳定 `deviceId`）**逐字段一致**（烧录脚本哈希对转小写后的脚本内容计算、Windows 上路径比较不区分大小写——工程 `root` 用另一种盘符/目录大小写拼写不算偏离；脚本含大写或扩展/导出 MCP 副本版本不一致时需在扩展里重新手动下载一次并重新导出 MCP 副本；允许重新编译同路径固件，改动参数未重新手动下载即拒绝，回列期望指纹并点名不一致的字段）。没有有效凭据（缺失、失效、旧格式或参数不一致）时返回 `needsUserConfirmation`（附 `unverified` 原因与本次参数摘要，含多设备 `deviceId` 提示）：**先问用户**选「在扩展里手动下载一次生成凭据」还是「强制烧录」；只有用户明确选择强制后才带 `force: true` 重调——强制烧录成功即写入凭据（若存在已有 `deviceId` 绑定凭据，多设备异探针或 legacy 强制烧录会保留原凭据并在 `note` 说明），失败不写；凭据有效且一致时 `force` 无效果；`.template` 过期（`stale`）后强制重试仍保留同机有效凭据的 `linkMode`/`deviceId` 路由信息。可选 `deviceId`（支持 `sn:`/`loc:` 与 `1a86:8010:<SERIAL>`，DAP 模式探针需先切换为 RV 模式）与 `multiDevice` 启用多 WCH-Link 路由（需完整 MRS IDE 安装，按 `deviceId` 持独立锁并支持跨设备并发；拒绝同时传 `deviceId` 与 `multiDevice: false`，两者传错类型（非字符串 / 非布尔）返回 `reason: "invalid-args"`；纯工具链无显式多设备参数或凭据 `linkMode: "legacy"` 时回退单设备模式，`linkMode: "multi"` 无 `deviceId` 凭据走枚举路由；传入 `multiDevice: false` 可显式强制单设备模式；存在活跃 RV 探针时解析错误不输出 DAP 提示，传统单设备调用失败且无可用 RV 探针时尽力补报 DAP 模式提示） |
| `mrvc_flash_all_wchlinks` | 依次将工程固件批量烧录到当前**全部已连接的 RV 模式（`1a86:8010`）WCH-Link**（自动跳过 DAP 模式 `1a86:8012` 探针，结束后在响应中返回 `dapSkipped`/`dapDevices` 与跳过提示；需完整 MounRiver Studio IDE 安装，纯工具链拒绝并返回 `reason: "requires-ide"`）。沿用 `mrvc_flash` 的 `flash-verified.json` 凭据门禁与 `force: true` 用户确认流程，但指纹比对时**豁免 `deviceId`**（因批量烧录本身面向所有在线 RV 设备）。执行期间为每台设备独立获取/释放按 `deviceId` 隔离的锁，单台失败或锁忙记录错误后**继续烧录下一台**，仅在客户端取消（`notifications/cancelled`）时将正在烧录而被中断的设备记为 `cancelled`（`cancelledCount`），尚未开始的剩余设备记为 `skipped`；返回逐设备 `results[]` 与 `total/succeeded/failed/cancelledCount/skipped/dapSkipped/cancelled` 汇总，且**绝不改写**工程的 `wchlink-target.json` 绑定 |
| `mrvc_power_off_reset` | 使用独立凭据 `.vscode/mrvc/power-verified.json`（需先在扩展手动执行过 Power-Off Reset），严格校验电压（仅 `3v3`/`5v`）及延时/board cfg/openocd/多设备 `deviceId` 指纹；电源日志写至 `.vscode/mrvc/power/`；OFF 阶段失败或取消时尽力恢复 ON（客户端取消的响应带 `powerRestored`，说明目标是否已重新上电）；普通 WCH-Link 拒绝（仅 LinkE/DAPLink/LinkW）；可选 `deviceId`/`multiDevice` 路由（需完整 MRS IDE 安装，支持凭据 `linkMode: "legacy"` 回退与 `linkMode: "multi"` 枚举路由）；Windows 下（含默认单探针 `slot 0`）执行 `CH375GetDeviceName` 槽位校验，探针消失或校验失败返回 `reason: "wchlink-slot-mismatch"`，若探针从 `slot 0` 热插拔漂移至 `slot ≥ 1` 自动提升到原生 DLL 通道执行 |
| `mrvc_set_power_output` | 立即切换电源轨（off → 延时 → on，不做会话状态锁存）；严格校验电压（仅 `3v3`/`5v`），同样绑定 `power-verified.json` 与支持电源控制的 Link 型号门禁，OFF 失败/取消时尽力恢复 ON（取消响应带 `powerRestored`）；可选 `deviceId`/`multiDevice` 路由（需完整 MRS IDE 安装，支持凭据 `linkMode: "legacy"` 回退与 `linkMode: "multi"` 枚举路由）；Windows 下（含默认单探针 `slot 0`）执行同等的 CH375 槽位校验、`reason: "wchlink-slot-mismatch"` 拒绝与 `slot 0 → ≥ 1` 原生 DLL 提升 |

## 安全与并发契约要点

- **写保护壳（`withBackup`）**：所有 9 个写工具在修改前将触及的 `.cproject`/`.project`/`<name>.wvproj`/`.template`/`*.launch` 备份至 `.vscode/mrvc/mcp-backup/<stamp>/`（戳含毫秒与序号防同秒碰撞），写后重新解析 `.cproject`/`.template`，任何校验失败自动恢复原文件。新建工程的 `mrvc_create_project` 不走该壳——它只新建目录、从不修改既有工程。
- **`.gitignore` fail-closed**：所有 `.vscode/mrvc/` 元数据写盘（`flash-verified.json`、`power-verified.json`、`output-history.json`、`wchlink-target.json`）都通过跨进程锁先确认同目录 `.gitignore` 已包含对应忽略规则；若 `.gitignore` 为链接/目录或写入确认失败，则拒绝写盘并保证旧文件与临时文件不残留。
- **协议、互斥与取消清理**：仅对带 `id` 的 JSON-RPC 请求应答，`initialize` 固定应答受支持协议版本；构建与传统单设备硬件工具共用进程内串行互斥锁，多 WCH-Link 调用（含 `mrvc_flash_all_wchlinks`）绕过进程内单串行链、改由按 `deviceId` 隔离的跨进程锁实现不同设备并发；支持 `notifications/cancelled` 取消（通过 `AsyncLocalStorage` 传递取消信号并终止子进程树；Windows 超时与取消调用 `taskkill /PID /T /F` 清理整棵进程树，Linux/macOS 杀进程组）。
