"""Sync firmware/rtt_core (master copy) into any STM32 project directory.

Usage:
  # Option 1: Specify the exact destination directory for rtt_core files (creates it if --apply is set)
  python scripts/sync_to_project.py --target "<path/to/your_project/Drivers/rtt_core>" --apply

  # Option 2: Specify the STM32 project root (auto-locates existing rtt_param_parser.c / rtt_core / mcu_firmware_template)
  python scripts/sync_to_project.py --project "<path/to/your_stm32_project>" --apply

  # Dry-run (default without --apply): only lists NEW / UPDATE / ONLY-IN-PROJECT files without modifying anything.
"""
import argparse
import hashlib
import os
import re
import shutil
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CORE = ROOT / "firmware" / "rtt_core"


def sha(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def resolve_dst_root(project_arg: str | None, target_arg: str | None) -> tuple[Path, Path]:
    """Return (project_root_for_backup, dst_rtt_dir)."""
    if target_arg:
        dst = Path(target_arg).resolve()
        return dst.parent, dst

    proj_str = project_arg or os.environ.get("RTT_TARGET_PROJECT")
    if not proj_str:
        raise ValueError(
            "请指定目标工程路径，例如:\n"
            "  python scripts/sync_to_project.py --project \"<你的STM32工程根目录>\" --apply\n"
            "  python scripts/sync_to_project.py --target \"<你的STM32工程中存放RTT源码的目录>\" --apply"
        )
    proj = Path(proj_str).resolve()
    if not proj.is_dir():
        raise FileNotFoundError(f"工程目录不存在: {proj}")

    # 1. If proj itself contains rtt_param_parser.c, treat proj as dst_root
    if (proj / "rtt_param_parser.c").is_file():
        return proj.parent, proj

    # 2. Check common subfolder names
    for sub in ("rtt_core", "mcu_firmware_template", "Drivers/RTT", "Drivers/rtt_core", "Core/rtt_core", "User/rtt_core"):
        cand = proj / sub
        if cand.is_dir():
            return proj, cand

    # 3. Search recursively for existing rtt_param_parser.c (ignoring _backup_* folders)
    for hit in proj.rglob("rtt_param_parser.c"):
        if not any(part.startswith("_backup_") for part in hit.parts):
            return proj, hit.parent

    # 4. Default destination inside project root when installing for the first time
    return proj, proj / "rtt_core"


def patch_cmake_lists(proj_root: Path, dst_root: Path) -> list[str]:
    """Automatically inject rtt_core sources, include dirs, and -u _printf_float into CubeMX CMakeLists.txt."""
    cmake_file = proj_root / "CMakeLists.txt"
    if not cmake_file.is_file():
        has_keil = any(proj_root.glob("*.uvprojx")) or any((proj_root / "MDK-ARM").glob("*.uvprojx"))
        has_eide = (proj_root / ".eide" / "eide.yml").is_file()
        if has_keil or has_eide:
            kind = "EIDE" if has_eide else "Keil MDK"
            return [
                f"[{kind} 工程提示] 已同步 rtt_core 源码，请在 {kind} 中添加 5 个源文件 "
                "(SEGGER_RTT.c, SEGGER_RTT_printf.c, rtt_param_parser.c, rtt_waveform.c, rtt_capture.c) "
                "与 2 个头文件路径 (rtt_core, rtt_core/SEGGER_RTT)"
            ]
        return []
    try:
        rel_dir = dst_root.relative_to(proj_root).as_posix()
    except ValueError:
        rel_dir = "rtt_core"

    txt = cmake_file.read_text(encoding="utf-8", errors="replace")
    orig = txt
    notes = []

    req_sources = [
        f"{rel_dir}/SEGGER_RTT/SEGGER_RTT.c",
        f"{rel_dir}/SEGGER_RTT/SEGGER_RTT_printf.c",
        f"{rel_dir}/rtt_param_parser.c",
        f"{rel_dir}/rtt_waveform.c",
        f"{rel_dir}/rtt_capture.c",
    ]
    missing_srcs = [s for s in req_sources if s not in txt]
    if missing_srcs and "target_sources(${CMAKE_PROJECT_NAME} PRIVATE" in txt:
        inject = "\n    ".join([""] + missing_srcs)
        txt = txt.replace(
            "target_sources(${CMAKE_PROJECT_NAME} PRIVATE",
            f"target_sources(${{CMAKE_PROJECT_NAME}} PRIVATE{inject}",
            1,
        )
        notes.append(f"CMakeLists.txt: 已注入 {len(missing_srcs)} 个 rtt_core 源文件")

    req_incs = [rel_dir, f"{rel_dir}/SEGGER_RTT"]
    missing_incs = [inc for inc in req_incs if not re.search(rf"(?m)^\s*{re.escape(inc)}\s*$", txt)]
    if missing_incs and "target_include_directories(${CMAKE_PROJECT_NAME} PRIVATE" in txt:
        inject = "\n    ".join([""] + missing_incs)
        txt = txt.replace(
            "target_include_directories(${CMAKE_PROJECT_NAME} PRIVATE",
            f"target_include_directories(${{CMAKE_PROJECT_NAME}} PRIVATE{inject}",
            1,
        )
        notes.append("CMakeLists.txt: 已注入 rtt_core 头文件目录")

    if "-u _printf_float" not in txt:
        anchor = "target_link_libraries(${CMAKE_PROJECT_NAME}"
        opt_line = "# RTT 调参需要 newlib-nano 浮点格式化支持\ntarget_link_options(${CMAKE_PROJECT_NAME} PRIVATE -u _printf_float)\n\n"
        if anchor in txt:
            txt = txt.replace(anchor, opt_line + anchor, 1)
        else:
            txt += "\n" + opt_line
        notes.append("CMakeLists.txt: 已注入 -u _printf_float 链接选项")

    if txt != orig:
        cmake_file.write_text(txt, encoding="utf-8")
    return notes


def patch_freertos_c(proj_root: Path) -> list[str]:
    """Safely inject RTT_Param_Poll() into CubeMX freertos.c StartDefaultTask instead of dead main.c while(1)."""
    candidates = [
        proj_root / "Core" / "Src" / "freertos.c",
        proj_root / "Core" / "Src" / "freertos.cpp",
        proj_root / "Src" / "freertos.c",
        proj_root / "User" / "freertos.c",
        proj_root / "freertos.c",
    ]
    fr_file = next((p for p in candidates if p.is_file()), None)
    if not fr_file:
        return ["[FreeRTOS 提示] 检测到 FreeRTOS，但未找到 freertos.c，请在你的低优先级任务循环中手动调用 RTT_Param_Poll();"]

    txt = fr_file.read_text(encoding="utf-8", errors="replace")
    orig = txt
    notes = []
    if re.search(r"\bRTT_Param_Poll\s*\(", txt):
        return [f"{fr_file.name}: 已存在 RTT_Param_Poll() 调用"]

    m_task = re.search(r"\bvoid\s+StartDefaultTask\s*\([^)]*\)\s*\{", txt)
    if not m_task:
        return [f"[FreeRTOS 提示] {fr_file.name} 中未找到 StartDefaultTask，请在你自己的机器人任务循环中手动调用 RTT_Param_Poll();"]

    m_loop = re.search(r"(?:for\s*\(\s*;\s*;\s*\)|while\s*\(\s*1\s*\))\s*\{", txt[m_task.end():])
    if not m_loop:
        return [f"[FreeRTOS 提示] {fr_file.name} 的 StartDefaultTask 中未找到循环，请手动添加 RTT_Param_Poll();"]

    ins_pos = m_task.end() + m_loop.end()
    txt = txt[:ins_pos] + "\n    RTT_Param_Poll();" + txt[ins_pos:]

    proto = 'extern "C" void RTT_Param_Poll(void);' if fr_file.suffix.lower() == ".cpp" else "extern void RTT_Param_Poll(void);"
    if not re.search(r"\bvoid\s+RTT_Param_Poll\s*\(\s*void\s*\)\s*;", txt):
        if "/* USER CODE END FunctionPrototypes */" in txt:
            txt = txt.replace("/* USER CODE END FunctionPrototypes */", f"{proto}\n/* USER CODE END FunctionPrototypes */", 1)
        else:
            txt = proto + "\n" + txt

    if txt != orig:
        fr_file.write_text(txt, encoding="utf-8")
        notes.append(f"{fr_file.name}: 已在 StartDefaultTask 任务循环中注入 RTT_Param_Poll() (已避开 main.c 调度器后的死循环)")
    return notes


def patch_main_c(proj_root: Path) -> list[str]:
    """Safely and idempotently inject RTT headers, Init, and Poll into STM32CubeMX main.c (FreeRTOS-aware)."""
    candidates = [
        proj_root / "Core" / "Src" / "main.c",
        proj_root / "Core" / "Src" / "main.cpp",
        proj_root / "Src" / "main.c",
        proj_root / "User" / "main.c",
        proj_root / "main.c",
    ]
    main_file = next((p for p in candidates if p.is_file()), None)
    if not main_file:
        return []

    txt = main_file.read_text(encoding="utf-8", errors="replace")
    orig = txt
    notes = []
    no_cmt = re.sub(r"/\*[\s\S]*?\*/|//[^\n]*", " ", txt)
    is_freertos = bool(
        re.search(r"\b(?:osKernelStart|vTaskStartScheduler)\s*\(", no_cmt)
        or re.search(r'#\s*include\s+["<](?:FreeRTOS|cmsis_os2?|task)\.h[">]', txt)
    )

    req_headers = ["rtt_param_parser.h", "rtt_waveform.h", "rtt_capture.h"]
    missing_hdrs = [h for h in req_headers if not re.search(rf'#\s*include\s+["<]{re.escape(h)}[">]', txt)]
    if missing_hdrs and "/* USER CODE BEGIN Includes */" in txt:
        inc_lines = "\n".join(f'#include "{h}"' for h in missing_hdrs)
        txt = txt.replace(
            "/* USER CODE BEGIN Includes */",
            f"/* USER CODE BEGIN Includes */\n{inc_lines}",
            1,
        )
        notes.append(f"main.c: 已注入头文件 {', '.join(missing_hdrs)}")

    if not re.search(r"\bRTT_Param_Init\s*\(", txt) and "/* USER CODE END 2 */" in txt:
        init_block = "  RTT_Param_Init();\n  RTT_Waveform_Init_Default();\n  /* USER CODE END 2 */"
        txt = txt.replace("  /* USER CODE END 2 */", init_block, 1) if "  /* USER CODE END 2 */" in txt else txt.replace("/* USER CODE END 2 */", init_block, 1)
        notes.append("main.c: 已在 USER CODE BEGIN 2 注入 RTT_Param_Init()")

    if is_freertos:
        notes.extend(patch_freertos_c(proj_root))
    elif not re.search(r"\bRTT_Param_Poll\s*\(", txt) and "/* USER CODE BEGIN 3 */" in txt:
        poll_block = "/* USER CODE BEGIN 3 */\n    RTT_Param_Poll();"
        txt = txt.replace("/* USER CODE BEGIN 3 */", poll_block, 1)
        notes.append("main.c: 已在主循环 USER CODE BEGIN 3 注入 RTT_Param_Poll()")

    if txt != orig:
        main_file.write_text(txt, encoding="utf-8")
    return notes


def main() -> int:
    ap = argparse.ArgumentParser(description="将 firmware/rtt_core 同步或部署到目标 STM32 工程")
    ap.add_argument("--project", default=None, help="目标 STM32 工程根目录 (自动查找或创建 rtt_core 子目录)")
    ap.add_argument("--target", default=None, help="直接指定存放 RTT 源码的目标目录路径")
    ap.add_argument("--apply", action="store_true", help="执行实际写入 (默认仅做差异对比 dry-run，原文件自动备份)")
    ap.add_argument("--patch-cmake", action="store_true", help="若工程含 CMakeLists.txt，自动注入 rtt_core 源文件与 -u _printf_float")
    ap.add_argument("--patch-main", action="store_true", help="若工程含 CubeMX main.c，自动在 USER CODE 块注入 RTT_Param_Init/Poll")
    ap.add_argument("--only", nargs="*", help="仅同步指定相对路径的文件 (例如 rtt_capture.c)")
    a = ap.parse_args()

    try:
        proj_root, dst_root = resolve_dst_root(a.project, a.target)
    except (ValueError, FileNotFoundError) as exc:
        print(exc, file=sys.stderr)
        return 2

    print(f"Source : {CORE}")
    print(f"Target : {dst_root} ({'exists' if dst_root.is_dir() else 'will be created on --apply'})")

    changed, same = [], 0
    for src in sorted(CORE.rglob("*")):
        if not src.is_file():
            continue
        rel = src.relative_to(CORE)
        if a.only and str(rel).replace("\\", "/") not in [o.replace("\\", "/") for o in a.only]:
            continue
        dst = dst_root / rel
        if dst.exists() and sha(dst) == sha(src):
            same += 1
            continue
        changed.append((rel, dst.exists()))

    extra = []
    if dst_root.is_dir():
        extra = [
            p.relative_to(dst_root)
            for p in dst_root.rglob("*")
            if p.is_file() and not (CORE / p.relative_to(dst_root)).exists()
        ]

    for rel, existed in changed:
        print(f"{'UPDATE' if existed else 'NEW   '} {rel}")
    for rel in extra:
        print(f"ONLY-IN-PROJECT {rel}")
    print(f"{same} identical, {len(changed)} to sync, {len(extra)} only in project")

    if a.apply and changed:
        bk = proj_root / f"_backup_{time.strftime('%Y-%m-%d_%H%M%S')}_rtt_core_sync"
        for rel, existed in changed:
            src, dst = CORE / rel, dst_root / rel
            if existed:
                (bk / rel).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(dst, bk / rel)
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
            assert sha(src) == sha(dst)
        print(f"applied; backups in {bk}" if bk.exists() else f"applied to {dst_root} (fresh copy)")
    elif changed and not a.apply:
        print("Dry-run only. Add --apply to write files.")

    if a.apply and a.patch_cmake:
        for note in patch_cmake_lists(proj_root, dst_root):
            print(note)
    if a.apply and a.patch_main:
        for note in patch_main_c(proj_root):
            print(note)
    return 0


if __name__ == "__main__":
    sys.exit(main())
