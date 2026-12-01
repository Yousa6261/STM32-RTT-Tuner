# -*- coding: utf-8 -*-
"""
STM32 Keil-Replacement Toolkit (stm32_toolkit.py)
提供五大核心底层能力 (纯 Python 标准库实现):
  1. analyze_elf(elf_path)      — Keil 风格 Code/RO/RW/ZI 统计 + STM32H7 多区 RAM 透视 + H7 DTCM DMA 陷阱检测
  2. list_elf_globals(elf_path) — 从 ELF 符号表提取所有 RAM 全局变量 (名称、地址、字节大小)
  3. swd_rw_variable(...)       — 免重编 Keil Watch 式通过 OpenOCD Tcl AHB-AP 后台实时读写任意全局变量
  4. diagnose_hardfault(...)    — 一键读取 Cortex-M 故障寄存器 (CFSR/HFSR/BFAR/MMFAR) 与异常栈帧 PC/LR，定位崩溃源码行
  5. build_and_flash(...)       — 一键增量编译 CMake 工程 + 零冲突烧录 (支持复用运行中的 OpenOCD Tcl 直接烧录并重挂 RTT)
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import shutil
import socket
import struct
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import rtt_attach  # 复用 tcl(), find_openocd_tcl_ports(), elf_symbol(), attach_running_openocd()


# ============================================================================
# 0. 工具链与 OpenOCD 自动探测
# ============================================================================

def find_stm32_tool_dirs() -> List[str]:
    """自动搜寻本机 STM32CubeCLT / STM32CubeIDE bundles / xPack / EmberProbe / EIDE 中的 gcc, cmake, ninja, openocd 路径。"""
    extra_dirs: List[str] = []
    local_app = os.environ.get("LOCALAPPDATA", "")
    user_prof = os.environ.get("USERPROFILE", "")
    appdata = os.environ.get("APPDATA", "")

    patterns = [
        r"C:\ST\STM32CubeCLT*\GNU-tools-for-STM32\bin",
        r"C:\ST\STM32CubeCLT*\CMake\bin",
        r"C:\ST\STM32CubeCLT*\Ninja\bin",
    ]
    if local_app:
        bundles = os.path.join(local_app, "stm32cube", "bundles")
        patterns.extend([
            os.path.join(bundles, "gnu-tools-for-stm32", "*", "bin"),
            os.path.join(bundles, "cmake", "*", "bin"),
            os.path.join(bundles, "ninja", "*", "bin"),
        ])
    if appdata:
        patterns.extend([
            os.path.join(appdata, "xPacks", "@xpack-dev-tools", "openocd", "*", ".content", "bin"),
            os.path.join(appdata, "xPacks", "@xpack-dev-tools", "openocd", "*", "bin"),
        ])
    if user_prof:
        patterns.extend([
            os.path.join(user_prof, ".eide", "tools", "openocd*", "bin"),
            os.path.join(user_prof, "AppData", "Roaming", "Code", "User", "globalStorage",
                         "bakesheep.emberprobe", "emberprobe", "openocd*", "bin"),
            os.path.join(user_prof, "AppData", "Roaming", "Code", "User", "profiles", "*", "globalStorage",
                         "bakesheep.emberprobe", "emberprobe", "openocd*", "bin"),
        ])
    for pat in patterns:
        for hit in sorted(glob.glob(pat), reverse=True):
            if os.path.isdir(hit) and hit not in extra_dirs:
                extra_dirs.append(hit)
    return extra_dirs


def check_environment() -> Dict[str, Any]:
    """一键检测本机 STM32 CMake + RTT 开发环境所需的全部工具链状态。"""
    tools = {
        "python": sys.executable,
        "openocd": find_executable("openocd"),
        "arm-none-eabi-gcc": find_executable("arm-none-eabi-gcc"),
        "arm-none-eabi-addr2line": find_executable("arm-none-eabi-addr2line"),
        "cmake": find_executable("cmake"),
        "ninja": find_executable("ninja"),
    }
    missing = [k for k, v in tools.items() if not v]
    tcl_ports = rtt_attach.find_openocd_tcl_ports()
    return {
        "ok": len(missing) == 0,
        "tools": tools,
        "missing": missing,
        "active_openocd_tcl_ports": tcl_ports,
    }


def build_tool_env() -> Dict[str, str]:
    env = os.environ.copy()
    extra = find_stm32_tool_dirs()
    if extra:
        env["PATH"] = os.pathsep.join(extra) + os.pathsep + env.get("PATH", "")
    return env


def find_executable(name: str) -> Optional[str]:
    env = build_tool_env()
    return shutil.which(name, path=env.get("PATH"))


# ============================================================================
# 1. ELF 深度解析：Keil 风格内存统计 + H7 多区 RAM 透视 + DMA 陷阱检测
# ============================================================================

# STM32 常见内存区域映射 (兼容 H723/H743 及 F4/G4/F1)
STM32_H7_REGIONS = [
    ("ITCMRAM",     0x00000000, 64 * 1024,   "零等待指令紧耦合 RAM (64KB)"),
    ("FLASH",       0x08000000, 1024 * 1024, "片上主 Flash"),
    ("DTCMRAM",     0x20000000, 128 * 1024,  "数据紧耦合 RAM (128KB · ⚠️ H7 上 DMA1/DMA2 无法访问!)"),
    ("AXI_SRAM_D1", 0x24000000, 320 * 1024,  "D1 域 AXI SRAM (320KB · ✅ 支持 DMA1/DMA2/MDMA)"),
    ("SRAM_D2",     0x30000000, 32 * 1024,   "D2 域 AHB SRAM1/2 (32KB · ✅ 外设 DMA 推荐区)"),
    ("SRAM_D3",     0x38000000, 16 * 1024,   "D3 域 SRAM4 (16KB · ✅ BDMA 专属访问区)"),
]

DMA_SUSPECT_RE = re.compile(r"(dma|adc|dac|uart|usart|spi|i2c|sdmmc|eth|usb|rx_buf|tx_buf)", re.IGNORECASE)


def parse_elf_details(elf_path: str) -> Dict[str, Any]:
    """解析 ELF32 小端文件，返回 Section 列表和 Symbol 列表。"""
    p = Path(elf_path)
    if not p.is_file():
        raise FileNotFoundError(f"未找到 ELF 文件: {elf_path}")
    d = p.read_bytes()
    if d[:4] != b"\x7fELF" or d[4] != 1 or d[5] != 1:
        raise ValueError("仅支持 32 位小端 ARM ELF 文件")

    shoff, = struct.unpack_from("<I", d, 0x20)
    shentsize, shnum, shstrndx = struct.unpack_from("<HHH", d, 0x2E)

    raw_secs = []
    for i in range(shnum):
        o = shoff + i * shentsize
        sh_name, sh_type, sh_flags, sh_addr, sh_offset, sh_size, sh_link, sh_info, sh_addralign, sh_entsize = (
            struct.unpack_from("<IIIIIIIIII", d, o)
        )
        raw_secs.append({
            "idx": i, "sh_name": sh_name, "type": sh_type, "flags": sh_flags,
            "addr": sh_addr, "offset": sh_offset, "size": sh_size,
            "link": sh_link, "entsize": sh_entsize
        })

    shstr_off = raw_secs[shstrndx]["offset"] if shstrndx < len(raw_secs) else 0

    def read_cstr(base_off: int, idx: int) -> str:
        s = base_off + idx
        if s >= len(d):
            return ""
        e = d.find(b"\x00", s)
        if e < 0:
            e = len(d)
        return d[s:e].decode("utf-8", errors="replace")

    sections = []
    for sec in raw_secs:
        sec["name"] = read_cstr(shstr_off, sec["sh_name"])
        sections.append(sec)

    symbols = []
    for sec in sections:
        if sec["type"] != 2:  # SHT_SYMTAB
            continue
        str_sec = sections[sec["link"]] if sec["link"] < len(sections) else None
        if not str_sec:
            continue
        stroff = str_sec["offset"]
        entsize = sec["entsize"] or 16
        count = sec["size"] // entsize
        off = sec["offset"]
        for k in range(count):
            o = off + k * entsize
            st_name, st_value, st_size, st_info, st_other, st_shndx = struct.unpack_from("<IIIBBH", d, o)
            if st_name == 0:
                continue
            name = read_cstr(stroff, st_name)
            if not name or name.startswith("$"):
                continue
            bind = st_info >> 4
            stt = st_info & 0x0F  # 1=STT_OBJECT (变量), 2=STT_FUNC (函数)
            symbols.append({
                "name": name,
                "addr": st_value,
                "size": st_size,
                "bind": bind,       # 0=LOCAL, 1=GLOBAL, 2=WEAK
                "type": stt,        # 1=OBJECT, 2=FUNC
                "shndx": st_shndx,
            })

    return {"sections": sections, "symbols": symbols}


def analyze_elf(elf_path: str, is_h7: bool = True) -> Dict[str, Any]:
    """生成 Keil MDK 风格 (Code/RO/RW/ZI) + STM32H7 多区内存报告 + Top 符号与 DMA 陷阱告警。"""
    parsed = parse_elf_details(elf_path)
    sections = parsed["sections"]
    symbols = parsed["symbols"]

    # SHF_WRITE=0x1, SHF_ALLOC=0x2, SHF_EXECINSTR=0x4; SHT_NOBITS=8
    code_bytes = 0
    ro_bytes = 0
    rw_bytes = 0
    zi_bytes = 0

    regions = []
    for rname, rbase, rcap, rdesc in STM32_H7_REGIONS:
        regions.append({
            "name": rname,
            "base": f"0x{rbase:08X}",
            "base_int": rbase,
            "used": 0,
            "capacity": rcap,
            "pct": 0.0,
            "desc": rdesc,
        })

    for sec in sections:
        flags = sec["flags"]
        if not (flags & 0x2):  # 非 SHF_ALLOC 不占目标机内存
            continue
        sz = sec["size"]
        if sz == 0:
            continue
        addr = sec["addr"]
        is_exec = bool(flags & 0x4)
        is_write = bool(flags & 0x1)
        is_nobits = (sec["type"] == 8)

        if is_exec:
            code_bytes += sz
        elif not is_write:
            ro_bytes += sz
        elif is_nobits:
            zi_bytes += sz
        else:
            rw_bytes += sz

        for reg in regions:
            r0 = reg["base_int"]
            r1 = r0 + reg["capacity"]
            if r0 <= addr < r1:
                reg["used"] += sz
                break

    # RW 初始化数据同样占用 Flash 镜像空间
    for reg in regions:
        if reg["name"] == "FLASH":
            reg["used"] += rw_bytes
        reg["pct"] = round(reg["used"] * 100.0 / reg["capacity"], 2) if reg["capacity"] else 0.0
        del reg["base_int"]

    # Top RAM 变量 & Top Flash 函数
    ram_vars = [
        {"name": s["name"], "addr": f"0x{s['addr']:08X}", "addr_int": s["addr"], "size": s["size"]}
        for s in symbols if s["type"] == 1 and s["size"] > 0 and s["addr"] >= 0x20000000
    ]
    ram_vars.sort(key=lambda x: x["size"], reverse=True)

    flash_funcs = [
        {"name": s["name"], "addr": f"0x{s['addr'] & ~1:08X}", "size": s["size"]}
        for s in symbols if s["type"] == 2 and s["size"] > 0 and 0x08000000 <= s["addr"] < 0x09000000
    ]
    flash_funcs.sort(key=lambda x: x["size"], reverse=True)

    # 检测 STM32H7 DTCM (0x20000000..0x2001FFFF) 中的疑似 DMA 缓冲区陷阱
    dma_warnings = []
    if is_h7:
        for v in ram_vars:
            if 0x20000000 <= v["addr_int"] < 0x20020000 and DMA_SUSPECT_RE.search(v["name"]):
                dma_warnings.append({
                    "name": v["name"],
                    "addr": v["addr"],
                    "size": v["size"],
                    "message": (
                        f"变量 {v['name']} ({v['size']} B) 位于 H7 DTCMRAM ({v['addr']})，"
                        "STM32H7 的 DMA1/DMA2 无法访问 DTCM！请右键该变量选择「移入 H7 DMA 安全内存段 (AXI SRAM)」"
                    ),
                })

    for v in ram_vars:
        del v["addr_int"]

    return {
        "ok": True,
        "elf": str(elf_path),
        "keil_summary": {
            "code": code_bytes,
            "ro_data": ro_bytes,
            "rw_data": rw_bytes,
            "zi_data": zi_bytes,
            "total_rom": code_bytes + ro_bytes + rw_bytes,
            "total_ram": rw_bytes + zi_bytes,
            "text": (
                f"Program Size: Code={code_bytes} RO-data={ro_bytes} "
                f"RW-data={rw_bytes} ZI-data={zi_bytes} "
                f"(Flash={round((code_bytes + ro_bytes + rw_bytes) / 1024, 2)} KB, "
                f"RAM={round((rw_bytes + zi_bytes) / 1024, 2)} KB)"
            ),
        },
        "regions": regions,
        "top_ram_vars": ram_vars[:12],
        "top_flash_funcs": flash_funcs[:10],
        "dma_warnings": dma_warnings,
    }


# ============================================================================
# 2. 免重编 "Keil Watch 式" 全局变量直接读写 (OpenOCD Tcl 后台 AHB-AP 访问)
# ============================================================================

def list_elf_globals(elf_path: str) -> List[Dict[str, Any]]:
    """列出 ELF 中所有位于 RAM 的全局/静态变量 (含地址与大小)，供免重编 Watch 窗口检索。"""
    parsed = parse_elf_details(elf_path)
    out = []
    seen = set()
    for s in parsed["symbols"]:
        if s["type"] != 1 or s["size"] == 0:
            continue
        # RAM 区: SRAM (0x2xxxxxxx) 以及 CCM SRAM (0x1000xxxx, G4/F3/F4 的 CCMRAM 变量)
        if not (0x20000000 <= s["addr"] <= 0x3FFFFFFF or 0x10000000 <= s["addr"] < 0x10020000):
            continue
        if s["name"].startswith("_") or "." in s["name"]:
            # 过滤编译器内部静态符号如 s_key_prev.0，但保留有意义的用户静态变量前缀
            if not re.match(r"^[a-zA-Z][a-zA-Z0-9_]*\.\d+$", s["name"]):
                continue
        clean_name = s["name"].split(".", 1)[0]
        key = (clean_name, s["addr"])
        if key in seen:
            continue
        seen.add(key)
        out.append({
            "name": clean_name,
            "raw_symbol": s["name"],
            "addr": f"0x{s['addr']:08X}",
            "addr_int": s["addr"],
            "size": s["size"],
            "is_global": s["bind"] in (1, 2),
        })
    out.sort(key=lambda x: (not x["is_global"], x["name"]))
    return out


def _decode_raw_word(word_u32: int, size: int, fmt_hint: str) -> Any:
    fmt = (fmt_hint or "auto").lower()
    if fmt == "float" or (fmt == "auto" and size == 4):
        fval, = struct.unpack("<f", struct.pack("<I", word_u32 & 0xFFFFFFFF))
        if fmt == "float":
            return round(fval, 6)
        # auto 模式下同时返回 float 与 int32 供展示
        ival, = struct.unpack("<i", struct.pack("<I", word_u32 & 0xFFFFFFFF))
        return {"float": round(fval, 6), "int32": ival, "uint32": word_u32, "hex": f"0x{word_u32:08X}"}
    if fmt in ("int", "int32", "int32_t"):
        return struct.unpack("<i", struct.pack("<I", word_u32 & 0xFFFFFFFF))[0]
    if fmt in ("uint", "uint32", "uint32_t"):
        return word_u32 & 0xFFFFFFFF
    if fmt in ("int16", "int16_t"):
        return struct.unpack("<h", struct.pack("<H", word_u32 & 0xFFFF))[0]
    if fmt in ("uint16", "uint16_t"):
        return word_u32 & 0xFFFF
    if fmt in ("int8", "int8_t"):
        return struct.unpack("<b", struct.pack("<B", word_u32 & 0xFF))[0]
    if fmt in ("uint8", "uint8_t", "bool"):
        return word_u32 & 0xFF
    return word_u32


def _encode_raw_word(val_str: str, size: int, fmt_hint: str) -> Tuple[int, int]:
    """将用户输入的值编码为 (width_bits, unsigned_int_val)。"""
    fmt = (fmt_hint or "float").lower()
    v = float(val_str)
    if fmt == "float":
        u32, = struct.unpack("<I", struct.pack("<f", v))
        return 32, u32
    iv = int(round(v))
    if fmt in ("int16", "int16_t") or size == 2:
        return 16, iv & 0xFFFF
    if fmt in ("uint16", "uint16_t"):
        return 16, iv & 0xFFFF
    if fmt in ("int8", "int8_t", "uint8", "uint8_t", "bool") or size == 1:
        return 8, iv & 0xFF
    return 32, iv & 0xFFFFFFFF


def _with_openocd_tcl(fn, target_cfg: str = "stm32h7x"):
    """优先连接正在运行的 OpenOCD Tcl 端口；若无则临时拉起一个后台 OpenOCD 进程完成操作后释放。"""
    ports = rtt_attach.find_openocd_tcl_ports()
    if ports:
        s = socket.create_connection(("127.0.0.1", ports[0]), timeout=2.0)
        try:
            return fn(s, ports[0], True)
        finally:
            s.close()

    ocd = find_executable("openocd")
    if not ocd:
        raise RuntimeError("未找到运行中的 OpenOCD 且未在系统中探测到 openocd.exe")

    proc = subprocess.Popen(
        [ocd, "-f", "interface/cmsis-dap.cfg", "-f", f"target/{target_cfg}.cfg",
         "-c", "tcl_port 6666; gdb_port disabled; telnet_port disabled; adapter speed 4000; init"],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True
    )
    try:
        import time
        t0 = time.monotonic()
        while time.monotonic() - t0 < 3.0:
            if proc.poll() is not None:
                raise RuntimeError(f"OpenOCD 启动失败: {proc.stdout.read().strip()}")
            try:
                s = socket.create_connection(("127.0.0.1", 6666), timeout=0.3)
                try:
                    return fn(s, 6666, False)
                finally:
                    s.close()
            except OSError:
                time.sleep(0.15)
        raise RuntimeError("等待临时 OpenOCD Tcl 端口超时")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=2.0)
        except Exception:
            proc.kill()


def swd_rw_variable(elf_path: str, var_name: str, fmt_hint: str = "auto",
                    write_value: Optional[str] = None, target_cfg: str = "stm32h7x") -> Dict[str, Any]:
    """免重编直接通过 SWD AHB-AP 后台读写指定全局变量 (支持正在全速运行的 MCU，零停机)。"""
    globs = list_elf_globals(elf_path)
    match = next((g for g in globs if g["name"] == var_name or g["raw_symbol"] == var_name), None)
    if not match:
        return {"ok": False, "error": f"在 {Path(elf_path).name} 的符号表中未找到全局变量 '{var_name}'（是否还未编译进固件或被编译器优化掉了？）"}

    addr = match["addr_int"]
    size = match["size"]
    width_bits = 8 if size == 1 else (16 if size == 2 else 32)

    def _op(sock, port, reused):
        if write_value is not None:
            w_bits, w_val = _encode_raw_word(str(write_value), size, fmt_hint)
            cmd_w = f"write_memory 0x{addr:08x} {w_bits} {{0x{w_val:x}}}"
            err = rtt_attach.tcl(sock, f"catch {{{cmd_w}}} e; set e").strip()
            if err:
                # 兼容旧版 OpenOCD mww/mwh/mwb 命令
                mw = {8: "mwb", 16: "mwh", 32: "mww"}[w_bits]
                rtt_attach.tcl(sock, f"{mw} 0x{addr:08x} 0x{w_val:x}")

        raw = rtt_attach.tcl(sock, f"read_memory 0x{addr:08x} {width_bits} 1").strip()
        if not raw.startswith("0x"):
            # 兼容 mdw
            raw_md = rtt_attach.tcl(sock, f"mdw 0x{addr:08x} 1").strip()
            m = re.search(r":\s*([0-9a-fA-F]+)", raw_md)
            word_u32 = int(m.group(1), 16) if m else 0
        else:
            word_u32 = int(raw.split()[0], 16)

        decoded = _decode_raw_word(word_u32, size, fmt_hint)
        return {
            "ok": True,
            "name": match["name"],
            "addr": match["addr"],
            "size": size,
            "tcl_port": port,
            "reused_openocd": reused,
            "wrote": write_value is not None,
            "raw_u32": f"0x{word_u32:08X}",
            "value": decoded,
        }

    try:
        return _with_openocd_tcl(_op, target_cfg=target_cfg)
    except Exception as e:
        return {"ok": False, "error": str(e)}


# ============================================================================
# 3. 一键 HardFault / 死机现场诊断 (CFSR/HFSR/BFAR/MMFAR + 异常栈回溯 + addr2line)
# ============================================================================

CFSR_BITS = [
    (0,  "IACCVIOL",    "MemManage: 指令访问违例 (试图从不可执行区域取指，如外设或空函数指针)"),
    (1,  "DACCVIOL",    "MemManage: 数据访问违例 (访问了 MPU 禁止读写的内存地址)"),
    (3,  "MUNSTKERR",   "MemManage: 异常返回出栈时发生内存保护错误"),
    (4,  "MSTKERR",     "MemManage: 异常入栈时发生内存保护错误 (常见于栈溢出)"),
    (7,  "MMARVALID",   "MemManage: MMFAR 寄存器中保存了精确的违例地址"),
    (8,  "IBUSERR",     "BusFault: 指令预取总线错误"),
    (9,  "PRECISERR",   "BusFault: 精确数据总线错误 (如写入只读 Flash 0x0800xxxx 或访问未使能时钟的外设，故障地址见 BFAR)"),
    (10, "IMPRECISERR", "BusFault: 非精确数据总线错误 (异步写缓冲导致的非法地址写入)"),
    (11, "UNSTKERR",    "BusFault: 异常返回出栈时总线错误"),
    (12, "STKERR",      "BusFault: 异常入栈时总线错误 (极常见于主栈 MSP 溢出越界!)"),
    (15, "BFARVALID",   "BusFault: BFAR 寄存器中保存了精确的故障访问地址"),
    (16, "UNDEFINSTR",  "UsageFault: 执行了未定义指令 (常见于野函数指针跳转或内存被踩坏)"),
    (17, "INVSTATE",    "UsageFault: 非法 EPSR 状态 (常见于函数指针最低位 Thumb 标志位为 0)"),
    (18, "INVPC",       "UsageFault: 异常返回时 EXC_RETURN 非法"),
    (19, "NOCP",        "UsageFault: 访问了未开启的 FPU 协处理器"),
    (24, "UNALIGNED",   "UsageFault: 非对齐内存访问错误"),
    (25, "DIVBYZERO",   "UsageFault: 整数除零错误 (SDIV/UDIV 除数为 0)"),
]


def resolve_addr_to_line(elf_path: str, addr: int) -> Dict[str, Any]:
    """使用 arm-none-eabi-addr2line 或 ELF 符号表将 PC/LR 地址解析为 (func, file, line)。"""
    clean_addr = addr & ~1
    res: Dict[str, Any] = {"addr": f"0x{clean_addr:08X}", "func": "unknown", "file": None, "line": None}

    # 1. 先从 ELF 符号表匹配最近的函数名
    try:
        parsed = parse_elf_details(elf_path)
        for s in parsed["symbols"]:
            if s["type"] == 2 and s["size"] > 0:
                fstart = s["addr"] & ~1
                if fstart <= clean_addr < fstart + s["size"]:
                    res["func"] = f"{s['name']}+0x{clean_addr - fstart:x}"
                    break
    except Exception:
        pass

    # 2. 调用 arm-none-eabi-addr2line 获取精确 C 文件名和行号
    a2l = find_executable("arm-none-eabi-addr2line")
    if a2l and Path(elf_path).is_file():
        try:
            r = subprocess.run(
                [a2l, "-f", "-p", "-e", str(elf_path), f"0x{clean_addr:08x}"],
                capture_output=True, text=True, timeout=3.0, env=build_tool_env()
            )
            out = r.stdout.strip()
            # 格式: "main at F:/qwe/.../Core/Src/main.c:198 (discriminator 1)"
            m = re.match(r"^(\S+)\s+at\s+(.+):(\d+)", out)
            if m:
                if m.group(1) != "??":
                    res["func"] = m.group(1)
                if not m.group(2).startswith("?"):
                    res["file"] = os.path.normpath(m.group(2).strip())
                    res["line"] = int(m.group(3))
        except Exception:
            pass
    return res


def diagnose_hardfault(elf_path: str, target_cfg: str = "stm32h7x") -> Dict[str, Any]:
    """读取 Cortex-M SCB 故障寄存器与异常压栈现场，自动定位死机/HardFault 源码位置。"""
    def _op(sock, port, reused):
        # 读取 SCB CFSR(0xE000ED28), HFSR(0xE000ED2C), DFSR(0xE000ED30), MMFAR(0xE000ED34), BFAR(0xE000ED38)
        raw_scb = rtt_attach.tcl(sock, "read_memory 0xE000ED28 32 5").strip().split()
        vals = [int(x, 16) for x in raw_scb if x.startswith("0x")]
        cfsr, hfsr, dfsr, mmfar, bfar = (vals + [0, 0, 0, 0, 0])[:5]

        # 读取核心寄存器需要在 halt 状态下读取；短暂 halt 采样后立即恢复
        state = rtt_attach.tcl(sock, "catch {[target current] curstate} _st; set _st").strip()
        was_running = (state == "running")
        if was_running:
            rtt_attach.tcl(sock, "capture {catch {halt 100}}")

        reg_str = rtt_attach.tcl(sock, "catch {get_reg {pc lr msp psp xPSR}} _rg; set _rg").strip()
        reg_map: Dict[str, int] = {}
        parts = reg_str.split()
        for i in range(0, len(parts) - 1, 2):
            try:
                reg_map[parts[i]] = int(parts[i + 1], 16)
            except ValueError:
                pass

        pc = reg_map.get("pc", 0)
        lr = reg_map.get("lr", 0)
        msp = reg_map.get("msp", 0)
        psp = reg_map.get("psp", 0)
        xpsr = reg_map.get("xPSR", 0)
        ipsr = xpsr & 0x1FF

        # 判断当前是否处于 Fault Handler (IPSR: 3=HardFault, 4=MemManage, 5=BusFault, 6=UsageFault)
        in_fault_isr = ipsr in (3, 4, 5, 6)
        pc_loc = resolve_addr_to_line(elf_path, pc)
        if "Fault" in pc_loc.get("func", "") or "Error_Handler" in pc_loc.get("func", ""):
            in_fault_isr = True

        # 若处于异常中且 LR 为 EXC_RETURN (0xFFFFFFxx)，解包异常入栈的 8 个寄存器: R0, R1, R2, R3, R12, LR, ReturnPC, xPSR
        stacked_frame = None
        crash_loc = pc_loc
        caller_loc = resolve_addr_to_line(elf_path, lr)
        if (lr & 0xFFFFFF00) == 0xFFFFFF00 or in_fault_isr:
            use_psp = bool(lr & 0x4)
            sp = psp if use_psp else msp
            if 0x20000000 <= sp <= 0x3FFFFFFF:
                raw_stk = rtt_attach.tcl(sock, f"read_memory 0x{sp:08x} 32 8").strip().split()
                stk = [int(x, 16) for x in raw_stk if x.startswith("0x")]
                if len(stk) == 8:
                    stacked_frame = {
                        "sp_used": "PSP" if use_psp else "MSP",
                        "sp_addr": f"0x{sp:08X}",
                        "r0": f"0x{stk[0]:08X}",
                        "r1": f"0x{stk[1]:08X}",
                        "r2": f"0x{stk[2]:08X}",
                        "r3": f"0x{stk[3]:08X}",
                        "r12": f"0x{stk[4]:08X}",
                        "lr": f"0x{stk[5]:08X}",
                        "return_pc": f"0x{stk[6]:08X}",
                        "xpsr": f"0x{stk[7]:08X}",
                    }
                    crash_loc = resolve_addr_to_line(elf_path, stk[6])
                    caller_loc = resolve_addr_to_line(elf_path, stk[5])

        # 若并非死机状态且原本在运行，立即 resume 恢复芯片全速运行
        if was_running and not in_fault_isr:
            rtt_attach.tcl(sock, "catch {resume}")

        reasons = []
        if hfsr & (1 << 30):
            reasons.append("HFSR.FORCED: 可配置故障 (MemManage/BusFault/UsageFault) 上升级联触发了 HardFault")
        if hfsr & (1 << 1):
            reasons.append("HFSR.VECTTBL: 读取异常向量表时发生总线错误")
        for bit, code, desc in CFSR_BITS:
            if cfsr & (1 << bit):
                reasons.append(f"{code}: {desc}")

        fault_addr = None
        if cfsr & (1 << 15):  # BFARVALID
            fault_addr = f"0x{bfar:08X} (BusFault 非法访问地址)"
        elif cfsr & (1 << 7):  # MMARVALID
            fault_addr = f"0x{mmfar:08X} (MemManage 保护违例地址)"

        return {
            "ok": True,
            "is_faulted": in_fault_isr or (cfsr != 0) or ((hfsr & 0x40000002) != 0),
            "ipsr": ipsr,
            "current_pc": pc_loc,
            "crash_location": crash_loc,
            "caller_location": caller_loc,
            "registers": {
                "PC": f"0x{pc:08X}",
                "LR": f"0x{lr:08X}",
                "MSP": f"0x{msp:08X}",
                "PSP": f"0x{psp:08X}",
                "CFSR": f"0x{cfsr:08X}",
                "HFSR": f"0x{hfsr:08X}",
                "BFAR": f"0x{bfar:08X}",
                "MMFAR": f"0x{mmfar:08X}",
            },
            "fault_address": fault_addr,
            "reasons": reasons,
            "stacked_frame": stacked_frame,
        }

    try:
        return _with_openocd_tcl(_op, target_cfg=target_cfg)
    except Exception as e:
        return {"ok": False, "error": str(e)}


# ============================================================================
# 4. 一键 "编译 -> 零冲突烧录 -> 刷新 RTT" (替代 Keil F7 + F8)
# ============================================================================

GCC_ERR_RE = re.compile(r"^(.+?):(\d+):(\d+):\s+(fatal error|error):\s+(.+)$", re.MULTILINE)


def find_build_dir(project_dir: str) -> Optional[Path]:
    root = Path(project_dir)
    for sub in ("build/Debug", "build/Release", "build", "Debug"):
        cand = root / sub
        if (cand / "build.ninja").is_file() or (cand / "Makefile").is_file() or (cand / "CMakeCache.txt").is_file():
            return cand
    return None


def build_and_flash(project_dir: str, target_cfg: str = "stm32h7x", skip_flash: bool = False) -> Dict[str, Any]:
    """增量编译 CMake 工程，成功后自动复用现有 OpenOCD (或独立启动 OpenOCD) 烧录并刷新 RTT。"""
    env = build_tool_env()
    cmake_exe = shutil.which("cmake", path=env.get("PATH"))
    if not cmake_exe:
        return {"ok": False, "stage": "build", "error": "未找到 cmake 可执行文件"}

    bdir = find_build_dir(project_dir)
    if not bdir:
        return {"ok": False, "stage": "build", "error": f"在 {project_dir} 下未找到 CMake 构建目录 (如 build/Debug)"}

    r_build = subprocess.run(
        [cmake_exe, "--build", str(bdir)],
        cwd=str(project_dir), env=env, capture_output=True, text=True
    )
    build_out = (r_build.stdout or "") + "\n" + (r_build.stderr or "")
    if r_build.returncode != 0:
        errors = []
        for m in GCC_ERR_RE.finditer(build_out):
            errors.append({
                "file": os.path.normpath(m.group(1).strip()),
                "line": int(m.group(2)),
                "col": int(m.group(3)),
                "message": m.group(5).strip(),
            })
        return {
            "ok": False,
            "stage": "build",
            "error": errors[0]["message"] if errors else "CMake 编译失败",
            "errors": errors,
            "build_log": build_out.strip(),
        }

    # 查找最新生成的 .elf
    elfs = sorted(bdir.rglob("*.elf"), key=lambda x: x.stat().st_mtime, reverse=True)
    if not elfs:
        return {"ok": False, "stage": "build", "error": "编译成功但未在构建目录找到 .elf 文件"}
    elf_path = str(elfs[0])
    elf_posix = elf_path.replace("\\", "/")
    mem_report = analyze_elf(elf_path, is_h7=("h7" in target_cfg.lower()))

    if skip_flash:
        return {"ok": True, "stage": "build_only", "elf": elf_path, "memory": mem_report}

    # 尝试优先通过已经在运行的 OpenOCD Tcl 端口直接在线烧录 (不杀进程、不掉调试会话!)
    ports = rtt_attach.find_openocd_tcl_ports()
    flashed_via_tcl = False
    flash_msg = ""
    if ports:
        try:
            s = socket.create_connection(("127.0.0.1", ports[0]), timeout=2.0)
            try:
                rtt_attach.tcl(s, "catch {rtt stop}", timeout=2.0)
                rtt_attach.tcl(s, "catch {halt}", timeout=3.0)
                out_prog = rtt_attach.tcl(
                    s, f"capture {{catch {{program {{{elf_posix}}} verify reset}}}}", timeout=25.0
                )
                if "Verified OK" in out_prog or "Programming Finished" in out_prog:
                    flashed_via_tcl = True
                    flash_msg = f"已通过运行中的 OpenOCD (Tcl:{ports[0]}) 免断开热烧录成功"
            finally:
                s.close()
            if flashed_via_tcl:
                ok_att, att_msg = rtt_attach.attach_running_openocd(elf_path=elf_path, tcl_port=ports[0])
                flash_msg += f" · {att_msg}"
        except Exception:
            flashed_via_tcl = False

    if not flashed_via_tcl:
        ocd = shutil.which("openocd", path=env.get("PATH"))
        if not ocd:
            return {"ok": False, "stage": "flash", "error": "未找到 openocd.exe，无法执行烧录"}
        r_fl = subprocess.run(
            [ocd, "-f", "interface/cmsis-dap.cfg", "-f", f"target/{target_cfg}.cfg",
             "-c", f"adapter speed 4000; program {{{elf_posix}}} verify reset exit"],
            env=env, capture_output=True, text=True, timeout=30.0
        )
        fl_out = (r_fl.stdout or "") + "\n" + (r_fl.stderr or "")
        if r_fl.returncode != 0 or ("Verified OK" not in fl_out and "Programming Finished" not in fl_out):
            err = "OpenOCD 烧录失败"
            if "write into gap" in fl_out or ("gap detected" in fl_out and "dual-bank" in fl_out):
                err = ("烧录失败: 固件大小超出了 Bank1 (芯片处于双 Bank 模式 DBANK=1, 128KB 芯片的 Bank1 只有 64KB, "
                       "Bank2 从 0x08040000 开始, 中间是空洞)。解决: 清除选项字节 DBANK 切换为单 Bank 连续 128KB "
                       "(OpenOCD: reset halt; stm32l4x mass_erase 0; stm32l4x option_write 0 0x20 0 0x00400000; stm32l4x option_load 0), "
                       "或改用 Release/-Os 编译让固件小于 64KB")
            return {"ok": False, "stage": "flash", "error": err, "flash_log": fl_out.strip()}
        flash_msg = "已通过 OpenOCD 烧录并复位芯片"

    return {
        "ok": True,
        "stage": "done",
        "elf": elf_path,
        "flash_message": flash_msg,
        "memory": mem_report,
    }


# ============================================================================
# CLI 入口
# ============================================================================

def main() -> int:
    ap = argparse.ArgumentParser(description="STM32 Keil-Replacement Toolkit CLI")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_mem = sub.add_parser("analyze-elf", help="分析 ELF 内存占用与 H7 DMA 陷阱")
    p_mem.add_argument("--elf", required=True)

    p_ls = sub.add_parser("list-globals", help="列出 ELF 中所有 RAM 全局变量")
    p_ls.add_argument("--elf", required=True)

    p_rw = sub.add_parser("rw-var", help="免重编通过 SWD 实时读写全局变量")
    p_rw.add_argument("--elf", required=True)
    p_rw.add_argument("--var", required=True)
    p_rw.add_argument("--type", default="auto")
    p_rw.add_argument("--write", default=None)
    p_rw.add_argument("--target", default="stm32h7x")

    p_hf = sub.add_parser("hardfault", help="一键诊断 HardFault / 死机现场")
    p_hf.add_argument("--elf", required=True)
    p_hf.add_argument("--target", default="stm32h7x")

    p_bf = sub.add_parser("build-flash", help="一键增量编译 + 零冲突烧录")
    p_bf.add_argument("--project", required=True)
    p_bf.add_argument("--target", default="stm32h7x")
    p_bf.add_argument("--build-only", action="store_true")

    sub.add_parser("doctor", help="一键体检本机 STM32 工具链与 OpenOCD 环境")

    args = ap.parse_args()
    if args.cmd == "analyze-elf":
        res = analyze_elf(args.elf)
    elif args.cmd == "list-globals":
        res = {"ok": True, "globals": list_elf_globals(args.elf)}
    elif args.cmd == "rw-var":
        res = swd_rw_variable(args.elf, args.var, fmt_hint=args.type, write_value=args.write, target_cfg=args.target)
    elif args.cmd == "hardfault":
        res = diagnose_hardfault(args.elf, target_cfg=args.target)
    elif args.cmd == "build-flash":
        res = build_and_flash(args.project, target_cfg=args.target, skip_flash=args.build_only)
    elif args.cmd == "doctor":
        res = check_environment()
    else:
        res = {"ok": False, "error": "未知子命令"}

    sys.stdout.reconfigure(encoding="utf-8")
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0 if res.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
