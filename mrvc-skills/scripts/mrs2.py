#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mrs2.py — MounRiver Studio 2/3 (MRS2/MRS3) 工程命令行工具（无需 IDE）。

子命令:
  find      递归发现工程 (.wvproj/.project) 与 solution (.wvsln)
  show      解析一个工程的全部配置并输出摘要（含路径字符可构建性警告）
  toolchain 列出安装目录里的工具链 (Toolchain/sub_manifest.json)
  chips     扫描芯片库 (SDK/default) 的系列/型号/下载地址/能力
  sln       解析 .wvsln solution 文件

环境: Windows / Linux / macOS。MRS2 与 MRS3 的 IDE 目录同构；非 Windows 的 MRS2 代官方包
是纯工具链（MRS_Toolchain_*，顶层 Toolchain/ + OpenOCD/，无 IDE、无 SDK、无自带 make），
完整 IDE 只有 MRS3。路径来源按优先级：
--mrs2 <安装根或工具链根> → 环境变量 MRS2_HOME / MRS3_HOME → 本机惯例位置
(Windows C:\\MounRiver\\MounRiver_Studio2 / MounRiver_Studio3；Linux
/usr/share/MRS3/MRS-linux-x64；macOS /Applications/MounRiver Studio 3.app)。
都不存在时报错并提示"需已安装 MRS2/MRS3 或解包工具链包、请提供路径"。
Python 3.8+，仅标准库。工具链/OpenOCD 均来自定位到的安装目录。
"""
import argparse
import codecs
import json
import locale
import os
import re
import subprocess
import sys
import time

try:  # 防止 GBK 控制台打印中文/特殊字符时崩溃（不改变终端编码）
    sys.stdout.reconfigure(errors='replace')
    sys.stderr.reconfigure(errors='replace')
except Exception:
    pass

SRC_C = {'.c'}
SRC_CPP_LOWER = {'.cpp', '.cxx', '.cc', '.cp', '.c++'}
SRC_ASM = {'.s', '.S'}


def classify_source_ext(name):
    """源文件语言判定：.c/.C 与 .s/.S 区分大小写；多字符 C++ 后缀支持任意大小写变体。"""
    ext = os.path.splitext(name)[1]
    if ext in SRC_C:
        return 'c'
    if ext == '.C' or ext.lower() in SRC_CPP_LOWER:
        return 'cpp'
    if ext in SRC_ASM:
        return 'asm'
    return None
HIDDEN_PREFIX = '.'
BUILD_DIR_NAMES = {'obj'}  # 配置名会在解析后补充；此处是兜底

ANSI = 'mbcs' if os.name == 'nt' else locale.getpreferredencoding(False)


# ---------------------------------------------------------------- encoding

def read_text(p):
    """读文本：BOM → UTF-8 → GBK 兜底（.template/.wvsln 中文现实）。"""
    with open(p, 'rb') as f:
        b = f.read()
    if b.startswith(codecs.BOM_UTF8):
        return b.decode('utf-8-sig')
    try:
        return b.decode('utf-8')
    except UnicodeDecodeError:
        return b.decode('gbk', errors='replace')


def write_ansi(p, s):
    """写 MRS2 域文件（.template/cfg/makefile）：Windows 用系统 ANSI 代码页（zh-CN=GBK）；
    Linux/macOS 没有 ANSI 代码页，用 locale 编码（通常 UTF-8）。跨平台拷来的 GBK 文件
    不要用它覆写——先按 read_text 的探测结果选编码。"""
    os.makedirs(os.path.dirname(p) or '.', exist_ok=True)
    with open(p, 'w', encoding=ANSI, newline='') as f:
        f.write(s)


# ---------------------------------------------------------------- install

IS_WIN = os.name == 'nt'
EXE = '.exe' if IS_WIN else ''
LAYERS = ('win32', 'linux', 'darwin')


def host_platform():
    """本机平台（与 MRS 的平台层目录同名）。"""
    if sys.platform.startswith('win'):
        return 'win32'
    if sys.platform == 'darwin':
        return 'darwin'
    return 'linux'


def conventional_installs():
    """本机平台的惯例安装位置（纯工具链包没有惯例位置，只能显式提供/环境变量）。"""
    host = host_platform()
    if host == 'win32':
        return [r'C:\MounRiver\MounRiver_Studio2', r'C:\MounRiver\MounRiver_Studio3']
    if host == 'darwin':
        return ['/Applications/MounRiver Studio 3.app']
    return ['/usr/share/MRS3/MRS-linux-x64']


class Mrs2Install:
    """一个 IDE 安装或纯工具链根。

    经典 IDE（MRS2 / MRS3 ≤ 3.1.0）：root 是安装根；res = app_res = <root>/resources/app/resources/<layer>；
    macOS 的 root 可以是 .app 本身（res 在 Contents/Resources/app/resources/darwin）。
    MRS 3.2.0+ Windows 拆分布局（layout='mrs3.2'）：root 是安装根（含 IDE/ 与 MRSResources/）；
    ide_root = <root>/IDE；app_dir = <ide_root>/resources/app；app_res = <app_dir>/resources/<layer>
    （含 others/Build_Tools/Make/bin）；res = <root>/MRSResources（含扁平化 components/WCH/）。
    纯工具链：root = res = 解包根（顶层 Toolchain/ + OpenOCD/，无 SDK/无 make）。
    """

    def __init__(self, root, res, flavor='unknown', label='MounRiver Studio',
                 layer='', kind='ide', app_dir=None, mrs_version='',
                 ide_root=None, app_res=None, layout='', comp_folder='components'):
        self.root = root                       # IDE 安装根 / 纯工具链根
        self.ide_root = ide_root or root       # IDE 本体根（MRS 3.2.0+ 为 <root>/IDE）
        self.res = res                         # 组件资源根（经典=平台层，MRS 3.2.0+=MRSResources，纯工具链=根）
        self.app_res = app_res or res          # IDE 平台资源层（others/Build_Tools/Make 所在）
        self.layer = layer                     # win32 / linux / darwin；纯工具链为空
        self.kind = kind                       # ide / toolchain
        self.layout = layout or ('classic' if kind == 'ide' else '')
        self.flavor = flavor                   # mrs2 / mrs3 / unknown
        self.label = label                     # 品牌全名（product.json 的 nameShort）
        self.mrs_version = mrs_version         # 精确版本（优先 update/version.txt，回退 product.json mrsVersion）
        self.app_dir = app_dir or os.path.join(self.ide_root, 'resources', 'app')
        if kind == 'toolchain':
            self.toolchain_dir = os.path.join(root, 'Toolchain')
            self.openocd_bin = os.path.join(root, 'OpenOCD', 'OpenOCD', 'bin')
            self.sdk_dir = ''
            self.wch_others = ''
            self.make_bin = ''
        else:
            wc = os.path.join(res, comp_folder, 'WCH')
            self.toolchain_dir = os.path.join(wc, 'Toolchain')
            self.openocd_bin = os.path.join(wc, 'OpenOCD', 'OpenOCD', 'bin')
            self.sdk_dir = os.path.join(wc, 'SDK', 'default')
            others_dir = os.path.join(wc, 'Others')
            self.wch_others = others_dir if os.path.isdir(others_dir) else wc
            self.make_bin = os.path.join(self.app_res, 'others', 'Build_Tools', 'Make', 'bin')

    @property
    def win32(self):
        """兼容旧输出：资源层目录（不再限定 win32）。"""
        return self.res

    def __str__(self):
        return self.res


def _read_mrs_exact_version(app_dir):
    """读取 MRS 官方精确版本（extensions/mrs-team.mrs-vscode/update/version.txt）。"""
    if not app_dir:
        return ''
    vp = os.path.join(app_dir, 'extensions', 'mrs-team.mrs-vscode', 'update', 'version.txt')
    if not os.path.isfile(vp):
        return ''
    try:
        raw = read_text(vp).strip()
        if not raw:
            return ''
        if raw.startswith('{'):
            j = json.loads(raw)
            v = j.get('version')
            if isinstance(v, str) and v.strip():
                return v.strip()
        m = re.search(r'(\d+\.\d+(?:\.\d+)?)', raw)
        return m.group(1) if m else ''
    except Exception:
        return ''


def _path_within_parent(child_path, parent_path):
    """判断 child_path 是否位于 parent_path 目录内部（Windows 大小写不敏感）。"""
    c = os.path.normcase(os.path.abspath(child_path))
    p = os.path.normcase(os.path.abspath(parent_path))
    if c == p:
        return True
    sep = '' if p.endswith(os.sep) else os.sep
    return c.startswith(p + sep)


def _resolve_split_external_resources(ide_root, parent_root=None):
    """解析 MRS 3.2.0+ Windows 拆分布局（IDE/registry.json 与同级 MRSResources/）。
    返回 (ext_res_dir, comp_folder) 或 None。"""
    comp_folder = 'components'
    reg_ext = None
    reg_path = os.path.join(ide_root, 'registry.json')
    if os.path.isfile(reg_path):
        try:
            j = json.loads(read_text(reg_path))
            cf = j.get('components_folder')
            if isinstance(cf, str) and cf.strip():
                comp_folder = cf.strip()
            ep = j.get('external_resources_path')
            if isinstance(ep, str) and ep.strip():
                ep = ep.strip()
                reg_ext = os.path.normpath(ep) if os.path.isabs(ep) else os.path.normpath(os.path.join(ide_root, ep))
        except Exception:
            pass

    def _check(ext_dir, cf):
        if os.path.isfile(os.path.join(ext_dir, cf, 'WCH', 'manifest.json')):
            return ext_dir, cf
        return None

    sibling_hit = None
    if parent_root:
        sib = os.path.join(parent_root, 'MRSResources')
        sibling_hit = _check(sib, comp_folder)
        if not sibling_hit and comp_folder != 'components':
            sibling_hit = _check(sib, 'components')

    if reg_ext:
        reg_hit = _check(reg_ext, comp_folder)
        if reg_hit:
            # 目录整体迁移后 registry.json 若仍指向旧盘，优先同级 MRSResources
            if sibling_hit and parent_root and not _path_within_parent(reg_ext, parent_root):
                return sibling_hit
            return reg_hit
    return sibling_hit


def detect_flavor(root, app_dir=None, ide_root=None):
    """代次判定。优先读取 extensions/mrs-team.mrs-vscode/update/version.txt 的精确版本号，
    结合 product.json 的 mrsVersion / nameShort 及启动器名兜底（与 MRVC toolchain.ts 一致）。
    返回 (flavor, label, mrs_version)。"""
    label = ''
    version = ''
    exact_ver = _read_mrs_exact_version(app_dir)
    candidates = []
    if app_dir:
        candidates.append(os.path.join(app_dir, 'product.json'))
    for base_root in (ide_root, root):
        if not base_root:
            continue
        candidates += [
            os.path.join(base_root, 'resources', 'app', 'product.json'),
            os.path.join(base_root, 'Contents', 'Resources', 'app', 'product.json'),
        ]
    seen = set()
    for pj in candidates:
        norm_pj = os.path.normcase(os.path.abspath(pj))
        if norm_pj in seen or not os.path.isfile(pj):
            continue
        seen.add(norm_pj)
        try:
            j = json.loads(read_text(pj))
            label = (j.get('nameShort') or '').strip()
            prod_ver = (j.get('mrsVersion') or '').strip()
            version = exact_ver or prod_ver
            major = version.split('.', 1)[0]
            if major in ('2', '3'):
                return 'mrs' + major, label or 'MounRiver Studio ' + major, version
            branding = ((j.get('nameShort') or '') + ' ' + (j.get('applicationName') or '')).lower()
            if re.search(r'studio\s*3|studio-3', branding):
                return 'mrs3', label or 'MounRiver Studio 3', version
            if re.search(r'studio\s*2|studio-2', branding):
                return 'mrs2', label or 'MounRiver Studio 2', version
        except Exception:
            pass                               # 坏 product.json → 走启动器兜底
    if not version and exact_ver:
        version = exact_ver
        major = version.split('.', 1)[0]
        if major in ('2', '3'):
            return 'mrs' + major, label or 'MounRiver Studio ' + major, version
    names = set()
    for base_root in (ide_root, root):
        if not base_root:
            continue
        try:
            names |= {f.lower() for f in os.listdir(base_root)}
        except OSError:
            pass
    if 'mounriver studio 3.exe' in names or 'mounriver-studio 3' in names:
        return 'mrs3', label or 'MounRiver Studio 3', version
    if 'mounriver studio 2.exe' in names or 'mounriver-studio 2' in names:
        return 'mrs2', label or 'MounRiver Studio 2', version
    return 'unknown', label or 'MounRiver Studio', version


def _detect_ide_layout(ide_root, parent_root=None):
    """检查一个 IDE 根是否为 MRS 3.2.0+ 拆分布局（IDE/ + MRSResources/）。"""
    app_dir = os.path.join(ide_root, 'resources', 'app')
    if not os.path.isdir(app_dir):
        return None
    ext = _resolve_split_external_resources(ide_root, parent_root=parent_root)
    if not ext:
        return None
    ext_res, comp_folder = ext
    layer = 'win32'
    for cand in LAYERS:
        if os.path.isdir(os.path.join(app_dir, 'resources', cand)):
            layer = cand
            break
    app_res = os.path.join(app_dir, 'resources', layer)
    install_root = parent_root if (parent_root and os.path.normcase(os.path.basename(ide_root)) == 'ide') else ide_root
    return 'ide', install_root, ext_res, layer, app_dir, ide_root, app_res, 'mrs3.2', comp_folder


def locate_layout(path):
    """从一个路径认出 IDE / 纯工具链布局（允许用户指到深层目录，兼容经典与 MRS 3.2.0+ 拆分目录）。

    返回 (kind, root, res, layer, app_dir, ide_root, app_res, layout, comp_folder) 或 None：
      kind='ide'       layout='classic'：root=安装根；res=app_res=.../resources/app/resources/<layer>
                       layout='mrs3.2' ：root=安装根；ide_root=<root>/IDE；res=MRSResources；app_res=IDE 平台层
      kind='toolchain' root=res=解包根（Toolchain/sub_manifest.json + OpenOCD/）
    """
    p = os.path.abspath(os.path.expanduser(path))
    if (os.path.isfile(os.path.join(p, 'Toolchain', 'sub_manifest.json'))
            and os.path.isdir(os.path.join(p, 'OpenOCD'))):
        return 'toolchain', p, p, '', p, p, p, '', 'components'
    cur = p
    for _ in range(9):
        # 1) MRS 3.2.0+ 拆分布局：当前目录为安装根（下含 IDE/）或直接指向 IDE/ 目录
        sub_ide = os.path.join(cur, 'IDE')
        if os.path.isdir(sub_ide):
            hit = _detect_ide_layout(sub_ide, parent_root=cur)
            if hit:
                return hit
        if os.path.isdir(os.path.join(cur, 'resources', 'app')):
            parent_of_cur = os.path.dirname(cur)
            hit = _detect_ide_layout(cur, parent_root=parent_of_cur if os.path.normcase(os.path.basename(cur)) == 'ide' else None)
            if hit:
                return hit
        # 2) macOS 经典布局：直接给 .app，或给 .app/Contents（排在通用层探测之前）
        for base, root in ((os.path.join(cur, 'Contents', 'Resources', 'app'), cur),
                           (os.path.join(cur, 'Resources', 'app'), os.path.dirname(cur))):
            res = os.path.join(base, 'resources', 'darwin')
            if os.path.isfile(os.path.join(res, 'components', 'WCH', 'manifest.json')):
                ver = _read_mrs_exact_version(base)
                layout = 'mrs3.2' if (ver and not os.path.isdir(os.path.join(res, 'components', 'WCH', 'Others'))
                                      and os.path.isdir(os.path.join(res, 'components', 'WCH', 'CommunicationLib'))) else 'classic'
                return 'ide', root, res, 'darwin', base, root, res, layout, 'components'
        # 3) 经典单目录布局（MRS2 / MRS3 ≤ 3.1.0，及 Linux/macOS 3.2.0 扁平组件）
        for layer in LAYERS:
            res = os.path.join(cur, 'resources', 'app', 'resources', layer)
            if os.path.isfile(os.path.join(res, 'components', 'WCH', 'manifest.json')):
                app_dir = os.path.join(cur, 'resources', 'app')
                ver = _read_mrs_exact_version(app_dir)
                layout = 'mrs3.2' if (ver and not os.path.isdir(os.path.join(res, 'components', 'WCH', 'Others'))
                                      and os.path.isdir(os.path.join(res, 'components', 'WCH', 'CommunicationLib'))) else 'classic'
                return 'ide', cur, res, layer, app_dir, cur, res, layout, 'components'
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
    return None


def find_install(explicit=None):
    """定位 MounRiver IDE 安装或纯工具链根，按优先级：
    显式路径 → 环境变量 → 本机平台的惯例位置（Windows 仅兜底 MRS2/MRS3 两个默认目录；
    Linux 认 .deb 的 /usr/share/MRS3/MRS-linux-x64；macOS 认 /Applications/...app）。
    纯工具链包没有惯例位置，必须显式提供或设环境变量。全都没有时报错并提示
    "需已安装 MRS2/MRS3 或解包工具链包、请提供路径"，不枚举其他目录。"""
    cands = []
    if explicit:
        cands.append(explicit)
    for var in ('MRS2_HOME', 'MRS3_HOME'):
        if os.environ.get(var):
            cands.append(os.environ[var])
    defaults = conventional_installs()
    cands += defaults
    for c in cands:
        c = os.path.expanduser(c.strip().strip('"'))
        loc = locate_layout(c)
        if not loc:
            continue
        kind, root, res, layer, app_dir, ide_root, app_res, layout, comp_folder = loc
        if kind == 'toolchain':
            return Mrs2Install(root, res, 'mrs2', 'MRS Toolchain (standalone)',
                               layer='', kind='toolchain')
        flavor, label, version = detect_flavor(root, app_dir=app_dir, ide_root=ide_root)
        return Mrs2Install(root, res, flavor, label, layer=layer, kind='ide',
                           app_dir=app_dir, mrs_version=version, ide_root=ide_root,
                           app_res=app_res, layout=layout, comp_folder=comp_folder)
    raise SystemExit(
        '[mrs2] 未找到有效的 MounRiver Studio 安装或工具链包：请先确认已安装 MRS2/MRS3，'
        '或解包 MRS_Toolchain_*；然后用 --mrs2 <安装根/工具链根> 指定'
        '（或设置环境变量 MRS2_HOME / MRS3_HOME）。\n'
        '       已检查: %s\n'
        '       IDE 判定标志: <根>/resources/app/resources/<win32|linux|darwin>/'
        'components/WCH/manifest.json（macOS 在 .app/Contents/Resources/...；'
        'Windows MRS 3.2.0+ 为 <根>/IDE/registry.json + <根>/MRSResources/components/WCH/manifest.json）。\n'
        '       纯工具链判定标志: <根>/Toolchain/sub_manifest.json + <根>/OpenOCD/。\n'
        '       非 2.0.0/3.0.0/3.2.0 的其他版本：可先按所属大版本（MRS2/MRS3）的已知目录结构尝试，'
        '结构对不上时再用上面的判定标志实际探测所需组件。'
        % '；'.join(cands))


# ---------------------------------------------------------------- toolchain

def load_toolchains(inst):
    """解析 Toolchain\\sub_manifest.json → [{name, dir, prefix, gcc, g++, gdb, type, version}]"""
    mf = os.path.join(inst.toolchain_dir, 'sub_manifest.json')
    if not os.path.isfile(mf):
        return []
    out = []
    try:
        data = json.loads(read_text(mf))
    except Exception as e:
        raise SystemExit('[mrs2] 工具链清单解析失败 %s: %s' % (mf, e))
    for d in data.get('details', []):
        tdir = os.path.normpath(os.path.join(inst.toolchain_dir, d.get('path', '.')))
        prefix = d.get('other_tool_prefix', '')
        cc_info = d.get('compiler_c_executable') or {}
        tool_dir = (cc_info.get('folder') or d.get('other_tool_dir') or 'bin').lstrip('./\\')
        cc = cc_info.get('name') or (prefix + 'gcc')
        cpp = (d.get('compiler_cpp_executable') or {}).get('name') or (prefix + 'g++')
        status = d.get('status')
        on_disk = _tool_exists(os.path.join(tdir, tool_dir, cc))
        # MRS 3.2.0 将未下载的可选工具链标为 status < 0（如 -2）：仅当磁盘无编译器时跳过；
        # 若用户随后手动安装使编译器落盘则保留。兼容旧清单省略 status 或 status == 2。
        if isinstance(status, (int, float)) and status < 0 and not on_disk:
            continue
        if status is not None and status != 2 and not on_disk:
            continue
        out.append({
            'name': d.get('name', ''), 'type': d.get('type', ''), 'version': d.get('version', ''),
            'dir': tdir, 'prefix': prefix, 'gcc': prefix + 'gcc' if not cc else cc,
            'gpp': cpp, 'gdb': (d.get('debugger_executable') or {}).get('name') or (prefix + 'gdb'),
            'objcopy': prefix + 'objcopy', 'objdump': prefix + 'objdump',
            'ar': prefix + 'ar', 'size': prefix + 'size', 'label': d.get('label', ''),
            'on_disk': on_disk,
        })
    return out


def select_toolchain(inst, request, proj_prefix=None, rv_gcc=None):
    tcs = load_toolchains(inst)
    if not tcs:
        raise SystemExit('[mrs2] MounRiver 安装里没装任何工具链: %s' % inst.toolchain_dir)
    if request and request.lower() not in ('auto', ''):
        for t in tcs:
            if t['name'].lower() == request.lower():
                return t
        raise SystemExit('[mrs2] 未找到工具链 "%s"；可用: %s' % (request, ', '.join(t['name'] for t in tcs)))
    installed = [t for t in tcs if t.get('on_disk', True)]
    pools = (installed,) if installed else (tcs,)
    def ver_key(t):
        m = re.search(r'(\d+)', t['name'])
        return int(m.group(1)) if m else 0
    # P3-4 / R22-nit-22: 优先按 .cproject 的 target.rvGcc（8/12/15）在已落盘工具链中匹配
    # （已落盘池非空时不回退到未安装清单条目，仅在磁盘无可用工具链时放宽到全清单）
    if rv_gcc:
        want_name = ('GCC%s' % rv_gcc).lower()
        for pool in pools:
            for t in pool:
                if t['name'].lower() == want_name:
                    return t
        rv_prefix_map = {'8': 'riscv-none-embed-', '12': 'riscv-wch-elf-', '15': 'riscv32-wch-elf-'}
        mapped_pref = rv_prefix_map.get(str(rv_gcc))
        if mapped_pref:
            for pool in pools:
                cands = [t for t in pool if t['prefix'].lower() == mapped_pref]
                if cands:
                    return sorted(cands, key=ver_key)[-1]
    # auto：按 .cproject 的 prefix 推断（riscv-none-embed- → GCC8，riscv-wch-elf- → GCC12，riscv32-wch-elf- → GCC15）
    if proj_prefix:
        # 大小写折叠比较（token 与 manifest 拼写可能不一致）；同 prefix 多版本选编号大的
        for pool in pools:
            cands = [t for t in pool if t['prefix'].lower() == proj_prefix.lower()]
            if cands:
                return sorted(cands, key=ver_key)[-1]
    # R22-nit-21: 无 rvGcc 且无 command.prefix 时，与扩展默认 storedPrefix (`riscv-none-embed-`) 对齐
    active_pool = installed or tcs
    default_cands = [t for t in active_pool if t['prefix'].lower() == 'riscv-none-embed-']
    if default_cands:
        return sorted(default_cands, key=ver_key)[-1]
    riscv = [t for t in active_pool if t['type'] == 'RISC-V'] or active_pool
    return riscv[0]


# ---------------------------------------------------------------- XML 工程

try:
    import xml.etree.ElementTree as ET
except ImportError:  # pragma: no cover
    raise SystemExit('[mrs2] 需要 Python 标准库 xml.etree')


def _tail(s):
    return s.rsplit('.', 1)[-1] if s else ''


class Option:
    def __init__(self, el):
        self.el = el
        self.super = el.get('superClass', '')
        self.vtype = el.get('valueType', '')

    def match(self, suffix):
        return self.super.endswith('.' + suffix) if '.' in suffix else self.super.endswith('.' + suffix)


class Project:
    def __init__(self, root):
        self.root = os.path.normpath(os.path.abspath(root))
        if not os.path.isdir(self.root):
            raise SystemExit('[mrs2] 工程目录不存在: %s' % self.root)
        self.marker = None          # 'wvproj' | 'project'
        self.wvproj = None
        for fn in sorted(os.listdir(self.root)):
            if fn.lower().endswith('.wvproj'):
                self.marker, self.wvproj = 'wvproj', fn
                break
        pfile = os.path.join(self.root, '.project')
        if not self.marker and os.path.isfile(pfile):
            self.marker = 'project'
        if not self.marker:
            raise SystemExit('[mrs2] 不是 MRS2 工程（无 *.wvproj / .project 标记）: %s' % self.root)
        self.name = os.path.basename(self.root)
        self.natures = []
        self.linked = {}            # 显示名 → locationURI 原文
        self.is_cpp = False
        if os.path.isfile(pfile):
            self._load_project_file(pfile)
        self.cproject_path = os.path.join(self.root, '.cproject')
        self.opts = []
        self.config_name = 'obj'
        self.config_names = []
        self.artifact_name = '${ProjName}'
        self.artifact_ext = 'elf'
        self.artifact_type = 'exe'
        self.toolchain_super = ''
        self.source_entries = []    # [(name|'root', [tokens])]
        if os.path.isfile(self.cproject_path):
            self._load_cproject()
        self.template_path = os.path.join(self.root, '.template')
        self.template = self._load_template() if os.path.isfile(self.template_path) else {}

    # ---- .project
    def _load_project_file(self, pfile):
        try:
            tree = ET.parse(pfile)
        except ET.ParseError as e:
            raise SystemExit('[mrs2] .project 解析失败（XML 已损坏？）%s: %s' % (pfile, e))
        r = tree.getroot()
        n = r.findtext('name')
        if n:
            self.name = n.strip()
        for nat in r.iter('nature'):
            self.natures.append((nat.text or '').strip())
        # CDT/MRS2 的 C++ nature 真 ID 是 org.eclipse.cdt.core.ccnature；
        # "cxxnature" 不存在（MRS2 自带扩展里没有这个串，只有 bug 版工具写坏的
        # 项目带它）——两者都接受，与 MRS2 的判定对齐，勿只认假 ID。
        self.is_cpp = any(n in self.natures for n in (
            'org.eclipse.cdt.core.ccnature', 'org.eclipse.cdt.core.cxxnature'))
        for link in r.iter('link'):
            nm = (link.findtext('name') or '').strip()
            loc = link.findtext('locationURI') or link.findtext('location') or ''
            if nm:
                self.linked[nm] = loc.strip()

    # ---- .cproject
    def _load_cproject(self):
        try:
            tree = ET.parse(self.cproject_path)
        except ET.ParseError as e:
            raise SystemExit('[mrs2] .cproject 解析失败（XML 已损坏？先备份再检查）%s: %s' % (self.cproject_path, e))
        r = tree.getroot()
        configs = [cfg for cfg in r.iter('configuration') if cfg.get('name')]
        if not configs:
            raise SystemExit('[mrs2] .cproject 中找不到 configuration: %s' % self.cproject_path)
        config = configs[0]
        self.config_names = [cfg.get('name') for cfg in configs]
        self.config_name = config.get('name', 'obj')
        self.artifact_name = config.get('artifactName', '${ProjName}')
        bat = config.get('buildArtefactType', '')
        self.artifact_type = 'staticLibrary' if bat.endswith('staticLibrary') else 'exe'
        tc_el = config.find('.//toolChain')
        self.toolchain_super = (tc_el.get('superClass') or '') if tc_el is not None else ''
        for opt in config.iter('option'):
            self.opts.append(Option(opt))
        for se in config.iter('entry'):
            if se.get('kind') != 'sourcePath':
                continue
            nm = (se.get('name') or '').strip()
            excl = [t for t in (se.get('excluding') or '').split('|') if t]
            self.source_entries.append((nm or 'root', excl))
        self.artifact_ext = ('a' if self.artifact_type == 'staticLibrary'
                             else (self.option_string('buildartifact.extension') or 'elf'))

    # ---- option 访问
    def _find(self, suffix):
        for o in self.opts:
            if o.super.endswith(suffix):
                return o.el
        return None

    def option_bool(self, suffix, default=False):
        el = self._find(suffix)
        if el is None:
            return default
        return el.get('value', '').lower() == 'true'

    def option_string(self, suffix):
        el = self._find(suffix)
        return el.get('value') if el is not None else None

    def option_enum(self, suffix):
        v = self.option_string(suffix)
        return v.rsplit('.', 1)[-1] if v else None

    def option_list(self, suffix):
        el = self._find(suffix)
        if el is None:
            return []
        out = []
        for v in el.findall('listOptionValue'):
            val = v.get('value', '')
            if val:
                out.append(val)
        return out

    def rv_gcc(self):
        v = self.option_string('target.rvGcc')
        if not v:
            return None
        s = v.strip()
        m = re.search(r'rvGcc\.?(\d+)$', s)
        if m:
            return m.group(1)
        return s if re.fullmatch(r'\d+', s) else None

    def prefix(self):
        suffixes = (
            ('cpp.command.prefix', 'c.command.prefix', 'option.command.prefix', '.command.prefix')
            if self.is_cpp
            else ('c.command.prefix', 'cpp.command.prefix', 'option.command.prefix', '.command.prefix')
        )
        for suf in suffixes:
            v = self.option_string(suf)
            if v and v.strip():
                return v.strip()
        return ''

    # ---- .template
    def _load_template(self):
        props = {}
        for line in read_text(self.template_path).splitlines():
            line = line.strip()
            if not line or line.startswith('#') or line.startswith('!'):
                continue
            if '=' in line:
                k, _, v = line.partition('=')
                props[k.strip()] = v.strip()
        return props

    # ---- 路径/宏解析
    def _resolve_link_target(self, loc):
        """解析链接文件夹的 locationURI（PARENT-N / 绝对 / 相对）。"""
        v = (loc or '').strip().strip('"').replace('${ProjName}', self.name)
        m = re.match(r'^PARENT-(\d+)-PROJECT_LOC(?:[/\\](.*))?$', v)
        if m:
            base = self.root
            for _ in range(int(m.group(1))):
                base = os.path.dirname(base)
            return os.path.normpath(os.path.join(base, (m.group(2) or '').replace('/', os.sep)))
        if re.match(r'^[A-Za-z]:[\\/]', v) or v.startswith('\\\\'):
            return os.path.normpath(v)
        return os.path.normpath(os.path.join(self.root, v.replace('/', os.sep)))

    def resolve_value(self, raw):
        """剥引号 + 宏解析 → 绝对路径；不可解析返回 None。

        处理两种 MRS2 现实形式：
        - ${workspace_loc:/${ProjName}/X} —— 替换后首段=工程名，须剥掉（否则多拼一层）
        - ${workspace_loc:/LED/StdPeriphDriver/inc} —— 首段=链接文件夹名时穿透到链接目标
        """
        v = raw.strip()
        if len(v) >= 2 and v[0] == '"' and v[-1] == '"':
            v = v[1:-1]
        v = v.replace('${ProjName}', self.name)
        if v in ('${project}', '${project}/') or re.fullmatch(r'\$\{workspace_loc:/?(?:' + re.escape(self.name) + r')/?\}', v):
            return self.root
        if v.startswith('${project}/'):
            v = v[len('${project}/'):]
        m = re.fullmatch(r'\$\{workspace_loc:/([^}]+)\}', v)
        if m:
            v = m.group(1)
        m = re.match(r'^PARENT-(\d+)-PROJECT_LOC(?:[/\\](.*))?$', v)
        if m:
            base = self.root
            for _ in range(int(m.group(1))):
                base = os.path.dirname(base)
            return os.path.normpath(os.path.join(base, (m.group(2) or '').replace('/', os.sep)))
        if re.match(r'^[A-Za-z]:[\\/]', v) or v.startswith('\\\\'):
            return os.path.normpath(v)
        if '${' in v:
            return None  # 未解析宏（如 workspace_loc 指向其他工程）
        segs = [s for s in v.replace('\\', '/').split('/') if s not in ('', '.')]
        # 首段=工程名：workspace_loc:/<ProjName>/rest → 工程根/rest
        if len(segs) > 1 and segs[0].lower() == self.name.lower():
            segs = segs[1:]
        # 首段=链接文件夹名：穿透到链接目标
        if segs:
            for ln, loc in self.linked.items():
                if ln.lower() == segs[0].lower():
                    target = self._resolve_link_target(loc)
                    return os.path.normpath(os.path.join(target, *segs[1:])) if os.path.isdir(target) else None
        return os.path.normpath(os.path.join(self.root, *segs) if segs else self.root)

    def build_dir(self):
        return os.path.join(self.root, self.config_name)

    def artifact_base(self):
        base = self.artifact_name.replace('${ProjName}', self.name).strip('"')
        return base if base else self.name


# ---------------------------------------------------------------- 扫描

def _strip_paired_quotes(v):
    """只剥成对包裹的首尾引号（保留值内部的字面引号，如 -DNAME="abc"）。"""
    if len(v) >= 2 and v[0] == '"' and v[-1] == '"':
        return v[1:-1]
    return v


def _excluded(rel, tokens):
    """token 语义：含 / 的按前缀，裸 token 匹配直接子项（CDT 语义）。

    win32 上 token 与磁盘拼写可能大小写不一致（MRVC 实测 CH58x_led.c 案例），
    一律折叠比较。
    """
    rel = rel.replace('\\', '/').casefold()
    for tok in tokens:
        tok = tok.replace('\\', '/').casefold()
        if rel == tok or rel.startswith(tok + '/'):
            return True
    return False


def _walk_collect(base, tokens, top_skip_dirs, out, prefix=''):
    try:
        entries = sorted(os.listdir(os.path.join(base, prefix) if prefix else base))
    except OSError:
        return
    for name in entries:
        rel = (prefix + '/' + name) if prefix else name
        full = os.path.join(base, rel.replace('/', os.sep))
        if name.startswith(HIDDEN_PREFIX):
            continue
        is_dir = os.path.isdir(full)
        # 顶层输出目录 / 命名 entry 目录仅跳过顶层目录本身，不误伤 User/obj 或同名源文件
        if prefix == '' and is_dir and name.casefold() in top_skip_dirs:
            continue
        if _excluded(rel, tokens):
            continue
        if is_dir:
            _walk_collect(base, tokens, top_skip_dirs, out, rel)
        else:
            if classify_source_ext(name):
                out.append(rel)


def scan_sources(proj):
    """sourceEntries 语义扫描 → [相对路径]。

    命名 entry 可能是链接文件夹（工程内虚拟目录）：物理目录存在用物理目录，
    否则解析链接目标。相对路径统一以工程根/链接名前缀表示。
    """
    named = {}       # 目录名 → (该 entry 的 excluding tokens, 实际扫描目录)
    root_tokens = []
    for nm, excl in proj.source_entries:
        if nm == 'root':
            root_tokens.extend(excl)
        else:
            phys = os.path.join(proj.root, nm)
            if not os.path.isdir(phys):
                loc = proj.linked.get(nm)
                target = proj._resolve_link_target(loc) if loc else None
                phys = target if (target and os.path.isdir(target)) else None
            if phys:
                cur = named.get(nm)
                named[nm] = (cur[0] + excl if cur else list(excl), phys)
    skip = {n for n, _ in proj.source_entries if n != 'root'} | set(proj.config_names or [proj.config_name or 'obj']) | {'obj'}
    skip_fold = {s.casefold() for s in skip}
    sources = []
    _walk_collect(proj.root, root_tokens, skip_fold, sources)     # 根 entry（含裸排除）
    for d, (toks, phys) in named.items():
        # 命名 entry: excluding 相对该目录；物理目录在工程外时相对路径 = 链接名/...
        base_rel = None
        try:
            base_rel = os.path.relpath(phys, proj.root)
            if base_rel.startswith('..'):
                base_rel = d
            else:
                base_rel = base_rel.replace('\\', '/')
        except ValueError:
            base_rel = d
        sub = []
        _walk_collect(phys, toks, set(), sub)
        prefix = '' if base_rel == '.' else base_rel + '/'
        sources.extend(prefix + s for s in sub)
    return sorted(set(sources))


def infer_flash_address(sources):
    """按源文件名前缀推断下载地址（MRS2 flash.json 规则）。"""
    for rel in sources:
        base = os.path.basename(rel).lower()
        m = re.match(r'^startup_(ch[0-9a-z]+?)[_.]', base) or re.match(r'^(ch[0-9]+[a-z0-9]*?)_', base)
        if not m:
            continue
        chip = m.group(1)
        if chip.startswith('ch564'):
            return '0x08000000'
        if re.match(r'^ch5[6-9]', chip):
            return '0x00000000'
        if re.match(r'^ch(3|6)', chip):
            return '0x08000000'
    return None


# ---------------------------------------------------------------- flags

def is_wch_gcc(name):
    return name in ('GCC8', 'GCC12', 'GCC15')


def march_mabi(proj, tc_name):
    arch = proj.option_enum('target.isa.base') or 'rv32i'
    abi = proj.option_enum('target.abi.integer') or 'ilp32'
    # MRS2 生成器拆双键：-march 跟随 isa.fp（single→f, double→fd, quad→fdq），
    # -mabi 跟随 abi.fp（single→f, double→d；与 src/core/flags.ts 一致，R22-P3-11）
    isa_fp = proj.option_enum('target.isa.fp') or 'none'
    abi_fp = proj.option_enum('target.abi.fp') or 'none'
    isa_fp_s = 'f' if isa_fp.endswith('single') else ('fd' if isa_fp.endswith('double') else ('fdq' if isa_fp.endswith('quad') else ''))
    abi_fp_s = 'f' if abi_fp.endswith('single') else ('d' if abi_fp.endswith('double') else '')
    t = arch
    if arch not in ('rv32g', 'rv64g'):
        if proj.option_bool('target.isa.multiply'):
            t += 'm'
        if proj.option_bool('target.isa.atomic'):
            t += 'a'
        t += isa_fp_s
        if proj.option_bool('target.isa.compressed'):
            t += 'c'
        if is_wch_gcc(tc_name):
            if tc_name in ('GCC12', 'GCC15'):
                if proj.option_bool('target.isa.b'):
                    t += '_zba_zbb_zbc_zbs'
                if proj.option_bool('target.isa.zmmul'):
                    t += '_zmmul'
                if proj.option_bool('target.isa.xw'):
                    t += '_xw'
            elif proj.option_bool('target.isa.xw'):
                t += 'xw'
    mabi = abi + abi_fp_s
    return '-march=' + t, '-mabi=' + mabi


def common_flags(proj, tc_name, for_arm=False):
    if for_arm:
        return []  # ARM 目标选项命名空间不同（gnu arm 插件），此处不生成 target 旗标
    f = list(march_mabi(proj, tc_name))
    tune = proj.option_string('target.tune')
    if tune:
        tune = tune.rsplit('.', 1)[-1].strip()
        if tune and tune.lower() != 'default' and not re.search(r'\s', tune):
            f.append('-mtune=' + tune)
    cm = proj.option_enum('target.codemodel')
    if cm and cm != 'default' and cm != 'any':
        f.append('-mcmodel=med' + cm)
    f.append('-msmall-data-limit=' + (proj.option_string('target.smalldatalimit') or '8'))
    al = proj.option_string('target.align')
    if al:
        al = al.rsplit('.', 1)[-1].lower()
        if al == 'strict':
            f.append('-mstrict-align')
        elif al == 'nostrict':
            f.append('-mno-strict-align')
    f.append('-msave-restore' if proj.option_bool('target.saverestore') else '-mno-save-restore')
    f.append('-fmax-errors=20')  # MRS2 2.x 固定追加
    other = proj.option_string('target.other')
    if other:
        f += other.split()
    # optimization
    lvl = {'none': '-O0', 'optimize': '-O1', 'more': '-O2', 'most': '-O3',
           'fast': '-Ofast', 'debug': '-Og', 'z': '-Oz'}.get(proj.option_enum('optimization.level'), '-Os')
    f.append(lvl)
    for suf, flag in [
        ('optimization.messagelength', '-fmessage-length=0'),
        ('optimization.signedchar', '-fsigned-char'),
        ('optimization.functionsections', '-ffunction-sections'),
        ('optimization.datasections', '-fdata-sections'),
        ('optimization.nocommon', '-fno-common'),
        ('optimization.noinlinefunctions', '-fno-inline-functions'),
        ('optimization.freestanding', '-ffreestanding'),
        ('optimization.nobuiltin', '-fno-builtin'),
        ('optimization.spconstant', '-fsingle-precision-constant'),
        ('optimization.PIC', '-fPIC'),
        ('optimization.lto', '-flto'),
        ('optimization.nomoveloopinvariants', '-fno-move-loop-invariants'),
    ]:
        if proj.option_bool(suf):
            f.append(flag)
    if is_wch_gcc(tc_name):
        if proj.option_bool('optimization.mrs.highcode'):
            f.append('--param=highcode-gen-section-name=1')
        if proj.option_bool('optimization.mrs.asmsoftlib'):
            f += ['-Xassembler', '-wchsoftlib']
        if proj.option_bool('optimization.mrs.pipe'):
            f.append('-pipe')
        if proj.option_bool('optimization.mrs.caret'):
            f.append('-fno-diagnostics-show-caret')
    o = proj.option_string('optimization.other')
    if o:
        f += o.split()
    # warnings
    for suf, flag in [
        ('warnings.syntaxonly', '-fsyntax-only'), ('warnings.pedantic', '-pedantic'),
        ('warnings.pedanticerrors', '-pedantic-errors'), ('warnings.nowarn', '-w'),
        ('warnings.toerrors', '-Werror'), ('warnings.unused', '-Wunused'),
        ('warnings.uninitialized', '-Wuninitialized'), ('warnings.allwarn', '-Wall'),
        ('warnings.extrawarn', '-Wextra'), ('warnings.missingdeclaration', '-Wmissing-declarations'),
        ('warnings.conversion', '-Wconversion'), ('warnings.pointerarith', '-Wpointer-arith'),
        ('warnings.padded', '-Wpadded'), ('warnings.shadow', '-Wshadow'),
        ('warnings.logicalop', '-Wlogical-op'), ('warnings.agreggatereturn', '-Waggregate-return'),
        ('warnings.floatequal', '-Wfloat-equal'),
    ]:
        if proj.option_bool(suf):
            f.append(flag)
    o = proj.option_string('warnings.other')
    if o:
        f += o.split()
    # debug
    dl = proj.option_enum('debugging.level') or 'default'
    skip_fmt = False
    if dl == 'none':
        skip_fmt = True
    elif dl == 'minimal':
        f.append('-g1')
    elif dl == 'max':
        f.append('-g3')
    else:
        f.append('-g')
    if not skip_fmt:
        fmt = {'gdb': '-ggdb', 'stabs': '-gstabs', 'stabsplus': '-gstab+',
               'dwarf2': '-gdwarf-2', 'dwarf3': '-gdwarf-3', 'dwarf4': '-gdwarf-4',
               'dwarf5': '-gdwarf-5'}.get(proj.option_enum('debugging.format'))
        if fmt:
            f.append(fmt)
    o = proj.option_string('debugging.other')
    if o:
        f += o.split()
    if proj.option_bool('debugging.prof'):
        f.append('-p')
    if proj.option_bool('debugging.gprof'):
        f.append('-pg')
    return f


def lang_std(proj):
    """语言标准按工程类型取对应侧（C++ 工程读 cpp.compiler.std，两套值可能不同）。
    枚举尾段是 gnucpp17 形态——真实旗标是 gnu++17（把 cpp 还原成 ++）。"""
    std = proj.option_enum(('cpp' if proj.is_cpp else 'c') + '.compiler.std')
    return ['-std=' + std.replace('cpp', '++')] if std else []


def include_flags(proj, suffix, warn_missing=True):
    out, missing = [], []
    for raw in proj.option_list(suffix):
        p = proj.resolve_value(raw)
        if p is None:
            missing.append(raw + ' (宏不可解析，已丢弃)')
            continue
        if not os.path.isdir(p):
            missing.append(p + ' (不存在，MRS 同样会丢弃)')
            continue
        out += ['-I', p]
    return out, missing


def define_flags(proj, suffix):
    out = []
    for raw in proj.option_list(suffix):
        out.append('-D' + _strip_paired_quotes(raw))
    return out


def linker_flags(proj, tc_name, side=None):
    side = side or ('cpp' if proj.is_cpp else 'c')
    f = []
    for raw in proj.option_list(side + '.linker.scriptfile'):
        p = proj.resolve_value(raw)
        if p:
            f += ['-T', p]
    if proj.option_bool(side + '.linker.nostart'):
        f.append('-nostartfiles')
    if proj.option_bool(side + '.linker.nodeflibs'):
        f.append('-nodefaultlibs')
    if proj.option_bool(side + '.linker.nostdlibs'):
        f.append('-nostdlib')
    if proj.option_bool(side + '.linker.gcsections'):
        f += ['-Xlinker', '--gc-sections']
    if proj.option_bool(side + '.linker.strip'):
        f.append('-s')
    for raw in proj.option_list(side + '.linker.paths'):
        p = proj.resolve_value(raw)
        if p:
            f += ['-L', p]
    for raw in proj.option_list(side + '.linker.flags'):
        if raw:
            f += ['-Xlinker', _strip_paired_quotes(raw)]
    f.append('-Wl,-Map=%s' % os.path.join(proj.build_dir(), proj.artifact_base() + '.map'))
    if proj.option_bool(side + '.linker.cref'):
        f += ['-Xlinker', '--cref']
    if proj.option_bool(side + '.linker.usenewlibnano'):
        f.append('--specs=nano.specs')
    if proj.option_bool(side + '.linker.useprintffloat'):
        f.append('-u _printf_float')
    if proj.option_bool(side + '.linker.usescanffloat'):
        f.append('-u _scanf_float')
    if proj.option_bool(side + '.linker.usenewlibnosys'):
        f.append('--specs=nosys.specs')
    o = proj.option_string(side + '.linker.other')
    if o:
        f += o.split()
    # WCH 专属库
    if is_wch_gcc(tc_name):
        if proj.option_bool(side + '.linker.iqmath'):
            f.append('-lIQmath_RV32')
        picolibc = proj.option_enum(side + '.linker.picolibc') or 'disabled'
        if picolibc == 'disabled':
            if proj.option_bool(side + '.linker.printf'):
                f.append('-lprintf')
            if proj.option_bool(side + '.linker.printfloat'):
                f.append('-lprintfloat')
    libs = [_strip_paired_quotes(v) for v in proj.option_list(side + '.linker.libs')]
    return f, (libs or ['m'])


# ---------------------------------------------------------------- 芯片库

def scan_chipdb(inst):
    db = {'available': bool(inst.sdk_dir) and os.path.isdir(inst.sdk_dir), 'series': []}
    if not db['available']:
        db['reason'] = ('纯工具链包不含 SDK/芯片库（顶层只有 Toolchain/ + OpenOCD/）；'
                        '请指向完整 IDE 安装（Linux/macOS 用 MRS3，Windows 用 MRS2/MRS3）')
        return db
    # P3-4: 对齐 src/core/chipdb.ts，RISC-V 优先于 ARM，防止 CH56X/CH57X 同名系列被 ARM(id=0) 遮蔽
    arch_dirs = sorted(
        os.listdir(inst.sdk_dir),
        key=lambda a: (0 if a.lower() == 'risc-v' else (1 if a.lower() == 'arm' else 2), a.lower()),
    )
    for arch in arch_dirs:
        archp = os.path.join(inst.sdk_dir, arch)
        if not os.path.isdir(archp):
            continue
        for series in sorted(os.listdir(archp)):
            sp = os.path.join(archp, series)
            if not os.path.isdir(sp):
                continue
            info = {'arch': arch, 'series': series, 'mcu_type': series, 'address': '', 'chip_id': None,
                    'caps': {}, 'models': [], 'toolchain_default': '', 'abis': {}}
            for rtos in sorted(os.listdir(sp)):
                rp = os.path.join(sp, rtos)
                if not os.path.isdir(rp):
                    continue
                fj = os.path.join(rp, '%s-flash.json' % series)
                if os.path.isfile(fj):
                    try:
                        d = json.loads(read_text(fj))
                        info['mcu_type'] = d.get('type', series)
                        info['address'] = d.get('flash_address', '')
                        info['chip_id'] = d.get('id')
                        info['caps'] = {k: v for k, v in d.items() if k.startswith('support_')}
                    except Exception:
                        pass
                tj = os.path.join(rp, '%s-targetProcessor.json' % series)
                if os.path.isfile(tj) and not info['abis']:
                    try:
                        d = json.loads(read_text(tj))
                        info['abis'] = {k: d.get(k) for k in ('architecture', 'integer_ABI', 'floating_point',
                                                              'compressed_extension', 'multiply_extension',
                                                              'atomic_extension', 'extra_compressed_extension')}
                        info['toolchain_default'] = (d.get('component_toolchain') or '').strip().rsplit(':', 1)[-1].rstrip('}')
                    except Exception:
                        pass
                if rtos == 'NoneOS':
                    for z in sorted(os.listdir(rp)):
                        if z.lower().endswith('.zip'):
                            info['models'].append(os.path.splitext(z)[0])
            db['series'].append(info)
    return db


# ---------------------------------------------------------------- 子命令

def cmd_find(args):
    root = os.path.abspath(args.dir)
    depth = args.depth
    projects, solutions = [], []
    for cur, dirs, files in os.walk(root):
        rel = os.path.relpath(cur, root)
        lvl = 0 if rel == '.' else rel.count(os.sep) + 1
        dirs[:] = [d for d in sorted(dirs) if not d.startswith(HIDDEN_PREFIX)]
        if lvl >= depth:
            dirs[:] = []
        wv = [f for f in files if f.lower().endswith('.wvproj')]
        if wv:
            projects.append({'dir': cur, 'marker': 'wvproj', 'wvproj': wv[0], 'name': wv[0][:-len('.wvproj')]})
            dirs[:] = []
            continue
        if '.project' in files:
            projects.append({'dir': cur, 'marker': 'project', 'wvproj': None, 'name': os.path.basename(cur)})
            dirs[:] = []
            continue
        for f in files:
            if f.lower().endswith('.wvsln'):
                solutions.append({'file': os.path.join(cur, f), 'name': f[:-len('.wvsln')]})
    out = {'root': root, 'projects': projects, 'solutions': solutions, 'count': len(projects)}
    if args.json:
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return
    for s in solutions:
        print('[solution] %s' % s['file'])
    for p in projects:
        print('[%-7s] %s   (%s)' % (p['marker'], p['dir'], p['name']))
    print('-- %d 个工程, %d 个 solution (深度 %d)' % (len(projects), len(solutions), depth))


# ---- 路径字符实测矩阵（references/build.md「路径字符与 recipe 执行 shell」，逐字符实测定版）
# 矩阵来自 Windows make bundle 的 sh 执行（PATH 上有 sh.exe 时）；判定 = make 规则词 + sh 展开
# 两层。POSIX 上 GNU make/sh 的同两层限制仍成立（; # 反引号等），但括号/盘符等 Windows 专属
# 结论不照搬：源文件名里的 ( ) 在 POSIX 合法，故只在 Windows 告警。
# 此处只给警告，不做拒绝——工程仍可解析、可手工组装命令编译。
def path_char_warnings(root, linked, sources, user_objs, libs):
    ws = []
    if '`' in root:
        ws.append('工程路径含反引号 (%s): sh 在双引号内仍命令替换, MRS2/MRVC 均无法构建' % root)
    if any(lf.get('resolved') for lf in linked) and (';' in root or '#' in root):
        ws.append('工程路径含 ; 或 # 且带链接目录: 链接规则 prereq 为绝对路径, 字符进 make 规则词'
                  '不可表达 (MRS2 同败, 其还会把 # 误写成 %)')
    for lf in linked:
        rp = lf.get('resolved')
        bad = [c for c in ';#`' if rp and c in rp]
        if bad:
            ws.append('链接目录 %s 解析路径含 %s: 不可构建 (%s)' % (lf['name'], '/'.join(bad), rp))
    bad_objs = [o for o in user_objs if re.search(r"[;#`&()'\[\]]", o)]
    if bad_objs:
        ws.append('Other Objects 含 ; # 反引号 & ( ) \' [ ]: 链接配方无引号展开, 会拆命令/破引号/'
                  'glob 到错误对象: %s' % ' | '.join(bad_objs[:3]))
    bad_libs = [l for l in libs if not re.fullmatch(r'[A-Za-z0-9._+-]+', l)]
    if bad_libs:
        ws.append('库名仅允许字母/数字/._+- (其余字符会在链接 sh 中执行命令): %s' % ', '.join(bad_libs))
    src_bad = r"[();#`]" if IS_WIN else r"[;#`]"
    bad_srcs = [s for s in sources if re.search(src_bad, os.path.basename(s))]
    if bad_srcs:
        ws.append('源文件名含 %s不在支持范围: %s'
                  % ('( ) ; # 反引号' if IS_WIN else '; # 反引号', ', '.join(bad_srcs[:3])))
    return ws


def project_summary(proj, inst=None):
    tc_prefix = proj.prefix()
    tc_rv_gcc = proj.rv_gcc()
    tc = None
    tc_name = ''
    if inst:
        try:
            tc = select_toolchain(inst, 'auto', tc_prefix, rv_gcc=tc_rv_gcc)
            tc_name = tc['name']
            if not tc_prefix and tc.get('prefix'):
                tc_prefix = tc['prefix']
        except SystemExit:
            pass
    for_arm = bool(tc and tc['type'] == 'ARM') or (
        'arm' in proj.toolchain_super.lower() and 'riscv' not in proj.toolchain_super.lower()
    )
    common = common_flags(proj, tc_name or 'GCC12', for_arm=for_arm)
    side = 'cpp' if proj.is_cpp else 'c'   # C++ 工程读 cpp.* 侧（两套值本就有意不同）
    inc, inc_missing = include_flags(proj, side + '.compiler.include.paths')
    asm_inc, _ = include_flags(proj, 'assembler.include.paths', warn_missing=False)
    defs = define_flags(proj, side + '.compiler.defs')
    lflags, libs = linker_flags(proj, tc_name or 'GCC12')
    sources = scan_sources(proj)
    linked = []
    for nm, loc in proj.linked.items():
        rp = None
        m = re.match(r'^PARENT-(\d+)-PROJECT_LOC(?:[/\\](.*))?$', loc.replace('${ProjName}', proj.name))
        if m:
            base = proj.root
            for _ in range(int(m.group(1))):
                base = os.path.dirname(base)
            rp = os.path.normpath(os.path.join(base, m.group(2) or ''))
        elif re.match(r'^[A-Za-z]:[\\/]', loc):
            rp = os.path.normpath(loc)
        linked.append({'name': nm, 'raw': loc, 'resolved': rp,
                       'exists': bool(rp and os.path.exists(rp))})
    user_objs = [_strip_paired_quotes(v)
                 for v in proj.option_list(('cpp' if proj.is_cpp else 'c') + '.linker.otherobjs')]
    warnings = path_char_warnings(proj.root, linked, sources, user_objs, libs)
    tmpl = proj.template
    address = tmpl.get('Address') or infer_flash_address(sources) or ''
    chip = None
    if inst:
        series = tmpl.get('Series')
        if series:
            matches = [s for s in scan_chipdb(inst)['series'] if s['series'].lower() == series.lower()]
            if matches:
                mcu_hint = (tmpl.get('MCU') or tmpl.get('Mcu Type') or '').strip().upper()
                chosen = None
                if len(matches) > 1:
                    # R22-P3-10: 两遍消歧——先跨全部 matches 按 zip models 精确/最长前缀匹配
                    # （避免 ARM CH579 被 RISC-V CH57x 的 rstrip('X') 前缀劫持），
                    # 再按工程架构 (arm / risc-v) 过滤，最后才用精确 mcu_type 兜底。
                    if mcu_hint:
                        best_score = -1
                        for s in matches:
                            for m in s.get('models') or []:
                                mu = m.upper()
                                if mu == mcu_hint:
                                    score = 1000 + len(mu)
                                elif mcu_hint.startswith(mu) or mu.startswith(mcu_hint):
                                    score = min(len(mcu_hint), len(mu))
                                else:
                                    continue
                                if score > best_score:
                                    best_score = score
                                    chosen = s
                    if chosen is None:
                        want_arch = 'arm' if for_arm else 'risc-v'
                        chosen = next((s for s in matches if (s.get('arch') or '').lower() == want_arch), None)
                    if chosen is None and mcu_hint:
                        chosen = next(
                            (s for s in matches if s.get('mcu_type') and mcu_hint.startswith(s['mcu_type'].upper())),
                            None,
                        )
                s = chosen or matches[0]
                chip = {'series': s['series'], 'mcu_type': s['mcu_type'], 'flash_address': s['address'],
                        'chip_id': s['chip_id'], 'caps': s['caps']}
    art_base = proj.artifact_base()
    bdir = proj.build_dir()
    artifacts = {ext: os.path.join(bdir, '%s.%s' % (art_base, ext)) for ext in ('elf', 'hex', 'bin', 'a')}
    return {
        'dir': proj.root, 'name': proj.name, 'marker': proj.marker, 'is_cpp': proj.is_cpp,
        'config_name': proj.config_name, 'build_dir': bdir,
        'artifact_type': proj.artifact_type, 'artifact_base': art_base, 'artifact_ext': proj.artifact_ext,
        'toolchain_prefix': tc_prefix, 'toolchain_selected': tc_name,
        'march_mabi': common[:2] if not for_arm else [],
        'common_flags': common, 'std': lang_std(proj),
        'includes_resolved': [inc[i + 1] for i in range(0, len(inc), 2)],
        'includes_missing': inc_missing, 'asm_includes_resolved': [asm_inc[i + 1] for i in range(0, len(asm_inc), 2)],
        'defines': defs, 'linker_flags': lflags, 'libs': libs,
        'source_entries': [{'entry': n, 'excluding': e} for n, e in proj.source_entries],
        'sources': sources,
        'source_count': {k: sum(1 for s in sources if classify_source_ext(s) == k)
                         for k in ('c', 'cpp', 'asm')},
        'linked_folders': linked, 'build_warnings': warnings,
        'template': tmpl, 'flash_address': address,
        'chipdb': chip,
        'artifacts': {k: (v if os.path.isfile(v) else None) for k, v in artifacts.items()},
        'natures': proj.natures,
    }


def cmd_show(args):
    proj = Project(args.dir)
    inst = None
    try:
        inst = find_install(args.mrs2)
    except SystemExit:
        pass
    s = project_summary(proj, inst)
    if args.json:
        print(json.dumps(s, ensure_ascii=False, indent=2))
        return
    print('工程:    %s  (%s)' % (s['name'], s['dir']))
    print('标记:    %s   C++: %s   构建: %s/' % (s['marker'], s['is_cpp'], s['config_name']))
    for w in s['build_warnings']:
        print('警告:    %s' % w)
    print('产物:    %s.%s (%s)' % (s['artifact_base'], s['artifact_ext'], s['artifact_type']))
    print('工具链:  prefix=%s  选中=%s' % (s['toolchain_prefix'] or '(未设)',
                                            s['toolchain_selected'] or '(未提供安装路径)'))
    if s['march_mabi']:
        print('目标:    %s %s' % tuple(s['march_mabi']))
    print('公共旗标: %s' % ' '.join(s['common_flags']))
    if s['std']:
        print('语言:    %s' % ' '.join(s['std']))
    print('包含:    %s' % (', '.join(s['includes_resolved']) or '(无)'))
    for m in s['includes_missing']:
        print('         [丢] %s' % m)
    if s['defines']:
        print('宏定义:  %s' % ' '.join(s['defines']))
    print('链接:    %s | 库: %s' % (' '.join(s['linker_flags']), ' '.join('-l' + l for l in s['libs'])))
    for e in s['source_entries']:
        print('entry:   %-16s excluding=%d 项' % (e['entry'], len(e['excluding'])))
    print('源文件:  %s   (共 %d)' % (s['source_count'], len(s['sources'])))
    for lf in s['linked_folders']:
        ok = 'OK' if lf['exists'] else '缺失'
        print('链接:    %s -> %s [%s]' % (lf['name'], lf['resolved'] or lf['raw'], ok))
    t = s['template']
    if t:
        print('下载:    Mcu=%s Address=%s TargetPath=%s EraseAll=%s Verify=%s Reset=%s' % (
            t.get('Mcu Type', '?'), t.get('Address', '(缺省)'), t.get('Target Path', '?'),
            t.get('Erase All', '?'), t.get('Verify', '?'), t.get('Reset', '?')))
    if s['chipdb']:
        c = s['chipdb']
        print('芯片库:  %s / %s  chipID=%s  地址=%s' % (c['series'], c['mcu_type'], c['chip_id'], c['flash_address']))
    have = ['%s(%s)' % (k, time.strftime('%m-%d %H:%M', time.localtime(os.path.getmtime(v)))) for k, v in s['artifacts'].items() if v]
    print('现有产物: %s' % (', '.join(have) or '无'))
    if args.sources:
        for x in s['sources']:
            print('  %s' % x)


def _tool_exists(p):
    """工具二进制存在性：Windows 认 .exe，POSIX 认裸名；分析另一平台解包树时两者都认。"""
    return os.path.isfile(p) or os.path.isfile(p + '.exe')


def _first_existing(base, names):
    """按候选名返回第一个真实存在的路径（用于展示 make/openocd 的实际拼写）。"""
    for n in names:
        p = os.path.join(base, n)
        if os.path.isfile(p):
            return p
    return os.path.join(base, names[0])


def cmd_toolchain(args):
    inst = find_install(args.mrs2)
    tcs = load_toolchains(inst)
    if args.json:
        print(json.dumps({'install': inst.root, 'root': inst.root, 'ideRoot': inst.ide_root,
                          'res': inst.res, 'appRes': inst.app_res,
                          'layer': inst.layer, 'kind': inst.kind, 'layout': inst.layout,
                          'flavor': inst.flavor, 'label': inst.label,
                          'mrsVersion': inst.mrs_version,
                          'toolchains': tcs}, ensure_ascii=False, indent=2))
        return
    kind = '，纯工具链包' if inst.kind == 'toolchain' else ''
    ver = ' mrsVersion=%s' % inst.mrs_version if inst.mrs_version else ''
    lay = ' layout=%s' % inst.layout if inst.layout and inst.layout != 'classic' else ''
    print('安装: %s  [%s%s%s%s]' % (inst.root, inst.label, kind, ver, lay))
    for t in tcs:
        ok = _tool_exists(os.path.join(t['dir'], 'bin', t['gcc']))
        print('  %-6s %-8s %-22s %s  [%s]' % (t['name'], t['type'], t['prefix'], t['dir'],
                                              '可用' if ok else '缺失'))
    if inst.make_bin:
        print('make:  %s' % _first_existing(inst.make_bin, ['make.exe', 'make']))
    else:
        print('make:  (纯工具链包无自带 make，使用系统 PATH 中的 make)')


def cmd_chips(args):
    inst = find_install(args.mrs2)
    db = scan_chipdb(inst)
    if args.series:
        db['series'] = [s for s in db['series'] if args.series.lower() in s['series'].lower()]
    if args.json:
        print(json.dumps(db, ensure_ascii=False, indent=2))
        return
    if not db['available']:
        print('芯片库: 不可用 — %s' % db.get('reason', '未找到 SDK/default'))
        return
    for s in db['series']:
        print('%-7s %-12s type=%-16s 地址=%-12s chipID=%-4s 型号=%d' % (
            s['arch'], s['series'], s['mcu_type'], s['address'] or '?', s['chip_id'], len(s['models'])))
        if args.models:
            print('   %s' % ', '.join(s['models']))


def cmd_sln(args):
    sln_path = os.path.abspath(args.file)
    sln_dir = os.path.dirname(sln_path)
    raw = read_text(sln_path)
    config_lines, build_order, members, dropped = [], None, [], []
    seen = set()
    for line in raw.splitlines():
        t = line.strip()
        if not t or t.lower().endswith('.wvsln:'):
            continue
        if t.startswith('-'):
            config_lines.append(t)
            continue
        if t.startswith('BuildOrder='):
            build_order = [x for x in t[len('BuildOrder='):].split(',') if x]
            continue
        # 成员行 = <工程名>.wvproj 的**文件**路径（相对本文件目录，/ 或 \ 均可，也可绝对）。
        # 先把 Windows 风格 \ 统一成平台分隔符再解析；存在性按文件判断，工程目录取其父目录。
        rel = t.replace('\\', os.sep) if os.sep != '\\' else t
        p = rel if os.path.isabs(rel) else os.path.normpath(os.path.join(sln_dir, rel))
        key = p.lower() if os.name == 'nt' else p
        if key in seen:
            continue
        seen.add(key)
        exists = os.path.isfile(p)
        name = os.path.splitext(os.path.basename(p))[0] if exists else ''
        pdir = os.path.dirname(p) if exists else ''
        if not exists and os.path.isdir(p):
            # 容忍目录形态的成员行：目录里恰有一个 .wvproj 时按该工程处理
            wvs = [f for f in sorted(os.listdir(p)) if f.lower().endswith('.wvproj')]
            if len(wvs) == 1:
                exists = True
                name = wvs[0][:-len('.wvproj')]
                pdir = p
        entry = {'raw': t, 'resolved': p, 'exists': exists}
        if exists:
            entry['dir'] = pdir
            entry['name'] = name
        (members if entry['exists'] else dropped).append(entry)
    if build_order:
        def rank(m):
            nm = m.get('name') or os.path.basename(m['resolved'])
            return build_order.index(nm) if nm in build_order else len(build_order)
        members.sort(key=rank)
    out = {'file': sln_path, 'config_lines': config_lines, 'build_order': build_order,
           'members': members, 'dropped': dropped}
    if args.json:
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return
    for c in config_lines:
        print('config: %s' % c)
    print('BuildOrder: %s' % (', '.join(build_order) if build_order else '(缺省=文件行序)'))
    for m in members:
        print('member: %s  (%s)' % (m['resolved'], m.get('name') or '?'))
    for d in dropped:
        print('MISSING: %s (来自 %s)' % (d['resolved'], d['raw']))


# ---------------------------------------------------------------- main

def main():
    ap = argparse.ArgumentParser(prog='mrs2.py', description='MounRiver Studio 2/3 (MRS2/MRS3) 工程命令行工具（无需 IDE）')
    ap.add_argument('--mrs2', help='MounRiver 安装根或纯工具链根（MRS2/MRS3 通用，自动识别'
                                   '代次/布局）。优先本参数或环境变量 MRS2_HOME / MRS3_HOME；'
                                   '未提供时按本机平台惯例位置探测（Windows '
                                   'C:\\MounRiver\\MounRiver_Studio2 / MounRiver_Studio3；'
                                   'Linux /usr/share/MRS3/MRS-linux-x64；macOS '
                                   '/Applications/MounRiver Studio 3.app）')
    sub = ap.add_subparsers(dest='cmd', required=True)

    p = sub.add_parser('find', help='递归发现工程/solution')
    p.add_argument('dir')
    p.add_argument('--depth', type=int, default=8,
                   help='递归深度（默认 8，覆盖大型 EVT/例程树）')
    p.add_argument('--json', action='store_true')
    p.set_defaults(fn=cmd_find)

    p = sub.add_parser('show', help='解析工程配置摘要')
    p.add_argument('dir')
    p.add_argument('--json', action='store_true')
    p.add_argument('--sources', action='store_true', help='列出全部源文件')
    p.set_defaults(fn=cmd_show)

    p = sub.add_parser('toolchain', help='列出工具链')
    p.add_argument('--json', action='store_true')
    p.set_defaults(fn=cmd_toolchain)

    p = sub.add_parser('chips', help='扫描芯片库')
    p.add_argument('--series', help='系列名过滤（子串）')
    p.add_argument('--models', action='store_true', help='列出型号')
    p.add_argument('--json', action='store_true')
    p.set_defaults(fn=cmd_chips)

    p = sub.add_parser('sln', help='解析 .wvsln')
    p.add_argument('file')
    p.add_argument('--json', action='store_true')
    p.set_defaults(fn=cmd_sln)


    args = ap.parse_args()
    args.fn(args)


if __name__ == '__main__':
    main()
