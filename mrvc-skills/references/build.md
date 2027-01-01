# MRS2/MRS3 构建原理与无 IDE 编译

## MRS2/MRS3 怎么构建（理解原理才能排错）

MounRiver/CDT 的 managed build（MRS2/MRS3 同机制）：**首次构建时**根据 `.cproject` 在构建目录
（配置名，即 `obj/`）生成 CDT 风格 makefile（`makefile` / `sources.mk` / `objects.mk` /
`<子目录>/subdir.mk`），之后执行 `make -jN all`（make 用安装目录自带的
`others/Build_Tools/Make/bin/make`——经典布局在 `$MRS/resources/app/resources/<平台层>/others/Build_Tools/Make/bin/make`，Windows MRS 3.2.0+ 在 `$MRS/IDE/resources/app/resources/win32/others/Build_Tools/Make/bin/make.exe`；Windows 是 `make.exe`，纯工具链包没有自带 make，用系统
PATH 里的 GNU make）。所以：

- obj/ 里出现 makefile 是正常产物；手工改它们会在下次重新生成时被覆盖。
- 配置改变后 IDE 会重新生成 makefile——命令行复现构建时要么照抄生成规则，要么绕开 makefile
  直接调工具链（见下"直接编译配方"）。
- **优先复用已有 makefile**：工程构建过一次后（MRS2/MRS3/MRVC 构建过），obj/ 里有完整 makefile 集合，
  增量/全量构建直接 `make -C obj -jN all`（make 位于经典布局
  `$MRS/resources/app/resources/<平台层>/others/Build_Tools/Make/bin/make` 或 Windows MRS 3.2.0+
  `$MRS/IDE/resources/app/resources/win32/others/Build_Tools/Make/bin/make.exe`），
  不必重新推导 flags。只有从未构建过、或刚改过 `.cproject` 时才需要手动组装命令。
- **代次风格行为（MRS 2.3.0+ / MRS3）**：`objects.mk` 的 `LIBS` 会在配置列表后**自动追加 `-lm`**
  （配置里没写 m 也加；缺了它，--whole-archive 进来的归档调 fabs/sqrt 会 undefined reference）；
  **WCH 助手库（`-lIQmath_RV32` / `-lprintf` / `-lprintfloat`）不在 LIBS**，而是接在链接 recipe
  的 `$(LIBS)` 之后。旧代次（MRS2 1.8.5–2.2.18）无此注入、助手库在 objects.mk——逐字节复现或
  比对 makefile 时按目标代次对齐（MRS3 与 2.3+/2.5 同风格）。
- MRS 生成的 makefile：Windows 按**系统 ANSI 代码页**写盘（zh-CN = GBK），Linux/macOS 没有
  ANSI 代码页（通常为 UTF-8）；配方里的字面 `$` 必须写成 `$$`
  （make 先展开 `$` 序列再交给 shell；但 make 自动变量 `$@ $< $^ $* $?` 与用户写的 `$(VAR)`
  不得转义——`-Wa,-adhlns="$@.lst"` 被写成 `$$@` 后 shell 看到空值，清单静默失效）。
  路径字符能否编译要分层判定（make 规则词 / 引号参数 / 无引号展开三层），实测矩阵见下节。

## 构建输出目录里到底有什么（产物清单与归属判定）

配置名即输出目录名（默认 `obj/`，`dbg/` 等亦然），MRS 构建会在其中落下：

- **生成器产物**：`makefile` / `sources.mk` / `objects.mk` / 各源码目录镜像的 `subdir.mk`；
- **目标文件与依赖**：镜像子目录里的 `*.o`、`*.d`；
- **最终产物**：`<artifactName>.<ext>`（默认 elf，另可 hex/bin）；静态库是 `lib<名>.a`；
- **可选中产物**：汇编清单 `*.lst`（`-Wa,-adhlns`）、链接映射 `*.map`（linkerMapName）、
  静态栈用量 `*.su`（`-fstack-usage`）、Print Size 报告 `*.siz`（尺寸步骤开启时）；
- **历史遗留**：烧录脚本 `mrs2_flash.cfg`（旧工具链写入，新构建不再生成、也不自动清理）。
- **Print Size 与 `.siz` 保护**：MRVC V0.3.8+ 将 Print Size 目标改为 `.PHONY: mrvc-print-size` 且不从 `clean`/清理中删除 `.siz` 报告（清理升级前的旧 makefile 时自动附加 `SECONDARY_SIZE=` 保护已有 `.siz`）。
- **Pre-build / Post-build 执行顺序**：配置了 `prebuildStep` 时应生成独立 `.PHONY: pre-build` 目标并在 `all:` 中串行先于 `main-build` 执行（且 pre-build 命令本体不加 `-` 前缀，避免脚本失败被吞仍继续编译链接）；`postbuildStep` 挂在 `main-build` 链接与二级产物完成之后。
- **构建输出写入历史（`.vscode/mrvc/output-history.json`）与共享目录保留并集**：首次生成或构建后在输出目录外记录 SHA-256 摘要（通过跨进程锁与同目录 `.gitignore` 忽略 `output-history.json`/`output-history.lock`/`output-history.lock.stale.*`；`.gitignore` 写入确认失败时 fail-closed 拒写，history 损坏/版本不符时拒删）。删除阶段若文件在 disk 上与历史 SHA-256 不符说明已被外部修改，应保留并拒绝整目录删除；执行 `scope:"active"` + `keepImages` 时，必须合并所有**折叠后共享同一物理输出目录**配置的 `imageKeepNames`，避免误删兄弟配置的 `.hex`/`.bin`。
- **单文件编译目标与多字符 C++ 后缀**：`.cpp/.cxx/.cc/.cp/.c++` 支持**任意大小写拼写变体**（同目录混用时 make 变量自动去重，而 `.c`/`.C`、`.s`/`.S` 保持大小写敏感）。无 shell 直接 `spawn` make 时传未加引号的原始 `<dir>/<base>.o`（不套引号、不翻倍 `%`）；仅写入 `.cmd`/`sh` 包装脚本时才按 shell 规则加引号。

判定"目录里的文件是不是构建产物"时**不能只看后缀**：

- 后缀可编译的文件（例如有人把 `.c` 放进输出目录）**仍是产物身份**——输出目录不是源码树，
  不要按后缀给它挂上"可编译/可排除"的语义；
- 输出目录排除只限定在**工程根顶层配置目录**（以及**指向子工程的链接目录顶层配置目录**），**不**误伤 `User/obj/` 等源码子目录，且路径校验区分目录/文件（根级同名源文件如 `board.c` 不会因为恰好与某非活动配置同名而被拒）；
- 强证据是**生成器 makefile 的文件头 + 该配置的目标名（outputPrefix+targetName）在 makefile
  中的引用**；`.hex`/`.bin`/`.a` 只算"已知但非证据"（导入工程把出厂固件、供应商库放进同名
  目录的形态很常见）；
- **同名或折叠同名配置共享同一输出目录**（MRS 按配置下标构建、目录名按配置名，Windows 上 `obj` 与 `Obj` 也会折叠到同一物理目录）——清理/统计/保留镜像时都要按物理目录合并。
- **非活动配置的输出目录同样是输出目录**，不是普通源码文件夹。

## 路径字符与 recipe 执行 shell（逐字符实测矩阵）

**recipe 走 sh，不走 cmd.exe**：MRS2 的 make bundle（`others\Build_Tools\Make\bin\`：make.exe +
sh.exe + rm/mkdir/echo/busybox）里，Windows 版 GNU make 在 PATH 上找到 sh.exe 时用 **sh 执行
recipe**（找不到才退回 cmd.exe）。命令行复现构建时把 `工具链\bin; Make\bin; %PATH%` 注入
PATH 即复刻 MRS2/MRVC 构建环境。判定路径字符时，判的是"make 规则词 + sh 展开"两层，不是
cmd 语义。

**make 规则词（target/prereq）字符语义**：

- 规则中用户路径/文件名转义：除了 `$`→`$$` 与空格→`\ `，文件名/目录名中的 `#` 也必须转义为 `\#`（否则 `sources.mk`/`subdir.mk` 从 `#` 起被当成注释截断）；`artifactName` / `outputPrefix`（build identity）应拦截 `#`、`%`、`:`、路径分隔符与 shell 元字符；
- **裸 `${project}` 与相对路径宏**：`${project}` 与 `${project}/` 本身代表工程根，不要把字面 `${project}` 留在路径尾端。
- `%` 在非模式规则的规则词中是**字面量**（只有模式规则里才是通配符）；
- `[` 在 prereq 中触发 glob，但**匹配不到文件时保持字面量**——随工程根出现通常无害；作为
  USER_OBJS 这类恰好能匹配别处的独立词才致命（`[12]` 静默 glob 到别的目录链错对象）；
- `&` `(` `)` `'` 对 make 层无害，问题只在 sh **无引号展开**层。

**实测矩阵**（真实 EVT 带链接工程逐字符复制改名 + 安装自带的 make 实编，六轮
对抗性评审定版；MRVC 0.2.1 按此实现并带永久回归）：

| 位置 | 支持 | 拒绝 |
|---|---|---|
| 工程根（含链接目录的工程） | `% ( ) & @ ! , ~ '` | `;` `#` 反引号 |
| 工程根（无链接目录工程） | 上述全部，另加 `;` `#` | 反引号 |
| Other Objects（USER_OBJS） | — | `;` `#` 反引号 `& ( ) '` `[ ]` |
| 库名（LIBS） | 仅 `A-Za-z0-9._+-` | 其余全部 |
| 源文件名（Windows 矩阵） | — | `( ) ; #` 反引号（EVT 全系无此命名，不在支持范围；POSIX 上 `( )` 合法） |

原理：工程根字符只出现在**相对 prereq** 和**引号包裹的绝对旗标参数**（`-I"path"`/`-T"path"`）
里，永远不进规则词——所以 `(` `)` `;` `#` 都能活（EVT 发布目录带括号如
`CH5xxEVT_Vx.y_(YYYYMMDD)` 型的带括号发布目录是合法可编译的）。链接目录的文件规则用**绝对路径 prereq**（MRS2
同款），根路径字符随之进规则词——`;` `#` 在此不可表达，MRS2 自己也构建失败，且其生成器会把
根路径里的 `#` **误改写成 `%`** 产出错误路径。**反引号是唯一全通道拒绝的字符**：sh 在双引号
内仍做命令替换（报 `EOF in backquote substitution`），连引号包裹的 include 路径里带一个反引号
都救不了，库名/旗标/文件名/Build Steps 任何通道出现都要拒绝。

**cmd.exe 包装层**（自己写 .cmd 调 make 时）：`%` 要写成 `%%`；`!` 只在**延迟展开关闭**时安全
——父环境经注册表 AutoRun 或 `cmd /v:on` 开启延迟展开会吞掉路径里的 `!`，.cmd 首行
`setlocal DisableDelayedExpansion` 兜底；.cmd 文件按系统 ANSI 码页解析（含中文用户名的机器，
`%TEMP%` 记录文件路径非 ASCII）。构建日志看不出实际命令行时用 `make -n -B all` 干跑——
MRS2/MRVC 的 recipe 带 `@` 静默，干跑打印全部实际命令（链接/objcopy/size 全覆盖）。

## Linux / macOS 构建（POSIX）

- **环境**：PATH 分隔符是 `:`（`<工具链>/bin:<res>/others/Build_Tools/Make/bin:$PATH`）；
  IDE 自带 make，纯工具链包用系统 GNU make（`make --version` 确认不是 BSD make）。工具链/
  openocd/make 都是裸名，无 `.exe`；从 zip 或 Windows 拷贝后先 `chmod +x`。
- **recipe 仍由 sh 执行**（GNU make 默认 `/bin/sh`），make 规则词限制与反引号命令替换仍然成立；
  但 **cmd.exe 包装层的三个坑在 POSIX 不存在**（`%`→`%%`、`!` 延迟展开、ANSI 码页写记录）。
- **路径字符**：上面的逐字符矩阵是 Windows make bundle 实测。POSIX 上跨平台成立的硬限制是
  `;` `#` 在规则词中不可表达、反引号在双引号内仍做命令替换；`( ) & '` 只在 sh 无引号展开时
  有风险（POSIX 文件名允许这些字符，写进无引号 recipe 仍要引用/转义）；盘符/反斜杠结论不适用。
  带空格/括号的路径用引号包住即可，不要照搬 Windows 的"括号必败"结论。
- **实时日志包装**（需要时）：单 bash 脚本，`make 2>&1 | tee log`，退出码取 `${PIPESTATUS[0]}`；
  干跑 `make -n -B all >> log` 只进记录；脚本开头 `mkdir -p` 自建日志目录（对临时目录清理免疫）。
  `set -o pipefail` 也可，但 `PIPESTATUS` 能精确保留 make 的退出码。
- **跨平台拷来的工程**：`.cproject` / `.template` / `.launch` 里的 `C:\...`、反斜杠路径在
  POSIX 不会解析；先改成 `${workspace_loc}`、相对路径或 POSIX 绝对路径。makefile 的 CRLF
  通常无害，但 recipe 里的 `\r` 会被 shell 当成参数尾字符（`command not found` 带怪后缀），
  必要时转 LF。
- 直接配方里的 `\` 路径分隔符与 `.exe` 后缀在 POSIX 换成 `/` 与裸名（gcc/gdb/objcopy 同）。

## 直接编译配方（与 MRS2/MRS3 等价的命令行）

单文件编译（C 源，RISC-V）：

```
<工具链>\bin\riscv-wch-elf-gcc -march=rv32imacxw -mabi=ilp32 -msmall-data-limit=8
  -msave-restore -fmax-errors=20            ← MRS2 2.x 风格固定加
  -Os -fmessage-length=0 -fsigned-char -ffunction-sections -fdata-sections -fno-common
  [-std=gnu99] [-Wall ...] [-g]
  -I<工程>\Debug -I<工程>\Core ...           ← .cproject include.paths，宏已解析
  [-D宏...]
  -c User/main.c -o obj/User/main.o
```

汇编源（.S）：同上，另加 `-x assembler-with-cpp`（当 `assembler.usepreprocessor=true`，MRS2
模板默认 true），include 用 `assembler.include.paths`。

链接：

```
riscv-wch-elf-gcc -march=... -mabi=...
  -T Ld/Link.ld -nostartfiles --specs=nano.specs --specs=nosys.specs
  -Xlinker --gc-sections
  obj/***.o          ← 全部目标文件
  [-L<路径>] [-l<库>...] [额外.o]
  -lm
  -o obj/<工程名>.elf
```

产物（按 addtools 开关）：`objcopy -O ihex <elf> obj/<名>.hex`、`objcopy -O binary <elf>
obj/<名>.bin`、`objdump -d -C -x <elf> > obj/<名>.lst`、`size <elf>`（Berkeley 格式）。

### -march 与 -mabi 组装规则（按序拼接）

- **`-march`**（跟随 `target.isa.fp`，与 `target.abi.fp` 独立）：基座（`isa.base` 枚举，如 `rv32i`）→ `m`（multiply）→ `a`（atomic）→ 浮点扩展（`target.isa.fp`：`single` 加 `f`，`double` 加 `fd`，`quad` 加 `fdq`）→ `c`（compressed）→ XW / 扩展：
  - GCC8：直接接 `xw` → `rv32imacxw`
  - GCC12/GCC15：接 `_xw`；且 `rvb` → `_zba_zbb_zbc_zbs`、`zmmul` → `_zmmul`
- **`-mabi`**（跟随 `target.abi.fp`，与 `target.isa.fp` 独立）：`target.abi.integer`（`ilp32` / `ilp32e` / `lp64`）+ 浮点后缀（`target.abi.fp`：`single` 加 `f`，`double` 加 `d`；例如 `ilp32` + `double` → `ilp32d`，**不是** `ilp32fd`）。
其余 target 旗标（`readTargetProcessor` 语义）：`-mtune=<tuning>`（default 省略）、
`-mcmodel=med<any>`（code_model 非 default 时）、`-msmall-data-limit=<N>`（默认 8）、
`-mstrict-align`/`-mno-strict-align`（align=strict/nostrict）、`-msave-restore`（模板默认 true）。

### 宏解析

`-I`/`-L`/`-T` 项的取值：剥字面引号 → `${workspace_loc:/${ProjName}/X}` → `<工程根>/X` →
转正斜杠、盘符小写（MRS2 2.x 风格）→ **目录不存在则丢弃该 -I**（MRS 同款行为，FreeRTOS
工程少一条 -I 是正常的）。`-D` 值原样保留（可能含字面引号，如 `-DSTR="abc"`）。

## 与 IDE 输出的差异（何时必须用 IDE 产物）

手动组装的目标是"命令行可复现、产物可烧录"，与 CDT makefile 的差异：

| 项 | CDT（MRS2/MRS3） | 手动组装 |
|---|---|---|
| 目标文件布局 | obj/<子目录>/<名>.o，同名 .c 靠 CDT 去重 | 自定（建议 obj/<相对路径>.o，天然无同名冲突） |
| 字节级 makefile | 逐字节复刻 1.9.2/2.1.0 金标 | 不经 makefile |
| 预定义宏继承 | 无（模板不加 -D） | 同 MRS2（读 .cproject defs） |
| .cpp / C++ 工程 | cxx nature 驱动 | 同（.cproject 有 cpp 段则启用） |

需要与 IDE 字节一致（比如比对行为差异）时，用 MRS2 IDE 或 MRVC 插件构建，不要混用两套
产物目录（先 clean 再切工具）。`show --json` 输出的 flags 是组装参考，但其对 CDT 语义的
覆盖是精简版——复杂工程（FPU/特殊宏/多配置）以 MRS2/MRVC 产物为准。

## 静态栈/调用分析（MRS2 闭源功能的开源替代）

编译时追加 `-fstack-usage`（每个 .c 旁生成 .su：函数栈用量）与
`-fdump-rtl-expand -fdump-rtl-expand=<路径>`（RTL dump，调用图数据源）。

- **RTL dump 函数头真实格式**：`;; Function main (main, funcid=1)`——解析 caller 名必须截断
  括号部分（只取 `;; Function ` 到首个 `(` 之前），否则拿到 `main (main, funcid=1)`。
- call 行里被调者取 `symbol_ref("名字")` 的第一个引号串；函数指针调用行没有 symbol_ref、
  行尾带 `"文件名":行:列` 位置串，需要排除。
- 汇编清单开关（`asmlisting` 类选项）生成 `-Wa,-adhlns="$@.lst"`——其中 `$@` 是 **make 自动
  变量**，只在 CDT makefile 里有效；自己做构建时直接写 `-Wa,-adhlns=obj/xx.lst`。

## 常见构建失败速查

| 现象 | 原因 |
|---|---|
| `riscv-none-embed-gcc: not found` | .cproject prefix 与所选工具链代际不符（GCC8=riscv-none-embed-，GCC12=riscv-wch-elf-，GCC15=riscv32-wch-elf-） |
| `No rule to make target` | 链接工程根/链接目录含 `;` `#`（绝对 prereq 进规则词，MRS2 同败且把 `#` 误写成 `%`）；或源文件名含 `(` `)` `;` `#` 或空格（规则词层无法表达）。工程根本身含 `( ) ; % #` 不是原因 |
| 链接 undefined reference 到外设函数 | 该外设 .c 被 StdPeriphDriver entry 的 excluding 裁掉了（CH58x 常见，属预期裁剪） |
| include 找不到 | `${workspace_loc:/其他工程/...}` 指错根；或 include 目录不存在被静默丢弃 |
| `fatal error: CH58x_common.h: No such file` | EVT 例程被单独拷出、脱离同级 `EXAM/SRC/`（`.project` 的 `PARENT-1-PROJECT_LOC/SRC/...` 链接断）；连同 `SRC/` 一起拷或改写链接 |
| 中文路径乱码/打不开文件 | 构建脚本按错误编码写盘（Windows 应 ANSI/GBK，POSIX 应原编码/UTF-8）；OpenOCD cfg 里应正斜杠 |
| makefile 里 `$@` 变成 `$$@` | 把 make 自动变量也做了 `$`→`$$` 转义（只应转义用户路径里的 $） |
| `make: command not found` / 找不到 make | 纯工具链包（`MRS_Toolchain_*`）没有自带 make；安装系统 GNU make 并加入 PATH |
| `Permission denied` 执行 gcc/make/openocd | 从 zip/Windows 拷贝丢了可执行位；`chmod +x` |
| `Bad CPU type in executable` / `Exec format error` | 架构不符：Intel Mac 装 arm64 MRS3、用 V2.4 mac 包的 GCC12/15（arm64）、或把 Linux 包拷到 mac；按 install-layout.md「架构门禁」换包/换工具链 |
| `libncurses.so.5` / `libtinfo.so.5` 找不到 | Linux MRS3 的 `beforeinstall/` 带 `libncurses.so.5.9`/`libtinfo.so.5.9`；装系统 libncurses5/libtinfo5，或 `LD_LIBRARY_PATH` 指向 beforeinstall |
| POSIX 下 `riscv-wch-elf-gcc: command not found` | PATH 没加 `<工具链>/bin`，或文件没有执行位；POSIX 用裸名，不要补 `.exe` |
| `$'\r': command not found` | Windows 换行进了 recipe；把 makefile 转成 LF |
