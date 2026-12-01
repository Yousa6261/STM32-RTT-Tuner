#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
STM32 SEGGER RTT Web Bridge Server
跨平台、零强制第三方依赖的 RTT Web 桥接网关
支持:
1. Direct J-Link Mode (通过 pylink-square 直连硬件)
2. Telnet Mode (通过 TCP 连接 J-Link RTT 端口 19021)
3. Mock Simulation Mode (虚拟单片机仿真，开箱即测)
"""

import os
import re
import sys
import time
import json
import socket
import select
import asyncio
import hashlib
import base64
import struct
import math
import mimetypes
import subprocess
from array import array
from collections import deque
from pathlib import Path
from typing import Set, Optional, Dict, Any

# 可选导入 pylink
try:
    import pylink
    HAS_PYLINK = True
except ImportError:
    HAS_PYLINK = False

BASE_DIR = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
ROOT_DIR = BASE_DIR if hasattr(sys, "_MEIPASS") else BASE_DIR.parent.parent
WEB_DIR = (BASE_DIR / "web") if (BASE_DIR / "web").exists() else (BASE_DIR.parent / "web")
CHIPS_FILE = WEB_DIR / "chips.json"   # 芯片配置单一数据源 (网页预设与网关共用, v3 P0)
ALLOW_LAN = False                     # --lan 开启时放行局域网私网 Origin 并监听 0.0.0.0

sys.path.insert(0, str(BASE_DIR))
from capture_proto import CaptureDecoder  # noqa: E402  (v3 P2: RTT Ch2 触发采集)
from mock_capture import MockCapture      # noqa: E402


def find_openocd_cmd() -> list:
    """优先使用内置 runtime/openocd，其次系统 PATH，再次自动探测 EmberProbe / EIDE / xPack / STM32CubeCLT 的 OpenOCD。"""
    import glob as _glob
    import shutil as _shutil

    exe_name = "openocd.exe" if os.name == "nt" else "openocd"
    # 1. 内置便携包 / 仓库根目录 runtime/openocd
    for base in (ROOT_DIR, ROOT_DIR.parent.parent):
        bundled = base / "runtime" / "openocd" / "bin" / exe_name
        scripts = base / "runtime" / "openocd" / "openocd" / "scripts"
        if bundled.exists():
            # 使用相对于 cwd=ROOT_DIR 的纯 ASCII 相对路径，彻底规避含中文/空格/括号路径下 OpenOCD JimTcl 解析 -s 路径失败的问题。
            if scripts.exists():
                rel_scripts = os.path.relpath(scripts, ROOT_DIR).replace("\\", "/")
                return [str(bundled), "-s", rel_scripts]
            return [str(bundled)]

    # 2. 系统 PATH
    in_path = _shutil.which("openocd")
    if in_path:
        return [in_path]

    # 3. 常见嵌入式插件与工具链自带 OpenOCD (EmberProbe / EIDE / xPack / STM32CubeCLT)
    patterns = []
    if os.name == "nt":
        appdata = os.environ.get("APPDATA", "")
        user_prof = os.environ.get("USERPROFILE", "")
        local_app = os.environ.get("LOCALAPPDATA", "")
        if user_prof:
            patterns.extend([
                os.path.join(user_prof, "AppData", "Roaming", "Code", "User", "globalStorage",
                             "bakesheep.emberprobe", "emberprobe", "openocd*", "bin", exe_name),
                os.path.join(user_prof, "AppData", "Roaming", "Code", "User", "profiles", "*", "globalStorage",
                             "bakesheep.emberprobe", "emberprobe", "openocd*", "bin", exe_name),
                os.path.join(user_prof, ".eide", "tools", "openocd*", "bin", exe_name),
            ])
        if appdata:
            patterns.extend([
                os.path.join(appdata, "xPacks", "@xpack-dev-tools", "openocd", "*", ".content", "bin", exe_name),
                os.path.join(appdata, "xPacks", "@xpack-dev-tools", "openocd", "*", "bin", exe_name),
            ])
        if local_app:
            patterns.append(os.path.join(local_app, "stm32cube", "bundles", "openocd*", "*", "bin", exe_name))
        patterns.extend([
            r"C:\ST\STM32CubeCLT*\OpenOCD\bin\openocd.exe",
            r"C:\OpenOCD*\bin\openocd.exe",
        ])

    for pat in patterns:
        for hit in sorted(_glob.glob(pat), reverse=True):
            hp = Path(hit)
            if hp.is_file():
                root = hp.parent.parent
                for s_cand in (root / "openocd" / "scripts", root / "share" / "openocd" / "scripts", root / "scripts"):
                    if s_cand.is_dir():
                        return [str(hp), "-s", str(s_cand).replace("\\", "/")]
                return [str(hp)]

    return ["openocd"]


def _is_port_open(host: str = "127.0.0.1", port: int = 19021, timeout: float = 0.25) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False

def _list_usb_ids() -> list:
    """枚举当前 USB 设备 [(PNPDeviceID, Name)] (仅 Windows)。较慢 (约 1~5 s), 须在线程中调用。"""
    if os.name != "nt":
        return []
    ps = ("Get-CimInstance Win32_PnPEntity | Where-Object { $_.PNPDeviceID -like 'USB*' } | "
          "ForEach-Object { $_.PNPDeviceID + '|' + $_.Name }")
    try:
        out = subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True,
                             text=True, timeout=10, errors="replace").stdout
    except (OSError, subprocess.TimeoutExpired):
        return []
    devs = []
    for line in out.splitlines():
        if "|" in line:
            pid, name = line.split("|", 1)
            devs.append((pid.strip().upper(), name.strip()))
    return devs


def probe_kind_order(devs: list) -> tuple:
    """按已插入的调试器给出尝试顺序: (顺序列表, 实际检测到的列表)。kind ∈ stlink / wch / cmsis。
    ST-Link > WCH-Link > 其他 CMSIS-DAP; 未检测到的类型排在后面作为兜底。"""
    ids = [d[0] for d in devs]
    names = [d[1].upper() for d in devs]
    found = []
    if any(i.startswith("USB\\VID_0483") for i in ids):
        found.append("stlink")
    if any(i.startswith(("USB\\VID_1A86&PID_8012", "USB\\VID_1A86&PID_8011")) for i in ids):
        found.append("wch")
    if any(i.startswith("USB\\VID_0D28") for i in ids) or any("CMSIS-DAP" in n for n in names):
        found.append("cmsis")
    order = list(found)
    for k in ("cmsis", "wch", "stlink") if not found else ("stlink", "cmsis", "wch"):
        if k not in order:
            order.append(k)
    return order, found


def _openocd_process_running() -> bool:
    """系统中是否已有 openocd 进程 (如 一键启动全套 拉起的窗口仍在初始化, 此时 19021 尚未监听)"""
    try:
        if os.name == "nt":
            out = subprocess.run(["tasklist", "/FI", "IMAGENAME eq openocd.exe", "/NH"], capture_output=True,
                                 text=True, timeout=5, errors="replace").stdout
            return "openocd.exe" in out.lower()
        return subprocess.run(["pgrep", "-x", "openocd"], capture_output=True, timeout=3).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


# 会与 OpenOCD 争抢同一个调试器 / 把 CPU 停住的常见工具 (进程名 -> 显示名)
_COMPETING_TOOLS = {
    "uv4.exe": "Keil uVision (UV4.exe)",
    "stm32cubeprogrammer.exe": "STM32CubeProgrammer",
    "stm32_programmer_cli.exe": "STM32_Programmer_CLI",
    "st-link_gdbserver.exe": "ST-LINK_gdbserver",
    "jlink.exe": "J-Link Commander",
    "jlinkgdbserver.exe": "J-Link GDB Server",
    "jlinkgdbservercl.exe": "J-Link GDB Server",
    "stm32cubeide.exe": "STM32CubeIDE",
}


def competing_tools() -> list:
    """当前正在运行、会与 OpenOCD 争抢调试器的工具 (仅 Windows; 同步调用, 约 0.1~0.5 s)"""
    tools = []
    if os.name == "nt":
        try:
            out = subprocess.run(["tasklist", "/NH", "/FO", "CSV"], capture_output=True, text=True, timeout=6,
                                 errors="replace").stdout.lower()
            for exe, label in _COMPETING_TOOLS.items():
                if f'"{exe}"' in out and label not in tools:
                    tools.append(label)
        except (OSError, subprocess.TimeoutExpired):
            pass
    return tools


def diagnose_link(telnet_port: int = 4444) -> dict:
    """同步 (须在线程中调用): 检查 \"为什么固件没有响应\" —— 是否有别的调试工具在占用调试器, OpenOCD 看到的目标状态。
    优先通过 OpenOCD Tcl RPC (6666 等端口, 兼容禁用 telnet_port 的 EmberProbe) 快速查询, 失败再回退 telnet 4444。
    返回 {"tools": [...], "state": "running|halted|unknown|reset|None", "link_fail": bool, "rtt_found": bool}"""
    tools = competing_tools()
    state, link_fail, rtt_found = None, False, False
    try:
        scripts_dir = str(ROOT_DIR / "scripts")
        if scripts_dir not in sys.path:
            sys.path.insert(0, scripts_dir)
        import rtt_attach
        info = rtt_attach.inspect_openocd_target()
        if info.get("ok"):
            return {
                "tools": tools,
                "state": info.get("state"),
                "link_fail": bool(info.get("link_fail")),
                "rtt_found": bool(info.get("rtt_found")),
                "fw_match": info.get("fw_match"),
                "fw_detail": info.get("fw_detail", ""),
            }
    except Exception:
        pass
    try:
        with socket.create_connection(("127.0.0.1", telnet_port), timeout=1.0) as s:
            s.settimeout(1.5)
            try:
                s.recv(2048)
            except OSError:
                pass
            s.sendall(b"targets\n")
            time.sleep(0.5)
            txt = s.recv(8192).decode("ascii", "ignore").lower()
            link_fail = ("fail reading ctrl/stat" in txt) or ("error connecting dp" in txt)
            for line in txt.splitlines():
                if "cortex_m" in line:
                    for st in ("halted", "running", "unknown", "reset", "debug-running"):
                        if st in line:
                            state = st
                            break
    except OSError:
        pass
    return {"tools": tools, "state": state, "link_fail": link_fail, "rtt_found": rtt_found}


def format_link_diag(d: dict) -> str:
    parts = []
    if d.get("fw_match") is False:
        parts.append("芯片中正在运行的固件与当前工程编译出的 ELF 不一致 (" + str(d.get("fw_detail", "")) + ")。"
                     "RTT 控制块地址与 EmberProbe 变量地址都取自 ELF, 固件不一致时会全部读错/读不到。请先重新烧录当前 ELF")
    if d.get("tools"):
        parts.append("检测到 " + "、".join(d["tools"]) + " 正在运行 —— 它们与 OpenOCD **不能同时占用同一个 ST-Link / 调试器** "
                     "(Keil 的调试会话还会把 CPU 停住)。请在 Keil 里点 Stop 退出调试 (只用它编译烧录即可) 或直接关闭这些工具, 然后在网页重新点【连接目标】")
    if d.get("link_fail") or d.get("state") == "reset":
        parts.append("OpenOCD 报告 SWD 链路读取失败 (Fail reading CTRL/STAT): 调试器与芯片之间的通信已中断或被其他进程抢占, "
                     "请关闭抢占调试器的软件、拔插调试器后重连, 并把 SWD 时钟降到 1MHz")
    elif d.get("state") in ("halted", "debug-running"):
        parts.append("OpenOCD 看到目标处于【暂停】状态: CPU 被调试器/断点停住 (例如 VS Code 按 F5 进入调试后默认停在 main 入口断点，此时 RTT 尚未初始化)。请在 VS Code 顶部调试栏按【F5 / ▶ 继续】让程序跑起来，面板将自动加载参数与波形")
    elif d.get("state") == "unknown":
        parts.append("OpenOCD 无法确定目标状态 (unknown): SWD 链路不稳定或被别的工具占用")
    return "；".join(parts)


# 连接参数校验 (v3 P0 安全修复): openocd_target / openocd_ram 会被拼进 OpenOCD 的 Tcl 命令 (-c "..."),
# 未校验时可注入任意 Tcl 语句。只接受下列格式。
RE_OCD_TARGET = re.compile(r"^[a-z0-9_]{2,32}$")
RE_HEX_ADDR = re.compile(r"^0x[0-9a-fA-F]{1,8}$")
RE_HOSTNAME = re.compile(r"^[A-Za-z0-9.\-]{1,253}$")
RE_CHIP_ID = re.compile(r"^[a-z0-9_]{1,32}$")


def load_chips() -> Dict[str, dict]:
    """读取 chips.json, 返回 {id: profile}; 文件缺失或格式错误时返回空字典 (回退到按系列推断)。"""
    try:
        data = json.loads(CHIPS_FILE.read_text(encoding="utf-8"))
        out = {}
        for c in data.get("chips", []):
            if (RE_CHIP_ID.match(str(c.get("id", ""))) and RE_OCD_TARGET.match(str(c.get("openocd_target", "")))
                    and RE_HEX_ADDR.match(str(c.get("ram_base", ""))) and RE_HEX_ADDR.match(str(c.get("rtt_scan_size", "")))):
                out[c["id"]] = c
        return out
    except (OSError, ValueError):
        return {}


def is_local_origin(origin: Optional[str], allow_lan: Optional[bool] = None) -> bool:
    """WebSocket 跨站劫持防护 (v3 P0 安全修复)。
    浏览器对 WebSocket 不做同源限制: 用户浏览器中打开的任意网页都能连 ws://127.0.0.1:8765 并下发 $SET 指令。
    浏览器发起的握手一定带 Origin 头, 因此: 无 Origin (Python/VOFA 等非浏览器客户端) 放行;
    有 Origin 时默认只接受 http(s)://127.0.0.1 / localhost / [::1] (任意端口);
    若开启 --lan (局域网共享模式), 额外放行 RFC1918 私网 IPv4 (10.x / 192.168.x / 172.16-31.x)。"""
    if origin is None:
        return True
    try:
        import ipaddress
        from urllib.parse import urlsplit
        u = urlsplit(origin.strip())
        if u.scheme == "vscode-webview":
            return True
        if u.scheme not in ("http", "https"):
            return False
        host = (u.hostname or "").lower()
        if host in ("127.0.0.1", "localhost", "::1"):
            return True
        if allow_lan if allow_lan is not None else ALLOW_LAN:
            ip = ipaddress.ip_address(host)
            return ip.is_loopback or ip.is_private or ip.is_link_local
        return False
    except ValueError:
        return False

# Windows asyncio Proactor socket.shutdown 异常静音修复 (WinError 10054)
if sys.platform == 'win32':
    try:
        from asyncio.proactor_events import _ProactorBasePipeTransport
        _orig_call_conn_lost = _ProactorBasePipeTransport._call_connection_lost
        def _safe_call_connection_lost(self, exc):
            try:
                _orig_call_conn_lost(self, exc)
            except ConnectionResetError:
                if getattr(self, '_sock', None) is not None:
                    try:
                        self._sock.close()
                    except Exception:
                        pass
                    self._sock = None
                if getattr(self, '_server', None) is not None:
                    try:
                        self._server._detach(self)
                    except Exception:
                        pass
                    self._server = None
                self._called_connection_lost = True
            except Exception:
                pass
        _ProactorBasePipeTransport._call_connection_lost = _safe_call_connection_lost
    except Exception:
        pass


# ============================================================================
# 轻量级 RFC 6455 WebSocket 帧协议编解码 (纯 Python 标准库实现)
# ============================================================================

def make_ws_handshake_response(key: str) -> bytes:
    magic = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
    accept_val = base64.b64encode(hashlib.sha1(key.encode('utf-8') + magic).digest()).decode('ascii')
    response = (
        "HTTP/1.1 101 Switching Protocols\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Accept: {accept_val}\r\n"
        "\r\n"
    )
    return response.encode('ascii')


def encode_ws_frame(message, opcode: int = 0x1) -> bytes:
    """message: str (文本帧, opcode 0x1) 或 bytes (二进制帧需传 opcode=0x2)"""
    payload = message.encode('utf-8') if isinstance(message, str) else bytes(message)
    length = len(payload)
    header = bytearray()
    header.append(0x80 | opcode)  # FIN = 1
    
    if length < 126:
        header.append(length)
    elif length < 65536:
        header.append(126)
        header.extend(struct.pack('>H', length))
    else:
        header.append(127)
        header.extend(struct.pack('>Q', length))
        
    return bytes(header) + payload


# ---------------------------------------------------------------------------
# v3.1 Ch1 二进制波形帧 (网页订阅 wave_subscribe{format:"bin"} 后改用此格式推送)
# 布局 (小端): u8 kind=1 | u8 nch | u16 decim | u32 nframes | f32 fps | u32 resync | f32[nframes*nch] 行优先
# 相比 JSON: 免去逐值 float(f"{v:.7g}") 格式化与浏览器 JSON.parse, NaN/Inf 原样传递 (无需转 null)。
# ---------------------------------------------------------------------------
WAVE_BIN_KIND = 1
WAVE_BIN_HEADER = struct.Struct('<BBHIfI')


def minmax_decimate(rows: list, max_out: int):
    """分段 min/max 抽取: 每 2*decim 帧输出 2 帧 (各通道按先后顺序放置该段的极小/极大值),
    尖峰与毛刺不会像等间隔抽点那样被漏掉。返回 (rows_out, decim)。"""
    n = len(rows)
    if max_out < 2 or n <= max_out:
        return rows, 1
    decim = -(-n // max_out)            # ceil(n / max_out)
    bucket = 2 * decim
    nch = len(rows[0])
    out = []
    nan = float("nan")
    for s in range(0, n, bucket):
        seg = rows[s:s + bucket]
        r_first, r_second = [nan] * nch, [nan] * nch
        for c in range(nch):
            lo = hi = None
            ilo = ihi = 0
            for k, fr in enumerate(seg):
                v = fr[c]
                if v - v != 0:          # NaN / Inf
                    continue
                if lo is None or v < lo:
                    lo, ilo = v, k
                if hi is None or v > hi:
                    hi, ihi = v, k
            if lo is not None:
                if ilo <= ihi:
                    r_first[c], r_second[c] = lo, hi
                else:
                    r_first[c], r_second[c] = hi, lo
        out.append(r_first)
        out.append(r_second)
    return out, decim


def encode_wave_binary(frames: list, fps: float, resync: int, max_frames: Optional[int] = None) -> Optional[bytes]:
    """把 JustFloat 帧列表编码为二进制波形帧; max_frames 给定时超出部分做 min/max 抽取 (局域网模式)。"""
    if not frames:
        return None
    nch = len(frames[-1])
    if not (1 <= nch <= 32):
        return None
    rows = [f for f in frames if len(f) == nch]
    decim = 1
    if max_frames:
        rows, decim = minmax_decimate(rows, max_frames)
    arr = array('f', (v for fr in rows for v in fr))
    if sys.byteorder != 'little':
        arr.byteswap()
    header = WAVE_BIN_HEADER.pack(WAVE_BIN_KIND, nch, min(decim, 65535), len(rows), float(fps or 0.0),
                                  int(resync) & 0xFFFFFFFF)
    return header + arr.tobytes()


def _peer_is_lan(writer) -> bool:
    """WebSocket 客户端是否来自非回环地址 (局域网共享模式下的同伴设备)"""
    try:
        import ipaddress
        peer = writer.get_extra_info('peername')
        if not peer:
            return False
        ip = ipaddress.ip_address(str(peer[0]).split('%')[0])
        if getattr(ip, 'ipv4_mapped', None):
            ip = ip.ipv4_mapped
        return not ip.is_loopback
    except Exception:
        return False


def _set_tcp_nodelay(writer, sndbuf: Optional[int] = None) -> None:
    """开启 TCP_NODELAY 消除 Nagle 拼包延迟; 可选限制 SO_SNDBUF 防止慢客户端积压多秒旧帧。"""
    try:
        sock = writer.get_extra_info("socket") if writer is not None else None
        if sock is not None:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            if sndbuf is not None and sndbuf > 0:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, int(sndbuf))
    except Exception:
        pass


class WSConnection:
    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        self.reader = reader
        self.writer = writer
        _set_tcp_nodelay(writer)
        self.closed = False
        # v3.1: Ch1 波形推送方式。None = 旧版 JSON (未订阅的旧网页/脚本客户端, 保持兼容);
        #       'full' = 二进制全速 (不抽取); 'decim' = 二进制 + 分段 min/max 抽取 (局域网默认)
        self.wave_mode: Optional[str] = None
        self.is_lan = _peer_is_lan(writer)

    async def send_text(self, text: str):
        if self.closed:
            return
        try:
            frame = encode_ws_frame(text)
            self.writer.write(frame)
            await self.writer.drain()
        except Exception:
            self.closed = True

    async def send_bytes(self, data: bytes):
        if self.closed:
            return
        try:
            self.writer.write(encode_ws_frame(data, opcode=0x2))
            await self.writer.drain()
        except Exception:
            self.closed = True

    async def send_json(self, data: dict):
        await self.send_text(json.dumps(data, ensure_ascii=False))

    async def read_frame(self) -> Optional[str]:
        try:
            head = await self.reader.readexactly(2)
        except (asyncio.IncompleteReadError, ConnectionResetError):
            self.closed = True
            return None

        opcode = head[0] & 0x0F
        masked = (head[1] & 0x80) != 0
        payload_len = head[1] & 0x7F

        if opcode == 0x8:  # Close frame
            self.closed = True
            return None
        if opcode == 0x9:  # Ping
            pong = encode_ws_frame("", opcode=0xA)
            self.writer.write(pong)
            await self.writer.drain()
            return await self.read_frame()

        if payload_len == 126:
            ext_len = await self.reader.readexactly(2)
            payload_len = struct.unpack('>H', ext_len)[0]
        elif payload_len == 127:
            ext_len = await self.reader.readexactly(8)
            payload_len = struct.unpack('>Q', ext_len)[0]

        mask = None
        if masked:
            mask = await self.reader.readexactly(4)

        payload = await self.reader.readexactly(payload_len)
        if masked and mask:
            unmasked = bytearray(payload_len)
            for i in range(payload_len):
                unmasked[i] = payload[i] ^ mask[i % 4]
            payload = bytes(unmasked)

        return payload.decode('utf-8', errors='replace')


# ============================================================================
# RTT 驱动层实现 (直连 / Telnet / Mock 仿真)
# ============================================================================

class MockSTM32Engine:
    """虚拟 STM32 仿真器，模拟真实 RTT 交互、参数寄存器与遥测输出"""
    def __init__(self):
        self.params: Dict[str, Dict[str, Any]] = {
            "pid_kp": {"val": 1.85, "type": 0, "min": 0.0, "max": 50.0},
            "pid_ki": {"val": 0.12, "type": 0, "min": 0.0, "max": 10.0},
            "pid_kd": {"val": 0.05, "type": 0, "min": 0.0, "max": 5.0},
            "target_speed": {"val": 1500.0, "type": 0, "min": -6000.0, "max": 6000.0},
            "max_current": {"val": 3000, "type": 1, "min": 0.0, "max": 8000.0},
            "work_mode": {"val": 1, "type": 1, "min": 1.0, "max": 3.0},
            "motor_en": {"val": 0, "type": 3, "min": 0.0, "max": 1.0},
        }
        self.actual_speed = 0.0
        self.t = 0.0

    def generate_justfloat(self) -> bytes:
        """生成 3 路高速虚拟浮点波形 (VOFA+ JustFloat 协议: 3x float + 00 00 80 7F)"""
        import math
        self.t += 0.05
        sin_val = math.sin(self.t) * 100.0
        cos_val = math.cos(self.t) * 80.0
        target = float(self.params["target_speed"]["val"])
        return struct.pack("<3f", sin_val, cos_val, target) + b"\x00\x00\x80\x7f"

    def process_command(self, cmd: str) -> list[str]:
        cmd = cmd.strip()
        replies = []
        if not cmd:
            return replies

        if cmd == "$PING":
            replies.append("$ACK:PONG\n")
            return replies

        if cmd == "$GET:ALL":
            for name, meta in self.params.items():
                val_str = f"{meta['val']:.4f}" if meta['type'] == 0 else str(meta['val'])
                replies.append(f"$ACK:PARAM:{name}={val_str}:{meta['type']}:{meta['min']}:{meta['max']}\n")
            replies.append(f"$ACK:PARAM_LIST_END:{len(self.params)}\n")
            return replies

        if cmd.startswith("$GET:"):
            name = cmd[5:]
            if name in self.params:
                meta = self.params[name]
                val_str = f"{meta['val']:.4f}" if meta['type'] == 0 else str(meta['val'])
                replies.append(f"$ACK:GET:{name}={val_str}\n")
            else:
                replies.append(f"$ACK:ERR:NOT_FOUND:{name}\n")
            return replies

        if cmd.startswith("$SET:"):
            pairs = cmd[5:].split(",")
            for pair in pairs:
                if "=" not in pair:
                    continue
                name, val_s = pair.split("=", 1)
                name = name.strip()
                val_s = val_s.strip()
                if name in self.params:
                    try:
                        v = float(val_s)
                        meta = self.params[name]
                        if v < meta["min"] or v > meta["max"]:
                            replies.append(f"$ACK:ERR:OUT_OF_RANGE:{name}={v}[{meta['min']}..{meta['max']}]\n")
                        else:
                            if meta["type"] == 3:
                                meta["val"] = 1 if (v > 0.5 or int(v) > 0) else 0
                            elif meta["type"] in (1, 2):
                                meta["val"] = int(v)
                            else:
                                meta["val"] = v
                            val_str = f"{meta['val']:.4f}" if meta['type'] == 0 else str(meta['val'])
                            replies.append(f"$ACK:SET:{name}={val_str}\n")
                    except ValueError:
                        replies.append(f"$ACK:ERR:INVALID_VAL:{name}\n")
                else:
                    replies.append(f"$ACK:ERR:NOT_FOUND:{name}\n")
            return replies

        replies.append(f"$ACK:ERR:UNKNOWN_CMD:{cmd}\n")
        return replies

    # 真实固件 SEGGER_RTT_printf 经 vsnprintf 格式化到 SEGGER_RTT_PRINTF_BUFFER_SIZE (64B)
    # 的栈缓冲，超长会被截断并丢失行尾 '\n'。仿真帧必须同样满足 <= 63 字节，否则仿真
    # 会展示真机根本发不出来的帧。
    MAX_FRAME_LEN = 63

    def generate_telemetry(self) -> str:
        """高速运动帧 (仿真循环每 10ms 调用)：与原始仿真格式一致，驱动网页波形"""
        if self.params["motor_en"]["val"] == 1:
            target = float(self.params["target_speed"]["val"])
            self.actual_speed += (target - self.actual_speed) * 0.1
        else:
            self.actual_speed *= 0.9
        return (f"$DATA:target={self.params['target_speed']['val']},"
                f"actual={self.actual_speed:.1f},mode={self.params['work_mode']['val']}\n")

    def generate_status_telemetry(self) -> str:
        """低速状态帧 (每 100ms)：演示数控电源类量值。键名刻意避开运动帧中的 mode，
        防止同一看板磁贴在两种含义之间来回切换。"""
        v_out = 12.00 + (self.actual_speed / 2000.0) * 0.85
        i_out = max(0.12, abs(self.actual_speed / 600.0) * 0.72)
        p_out = v_out * i_out
        temp = 36.5 + (i_out * 2.1)
        cvcc = "CV" if i_out < 2.0 else "CC"
        return (f"$DATA:v_out={v_out:.2f},i_out={i_out:.2f},p_out={p_out:.2f},"
                f"temp={temp:.1f},cvcc={cvcc}\n")


class RateEstimator:
    """Ch1 帧率估计 (FIX-024): 滑动窗口内 "第 1 批之后到达的帧数 / 首末批时间差"。

    经无线 DAPLink 时 OpenOCD 约每 120ms 成批送出数据。旧实现按 1s 固定窗口计数,
    窗内落入 8 批或 9 批使结果在 ~240/~270 间跳动 (约 12%)。本算法以批次到达时刻为端点,
    与批次相位无关, 误差约为 时间戳抖动/窗口长度 (约 1%)。
    """

    def __init__(self, window: float = 2.0, min_span: float = 0.2):
        self.window = window
        self.min_span = min_span
        self._hist = deque()   # (t, n)
        self._total = 0

    def add(self, t: float, n: int) -> None:
        if n <= 0:
            return
        self._hist.append((t, n))
        self._total += n
        while len(self._hist) > 2 and t - self._hist[0][0] > self.window:
            self._total -= self._hist.popleft()[1]

    def fps(self) -> float:
        if len(self._hist) < 2:
            return 0.0
        span = self._hist[-1][0] - self._hist[0][0]
        if span < self.min_span:
            return 0.0
        return (self._total - self._hist[0][1]) / span


class JustFloatDecoder:
    """VOFA+ JustFloat 流解码器 (RTT Channel 1 -> 网页波形, 2026-10-23 新增)

    帧格式: N 个 little-endian float32 + 帧尾 00 00 80 7F。N 不在协议里, 需从流中推断:
      1. 未锁定: 丢弃首个帧尾之前的残段, 之后按相邻帧尾间距得到候选通道数,
         同一通道数连续出现 LOCK_COUNT 次才锁定 (防止数据中偶然出现的帧尾字节造成误判);
      2. 已锁定: 不再搜索帧尾, 直接检查 4*N 偏移处是否为帧尾; 不是则计一次重同步并回到未锁定。
    """
    TAIL = b"\x00\x00\x80\x7f"
    LOCK_COUNT = 3
    MAX_CH = 32
    MAX_BUF = 1 << 16

    def __init__(self):
        self.buf = bytearray()
        self.nch: Optional[int] = None
        self._cand: Optional[int] = None
        self._cand_hits = 0
        self._synced = False
        self.resync_count = 0
        self.frame_count = 0

    def feed(self, data: bytes) -> list:
        self.buf += data
        out = []
        while True:
            if self.nch is not None:
                need = 4 * self.nch + 4
                if len(self.buf) < need:
                    break
                if self.buf[4 * self.nch:need] == self.TAIL:
                    out.append(struct.unpack_from(f"<{self.nch}f", self.buf, 0))
                    del self.buf[:need]
                    self.frame_count += 1
                    continue
                # 失配: 解锁并从下一个帧尾重新同步
                self.resync_count += 1
                self.nch = None
                self._cand, self._cand_hits, self._synced = None, 0, False
                continue

            idx = self.buf.find(self.TAIL)
            if idx < 0:
                if len(self.buf) > self.MAX_BUF:      # 长时间无帧尾 (非 JustFloat 数据), 防止无限增长
                    del self.buf[:-3]
                break
            if not self._synced:
                del self.buf[:idx + 4]                 # 丢弃残段, 从帧边界开始
                self._synced = True
                continue
            n_bytes = idx
            del_len = idx + 4
            if n_bytes > 0 and n_bytes % 4 == 0 and n_bytes // 4 <= self.MAX_CH:
                n = n_bytes // 4
                if n == self._cand:
                    self._cand_hits += 1
                else:
                    self._cand, self._cand_hits = n, 1
                out.append(struct.unpack_from(f"<{n}f", self.buf, 0))
                self.frame_count += 1
                if self._cand_hits >= self.LOCK_COUNT:
                    self.nch = n
            else:
                self._cand, self._cand_hits = None, 0
            del self.buf[:del_len]
        # 锁定前不同长度的候选帧不对外输出混合通道数: 只保留与当前候选一致的帧
        if out and self._cand is not None:
            out = [f for f in out if len(f) == self._cand]
        return out


def encode_justfloat(values) -> bytes:
    """与固件 RTT_Send_JustFloat 相同的编码 (仿真模式与测试使用；将 +Inf 替换为 NaN 以防假帧尾失步)"""
    safe_vals = [float("nan") if isinstance(v, float) and math.isinf(v) and v > 0 else v for v in values]
    return struct.pack(f"<{len(safe_vals)}f", *safe_vals) + JustFloatDecoder.TAIL


class RTTManager:
    def __init__(self, broadcast_callback, ch1_frames_callback=None):
        self.broadcast = broadcast_callback
        # Ch1 解码后的帧 (重新编码为对齐的 JustFloat 字节) 交给 AppServer 转发 1347 VOFA+ 客户端
        self.ch1_frames_cb = ch1_frames_callback
        self.mode = "mock"  # 'pylink' | 'telnet' | 'mock' | 'stlink' | 'daplink'
        self.connected = False
        self.target_device = "STM32H723VG"
        self.interface_speed = 4000
        self.host = "127.0.0.1"
        self.port = 19021
        self.openocd_target = "stm32h7x"
        self.openocd_ram = "0x24000000"
        self.chip_id: Optional[str] = None   # chips.json 中的芯片 id (v3 P0)

        self.jlink: Optional[Any] = None
        self.socket: Optional[socket.socket] = None
        self.openocd_proc: Optional[subprocess.Popen] = None
        self.mock_engine = MockSTM32Engine()
        
        self.rx_task: Optional[asyncio.Task] = None
        self.telemetry_task: Optional[asyncio.Task] = None
        self.pending_sends: Dict[str, float] = {}
        self._plist = None                   # 最近一次 $GET:ALL 的接收进度 (参数列表完整性检查)
        self._plist_retrying = False
        self.ocd_log = deque(maxlen=200)     # 自行拉起的 OpenOCD 最近输出
        self._ocd_drain = None
        self.reused = False                  # 本次连接复用了已运行的 OpenOCD (19021)
        self.user_disconnected = False       # 用户在网页上主动断开过: 此后不再因 VOFA+ 接入而自动重连
        self.status_extra = None             # AppServer 注入: () -> dict (VOFA+ 客户端数等)
        self._ocd_stopped_at = 0.0           # 网关自己拉起的 OpenOCD 最近一次被关闭的时刻 (等待 USB 释放)
        # 2026-10-23: Ch1 (JustFloat) 波形接收任务 -> 网页波形; VOFA+ 直接连 OpenOCD 19022,
        # OpenOCD RTT 服务端口不限连接数且每个连接都收到完整数据 (src/server/rtt_server.c), 两者互不抢占
        self.ch1_task: Optional[asyncio.Task] = None
        # v3 P2: Ch2 触发采集接收任务 (OpenOCD 19023 / telnet 端口+2 / 仿真)
        self.ch2_task: Optional[asyncio.Task] = None
        # v3.1: 波形分发回调 async (frames, fps, decoder); None 时按旧版 JSON 经 broadcast 推送
        self.wave_sink = None
        self.mock_capture = MockCapture(lambda k: self.mock_engine.params[k]["val"])
        self.cap_stats = {"captures": 0, "errors": 0, "crc_errors": 0}

    # 单条 wave 消息最多携带的帧数; 超出则等间隔抽取 (网页仅供观察, 全速细节请用 VOFA+)
    MAX_WAVE_FRAMES_PER_MSG = 250
    WAVE_FLUSH_INTERVAL = 0.025
    CAP_PROGRESS_INTERVAL = 0.25

    def _start_ch1(self):
        """连接成功后启动 Ch1 波形接收与 Ch2 采集接收。
        telnet 模式按约定使用 端口+1 / 端口+2, OpenOCD 模式固定 19022 / 19023。"""
        if self.ch1_task:
            self.ch1_task.cancel()
        if self.ch2_task:
            self.ch2_task.cancel()
        if self.mode == "telnet":
            host, port = self.host, self.port + 1
        else:
            host, port = "127.0.0.1", 19022
        self.ch1_task = asyncio.create_task(self._ch1_rx_loop(host, port))
        self.ch2_task = asyncio.create_task(self._ch2_rx_loop(host, port + 1))

    async def _handle_cap_events(self, events: list, dec: CaptureDecoder, last_progress: list):
        for ev in events:
            kind = ev["event"]
            if kind == "capture":
                self.cap_stats["captures"] += 1
                msg = {k: v for k, v in ev.items() if k != "event"}
                # JSON 不允许 NaN/Infinity (浏览器 JSON.parse 会整条报错), 非有限值替换为 null
                msg["channels"] = [[v if math.isfinite(v) else None for v in col] for col in ev["channels"]]
                msg["type"] = "capture"
                msg["crc_errors"] = dec.crc_errors
                await self.broadcast(msg)
            elif kind == "header":
                await self.broadcast({"type": "capture_status", "stage": "receiving", "cap_id": ev["cap_id"],
                                      "received": 0, "total": ev["total"]})
            elif kind == "progress":
                now = time.monotonic()
                if now - last_progress[0] >= self.CAP_PROGRESS_INTERVAL or ev["received"] == ev["total"]:
                    last_progress[0] = now
                    await self.broadcast({"type": "capture_status", "stage": "receiving", "cap_id": ev["cap_id"],
                                          "received": ev["received"], "total": ev["total"]})
            elif kind == "error":
                self.cap_stats["errors"] += 1
                await self.broadcast({"type": "capture_status", "stage": "error", "message": ev["message"],
                                      "crc_errors": dec.crc_errors})

    async def _ch2_rx_loop(self, host: str, port: int):
        """Ch2 (触发采集) 接收: 端口不存在 (固件未启用采集 / OpenOCD 未开 19023) 时只提示一次, 之后静默重试"""
        announced = None
        while self.connected:
            try:
                reader, writer = await asyncio.wait_for(asyncio.open_connection(host, port), 3.0)
            except Exception:
                if announced is not False:
                    await self.broadcast({"type": "capture_status", "stage": "offline",
                                          "message": f"Ch2 采集端口 {host}:{port} 未就绪 (需 OpenOCD 'rtt server start {port} 2')"})
                    announced = False
                await asyncio.sleep(3.0)
                continue
            if announced is not True:
                await self.broadcast({"type": "capture_status", "stage": "online", "message": f"已连接 Ch2 采集端口 {host}:{port}"})
                announced = True
            dec = CaptureDecoder()
            last_progress = [0.0]
            try:
                while self.connected:
                    chunk = await reader.read(65536)
                    if not chunk:
                        break
                    await self._handle_cap_events(dec.feed(chunk), dec, last_progress)
            except Exception as e:
                await self.broadcast({"type": "capture_status", "stage": "error", "message": f"Ch2 接收异常: {e}"})
            finally:
                self.cap_stats["crc_errors"] += dec.crc_errors
                try:
                    writer.close()
                except Exception:
                    pass
            if self.connected:
                announced = None
                await asyncio.sleep(1.0)

    async def _mock_capture_loop(self):
        dec = CaptureDecoder()
        last_progress = [0.0]
        await self.broadcast({"type": "capture_status", "stage": "online", "message": "仿真 Ch2 触发采集已就绪"})
        while self.connected:
            await asyncio.sleep(0.05)
            data = self.mock_capture.tick(time.monotonic())
            if data:
                await self._handle_cap_events(dec.feed(data), dec, last_progress)

    def _forward_frames(self, frames: list):
        """全部帧 (不抽取) 交给 VOFA+ 1347 转发; 回调异常不得影响网页波形"""
        if frames and self.ch1_frames_cb:
            try:
                self.ch1_frames_cb(b"".join(encode_justfloat(f) for f in frames))
            except Exception:
                pass

    async def _flush_wave(self, frames: list, fps: float, dec: "JustFloatDecoder"):
        if not frames:
            return
        # v3.1: 由 AppServer 按客户端订阅方式分发 (二进制全速 / 二进制抽取 / 旧版 JSON)
        if self.wave_sink is not None:
            await self.wave_sink(frames, fps, dec)
            return
        await self.broadcast(self.wave_json(frames, fps, dec))

    @classmethod
    def wave_json(cls, frames: list, fps: float, dec: "JustFloatDecoder") -> dict:
        """旧版 JSON 波形消息 (等间隔抽取到 MAX_WAVE_FRAMES_PER_MSG 帧以内)"""
        stride = max(1, -(-len(frames) // cls.MAX_WAVE_FRAMES_PER_MSG))
        sel = frames[::stride]
        nch = len(sel[-1])
        # JSON 不允许 NaN/Infinity (浏览器 JSON.parse 会整条报错), 非有限值替换为 null
        rows = [[float(f"{v:.7g}") if math.isfinite(v) else None for v in fr] for fr in sel if len(fr) == nch]
        return {
            "type": "wave",
            "nch": nch,
            "frames": rows,
            "fps": round(fps, 1),
            "decim": stride,
            "resync": dec.resync_count,
            "timestamp": time.time()
        }

    async def _ch1_rx_loop(self, host: str, port: int):
        announced = None
        while self.connected:
            try:
                reader, writer = await asyncio.wait_for(asyncio.open_connection(host, port), 3.0)
                _set_tcp_nodelay(writer)
            except Exception as e:
                if announced is not False:
                    await self.broadcast({"type": "wave_status", "connected": False,
                                          "message": f"Ch1 波形端口 {host}:{port} 未就绪 ({str(e) or type(e).__name__})，每 2 秒重试"})
                    announced = False
                await asyncio.sleep(2.0)
                continue
            await self.broadcast({"type": "wave_status", "connected": True,
                                  "message": f"已连接 Ch1 波形端口 {host}:{port} (JustFloat)"})
            announced = True
            dec = JustFloatDecoder()
            pending: list = []
            t_flush = time.monotonic()
            rate = RateEstimator()
            try:
                while self.connected:
                    # FIX-024: 有待发帧时, 读超时取"距下次 flush 的剩余时间";
                    # 旧实现固定 0.2s, 若一批数据被 TCP 拆成两次读到, 后半段会被压住最长 200ms 才推送。
                    if pending:
                        timeout = max(0.001, self.WAVE_FLUSH_INTERVAL - (time.monotonic() - t_flush))
                    else:
                        timeout = 0.2
                    try:
                        chunk = await asyncio.wait_for(reader.read(65536), timeout)
                        if not chunk:
                            break  # 对端关闭
                    except asyncio.TimeoutError:
                        chunk = b""
                    now = time.monotonic()
                    if chunk:
                        frames = dec.feed(chunk)
                        pending.extend(frames)
                        rate.add(now, len(frames))
                        self._forward_frames(frames)
                        # 若连接时 CPU 正停在断点 (如 VS Code F5 停在 main, 首次 $GET:ALL 已超时),
                        # 当用户点击继续运行后 Ch1 波形开始到达, 此时自动补发一次 $GET:ALL 同步参数列表
                        if (frames and self._plist is not None and not self._plist["names"]
                                and self._plist.get("warned") and not self._plist.get("auto_resynced")):
                            self._plist["auto_resynced"] = True
                            self._plist_retrying = True
                            asyncio.create_task(self.send_rtt("$GET:ALL\n"))
                    if pending and now - t_flush >= self.WAVE_FLUSH_INTERVAL:
                        await self._flush_wave(pending, rate.fps(), dec)
                        pending, t_flush = [], now
            except Exception as e:
                await self.broadcast({"type": "wave_status", "connected": False, "message": f"Ch1 接收异常: {e}"})
            finally:
                try:
                    writer.close()
                except Exception:
                    pass
            if self.connected:
                await self.broadcast({"type": "wave_status", "connected": False,
                                      "message": f"Ch1 波形端口 {host}:{port} 连接断开，重试中"})
                announced = False
                await asyncio.sleep(1.0)

    async def _mock_wave_loop(self):
        """仿真模式: 按固件 main.c 的方式生成 3 通道 JustFloat (sin, cos, target_speed), 约 500 帧/s,
        经同一解码器送往网页, 便于无硬件时检查网页波形。"""
        dec = JustFloatDecoder()
        await self.broadcast({"type": "wave_status", "connected": True, "message": "仿真 Ch1 波形已启动 (3 通道, 约 500 帧/s)"})
        i = 0
        est = RateEstimator()
        t0, produced, rate = time.monotonic(), 0, 500.0
        while self.connected:
            await asyncio.sleep(0.02)
            # 按实际流逝时间补齐帧数 (Windows 下 asyncio.sleep 精度约 15.6ms, 固定每次 10 帧会偏慢)
            due = int((time.monotonic() - t0) * rate) - produced
            raw = b""
            for _ in range(max(0, min(due, 200))):
                a = math.radians(i)
                raw += encode_justfloat((math.sin(a), math.cos(a), float(self.mock_engine.params["target_speed"]["val"])))
                i = (i + 1) % 360
            produced += max(0, due)
            frames = dec.feed(raw)
            est.add(time.monotonic(), len(frames))
            self._forward_frames(frames)
            await self._flush_wave(frames, est.fps(), dec)

    def _rtt_scan_size(self) -> str:
        """按芯片返回安全的 RTT 控制块扫描范围 (防止越过 SRAM 边界触发 Bus Fault)"""
        # FIX-018: OpenOCD 按 1KB 分块扫描, 命中即返回 (src/target/rtt.c); 只有【找不到控制块】时
        # (固件未运行/未集成 RTT) 才会读到 address+size, 越过 SRAM 末端则报读错误而非"未找到".
        # v3 P0: 优先使用 chips.json 中该芯片的值 (同一 OpenOCD target 下不同型号 SRAM 不同, 如 F407/F427);
        # 仅当芯片未知或与 OpenOCD target 不一致时, 回退到按系列推断。
        prof = load_chips().get(self.chip_id or "")
        if prof and prof["openocd_target"] == self.openocd_target.lower():
            return prof["rtt_scan_size"]
        t = self.openocd_target.lower()
        if "f1" in t:
            return "0x10000"   # STM32F103: 按大容量型号 64KB (C8 仅 20KB, 但命中即停, 见上)
        if "f3" in t:
            return "0x3000"    # STM32F334x8: SRAM 12KB (不含 CCM 0x10000000); F303xC/xE 需改大
        if "f4" in t or "f2" in t:
            return "0x20000"   # STM32F407/F207: SRAM 128KB
        if "g4" in t:
            return "0x18000"   # STM32G474: SRAM1+SRAM2 96KB
        if "g0" in t:
            return "0x2000"    # STM32G0: 最小型号 8KB (更大型号请在网页选择具体芯片)
        return "0x40000"       # STM32H7 AXI SRAM (沿用原值; 控制块位于 RAM 头部即命中)

    def get_status(self) -> dict:
        extra = {}
        if callable(self.status_extra):
            try:
                extra = self.status_extra() or {}
            except Exception:
                extra = {}
        return {
            **extra,
            "reused": self.reused,
            "type": "status",
            "connected": self.connected,
            "mode": self.mode,
            "target": self.target_device,
            "host": self.host,
            "port": self.port,
            "openocd_target": self.openocd_target,
            "openocd_ram": self.openocd_ram,
            "chip": self.chip_id,
            "has_pylink": HAS_PYLINK
        }

    @staticmethod
    def validate_connect_args(mode: str, speed, host: str, port, openocd_target: str, openocd_ram: str,
                              chip: Optional[str]) -> Optional[str]:
        """返回错误信息; 参数合法时返回 None"""
        if mode not in ("mock", "telnet", "pylink", "stlink", "daplink", "auto"):
            return f"未知连接模式: {mode!r}"
        if not isinstance(speed, int) or not (50 <= speed <= 50000):
            return f"SWD 时钟超出范围 (50~50000 kHz): {speed!r}"
        if not isinstance(port, int) or not (1 <= port <= 65534):
            return f"端口超出范围: {port!r}"
        if not RE_HOSTNAME.match(str(host)):
            return f"主机名格式不合法: {host!r}"
        if not RE_OCD_TARGET.match(str(openocd_target)):
            return f"OpenOCD target 格式不合法 (只允许小写字母/数字/下划线): {openocd_target!r}"
        if not RE_HEX_ADDR.match(str(openocd_ram)):
            return f"RAM 地址格式不合法 (应为 0x 开头的十六进制): {openocd_ram!r}"
        if chip is not None and not RE_CHIP_ID.match(str(chip)):
            return f"芯片 id 格式不合法: {chip!r}"
        return None

    def _start_ocd_drain(self, proc):
        """持续读取自行拉起的 OpenOCD 输出。旧实现只开了管道却从不读取: OpenOCD 日志写满 64 KB 管道缓冲后会被阻塞 (整个 RTT 服务卡死),
        长时间运行或链路反复报错时必现。这里用后台线程读走并只保留最近 200 行供诊断。"""
        self.ocd_log = deque(maxlen=200)

        def pump():
            usb_err_cnt = 0
            try:
                for raw in iter(proc.stdout.readline, b""):
                    line = raw.decode("utf-8", "replace").rstrip()
                    self.ocd_log.append(line)
                    if ("error submitting USB write" in line
                            or "LIBUSB_ERROR_NO_DEVICE" in line
                            or "LIBUSB_ERROR_IO" in line):
                        usb_err_cnt += 1
                        if usb_err_cnt >= 3:
                            try:
                                proc.terminate()
                            except Exception:
                                pass
                            break
            except (OSError, ValueError):
                pass
        import threading
        self._ocd_drain = threading.Thread(target=pump, name="openocd-log", daemon=True)
        self._ocd_drain.start()

    async def _try_tcl_attach_openocd(self, force: bool = False) -> Optional[str]:
        """若本机已有调试器插件 (EmberProbe / Cortex-Debug 等) 启动的 openocd 在运行, 但尚未开启 19021 RTT 端口
        (或 force=True 时 19021 已开启但未绑定到正确的 _SEGGER_RTT 地址),
        自动通过其 Tcl RPC 端口注入 rtt setup / start / server start 19021~19023。成功返回说明字符串, 否则 None。"""
        if not force and _is_port_open("127.0.0.1", 19021, timeout=0.2):
            return None
        if not await asyncio.to_thread(_openocd_process_running):
            return None
        try:
            scripts_dir = str(ROOT_DIR / "scripts")
            if scripts_dir not in sys.path:
                sys.path.insert(0, scripts_dir)
            import rtt_attach
            chips = load_chips()
            prof = chips.get(self.chip_id or "") or {}
            scan_b = prof.get("ram_base") or self.openocd_ram or "0x20000000"
            scan_s = prof.get("rtt_scan_size") or "0x20000"
            ok, msg = await asyncio.to_thread(
                rtt_attach.attach_running_openocd, None, scan_b, scan_s, None
            )
            if ok:
                for _ in range(10):
                    if _is_port_open("127.0.0.1", 19021, timeout=0.2):
                        return msg
                    await asyncio.sleep(0.1)
        except Exception:
            pass
        return None

    async def _try_reuse_openocd(self, mode: str):
        """19021 已有 OpenOCD 在监听 (或通过 Tcl 自动挂载成功) → 直接复用 (返回 (ok, msg)); 端口未监听返回 None。
        每次重连均通过 Tcl 端口刷新 _SEGGER_RTT 精确地址与 polling_interval, 防止重烧固件后控制块地址偏移导致无响应。"""
        tcl_note = await self._try_tcl_attach_openocd(force=True)
        if not _is_port_open("127.0.0.1", 19021, timeout=0.5):
            return None
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            s.settimeout(3.0)
            s.connect(("127.0.0.1", 19021))
            s.setblocking(False)
            self.socket = s
            self.connected = True
            self.reused = True
            self.rx_task = asyncio.create_task(self._telnet_rx_loop())
            self._start_ch1()
            if tcl_note:
                return True, f"已自动接入 VS Code 调试会话的 OpenOCD ({tcl_note})"
            return True, ("检测到 19021 已有 OpenOCD RTT 服务 (一键启动脚本 / 调试会话), "
                          "已自动复用现有连接 (避免双实例抢占调试器; 调试器类型以该 OpenOCD 为准)")
        except Exception as e:
            return False, f"复用现有 OpenOCD 服务 (19021) 失败: {e}"

    async def connect(self, mode: str = "mock", target: str = "STM32H723VG", 
                      speed: int = 4000, host: str = "127.0.0.1", port: int = 19021,
                      openocd_target: str = "stm32h7x", openocd_ram: str = "0x24000000",
                      chip: Optional[str] = None) -> tuple[bool, str]:
        err = self.validate_connect_args(mode, speed, host, port, openocd_target, openocd_ram, chip)
        if err:
            return False, err
        await self.disconnect()
        self.mode = mode
        self.target_device = target
        self.interface_speed = speed
        self.host = host
        self.port = port
        self.openocd_target = openocd_target
        self.openocd_ram = openocd_ram
        self.chip_id = chip

        if mode == "mock":
            self.connected = True
            self.telemetry_task = asyncio.create_task(self._mock_telemetry_loop())
            self.ch1_task = asyncio.create_task(self._mock_wave_loop())
            self.ch2_task = asyncio.create_task(self._mock_capture_loop())
            return True, "已连接到内置虚拟 STM32 仿真器 (Mock Mode)"

        elif mode == "telnet":
            if self.host in ("127.0.0.1", "localhost") and self.port == 19021 and not _is_port_open(self.host, self.port, timeout=0.2):
                await self._try_tcl_attach_openocd()
            try:
                s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                s.settimeout(3.0)
                s.connect((self.host, self.port))
                s.setblocking(False)
                self.socket = s
                self.connected = True
                self.rx_task = asyncio.create_task(self._telnet_rx_loop())
                self._start_ch1()
                return True, f"已连接到 J-Link Telnet 端口 ({self.host}:{self.port})"
            except Exception as e:
                self.connected = False
                return False, f"连接 J-Link Telnet 端口失败: {str(e)}。请确认 J-Link GDB Server 或 RTT Viewer 处于运行状态。"

        elif mode == "pylink":
            if not HAS_PYLINK:
                return False, "未安装 pylink-square 库。请在终端执行 'pip install pylink-square' 或使用 Telnet / Mock 模式。"
            try:
                jl = pylink.JLink()
                jl.open()
                jl.set_tif(pylink.enums.JLinkInterfaces.SWD)
                jl.connect(self.target_device, speed_khz=self.interface_speed)
                jl.rtt_start()
                self.jlink = jl
                self.connected = True
                self.rx_task = asyncio.create_task(self._pylink_rx_loop())
                return True, f"已通过 JLink 直连目标单片机: {self.target_device}"
            except Exception as e:
                self.connected = False
                if self.jlink:
                    try: self.jlink.close()
                    except: pass
                    self.jlink = None
                return False, f"J-Link 直连失败: {str(e)}"

        elif mode in ("stlink", "daplink", "auto"):
            self.user_disconnected = False
            # 1) 已有 OpenOCD (一键启动脚本 / 用户手动运行) 在监听 19021 → 直接复用 (避免双实例争抢调试器 USB)
            reused = await self._try_reuse_openocd(mode)
            if reused is not None:
                return reused

            # 2) 另一个 openocd 进程正在初始化 (一键启动全套: openocd_rtt.py 先做 USB 探测, 数秒内 19021 尚未监听)。
            #    此前网关在这段时间里会再起一个 OpenOCD 抢同一个 ST-Link, 双方都读不到芯片 → "连不上"。改为等待它就绪。
            if await asyncio.to_thread(_openocd_process_running):
                t_wait = time.monotonic()
                while time.monotonic() - t_wait < 25.0:
                    reused = await self._try_reuse_openocd(mode)
                    if reused is not None:
                        return reused
                    if not await asyncio.to_thread(_openocd_process_running):
                        break
                    await asyncio.sleep(0.5)

            # 3) 自行启动 OpenOCD
            iface_defs = {
                "stlink": ("stlink", ["-f", "interface/stlink.cfg"]),
                "cmsis": ("daplink", ["-f", "interface/cmsis-dap.cfg"]),
                # WCH-Link (0x1a86:0x8012/8011) 的 CMSIS-DAP 模式
                "wch": ("daplink", ["-f", "interface/cmsis-dap.cfg", "-c", "cmsis-dap vid_pid 0x1a86 0x8012 0x1a86 0x8011"]),
            }
            detected = []
            if mode == "stlink":
                kinds = ["stlink"]
            elif mode == "daplink":
                kinds = ["cmsis", "wch"]
                detected = probe_kind_order(await asyncio.to_thread(_list_usb_ids))[1]
            else:   # auto: 按实际插入的调试器排序依次尝试 (ST-Link > WCH > CMSIS-DAP)
                kinds, detected = probe_kind_order(await asyncio.to_thread(_list_usb_ids))

            last_err_summary = "未知错误"
            last_err_msg = ""
            resolved_mode = mode
            for kind in kinds:
                resolved_mode, iface_args = iface_defs[kind]
                # ST-Link / 调试器刚被上一个 OpenOCD 释放时立即重开会 "open failed", 留出 USB 释放时间
                gap = 1.0 - (time.monotonic() - self._ocd_stopped_at)
                if gap > 0:
                    await asyncio.sleep(gap)
                # 自动识别时, 无线 CMSIS-DAP 实测 1MHz 稳定 (4MHz 会掉线); ST-Link 与显式选择则尊重用户设置
                speed_khz = self.interface_speed
                if mode == "auto" and resolved_mode == "daplink":
                    speed_khz = min(speed_khz, 1000)
                # STM32H7 双 RAM 区域自动回退: Keil 默认将 _SEGGER_RTT 放在 AXI SRAM (0x24000000),
                # 而 CubeMX CMake/GCC 默认放在 DTCMRAM (0x20000000)。若主区域未扫到控制块则自动回退另一区域。
                if self.openocd_target == "stm32h7x":
                    alt_ram, alt_sz = (("0x20000000", "0x20000")
                                       if self.openocd_ram.lower().startswith("0x24")
                                       else ("0x24000000", "0x40000"))
                    rtt_start_expr = (f"set _r [capture {{catch {{rtt start}}}}]; "
                                      f"if {{[string match *No* $_r]}} {{ rtt stop; rtt setup {alt_ram} {alt_sz} {{SEGGER RTT}}; rtt start }}")
                else:
                    rtt_start_expr = "rtt start"
                cmd = [
                    *find_openocd_cmd(),
                    *iface_args,
                    # 修复(B2a): stlink.cfg 不显式选择传输时默认 JTAG, SWD 接线必须显式声明
                    "-c", "transport select swd",
                    "-f", f"target/{self.openocd_target}.cfg",
                    "-c", f"adapter speed {speed_khz}",
                    "-c", "init",
                    # 若 init 未能成功枚举芯片 (如另一调试器进程正占用 USB), 立即退出, 绝不留僵尸进程霸占 6666/19021 端口
                    "-c", "if {[string equal [[target current] curstate] reset]} { shutdown error }",
                    # 修复(B2b): RTT 扫描范围按芯片系列自适应, 防止越过 SRAM 边界触发 Bus Fault
                    "-c", f"rtt setup {self.openocd_ram} {self._rtt_scan_size()} {{SEGGER RTT}}",
                    "-c", rtt_start_expr,
                    "-c", "rtt polling_interval 10",
                    "-c", "rtt server start 19021 0",
                    "-c", "rtt server start 19022 1",
                    "-c", "rtt server start 19023 2",
                ]
                try:
                    startupinfo = None
                    if os.name == 'nt':
                        startupinfo = subprocess.STARTUPINFO()
                        startupinfo.dwFlags |= subprocess.STARTF_USESHOWWINDOW

                    self.openocd_proc = subprocess.Popen(
                        cmd,
                        cwd=str(ROOT_DIR),
                        stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT,
                        startupinfo=startupinfo
                    )
                    self._start_ocd_drain(self.openocd_proc)
                except FileNotFoundError:
                    return False, "未找到 openocd 命令，请确保已安装 OpenOCD 并将其 bin 路径添加到环境变量 PATH 中。"
                except Exception as e:
                    return False, f"启动 OpenOCD 失败: {str(e)}"

                # 动态轮询等待 OpenOCD 初始化 (最快 0.2s 即可响应; ST-Link + H7 首次枚举较慢, 最多等 8s)
                t_wait = time.monotonic()
                port_ready = False
                while time.monotonic() - t_wait < 8.0:
                    if self.openocd_proc.poll() is not None:
                        break
                    if _is_port_open("127.0.0.1", 19021, timeout=0.2):
                        port_ready = True
                        break
                    await asyncio.sleep(0.2)

                if self.openocd_proc.poll() is None and port_ready:
                    break

                # 当前候选接口失败，收集输出信息
                out = b""
                try:
                    if self.openocd_proc.poll() is None:
                        self.openocd_proc.terminate()
                    self.openocd_proc.wait(timeout=1.5)
                    if self._ocd_drain is not None:
                        self._ocd_drain.join(timeout=1.0)
                    out = "\n".join(self.ocd_log).encode("utf-8", "replace")
                except Exception:
                    pass
                self.openocd_proc = None
                self._ocd_stopped_at = time.monotonic()
                last_err_msg = out.decode('utf-8', errors='replace').strip()
                last_err_summary = last_err_msg.splitlines()[-1] if last_err_msg else "未知错误"

            if self.openocd_proc is None or self.openocd_proc.poll() is not None:
                hint = ""
                _low = last_err_msg.lower()
                if "unable to find" in _low or "open failed" in _low:
                    hint = (" (常见原因: 调试器未插好或被占用 —— 请关闭 Keil 调试会话/其他 "
                            "OpenOCD 窗口, 拔插调试器后重试)")
                names = {"stlink": "ST-Link", "wch": "WCH-Link", "cmsis": "DAP-Link"}
                if not detected and os.name == "nt" and mode in ("auto", "daplink", "stlink"):
                    hint += " 【未检测到 ST-Link / DAP-Link / WCH-Link 的 USB 设备: 请确认调试器已插好、目标板已上电 (无线 DAPLink 需先开机); 若 OpenOCD 窗口已能读到芯片, 说明调试器正被该窗口占用, 请直接点【连接目标】复用它】"
                if detected:
                    shown = " / ".join(names[k] for k in detected)
                    hint += f" 【检测到的调试器: {shown}】"
                    if mode == "daplink" and "stlink" in detected and "cmsis" not in detected:
                        hint += " 当前选的是 DAP-Link 模式, 请改选 ST-Link 或\"自动识别\"模式"
                    elif mode == "stlink" and "stlink" not in detected:
                        hint += " 未检测到 ST-Link, 请改选\"自动识别\"模式"
                await self.disconnect()
                return False, f"OpenOCD 启动退出: {last_err_summary}{hint}"

            if mode == "auto":
                self.mode = resolved_mode   # 自动识别后记录实际使用的调试器类型, 状态栏显示 ST-Link / DAP-Link

            # 尝试连接 OpenOCD 开辟的 RTT 端口 (19021)
            try:
                s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                s.settimeout(3.0)
                s.connect(("127.0.0.1", 19021))
                s.setblocking(False)
                self.socket = s
                self.connected = True
                self.rx_task = asyncio.create_task(self._telnet_rx_loop())
                self._start_ch1()
                return True, f"已通过 OpenOCD 成功连接 {self.mode.upper()} (目标: {self.openocd_target})"
            except Exception as e:
                self.connected = False
                await self.disconnect()
                return False, f"连接 OpenOCD RTT 端口失败: {str(e)}。请检查调试器接线或单片机型号配置。"

        return False, "未知连接模式"

    async def disconnect(self):
        self.connected = False
        if self.rx_task:
            self.rx_task.cancel()
            self.rx_task = None
        if self.telemetry_task:
            self.telemetry_task.cancel()
            self.telemetry_task = None
        if self.ch1_task:
            self.ch1_task.cancel()
            self.ch1_task = None
        if self.ch2_task:
            self.ch2_task.cancel()
            self.ch2_task = None

        if self.socket:
            try:
                self.socket.close()
            except Exception:
                pass
            self.socket = None

        if self.jlink:
            try:
                self.jlink.rtt_stop()
                self.jlink.close()
            except Exception:
                pass
            self.jlink = None

        self.reused = False
        if self.openocd_proc:
            try:
                self.openocd_proc.terminate()
                self.openocd_proc.wait(timeout=2)
            except Exception:
                try:
                    self.openocd_proc.kill()
                except Exception:
                    pass
            self.openocd_proc = None
            self._ocd_stopped_at = time.monotonic()

    async def send_rtt(self, line: str) -> bool:
        if not self.connected:
            return False

        if not line.endswith("\n"):
            line += "\n"

        # 记录发送时间用于计算往返延迟 (RTT Latency)
        t_now = time.time()
        if line.startswith("$SET:"):
            param_key = line[5:].split("=")[0].strip()
            self.pending_sends[param_key] = t_now
        elif line.startswith("$PING"):
            self.pending_sends["$PING"] = t_now
        elif line.strip() == "$GET:ALL":
            self._plist_begin()

        # 广播发送日志给前端
        await self.broadcast({
            "type": "rtt_tx",
            "data": line,
            "timestamp": t_now
        })

        if self.mode == "mock":
            # 仿真模式增加微小延迟 (10~30ms)，逼近真实通信
            await asyncio.sleep(0.015)
            replies = self.mock_capture.process(line.strip())
            if replies is None:
                replies = self.mock_engine.process_command(line)
            for rep in replies:
                await self._handle_received_line(rep)
            return True

        elif self.mode in ("telnet", "stlink", "daplink", "auto") and self.socket:
            try:
                # 安全修复 (H4a): socket 处于非阻塞模式，sendall 在发送缓冲区满时抛出
                # BlockingIOError 会被误判为断线并拆除链路，改用事件循环的 sock_sendall
                await asyncio.get_running_loop().sock_sendall(self.socket, line.encode('utf-8'))
                return True
            except Exception as e:
                await self.broadcast({"type": "error", "message": f"发送失败: {e}"})
                await self.disconnect()
                return False

        elif self.mode == "pylink" and self.jlink:
            try:
                data_bytes = list(line.encode('utf-8'))
                self.jlink.rtt_write(0, data_bytes)
                return True
            except Exception as e:
                await self.broadcast({"type": "error", "message": f"JLink 写入失败: {e}"})
                await self.disconnect()
                return False

        return False

    # FIX-018 (C5): 行内再同步用的帧头. 若一行中间出现帧头, 说明前一帧的 '\n' 丢失
    # (旧固件 TRIM 截断 / 连接时从流中间开始读等), 前段只能作为残帧丢弃, 绝不当遥测解析.
    _FRAME_HEADS = ("$ACK:", "$DATA:")

    @classmethod
    def _split_glued_frames(cls, line: str):
        """把 'A$DATA:x$ACK:y' 拆成 [(A, True), ('$DATA:x', True), ('$ACK:y', False)].
        返回 [(片段, 是否残帧)], 只有最后一段可能是完整帧."""
        segs = []
        rest = line
        while True:
            cut = -1
            for head in cls._FRAME_HEADS:
                idx = rest.find(head, 1)
                if idx > 0 and (cut < 0 or idx < cut):
                    cut = idx
            if cut < 0:
                segs.append((rest, False))
                return segs
            segs.append((rest[:cut], True))
            rest = rest[cut:]

    async def _handle_received_line(self, line: str):
        line_clean = line.strip()
        if not line_clean:
            return
        for seg, is_fragment in self._split_glued_frames(line_clean):
            seg = seg.strip()
            if not seg:
                continue
            if is_fragment:
                await self.broadcast({
                    "type": "rtt_rx",
                    "data": seg,
                    "fragment": True,
                    "timestamp": time.time()
                })
                continue
            try:
                await self._dispatch_line(seg)
            except (ValueError, IndexError) as e:
                # 修复: 旧代码中 int()/float() 解析异常会冒泡到接收循环并直接断开连接
                await self.broadcast({"type": "error", "message": f"帧解析失败已忽略: {seg[:60]} ({e})"})

    async def _dispatch_line(self, line_clean: str):
        t_now = time.time()

        # FIX-018 (C4): 遥测帧只广播一次 'telemetry' (原先同时广播 rtt_rx, 100Hz 下 WS 流量翻倍);
        # 终端是否显示由前端 'telemetry' 分支按"过滤"复选框决定, VOFA+ 转发也改为监听 'telemetry'.
        if line_clean.startswith("$DATA:"):
            await self.broadcast({
                "type": "telemetry",
                "payload": line_clean[6:],
                "timestamp": t_now
            })
            return

        # 广播原始日志
        await self.broadcast({
            "type": "rtt_rx",
            "data": line_clean,
            "timestamp": t_now
        })

        # v3 P2: 触发采集应答单独转发给网页采集面板
        if line_clean.startswith("$ACK:CAP:") or line_clean.startswith("$ACK:ERR:CAP:"):
            await self.broadcast({"type": "cap_ack", "data": line_clean,
                                  "ok": line_clean.startswith("$ACK:CAP:"), "timestamp": t_now})
            return

        # 解析 ACK / 响应
        if line_clean.startswith("$ACK:SET:"):
            # $ACK:SET:kp=1.5000
            content = line_clean[9:]
            if "=" in content:
                k, v = content.split("=", 1)
                latency = None
                if k in self.pending_sends:
                    latency = round((t_now - self.pending_sends.pop(k)) * 1000, 1)
                await self.broadcast({
                    "type": "ack",
                    "cmd": "SET",
                    "param": k,
                    "val": v,
                    "latency_ms": latency,
                    "success": True,
                    "timestamp": t_now
                })

        elif line_clean.startswith("$ACK:PARAM:"):
            # $ACK:PARAM:kp=1.8500:0:0.00:50.00
            parts = line_clean[11:].split(":")
            if len(parts) >= 4 and "=" in parts[0]:
                k, v = parts[0].split("=", 1)
                ptype = int(parts[1])
                # 固件把 INFINITY / NaN 打印成 inf / nan; json.dumps 会输出 Infinity/NaN (非法 JSON), 浏览器 JSON.parse 抛错,
                # 整条 param_meta 被丢弃 → 该变量在网页上"凭空消失"。钳位为 float32 最大有限值。
                min_v = self._finite_range(float(parts[2]), -3.4028235e38)
                max_v = self._finite_range(float(parts[3]), 3.4028235e38)
                if self._plist is not None:
                    self._plist["names"].add(k)
                await self.broadcast({
                    "type": "param_meta",
                    "name": k,
                    "val": v,
                    "type_code": ptype,
                    "min": min_v,
                    "max": max_v
                })

        elif line_clean.startswith("$ACK:PARAM_LIST_END:"):
            try:
                expected = int(line_clean.split(":")[2])
            except (IndexError, ValueError):
                expected = None
            got = len(self._plist["names"]) if self._plist is not None else None
            await self.broadcast({
                "type": "param_list_sync_done",
                "count": expected if expected is not None else 0,
                "received": got
            })
            await self._plist_check(expected)

        elif line_clean.startswith("$ACK:PONG"):
            latency = None
            if "$PING" in self.pending_sends:
                latency = round((t_now - self.pending_sends.pop("$PING")) * 1000, 1)
            await self.broadcast({
                "type": "pong",
                "latency_ms": latency,
                "timestamp": t_now
            })

        elif line_clean.startswith("$ACK:ERR:"):
            await self.broadcast({
                "type": "ack",
                "cmd": "ERR",
                "success": False,
                "error_msg": line_clean[9:],
                "timestamp": t_now
            })

    @staticmethod
    def _finite_range(v: float, fallback: float) -> float:
        return v if math.isfinite(v) else fallback

    # ---- $GET:ALL 完整性检查 ----
    # 旧固件一次性输出全部 $ACK:PARAM, 超过 Ch0 上行缓冲 (1 KB) 的行会被固件静默丢弃, 网页只显示前几个变量且毫无提示。
    # 这里把"固件声明的数量"与"实际收到的数量"对比, 不一致时重试一次并明确告警。
    PLIST_WATCHDOG_S = 3.0

    def _plist_begin(self):
        # 内部重试发出的 $GET:ALL 标记为 retried, 用户手动刷新则重新计数
        retried = self._plist_retrying
        auto_resynced = (self._plist or {}).get("auto_resynced", False) if retried else False
        self._plist_retrying = False
        self._plist = {"names": set(), "expected": None, "retried": retried, "warned": False,
                       "auto_resynced": auto_resynced, "token": time.monotonic()}
        asyncio.get_running_loop().create_task(self._plist_watchdog(self._plist["token"]))

    async def _plist_watchdog(self, token: float):
        await asyncio.sleep(self.PLIST_WATCHDOG_S)
        pl = self._plist
        if pl is None or pl["token"] != token or pl["expected"] is not None or pl["warned"] or not self.connected:
            return
        # 若 0 个变量响应且是首次超时, 尝试通过 OpenOCD Tcl 端口用 ELF 里的精确 _SEGGER_RTT 地址重绑一次
        # (解决 H7 CMake/GCC 工程将 _SEGGER_RTT 放在 DTCM 0x20000000 而旧 OpenOCD 只扫了 0x24000000 的情况)
        if len(pl["names"]) == 0 and not pl["retried"] and self.mode in ("stlink", "daplink", "telnet", "auto"):
            note = await self._try_tcl_attach_openocd(force=True)
            if note and self.connected:
                self._plist_retrying = True
                await self.send_rtt("$GET:ALL\n")
                return
        # 3 秒内没有收到 PARAM_LIST_END: 要么行被丢 (缓冲溢出), 要么固件没有集成调参模块
        await self._plist_warn(len(pl["names"]), None)

    async def _plist_check(self, expected):
        pl = self._plist
        if pl is None or expected is None:
            return
        pl["expected"] = expected
        got = len(pl["names"])
        if got >= expected:
            pl["retried"] = False
            return
        if not pl["retried"] and self.connected:
            await asyncio.sleep(0.6)
            self._plist_retrying = True
            await self.send_rtt("$GET:ALL\n")      # 重试一次 (已收到的变量保留在网页端)
            return
        await self._plist_warn(got, expected)

    async def _plist_warn(self, got: int, expected):
        pl = self._plist
        if pl is not None:
            pl["warned"] = True
        if expected is None and got == 0:
            msg = ("固件没有响应 $GET:ALL: 请确认固件已调用 RTT_Param_Init() / RTT_Param_Poll() (主循环里要持续调用), "
                   "且变量已用 RTT_REGISTER_xxx 注册")
            # 追加自动诊断: 是否有 Keil 等工具占用调试器 / CPU 被停住 / SWD 链路断了 (比固件代码问题更常见)
            try:
                diag = format_link_diag(await asyncio.to_thread(diagnose_link))
            except Exception:
                diag = ""
            if diag:
                msg = f"【可能原因】{diag}。 另外: {msg}"
        else:
            exp = f"固件声明 {expected} 个" if expected is not None else "未收到列表结束标记"
            msg = (f"变量列表不完整: {exp}, 网页只收到 {got} 个。原因通常是 Ch0 上行缓冲 (默认 1024 B) 装不下一次性输出的全部变量行, "
                   "溢出的行被固件丢弃。请更新固件 rtt_param_parser.c (v3.2 起分批输出), 或把 BUFFER_SIZE_UP 调大到 4096")
        await self.broadcast({"type": "param_sync_warn", "received": got, "expected": expected, "message": msg})
        if got == 0 and expected is None and pl is not None and self.connected and self.mode in ("stlink", "daplink", "telnet", "auto"):
            asyncio.create_task(self._auto_recover_after_halt(pl["token"]))

    async def _auto_recover_after_halt(self, token: float):
        """当用户在 VS Code 按 F5 进入调试且停在 main() 入口断点时, 首次 $GET:ALL 与 OpenOCD rtt start 均发生在
        RTT_Param_Init() 之前 (_SEGGER_RTT 尚为全 0)。此协程在后台持续监测, 一旦用户点击继续运行 (Continue/F5),
        自动通过 Tcl 重新执行 rtt start 并静默补发 $GET:ALL, 无需用户手动重连或刷新。"""
        tries_after_run = 0
        while (self.connected and self._plist is not None
               and self._plist.get("token") == token and len(self._plist.get("names", ())) == 0):
            # 2.5s 一次的只读探测, 避免在共享 OpenOCD 上与 EmberProbe 的变量采样抢 SWD 带宽
            await asyncio.sleep(2.5)
            if not self.connected or self._plist is None or len(self._plist.get("names", ())) > 0:
                return
            try:
                d = await asyncio.to_thread(diagnose_link)
            except Exception:
                d = {}
            if d.get("fw_match") is False:
                return      # 固件与 ELF 不一致: 重试没有意义, 已在告警中提示用户重新烧录
            st = d.get("state")
            if st in ("halted", "debug-running"):
                tries_after_run = 0
                continue
            tries_after_run += 1
            if not d.get("rtt_found") and tries_after_run in (1, 3, 6):
                await self._try_tcl_attach_openocd(force=True)
            if self.socket:
                try:
                    self.socket.sendall(b"$GET:ALL\n")
                except Exception:
                    pass
            if tries_after_run >= 8:
                break

    async def _mock_telemetry_loop(self):
        tick = 0
        while self.connected:
            await asyncio.sleep(0.01)  # 100Hz 运动帧 (驱动网页波形)
            await self._handle_received_line(self.mock_engine.generate_telemetry())
            if tick % 10 == 0:         # 10Hz 状态帧 (数控电源类看板量)
                await self._handle_received_line(self.mock_engine.generate_status_telemetry())
            tick += 1

    async def _telnet_rx_loop(self):
        buf = ""
        while self.connected and self.socket:
            try:
                await asyncio.sleep(0.001)  # 1ms 超低延迟高频轮询 (最高支持 1000Hz+ 采样)
                ready, _, _ = select.select([self.socket], [], [], 0)
                if ready:
                    chunk = self.socket.recv(4096)
                    if not chunk:
                        await self.broadcast({"type": "status", "connected": False, "message": "Telnet 对端断开"})
                        break
                    buf += chunk.decode('utf-8', errors='replace')
                    while "\n" in buf:
                        line, buf = buf.split("\n", 1)
                        await self._handle_received_line(line)
            except Exception as e:
                await self.broadcast({"type": "error", "message": f"Telnet 接收异常: {e}"})
                break
        await self.disconnect()

    async def _pylink_rx_loop(self):
        buf = ""
        while self.connected and self.jlink:
            try:
                await asyncio.sleep(0.001)
                data = self.jlink.rtt_read(0, 4096)
                if data:
                    buf += bytes(data).decode('utf-8', errors='replace')
                    while "\n" in buf:
                        line, buf = buf.split("\n", 1)
                        await self._handle_received_line(line)
            except Exception as e:
                await self.broadcast({"type": "error", "message": f"JLink 读取异常: {e}"})
                break
        await self.disconnect()


# ============================================================================
# HTTP 静态资源服务 & WebSocket 综合服务器
# ============================================================================

def _clean_c_wave_expr(expr: str) -> str:
    """将 C 采样表达式还原为简洁可读的示波器通道名: (float)(acc_n) -> acc_n"""
    e = expr.strip()
    e = re.sub(r"^\(\s*(?:float|float32_t)\s*\)\s*", "", e).strip()
    while e.startswith("(") and e.endswith(")"):
        depth = 0
        ok = True
        for i in range(len(e) - 1):
            if e[i] == "(":
                depth += 1
            elif e[i] == ")":
                depth -= 1
                if depth == 0:
                    ok = False
                    break
        if not ok:
            break
        e = e[1:-1].strip()
    m_guard = re.match(r"^.+?\?\s*(?:\(\s*(?:float|float32_t)\s*\)\s*)?\(?([^():?]+)\)?\s*:\s*0\.0f$", e)
    if m_guard:
        e = m_guard.group(1).strip()
    return e[:32]


def _split_top_level_commas(s: str) -> list:
    parts = []
    depth = 0
    start = 0
    for i, ch in enumerate(s):
        if ch in "([":
            depth += 1
        elif ch in ")]":
            depth = max(0, depth - 1)
        elif ch == "," and depth == 0:
            parts.append(s[start:i])
            start = i + 1
    parts.append(s[start:])
    return [p.strip() for p in parts if p.strip()]


def _extract_manual_justfloat_names(raw: str) -> list:
    no_cmt = re.sub(r"/\*[\s\S]*?\*/|//[^\n]*", " ", raw)
    m_jf = re.search(r"\bRTT_SEND_JUSTFLOAT\s*\(", no_cmt)
    if not m_jf:
        return []
    pos = m_jf.end()
    depth = 1
    end = pos
    while end < len(no_cmt) and depth > 0:
        if no_cmt[end] == "(":
            depth += 1
        elif no_cmt[end] == ")":
            depth -= 1
        end += 1
    if depth == 0:
        arg_str = no_cmt[pos:end - 1]
        return [_clean_c_wave_expr(a) for a in _split_top_level_commas(arg_str) if _clean_c_wave_expr(a)]
    return []


def scan_workspace_wave_channels(ws_dir: Optional[Path]) -> list:
    """扫描活动 STM32 工程配置的 Ch1 波形通道名称列表 (优先读取 @RTT_WAVE_CONFIG, 回退解析手写 RTT_SEND_JUSTFLOAT)"""
    if not ws_dir or not ws_dir.exists() or not ws_dir.is_dir():
        return []
    candidates = [
        ws_dir / "Core" / "Src" / "main.c",
        ws_dir / "Src" / "main.c",
        ws_dir / "User" / "main.c",
        ws_dir / "App" / "main.c",
        ws_dir / "main.c",
    ]
    main_file = next((p for p in candidates if p.is_file()), None)
    if main_file:
        try:
            raw = main_file.read_text(encoding="utf-8", errors="ignore")
            m_cfg = re.search(r"/\*\s*@RTT_WAVE_CONFIG:\s*(\{[^\r\n]*?\})\s*\*/", raw)
            if m_cfg:
                cfg = json.loads(m_cfg.group(1))
                chans = cfg.get("channels")
                if isinstance(chans, list) and chans:
                    return [
                        str(c.get("label") or c.get("expr") or f"CH{i}").strip()[:32] or f"CH{i}"
                        for i, c in enumerate(chans)
                        if isinstance(c, dict)
                    ]
            in_main = _extract_manual_justfloat_names(raw)
            if in_main:
                return in_main
        except Exception:
            pass
    # main.c 无波形配置时，遍历其他 .c 文件 (如中断回调源文件) 提取手写 RTT_SEND_JUSTFLOAT
    skip_dirs = {"build", "Drivers", "Middlewares", "node_modules", ".git", ".vscode", ".agents", "cmake", "rtt_core", "mcu_firmware_template"}
    base_parts = len(ws_dir.parts)
    for root, dirs, files in os.walk(ws_dir):
        if len(Path(root).parts) - base_parts >= 4:
            dirs[:] = []
        else:
            dirs[:] = [d for d in sorted(dirs) if d not in skip_dirs and not d.startswith("_backup")]
        for fn in sorted(files):
            if not fn.lower().endswith((".c", ".cpp", ".cc", ".cxx")):
                continue
            p = Path(root) / fn
            if main_file and p == main_file:
                continue
            try:
                names = _extract_manual_justfloat_names(p.read_text(encoding="utf-8", errors="ignore"))
                if names:
                    return names
            except Exception:
                pass
    return []


class AppServer:
    def __init__(self, host: str = "127.0.0.1", port: int = 8765, vofa_port: int = 1347,
                 vofa_text_port: int = 1348):
        self.host = host
        self.port = port
        # 端口约定 (2026-10-23 修订):
        #   vofa_port      (1347): VOFA+ JustFloat。网关把自己从 19022 解码的 Ch1 帧重新编码后转发 (帧边界对齐),
        #                          任何连接模式下都可用 (含 外部 OpenOCD + telnet)。用户既有 VOFA+ 配置即为 1347+JustFloat。
        #   vofa_text_port (1348): VOFA+ FireWater, 仅转发 Ch0 的 $DATA 文本。两种协议分端口, 不再混在同一 TCP 流。
        self.vofa_port = vofa_port
        self.vofa_text_port = vofa_text_port
        self.clients: Set[WSConnection] = set()
        self.vofa_clients: Set[asyncio.StreamWriter] = set()      # FireWater 文本客户端 (1348)
        self.jf_clients: Set[asyncio.StreamWriter] = set()        # JustFloat 二进制客户端 (1347)
        self.rtt = RTTManager(self.broadcast, self.forward_ch1_frames)
        self.rtt.wave_sink = self.broadcast_wave
        self.rtt.status_extra = self.vofa_status
        self._autoconn_busy = False
        env_ws = os.environ.get("RTT_WORKSPACE_DIR", "").strip()
        self.workspace_dir: Optional[Path] = Path(env_ws).resolve() if env_ws and Path(env_ws).is_dir() else None

    def vofa_status(self) -> dict:
        """VOFA+ 转发端口状态 (网页徽标显示端口与当前连接数, 用来确认\"转发\"是否真的生效)"""
        return {
            "vofa": {"jf_port": self.vofa_port, "text_port": self.vofa_text_port,
                     "jf_clients": len(self.jf_clients), "text_clients": len(self.vofa_clients)},
            "workspace": str(self.workspace_dir) if self.workspace_dir else None,
            "wave_channels": scan_workspace_wave_channels(self.workspace_dir),
        }

    async def _announce_vofa(self):
        try:
            await self.broadcast({"type": "vofa_status", **self.vofa_status()["vofa"]})
        except Exception:
            pass

    async def _vofa_autoconnect(self):
        try:
            await _auto_connect_openocd_task(self, None, wait_s=3.0)
        finally:
            self._autoconn_busy = False

    JF_MAX_PENDING = 512 * 1024   # 单个 VOFA+ 客户端发送积压上限, 超出视为卡死并断开, 避免拖慢网页波形
    JF_DROP_WATERMARK = 4096      # VOFA+ UI 渲染慢于接收速率时跳过整批帧, 防止 TCP 缓冲积压出几秒延迟
    # 局域网 (decim) 订阅: 单条消息超过该帧数才做 min/max 抽取 (每 25ms 一条 → 约 10 k帧/s 以上才抽取)
    WAVE_LAN_MAX_FRAMES = 250

    async def broadcast_wave(self, frames: list, fps: float, dec: "JustFloatDecoder"):
        """按每个网页客户端的订阅方式推送 Ch1 波形; 每种格式每批只编码一次。"""
        if not self.clients or not frames:
            return
        cache: Dict[str, Any] = {}
        dead = []
        for ws in list(self.clients):
            if ws.closed:
                dead.append(ws)
                continue
            mode = ws.wave_mode
            try:
                if mode is None:
                    if "json" not in cache:
                        cache["json"] = json.dumps(self.rtt.wave_json(frames, fps, dec), ensure_ascii=False)
                    await ws.send_text(cache["json"])
                else:
                    if mode not in cache:
                        cache[mode] = encode_wave_binary(
                            frames, fps, dec.resync_count,
                            max_frames=self.WAVE_LAN_MAX_FRAMES if mode == "decim" else None)
                    if cache[mode]:
                        await ws.send_bytes(cache[mode])
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.clients.discard(ws)

    def forward_ch1_frames(self, raw: bytes):
        """由 RTTManager 的 Ch1 接收任务调用 (同步、不等待 drain): 把 JustFloat 帧写给 1347 客户端"""
        for w in list(self.jf_clients):
            try:
                if w.is_closing():
                    self.jf_clients.discard(w)
                    continue
                pending_sz = w.transport.get_write_buffer_size()
                if pending_sz > self.JF_MAX_PENDING:
                    self.jf_clients.discard(w)
                    w.close()
                    continue
                if pending_sz > self.JF_DROP_WATERMARK:
                    # raw 是完整帧对齐的批次, 整批跳过既不破坏 JustFloat 帧边界, 又能防止 VOFA+ 积压出几秒延迟
                    continue
                w.write(raw)
            except Exception:
                self.jf_clients.discard(w)

    async def broadcast(self, msg_dict: dict):
        # 1. 广播给网页前端 WebSocket
        if self.clients:
            dead_clients = []
            # 安全修复 (H4b): await 挂起期间集合可能被并发修改 (如新开标签页触发 add)，
            # 迭代快照避免 "Set changed size during iteration" 导致接收循环崩溃断连
            for ws in list(self.clients):
                if ws.closed:
                    dead_clients.append(ws)
                else:
                    try:
                        await ws.send_json(msg_dict)
                    except Exception:
                        dead_clients.append(ws)
            for dc in dead_clients:
                self.clients.discard(dc)

        # 2. 广播给 VOFA+ TCP 客户端 (FireWater 协议)
        # FIX-018: $DATA 帧现在只以 'telemetry' 广播, 故此处同时监听两种类型; 残帧 (fragment) 不转发
        mtype = msg_dict.get("type")
        if self.vofa_clients and (mtype == "telemetry" or (mtype == "rtt_rx" and not msg_dict.get("fragment"))):
            if mtype == "telemetry":
                raw_data = "$DATA:" + str(msg_dict.get("payload", "")).strip()
            else:
                raw_data = str(msg_dict.get("data", "")).strip()
            if raw_data:
                # 兼容 $DATA: 前缀或直接纯数值/文本
                if raw_data.startswith("$DATA:"):
                    payload = raw_data[6:].strip()
                elif raw_data.startswith("$ACK:"):
                    payload = None
                else:
                    payload = raw_data

                if payload:
                    # 提取纯数值列表供 VOFA+ FireWater 协议完美解析为各通道波形 (!0, !1, !2...)
                    parts = payload.split(",")
                    formatted = []
                    for part in parts:
                        part = part.strip()
                        if "=" in part:
                            _, v = part.split("=", 1)
                            formatted.append(v.strip())
                        elif ":" in part:
                            _, v = part.split(":", 1)
                            formatted.append(v.strip())
                        else:
                            formatted.append(part)
                    vofa_line = ",".join(formatted) + "\n"
                    payload_bytes = vofa_line.encode('utf-8')

                    dead_vofa = []
                    for writer in list(self.vofa_clients):
                        try:
                            writer.write(payload_bytes)
                            await writer.drain()
                        except Exception:
                            dead_vofa.append(writer)
                    for w in dead_vofa:
                        self.vofa_clients.discard(w)

    # 2026-10-23 移除 _proxy_openocd_ch1 (原: VOFA+ 连 1347 时把 19022 的 JustFloat 二进制转发到同一连接)。
    # 原因: 1347 同时还在写 $DATA 转换的 FireWater 文本, 两种协议混在一个 TCP 流里, VOFA+ 选哪种引擎都会解析出错;
    # 且该中继只在网关自启 OpenOCD 时生效, 主流程 (外部 OpenOCD + telnet) 下无效 (待办 P1)。
    # 修订 (同日): 1347 恢复为 JustFloat (由 forward_ch1_frames 转发, 所有模式可用), FireWater 文本移至 1348。
    #              VOFA+ 也可直连 OpenOCD 127.0.0.1:19022 (OpenOCD 支持多客户端)。

    async def handle_vofa_client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        await self._serve_vofa(reader, writer, self.jf_clients)

    async def handle_vofa_text_client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        await self._serve_vofa(reader, writer, self.vofa_clients)

    async def _serve_vofa(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter, pool: set):
        _set_tcp_nodelay(writer, sndbuf=8192)
        pool.add(writer)
        await self._announce_vofa()
        # VOFA+ 先于网页接入时, 网关还没连目标 → 转发没有数据源 (表现为\"转发没用\")。
        # 若本机 OpenOCD (19021) 已在运行且用户没有主动断开过, 自动建立连接。
        if (not self.rtt.connected and not self.rtt.user_disconnected and not self._autoconn_busy
                and _is_port_open("127.0.0.1", 19021, timeout=0.2)):
            self._autoconn_busy = True
            asyncio.create_task(self._vofa_autoconnect())
        try:
            while True:
                data = await reader.read(1024)
                if not data:
                    break
                text = data.decode('utf-8', errors='replace').strip()
                # 过滤 VOFA+ 默认连接握手数据 (如 plot0 等)
                if text and text.lower() not in ("plot0", "hello", "connect"):
                    await self.rtt.send_rtt(text + "\n")
        except Exception:
            pass
        finally:
            pool.discard(writer)
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass
            await self._announce_vofa()

    async def handle_client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        try:
            req_line = await reader.readline()
            if not req_line:
                writer.close()
                return

            req_str = req_line.decode('utf-8', errors='replace').strip()
            parts = req_str.split()
            if len(parts) < 2:
                writer.close()
                return

            method, path = parts[0], parts[1]
            headers = {}
            while True:
                line = await reader.readline()
                if not line or line == b'\r\n' or line == b'\n':
                    break
                header_line = line.decode('utf-8', errors='replace').strip()
                if ':' in header_line:
                    k, v = header_line.split(':', 1)
                    headers[k.strip().lower()] = v.strip()

            # 判断是否为 WebSocket 升级请求
            if headers.get('upgrade', '').lower() == 'websocket':
                sec_key = headers.get('sec-websocket-key')
                if not sec_key:
                    writer.close()
                    return
                if not is_local_origin(headers.get('origin')):
                    writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    await writer.drain()
                    writer.close()
                    return

                resp = make_ws_handshake_response(sec_key)
                writer.write(resp)
                await writer.drain()

                ws = WSConnection(reader, writer)
                self.clients.add(ws)

                # 发送当前状态
                await ws.send_json(self.rtt.get_status())

                # 处理 WebSocket 入站消息
                try:
                    while not ws.closed:
                        msg_text = await ws.read_frame()
                        if msg_text is None:
                            break
                        await self.process_ws_message(ws, msg_text)
                finally:
                    self.clients.discard(ws)
                return

            # 处理静态 HTTP 文件请求
            await self.serve_static_file(writer, path)

        except Exception as e:
            try:
                writer.close()
            except Exception:
                pass

    async def serve_static_file(self, writer: asyncio.StreamWriter, req_path: str):
        req_path = req_path.split('?', 1)[0].split('#', 1)[0]
        if req_path in ('/', '', '/index.html'):
            target_path = WEB_DIR / "index.html"
        else:
            clean_path = req_path.lstrip('/')
            target_path = WEB_DIR / clean_path

        # 安全修复 (H3a): 路径穿越防护 —— 解析真实路径后必须仍位于 WEB_DIR 内，
        # 阻断 GET /../server/rtt_bridge.py 之类的任意文件读取
        try:
            target_path = target_path.resolve()
            if not target_path.is_relative_to(WEB_DIR.resolve()):
                target_path = None
        except (OSError, ValueError):
            target_path = None

        if target_path and target_path.exists() and target_path.is_file():
            mime_type, _ = mimetypes.guess_type(str(target_path))
            mime_type = mime_type or "application/octet-stream"
            content = target_path.read_bytes()

            header = (
                f"HTTP/1.1 200 OK\r\n"
                f"Content-Type: {mime_type}; charset=utf-8\r\n"
                f"Content-Length: {len(content)}\r\n"
                f"Access-Control-Allow-Origin: *\r\n"
                # v3.1: 升级后避免浏览器混用缓存的旧 app.js 与新 index.html (每次协商, 304 不适用时重新下载)
                f"Cache-Control: no-cache\r\n"
                f"Connection: close\r\n\r\n"
            ).encode('ascii')
            writer.write(header + content)
            await writer.drain()
        else:
            not_found = b"HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\n\r\nNot Found"
            writer.write(not_found)
            await writer.drain()
        try:
            writer.close()
            await writer.wait_closed()
        except Exception:
            pass

    async def process_ws_message(self, ws: WSConnection, text: str):
        try:
            req = json.loads(text)
            action = req.get("type")

            if action == "get_status":
                await ws.send_json(self.rtt.get_status())
                if self.rtt.connected:
                    await asyncio.sleep(0.05)
                    await self.rtt.send_rtt("$GET:ALL\n")

            elif action == "connect":
                mode = str(req.get("mode", "mock"))
                target = str(req.get("target", "STM32H723VG"))[:32]
                try:
                    speed = int(req.get("speed", 4000))
                    port = int(req.get("port", 19021))
                except (TypeError, ValueError):
                    speed, port = None, None
                host = str(req.get("host", "127.0.0.1"))
                openocd_target = str(req.get("openocd_target", "stm32h7x"))
                openocd_ram = str(req.get("openocd_ram", "0x24000000"))
                chip = req.get("chip")
                chip = str(chip) if chip not in (None, "", "custom") else None

                ok, msg = await self.rtt.connect(mode, target, speed, host, port, openocd_target, openocd_ram, chip)
                if ok and mode in ("stlink", "daplink", "auto"):
                    # 连上之后立刻提醒: Keil 等工具同时开着会抢调试器 / 停住 CPU, 之后表现为\"固件没有响应\"
                    tools = await asyncio.to_thread(competing_tools)
                    if tools:
                        msg += (f" ⚠ 检测到 {'、'.join(tools)} 正在运行: 它与 OpenOCD 不能同时占用同一个调试器 (Keil 调试会话还会停住 CPU), "
                                "如果参数/波形没有出现, 请先退出这些工具的调试会话")
                await self.broadcast({
                    "type": "connect_result",
                    "success": ok,
                    "message": msg,
                    "status": self.rtt.get_status()
                })
                if ok:
                    # 连接成功后自动发送 $GET:ALL 请求参数列表
                    await asyncio.sleep(0.1)
                    await self.rtt.send_rtt("$GET:ALL\n")

            elif action == "disconnect":
                self.rtt.user_disconnected = True
                await self.rtt.disconnect()
                await self.broadcast({
                    "type": "connect_result",
                    "success": True,
                    "message": "已断开连接",
                    "status": self.rtt.get_status()
                })

            elif action == "prepare_external_debug":
                # 当 VS Code 按下 F5 启动调试时, 若网关自己拉起了独立 openocd_proc, 立即释放 USB 调试器让给调试会话
                if self.rtt.openocd_proc is not None:
                    await self.rtt.disconnect()
                    await self.broadcast({
                        "type": "connect_result",
                        "success": True,
                        "message": "已让出 USB 调试器供 VS Code F5 调试会话使用，稍后将自动无损挂载...",
                        "status": self.rtt.get_status()
                    })

            elif action in ("send_rtt", "send_raw"):
                raw = req.get("raw") or req.get("payload") or ""
                if raw and not raw.endswith("\n"):
                    raw += "\n"
                await self.rtt.send_rtt(raw)

            elif action == "ping":
                await self.rtt.send_rtt("$PING\n")

            elif action == "wave_subscribe":
                # v3.1: format="bin" → 二进制波形; full 未指定时按来源自动选择 (本机全速 / 局域网抽取)
                if req.get("format") == "bin":
                    full = req.get("full")
                    if not isinstance(full, bool):
                        full = not ws.is_lan
                    ws.wave_mode = "full" if full else "decim"
                else:
                    ws.wave_mode = None
                await ws.send_json({"type": "wave_subscribed", "mode": ws.wave_mode or "json",
                                    "lan": ws.is_lan, "lan_max_frames": self.WAVE_LAN_MAX_FRAMES})

            elif action == "set_workspace":
                raw_path = str(req.get("path", "")).strip()
                if raw_path:
                    p = Path(raw_path).resolve()
                    if p.exists() and p.is_dir():
                        self.workspace_dir = p
                        os.environ["RTT_WORKSPACE_DIR"] = str(p)
                        await self.broadcast({
                            "type": "workspace_updated",
                            "workspace": str(p),
                            "wave_channels": scan_workspace_wave_channels(p),
                        })

            elif action == "save_workspace_file":
                fname = Path(str(req.get("filename", "")).strip()).name
                content = str(req.get("content", ""))
                ws_dir = self.workspace_dir
                if ws_dir and ws_dir.exists() and fname and content:
                    if fname.endswith(".h"):
                        inc_dir = ws_dir / "Core" / "Inc"
                        dest = (inc_dir / fname) if inc_dir.is_dir() else (ws_dir / fname)
                    else:
                        dest = ws_dir / fname
                    dest.write_text(content, encoding="utf-8")
                    await self.broadcast({
                        "type": "workspace_file_saved",
                        "filename": fname,
                        "path": str(dest),
                    })

        except Exception as e:
            await ws.send_json({"type": "error", "message": f"处理请求错误: {str(e)}"})


def silence_connection_reset(loop, context):
    exception = context.get('exception')
    if isinstance(exception, (ConnectionResetError, BrokenPipeError)):
        return
    msg = context.get("message", "")
    if "10054" in str(exception) or "10054" in msg:
        return
    loop.default_exception_handler(context)


def _get_lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


async def _auto_connect_openocd_task(server: AppServer, chip_id: Optional[str], wait_s: float = 45.0):
    """当通过一键启动全套 (--openocd) 拉起服务，或启动时检测到 19021 已有 OpenOCD 时，
    在后台等待 19021 端口就绪并自动建立连接，使浏览器打开即处于【已连接】状态。"""
    chips = load_chips()
    prof = chips.get(chip_id) or chips.get("h723") or {
        "id": "h723", "part": "STM32H723VG", "openocd_target": "stm32h7x", "ram_base": "0x24000000"
    }
    t0 = time.monotonic()
    # 等待时间由 8s 放宽到 45s: 一键启动全套里 openocd_rtt.py 先做 USB 探测 (Windows 11 的 PowerShell WMI 可能要数秒),
    # 再依次尝试 cmsis-dap / wch / stlink, ST-Link 往往排在最后, 8s 内 19021 常常还没监听 → 自动连接静默放弃。
    while time.monotonic() - t0 < wait_s:
        if server.rtt.connected:
            return
        if _is_port_open("127.0.0.1", 19021, timeout=0.25):
            ok, msg = await server.rtt.connect(
                mode="auto",   # 不再写死 daplink: 实际调试器以已运行的 OpenOCD 为准
                target=prof["part"],
                speed=1000,
                host="127.0.0.1",
                port=19021,
                openocd_target=prof["openocd_target"],
                openocd_ram=prof["ram_base"],
                chip=prof["id"],
            )
            if ok:
                print(f"  [AUTO] 已自动连接 127.0.0.1:19021 OpenOCD 服务 (chip={prof['id']})", flush=True)
                await server.broadcast({
                    "type": "connect_result",
                    "success": True,
                    "message": msg,
                    "status": server.rtt.get_status(),
                })
                await asyncio.sleep(0.1)
                await server.rtt.send_rtt("$GET:ALL\n")
            return
        await asyncio.sleep(0.4)
    if wait_s >= 20.0 and not server.rtt.connected:
        await server.broadcast({
            "type": "connect_result",
            "success": False,
            "message": (f"{int(wait_s)} 秒内没有检测到 OpenOCD RTT 端口 (127.0.0.1:19021)。请查看 OpenOCD 黑色窗口的报错 "
                        "(调试器未识别 / 被 Keil 占用 / 目标未上电), 或在网页选择调试器类型后手动点击【连接目标】"),
            "status": server.rtt.get_status(),
        })


async def main(allow_lan: bool = False, auto_openocd_chip: Optional[str] = None):
    global ALLOW_LAN
    if allow_lan or "--lan" in sys.argv:
        ALLOW_LAN = True
    loop = asyncio.get_running_loop()
    loop.set_exception_handler(silence_connection_reset)
    # 安全修复 (H3b): 默认仅监听本机回环地址；传入 --lan 时开启局域网同伴共享模式。
    bind_host = "0.0.0.0" if ALLOW_LAN else "127.0.0.1"
    server = AppServer(host=bind_host, port=8765, vofa_port=1347, vofa_text_port=1348)
    async_srv = await asyncio.start_server(server.handle_client, server.host, server.port)
    active_servers = [async_srv]
    try:
        vofa_srv = await asyncio.start_server(server.handle_vofa_client, server.host, server.vofa_port)
        active_servers.append(vofa_srv)
    except OSError as e:
        print(f"  [WARN] VOFA+ JustFloat 转发端口 {server.vofa_port} 已被占用 ({e})，已跳过该端口。")
    try:
        vofa_text_srv = await asyncio.start_server(server.handle_vofa_text_client, server.host, server.vofa_text_port)
        active_servers.append(vofa_text_srv)
    except OSError as e:
        print(f"  [WARN] VOFA+ FireWater 转发端口 {server.vofa_text_port} 已被占用 ({e})，已跳过该端口。")

    print("=" * 68)
    print("  [OK] STM32 RTT 多通道物理隔离 Web & VOFA+ 网关就绪!")
    print(f"  * 本机 Web 控制台:   http://127.0.0.1:{server.port}")
    if ALLOW_LAN:
        print(f"  * 局域网同伴访问:    http://{_get_lan_ip()}:{server.port} (同一 Wi-Fi/局域网设备可直接打开)")
    print(f"  * RTT Channel 0:     127.0.0.1:19021 (命令行/调参终端, Web UI 专用)")
    print(f"  * RTT Channel 1:     127.0.0.1:19022 (高速连续波形 JustFloat)")
    print(f"  * RTT Channel 2:     127.0.0.1:19023 (片上全速触发采集)")
    print(f"  * VOFA+ JustFloat:   127.0.0.1:{server.vofa_port} (网关转发 Ch1 波形, 与网页同源; 或直连 19022)")
    print(f"  * VOFA+ FireWater:   127.0.0.1:{server.vofa_text_port} (仅 $DATA 文本)")
    print("  * 硬件连接支持:      DAP-Link / ST-Link / J-Link / Telnet / Mock 仿真")
    print("=" * 68)
    sys.stdout.flush()

    if auto_openocd_chip or _is_port_open("127.0.0.1", 19021, timeout=0.15):
        asyncio.create_task(_auto_connect_openocd_task(server, auto_openocd_chip or "h723"))

    await asyncio.gather(*(srv.serve_forever() for srv in active_servers))


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\n服务已平稳停止。")
