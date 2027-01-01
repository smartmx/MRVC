---
name: mrvc-skills
description: MRS2/MRS3（MounRiver Studio 2/3）与 MRVC（VSCode 扩展 + mrvc-mcp 31 工具）工程操作技能：凡涉及 MRS2、MRS3、MRVC、mrvc-mcp、MounRiver Studio 2/3、.wvproj/.wvsln/.cproject/.template/.project/.launch、CH32/CH56x/CH57x/CH58x/CH59x、WCH-Link、EVT 例程、riscv-none-embed/riscv-wch-elf 工具链、OpenOCD 烧录、读保护、QingKe RISC-V 汇编、Eclipse CDT 单片机工程的发现/解析/配置/编译/烧录/排错，一律先读本 skill。
---

# MRS2/MRS3 与 MRVC 单片机工程操作（`mrvc-skills`）

WCH（南京沁恒）官方 IDE 为 MounRiver Studio 2/3（MRS2/MRS3），社区开源 VS Code 扩展为 **MRVC**（含独立的 `mrvc-mcp` stdio MCP 服务器），共同覆盖 CH32 / CH56x / CH57x / CH58x / CH59x 等 RISC-V 与 ARM 内核 MCU。
**MRS2 与 MRS3 ≤ 3.1.0 目录结构同构**（`classic` 布局：组件位于 `resources/app/resources/<平台层>/components/WCH/`，macOS 在 `.app/Contents/Resources/app/resources/darwin`）；**Windows MRS 3.2.0+** 升级为拆分目录（`mrs3.2` 布局：`<安装根>/IDE/` 存放 IDE 本体、`registry.json` 与 `others/Build_Tools/Make`，`<安装根>/MRSResources/components/WCH/` 扁平存放 `Toolchain`、`OpenOCD`、`SDK`、`CommunicationLib`、`Firmware_Link`、`LinkUtility` 等组件，不再嵌套 `Others/`）。工具链前缀、make、OpenOCD、芯片库与工程格式（Eclipse CDT `.project`/`.cproject` + `<工程名>.wvproj` + `.wvsln` + `.template`）全套通用。**本文档两代与两种布局通用**，差异在 `install-layout.md`、`build.md` 与 `flash-debug.md` 标注。

## 工作路径选择（MCP 优先，无 MCP 回退）

1. **已接入 `mrvc-mcp` 时（推荐）**：直接读取 `references/mrvc-mcp.md`，优先调用 `mrvc_*` 31 个 MCP 工具（自带备份回滚壳、CDT XML 校验、防误删输出历史、`PARENT-N` 链接管理与硬件指纹门禁），避免手工改 XML 或绕过门禁脚本。
2. **未接入 MCP 的纯 CLI / 文档环境**：以本 skill 的 `references/*.md` + `scripts/mrs2.py` 为准直接读取工程并调用本机安装目录里的原版 gcc / make / OpenOCD。
   `scripts/mrs2.py` 只做轻量辅助（安装定位、工程发现、配置摘要、芯片库查询、solution 解析、路径字符可构建性警告），**刻意不做编译/烧录执行器**：完整 CDT 构建与烧录引擎由 MounRiver IDE 与 MRVC（github.com/smartmx/MRVC）维护。

## 环境约定

- 支持 **Windows / Linux / macOS**。编译 / 烧录 / 工具定位都需要 MounRiver IDE 安装或纯工具链根
  （下称 `$MRS`）：
  - **Windows**：MRS2 或 MRS3 完整 IDE；
  - **Linux**：MRS3 IDE（.deb 实装 `/usr/share/MRS3/MRS-linux-x64`，或 tar.xz 解包目录）；
    也可用 MRS2 代纯工具链包（无 SDK、无自带 make，构建用系统 make）；
  - **macOS**：MRS3 IDE（`/Applications/MounRiver Studio 3.app`，arm64 专用）；也可用 MRS2 代
    纯工具链包（包内 GCC8/ARM 为 x86_64、GCC12/15 为 arm64，见 install-layout.md「架构门禁」）。
- **路径来源按优先级**：`--mrs2 <安装根/工具链根>` 参数（MRS2/MRS3 通用，自动识别代次与布局）→
  环境变量 `MRS2_HOME` / `MRS3_HOME` → 本机平台惯例位置：Windows
  `C:\MounRiver\MounRiver_Studio2`、`MounRiver_Studio3`（MRS2 在前）；Linux
  `/usr/share/MRS3/MRS-linux-x64`；macOS `/Applications/MounRiver Studio 3.app`。
  **纯工具链包没有惯例位置**，必须显式提供或设环境变量。
- 以上都不存在时：**提示"需要已安装 MounRiver Studio 2/3 或解包 MRS_Toolchain_*，并提供路径"**，
  不要再枚举其他目录；脚本也会以同样的提示报错。
- 判定标志：经典 IDE（MRS2 / MRS3 ≤ 3.1.0）为 `<根>/resources/app/resources/<平台层>/components/WCH/manifest.json`（macOS 在 `.app/Contents/Resources/...`）；Windows MRS 3.2.0+ 为 `<根>/IDE/registry.json`（指向外部资源根）与 `<根>/MRSResources/components/WCH/manifest.json`；纯工具链根为 `Toolchain/sub_manifest.json` + `OpenOCD/`。精确版本优先读 `extensions/mrs-team.mrs-vscode/update/version.txt`，代次兜底看 `.../app/product.json` 的 `mrsVersion`（见 `install-layout.md`「代次判定」）。
- 脚本：`python <skill目录>/scripts/mrs2.py [--mrs2 <安装根>] <子命令>`（`--mrs2` 是顶层参数，
  必须在子命令之前），Python 3.8+ 纯标准库。
- **版本依据**：本 skill 的结构性结论实证于 **MRS2 `2.0.0`**（Windows 安装，product.json
  `mrsVersion`；另核对 `V240`/2.4.0 纯工具链包）、**MRS3 `3.0.0`**（Windows 安装 + Linux
  tar.xz/.deb + macOS V300 包）与 **MRS3 `3.2.0`**（Windows `IDE/` + `MRSResources/` 拆分布局）。其余历史版本未验证；**未来版本的目录结构、组件与行为均未知**
  ——遇到新版本先按上面的判定标志重核（product.json / 平台层 manifest / 启动器名），不要假定
  结论继续成立；各篇 references 开头也标了各自的实证版本。
  **非实证版本的降级顺序**：①先按所属**大版本**（MRS2 或 MRS3）的已知结构尝试（平台层路径、
  工具链前缀、sub_manifest 等）；②结构对不上时，退回**实际探测**所需工具——用判定标志定位
  安装，再按需实测组件（`Toolchain/sub_manifest.json`、OpenOCD `bin/`、`SDK/default`、
  make bundle、芯片库 JSON 是否在位），以探测结果为准继续工作，不要因为版本不认识就放弃。
- 完整目录结构、工具链解析、芯片库见 `references/install-layout.md`（定位工具前必读）。

## 快速决策表

| 任务 | 命令 |
|---|---|
| 找工程（EVT 树/任意目录递归，不需要安装目录） | `python scripts/mrs2.py find <目录>` |
| 解析一个工程（配置/源文件/排除/下载信息 + 路径字符可构建性警告） | `python scripts/mrs2.py [--mrs2 <安装根>] show <工程目录>` |
| 列出工具链（MRS2/MRS3 IDE 或纯工具链包的 GCC8/12/15/ARM） | `python scripts/mrs2.py [--mrs2 <安装根>] toolchain` |
| 查芯片库（型号/地址/能力/chipID；**需 IDE 安装**，纯工具链包无 SDK） | `python scripts/mrs2.py [--mrs2 <安装根>] chips [--series CH32V307]` |
| 解析 solution（不需要安装目录） | `python scripts/mrs2.py sln <文件.wvsln>` |
| **编译一个工程** | 优先 `mrvc_build` / `mrvc_compile_file`；无 MCP 时读 `references/build.md` 复用 obj/ makefile 或组装 gcc |
| **烧录 / 调试 / 读保护** | 有 MCP 时遵循 `references/mrvc-mcp.md` 硬件凭据门禁（无有效凭据时工具返回「需要用户确认」——先问用户选手动下载生成凭据还是强制烧录，未经用户明确同意不要传 `force: true`）；无 MCP 时读 `references/flash-debug.md`（WCH 双重地址语义是坑） |
| **新建工程** | `mrvc_list_project_templates` 列模板 → `mrvc_create_project`（`series`/`rtos`/`chip` + 绝对 `parentDir` + `name`）→ `mrvc_build`；无 MCP 时用 MounRiver IDE 新建向导 |
| **用 MRVC MCP 驱动全部能力** | 读 `references/mrvc-mcp.md`：31 个工具、备份回滚、输出清理与硬件凭据门禁 |

`--mrs2 <安装根>` 是**顶层参数，必须写在子命令之前**（`mrs2.py --mrs2 <安装根> toolchain`，
写在子命令之后会报 unrecognized arguments）= MounRiver IDE 安装根或纯工具链根
（MRS2/MRS3 通用）；省略时按环境变量与**本机平台**惯例位置定位（Windows
`C:\MounRiver\MounRiver_Studio2` / `MounRiver_Studio3`，Linux `/usr/share/MRS3/MRS-linux-x64`，
macOS `/Applications/MounRiver Studio 3.app`），仍找不到才报错提示"请先安装/解包并提供路径"。
加 `--json` 可让 `show`/`find`/`chips`/`toolchain`/`sln` 输出机器可读 JSON。

## 工程识别规则

- **MRS2/MRS3/MRVC 合法性三文件契约**：`<工程名>.wvproj` + `.project` + `.cproject` 三者同时存在才是合法工程（残缺拷贝目录会跳过；`.project` 单独存在仅作为 MRS1 遗留兜底）。
- `<名字>.wvproj`：MRS 工程标记文件，**内容为空**（IDE 打开时重建）→ 其所在目录就是工程目录。
- `.project`：Eclipse 工程描述（identity/linkedResources/natures）。
- `.wvsln`：solution（多工程编组）的纯文本文件。
- `.cproject`：构建配置（CDT XML），唯一的编译真相来源。
- `.template`：下载配置（Java properties 格式文本）：下载地址、hex 路径、擦除/校验/复位开关、芯片信息。
- `.launch`：调试配置（Eclipse XML）。
- 模板工程规范样例：完整 IDE 安装里 `SDK/default/RISC-V/<系列>/NoneOS/<型号>.zip` 解压即得
  完整可编译工程（结构见 install-layout.md「芯片库」）。

## 深入阅读（按需加载）

| 何时读 | 文件 |
|---|---|
| 通过 `mrvc-mcp` MCP 工具操作工程、构建或烧录时 | `references/mrvc-mcp.md` |
| 解析或**修改** `.project`/`.cproject`/`.template`/`.wvsln`/`.launch` 之前 | `references/project-formats.md` |
| 定位工具链/OpenOCD/make/芯片库/GUI 工具之前 | `references/install-layout.md` |
| 编译（生成 makefile 或直接调用工具链）之前 | `references/build.md` |
| 烧录、调试、读保护、芯片操作之前 | `references/flash-debug.md` |
| 编译/烧录失败排错、路径异常、中文乱码 | `references/gotchas.md` |

## 铁律（违反会损坏工程或烧坏目标）

1. **改 `.cproject`/`.project` 前先备份原文件**；这两个文件必须保持 CDT/MRS 可打开——写 XML 时
   属性转义规则（`&`→`&amp;`、`<`→`&lt;`、属性内 `"`→`&quot;`）不可省，改完用 `show` 验证仍可解析（有 `mrvc-mcp` 时直接调受保护写工具）。
2. **排除编译 = 修改 `.cproject` 的 `sourceEntries`**（两种风格见 project-formats.md），不是删文件。
3. **顶层输出目录（配置名，默认 `obj/`）与 `.vscode/mrvc/` 元数据保护**：
   - 不要往输出目录放源文件，也不要手工篡改生成器落盘的构建产物（MRVC 基于 `.vscode/mrvc/output-history.json` 按 SHA-256 认领清理，外部改动或 history 损坏会触发 fail-closed 拒删）。
   - `.vscode/mrvc/`（含 `output-history.json`、`flash-verified.json`、`power-verified.json`、`mcp-backup/`）与 `.vscode` 元数据写入禁止经 symlink/junction 逃逸；`.gitignore` 写入确认失败时拒绝落盘历史/凭据文件。
   - **MCP 硬件工具（`mrvc_flash` / `mrvc_flash_all_wchlinks` / `mrvc_power_off_reset` / `mrvc_set_power_output`）** 依赖本机 `.vscode/mrvc/*-verified.json` 指纹凭据（由扩展手动成功操作写入；`mrvc_flash` 与 `mrvc_flash_all_wchlinks` 的凭据另可由**用户明确选择强制烧录且烧录成功**后写入），禁止伪造凭据或自行绕过门禁——`force: true` 只能在工具返回「需要用户确认」、且用户明确选择「强制烧录」之后传递。
4. 写 `.template`、OpenOCD cfg、makefile：Windows 用**系统 ANSI 代码页**（zh-CN 即 GBK），
   不是 UTF-8——OpenOCD 的 Jim Tcl 和 make 都按系统代码页读这些文件；Linux/macOS 没有 ANSI
   代码页，**按文件原编码写回**（新建 cfg 用 UTF-8；从 Windows 拷来的 GBK 文件不要用 UTF-8
   覆写）。cfg/脚本里的路径用正斜杠（Jim Tcl 会吞反斜杠：`<盘符>:\x\y` 会变成 `<盘符>:xy`）。
5. 下载地址优先取 `.template` 的 `Address=`；缺失时用 `chips` 命令或推断规则（CH5x 无线系列
   `0x00000000`，CH32x/CH564/CH64x `0x08000000`）。非法地址直接报错，不要猜。
6. 双核工程（CH32H417 V3F/V5F）用 `wch-dual-core.cfg`，全片擦除要擦 2 个 bank（core1 bank 在
   `0x00005000`）。
7. WCH 的 OpenOCD 里下载地址要**传两次**：`wlink_set_address`（bank 基址，init 时采样）和
   `program <file> <offset>` 的偏移；hex 自身链接地址（CH5x 是 0x00000000）参与偏移换算，
   详见 flash-debug.md——直接 `program hex 0x08000000` 会得到 "no flash bank found" 且什么都不写。

## 修改配置的最短路径

编译开关/包含路径/宏定义/链接脚本都存在 `.cproject` 里，**选项以 `superClass` 后缀为键**，例如
`option.optimization.level`（枚举：`size`→`-Os`）、`option.c.compiler.include.paths`（`-I` 列表）、
`option.c.linker.scriptfile`（`-T`）。改值前先读 `references/project-formats.md` 的 superClass
对照表和 flags 映射（build.md），用 `show` 确认改动了预期选项。
