"""打包与安装器测试 (全部在临时目录沙箱中进行, 不触碰真实的 VS Code 配置)"""
import json, os, subprocess, sys, tempfile, zipfile, shutil
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
PY = sys.executable
P = F = 0
def check(name, cond, info=""):
    global P, F
    if cond: P += 1; print("[PASS]", name)
    else: F += 1; print("[FAIL]", name, str(info)[:400])

r = subprocess.run([PY, str(ROOT / "scripts" / "package_vsix.py")], capture_output=True, text=True, encoding="utf-8")
check("package_vsix builds and passes self-verification", r.returncode == 0, r.stdout + r.stderr)
pkg = json.loads((ROOT / "vscode-extension" / "package.json").read_text(encoding="utf-8"))
vsix = ROOT / "dist" / f"{pkg['name']}-{pkg['version']}.vsix"
names = set(zipfile.ZipFile(vsix).namelist())
for rel in ["host/web/index.html", "host/web/theme.js", "host/web/analysis.js", "host/web/wave_core.js", "host/web/capture_panel.js",
            "host/web/app.js", "host/web/style.css", "host/web/chips.json", "host/server/rtt_bridge.py", "host/server/run.py",
            "scripts/adc_calibrate.py", "scripts/rtt_attach.py", "firmware/rtt_core/rtt_param_parser.c"]:
    check(f"vsix contains backend/{rel}", f"extension/backend/{rel}" in names)
check("vsix contains manifest + content types", "extension.vsixmanifest" in names and "[Content_Types].xml" in names)
check("vsix contains Marketplace PNG icon + MIT LICENSE", "extension/media/icon.png" in names and "extension/LICENSE" in names)
check("package.json publisher=yousa6261 & version=1.2.0 & MIT", pkg.get("publisher") == "yousa6261" and pkg.get("version") == "1.2.0" and pkg.get("license") == "MIT", pkg)
with zipfile.ZipFile(vsix) as zchk:
    icon_bytes = zchk.read("extension/media/icon.png")
    check("icon.png has valid PNG header", icon_bytes[:8] == b"\x89PNG\r\n\x1a\n" and len(icon_bytes) > 1000)
check("vsix has no test files / pyc", not any(n.endswith(".pyc") or "/test_" in n for n in names))

# 打包后的后端必须能独立 import 并找到网页资源
code = ("import sys; sys.path.insert(0, r'%s'); import rtt_bridge as b; "
        "print((b.WEB_DIR/'index.html').exists(), b.CHIPS_FILE.exists(), len(b.load_chips()), b.ROOT_DIR.name)"
        % (ROOT / "vscode-extension" / "backend" / "host" / "server"))
r = subprocess.run([PY, "-c", code], capture_output=True, text=True, cwd=tempfile.gettempdir())
check("packaged rtt_bridge imports standalone and finds web/chips", r.stdout.split()[:3] == ["True", "True"] + [r.stdout.split()[2]] and int(r.stdout.split()[2]) > 0 and r.stdout.split()[3] == "backend", r.stdout + r.stderr)

# ---------------- 安装器沙箱 ----------------
tmp = Path(tempfile.mkdtemp(prefix="rtt_inst_"))
try:
    inst = ROOT / "dist" / "install_extension.py"
    ext_root, profiles = tmp / "exts", tmp / "profiles"
    (profiles / "p1").mkdir(parents=True); (profiles / "bad").mkdir(parents=True); ext_root.mkdir()
    other = {"identifier": {"id": "other.ext"}, "version": "1.0.0"}
    (ext_root / "extensions.json").write_text(json.dumps([other]), encoding="utf-8")
    (profiles / "p1" / "extensions.json").write_text(json.dumps([other]), encoding="utf-8")
    (profiles / "bad" / "extensions.json").write_text("{not json", encoding="utf-8")

    def run(extra=()):
        return subprocess.run([PY, str(inst), "--vsix", str(vsix), "--extensions-dir", str(ext_root), "--profiles-dir", str(profiles), *extra],
                              capture_output=True, text=True, encoding="utf-8")
    r = run()
    check("installer exits 0", r.returncode == 0, r.stdout + r.stderr)
    ext_id = f"{pkg['publisher']}.{pkg['name']}"; folder = ext_root / f"{ext_id}-{pkg['version']}"
    check("extracted package.json + backend web assets", (folder / "package.json").is_file() and (folder / "backend/host/web/theme.js").is_file())
    for m in (ext_root / "extensions.json", profiles / "p1" / "extensions.json"):
        d = json.loads(m.read_text(encoding="utf-8"))
        check(f"{m.parent.name}: our entry registered once, other extension preserved",
              sum(x["identifier"]["id"] == ext_id for x in d) == 1 and any(x["identifier"]["id"] == "other.ext" for x in d), d)
        check(f"{m.parent.name}: backup created", m.with_name(m.name + ".rtt-bak").is_file())
    check("corrupt extensions.json left untouched", (profiles / "bad" / "extensions.json").read_text(encoding="utf-8") == "{not json")
    r2 = run()
    d = json.loads((ext_root / "extensions.json").read_text(encoding="utf-8"))
    check("second run is idempotent (still exactly one entry)", r2.returncode == 0 and sum(x["identifier"]["id"] == ext_id for x in d) == 1)
    bak = json.loads((ext_root / "extensions.json.rtt-bak").read_text(encoding="utf-8"))
    check("backup keeps the ORIGINAL file (not overwritten on 2nd run)", bak == [other], bak)

    # 开发用的链接目录不能被删除/覆盖
    dev = tmp / "dev_src"; dev.mkdir(); (dev / "sentinel.txt").write_text("keep", encoding="utf-8")
    shutil.rmtree(folder)
    subprocess.run(["cmd", "/c", "mklink", "/J", str(folder), str(dev)], capture_output=True)
    if folder.exists():
        r3 = run()
        check("junction (dev) directory is not deleted or overwritten", r3.returncode == 0 and (dev / "sentinel.txt").read_text(encoding="utf-8") == "keep", r3.stdout + r3.stderr)
        subprocess.run(["cmd", "/c", "rmdir", str(folder)], capture_output=True)

    # zip-slip 防护
    evil = tmp / "evil.vsix"
    with zipfile.ZipFile(evil, "w") as z:
        z.writestr("extension/package.json", json.dumps({"publisher": "x", "name": "evil", "version": "1.0.0"}))
        z.writestr("extension/../../pwned.txt", "owned")
    r4 = subprocess.run([PY, str(inst), "--vsix", str(evil), "--extensions-dir", str(tmp / "e2"), "--profiles-dir", str(profiles)],
                        capture_output=True, text=True, encoding="utf-8")
    check("zip-slip archive rejected", r4.returncode != 0 and not (tmp / "pwned.txt").exists() and not (tmp.parent / "pwned.txt").exists(), r4.stdout + r4.stderr)
    # dry-run 不写任何东西
    before = (ext_root / "extensions.json").read_text(encoding="utf-8")
    run(["--dry-run"])
    check("dry-run does not modify files", (ext_root / "extensions.json").read_text(encoding="utf-8") == before)
finally:
    shutil.rmtree(tmp, ignore_errors=True)

print(f"\n{P} passed, {F} failed")
sys.exit(1 if F else 0)
