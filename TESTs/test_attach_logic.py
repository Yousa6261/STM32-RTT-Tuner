"""rtt_attach 逻辑测试 (假的 OpenOCD Tcl 服务器): 固件一致性检测、不一致时的降级扫描、G4/H7 扫描范围、只读探测"""
import os, socket, struct, subprocess, sys, tempfile, threading
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import rtt_attach as ra

P = F = 0
def check(name, cond, info=""):
    global P, F
    if cond: P += 1; print("[PASS]", name)
    else: F += 1; print("[FAIL]", name, str(info)[:500])

ELF = r"F:\qwe\NEW_Project\PCMC\build\Debug\PCMC_G474.elf"
if not os.path.exists(ELF):
    print("PCMC ELF 不存在, 跳过"); sys.exit(0)

class FakeOCD:
    def __init__(self, flash_words, rtt_at=None, state="running", names="stm32g4x.cpu"):
        self.flash_words, self.rtt_at, self.state, self.names = flash_words, rtt_at, state, names
        self.log = []; self.setup = None
        self.srv = socket.socket(); self.srv.bind(("127.0.0.1", 0)); self.srv.listen(5)
        self.port = self.srv.getsockname()[1]
        threading.Thread(target=self._serve, daemon=True).start()
    def _serve(self):
        while True:
            try: c, _ = self.srv.accept()
            except OSError: return
            threading.Thread(target=self._client, args=(c,), daemon=True).start()
    def _client(self, c):
        buf = b""
        try:
            while True:
                d = c.recv(4096)
                if not d: return
                buf += d
                while b"\x1a" in buf:
                    cmd, buf = buf.split(b"\x1a", 1)
                    cmd = cmd.decode(); self.log.append(cmd)
                    c.sendall(self.handle(cmd).encode() + b"\x1a")
        except OSError:
            pass
    def handle(self, cmd):
        if "curstate" in cmd: return self.state
        if "target names" in cmd: return self.names
        if cmd.startswith("catch {read_memory"):
            return " ".join(f"0x{w:08x}" for w in self.flash_words)
        if cmd.startswith("rtt setup"):
            p = cmd.split(); self.setup = (int(p[2], 16), int(p[3], 16)); return ""
        if "rtt start" in cmd:
            if self.setup and self.rtt_at is not None and self.setup[0] <= self.rtt_at < self.setup[0] + self.setup[1]:
                return f"rtt: Control block found at 0x{self.rtt_at:08x}"
            return "rtt: No control block found"
        return ""
    def close(self): self.srv.close()

sp, rv = ra.elf_read_u32(ELF, 0x08000000), ra.elf_read_u32(ELF, 0x08000004)
check("elf_read_u32 returns plausible MSP / reset vector", sp is not None and 0x20000000 <= sp <= 0x20100000 and 0x08000000 <= rv < 0x08200000 and rv & 1, (sp, rv))
objcopy = r"C:\Users\12165\AppData\Local\stm32cube\bundles\gnu-tools-for-stm32\13.3.1+st.9\bin\arm-none-eabi-objcopy.exe"
if os.path.exists(objcopy):
    out = Path(tempfile.gettempdir()) / "isr_check.bin"
    subprocess.run([objcopy, "-O", "binary", "-j", ".isr_vector", ELF, str(out)], check=True)
    b = out.read_bytes()
    check("elf_read_u32 agrees with objcopy output", struct.unpack_from("<II", b, 0) == (sp, rv), (struct.unpack_from("<II", b, 0), sp, rv))
check("elf_read_u32: address outside any segment -> None", ra.elf_read_u32(ELF, 0x08004000 + 0x7FFFFF) is None and ra.elf_read_u32("nonexistent.elf", 0) is None)

rtt_sym = ra.elf_symbol(ELF, "_SEGGER_RTT")

# 1) 固件一致 -> 使用 ELF 精确地址, 无不一致提示
o = FakeOCD([sp, rv], rtt_at=rtt_sym)
ok, msg = ra.attach_running_openocd(elf_path=ELF, scan_base="0x20000000", scan_size="0x18000", tcl_port=o.port)
check("match: attaches at the exact ELF address", ok and o.setup[0] == rtt_sym and "不一致" not in msg, (ok, msg, o.setup))
check("match: polling interval is the gentle 10 ms (not 2 ms)", any(c.startswith("catch {rtt polling_interval 10}") for c in o.log), o.log[-6:])
o.close()

# 2) 固件不一致 -> 不再拒绝, 改为扫描并在真实地址找到控制块, 同时给出不一致提示
real_addr = 0x20001000
o = FakeOCD([sp, rv ^ 0x1000], rtt_at=real_addr)
ok, msg = ra.attach_running_openocd(elf_path=ELF, scan_base="0x20000000", scan_size="0x18000", tcl_port=o.port)
check("mismatch: still attaches (RTT found by scanning the running firmware)", ok and "不一致" in msg and o.setup == (0x20000000, 0x18000), (ok, msg, o.setup))
check("mismatch: message tells the user to reflash", "重新烧录" in msg)
o.close()

# 3) G4 找不到控制块时不去读 H7 专有的 0x24000000; H7 才会回退
o = FakeOCD([sp, rv], rtt_at=None, names="stm32g4x.cpu")
ra.attach_running_openocd(elf_path=ELF, scan_base="0x20000000", scan_size="0x18000", tcl_port=o.port)
bases = [c.split()[2] for c in o.log if c.startswith("rtt setup")]
check("G4: never scans 0x24000000 (H7-only AXI SRAM)", "0x24000000" not in bases and "0x20000000" in bases, bases)
o.close()
o = FakeOCD([sp, rv], rtt_at=0x24000100, names="stm32h7x.cpu0 stm32h7x.ap2")
ok, msg = ra.attach_running_openocd(elf_path=ELF, scan_base="0x20000000", scan_size="0x20000", tcl_port=o.port)
bases = [c.split()[2] for c in o.log if c.startswith("rtt setup")]
check("H7: falls back to AXI SRAM 0x24000000 and finds the control block", ok and "0x24000000" in bases and "自动回退扫描 0x24000000" in msg, (ok, msg, bases))
o.close()

# 4) 目标处于 reset (未连上芯片) -> 明确失败, 且没有发出任何会改变状态的命令
o = FakeOCD([sp, rv], state="reset")
ok, msg = ra.attach_running_openocd(elf_path=ELF, tcl_port=o.port)
check("reset state: refuses with clear message", not ok and "尚未连接上目标芯片" in msg, (ok, msg))
check("reset state: sent no shutdown / rtt / arp_examine commands",
      not any(("shutdown" in c) or ("arp_examine" in c) or c.startswith("rtt") or "rtt stop" in c for c in o.log), o.log)
o.close()

# 5) 只读探测: 绝不发送 shutdown (旧实现看到 reset 就关掉别人的 OpenOCD)
o = FakeOCD([sp, rv], state="reset")
info = ra.inspect_openocd_target(tcl_port=o.port, elf_path=ELF)
check("inspect: reports state, never shuts down the other tool's OpenOCD", info["ok"] and info["state"] == "reset" and not any("shutdown" in c for c in o.log), (info, o.log))
o.close()

# 6) find_openocd_tcl_ports 源码里不再有 shutdown / arp_examine 这类有副作用的命令
src = (ROOT / "scripts" / "rtt_attach.py").read_text(encoding="utf-8")
body = src[src.index("def find_openocd_tcl_ports"):src.index("def inspect_openocd_target")]
code_only = "\n".join(l for l in body.splitlines() if not l.strip().startswith("#"))
check("find_openocd_tcl_ports is strictly read-only (no shutdown / arp_examine in code)",
      "shutdown" not in code_only and "arp_examine" not in code_only, code_only[-400:])

print(f"\n{P} passed, {F} failed")
sys.exit(1 if F else 0)
