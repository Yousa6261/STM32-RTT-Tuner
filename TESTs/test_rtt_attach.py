"""scripts/rtt_attach.py 的离线测试: Tcl RPC 帧格式 (0x1A 结尾) 与 ELF 符号读取。
无硬件、无第三方依赖。ELF 用例需要本机存在已编译的固件 (可用环境变量 RTT_TEST_ELF 指定), 否则跳过。
"""
import importlib.util
import os
import socket
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("rtt_attach", ROOT / "scripts" / "rtt_attach.py")
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

ok = fail = 0


def check(name, cond):
    global ok, fail
    if cond:
        ok += 1
        print(f"  PASS {name}")
    else:
        fail += 1
        print(f"  FAIL {name}")


# --- Tcl RPC 帧: 请求/应答都以 0x1A 结尾, 且应答可能分多段到达 ---
srv = socket.socket()
srv.bind(("127.0.0.1", 0))
srv.listen(1)
port = srv.getsockname()[1]
received = []


def serve():
    c, _ = srv.accept()
    buf = b""
    while True:
        d = c.recv(1024)
        if not d:
            break
        buf += d
        while b"\x1a" in buf:
            req, buf = buf.split(b"\x1a", 1)
            received.append(req.decode())
            if req == b"expr {40+2}":
                c.sendall(b"4")
                import time
                time.sleep(0.05)
                c.sendall(b"2\x1a")      # 分两段发送
            else:
                c.sendall(b"\x1a")      # 空应答 = 成功
    c.close()


threading.Thread(target=serve, daemon=True).start()
cl = socket.create_connection(("127.0.0.1", port), timeout=2)
check("tcl(): 分段应答被正确拼接", m.tcl(cl, "expr {40+2}") == "42")
check("tcl(): 空应答返回空串", m.tcl(cl, "rtt start") == "")
check("tcl(): 请求带 0x1A 终止符并按顺序到达", received == ["expr {40+2}", "rtt start"])
cl.close()

# --- ELF 符号 ---
elf = os.environ.get("RTT_TEST_ELF")
if not elf:
    for cand in (r"F:\qwe\NEW_Project\TEST_DEBUG_H7\build\Debug\TEST_DEBUG_H7.elf",):
        if Path(cand).is_file():
            elf = cand
if elf and Path(elf).is_file():
    addr = m.elf_symbol(elf, "_SEGGER_RTT")
    check(f"elf_symbol(_SEGGER_RTT) 找到且位于 RAM (0x{addr or 0:08x})", addr is not None and 0x20000000 <= addr < 0x40000000)
    check("elf_symbol(不存在的符号) 返回 None", m.elf_symbol(elf, "__no_such_symbol__") is None)
else:
    print("  SKIP ELF 用例 (未找到固件 ELF; 设置 RTT_TEST_ELF 可启用)")

print(f"\n{ok} passed, {fail} failed")
sys.exit(1 if fail else 0)
