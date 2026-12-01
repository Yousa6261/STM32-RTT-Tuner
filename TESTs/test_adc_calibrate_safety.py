"""adc_calibrate 安全性测试 (用假的 OpenOCD Tcl 服务器模拟芯片内存, 不接触真实硬件)"""
import builtins, csv, math, os, socket, struct, sys, tempfile, threading, types
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import adc_calibrate as ac
import stm32_toolkit as tk

P = F = 0
def check(name, cond, info=""):
    global P, F
    if cond: P += 1; print("[PASS]", name)
    else: F += 1; print("[FAIL]", name, str(info)[:500])

def fbits(f): return struct.unpack("<I", struct.pack("<f", f))[0]

class FakeOCD:
    """最小 OpenOCD Tcl RPC: read_memory / write_memory / curstate"""
    def __init__(self):
        self.mem = {}; self.state = "running"; self.writes = []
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
                    c.sendall(self.handle(cmd.decode()).encode() + b"\x1a")
        except OSError:
            pass
    def handle(self, cmd):
        if "curstate" in cmd: return self.state
        if cmd.startswith("read_memory"):
            _, a, w, n = cmd.split(); a = int(a, 16)
            return " ".join(f"0x{self.mem.get(a + 4 * i, 0):08x}" for i in range(int(n)))
        if cmd.startswith("write_memory"):
            parts = cmd.replace("{", " ").replace("}", " ").split(); a = int(parts[1], 16)
            for i, v in enumerate(parts[3:]):
                self.mem[a + 4 * i] = int(v, 16); self.writes.append((a + 4 * i, int(v, 16)))
            return ""
        return ""
    def close(self): self.srv.close()

ocd = FakeOCD()
def fake_with_tcl(fn, target_cfg="x"):
    s = socket.create_connection(("127.0.0.1", ocd.port), timeout=2)
    try: return fn(s, ocd.port, True)
    finally: s.close()
tk._with_openocd_tcl = fake_with_tcl
SYMS = {"raw_long": {"addr_int": 0x20000100, "addr": "0x20000100", "size": 20},
        "cal": {"addr_int": 0x20000200, "addr": "0x20000200", "size": 40}}
ac._find_symbol = lambda elf, name: SYMS[name]

def set_raw(vals):
    for i, v in enumerate(vals): ocd.mem[0x20000100 + 4 * i] = fbits(v)
def set_cal(pairs):
    for i, (k, b) in enumerate(pairs):
        ocd.mem[0x20000200 + 8 * i] = fbits(k); ocd.mem[0x20000200 + 8 * i + 4] = fbits(b)
def get_cal(i): return (struct.unpack("<f", struct.pack("<I", ocd.mem[0x20000200 + 8 * i]))[0],
                       struct.unpack("<f", struct.pack("<I", ocd.mem[0x20000200 + 8 * i + 4]))[0])

# ---------- sample_array ----------
set_raw([100.5, 2000.25, 2100.0, 2047.5, 3000.0]); ocd.state = "running"
r = ac.sample_array("x", "raw_long", 5, "float", samples=5, interval=0)
check("sample: reads 5 channels correctly", [round(s["mean"], 2) for s in r["stats"]] == [100.5, 2000.25, 2100.0, 2047.5, 3000.0], r["stats"])
check("sample: constant input in running CPU is NOT blocked (only soft warning)", ac._sanity_text(r) is None and len(ac._soft_warnings(r)) == 1, (ac._sanity_text(r), r["frozen"]))
ocd.state = "halted"
r = ac.sample_array("x", "raw_long", 5, "float", samples=3, interval=0)
check("sample: halted CPU is blocked with clear reason", ac._sanity_text(r) and "暂停" in ac._sanity_text(r), ac._sanity_text(r))
ocd.state = "running"
set_raw([0, 0, 0, 0, 0]); r = ac.sample_array("x", "raw_long", 5, "float", samples=3, interval=0)
check("sample: all-zero data blocked", ac._sanity_text(r) and "全部为 0" in ac._sanity_text(r))
set_raw([100, float("nan"), 1, 2, 3]); r = ac.sample_array("x", "raw_long", 5, "float", samples=3, interval=0)
check("sample: NaN blocked", ac._sanity_text(r) and "NaN" in ac._sanity_text(r), r["stats"])
try:
    ac.sample_array("x", "raw_long", 6, "float", samples=1, interval=0); check("sample: count > array length raises", False)
except RuntimeError as e:
    check("sample: count > array length raises (no silent truncation)", "只有 5 个" in str(e), e)

# ---------- fit edge cases ----------
r = ac.fit_channel([(1000, 7.0), (1000, 7.1), (1000, 6.9)], "V")
check("fit: identical codes -> clear error, no exception", not r["ok"] and "几乎相同" in r["error"], r)
r = ac.fit_channel([(500, 5.0), (1500, 5.0), (2500, 5.0)], "V")
check("fit: constant reference -> clear error", not r["ok"] and "斜率为 0" in r["error"], r)
r = ac.fit_channel([(500, 5.0), (1500, float("nan")), (2500, 20.0)], "V")
check("fit: NaN -> clear error", not r["ok"] and "NaN" in r["error"], r)
pts = [(x, 0.00779 * x + 2e-7 * x * x) for x in (300, 900, 1500, 2100, 2700, 3300, 3900)]
check("fit: quad fit well-conditioned (nonlinear data flagged)", ac.fit_channel(pts, "V")["nonlinear"] is True)
pts = [(x, 0.00779 * x) for x in (300, 900, 1500, 2100, 2700, 3300, 3900)]
check("fit: perfectly linear data NOT flagged nonlinear", not ac.fit_channel(pts, "V").get("nonlinear"))
r4 = ac.fit_channel([(x, 0.00779 * x + (0.003 if i % 2 else -0.003)) for i, x in enumerate((500, 1500, 2500, 3500))], "V")
check("fit: 4 noisy points never flagged nonlinear (too few points)", not r4.get("nonlinear"))

# ---------- apply_live safety ----------
good = {"name": "V_IN", "ok": True, "k": 0.00785, "b": 0.01, "r2": 0.99995, "n_used": 6, "outliers": []}
set_cal([(0.00779, 0.0)] * 5)
log = ac.apply_live("x", "cal", [good], "x")
check("apply: good fit written + verified", get_cal(0)[0] == struct.unpack("<f", struct.pack("<f", 0.00785))[0] and "回读一致" in log[-1], log)
set_cal([(0.00779, 0.0)] * 5); ocd.writes.clear()
bad_big = dict(good, k=0.0150)   # +93%
log = ac.apply_live("x", "cal", [bad_big], "x")
check("apply: >25% slope change refused, memory untouched", "拒绝" in log[-1] and not ocd.writes, log)
log = ac.apply_live("x", "cal", [bad_big], "x", force=True)
check("apply: --force overrides the slope check", "回读一致" in log[-1] and ocd.writes)
set_cal([(0.00779, 0.0)] * 5); ocd.writes.clear()
log = ac.apply_live("x", "cal", [dict(good, k=-0.00779)], "x")
check("apply: sign flip refused", "符号" in log[-1] and not ocd.writes, log)
log = ac.apply_live("x", "cal", [dict(good, r2=0.95)], "x")
check("apply: low R² refused", "R²" in log[-1] and not ocd.writes, log)
log = ac.apply_live("x", "cal", [dict(good, n_used=2)], "x")
check("apply: <3 points refused", "有效点" in log[-1] and not ocd.writes, log)
log = ac.apply_live("x", "cal", [dict(good, outliers=[{"raw": 1}])], "x")
check("apply: outliers refused", "离群" in log[-1] and not ocd.writes, log)
log = ac.apply_live("x", "cal", [{"name": "I", "ok": False, "error": "点数不足"}], "x")
check("apply: failed channel skipped", "跳过" in log[-1] and not ocd.writes)
ocd.mem[0x20000200] = 0x7FC00000   # NaN: 布局不对 / 未初始化
log = ac.apply_live("x", "cal", [good], "x")
check("apply: garbage current coefficients (wrong layout) refused", "不是有效浮点" in log[-1] and not ocd.writes, log)
set_cal([(0.00779, 0.0)] * 5)
log = ac.apply_live("x", "cal", [good, good, good, good, good, good], "x") if False else None
try:
    ac.apply_live("x", "cal", [good] * 6, "x"); check("apply: more channels than cal[] raises", False)
except RuntimeError as e:
    check("apply: more channels than cal[] refused", "超过" in str(e), e)
SYMS["cal"]["size"] = 36
try:
    ac.apply_live("x", "cal", [good], "x"); check("apply: non-multiple-of-8 size raises", False)
except RuntimeError as e:
    check("apply: size not multiple of 8 refused", "8 的整数倍" in str(e), e)
SYMS["cal"]["size"] = 40
ocd.state = "halted"; set_cal([(0.00779, 0.0)] * 5)
log = ac.apply_live("x", "cal", [good], "x")
check("apply: halted CPU gets an informational note", any("暂停" in l for l in log), log)
ocd.state = "running"

# ---------- C initializer safety ----------
ok_res = [dict(good, name="A", max_abs_err=0.01, max_err_pct_fs=0.1)]
bad_res = ok_res + [{"name": "B", "ok": False, "error": "没有数据"}]
code_ok = ac.c_initializer(ok_res); code_bad = ac.c_initializer(bad_res)
check("C: uncalibrated channel emits #error (never silently zeroes a channel)", "#error" in code_bad and "#error" not in code_ok, code_bad)
gcc = r"C:\Users\12165\AppData\Local\stm32cube\bundles\gnu-tools-for-stm32\13.3.1+st.9\bin\arm-none-eabi-gcc.exe"
if os.path.exists(gcc):
    import subprocess
    def compiles(code):
        f = Path(tempfile.gettempdir()) / "c_init_test.c"
        f.write_text("typedef struct{float k,b;}Cal_t;\n" + code + "\n", encoding="utf-8")
        return subprocess.run([gcc, "-c", "-o", os.devnull, str(f)], capture_output=True).returncode == 0
    check("C: all-calibrated table compiles", compiles(code_ok))
    check("C: table with uncalibrated channel refuses to compile", not compiles(code_bad))

# ---------- wizard ----------
tmpcsv = Path(tempfile.gettempdir()) / "wiz_test.csv"; tmpcsv.unlink(missing_ok=True)
answers = iter(["12,3", "abc", "12.3", "", "q",     # 点1: 两次手误后输入 12.3, 通道2 跳过, 通道3 'q' -> 结束
               ])
builtins_input = builtins.input
builtins.input = lambda p="": next(answers)
calls = {"n": 0}
def fake_sample(*a_, **k_):
    calls["n"] += 1
    return {"var": "raw_long", "samples": 3, "stats": [{"mean": 2000.0, "std": 0.1}] * 3, "frozen": False, "all_zero": False,
            "nonfinite": False, "cpu_state": "running"}
orig_sample = ac.sample_array; ac.sample_array = fake_sample
try:
    ns = types.SimpleNamespace(names="A,B,C", var="raw_long", csv=str(tmpcsv), elf="x", type="float", samples=3, interval=0, target="x")
    rc = ac.cmd_wizard(ns)
finally:
    builtins.input = builtins_input; ac.sample_array = orig_sample
check("wizard: typo re-prompts instead of aborting; 'q' exits cleanly with rc 0", rc == 0)
check("wizard: no sampling happened for an unfinished point", calls["n"] == 0)

answers = iter(["5.0", "", "", "", "q"])      # 点1 完整输入; 点2 的第一个通道输入 q
builtins.input = lambda p="": next(answers)
ac.sample_array = fake_sample
try:
    rc = ac.cmd_wizard(ns)
finally:
    builtins.input = builtins_input; ac.sample_array = orig_sample
rows = list(csv.DictReader(open(tmpcsv, encoding="utf-8")))
check("wizard: accepted point written to CSV exactly once", len(rows) == 1 and rows[0]["name"] == "A" and rows[0]["ref"] == "5.0", rows)

# 采样被拦截 (CPU 暂停) -> 回车重试 -> 成功
tmpcsv.unlink(missing_ok=True)
seq = iter([{"var": "raw_long", "samples": 3, "stats": [], "frozen": False, "all_zero": False, "nonfinite": False, "cpu_state": "halted"},
            fake_sample()])
answers = iter(["7.5", "", "", "", "q"])
inputs = {"retry": 0}
def inp(p=""):
    if "重新采集" in p:
        inputs["retry"] += 1; return ""
    return next(answers)
builtins.input = inp; ac.sample_array = lambda *a_, **k_: next(seq)
try:
    ac.cmd_wizard(ns)
finally:
    builtins.input = builtins_input; ac.sample_array = orig_sample
rows = list(csv.DictReader(open(tmpcsv, encoding="utf-8"))) if tmpcsv.exists() else []
check("wizard: blocked sample (halted) -> retry without retyping readings -> saved once", inputs["retry"] == 1 and len(rows) == 1 and rows[0]["ref"] == "7.5", (inputs, rows))

ocd.close()
print(f"\n{P} passed, {F} failed")
sys.exit(1 if F else 0)
