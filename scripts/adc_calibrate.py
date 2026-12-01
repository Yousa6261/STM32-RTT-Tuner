# -*- coding: utf-8 -*-
"""
ADC 通道标定拟合工具 (adc_calibrate.py) —— 电压 / 电流采样通道的 "ADC 码值 -> 物理量" 线性标定

原理:
  每个通道建立线性模型  y = k * x + b
    x : 固件中的长时间平均 ADC 码值 (如 raw_long[ch], 4096 点平均, 噪声已压到 ~0.1 LSB)
    y : 万用表 / 电子负载 / 电源上读到的真实电压或电流 (参考值)
  采集 >= 2 个 (推荐 5~8 个、覆盖整个量程的) 工况点后, 用最小二乘法求 k、b,
  并给出 R²、残差、最大误差 (%FS), 同时用二次拟合检查是否存在明显非线性 (运放饱和 / 分压不准等)。

数据采集通过 OpenOCD Tcl 的 read_memory 后台读取 RAM (AHB-AP), 不暂停 CPU, 不影响功率环。
可与 EmberProbe / VS Code 调试会话共用同一个 OpenOCD (自动发现 Tcl 端口), 没有时临时拉起一个。

用法:
  # 1) 交互式向导: 逐个工况点输入表上读数, 自动采集 raw_long 全部通道并写入 CSV
  python adc_calibrate.py wizard --elf build/Debug/PCMC_G474.elf --var raw_long \
         --names V_IN,I_BAT,I_L,I_CAP,V_CAP --csv cal_points.csv --target stm32g4x

  # 2) 拟合并生成 C 代码 (可选 --apply 直接在线写入固件的 cal[] 结构体, 立即生效无需重编)
  python adc_calibrate.py fit --csv cal_points.csv --names V_IN,I_BAT,I_L,I_CAP,V_CAP
  python adc_calibrate.py fit --csv cal_points.csv --apply --elf ... --cal-var cal --target stm32g4x

  # 3) 只读一次当前码值 (检查固件是否在更新 raw_long)
  python adc_calibrate.py read --elf ... --var raw_long --count 5 --type float
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import statistics
import struct
import sys
import time
from pathlib import Path
from typing import Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import rtt_attach      # noqa: E402
import stm32_toolkit   # noqa: E402

ADC_FULL_SCALE = 4095.0
RAIL_MARGIN = 40.0          # 距 0 / 4095 不足 40 LSB 的点视为接近饱和, 默认不参与拟合


# ============================================================================
# 1. 采集: 后台读取固件数组 (不暂停 CPU)
# ============================================================================

def _find_symbol(elf: str, name: str) -> Dict:
    for g in stm32_toolkit.list_elf_globals(elf):
        if g["name"] == name or g["raw_symbol"] == name:
            return g
    raise RuntimeError(
        f"ELF 中找不到变量 '{name}'。常见原因: 该变量所在函数从未被调用, 链接器 --gc-sections 把它删掉了 "
        f"(例如 ADC_Sample() 没有在中断/主循环里调用)。请确认它被使用后重新编译烧录")


def _decode(words: List[int], typ: str) -> List[float]:
    out = []
    for w in words:
        if typ == "float":
            out.append(struct.unpack("<f", struct.pack("<I", w & 0xFFFFFFFF))[0])
        elif typ == "int32":
            out.append(float(struct.unpack("<i", struct.pack("<I", w & 0xFFFFFFFF))[0]))
        else:
            out.append(float(w & 0xFFFFFFFF))
    return out


def sample_array(elf: str, var: str, count: int, typ: str = "float", samples: int = 20,
                 interval: float = 0.05, target: str = "stm32g4x") -> Dict:
    """连续读取 samples 次数组 var[0..count-1], 返回每个元素的均值/标准差, 以及 CPU 状态与异常标志。"""
    sym = _find_symbol(elf, var)
    n_avail = sym["size"] // 4
    if count > n_avail:
        raise RuntimeError(
            f"变量 {var} 在 ELF 中只有 {n_avail} 个 4 字节元素 ({sym['size']} 字节), 但需要读取 {count} 个 —— "
            f"通道数与固件数组长度不一致, 继续读取会把相邻变量当成通道数据")
    if count < 1:
        raise RuntimeError("通道数必须 >= 1")
    samples = max(1, int(samples))
    interval = max(0.0, float(interval))
    addr = sym["addr_int"]

    def _op(sock, port, reused):
        rows = []
        for _ in range(samples):
            raw = rtt_attach.tcl(sock, f"read_memory 0x{addr:08x} 32 {count}", 3.0).strip()
            parts = raw.split()
            if len(parts) < count or not all(p.startswith("0x") for p in parts[:count]):
                raise RuntimeError(f"读取 {var} 失败: {raw[:160]}")
            rows.append(_decode([int(p, 16) for p in parts[:count]], typ))
            if interval:
                time.sleep(interval)
        state = rtt_attach.tcl(sock, "catch {[target current] curstate} _s; set _s", 2.0).strip().lower()
        return rows, port, reused, state

    rows, port, reused, state = stm32_toolkit._with_openocd_tcl(_op, target_cfg=target)
    cols = list(zip(*rows))
    nonfinite = any(not math.isfinite(v) for c in cols for v in c)
    stats = []
    for c in cols:
        good = [v for v in c if math.isfinite(v)] or [float("nan")]
        stats.append({
            "mean": statistics.fmean(good),
            "std": statistics.pstdev(good) if len(good) > 1 else 0.0,
            "min": min(good),
            "max": max(good),
        })
    all_zero = (not nonfinite) and all(abs(s["mean"]) < 1e-9 and s["std"] == 0 for s in stats)
    frozen = (not nonfinite) and all(s["std"] == 0 for s in stats) and len(rows) > 3
    return {"var": var, "addr": sym["addr"], "count": count, "stats": stats, "samples": len(rows),
            "tcl_port": port, "reused_openocd": reused, "all_zero": all_zero, "frozen": frozen,
            "nonfinite": nonfinite, "cpu_state": state}


def _sanity_text(res: Dict) -> Optional[str]:
    """返回【必须拒绝本次采样】的原因; 仅提示性的问题见 _soft_warnings。"""
    if res.get("cpu_state") in ("halted", "debug-running"):
        return (f"CPU 当前处于暂停状态 ({res['cpu_state']}): {res['var']} 不再更新, 读到的是停下来那一刻的旧值, "
                f"用它标定会得到错误系数。请让程序全速运行 (取消断点后继续) 再采集")
    if res.get("nonfinite"):
        return f"{res['var']} 中读到 NaN/Inf: 固件数据异常 (除零 / 未初始化), 请先排查固件"
    if res["all_zero"]:
        return (f"{res['var']} 全部为 0 且不变化: 固件没有更新它 (采样函数未被调用 / ADC 未启动)。"
                f"请先确认 ADC_Sample() 被周期调用且 ADC 正在转换")
    return None


def _soft_warnings(res: Dict) -> List[str]:
    out = []
    if res.get("frozen"):
        out.append(f"{res['var']} 在 {res['samples']} 次读取中完全不变。输入非常稳定 (或接地) 时这是正常的; "
                   f"若输入明明在变化, 请确认固件仍在刷新它")
    return out


# ============================================================================
# 2. 拟合: 最小二乘 (一次 / 二次), 纯 Python 实现无需 numpy
# ============================================================================

def linear_fit(xs: List[float], ys: List[float]) -> Tuple[float, float]:
    n = len(xs)
    mx, my = sum(xs) / n, sum(ys) / n
    sxx = sum((x - mx) ** 2 for x in xs)
    if sxx == 0:
        raise ValueError("所有点的 ADC 码值相同, 无法拟合 (请在不同工况下采集)")
    k = sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / sxx
    return k, my - k * mx


def quad_fit(xs: List[float], ys: List[float]) -> Optional[Dict]:
    """y = a*x^2 + k*x + b。x 先中心化并缩放到 [-0.5, 0.5] 再解正规方程 (码值 ~4000 时 x^4 ~ 1e14,
    直接解会严重病态, 容易把噪声误判成非线性)。点数 < 4 返回 None。"""
    if len(xs) < 4:
        return None
    mx = sum(xs) / len(xs)
    sc = (max(xs) - min(xs)) or 1.0
    us = [(x - mx) / sc for x in xs]
    s = [sum(u ** p for u in us) for p in range(5)]
    t = [sum((u ** p) * y for u, y in zip(us, ys)) for p in range(3)]
    A = [[s[4], s[3], s[2], t[2]], [s[3], s[2], s[1], t[1]], [s[2], s[1], s[0], t[0]]]
    for i in range(3):
        piv = max(range(i, 3), key=lambda r: abs(A[r][i]))
        if abs(A[piv][i]) < 1e-12:
            return None
        A[i], A[piv] = A[piv], A[i]
        for r in range(3):
            if r != i:
                f = A[r][i] / A[i][i]
                A[r] = [a - f * b for a, b in zip(A[r], A[i])]
    a2, a1, a0 = A[0][3] / A[0][0], A[1][3] / A[1][1], A[2][3] / A[2][2]
    return {
        "a": a2 / sc ** 2,
        "k": a1 / sc - 2 * a2 * mx / sc ** 2,
        "b": a0 - a1 * mx / sc + a2 * mx ** 2 / sc ** 2,
        "predict": lambda x: a2 * ((x - mx) / sc) ** 2 + a1 * ((x - mx) / sc) + a0,
    }


def fit_channel(points: List[Tuple[float, float]], name: str, keep_rails: bool = False) -> Dict:
    used, dropped = [], []
    for x, y in points:
        if not keep_rails and (x < RAIL_MARGIN or x > ADC_FULL_SCALE - RAIL_MARGIN):
            dropped.append({"raw": x, "ref": y, "why": "接近 ADC 量程边缘 (运放/ADC 饱和区)"})
        else:
            used.append((x, y))
    res: Dict = {"name": name, "n_total": len(points), "n_used": len(used), "dropped": dropped}
    if len(used) < 2:
        res["ok"] = False
        res["error"] = f"有效点只有 {len(used)} 个, 至少需要 2 个 (推荐 5 个以上并覆盖量程两端)"
        return res
    xs, ys = [p[0] for p in used], [p[1] for p in used]
    if not all(math.isfinite(v) for v in xs + ys):
        res["ok"] = False
        res["error"] = "数据中含有 NaN/Inf (固件值异常或表读数输入有误), 请检查 CSV 后重试"
        return res
    if max(xs) - min(xs) < 20:
        res["ok"] = False
        res["error"] = (f"所有有效点的 ADC 码值几乎相同 (跨度 {max(xs) - min(xs):.1f} LSB), 无法确定斜率。"
                        f"请在差别明显的工况下采点 (量程跨度至少几百 LSB)")
        return res
    k, b = linear_fit(xs, ys)
    pred = [k * x + b for x in xs]
    resid = [y - p for y, p in zip(ys, pred)]
    my = sum(ys) / len(ys)
    ss_tot = sum((y - my) ** 2 for y in ys)
    ss_res = sum(r * r for r in resid)
    span = (max(ys) - min(ys)) or 1.0
    fs_phys = abs(k) * ADC_FULL_SCALE          # 整个 ADC 量程对应的物理量跨度
    rmse = math.sqrt(ss_res / len(ys))
    res.update({
        "ok": True,
        "k": k, "b": b,
        "r2": 1.0 - ss_res / ss_tot if ss_tot > 0 else 1.0,
        "rmse": rmse,
        "max_abs_err": max(abs(r) for r in resid),
        "max_err_pct_fs": 100.0 * max(abs(r) for r in resid) / fs_phys if fs_phys else 0.0,
        "lsb_value": abs(k),                   # 1 LSB 对应的物理量 (分辨率)
        "range_covered_pct": 100.0 * (max(xs) - min(xs)) / ADC_FULL_SCALE,
        "zero_code": (-b / k) if k else None,  # 物理量为 0 时对应的码值 (电流通道的零点偏置)
        "points": [{"raw": x, "ref": y, "fit": p, "resid": r} for x, y, p, r in zip(xs, ys, pred, resid)],
    })
    if k == 0 or ss_tot == 0:
        res["ok"] = False
        res["error"] = "参考值全部相同, 斜率为 0, 无法标定 (请在不同的电压/电流下采点)"
        return res
    # 离群点: 留一法 —— 去掉该点后用其余点拟合, 若该点偏离预测超过其余点 RMSE 的 4 倍 (且超过 0.05% FS) 则标记
    # (单个大偏差点会拉高整体 RMSE, 直接用 3σ 判据会漏检)
    if len(used) >= 5:
        outs = []
        for i in range(len(used)):
            rest = used[:i] + used[i + 1:]
            if max(p[0] for p in rest) - min(p[0] for p in rest) < 1e-9:
                continue
            kx, bx = linear_fit([p[0] for p in rest], [p[1] for p in rest])
            r_rest = math.sqrt(sum((y - (kx * x + bx)) ** 2 for x, y in rest) / len(rest))
            err = used[i][1] - (kx * used[i][0] + bx)
            if abs(err) > max(4 * r_rest, 0.0005 * fs_phys):
                outs.append(res["points"][i])
        res["outliers"] = outs
    # 非线性检查 (至少 5 个点才有意义: 4 点时二次曲线几乎总能"拟合"掉噪声)
    q = quad_fit(xs, ys) if len(used) >= 5 else None
    if q:
        qres = [y - q["predict"](x) for x, y in zip(xs, ys)]
        q_max = max(abs(r) for r in qres)
        res["quad"] = {"a": q["a"], "k": q["k"], "b": q["b"], "max_abs_err": q_max}
        res["nonlinear"] = res["max_abs_err"] > 1e-12 and q_max < 0.5 * res["max_abs_err"] and \
            res["max_err_pct_fs"] > 0.2
    # 建议
    tips = []
    if len(used) < 4:
        tips.append("点数偏少, 无法检查非线性与离群点, 建议补到 5 个以上")
    if res["range_covered_pct"] < 50:
        tips.append(f"标定点只覆盖了量程的 {res['range_covered_pct']:.0f}%, 外推区域误差不可控, 请补充量程两端的点")
    if res.get("nonlinear"):
        tips.append("二次拟合误差明显更小: 存在非线性 (常见于运放接近轨、分压/采样电阻温漂), "
                    "建议排除饱和区或改用分段线性")
    if res.get("outliers"):
        tips.append(f"{len(res['outliers'])} 个点残差 > 3σ, 可能读表时工况还没稳定, 建议重测")
    res["tips"] = tips
    return res


# ============================================================================
# 3. CSV 读写 / 报告 / C 代码 / 在线写入
# ============================================================================

CSV_FIELDS = ["time", "point", "channel", "name", "ref", "raw_mean", "raw_std", "samples"]


def append_rows(csv_path: str, rows: List[Dict]):
    new = not Path(csv_path).exists()
    with open(csv_path, "a", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=CSV_FIELDS)
        if new:
            w.writeheader()
        for r in rows:
            w.writerow(r)


def load_points(csv_path: str) -> Dict[int, List[Tuple[float, float]]]:
    pts: Dict[int, List[Tuple[float, float]]] = {}
    with open(csv_path, newline="", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            try:
                pts.setdefault(int(r["channel"]), []).append((float(r["raw_mean"]), float(r["ref"])))
            except (KeyError, ValueError):
                continue
    return pts


def format_report(results: List[Dict]) -> str:
    out = []
    for r in results:
        out.append("=" * 72)
        if not r.get("ok"):
            out.append(f"[{r['name']}]  ❌ {r.get('error')}")
            continue
        out.append(f"[{r['name']}]  y = {r['k']:.7g} * raw + {r['b']:.7g}     "
                   f"(R²={r['r2']:.6f}, {r['n_used']}/{r['n_total']} 点)")
        zero_txt = f"   零点码值 {r['zero_code']:.1f}" if r.get("zero_code") is not None else ""
        out.append(f"   最大误差 {r['max_abs_err']:.4g}  ({r['max_err_pct_fs']:.3f}% FS)   RMSE {r['rmse']:.4g}   "
                   f"分辨率 {r['lsb_value']:.4g}/LSB{zero_txt}")
        out.append(f"   {'raw':>10} {'参考值':>10} {'拟合值':>10} {'残差':>10}")
        for p in r["points"]:
            out.append(f"   {p['raw']:>10.2f} {p['ref']:>10.4f} {p['fit']:>10.4f} {p['resid']:>+10.4f}")
        for d in r["dropped"]:
            out.append(f"   (已排除 raw={d['raw']:.1f}, ref={d['ref']}: {d['why']})")
        for t in r["tips"]:
            out.append(f"   ⚠️ {t}")
    return "\n".join(out)


def _cfloat(v: float) -> str:
    """合法的 C float 字面量: 29 -> 29.0f, 0.00779 -> 0.00779f, 1e-05 -> 1e-05f"""
    s = f"{v:.8g}"
    if not any(c in s for c in ".eEn"):
        s += ".0"
    return s + "f"


def c_initializer(results: List[Dict], var: str = "cal", type_name: str = "Cal_t") -> str:
    lines = [f"static {type_name} {var}[{len(results)}] = {{"]
    for r in results:
        if r.get("ok"):
            lines.append(f"  {{ {_cfloat(r['k'])}, {_cfloat(r['b'])} }},   /* {r['name']}: R²={r['r2']:.5f}, "
                         f"max err {r['max_abs_err']:.3g} ({r['max_err_pct_fs']:.2f}%FS) */")
        else:
            # 绝不能输出 {0,0}: 直接粘贴会让该通道读数恒为 0 (电流/电压保护可能因此失效)。
            # 用 #error 强制用户把原来的系数填回去, 否则编译不通过。
            lines.append(f"  /* {r['name']}: 未标定 ({r.get('error')}) —— 请把下面两行换成该通道原来的系数 */")
            lines.append(f"#error \"{var}[{results.index(r)}] ({r['name']}) 未标定: 保留原系数后删除本行\"")
            lines.append("  { 0.0f, 0.0f },")
    lines.append("};")
    return "\n".join(lines)


def apply_live(elf: str, cal_var: str, results: List[Dict], target: str, force: bool = False) -> List[str]:
    """把拟合结果直接写入固件 RAM 中的 cal[ch].k / .b (struct {float k, b;}, 8 字节步长), 立即生效。
    安全检查 (除非 force): 有效点 >= 3、R² >= 0.999、无离群点、斜率符号不反、斜率相对当前值变化 <= 25%、
    当前值是合法有限浮点 (用来确认 cal 的内存布局确实是 {float k, b})。拟合出错的系数不会进入控制环。"""
    sym = _find_symbol(elf, cal_var)
    base = sym["addr_int"]
    n = sym["size"] // 8
    if sym["size"] % 8 != 0:
        raise RuntimeError(f"{cal_var} 的大小 {sym['size']} 字节不是 8 的整数倍, 不是 {{float k, b}} 结构数组, 已拒绝写入")
    if len(results) > n:
        raise RuntimeError(f"标定通道数 {len(results)} 超过固件 {cal_var}[] 的长度 {n}, 已拒绝写入")
    log: List[str] = []

    def _f(word: int) -> float:
        return struct.unpack("<f", struct.pack("<I", word & 0xFFFFFFFF))[0]

    def _op(sock, port, reused):
        state = rtt_attach.tcl(sock, "catch {[target current] curstate} _s; set _s", 2.0).strip().lower()
        if state in ("halted", "debug-running"):
            log.append(f"提示: CPU 当前暂停 ({state}), 写入的系数在程序继续运行后才会参与计算")
        for ch, r in enumerate(results):
            tag = f"{cal_var}[{ch}] ({r['name']})"
            if not r.get("ok"):
                log.append(f"{tag}: 跳过 (未标定: {r.get('error')})")
                continue
            addr = base + ch * 8
            cur = rtt_attach.tcl(sock, f"read_memory 0x{addr:08x} 32 2", 3.0).split()
            if len(cur) < 2 or not all(c.startswith("0x") for c in cur[:2]):
                log.append(f"{tag}: ✗ 无法读取当前系数, 已跳过 ({' '.join(cur)[:80]})")
                continue
            old_k, old_b = _f(int(cur[0], 16)), _f(int(cur[1], 16))
            reasons = []
            if not (math.isfinite(old_k) and math.isfinite(old_b)):
                reasons.append(f"当前系数不是有效浮点 ({cur[0]} {cur[1]}), {cal_var} 的布局可能不是 {{float k, b}}")
            elif old_k != 0:
                if (old_k > 0) != (r["k"] > 0):
                    reasons.append(f"斜率符号与当前值相反 (当前 {old_k:.6g} → 拟合 {r['k']:.6g}), 可能接线反了或数据有误")
                elif abs(r["k"] / old_k - 1.0) > 0.25:
                    reasons.append(f"斜率相对当前值变化 {100 * (r['k'] / old_k - 1.0):+.0f}% (> 25%), 请先核对数据")
            if r["n_used"] < 3:
                reasons.append(f"有效点只有 {r['n_used']} 个 (< 3)")
            if r["r2"] < 0.999:
                reasons.append(f"R²={r['r2']:.5f} < 0.999, 线性度不够")
            if r.get("outliers"):
                reasons.append(f"存在 {len(r['outliers'])} 个离群点, 请先剔除或重测")
            if reasons and not force:
                log.append(f"{tag}: ✗ 拒绝写入 —— " + "；".join(reasons) + " (确认无误可加 --force)")
                continue
            kw = struct.unpack("<I", struct.pack("<f", r["k"]))[0]
            bw = struct.unpack("<I", struct.pack("<f", r["b"]))[0]
            rtt_attach.tcl(sock, f"write_memory 0x{addr:08x} 32 {{0x{kw:08x} 0x{bw:08x}}}", 3.0)
            back = rtt_attach.tcl(sock, f"read_memory 0x{addr:08x} 32 2", 3.0).split()
            ok = len(back) >= 2 and int(back[0], 16) == kw and int(back[1], 16) == bw
            log.append(f"{tag}: k {old_k:.6g}→{r['k']:.6g}, b {old_b:.6g}→{r['b']:.6g}  {'✓ 回读一致' if ok else '✗ 回读不一致!'}")
        return log

    return stm32_toolkit._with_openocd_tcl(_op, target_cfg=target)


# ============================================================================
# 4. CLI
# ============================================================================

def _ask_ref(prompt: str):
    """返回 float / None(跳过) / 'q'(结束)。输入非法时重新询问, 不会因为手误退出整个向导。"""
    while True:
        try:
            s = input(prompt).strip()
        except (EOFError, KeyboardInterrupt):
            return "q"
        if s.lower() == "q":
            return "q"
        if not s:
            return None
        try:
            v = float(s)
            if math.isfinite(v):
                return v
        except ValueError:
            pass
        print("   请输入数字 (例如 12.34), 直接回车跳过该通道, 或输入 q 结束")


def cmd_wizard(a) -> int:
    names = [s.strip() for s in a.names.split(",") if s.strip()]
    if not names:
        print("❌ --names 不能为空")
        return 1
    print(f"ADC 标定向导: 变量 {a.var}[0..{len(names) - 1}] -> {a.csv}")
    print("每个工况点: 先调整电源/负载并等待稳定, 再输入各通道表上读数 (直接回车 = 该通道本点不记录)。")
    print("推荐: 每通道 5~8 个点, 覆盖量程两端; 电流通道务必包含 0 A 点 (测零点偏置)。输入 q 结束。\n")
    point = 0
    if Path(a.csv).exists():
        with open(a.csv, encoding="utf-8") as f:
            point = max([int(r.get("point") or 0) for r in csv.DictReader(f) if str(r.get("point") or "0").isdigit()] + [0])
    end_msg = f"结束采集。下一步: python adc_calibrate.py fit --csv {a.csv} --names {a.names}"
    while True:
        point += 1
        refs: Dict[int, float] = {}
        for ch, nm in enumerate(names):
            v = _ask_ref(f"[点 {point}] {nm} 表上读数: ")
            if v == "q":
                print(end_msg)
                return 0
            if v is not None:
                refs[ch] = v
        if not refs:
            point -= 1
            continue
        while True:       # 采样失败时只重试采样, 不需要重新输入表读数
            res = sample_array(a.elf, a.var, len(names), a.type, a.samples, a.interval, a.target)
            warn = _sanity_text(res)
            if not warn:
                break
            print("⚠️", warn)
            try:
                again = input("   修复后按回车重新采集, 输入 q 放弃本点: ").strip().lower()
            except (EOFError, KeyboardInterrupt):
                again = "q"
            if again == "q":
                point -= 1
                break
        if warn:          # 用户放弃本点
            continue
        for w in _soft_warnings(res):
            print("ℹ️", w)
        rows = []
        for ch, ref in refs.items():
            st = res["stats"][ch]
            rows.append({"time": time.strftime("%Y-%m-%d %H:%M:%S"), "point": point, "channel": ch,
                         "name": names[ch], "ref": ref, "raw_mean": f"{st['mean']:.4f}",
                         "raw_std": f"{st['std']:.4f}", "samples": res["samples"]})
            flag = "  ⚠️ 波动大, 工况可能未稳定" if st["std"] > max(2.0, 0.002 * abs(st["mean"])) else ""
            print(f"   {names[ch]:>8}: ref={ref:<10} raw={st['mean']:.2f} ±{st['std']:.2f}{flag}")
        append_rows(a.csv, rows)


def cmd_fit(a) -> int:
    pts = load_points(a.csv)
    if not pts:
        print(f"{a.csv} 中没有可用数据")
        return 1
    n = max(pts) + 1
    names = [s.strip() for s in a.names.split(",")] if a.names else [f"CH{i}" for i in range(n)]
    names += [f"CH{i}" for i in range(len(names), n)]
    results = [fit_channel(pts.get(ch, []), names[ch], keep_rails=a.keep_rails) for ch in range(n)]
    if a.json:
        print(json.dumps({"ok": True, "channels": results, "c_code": c_initializer(results, a.cal_var)},
                         ensure_ascii=False, indent=2))
    else:
        print(format_report(results))
        print("=" * 72)
        print("可直接替换 PowerControl.c 中的标定表:\n")
        print(c_initializer(results, a.cal_var))
    if a.apply:
        if not a.elf:
            print("--apply 需要同时指定 --elf")
            return 1
        print("\n在线写入固件 (不暂停 CPU, 立即生效; 断电后恢复为代码中的初值, 确认无误后请把上面的 C 代码写回源码):")
        for line in apply_live(a.elf, a.cal_var, results, a.target, force=a.force):
            print("  ", line)
    return 0 if all(r.get("ok") for ch, r in enumerate(results) if pts.get(ch)) else 2


def cmd_read(a) -> int:
    res = sample_array(a.elf, a.var, a.count, a.type, a.samples, a.interval, a.target)
    res["warning"] = _sanity_text(res)
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description="ADC 电压/电流通道最小二乘标定拟合工具")
    sub = ap.add_subparsers(dest="cmd", required=True)

    def common(p):
        p.add_argument("--elf", required=True)
        p.add_argument("--var", default="raw_long", help="固件中的平均码值数组 (默认 raw_long)")
        p.add_argument("--type", default="float", choices=["float", "uint32", "int32"])
        p.add_argument("--samples", type=int, default=20, help="每个点读取次数 (取均值)")
        p.add_argument("--interval", type=float, default=0.05, help="两次读取间隔 (s)")
        p.add_argument("--target", default="stm32g4x")

    pw = sub.add_parser("wizard", help="交互式逐点采集")
    common(pw)
    pw.add_argument("--names", required=True, help="通道名, 逗号分隔, 顺序与数组下标一致")
    pw.add_argument("--csv", default="cal_points.csv")

    pr = sub.add_parser("read", help="读取一次数组均值 (检查固件是否在更新)")
    common(pr)
    pr.add_argument("--count", type=int, default=5)

    pf = sub.add_parser("fit", help="最小二乘拟合并生成 C 代码")
    pf.add_argument("--csv", default="cal_points.csv")
    pf.add_argument("--names", default="")
    pf.add_argument("--keep-rails", action="store_true", help="不排除接近 0/4095 的饱和点")
    pf.add_argument("--json", action="store_true")
    pf.add_argument("--apply", action="store_true", help="拟合后直接在线写入固件 cal[] (带安全检查)")
    pf.add_argument("--force", action="store_true", help="跳过 --apply 的安全检查 (R²/点数/变化幅度), 仅在确认数据无误时使用")
    pf.add_argument("--elf")
    pf.add_argument("--cal-var", default="cal")
    pf.add_argument("--target", default="stm32g4x")

    a = ap.parse_args()
    try:
        return {"wizard": cmd_wizard, "fit": cmd_fit, "read": cmd_read}[a.cmd](a)
    except (RuntimeError, ValueError) as e:
        print(f"❌ {e}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
