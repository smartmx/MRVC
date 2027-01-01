# mrvc-skills — MRS2/MRS3 与 MRVC 工程操作 Skill

> 原名 `mounriver-studio2-skill`，现已整合最新 MRS2 / MRS3 与 MRVC V0.4.2（含 `mrvc-mcp` 三十一个 MCP 工具）全套规范并随 MRVC 扩展一并分发。

一个 [Agent Skills](https://agentskills.io) 开放标准格式的**知识库型**技能包，让 AI 编码客户端在接入 MRVC MCP 服务器（`mrvc-mcp`）或脱离 IDE 的纯命令行环境下，均可发现、解析、修改、编译与烧录 WCH（南京沁恒）MRS2/MRS3 单片机工程。适用于 Claude Code、ZCode、Codex、Cursor、OpenCode 等支持 `SKILL.md` 的客户端。

- **接入 `mrvc-mcp` 时**：配合 `references/mrvc-mcp.md` 优先使用 31 个内置 MCP 工具（备份回滚、构建/单文件编译、输出历史清理、芯片库与硬件门禁）。
- **无 MCP 环境下**：以 `references/*.md` + `scripts/mrs2.py` 直接操作工程文件与原生工具链（Windows / Linux / macOS 通用；详见 `references/install-layout.md`）。

## 能做什么

- **MRVC MCP 指南（`references/mrvc-mcp.md`）**：`mrvc-mcp` 导出结构、31 工具全表、写保护壳、输出清理所有权与硬件凭据门禁契约
- **知识库**：Eclipse CDT 工程文件（`.project` / `.cproject` / `.wvproj` / `.wvsln` / `.template` / `.launch`）格式详解、superClass 对照表、布尔缺省语义、编译排除、宏与链接路径规则、QingKe RISC-V 汇编语法边界、MRS2/MRS3 代次判定与三平台架构门禁
- **编译指南**：CDT makefile 规则（含 `pre-build` 独立前置目标、`mrvc-print-size`、`#` 转义、`output-history.json` SHA-256 校验与共享配置目录 `keepImages` 合并）、C++ 多字符后缀大小写变体、无 shell `spawn` 单文件目标与直接组装配方
- **烧录/调试指南**：OpenOCD（WCH-Link 双重地址、全片擦除、断电复位取消恢复、wlink 跨操作互斥）、三平台 `CommunicationLib`、`SDI PRINT` 单会话使能及断连重连
- **辅助脚本**：安装定位（MRS2/MRS3 IDE 或纯工具链包，Windows/Linux/macOS）、工程/solution 递归发现、配置摘要与 `compile_commands` / `show` 检查、芯片库查询
- **适用对象**：CH32 全系列（CH32V103 / V203 / V307 / H417 等）、CH56x / CH57x / CH58x / CH59x 等 RISC-V 与 ARM 内核 MCU 工程

## 安装与集成

1. **随 MRVC 扩展自动导出（推荐）**：在 VS Code 的 MRVC `Project Explorer` `…` 菜单执行 **Export AI MCP Server（导出 AI MCP 服务器）**，扩展会自动把本目录同步导出至 `<导出位置>/mrvc-mcp/mrvc-skills/`（同时导出独立的 `mcp-server.js`）。
2. **手动复制到 AI 客户端技能目录**（从导出后的 `mrvc-mcp/mrvc-skills` 或 MRVC 仓库的 `mrvc-skills/` 目录拷贝/创建链接）：

```bash
# Claude Code（全局 / 当前项目）
cp -r mrvc-skills ~/.claude/skills/mrvc-skills
# 或：<项目>/.claude/skills/mrvc-skills

# ZCode（全局 / 当前项目）
cp -r mrvc-skills ~/.zcode/skills/mrvc-skills
```

## 环境要求

- **Windows / Linux / macOS** 之一：
  - **Windows**：已安装 MRS2 或 MRS3 完整 IDE（其一即可）；
  - **Linux**：已安装 MRS3（.deb 实装 `/usr/share/MRS3/MRS-linux-x64`，或 tar.xz 解包），或解包 MRS2 代纯工具链包（无 IDE/SDK/自带 make）；
  - **macOS**：已安装 MRS3（`/Applications/MounRiver Studio 3.app`，arm64 专用），或解包 MRS2 代纯工具链包（包内 GCC8/ARM 为 x86_64、GCC12/15 为 arm64）。
- **安装路径来源按优先级**：`--mrs2 <安装根/工具链根>` 参数（MRS2/MRS3、IDE/纯工具链通用，自动识别代次与布局）→ `MRS2_HOME` / `MRS3_HOME` 环境变量 → 本机平台惯例位置（Windows `C:\MounRiver\MounRiver_Studio2` / `MounRiver_Studio3`；Linux `/usr/share/MRS3/MRS-linux-x64`；macOS `/Applications/MounRiver Studio 3.app`）。纯工具链包没有惯例位置，必须显式提供。都不存在时会提示"请先安装 MRS2/MRS3 或解包工具链包，并提供安装路径"
- **Python 3.8+**（纯标准库，无第三方依赖）
- **版本依据**：本 skill 结论实证于 MRS2 `2.0.0`（含 V240/2.4.0 纯工具链包）、MRS3 `3.0.0`（三平台包）与 MRS3 `3.2.0`（Windows `IDE/` + `MRSResources/` 拆分布局）；其余/未来版本的结构与行为未验证——先按所属大版本（MRS2/MRS3）已知结构尝试，不通再按 SKILL.md 的判定标志实际探测所需组件

## 快速上手

安装后，AI 客户端在涉及 MRS2/MRS3 工程的任务时会自动加载本 skill；也可直接调用其命令行工具（`--mrs2 <安装根>` = MounRiver IDE 安装根或纯工具链根，可省略——按环境变量与本机平台惯例位置探测）：

```bash
python <skill目录>/scripts/mrs2.py find <目录>              # 递归发现工程/solution
python <skill目录>/scripts/mrs2.py show <工程目录>           # 解析工程配置摘要
python <skill目录>/scripts/mrs2.py --mrs2 <安装根> toolchain  # 列出可用工具链
python <skill目录>/scripts/mrs2.py --mrs2 <安装根> chips --series CH32V307  # 查芯片库（需 IDE）
# Linux/macOS 示例：--mrs2 /usr/share/MRS3/MRS-linux-x64
#                或 --mrs2 "/Applications/MounRiver Studio 3.app"
#                或 --mrs2 /opt/MRS_Toolchain_Linux_X64_V240（纯工具链包）
# 编译 / 烧录：按 references/build.md、references/flash-debug.md 的指南手动操作
```

## 目录结构

```
├── SKILL.md                  # 技能入口：MCP 优先路由、触发条件、决策表、铁律
├── references/               # 按需加载的深入文档
│   ├── mrvc-mcp.md           #   MRVC MCP Server（mrvc-mcp 31 工具）用法与安全契约
│   ├── project-formats.md    #   工程文件格式、superClass 对照表与模型默认值
│   ├── install-layout.md     #   MRS2/MRS3 安装目录结构、代次判定与工具链定位
│   ├── build.md              #   无 IDE 编译指南（makefile 规则 / 输出历史 / 直接配方）
│   ├── flash-debug.md        #   烧录 / 调试 / 读保护 / 电源轨互斥与恢复
│   └── gotchas.md            #   常见报错与坑（路径、编码、包含性校验等）
└── scripts/
    └── mrs2.py               # 命令行工具（纯标准库）
```

## License

[MIT](LICENSE)
