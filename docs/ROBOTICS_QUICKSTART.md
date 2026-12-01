# 全向轮 / 轮腿机器人电控 3 分钟上手指南

本指南专门面向使用 **DJI C 板 (STM32F407)**、**DJI A 板 (STM32F427)**、**达妙 H723**、**STM32H743** 等主控板，基于 **FreeRTOS + C/C++**、配合 **有线/无线 DAP-Link 或 ST-Link** 调试全向轮底盘与轮腿平衡机器人的电控同学。

---

## 1. 先选最适合你的安装方式

| 你的日常开发环境 | 推荐安装方式 | 所需环境 |
| :--- | :--- | :--- |
| **VS Code + CMake / EIDE**（已有 Python + OpenOCD/EmberProbe） | 直接装 `.vsix` 插件（或在扩展商店搜 `STM32 RTT Tuner`） | Python 3.8+（零 pip 依赖）+ OpenOCD |
| **VS Code 干净电脑**（没装 Python 或 OpenOCD） | 下载 Release 的 **Windows 免环境便携绿色包**，解压后双击 `4_install_vscode_plugin.bat` | **零环境依赖**（包内自带 Python + OpenOCD） |
| **Keil MDK / CLion / STM32CubeIDE** | 下载 **Windows 免环境便携绿色包**，双击 `RTT_Tuner.exe` 独立网页运行 | **零环境依赖**，同时可与 VOFA+ 共存 |

> 装好 VS Code 插件后，第一步推荐点左侧栏 **`🩺 一键检测本机环境`**，3 秒看清本机 Python / OpenOCD / GCC 状态。

---

## 2. 机器人工程接入指南（核心防坑）

### 场景 A：VS Code + CubeMX CMake + FreeRTOS（推荐）
1. 在 VS Code 打开工程根目录，点击底部状态栏 **`RTT: 一键接入此工程`**。
   - 插件会自动复制 `rtt_core/`、配置 `CMakeLists.txt`（含 `-u _printf_float`）。
   - **FreeRTOS 自动防坑**：检测到 `osKernelStart()` / `vTaskStartScheduler()` 后，插件只会把 `RTT_Param_Init()` 和 `RTT_Waveform_Init_Default()` 放在调度器启动前（`USER CODE END 2`），**不会**往永不执行的 `main.c while(1)` 插轮询，而是自动把 `RTT_Param_Poll()` 写入 `Core/Src/freertos.c` 的 `StartDefaultTask`。
2. **自定义任务框架**（如果你的队伍删掉了 `StartDefaultTask`，改用自己的 `ChassisTask` / `InsTask` / `DebugTask`）：
   - 在你的低优先级调试任务（推荐周期 **1 ms ~ 5 ms**，栈 >= 512 words）的 `for(;;)` 中加上两行即可：
     ```c
     extern void RTT_Param_Poll(void);
     extern void RTT_Waveform_AutoPoll(void);   /* 若启用了插件右键波形查看 */

     for (;;) {
         RTT_Param_Poll();
         RTT_Waveform_AutoPoll();
         osDelay(1);   /* 或 vTaskDelay(pdMS_TO_TICKS(1)) */
     }
     ```
3. **C++ (`.cpp`) 机器人代码**：
   - 在 `.cpp` 文件中直接右键全局/静态变量、数组或结构体，插件生成的 `RTT_Register_<File>` 和 `RTT_WaveFill_<File>` 会自动包裹 `extern "C"`，直接与 `main.c` 混合编译链接零报错。
   - 如需观测 C++ 类成员，直接选中全局对象成员表达式（如 `wheel_leg.pitch_rad`、`chassis.vx_set`）右键加入波形即可。

### 场景 B：Keil MDK / EIDE / CLion 工程
1. 把便携包里的 `firmware/rtt_core/` 文件夹复制到工程中（或运行 `python scripts/sync_to_project.py --project "<工程路径>" --apply`）。
2. 在 IDE 中加入 **5 个源文件** 与 **2 个头文件路径**：
   - 源文件：`SEGGER_RTT.c`、`SEGGER_RTT_printf.c`、`rtt_param_parser.c`、`rtt_waveform.c`、`rtt_capture.c`（可选）
   - 头文件路径：`rtt_core`、`rtt_core/SEGGER_RTT`
   - *注：Keil 需勾选 **Use MicroLIB** 或开启浮点 `printf` 支持；CMake/GCC 需链接选项 `-u _printf_float`。*
3. 在初始化阶段（`osKernelStart()` 之前）调用 `RTT_Param_Init(); RTT_Waveform_Init_Default();` 并注册变量，在 1~5 ms 的 FreeRTOS 任务中调用 `RTT_Param_Poll();`（详见 `firmware/examples/example_f4_freertos.c`）。
4. 在 Keil/CLion 中正常编译烧录（**注意：烧录完后退出 Keil 的在线调试模式，释放 SWD 调试器**），然后双击 `RTT_Tuner.exe` 在网页里选对应板卡点 **⚡ 连接目标** 即可！

---

## 3. 全向轮 & 轮腿机器人高频实战技巧

### 技巧 1：轮腿 LQR 矩阵 / 串级 PID 分组调参 + 翻车秒恢复
- 对 `float lqr_k[12]`、`Pid_t leg_l`、`Chassis_t chassis` 等变量右键 **`⚡ 暴露为实时可调参数`**，勾选需要在线调的元素。
- 网页端会自动把同前缀参数折叠为 **`lqr_k (12 项)`**、**`chassis (N 项)`** 分组，不刷屏。
- **安全调参工作流**：
  1. 建议先在顶部 PID 卡片把滑块模式切为 **【松手发送】**（防止拖动中途跳变导致轮腿踢飞）。
  2. 连上板子后插件会自动记住所有参数的开机初始值；调出稳定姿态后点 **`📌 设为基准`**。
  3. 一旦改参数导致震荡或发散，立刻点 **`↺ 恢复初始`**（或单组 **`↺ 恢复本组`**），插件会分块安全下发还原全部参数，无需重新烧录。
  4. 调优完成后点 **`💾 导出 .h 头文件`** 固化保存。

### 技巧 2：无线 DAP-Link 跑车看波形（不拖线）
- 网页顶部选 **自动识别** 或 **DAP-Link**，SWD 时钟建议选 **1 MHz**（实测无线 CMSIS-DAP 1 MHz 极稳，4 MHz 易掉线）。
- 芯片预设直接选：
  - **STM32F407 / DJI C板**（`0x20000000`）
  - **STM32F427 / DJI A板**（`0x20000000`）
  - **STM32H723 / 达妙 H7**（`0x24000000`，底层自动兼容 DTCMRAM `0x20000000` 回退）
- 若在 1 kHz 控制中断里需要严格等间隔看轮腿倾角/轮速/电流，右键加入波形后打开 **`📈 管理波形通道与采样率`** 切换为 **⚡ 高速中断同步模式**（如 1 kHz 中断设分频 `2` → 500 Hz 稳定无丢帧；同时支持 VOFA+ TCP 连接 `127.0.0.1:1347` 同屏看图）。

### 技巧 3：STM32F407 / H723 常见内存坑提醒
- **F407/F427 (C板/A板)**：不要把 `_SEGGER_RTT` 放到 CCM RAM (`0x10000000`)，默认放主 SRAM (`0x20000000`) 即可。
- **H723 (达妙 H7)**：不要把 DMA 缓冲放在 DTCMRAM (`0x20000000`)。在 VS Code 里点 **`📊 查看 Flash / H7 多区 RAM 内存透视`** 可自动扫描 H7 DMA 陷阱，右键数组可一键移入 `.ram_d1` (AXI SRAM) 并自动补全 `.ld` 脚本。
- **HardFault 死机定位**：机器人跑飞卡死后无需重启，直接点 **`🚨 一键 HardFault 死机现场诊断`**，直接跳转到崩溃的那一行 C/C++ 代码。

---

## 4. 常见问题快查

- **连接提示 `open failed` / 调试器被占用**：Keil 调试窗口或另一个 OpenOCD 占着探头；关闭 Keil 调试会话即可。如果是 VS Code 里的 EmberProbe / Cortex-Debug，直接按 `F5` 后插件会通过 OpenOCD Tcl 端口自动零冲突挂载，无需关调试器。
- **固件无响应 `$GET:ALL`**：90% 是 FreeRTOS 工程里把 `RTT_Param_Poll()` 写进了 `main.c` `osKernelStart()` 后面的死 `while(1)`，或调试器停在 `main()` 入口断点未按继续运行（Continue）。
- **没有硬件想先体验**：网页连接模式选 **🎮 仿真模拟模式 (Mock)** 直接点连接，即可完整体验波形、双光标测频、阶跃响应分析与 FFT/STFT。
