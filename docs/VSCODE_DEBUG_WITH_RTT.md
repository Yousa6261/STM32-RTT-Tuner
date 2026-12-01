# VS Code 调试 + RTT 同时使用：实测记录

## 结论

在 VS Code 里用调试插件（以 EmberProbe 0.9.0 自带的 OpenOCD 0.12.0+dev 为例）打断点调试时，可以**同时**使用 RTT 调参与高速波形。做法是通过 OpenOCD 的 Tcl RPC 端口动态开启 RTT 服务：[`scripts/rtt_attach.py`](../scripts/rtt_attach.py)。

## 测试环境

| 项目 | 内容 |
| :-- | :-- |
| 芯片 / 探头 | STM32H723VE + DAPLink (CMSIS-DAP v2, VID 0D28:0204), SWD 1000 kHz |
| 工程 | STM32CubeMX 生成的 CMake 工程 (arm-none-eabi-gcc, Debug), 加入 `firmware/rtt_core` |
| 固件 | 主循环 500 Hz 发送 3 路 JustFloat; 注册 5 个变量 (`g_amp/g_freq/g_offset/g_mode/g_enable`) |
| 调试 | `arm-none-eabi-gdb` 经 OpenOCD GDB 端口 (3333) 连接, 同时 OpenOCD 开 Tcl RPC 端口 |

## 结果

| # | 项目 | 结果 |
| :-- | :-- | :-- |
| 1 | OpenOCD 自带 `rtt` 命令 (EmberProbe 内置版本 / xPack 0.12.0-7) | 均支持 |
| 2 | 调试会话中通过 Tcl 执行 `rtt setup / start / server start` | 成功, 无需重启会话 |
| 3 | 网页/客户端读 Ch1 波形 | 约 490~550 fps, 计数器连续 (仅开头 1 次积压跳变) |
| 4 | Ch0 `$GET:ALL` / `$SET` | 正常; 参数 g_amp=3.5 在断点恢复后生效 |
| 5 | `$SET:g_mode=1` 触发 GDB 硬件**数据观察点** | 命中, 暂停约 4 s, 流中断 4.1~4.25 s, 恢复后继续 |
| 6 | 断点期间 `$SET` 的 ACK | 在恢复运行后返回 (固件暂停期间无法处理命令) |
| 7 | `rtt_attach.py` 自动探测 openocd 的 Tcl 端口 + 读 ELF 符号 | 成功, 510 fps |
| 8 | 在 `main` 入口 (RTT 尚未初始化) 执行 `rtt start` | 成功, 控制块出现后 OpenOCD 自动开始读取 |

## 踩坑记录

1. **`postLaunchCommands` 里写 `monitor rtt ...` 不可靠。** 以 EmberProbe 为例，其启动顺序为 `reset halt → 下载 → postLaunchCommands → 运行到 main`，此时固件尚未运行。
   - 用范围扫描 (`0x20000000 0x20000`): 复位后 RAM 里残留的旧数据里可能有 `SEGGER RTT` 字符串，OpenOCD 会锁定到错误地址 (实测误识别在 `0x200005a0`，即 Ch0 上行缓冲内)，随后收不到任何数据、日志出现 `Down-channel 0 is not active`。
   - 用精确地址 + GDB `monitor rtt start`: 实测返回 `Protocol error with Rcmd`。
   - 解决: 改用 Tcl 端口 + ELF 里的 `_SEGGER_RTT` 精确地址 (`rtt_attach.py --elf`)。
2. **条件断点会拖慢数据流到 ~10 fps。** 在 500 Hz 的热点行上设 `break file.c:N if cond`，GDB 每次命中都停一次 (一次往返约 100 ms), 实测 9 fps。使用观察点 (`watch`) 或固件内判断。
3. **CMake/GCC 工程浮点参数值为空。** `newlib-nano` 默认不带浮点 `printf`，需链接选项 `-u _printf_float`；已写入 README。
4. **调试插件的 RAM 区域要与芯片匹配。** CubeMX 默认链接脚本把 `.data/.bss` 放在 DTCM (`0x20000000`) 而不是 AXI SRAM (`0x24000000`)；`rtt_attach.py --elf` 直接读符号地址，不受影响。

## 尚未验证

- 未通过 VS Code 图形界面实际按 F5 走一遍 EmberProbe (上述结果用同一个 OpenOCD 二进制 + 同样的 GDB 流程模拟)。
- ST 官方 `stgdbtarget` + OpenOCD、Cortex-Debug 的同类流程。
- 以 VS Code 插件 (Webview + 自动联动调试会话) 的形式提供：见项目讨论中的 P1 方案。
