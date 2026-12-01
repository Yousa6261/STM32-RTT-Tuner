"""adc_calibrate.py 拟合算法测试: 用 PCMC 的理论标定系数生成带噪声的数据, 检查能否恢复 k/b、排除饱和点、识别非线性与离群点"""
import csv, random, sys, os, subprocess, tempfile
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import adc_calibrate as ac

P = F = 0
def check(name, cond, info=""):
    global P, F
    if cond: P += 1; print("[PASS]", name)
    else: F += 1; print("[FAIL]", name, info)

random.seed(1)
truth = {"V_IN": (0.0077900, 0.0), "I_BAT": (-0.0141636, 29.0), "I_L": (0.0141636, -29.0),
         "I_CAP": (-0.0141636, 29.0), "V_CAP": (0.0077900, 0.0)}

# 1) 精确恢复 k/b (带 0.3 LSB 码值噪声 + 0.1% 表误差)
for name, (k, b) in truth.items():
    raws = [300, 900, 1500, 2047.5, 2600, 3200, 3800]
    pts = [(x + random.gauss(0, 0.3), (k * x + b) * (1 + random.gauss(0, 0.001))) for x in raws]
    r = ac.fit_channel(pts, name)
    check(f"{name}: k recovered within 0.3%", r["ok"] and abs(r["k"] - k) / abs(k) < 0.003, (r.get("k"), k))
    check(f"{name}: R² > 0.9999", r["ok"] and r["r2"] > 0.9999, r.get("r2"))

# 2) 电流通道零点
r = ac.fit_channel([(x, -0.0141636 * x + 29.0) for x in (500, 1500, 2047.5, 3000, 3600)], "I_BAT")
check("I_BAT zero_code ≈ 2047.5 (mid-scale offset)", abs(r["zero_code"] - 2047.5) < 0.5, r["zero_code"])

# 3) 饱和点自动排除
pts = [(x, 0.00779 * x) for x in (400, 1200, 2000, 2800, 3600)] + [(4095, 40.0)]
r = ac.fit_channel(pts, "V_IN")
check("rail point (raw=4095) excluded from fit", r["n_used"] == 5 and len(r["dropped"]) == 1, r["dropped"])
check("fit unaffected by rail point", abs(r["k"] - 0.00779) < 1e-6, r["k"])

# 4) 非线性检测 (二次项)
pts = [(x, 0.00779 * x + 2.0e-7 * x * x) for x in (300, 900, 1500, 2100, 2700, 3300, 3900)]
r = ac.fit_channel(pts, "V_CAP")
check("nonlinearity flagged", r.get("nonlinear") is True, (r.get("max_err_pct_fs"), r.get("quad")))

# 5) 离群点
pts = [(x, 0.00779 * x + random.gauss(0, 0.002)) for x in (300, 800, 1300, 1800, 2300, 2800, 3300, 3800)]
pts[3] = (pts[3][0], pts[3][1] + 0.5)
r = ac.fit_channel(pts, "V_IN")
check("outlier detected", len(r.get("outliers", [])) >= 1, r.get("outliers"))

# 6) 点不足
r = ac.fit_channel([(1000, 7.79)], "V_IN")
check("single point -> clear error", not r["ok"] and "至少需要 2 个" in r["error"])

# 7) CLI fit 端到端 + C 代码
tmp = Path(tempfile.gettempdir()) / "cal_points_test.csv"
tmp.unlink(missing_ok=True)
rows = []
for pt, x in enumerate((500, 1500, 2500, 3500), 1):
    for ch, (name, (k, b)) in enumerate(truth.items()):
        rows.append({"time": "", "point": pt, "channel": ch, "name": name, "ref": round(k * x + b, 5),
                     "raw_mean": x, "raw_std": 0.2, "samples": 20})
ac.append_rows(str(tmp), rows)
out = subprocess.run([sys.executable, str(ROOT / "scripts" / "adc_calibrate.py"), "fit", "--csv", str(tmp),
                      "--names", ",".join(truth)], capture_output=True, text=True, encoding="utf-8")
check("CLI fit exits 0", out.returncode == 0, out.stdout[-500:] + out.stderr[-500:])
check("C initializer generated with valid float literals", "static Cal_t cal[5] = {" in out.stdout and "{ -0.0141636f, 29.0f }" in out.stdout and " 0f" not in out.stdout, out.stdout[-600:])
# 生成的 C 代码必须能被 arm-none-eabi-gcc 编译
code = out.stdout[out.stdout.index("static Cal_t"):].split("};")[0] + "};\n"
cfile = Path(tempfile.gettempdir()) / "cal_test.c"
cfile.write_text("typedef struct { float k, b; } Cal_t;\n" + code + "float use(int i){return cal[i].k;}\n", encoding="utf-8")
gcc = r"C:\Users\12165\AppData\Local\stm32cube\bundles\gnu-tools-for-stm32\13.3.1+st.9\bin\arm-none-eabi-gcc.exe"
if os.path.exists(gcc):
    cc = subprocess.run([gcc, "-c", "-Wall", "-Werror", "-o", os.devnull, str(cfile)], capture_output=True, text=True)
    check("generated C compiles with -Wall -Werror", cc.returncode == 0, cc.stderr)
print(out.stdout[-900:])
print(f"\n{P} passed, {F} failed")
sys.exit(1 if F else 0)
