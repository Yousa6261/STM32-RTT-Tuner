# -*- coding: utf-8 -*-
"""
STM32 RTT Tuner & Keil Replacement Companion — 单包自包含 .vsix 打包器 (package_vsix.py)
零第三方依赖 (纯 Python 标准库 zipfile):
  1. 按【目录】把后端同步到 vscode-extension/backend/ (不再手写文件清单, 避免漏文件)
  2. 构建完成后做完整性校验: index.html 引用的脚本/样式、rtt_bridge 的 import、固件源码是否齐全, 缺任何一个直接失败
  3. 生成 dist/stm32-rtt-tuner-companion-<version>.vsix
  4. 生成 dist/install_extension.py + 双击安装的 .bat (自动注册到默认环境和全部 VS Code Profile)
"""
from __future__ import annotations

import json
import re
import shutil
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXT_DIR = ROOT / "vscode-extension"
BACKEND_DIR = EXT_DIR / "backend"
DIST_DIR = ROOT / "dist"

# (源目录, 是否递归) —— 整个目录复制, 只排除缓存与测试
BACKEND_TREES = [
    ("host/server", True),
    ("host/web", True),
    ("firmware/rtt_core", True),
]
# scripts/ 只带运行时需要的 (其余为开发/发布脚本)
BACKEND_SCRIPTS = [
    "rtt_attach.py",
    "stm32_toolkit.py",
    "adc_calibrate.py",
    "sync_to_project.py",
    "openocd_rtt.py",
]
EXCLUDE_DIR_NAMES = {"__pycache__", ".pytest_cache", "node_modules", ".git"}
EXCLUDE_FILE_RE = re.compile(r"(\.pyc$|^test_.*\.py$|\.bak$|\.log$|\.tmp$)", re.I)

# 校验用: 后端必须存在的关键文件
REQUIRED_BACKEND = [
    "host/server/rtt_bridge.py",
    "host/server/capture_proto.py",
    "host/server/mock_capture.py",
    "host/web/index.html",
    "host/web/chips.json",
    "scripts/rtt_attach.py",
    "scripts/stm32_toolkit.py",
    "scripts/sync_to_project.py",
    "firmware/rtt_core/rtt_param_parser.c",
    "firmware/rtt_core/rtt_param_parser.h",
    "firmware/rtt_core/rtt_waveform.c",
    "firmware/rtt_core/rtt_capture.c",
]


def _copy_file(src: Path, rel: str) -> int:
    dst = BACKEND_DIR / rel
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)
    return 1


def sync_embedded_backend() -> int:
    """把后端复制到 vscode-extension/backend/。运行中的网关可能占用该目录 (Windows 无法删除), 所以逐文件覆盖。"""
    shutil.rmtree(BACKEND_DIR, ignore_errors=True)
    count = 0
    for rel_dir, recursive in BACKEND_TREES:
        base = ROOT / rel_dir
        if not base.is_dir():
            continue
        it = base.rglob("*") if recursive else base.glob("*")
        for p in it:
            if not p.is_file():
                continue
            if any(part in EXCLUDE_DIR_NAMES for part in p.relative_to(base).parts[:-1]):
                continue
            if EXCLUDE_FILE_RE.search(p.name):
                continue
            count += _copy_file(p, p.relative_to(ROOT).as_posix())
    for name in BACKEND_SCRIPTS:
        src = ROOT / "scripts" / name
        if src.is_file():
            count += _copy_file(src, f"scripts/{name}")
    return count


def verify_backend() -> list[str]:
    """返回问题列表 (空 = 通过)。"""
    problems: list[str] = []
    for rel in REQUIRED_BACKEND:
        if not (BACKEND_DIR / rel).is_file():
            problems.append(f"缺少必需文件: backend/{rel}")
    index = BACKEND_DIR / "host" / "web" / "index.html"
    if index.is_file():
        html = index.read_text(encoding="utf-8", errors="ignore")
        for m in re.finditer(r"""<(?:script|link)[^>]+(?:src|href)\s*=\s*["']([^"']+)["']""", html, re.I):
            ref = m.group(1).split("?", 1)[0].split("#", 1)[0]
            if re.match(r"^(https?:)?//|^data:", ref, re.I):
                continue      # 外链 (字体等) 无需打包
            if not (index.parent / ref).is_file():
                problems.append(f"index.html 引用了 {ref}, 但 backend/host/web/ 中不存在")
    bridge = BACKEND_DIR / "host" / "server" / "rtt_bridge.py"
    if bridge.is_file():
        src = bridge.read_text(encoding="utf-8", errors="ignore")
        for mod in re.findall(r"^\s*from\s+(\w+)\s+import|^\s*import\s+(\w+)", src, re.M):
            name = mod[0] or mod[1]
            if name in ("capture_proto", "mock_capture", "rtt_attach", "rtt_vofa_bridge"):
                cand = [BACKEND_DIR / "host" / "server" / f"{name}.py", BACKEND_DIR / "scripts" / f"{name}.py"]
                if not any(c.is_file() for c in cand):
                    problems.append(f"rtt_bridge.py 导入了 {name}, 但打包目录中找不到 {name}.py")
    # 商店上架合规与隐私路径防泄漏检查
    if not (EXT_DIR / "media" / "icon.png").is_file():
        problems.append("缺少商店主图标: vscode-extension/media/icon.png")
    if not (EXT_DIR / "LICENSE").is_file():
        problems.append("缺少开源协议文件: vscode-extension/LICENSE")
    for chk_rel in ("extension.js", "c_helper.js", "README.md"):
        p = EXT_DIR / chk_rel
        if p.is_file():
            txt = p.read_text(encoding="utf-8", errors="ignore")
            for leak in ("F:\\.gemini", "F:\\\\.gemini", "F:\\miniconda3", "F:\\\\miniconda3", "F:\\qwe"):
                if leak in txt:
                    problems.append(f"{chk_rel} 中残留本机硬编码路径: {leak}")
    return problems


def make_content_types_xml() -> str:
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n'
        '  <Default Extension="json" ContentType="application/json"/>\n'
        '  <Default Extension="vsixmanifest" ContentType="text/xml"/>\n'
        '  <Default Extension="js" ContentType="application/javascript"/>\n'
        '  <Default Extension="py" ContentType="text/plain"/>\n'
        '  <Default Extension="c" ContentType="text/plain"/>\n'
        '  <Default Extension="h" ContentType="text/plain"/>\n'
        '  <Default Extension="md" ContentType="text/markdown"/>\n'
        '  <Default Extension="html" ContentType="text/html"/>\n'
        '  <Default Extension="css" ContentType="text/css"/>\n'
        '  <Default Extension="svg" ContentType="image/svg+xml"/>\n'
        '  <Default Extension="png" ContentType="image/png"/>\n'
        '  <Default Extension="txt" ContentType="text/plain"/>\n'
        '  <Override PartName="/extension/LICENSE" ContentType="text/plain"/>\n'
        '</Types>\n'
    )


def _xml_escape(s: str) -> str:
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def make_vsix_manifest(pkg: dict) -> str:
    publisher = pkg.get("publisher", "yousa6261")
    name = pkg.get("name", "stm32-rtt-tuner-companion")
    version = pkg.get("version", "1.2.0")
    display_name = _xml_escape(pkg.get("displayName", name))
    desc = _xml_escape(pkg.get("description", ""))
    icon_asset = ""
    if (EXT_DIR / "media" / "icon.png").is_file():
        icon_asset = '\n    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/media/icon.png" Addressable="true" />'
    lic_asset = ""
    if (EXT_DIR / "LICENSE").is_file():
        lic_asset = '\n    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true" />'
    return f"""<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="zh-CN" Id="{name}" Version="{version}" Publisher="{publisher}" />
    <DisplayName>{display_name}</DisplayName>
    <Description xml:space="preserve">{desc}</Description>
    <Tags>stm32,rtt,segger,freertos,robomaster,robotics,lqr,keil,cmake,openocd,oscilloscope</Tags>
    <Categories>Other,Debuggers</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="{_xml_escape(str(pkg.get('engines', {}).get('vscode', '^1.75.0')))}" />
      <Property Id="Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown" Value="true" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />{lic_asset}{icon_asset}
  </Assets>
</PackageManifest>
"""


INSTALLER_PY = r'''# -*- coding: utf-8 -*-
"""STM32 RTT Tuner 扩展安装器: 解压 .vsix 并注册到 VS Code 默认环境以及全部自定义 Profile。
用法: python install_extension.py [--vsix 路径] [--extensions-dir 目录] [--profiles-dir 目录] [--dry-run]
只使用 Python 标准库。修改任何 extensions.json 之前会先备份为 extensions.json.rtt-bak (只备份一次)。"""
import argparse
import json
import os
import shutil
import sys
import tempfile
import time
import zipfile
from pathlib import Path


def is_link(p: Path) -> bool:
    try:
        if p.is_symlink():
            return True
        return bool(getattr(os.path, "isjunction", lambda _p: False)(str(p)))
    except OSError:
        return False


def safe_extract(z: zipfile.ZipFile, dest: Path) -> int:
    dest_res = dest.resolve()
    n = 0
    for m in z.namelist():
        if not m.startswith("extension/") or m.endswith("/"):
            continue
        rel = m[len("extension/"):]
        target = (dest / rel).resolve()
        if dest_res not in target.parents and target != dest_res:
            raise RuntimeError(f"安装包含非法路径, 已中止: {m}")
        target.parent.mkdir(parents=True, exist_ok=True)
        with z.open(m) as src, open(target, "wb") as out:
            shutil.copyfileobj(src, out)
        n += 1
    return n


def register(manifest: Path, ext_id: str, entry: dict, dry: bool) -> str:
    try:
        data = json.loads(manifest.read_text(encoding="utf-8"))
        if not isinstance(data, list):
            return f"跳过 (格式不是数组): {manifest}"
    except (OSError, ValueError) as e:
        return f"跳过 (无法读取 {manifest}: {e})"
    kept = [x for x in data if isinstance(x, dict) and x.get("identifier", {}).get("id") != ext_id]
    kept.append(entry)
    if dry:
        return f"[dry-run] 将写入 {manifest}"
    bak = manifest.with_name(manifest.name + ".rtt-bak")
    if not bak.exists():
        shutil.copy2(manifest, bak)
    fd, tmp = tempfile.mkstemp(dir=str(manifest.parent), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(kept, f, ensure_ascii=False)
        os.replace(tmp, manifest)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return f"已注册: {manifest}"


def main() -> int:
    ap = argparse.ArgumentParser()
    here = Path(__file__).resolve().parent
    ap.add_argument("--vsix")
    ap.add_argument("--extensions-dir")
    ap.add_argument("--profiles-dir")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()

    vsix = Path(a.vsix) if a.vsix else next(iter(sorted(here.glob("*.vsix"), reverse=True)), None)
    if not vsix or not vsix.is_file():
        print("[错误] 找不到 .vsix 安装包 (应与本脚本放在同一目录)")
        return 1
    with zipfile.ZipFile(vsix) as z:
        pkg = json.loads(z.read("extension/package.json").decode("utf-8"))
        ext_id = f"{pkg['publisher']}.{pkg['name']}"
        version = pkg["version"]
        folder = f"{ext_id}-{version}"

        home = Path(os.environ.get("USERPROFILE") or Path.home())
        ext_root = Path(a.extensions_dir) if a.extensions_dir else home / ".vscode" / "extensions"
        profiles = Path(a.profiles_dir) if a.profiles_dir else Path(os.environ.get("APPDATA", "")) / "Code" / "User" / "profiles"
        ext_dir = ext_root / folder

        if not a.dry_run:
            ext_root.mkdir(parents=True, exist_ok=True)
            if is_link(ext_dir):
                print(f"[提示] {ext_dir} 是链接/开发目录, 保持原样不覆盖 (只做注册)")
            else:
                if ext_dir.exists():
                    shutil.rmtree(ext_dir)
                n = safe_extract(z, ext_dir)
                print(f"[成功] 已解压 {n} 个文件到 {ext_dir}")

    posix = str(ext_dir).replace("\\", "/")
    entry = {
        "identifier": {"id": ext_id},
        "version": version,
        "location": {"$mid": 1, "fsPath": str(ext_dir), "_sep": 1,
                     "external": "file:///" + posix.replace(":", "%3A"),
                     "path": "/" + posix, "scheme": "file"},
        "relativeLocation": folder,
        "metadata": {"installedTimestamp": int(time.time() * 1000), "pinned": False, "source": "vsix"},
    }
    targets = [ext_root / "extensions.json"]
    if profiles.is_dir():
        targets += sorted(profiles.glob("*/extensions.json"))
    ok = 0
    for t in targets:
        if not t.exists():
            if t.parent == ext_root and not a.dry_run:
                t.write_text("[]", encoding="utf-8")
            else:
                continue
        msg = register(t, ext_id, entry, a.dry_run)
        print("  ", msg)
        ok += msg.startswith("已注册") or msg.startswith("[dry-run]")
    if ok == 0:
        print("[错误] 没有任何 extensions.json 被更新。请先运行一次 VS Code 再重试")
        return 1
    print(f"[成功] 已注册到 {ok} 个环境 (默认 + 自定义 Profile)。请在 VS Code 中执行 Developer: Reload Window")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:  # noqa: BLE001
        print(f"[错误] {e}")
        sys.exit(1)
'''


def installer_bat() -> str:
    # 100% pure ASCII so Windows CP936 cmd.exe never misparses UTF-8 lines;
    # automatically prefers bundled runtime\python\python.exe (inside Portable zip) before system python!
    return (
        "@echo off\r\n"
        "title STM32 RTT Tuner - VS Code Extension Installer\r\n"
        "set PYTHONUTF8=1\r\n"
        "set PYTHONIOENCODING=utf-8\r\n"
        "if exist \"%~dp0runtime\\python\\python.exe\" (\r\n"
        "    \"%~dp0runtime\\python\\python.exe\" \"%~dp0install_extension.py\" %*\r\n"
        "    goto check_rc\r\n"
        ")\r\n"
        "if exist \"%~dp0..\\runtime\\python\\python.exe\" (\r\n"
        "    \"%~dp0..\\runtime\\python\\python.exe\" \"%~dp0install_extension.py\" %*\r\n"
        "    goto check_rc\r\n"
        ")\r\n"
        "where python >nul 2>nul\r\n"
        "if errorlevel 1 goto nopy\r\n"
        "python \"%~dp0install_extension.py\" %*\r\n"
        ":check_rc\r\n"
        "if errorlevel 1 goto fail\r\n"
        "echo.\r\n"
        "echo [OK] Done! Please reload VS Code (Ctrl+Shift+P -> Developer: Reload Window).\r\n"
        "pause\r\n"
        "exit /b 0\r\n"
        ":nopy\r\n"
        "echo [ERROR] Python 3 not found. Install Python 3.8+ (Add to PATH) or use the Portable zip.\r\n"
        "pause\r\n"
        "exit /b 1\r\n"
        ":fail\r\n"
        "echo.\r\n"
        "echo [FAILED] Extension installation failed. Check the messages above.\r\n"
        "pause\r\n"
        "exit /b 1\r\n"
    )


def build_vsix() -> Path:
    n_synced = sync_embedded_backend()
    problems = verify_backend()
    if problems:
        print("[FAIL] 后端完整性校验未通过, 已中止打包:")
        for p in problems:
            print("   -", p)
        sys.exit(2)

    pkg = json.loads((EXT_DIR / "package.json").read_text(encoding="utf-8"))
    name, version = pkg["name"], pkg["version"]
    DIST_DIR.mkdir(parents=True, exist_ok=True)
    vsix_path = DIST_DIR / f"{name}-{version}.vsix"

    with zipfile.ZipFile(vsix_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        zf.writestr("[Content_Types].xml", make_content_types_xml())
        zf.writestr("extension.vsixmanifest", make_vsix_manifest(pkg))
        for path in sorted(EXT_DIR.rglob("*")):
            if path.is_dir() or "__pycache__" in path.parts or path.suffix == ".pyc":
                continue
            zf.write(path, f"extension/{path.relative_to(EXT_DIR).as_posix()}")

    # 清理旧版本的安装脚本, 生成新的
    for old in DIST_DIR.glob("*.bat"):
        old.unlink()
    (DIST_DIR / "install_extension.py").write_text(INSTALLER_PY, encoding="utf-8")
    (DIST_DIR / "install.bat").write_bytes(installer_bat().encode("utf-8"))

    print(f"[OK] Built self-contained VSIX: {vsix_path} ({vsix_path.stat().st_size / 1024.0:.1f} KB, {n_synced} backend files)")
    print(f"[OK] Installer: {DIST_DIR / 'install.bat'}  (+ install_extension.py)")
    return vsix_path


if __name__ == "__main__":
    build_vsix()
