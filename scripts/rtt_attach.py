"""向"已经在运行的 OpenOCD"(例如 VS Code 里 EmberProbe / Cortex-Debug / ST 插件的调试会话) 动态开启 RTT 服务。

既可命令行单独运行, 也被 host/server/rtt_bridge.py 自动调用 —— 当用户在 VS Code 里按 F5 调试时,
无需手动运行任务或切换模式, 网页直接点【连接目标】即可自动通过 Tcl RPC 开启 19021/19022/19023 并复用该 OpenOCD。
"""
import argparse
import os
import re
import socket
import struct
import subprocess
import sys
from pathlib import Path

DEFAULT_PORTS = ((19021, 0), (19022, 1), (19023, 2))


def elf_symbol(path: str, name: str):
    """纯 Python 读取 ELF32/ELF64 小端符号表, 返回符号地址或 None。"""
    with open(path, "rb") as f:
        d = f.read()
    if d[:4] != b"\x7fELF" or d[5] != 1:
        raise ValueError("不是小端 ELF 文件")
    is64 = d[4] == 2
    if is64:
        shoff, = struct.unpack_from("<Q", d, 0x28)
        shentsize, shnum = struct.unpack_from("<HH", d, 0x3A)
    else:
        shoff, = struct.unpack_from("<I", d, 0x20)
        shentsize, shnum = struct.unpack_from("<HH", d, 0x2E)
    secs = []
    for i in range(shnum):
        o = shoff + i * shentsize
        if is64:
            _, typ, _, _, off, size, link, _, _, entsize = struct.unpack_from("<IIQQQQIIQQ", d, o)
        else:
            _, typ, _, _, off, size, link, _, _, entsize = struct.unpack_from("<IIIIIIIIII", d, o)
        secs.append((typ, off, size, link, entsize))
    for typ, off, size, link, entsize in secs:
        if typ != 2:  # SHT_SYMTAB
            continue
        stroff = secs[link][1]
        entsize = entsize or (24 if is64 else 16)
        for k in range(size // entsize):
            o = off + k * entsize
            if is64:
                st_name, _, _, _, value, _ = struct.unpack_from("<IBBHQQ", d, o)
            else:
                st_name, value, _, _, _, _ = struct.unpack_from("<IIIBBH", d, o)
            s = stroff + st_name
            e = d.index(b"\x00", s)
            if d[s:e] == name.encode():
                return value
    return None


def tcl(sock, cmd, timeout=3.0):
    """OpenOCD Tcl RPC: 命令与回复都以 0x1A 结尾。"""
    sock.sendall(cmd.encode() + b"\x1a")
    sock.settimeout(timeout)
    data = b""
    while not data.endswith(b"\x1a"):
        chunk = sock.recv(4096)
        if not chunk:
            break
        data += chunk
    return data.rstrip(b"\x1a").decode("utf-8", "replace")


def find_openocd_tcl_ports():
    """列出 openocd 进程监听的本机端口里能响应 Tcl RPC 的那些 (优先 6666)。"""
    pids = set()
    try:
        if sys.platform == "win32":
            out = subprocess.run(["tasklist", "/FO", "CSV", "/NH"], capture_output=True, text=True).stdout
            for line in out.splitlines():
                p = [x.strip('"') for x in line.split('","')]
                if len(p) > 1 and p[0].lower().startswith("openocd"):
                    pids.add(p[1])
            net = subprocess.run(["netstat", "-ano", "-p", "TCP"], capture_output=True, text=True).stdout
            ports = []
            for line in net.splitlines():
                m = re.search(r"127\.0\.0\.1:(\d+)\s+\S+\s+LISTENING\s+(\d+)", line)
                if m and m.group(2) in pids:
                    ports.append(int(m.group(1)))
        else:
            net = subprocess.run(["ss", "-ltnp"], capture_output=True, text=True).stdout
            ports = [int(m.group(1)) for m in re.finditer(r"127\.0\.0\.1:(\d+).*openocd", net)]
    except OSError:
        ports = []
    # Exclude known GDB (3333) and RTT (19021-19023) ports
    cands = sorted(set(p for p in ports if p not in (3333, 4444, 19021, 19022, 19023)), key=lambda p: (p != 6666, p))
    found = []
    for p in cands:
        try:
            s = socket.create_connection(("127.0.0.1", p), timeout=0.8)
            if tcl(s, "expr {40+2}", 0.8).strip() == "42":
                # 注意: 这里只做只读探测。绝不能对别的工具 (EmberProbe / Cortex-Debug) 拉起的 OpenOCD
                # 执行 shutdown / arp_examine 等有副作用的命令 —— 目标复位/烧录瞬间 curstate 会短暂为 reset,
                # 旧实现会因此把对方的调试服务直接关掉, 导致双方都看不到变量和波形。
                found.append(p)
            s.close()
        except (OSError, socket.timeout):
            pass
    return found


def elf_read_u32(path: str, addr: int):
    """按 PT_LOAD 段的加载地址 (LMA) 从 ELF 中读取一个 32 位小端字 (用于和芯片 Flash 比对)。失败返回 None。"""
    try:
        with open(path, "rb") as f:
            d = f.read()
        if d[:4] != b"\x7fELF" or d[4] != 1:
            return None
        phoff, = struct.unpack_from("<I", d, 0x1C)
        phentsize, phnum = struct.unpack_from("<HH", d, 0x2A)
        for i in range(phnum):
            p_type, p_off, _vaddr, p_paddr, p_filesz = struct.unpack_from("<IIIII", d, phoff + i * phentsize)
            if p_type == 1 and p_paddr <= addr and addr + 4 <= p_paddr + p_filesz:
                return struct.unpack_from("<I", d, p_off + (addr - p_paddr))[0]
    except (OSError, struct.error):
        pass
    return None


def check_firmware_match(sock, elf_path: str | None, flash_base: int = 0x08000000):
    """只读比对芯片 Flash 中的复位向量 / 初始栈指针与 ELF 是否一致 (AHB-AP 后台读取, 不暂停 CPU)。
    返回 (match, detail): match=True 一致 / False 不一致 / None 无法判断。
    不一致时, 所有基于 ELF 符号地址的功能 (EmberProbe Live Watch、RTT 控制块地址、免重编 Watch) 都会读到错误的内存。"""
    if not elf_path or not Path(elf_path).is_file():
        return None, ""
    elf_sp = elf_read_u32(elf_path, flash_base)
    elf_rv = elf_read_u32(elf_path, flash_base + 4)
    if elf_sp is None or elf_rv is None:
        return None, ""
    chip_sp = chip_rv = None
    out = tcl(sock, f"catch {{read_memory 0x{flash_base:08x} 32 2}} _rm; set _rm", 2.0).strip()
    vals = re.findall(r"0x[0-9a-fA-F]+", out)
    if len(vals) >= 2 and "error" not in out.lower():
        chip_sp, chip_rv = int(vals[0], 16), int(vals[1], 16)
    else:
        out = tcl(sock, f"capture {{mdw 0x{flash_base:08x} 2}}", 2.0)
        m = re.search(r"0x[0-9a-fA-F]+:\s+([0-9a-fA-F]{8})\s+([0-9a-fA-F]{8})", out)
        if not m:
            return None, ""
        chip_sp, chip_rv = int(m.group(1), 16), int(m.group(2), 16)
    if chip_sp == elf_sp and chip_rv == elf_rv:
        return True, ""
    return False, (f"芯片复位向量 0x{chip_rv:08X} ≠ {Path(elf_path).name} 中的 0x{elf_rv:08X}"
                   f" (MSP 0x{chip_sp:08X} vs 0x{elf_sp:08X})")


def inspect_openocd_target(tcl_port: int | None = None, elf_path: str | None = None) -> dict:
    """通过 OpenOCD Tcl RPC 快速查询目标状态与 RTT 控制块就绪情况 (只读, 兼容禁用 telnet_port 的 EmberProbe)。"""
    port = tcl_port
    if not port:
        ports = find_openocd_tcl_ports()
        if not ports:
            return {"ok": False, "port": None, "state": None, "rtt_found": False, "link_fail": False,
                    "fw_match": None, "fw_detail": ""}
        port = ports[0]
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=1.0) as s:
            st = tcl(s, "catch {[target current] curstate} _st; set _st", 1.0).strip().lower()
            ch = tcl(s, "capture {catch {rtt channels}}", 1.0)
            t_out = tcl(s, "capture {catch {targets}}", 1.0).lower()
            rtt_found = ("channels:" in ch.lower()) and ("control block not available" not in ch.lower())
            link_fail = ("fail reading ctrl/stat" in t_out) or ("error connecting dp" in t_out)
            fw_match, fw_detail = (None, "")
            if st in ("running", "halted", "debug-running"):
                fw_match, fw_detail = check_firmware_match(s, elf_path or auto_find_elf())
            return {
                "ok": True,
                "port": port,
                "state": st if st in ("running", "halted", "unknown", "reset", "debug-running") else None,
                "rtt_found": rtt_found,
                "link_fail": link_fail,
                "fw_match": fw_match,
                "fw_detail": fw_detail,
            }
    except OSError:
        return {"ok": False, "port": port, "state": None, "rtt_found": False, "link_fail": False,
                "fw_match": None, "fw_detail": ""}


_ELF_CACHE: dict = {"t": 0.0, "key": None, "val": None}


def auto_find_elf() -> str | None:
    """自动查找当前正在调试或最新编译的包含 _SEGGER_RTT 的 ELF/AXF 文件。
    优先级: RTT_ELF_PATH > 当前 VS Code 工作区 (RTT_WORKSPACE_DIR) > cwd > 常用工程根目录。
    只要高优先级目录里找到了合格 ELF 就不再看后面的目录 (避免多个工程同时存在时误用别的工程更新的 ELF)。结果缓存 10 秒。"""
    import time as _time
    env_elf = os.environ.get("RTT_ELF_PATH")
    env_ws = os.environ.get("RTT_WORKSPACE_DIR")
    key = (env_elf, env_ws, str(Path.cwd()))
    if _ELF_CACHE["key"] == key and _time.monotonic() - _ELF_CACHE["t"] < 10.0:
        return _ELF_CACHE["val"]

    def _valid(p: Path) -> bool:
        try:
            return elf_symbol(str(p), "_SEGGER_RTT") is not None
        except Exception:
            return False

    result = None
    if env_elf and Path(env_elf).is_file() and _valid(Path(env_elf)):
        result = env_elf
    roots = []
    if env_ws and Path(env_ws).is_dir():
        roots.append(Path(env_ws))
    roots.extend([Path.cwd(), Path(r"F:\qwe\NEW_Project")])
    for root in ([] if result else roots):
        if not root.is_dir():
            continue
        cands = []
        for ext in ("*.elf", "*.axf"):
            try:
                cands.extend(p for p in root.rglob(ext) if "_backup_" not in str(p))
            except OSError:
                pass
        cands.sort(key=lambda x: x.stat().st_mtime if x.exists() else 0, reverse=True)
        for p in cands:
            if _valid(p):
                result = str(p)
                break
        if result:
            break
    _ELF_CACHE.update(t=_time.monotonic(), key=key, val=result)
    return result


def _auto_find_elf_legacy() -> str | None:
    """(保留旧实现以兼容外部调用)"""
    candidates: list[Path] = []
    env_elf = os.environ.get("RTT_ELF_PATH")
    if env_elf and Path(env_elf).is_file():
        candidates.append(Path(env_elf))
    # Search active VS Code workspace first (passed via RTT_WORKSPACE_DIR), then cwd and common roots
    search_roots = []
    env_ws = os.environ.get("RTT_WORKSPACE_DIR")
    if env_ws and Path(env_ws).is_dir():
        search_roots.append(Path(env_ws))
    search_roots.extend([Path.cwd(), Path(r"F:\qwe\NEW_Project")])
    for root in search_roots:
        if not root.is_dir():
            continue
        for ext in ("*.elf", "*.axf"):
            try:
                for p in root.rglob(ext):
                    if "_backup_" not in str(p):
                        candidates.append(p)
            except OSError:
                pass
    # Sort newest first
    seen = set()
    uniq = []
    for p in sorted(candidates, key=lambda x: x.stat().st_mtime if x.exists() else 0, reverse=True):
        rp = str(p.resolve())
        if rp not in seen:
            seen.add(rp)
            uniq.append(p)
    for p in uniq:
        try:
            if elf_symbol(str(p), "_SEGGER_RTT") is not None:
                return str(p)
        except Exception:
            continue
    return None


def _port_open(port: int, timeout: float = 0.15) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=timeout):
            return True
    except OSError:
        return False


def attach_running_openocd(elf_path: str | None = None, scan_base: str | None = None,
                           scan_size: str | None = None, tcl_port: int | None = None) -> tuple[bool, str]:
    """在已运行的 OpenOCD 上通过 Tcl RPC 开启/刷新 RTT (19021/19022/19023)。返回 (ok, message)。"""
    port = tcl_port
    if not port:
        ports = find_openocd_tcl_ports()
        if not ports:
            return False, "未找到运行中的 OpenOCD Tcl 端口"
        port = ports[0]

    elf = elf_path or auto_find_elf()
    base, size, src_desc = None, None, ""
    exact_elf = False
    if elf and Path(elf).is_file():
        try:
            addr = elf_symbol(elf, "_SEGGER_RTT")
            if addr is not None:
                base, size = f"0x{addr:08x}", "0x30"
                src_desc = f"ELF {Path(elf).name} @ {base}"
                exact_elf = True
        except Exception:
            pass
    if not base:
        base = scan_base or "0x20000000"
        size = scan_size or "0x20000"
        src_desc = f"扫描 {base}+{size}"

    try:
        s = socket.create_connection(("127.0.0.1", port), timeout=2.0)
    except OSError as e:
        return False, f"无法连接 OpenOCD Tcl 端口 {port}: {e}"

    try:
        curstate = tcl(s, "catch {[target current] curstate} _st; set _st").strip().lower()
        if curstate == "reset":
            return False, f"OpenOCD (端口 {port}) 尚未连接上目标芯片 (Target not examined)，请稍后重试"

        # 先只读确认芯片里跑的就是这个 ELF。不一致时 ELF 里的 _SEGGER_RTT 地址是错的, 但不应因此拒绝服务:
        # 改为在 RAM 中扫描控制块 (它属于芯片里真正运行的固件), 同时把不一致的事实告诉调用方。
        mismatch_note = ""
        fw_match, fw_detail = check_firmware_match(s, elf if exact_elf else None)
        if fw_match is False:
            mismatch_note = (f" ⚠️ 芯片中运行的固件与 {Path(elf).name} 不一致 ({fw_detail}), "
                             f"EmberProbe 变量监视等依赖 ELF 地址的功能会读错, 请重新烧录当前 ELF")
            exact_elf = False
            base = scan_base or "0x20000000"
            size = scan_size or "0x20000"
            src_desc = f"固件与 ELF 不一致, 改为扫描 {base}+{size}"

        tnames = tcl(s, "catch {target names} _tn; set _tn").lower()
        is_h7 = "stm32h7" in tnames

        tcl(s, "catch {rtt stop}")
        r = tcl(s, f"rtt setup {base} {size} {{SEGGER RTT}}")
        if r.strip():
            return False, f"rtt setup 失败: {r.strip()}"
        out = tcl(s, "capture {catch {rtt start}}")
        found_cb = "Control block found" in out
        if not found_cb and "No control block" in out:
            # 扫描回退: 所有芯片都试 0x20000000 (只扫到用户给定大小); 仅 STM32H7 额外试 AXI SRAM 0x24000000
            # (对 G4/F4 去读 0x24000000 会产生 AP 总线错误, 干扰同一 OpenOCD 上 EmberProbe 的变量采样)
            fallbacks = [("0x20000000", scan_size or "0x20000")]
            if is_h7:
                fallbacks = [("0x20000000", "0x20000"), ("0x24000000", "0x40000")]
            for fb_base, fb_size in fallbacks:
                if fb_base.lower() == base.lower():
                    continue
                tcl(s, "catch {rtt stop}")
                tcl(s, f"rtt setup {fb_base} {fb_size} {{SEGGER RTT}}")
                out2 = tcl(s, "capture {catch {rtt start}}")
                if "Control block found" in out2:
                    src_desc = f"自动回退扫描 {fb_base}+{fb_size}"
                    found_cb = True
                    break
            if not found_cb and exact_elf:
                # 若因芯片停在 main() 入口断点尚未执行 RTT_Param_Init(), 恢复 ELF 精确地址等待后续继续运行
                tcl(s, "catch {rtt stop}")
                tcl(s, f"rtt setup {base} {size} {{SEGGER RTT}}")

        # 共享别人的 OpenOCD 时 RTT 轮询不能太激进: 2ms 轮询会占满 CMSIS-DAP 的 USB 往返带宽,
        # EmberProbe 的变量采样连续超时后会自动停用 Live Watch (表现为双方都看不到数据)。
        # 10ms (100Hz) 轮询 + 4KB 上行缓冲足够承载 1kHz×8 通道 JustFloat 波形。
        tcl(s, "catch {rtt polling_interval 10}")
        for p, ch in DEFAULT_PORTS:
            if not _port_open(p):
                tcl(s, f"catch {{rtt server start {p} {ch}}} e; set e")
        if not found_cb and curstate in ("halted", "debug-running"):
            return True, (f"已挂载 Tcl 端口 {port} ({src_desc}) · ⏸️ 芯片当前暂停在断点 (如 main 入口)，"
                          f"按 F5 继续运行后将自动同步参数{mismatch_note}")
        return True, f"已通过 Tcl 端口 {port} 在调试会话的 OpenOCD 上自动开启 RTT ({src_desc}){mismatch_note}"
    finally:
        try:
            s.close()
        except Exception:
            pass


def main() -> int:
    ap = argparse.ArgumentParser(description="通过 OpenOCD Tcl RPC 动态开启 RTT 服务 (配合调试插件使用)")
    ap.add_argument("--elf", help="固件 ELF, 从中读取 _SEGGER_RTT 精确地址 (不填则自动搜索最新 ELF)")
    ap.add_argument("--scan", nargs=2, metavar=("BASE", "SIZE"), help="无 ELF 时扫描范围, 如 0x20000000 0x20000")
    ap.add_argument("--tcl-port", type=int, help="OpenOCD Tcl RPC 端口 (默认自动探测 openocd 进程)")
    ap.add_argument("--stop", action="store_true", help="停止 RTT 及其 TCP 服务")
    a = ap.parse_args()

    if a.stop:
        port = a.tcl_port or (find_openocd_tcl_ports() or [None])[0]
        if not port:
            print("未找到运行中的 OpenOCD Tcl 端口", file=sys.stderr)
            return 2
        s = socket.create_connection(("127.0.0.1", port), timeout=3)
        for p, _ in DEFAULT_PORTS:
            tcl(s, f"catch {{rtt server stop {p}}}")
        print(tcl(s, "catch {rtt stop} e; set e") or "RTT 已停止")
        s.close()
        return 0

    scan_b, scan_s = (a.scan[0], a.scan[1]) if a.scan else (None, None)
    ok, msg = attach_running_openocd(elf_path=a.elf, scan_base=scan_b, scan_size=scan_s, tcl_port=a.tcl_port)
    print(msg, file=sys.stdout if ok else sys.stderr)
    return 0 if ok else 2


if __name__ == "__main__":
    sys.exit(main())
