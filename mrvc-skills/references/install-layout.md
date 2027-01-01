# MRS2/MRS3 安装目录结构与工具链解析

MounRiver Studio 存在两种 IDE 目录布局：
- **经典布局（`classic`，MRS2 及 MRS3 ≤ 3.1.0，Linux/macOS 同构）**：所有工具组件都在 `<安装根>/resources/app/resources/<平台层>/` 下（平台层目录名：Windows `win32`、Linux `linux`、macOS `darwin`，macOS 在 `.app/Contents/Resources/app/resources/darwin`）。
- **MRS 3.2.0+ Windows 拆分布局（`mrs3.2`）**：安装根拆分为 `<安装根>/IDE/`（IDE 本体、`registry.json` 与 `resources/app/resources/win32/others/Build_Tools/Make` 等 `others/` 工具）与 `<安装根>/MRSResources/`（由 `IDE/registry.json` 的 `external_resources_path` / `components_folder` 指向；`components/WCH/` 下的 `CommunicationLib`、`Firmware_Link`、`LinkUtility`、`ISPTool`、`WCHToolKit`、`WCHGUIDesigner`、`WCHTouchKeyTool`、`IQMath`、`Agent` 扁平存放，不再嵌套 `Others/`，且 `SDK/default/RISC-V/<系列>/SRC/` 存放去重后的公共源码，可选工具链未下载时在 `sub_manifest.json` 标记 `status < 0`）。精确版本号以 `<appDir>/extensions/mrs-team.mrs-vscode/update/version.txt` 为准（`product.json` 的 `mrsVersion` 仍可能写 `3.0.0`）。

`<安装根>` 指定位到的 MounRiver Studio 2/3 安装目录或纯工具链根（来源见下方「安装路径的来源」；传入 `IDE/` 或 `MRSResources/` 子目录也会自动归约到安装根）。

> **实证版本**：本篇结论核对于 **MRS2 `2.0.0`**（Windows 安装的 `product.json mrsVersion`；
> 另核对 `V240`/2.4.0 纯工具链包）、**MRS3 `3.0.0`**（Windows 安装 + Linux tar.xz/.deb +
> macOS V300 包）与 **MRS3 `3.2.0`**（Windows `IDE/` + `MRSResources/` 拆分布局）。**其余版本未验证，未来版本的目录结构未知**
> ——降级顺序：①先按所属**大版本**（MRS2/MRS3）的已知结构尝试本篇路径；②对不上时退回
> **实际探测**：重读 `update/version.txt` / `product.json` / `IDE/registry.json` / `components/WCH/manifest.json` 定位安装，再按需实测所需组件
> （`sub_manifest.json`、OpenOCD `bin/`、`SDK/default`、make、芯片库 JSON）后继续。

## 平台形态（先看这张表）

| 平台 | MRS2（V2.x） | MRS3（V3.x） |
|---|---|---|
| Windows | 完整 IDE | 完整 IDE |
| Linux | **纯工具链包**（`MRS_Toolchain_Linux_X64_V240` 型：顶层 `Toolchain/` + `OpenOCD/`） | **完整 IDE**（tar.xz 解包，或 .deb 实装 `/usr/share/MRS3/MRS-linux-x64`） |
| macOS | **纯工具链包**（`MRS_Toolchain_MAC_V240` 型） | **完整 IDE**（`MounRiver Studio 3.app`，arm64 专用） |

- 非 Windows 的 MRS2 代官方包**没有 IDE、没有 SDK、没有自带 make**——`Toolchain/` + `OpenOCD/`
  就是全部。工程仍可用它编译，但芯片库查询、模板新建工程要用 MRS3 IDE（或 Windows 安装）。
- **命名陷阱**：`MRS_Toolchain_Linux_X64_V300.tar.xz` 虽然名字叫 Toolchain，实际是 **MRS3 3.0
  完整 IDE**（解包为 `MRS-linux-x64/`，含 `resources/app`）；`..._V240.tar.xz` 才是纯工具链。
  **按内容判（有无 `resources/app`），不要按文件名判**。
- Linux 另有 UOS / Kylin / Deepin 等国产系统变体；布局未实测，按 Linux 平台层对待。Arch 系有
  社区 AUR 包 `mounriverstudio-bin`，安装前缀/布局以实际包为准，未纳入惯例探测。
- 一个完整 IDE 的 MRS3 Linux/macOS 包仍带 `extensions/mrs-team.mrs-vscode`（行为逆向来源与
  Windows 同款）。

## 目录总览（以 Windows 平台层为例）

> Linux/macOS 把路径里的 `win32` 换成 `linux` / `darwin`，并把所有 `.exe` 去掉；组件集合差异见
> 下一节。macOS 的顶层在 `.app/Contents/` 下。

```
<安装根>\                                  ← 用户提供的 MounRiver Studio 2/3 安装根
└── resources\app\resources\win32\         ← 资源层（示例：Windows 层；两代同构）
    ├── components\WCH\
    │   ├── manifest.json                   ← 安装完整性标志文件（探测用；两代通用，不区分代次）
    │   ├── Toolchain\
    │   │   ├── sub_manifest.json           ← 工具链清单（唯一可信来源，见下）
    │   │   ├── RISC-V Embedded GCC\        ← GCC8 (v8.2)，prefix riscv-none-embed-
    │   │   ├── RISC-V Embedded GCC12\      ← GCC12 (v12.2)，prefix riscv-wch-elf-
    │   │   ├── RISC-V Embedded GCC15\      ← GCC15，prefix riscv32-wch-elf-（注意是 riscv32-）
    │   │   └── arm-none-eabi-gcc\          ← ARM 工具链
    │   ├── OpenOCD\
    │   │   └── OpenOCD\bin\
    │   │       ├── openocd.exe             ← 两代均 32 位，版本同为 0.11.0+dev-snapshot
    │   │       ├── wch-riscv.cfg           ← 默认 RISC-V 板配置
    │   │       ├── wch-dual-core.cfg       ← CH32H417 双核 (V3F/V5F)
    │   │       ├── wch-arm.cfg / wch32f103.cfg / openocd_jlink.cfg / openocd_gdlink_riscv.cfg
    │   │       ├── McuCompilerDll.dll      ← 32 位拷贝（匹配 32 位 openocd 宿主；wlink 桥别用这份）
    │   │       └── [MRS3 额外] IoCHubDLL.dll / MRSRemoteAssistant.*  ← 远程调试助手，命令行流程用不到
    │   ├── SDK\default\
    │   │   ├── ARM\<系列>\...              ← ARM 模板
    │   │   └── RISC-V\<系列>\<RTOS>\
    │   │       ├── <芯片型号>.zip          ← 每个芯片型号一个完整可编译模板工程
    │   │       ├── <系列>-flash.json       ← 下载地址/chipID/能力开关（系列级）
    │   │       ├── <系列>-targetProcessor.json ← ISA/ABI 默认值（系列级）
    │   │       └── <系列>xx.svd            ← 外设寄存器视图
    │   └── Others\
    │       ├── SWDTool\                    ← WCH-LinkUtility（调试器配置/固件升级 GUI）
    │       ├── CommunicationLib\default\   ← McuCompilerDll.dll + load.wcfg（wlink 桥用；
    │       │                                  位数随代次：MRS2=32 位、MRS3=64 位）
    │       ├── IQMath\                     ← WCH IQmath 库 (-lIQmath_RV32)
    │       ├── WCHISPTool\default\WchIspStudio.exe
    │       ├── WCHTouchKeyTool\default\WCHTouchKeyTool.exe
    │       ├── WCHGUIDesigner\default\WCHGUIDesigner.exe
    │       ├── [MRS3 额外] WCHToolKit\default\WCHToolKit.exe  ← "WCH 工具集"（Electron，工具统一入口）
    │       ├── [MRS3 额外] WCHAgent\default\opencode.exe      ← "WCH Agent"（内置 AI 助手的 OpenCode 运行时，见下节）
    │       │                                  另有 opencode\{AGENTS.md, opencode.json, mcp.json, skills\}
    │       ├── WCHLinkEJtagUpdTool\default\WCHLinkEJtagUpdTool.exe  ← LinkE→JTAG SPI 的 GUI 转换器（非 CLI）
    │       └── Firmware_Link\default\        ← WCH-Link 固件 payload：FIRMWARE_<chip>.bin
    │                                          + firmware_version.txt + wchlink.wcfg（期望版本表）
    └── others\
        ├── Build_Tools\Make\bin\make.exe   ← 还有 sh.exe rm.exe mkdir.exe echo.exe busybox.exe
        ├── COMTransmit\COMTransmit.exe     ← 串口调试
        ├── HexBinStudio\HexBinStudio.exe
        └── AssociateTool\  DemoLib\  ExTool\ KeilConvert\ LinkDrv\
```

### Windows MRS 3.2.0+ 拆分目录布局（`layout = "mrs3.2"`）

```
<安装根>\                                   ← 如 C:\MounRiver\MounRiver_Studio3
├── IDE\
│   ├── MounRiver Studio 3.exe              ← IDE 启动器
│   ├── registry.json                       ← { external_resources_path, components_folder }
│   └── resources\app\
│       ├── product.json                    ← nameShort / mrsVersion（可能仍为 3.0.0）
│       ├── extensions\mrs-team.mrs-vscode\update\version.txt  ← 精确版本（如 3.2.0）
│       └── resources\win32\others\
│           ├── Build_Tools\Make\bin\make.exe
│           ├── HexBinStudio\HexBinStudio.exe
│           └── AssociateTool\  DemoLib\  ExTool\  KeilConvert\  LinkDrv\
└── MRSResources\
    └── components\WCH\                     ← 扁平布局，不再嵌套 Others\（共 14 个组件目录）
        ├── manifest.json
        ├── Toolchain\                      ← sub_manifest.json 中未装可选工具链标 status < 0（如 -2）
        ├── OpenOCD\OpenOCD\bin\            ← openocd.exe（0.11.0+dev-snapshot，组件包 v2.16+，含 wlink_set_index）
        ├── SDK\default\RISC-V\<系列>\
        │   ├── SRC\                        ← 3.2.0 去重公共源码，新建工程解压后须合并补齐
        │   └── <RTOS>\<型号>.zip / <系列>-flash.json / <系列>xx.svd
        ├── CommunicationLib\default\       ← McuCompilerDll.dll（64 位 v2.12+）+ WCHLinkDll64.dll
        ├── Firmware_Link\default\          ← wchlink.wcfg + firmware_version.txt + FIRMWARE_*.bin
        ├── LinkUtility\default\            ← WCH-LinkUtility.exe（原 Others\SWDTool）
        ├── LinkEJtagUpdTool\default\       ← WCHLinkEJtagUpdTool.exe（原 Others\WCHLinkEJtagUpdTool）
        ├── ISPTool\default\                ← WchIspStudio.exe（原 Others\WCHISPTool）
        ├── Python\default\                 ← 内置 Python 运行时组件（python.exe）
        └── WCHToolKit\default\ / WCHGUIDesigner\default\ / WCHTouchKeyTool\default\ / IQMath\default\ / Agent\default\
```

### Linux / macOS 平台层差异

- **可执行文件没有 `.exe` 后缀**：`riscv-wch-elf-gcc`、`openocd`、`make`。`sub_manifest.json`
  里的名字本来就是裸名；Windows 靠 CreateProcess/PATHEXT 补 `.exe`，POSIX 直接用裸名。
- `components/WCH/Others/` 只有 **`CommunicationLib`、`Firmware_Link`、`IQMath`、`WCHAgent`**
  ——没有 `SWDTool`（WCH-LinkUtility）、`WCHISPTool`、`WCHTouchKeyTool`、`WCHGUIDesigner`、
  `WCHToolKit`（Windows MRS3 专属）。
- 平台层 `others/` 只有 **`Build_Tools`、`DemoLib`**（没有 COMTransmit / HexBinStudio /
  AssociateTool / ExTool / KeilConvert / LinkDrv）。菜单项按组件缺失降级隐藏。
- **OpenOCD `bin/` 形态不同**：Windows 带一堆随包 DLL（`libhidapi-0.dll`、`libjaylink-0.dll`、
  `libusb*.dll`、`McuCompilerDll.dll`、`libstdc++-6.dll`…）；Linux/macOS 只有 `openocd` 本体
  + cfg，依赖由系统或包内其他目录提供。
- `Others/CommunicationLib/default/` 在 POSIX 是**实库**：Linux 放 `libmcuupdate.so` +
  hidapi/jaylink/usb/ncurses 依赖（同目录还有 `50-wch.rules` / `60-openocd.rules`）；macOS 放
  `libmcuupdate.dylib` + hidapi/usb dylib——这是 wlink 底层操作的原生库（三平台同名导出，
  见 flash-debug.md「WCH-Link 底层操作」）。纯工具链包没有 `Others/`。
- IDE 自带 make：`others/Build_Tools/Make/bin/make`（Linux x86-64、macOS arm64，与 IDE 同架构）；
  **纯工具链包没有 make**，构建用系统 PATH 里的 GNU make。
- OpenOCD 配置集随包不同（实测）：Linux MRS3 有 `wch-riscv.cfg` / `wch-dual-core.cfg` /
  `wch-arm.cfg`；macOS MRS3 另有 `openocd_jlink.cfg`；V2.4 纯工具链的 Linux 版只有前三个，
  macOS 版多 `openocd_jlink.cfg`。`wch32f103.cfg` / `openocd_gdlink_riscv.cfg` 在部分包中缺席。
- Linux IDE 的 WCH/OpenOCD 目录还带 `MRSRemoteAssistant.chipID`（远程调试，CLI 流程用不到）。

## 纯工具链包布局（Linux / macOS 的 MRS2 代）

```
<解包根>/
├── Toolchain/
│   ├── sub_manifest.json
│   ├── RISC-V Embedded GCC/bin/riscv-none-embed-gcc      ← GCC8
│   ├── RISC-V Embedded GCC12/bin/riscv-wch-elf-gcc      ← GCC12
│   ├── RISC-V Embedded GCC15/bin/riscv32-wch-elf-gcc    ← GCC15
│   └── arm-none-eabi-gcc/bin/arm-none-eabi-gcc
└── OpenOCD/
    ├── sub_manifest.json
    └── OpenOCD/bin/openocd + wch-*.cfg
```

- **识别**：顶层 `Toolchain/sub_manifest.json` + `OpenOCD/` + 至少一个真实存在的 gcc
  （不是仅有清单条目）。代次恒记为 **MRS2**——官方 `MRS_Toolchain_*` 包就是 MRS2 代工具链。
- **没有 SDK/芯片库、没有 IDE、没有自带 make**：`chips` 查不到芯片库；构建用系统 make；
  新建工程模板只能用 MRS3 IDE 的 `SDK/default` 或 Windows 安装。
- `PAXHeaders` / `__MACOSX` 之类解包残留忽略，不影响识别。

**行为逆向的权威来源**：经典布局 `<安装根>/resources/app/extensions/mrs-team.mrs-vscode/out/extension.js`
（Windows MRS 3.2.0+ 为 `<安装根>/IDE/resources/app/extensions/mrs-team.mrs-vscode/out/extension.js`，
macOS 为 `<.app>/Contents/Resources/app/extensions/...`）——MRS IDE 功能的实现 bundle
（webpack 压缩单行 JS，约 3.6MB，阅读前先格式化/搜串定位；两代/三平台同构）。工程读写行为、引号/宏处理（`EPMacroStrResolve`）、C/C++ 类型判定
（`getEclipseProperties` 认 `ccnature`）等结论都出自它——遇到"MRS 到底怎么处理 X"的疑问，
直接查它比猜测可靠。

## 代次判定（MRS2 vs MRS3）与版本判定

MRS2 与 MRS3 ≤ 3.1.0 布局同构；Windows MRS 3.2.0+ 把 IDE 本体移入 `<安装根>/IDE/` 并将组件移入外部 `<安装根>/MRSResources/components/WCH/`（由 `IDE/registry.json` 的 `external_resources_path` / `components_folder` 指向）。探测靠品牌与版本文件（优先级从高到低，与 MRVC `detectFlavor` 一致）：

1. **精确发布版本**：`<IDE根>/resources/app/extensions/mrs-team.mrs-vscode/update/version.txt`
   （macOS 在 `<.app>/Contents/Resources/app/...`）记录精确版本（如 `"3.2.0"`），用于区分 3.1.0 与 3.2.0+。
2. `<IDE根>/resources/app/product.json` 的 `mrsVersion` **主版本号**——`"2.x"` → MRS2，
   `"3.x"` → MRS3。两代都带这个键，是代次权威来源（MRS3 实测仍可能标 `"3.0.0"`，故精确版本以上一步 `version.txt` 为准）。macOS 的路径是
   `<.app>/Contents/Resources/app/product.json`；Linux 的 tar 与 .deb 布局相同。
3. 同文件的 `nameShort` / `applicationName` 品牌串（含 `Studio 3`/`studio-3` → MRS3）。
4. `<IDE根>` 下**启动器**是否存在（仅作兜底）：
   - Windows：`MounRiver Studio 3.exe` / `MounRiver Studio 2.exe`（MRS 3.2.0+ 位于 `<安装根>/IDE/`）；
   - Linux：`mounriver-studio 3` / `mounriver-studio 2`（根目录 ELF；.deb/tar 的 `bin/` 下
     另有一个同名 shell 包装脚本，两种布局都认）；
   - macOS：`Contents/MacOS/Electron`（`CFBundleExecutable=Electron`），**名字不带代次**，
     只能靠 product.json——macOS 上启动器探测返回 null，不要据此判代。
5. 全无 → 记为 unknown（手工拼装的安装）；`manifest.json` 两代通用，不能用来区分代次。

**启动器参数**：`-m <绝对路径 .wvproj>` 直接打开该工程（MRS 自家 Linux 包装脚本同款参数）；
**必须绝对路径**——相对路径 MRS 直接报 "not absolute"。带空格的路径注意各 shell 的引号
层级（Windows 建议内嵌双引号传参）。

## 安装路径的来源（按优先级）

1. `--mrs2 <路径>` 参数（**MRS2/MRS3、IDE/纯工具链通用**，自动识别代次与布局）。
2. 环境变量 `MRS2_HOME`，其次 `MRS3_HOME`。
3. 兜底探测**本机平台**的惯例位置（只认这些通用约定，不枚举其他目录）：
   - Windows：`C:\MounRiver\MounRiver_Studio2`、然后 `C:\MounRiver\MounRiver_Studio3`
     （MRS2 在前）；
   - Linux：`/usr/share/MRS3/MRS-linux-x64`（.deb 实装路径；tar.xz 解包目录因用户自选，
     **没有惯例位置**，必须显式提供）；
   - macOS：`/Applications/MounRiver Studio 3.app`（也接受其 `Contents/`）；
   - **纯工具链包（`MRS_Toolchain_*`）在任何平台都没有惯例位置**，必须显式提供或设环境变量。
4. 以上都不存在 → 报错并提示：**需要已安装 MounRiver Studio 2/3，或解包 MRS_Toolchain_*，
   请提供路径**。MounRiver Studio 1 的安装目录没有这一层资源结构，会被判定标志自然排除。

判定：
- **经典 IDE（MRS2 / MRS3 ≤ 3.1.0 / Linux & macOS）**：`<候选>/resources/app/resources/<win32|linux|darwin>/components/WCH/manifest.json`
  存在即命中；macOS 也接受直接给 `.app` 或 `.app/Contents`。
- **Windows MRS 3.2.0+ 拆分 IDE**：`<候选>/IDE/registry.json`（或 `<候选>/IDE/resources/app`）配合 `<候选>/MRSResources/components/WCH/manifest.json`（或 `registry.json` 指向的外部资源根）存在即命中；直接指向 `<安装根>/IDE`、`<安装根>/MRSResources` 或 `<安装根>/IDE/resources/app/resources/win32` 也会自动归一到顶层 `<安装根>`。
- **纯工具链**：`<候选>/Toolchain/sub_manifest.json` + `<候选>/OpenOCD/` + 至少一个真实存在的
  gcc（仅有清单条目不算）。
- 允许用户指到深层目录（平台层 `.../resources/<layer>`、`resources/app`、`Contents` 等）：
  定位逻辑会向上最多 8 级找布局，找到后自动还原安装根。Windows 的
  `...\resources\app\resources\win32` 与 Linux 的 `.../resources/app/resources/linux` 都等价。
- **解析不依赖宿主平台**：在 Windows 上也能指向 Linux/macOS 解包树做 `show`/`toolchain`/`chips`
  （只读解析；不能执行另一平台的二进制）。反之亦然。

## 架构门禁（Linux / macOS 必查）

Windows 工具链没有架构变体（都 x86），非 Windows 必须核对**已解析 gcc 的二进制头**与本机
`process.arch` / `uname -m`：

| 包 | 架构（实测） |
|---|---|
| MRS3 Linux IDE（tar.xz 与 .deb） | 全 x86-64 ELF（启动器、gcc、openocd、make 同） |
| MRS3 macOS IDE（arm64 包） | Mach-O **arm64 专用**（Electron、GCC12/15、openocd、make）；GCC8 与 ARM 是 x86_64（Rosetta 可跑） |
| MRS2 代 macOS 纯工具链 V2.4 | **混合架构**：GCC8（`riscv-none-embed-*`，含其 gdb）与 `arm-none-eabi-*` = **x86_64**；GCC12（`riscv-wch-elf-*`，含其 gdb）、GCC15（`riscv32-wch-elf-*`）与 **OpenOCD = arm64**；全部单架构 Mach-O，无 universal |
| MRS2 代 Linux 纯工具链 V2.4 | 全 x86-64 ELF |

- 判定读 ELF `e_machine`（0x3E=x86-64 / 0xB7=AArch64）或 Mach-O `cputype`
  （0x00000007=x86_64 / 0x0100000C=arm64，含字节序）；universal FAT 直接放行，读不出的
  头放行（不能因读不出就拒绝安装）。
- 不符 → 报 `wrong-arch` 并在构建前拦截。典型：**Intel Mac 装 arm64 MRS3**、
  **Apple Silicon 用 V2.4 包的 GCC8 判架构**（GCC8 是 x86_64，会整包被拒；但同一包的
  GCC12/15 是 arm64，手工指定这两个工具链仍可用）。
- Intel Mac 用 V2.4 mac 包：GCC8/ARM 可跑，**GCC12/15 是 arm64，必然 `Bad CPU type`**；
  且包里的 **OpenOCD 也是 arm64**——Intel Mac **只能编译，烧录/调试不可用**。
  Apple Silicon 用 V2.4 mac 包：GCC12/15 与 OpenOCD 可跑，GCC8/ARM 需 Rosetta（且按 GCC8 做
  门禁的工具会先拒绝整包）。所以 **Intel Mac 只有纯工具链形态、且只覆盖编译**，Apple Silicon
  优先 MRS3 arm64 IDE（链路完整）。
- Linux 上若把 Windows/Mac 树拷过来，二进制架构不符同样在构建时失败（`Exec format error`）。

## sub_manifest.json（工具链清单）

`Toolchain/sub_manifest.json` 的 `details[]` 是工具链唯一可信来源（IDE 在
`<平台层>/components/WCH/Toolchain/`，纯工具链包在 `<根>/Toolchain/`；**三平台 schema 与
相对位置相同**）。关键字段：

```json
{
  "name": "GCC12",
  "type": "RISC-V",
  "version": "v1.4",
  "path": "./RISC-V Embedded GCC12",
  "compiler_c_executable":  { "folder": "./bin", "name": "riscv-wch-elf-gcc" },
  "compiler_cpp_executable":{ "folder": "./bin", "name": "riscv-wch-elf-g++" },
  "debugger_executable":    { "folder": "./bin", "name": "riscv-wch-elf-gdb" },
  "other_tool_dir": "bin",
  "other_tool_prefix": "riscv-wch-elf-"
}
```

要点：
- **prefix 区分工具链代际**：GCC8 = `riscv-none-embed-`；GCC12 = `riscv-wch-elf-`；
  GCC15 = `riscv32-wch-elf-`。`.cproject` 里 `option.command.prefix` 存的就是这个值——
  切换工具链时必须同步改它，否则生成的命令行找不到编译器。
  **MRS3 的 sub_manifest 结构与此完全一致、prefix 逐项相同**（两代实机核对），
  同一工程在两代 IDE 里选同一工具链，编译命令行不变。
- **清单里的编译器名是裸名（不带 `.exe`）**：Windows 的 make 配方依赖 CreateProcess/PATHEXT
  补后缀，POSIX 直接用裸名。写 makefile 时保持裸名；只有给 cpptools 的 `compilerPath`
  这类会 stat 文件的消费者才需要补真实后缀（Windows `.exe`，POSIX 不补）。
- status=2 表示已安装。`.7z` 旁置文件是未解压的备份包，忽略。
- `march` 扩展语法依赖工具链代际：GCC8 用尾缀式 `rv32imacxw`；GCC12/15 用
  `rv32imac_zba_zbb_zbc_zbs_zmmul_xw`（下划线形式），见 build.md。

## 芯片库（SDK/default）数据文件

**只有完整 IDE 安装才有 `components/WCH/SDK/default`**；纯工具链包（`MRS_Toolchain_*`）没有
SDK，`chips` 命令会明确报"纯工具链包不含 SDK/芯片库"。Linux/macOS 的 MRS3 IDE 带完整
SDK，其 `<系列>-flash.json` / `<系列>-targetProcessor.json` 结构与 Windows 相同。

`<系列>-flash.json`（系列级，所有下载能力判断的来源）：

```json
{
  "type": "CH32V30x",
  "id": 6,                          ← WCH-Link chipID（McuCompilerDll 参数）
  "flash_address": "0x08000000",    ← 默认下载地址
  "support_readProtectOpts": true,  "support_eraseCodeFlash": true,
  "support_memoryAssign": true,     "support_eraseAll": true,
  "support_program": true,          "support_verify": true,
  "support_resetRun": true,         "support_spiPrintf": true,
  "support_debugInterfaceMode": false
}
```

`<系列>-targetProcessor.json`（新建工程时的默认 ISA/ABI）：

```json
{
  "architecture": "rv32i", "multiply_extension": true, "atomic_extension": true,
  "compressed_extension": true, "extra_compressed_extension": true,
  "floating_point": "none", "integer_ABI": "ilp32", "floating_point_ABI": "none",
  "small_data_limit": 8, "save_restore": true, "tuning": "default", "code_model": "default"
}
```

- 芯片型号清单 = `<系列>\<RTOS>\NoneOS\*.zip` 的文件名（NoneOS 的 zip 对应具体封装型号，
  如 `CH32V307VCT.zip`；其他 RTOS 目录只有一个全家桶 zip，不算型号）。模板 MCU 名可能比
  zip 名多一个封装尾字符（`CH32V203CCT6` ↔ `CH32V203CCT.zip`），匹配时容错处理。
- **`special` 单型号覆盖**：个别 `<系列>-flash.json` 带 `special` 键（当前 SDK 仅
  CH32V203：`"special": {"mcu": "CH32V203CCT", "corresponding": {…CH32V205 的 control,
  "id": 206…}}`）——该型号的下载控制（含 chipId/能力开关）要用 corresponding 覆盖值，
  不能直接用系列默认 `id`。
- **家族 id 跨系列共享**：id 只能判家族不能判具体型号（如 **78 = CH32M007 与
  CH32V002/4/5/6/7**；6 = CH32V30x）——做"当前芯片 vs 工程目标"比对时，不匹配提示要列出
  该 id 的全部候选型号。
- 挑选 RTOS 目录 = 新建工程向导的第二级（NoneOS / FreeRTOS / RT-Thread / TencentOS / Harmony LiteOS-M / uCOS-II…）。
- 模板 zip 解压即得完整工程（含 .project/.cproject/.launch/.template），新建工程 = 解压 +
  写空 `<新名>.wvproj` + 把模板显示名改成新名（改名级联见 project-formats.md）。

## MRS Tools 菜单的 GUI 工具（启动器路径）

以下为 **经典布局（MRS2 与 MRS3 ≤ 3.1.0）** 与 **Windows MRS 3.2.0+ 扁平布局** 的组件路径对照（均可分离进程直接启动）：

| 工具 | 经典布局（`<win32>/` 基准） | Windows MRS 3.2.0+ 拆分布局 |
|---|---|---|
| WCH-LinkUtility | `components/WCH/Others/SWDTool/default/WCH-LinkUtility.exe` | `MRSResources/components/WCH/LinkUtility/default/WCH-LinkUtility.exe` |
| WchIspStudio | `components/WCH/Others/WCHISPTool/default/WchIspStudio.exe` | `MRSResources/components/WCH/ISPTool/default/WchIspStudio.exe` |
| WCHTouchKeyTool | `components/WCH/Others/WCHTouchKeyTool/default/WCHTouchKeyTool.exe` | `MRSResources/components/WCH/WCHTouchKeyTool/default/WCHTouchKeyTool.exe` |
| WCHGUIDesigner | `components/WCH/Others/WCHGUIDesigner/default/WCHGUIDesigner.exe` | `MRSResources/components/WCH/WCHGUIDesigner/default/WCHGUIDesigner.exe` |
| WCHToolKit（仅 MRS3） | `components/WCH/Others/WCHToolKit/default/WCHToolKit.exe` | `MRSResources/components/WCH/WCHToolKit/default/WCHToolKit.exe` |
| HexBinStudio | `others/HexBinStudio/HexBinStudio.exe` | `IDE/resources/app/resources/win32/others/HexBinStudio/HexBinStudio.exe` |
| COMTransmit | `others/COMTransmit/COMTransmit.exe` | **MRS 3.2.0 未随包附带**：先查 `IDE/resources/app/resources/win32/others/COMTransmit/COMTransmit.exe`，再回退查找 `C:\WCH.CN\App\COMTransmit*\COMTransmit.exe`，均不存在时隐藏 |

**MRS3 另有「WCH 工具集」**（`WCHToolKit.exe`，Electron 应用，WCH 工具的统一入口）——MRS2 没有该组件，菜单里也不出现（调用方按磁盘存在性与生效代次门控）。
**以上 GUI 工具全部只在 Windows 安装里提供**：Linux/macOS 的 `Others/` 只有
`CommunicationLib` / `Firmware_Link` / `IQMath` / `WCHAgent`，WCH-LinkUtility、WCHISPTool、
WCHTouchKeyTool、WCHGUIDesigner、WCHToolKit、HexBinStudio、COMTransmit 全部缺席；调用方按
组件存在性降级为"该平台不提供"，不要拼一个不存在的 `.exe` 路径。
涉及读保护开关、固件升级等深度操作时优先让用户用 WCH-LinkUtility（Windows）；现代 WCH-Link 的 DAP→RV 模式切换已由 MRVC 经原生 `CommunicationLib` 一键完成（仅单台 DAP 探针；旧版 CH549 需在 MounRiver Studio 中刷写固件）。

## WCHAgent：MRS3 的 AI/MCP 子系统（MRS3 独有，MRS2 无）

> 本节结论取自 **MRS3 `3.0.0`**（Windows 安装 + Linux/macOS V300 解包树，三平台逐项核对），
> 并补充 Windows **MRS3 `3.2.0`** 的扁平组件路径（`MRSResources/components/WCH/Agent/default/`）。
> AI 子系统的结构（组件布局、mcp.json、捆绑技能集）**在后续版本完全可能变化**，按 3.0.0 结论
> 直接套用时先重验。

MRS3 内置 AI 助手 = IDE 侧 webview（`mrs-team.mrs-vscode` 扩展的 mrs-assistant）+
**OpenCode 运行时**（WCHAgent 组件）+ 两个 MCP 服务器。组件布局（三平台同构，二进制名随平台；Windows MRS 3.2.0+ 位于 `MRSResources/components/WCH/Agent/default/`）：

```
# MRS 3.0.0 经典路径：components/WCH/Others/WCHAgent/default/
├── opencode.exe (Windows, ~139MB) / opencode_linux (~144MB) / opencode_mac (~104MB)
├── opencode/                        ← 配置与技能（三平台都带）
│   ├── AGENTS.md                    ← 代理行为规则（工程创建规则、模板代码流程）
│   ├── opencode.json                ← 模型网关配置
│   ├── mcp.json                     ← 预置 MCP 注册表（仅 3.0.0 随包自带）
│   └── skills/                      ← 捆绑技能（3.0.0：Windows 8 个 / Linux/mac 6 个）
└── mrs-agent-todowrite-instructions.md

# Windows MRS 3.2.0 扁平路径：MRSResources/components/WCH/Agent/default/
├── opencode.exe (Windows, ~148MB)
├── opencode/                        ← AGENTS.md、modeInfo.json、opencode.json、skills/（24 个技能目录；不含 mcp.json）
├── mrs-agent-todowrite-instructions.md
└── LICENSE / package.json / node_modules/ / wch_toolkit/ / version.txt
```

- **opencode.json**：OpenAI 兼容 provider `default`（`@ai-sdk/openai-compatible`），baseURL 指向
  WCH 内网网关（随包默认 `http://192.168.111.15/v1`），API key 走环境变量 `MRS_AGENT_API_KEY`
  （`{env:...}` 引用，含 Authorization 头）；模型 `default/deepseek-flash`，auto compaction 开启：
  - **MRS 3.0.0**：`limit = { context: 524288, output: 131072 }`（512K 上下文 / 128K 输出）。
  - **MRS 3.2.0**：`limit = { context: 1000000, input: 868928, output: 131072 }`，并新增
    `modalities.input = ["text", "image"]`、`variants`（`low` / `medium(disabled)` / `high` / `max`）与细粒度 `compaction` 参数。
  **网关不可达（离线/非 WCH 网）时助手不可用**——这与本技能无关，本技能不依赖该服务。
- **MCP ① `mrs-ide-tools`**：`mrs-team.mrs-vscode` 扩展**进程内**自实现的 MCP JSON-RPC 服务器
  （协议版本 `2024-11-05`，serverInfo `mrs-ide-tools` v1.0.0），动态端口；扩展按工作区把条目
  自动写进 OpenCode 的 `mcp.json`（并清理陈旧条目）。数十个 `ide-*` 工具覆盖：工程上下文
  （chipType/projectToOperate）、新建/转换（含 `ide-convert-keil-project`）、编译（build/
  rebuild/build-all）、烧录（download、断电/复位烧录、链路状态）、调试（断点/单步/寄存器/
  变量/调用栈/内存分配读写，约 18 个）、配置（include 目录、外部库、linker scripts、
  download property）、外部工具桥、clang-tidy 问题查询。**`ide-edit` 是代理改文件的唯一
  通道**——返回 taskId，需轮询取结果。
- **MCP ② `mrs-ai-meter`**：remote 型，随包 `mcp.json` 预置 `http://127.0.0.1:3182/mcp`
  （enabled、OAuth false、Authorization 头留空由运行时注入）。**服务器本体不在安装包内**
  （全树排查无 3182 的实现），由 AI 服务在运行时拉起——本机连不上它是常态。工具：
  `chip_code_tree` / `chip_code_read` / `chip_code_download`（模板代码库；**红线：只落当前
  工程内，本地已存在的文件不直接覆盖**——先 read 取参考再 `ide-edit` 修改）+
  `chip_knowledge_search`（仅编码前检索知识库，编码期间禁用）。
- **捆绑技能**（`opencode/skills/`）：Windows 8 个，Linux/mac 6 个——`mrs-external-tools`
  （外部调试工具查询/安装/调用，**Windows 限定**，靠 `mrs_pipe_host.ps1` 常驻命名管道宿主）
  与 `mrs-prepare-verify`（验证方案 + 硬件连接表门禁）仅 Windows 携带；其余两平台共用：
  `mrs-code-check-fix`、`mrs-debug-check`（含 `mcu_isa.json`）、`mrs-validate-linkld`、
  `mrs-validate-march`，以及两个**迁移技能**——`mrs-ch32v003-to-ch32v002-005`（9 个 references
  迁移文档 + 符号扫描脚本）与 `mrs-stm32f1-to-ch32v20x-spl`——是现成的寄存器/API 差异参考
  资料，值得直接翻阅。
- **AGENTS.md 的工程规则**：新建工程默认位置 `<OS 用户目录>/mounriver-studio-projects`；
  `projectPath` **禁止包含 `projectName`**（工具自动创建 `projectPath/projectName`）。
- **任务卡机制**：界面任务卡完全由 `todowrite` 工具驱动——逐项即时更新、禁止一次批量标
  完成（WCHAgent 自带的 `mrs-agent-todowrite-instructions.md` 明文规定，优先级高于省工具
  调用的偏好）。
- **边界**：这套子系统只在 MRS3 IDE 宿主内工作（动态端口、按工作区注册、WCH 内网网关）。
  外部 AI 会话（即用本技能的场景）**不要**试图直连 `127.0.0.1:3182` 或复刻 `ide-*` 工具——
  本技能走的是"直接操作工程文件 + 本机工具链"的平行路线，两者互不依赖。
- **WCHToolKit 不是 AI/MCP 组件**：独立 Electron 工具集（见上节），包内无任何 MCP 配置或
  服务痕迹。MRS3 共内置 103 个扩展，AI 相关的只有 `mrs-team.mrs-vscode`（IDE 主扩展 +
  mrs-assistant webview）与 welcome 页用的 `mrs-team.mrs-before-startup`。

## PATH 组装（构建/烧录时）

Windows（分隔符 `;`）：

```
<工具链目录>\bin ; <win32>\others\Build_Tools\Make\bin ; %PATH%
```

make 必须用安装自带的（GNU make for Windows，依赖同目录 sh.exe/rm.exe）；手动组装命令直接调
gcc 时则只需工具链 bin。

Linux / macOS（分隔符 `:`）：

```
<工具链目录>/bin:<res>/others/Build_Tools/Make/bin:$PATH
```

- IDE 自带 `make`（与 IDE 同架构），但仍需系统 `sh`/`bash`；纯工具链包没有 make，
  确保系统 PATH 有 GNU make（`make --version` 确认是 GNU make 而非 BSD make）。
- 工具链与 openocd 都是裸名，无 `.exe`；从 zip/Windows 拷贝后先确认可执行位
  （`chmod +x`），否则报 `Permission denied`。
- 两代/三平台的构建环境等价：同一工程分别用 MRS2/MRS3 构建，仅 ELF 字节有少量差异
  （工具链补丁级不同），配合 MRS3 的 GCC12 主链路实编通过。
