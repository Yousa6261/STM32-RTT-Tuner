#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Build a standalone, zero-install portable release package:
  dist/RTTproject_v3.0_Portable/
  dist/RTTproject_v3.0_Portable.zip

Contents:
  - RTT_Tuner.exe               (Native Windows launcher -> starts Web Tuner & Analyzer)
  - RTT_Tuner_LAN_Share.exe     (Native Windows launcher -> LAN sharing mode --lan)
  - 1_启动网页调参台(含仿真模式).bat
  - 2_一键启动全套(独立OpenOCD+网页).bat
  - 3_局域网共享模式(允许他人访问).bat
  - 使用说明_必看.txt
  - runtime/python/             (Official Python 3.12.8 Embeddable runtime, signed)
  - runtime/openocd/            (xPack OpenOCD 0.12.0 bin + STM32 scripts)
  - host/                       (Gateway server + Web UI)
  - firmware/                   (rtt_core C/H library + examples for F4/F103/G474/H7)
  - scripts/                    (openocd_rtt.py, sync_to_project.py, run_openocd.bat)
  - docs/                       (Protocol spec, architecture, troubleshooting, changelog)
"""
import os
import shutil
import subprocess
import sys
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "dist"
PKG_NAME = "RTTproject_v3.0_Portable"
PKG_DIR = DIST / PKG_NAME
CACHE_DIR = DIST / "_cache"

PY_EMBED_URL = "https://www.python.org/ftp/python/3.12.8/python-3.12.8-embed-amd64.zip"
PY_EMBED_ZIP = CACHE_DIR / "python-3.12.8-embed-amd64.zip"


def step(msg: str):
    print(f"[build_release] {msg}", flush=True)


def prepare_python_embed(dest: Path):
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    if not PY_EMBED_ZIP.exists() or PY_EMBED_ZIP.stat().st_size < 5_000_000:
        step(f"Downloading official Python embeddable runtime from {PY_EMBED_URL} ...")
        urllib.request.urlretrieve(PY_EMBED_URL, PY_EMBED_ZIP)
    dest.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(PY_EMBED_ZIP, "r") as zf:
        zf.extractall(dest)
    # Enable local imports and site-packages in python312._pth
    pth_files = list(dest.glob("python*._pth"))
    for pth in pth_files:
        txt = pth.read_text(encoding="utf-8")
        txt = txt.replace("#import site", "import site")
        if "../../host/server" not in txt:
            txt += "\n../../host/server\n../../scripts\n"
        pth.write_text(txt, encoding="utf-8")


def prepare_openocd(dest: Path):
    ocd_exe = shutil.which("openocd")
    if not ocd_exe:
        step("WARNING: openocd not found in PATH; skipping bundled OpenOCD.")
        return
    ocd_root = Path(ocd_exe).resolve().parents[1]
    step(f"Bundling OpenOCD from {ocd_root} ...")
    shutil.copytree(ocd_root / "bin", dest / "bin", dirs_exist_ok=True)
    # Copy interface, target, and mem_helper scripts needed for STM32 / CMSIS-DAP / ST-Link / J-Link
    src_scripts = ocd_root / "openocd" / "scripts"
    dst_scripts = dest / "openocd" / "scripts"
    for sub in ("interface", "target", "cpu", "chip", "board"):
        if (src_scripts / sub).exists():
            shutil.copytree(src_scripts / sub, dst_scripts / sub, dirs_exist_ok=True)
    for f in src_scripts.glob("*.tcl"):
        shutil.copy2(f, dst_scripts / f.name)
    for lic in ocd_root.glob("distro-info/licenses/*"):
        lic_dst = dest / "licenses"
        lic_dst.mkdir(parents=True, exist_ok=True)
        if lic.is_file():
            shutil.copy2(lic, lic_dst / lic.name)


def compile_launchers(pkg_dir: Path):
    gcc = shutil.which("gcc")
    stub = ROOT / "scripts" / "launcher_stub.c"
    if not gcc or not stub.exists():
        step("WARNING: gcc not found; skipping .exe launcher compilation (.bat files still created).")
        return
    step("Compiling native Windows Unicode launchers (RTT_Tuner.exe, RTT_All_In_One.exe, RTT_Tuner_LAN_Share.exe) ...")
    subprocess.run([gcc, "-O2", "-s", str(stub), "-o", str(pkg_dir / "RTT_Tuner.exe")], check=True)
    subprocess.run([gcc, "-O2", "-s", '-DEXTRA_ARGS_W=L"--openocd"', str(stub),
                    "-o", str(pkg_dir / "RTT_All_In_One.exe")], check=True)
    subprocess.run([gcc, "-O2", "-s", '-DEXTRA_ARGS_W=L"--lan"', str(stub),
                    "-o", str(pkg_dir / "RTT_Tuner_LAN_Share.exe")], check=True)


def write_batch_and_readme(pkg_dir: Path):
    # 注意: Windows 11 中文版 cmd.exe 默认以 GBK (CP936) 按字节偏移逐行解析 .bat 文件；
    # 若在 .bat 内直接写 UTF-8 中文或文件名含括号 ()，会导致 cmd.exe 语法解析错位或闪退！
    # 因此所有 .bat 内容一律使用 100% 纯 ASCII，中文提示统一由 Python (run.py) 输出。
    bat1 = (
        "@echo off\r\n"
        "title STM32 RTT v3.0 Web Param Tuner and Analyzer\r\n"
        "cd /d \"%~dp0\"\r\n"
        "set PYTHONUTF8=1\r\n"
        "set PYTHONIOENCODING=utf-8\r\n"
        "set \"PATH=%~dp0runtime\\openocd\\bin;%PATH%\"\r\n"
        "if exist \"%~dp0runtime\\python\\python.exe\" (\r\n"
        "    \"%~dp0runtime\\python\\python.exe\" \"%~dp0host\\server\\run.py\" %*\r\n"
        ") else (\r\n"
        "    python \"%~dp0host\\server\\run.py\" %*\r\n"
        ")\r\n"
        "if errorlevel 1 pause\r\n"
    )
    (pkg_dir / "1_启动网页调参台.bat").write_bytes(bat1.encode("ascii"))
    (pkg_dir / "start_web.bat").write_bytes(bat1.encode("ascii"))

    bat2 = (
        "@echo off\r\n"
        "title STM32 RTT v3.0 All-In-One Launcher\r\n"
        "cd /d \"%~dp0\"\r\n"
        "set PYTHONUTF8=1\r\n"
        "set PYTHONIOENCODING=utf-8\r\n"
        "set \"PATH=%~dp0runtime\\openocd\\bin;%PATH%\"\r\n"
        "set CHIP_ID=h723\r\n"
        "if not \"%~1\"==\"\" set CHIP_ID=%~1\r\n"
        "if exist \"%~dp0runtime\\python\\python.exe\" (\r\n"
        "    \"%~dp0runtime\\python\\python.exe\" \"%~dp0host\\server\\run.py\" --openocd --chip %CHIP_ID%\r\n"
        ") else (\r\n"
        "    python \"%~dp0host\\server\\run.py\" --openocd --chip %CHIP_ID%\r\n"
        ")\r\n"
        "if errorlevel 1 pause\r\n"
    )
    (pkg_dir / "2_一键启动全套.bat").write_bytes(bat2.encode("ascii"))
    (pkg_dir / "start_all.bat").write_bytes(bat2.encode("ascii"))

    bat3 = (
        "@echo off\r\n"
        "title STM32 RTT v3.0 LAN Share Mode\r\n"
        "cd /d \"%~dp0\"\r\n"
        "set PYTHONUTF8=1\r\n"
        "set PYTHONIOENCODING=utf-8\r\n"
        "set \"PATH=%~dp0runtime\\openocd\\bin;%PATH%\"\r\n"
        "if exist \"%~dp0runtime\\python\\python.exe\" (\r\n"
        "    \"%~dp0runtime\\python\\python.exe\" \"%~dp0host\\server\\run.py\" --lan\r\n"
        ") else (\r\n"
        "    python \"%~dp0host\\server\\run.py\" --lan\r\n"
        ")\r\n"
        "if errorlevel 1 pause\r\n"
    )
    (pkg_dir / "3_局域网共享模式.bat").write_bytes(bat3.encode("ascii"))

    bat4 = (
        "@echo off\r\n"
        "title STM32 RTT Tuner - One-Click VS Code Extension Installer\r\n"
        "cd /d \"%~dp0\"\r\n"
        "set PYTHONUTF8=1\r\n"
        "set PYTHONIOENCODING=utf-8\r\n"
        "if exist \"%~dp0runtime\\python\\python.exe\" (\r\n"
        "    \"%~dp0runtime\\python\\python.exe\" \"%~dp0vscode_plugin\\install_extension.py\" %*\r\n"
        ") else (\r\n"
        "    python \"%~dp0vscode_plugin\\install_extension.py\" %*\r\n"
        ")\r\n"
        "pause\r\n"
    )
    (pkg_dir / "4_install_vscode_plugin.bat").write_bytes(bat4.encode("ascii"))

    guide = """========================================================================
  STM32 RTT Tuner v1.2.0 实时调参与示波工具链 (免安装绿色便携版)
========================================================================

本压缩包已内置官方 Python 3.12 运行时、OpenOCD 0.12 调试服务与最新 VS Code 插件，
【无需安装 Python 或配置环境变量】，解压到任意目录即可直接运行！

- VS Code 同学：双击 【4_install_vscode_plugin.bat】 即可自动装好 VS Code 伴侣插件，
  重启 VS Code 后支持一键接入 (自动适配 FreeRTOS / C++)、右键变量自动加入示波器、Alt+B 热烧录与 HardFault 诊断！
- Keil / CLion / STM32CubeIDE 同学：直接双击 【RTT_Tuner.exe】 即可打开独立网页调参示波台！
- 机器人电控 3 分钟实战文档请见包内 `docs/ROBOTICS_QUICKSTART.md`（覆盖 DJI C/A板、达妙 H723、FreeRTOS 与无线 DAP-Link）。

------------------------------------------------------------------------
一、 30 秒免硬件快速体验（推荐先试这个！）
------------------------------------------------------------------------
1. 双击运行目录中的 【RTT_Tuner.exe】 或 【1_启动网页调参台.bat】。
2. 浏览器会自动弹出 http://127.0.0.1:8765 。
3. 在页面顶部连接栏：
   - 左上角连接方式选择：【🎮 仿真模拟模式 (Mock)】
   - 点击右侧蓝色按钮：【⚡ 连接目标】
4. 连接成功后即可体验全部功能：
   - 【界面主题】：右上角 ☀️ / 🌙 按钮一键切换浅色（白色）/ 深色界面，选择会自动记住；
   - 【滑动条下发方式】：PID 卡片右上角可选【拖动即发】或【松手发送】（推荐轮腿/全向轮调参选松手发送，防跳变）；
   - 【动态参数分组 & 一键恢复初始】：同前缀参数（如轮腿 `lqr_k[0..11]`、底盘 `chassis.kp/ki/kd`）自动折叠分组，失稳时点【↺ 恢复初始】秒级还原；
   - 【中部 Ch1 连续波形】：支持 60 秒历史、双光标测频、叠加/分图布局、改参时间轴打标与 VOFA+ (`127.0.0.1:1347`) 同屏显示；
   - 【底部 Ch2 触发采集与分析】：支持阶跃响应指标计算 (σ%、tr、ts、ζ、ωn)、FFT 频谱/THD 与 STFT 时频热力图。

------------------------------------------------------------------------
二、 连接真实 STM32 开发板（支持有线/无线 DAPLink、ST-Link、J-Link）
------------------------------------------------------------------------
1. 双击 【RTT_Tuner.exe】 打开网页；
2. 顶部选择 【自动识别】 / 【DAP-Link】 / 【ST-Link】；
3. 芯片预设选择你的主控（已内置 达妙 H723 / H743 / DJI C板 F407 / A板 F427 / F405 / G474 / F103 / G0 等）；
4. 无线 DAP-Link 建议将 SWD 时钟选为 1MHz，点击 【⚡ 连接目标】 即可（Keil 用户请先关闭 Keil 调试窗口释放 SWD）。

------------------------------------------------------------------------
三、 局域网同伴共享模式
------------------------------------------------------------------------
双击 【RTT_Tuner_LAN_Share.exe】 或 【3_局域网共享模式.bat】，同 Wi-Fi 下的队友手机/电脑浏览器打开控制台打印的局域网地址即可同屏看波形。

------------------------------------------------------------------------
四、 单片机端接入参考
------------------------------------------------------------------------
单片机端全部 C99 源码位于 `firmware/rtt_core/`，FreeRTOS / 电机高频控制范例位于 `firmware/examples/`，
详细机器人电控接入指南见 `docs/ROBOTICS_QUICKSTART.md`。
"""
    (pkg_dir / "使用说明_必看.txt").write_bytes(guide.replace("\n", "\r\n").encode("utf-8"))


def main():
    import json
    if PKG_DIR.exists():
        shutil.rmtree(PKG_DIR)
    PKG_DIR.mkdir(parents=True, exist_ok=True)

    # 0. 确保最新 .vsix 与安装脚本已构建
    pkg_script = ROOT / "scripts" / "package_vsix.py"
    if pkg_script.is_file():
        step("Building latest VS Code .vsix via package_vsix.py ...")
        subprocess.run([sys.executable, str(pkg_script)], cwd=str(ROOT), check=True)

    # 1. Copy project files
    step("Copying host, firmware, scripts, docs, LICENSE, and VS Code plugin ...")
    shutil.copytree(ROOT / "host", PKG_DIR / "host",
                    ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    shutil.copytree(ROOT / "firmware", PKG_DIR / "firmware")
    shutil.copytree(ROOT / "docs", PKG_DIR / "docs")
    (PKG_DIR / "scripts").mkdir(parents=True, exist_ok=True)
    for s in ("openocd_rtt.py", "sync_to_project.py", "rtt_attach.py", "stm32_toolkit.py", "run_openocd.bat"):
        if (ROOT / "scripts" / s).exists():
            shutil.copy2(ROOT / "scripts" / s, PKG_DIR / "scripts" / s)
    shutil.copy2(ROOT / "README.md", PKG_DIR / "README.md")
    if (ROOT / "LICENSE").is_file():
        shutil.copy2(ROOT / "LICENSE", PKG_DIR / "LICENSE")

    # 附带最新 .vsix 与一键安装脚本，供便携包用户零 Python 安装 VS Code 扩展
    ext_pkg = json.loads((ROOT / "vscode-extension" / "package.json").read_text(encoding="utf-8"))
    ext_ver = ext_pkg.get("version", "1.2.0")
    vsix_src = DIST / f"{ext_pkg['name']}-{ext_ver}.vsix"
    vp_dir = PKG_DIR / "vscode_plugin"
    vp_dir.mkdir(parents=True, exist_ok=True)
    if vsix_src.is_file():
        shutil.copy2(vsix_src, vp_dir / vsix_src.name)
    if (DIST / "install_extension.py").is_file():
        shutil.copy2(DIST / "install_extension.py", vp_dir / "install_extension.py")

    # 2. Bundle Python Embeddable + OpenOCD
    prepare_python_embed(PKG_DIR / "runtime" / "python")
    prepare_openocd(PKG_DIR / "runtime" / "openocd")

    # 3. Compile native .exe launchers & write .bat + README
    compile_launchers(PKG_DIR)
    write_batch_and_readme(PKG_DIR)

    # 4. Create ZIP archives (clean release name + legacy compatible copy)
    release_zip = DIST / f"STM32-RTT-Tuner-v{ext_ver}-Windows-Portable.zip"
    compat_zip = DIST / f"{PKG_NAME}.zip"
    for zp in (release_zip, compat_zip):
        if zp.exists():
            zp.unlink()
    step(f"Creating release archive {release_zip} ...")
    with zipfile.ZipFile(release_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        root_arc = f"STM32-RTT-Tuner-v{ext_ver}-Portable"
        for f in sorted(PKG_DIR.rglob("*")):
            if f.is_file():
                zf.write(f, f"{root_arc}/{f.relative_to(PKG_DIR).as_posix()}")
    shutil.copy2(release_zip, compat_zip)

    size_mb = release_zip.stat().st_size / (1024 * 1024)
    step(f"SUCCESS! Portable package created: {release_zip} ({size_mb:.2f} MB)")


if __name__ == "__main__":
    main()
