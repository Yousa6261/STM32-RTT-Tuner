# STM32 RTT Tuner & Scope — 实时调参、高速示波与电控开发伴侣

面向 **STM32 与机器人电控（全向轮 / 轮腿 / 舵轮 / FOC / 数字电源）** 的 **SEGGER RTT** 零停机调参与高速示波扩展：无需占用串口，通过 **有线/无线 DAP-Link、ST-Link、J-Link、WCH-Link** 即可在单片机全速运行时实现 **右键变量一键加波形、在线拖动调参、参数分组折叠与恢复默认、阶跃/FFT/STFT 分析与一键固化回 `.h` 头文件**。

> 项目主页 & 免环境 Windows 便携绿色包（适合 Keil / CLion 队友）：[GitHub — Yousa6261/STM32-RTT-Tuner](https://github.com/Yousa6261/STM32-RTT-Tuner)

---

## 核心特性 (v1.2.0)

### 1. 右键任意 C/C++ 变量 → 自动识别类型并加入高速示波器
- 在任意 `.c` / `.cpp` / `.h` 文件中将光标放在变量、一维/多维数组、结构体或成员上，右键选择 **`📈 [RTT] 自动识别变量类型并加入波形查看`**。
- **全类型自动强转**：原生支持 `float / float32_t / double / int8~64 / uint8~64 / bool / enum / q15_t / q31_t / u16 / fp32 / real32_T` 及自定义 `typedef` 别名，自动生成安全采样表达式并打包为标准 **VOFA+ JustFloat** 帧（内置 `+Inf` 防假帧尾失步保护）。
- **跨文件与 `static` 变量零压力**：自动在定义文件生成 `RTT_WaveFill_<Module>`（`.cpp` 自动包裹 `extern "C"` 防止 C++ 名字修饰链接报错），并在网页示波器图例与数字看板中自动同步真实变量名（支持最长 32 字符）。
- **多模式采样**：支持主循环 100~1000 Hz 定时采样，或 **⚡ 高速中断同步模式**（在控制环 / ADC / HRTIM 中断内按 `1/N` 分频无阻塞发帧）。

### 2. FreeRTOS & C/C++ 混合工程开箱即用（专为机器人电控优化）
- **自动避开 FreeRTOS 死循环坑**：检测到 `osKernelStart()` / `vTaskStartScheduler()` 时，将 `RTT_Param_Init()` / `RTT_Waveform_Init_Default()` 织入调度器启动之前，并自动把轮询入口 `RTT_Param_Poll()` / `RTT_Waveform_AutoPoll()` 接入 `freertos.c` 的 `StartDefaultTask`（自定义任务框架则自动复制 3 行任务调用代码到剪贴板），绝不往 `main.c` 永不执行的 `while (1)` 里插死代码。
- **内置常见机器人主控板预设**：自动识别 **DJI C 板 (STM32F407)**、**DJI A 板 (STM32F427)**、**达妙 H723**、**STM32H743 / H750**、**STM32F405 / F446**、**STM32G474**、**STM32F103 / F334 / G0**，支持扫描 `CMakeLists.txt`、`cmake/stm32cubemx/CMakeLists.txt`、`MDK-ARM/*.uvprojx` 与 `.eide/eide.yml`。
- **无线 DAP-Link 深度适配**：自动识别时无线 CMSIS-DAP 自动稳频至 1 MHz 并启用抗积压水位门限，跑地面调试轮腿/全向轮不拖线、不卡顿。

### 3. 在线调参、分组折叠与一键恢复默认
- 右键变量选择 **`⚡ [RTT] 暴露此变量为实时可调参数`**，自动校验位宽与作用域、补齐 `volatile`、支持数组/结构体展开（最多 64 项）。
- **按前缀自动分组折叠**：同前缀 >= 2 项参数（如轮腿 `lqr_k[0..11]`、底盘 `chassis.kp/ki/kd`、标定 `cal[0..4].k/b`）自动折叠为清晰分组，不再满屏刷滑块。
- **基准快照 & 一键恢复初始参数**：调参失稳时点击 **`↺ 恢复初始`**（或单组 **`↺ 恢复本组`**），自动按 `<= 180 B` 分块安全下发恢复开机默认值，避免批量下发超出 MCU 接收缓冲。
- **一键固化回代码**：调优后直接点击 **`💾 导出 .h 头文件`** 写入 `Core/Inc/rtt_tuned_params.h`。

### 4. VS Code 嵌入式一站式辅助工具箱
- **`🔨 Alt+B` 一键编译 + 热烧录 + 自动重连**（CMake 工程；Keil / EIDE 工程则友好提示并在原 IDE 烧录后直接连接 RTT）。
- **`🔍 免重编 Keil Watch`**（通过 SWD AHB-AP 零停机后台读写任意 `.elf` 全局变量）。
- **`🚨 一键 HardFault 死机诊断`**（读取 `CFSR/HFSR/BFAR/MMFAR` 与异常栈帧 PC，直接跳转到崩溃源码行）。
- **`📊 Flash / H7 多区 RAM 透视 & DMA 安全段一键修饰`**（自动检测 H7 DTCM DMA 陷阱并修补 `.ld`）。
- **`⚡ 零冲突挂载`**（与 EmberProbe / Cortex-Debug 共享同一个 OpenOCD，按 `F5` 自动挂载不抢占 USB）。
- **`🩺 一键环境自检`**（自动探测 Python、OpenOCD（含 EmberProbe / EIDE / xPack / CubeCLT 内置路径）、ARM GCC、CMake、Ninja）。

---

## 环境要求

- **Python 3.8+**（零第三方 `pip` 依赖，纯标准库运行）
- **OpenOCD**（若已安装 EmberProbe、EIDE、xPack OpenOCD、STM32CubeCLT 或已加入系统 `PATH`，插件均会自动发现）
- 使用 `Alt+B` 工程编译需要 CMake + Ninja + `arm-none-eabi-gcc`（若使用 Keil MDK / CubeIDE 编译烧录，可无需安装 CMake 工具链，直接打开面板即可调参与看波形）

> 电脑上没有装 Python 或 OpenOCD？直接从 [GitHub Releases](https://github.com/Yousa6261/STM32-RTT-Tuner/releases) 下载 **Windows 免环境便携绿色包**（~15 MB，内置官方 Python 3.12 + OpenOCD 0.12 + 本插件一键安装器），解压即用！

---

## 快速上手（3 步）

1. **检查环境**：在左侧活动栏打开 **STM32 RTT 工具箱**，点击 **`🩺 一键检测本机环境`**。
2. **接入工程**：打开你的 STM32 工程，点击底部状态栏 **`RTT: 一键接入此工程`**（或在变量上右键选择加入调参 / 加入波形）。
3. **编译烧录 & 调参**：按 `Alt+B`（或在 Keil/EIDE/F5 中烧录运行），点击 **`📊 打开内嵌调参示波面板`**，在顶部选择芯片与调试器（推荐 **自动识别**）即可零停机调参与看波形；也可以直接选 **🎮 仿真模拟模式 (Mock)** 无硬件体验全部功能！

详细机器人电控（全向轮 / 轮腿 + FreeRTOS + 无线 DAP-Link）接入教程见仓库文档 [`docs/ROBOTICS_QUICKSTART.md`](https://github.com/Yousa6261/STM32-RTT-Tuner/blob/main/docs/ROBOTICS_QUICKSTART.md)。

## 开源协议

[MIT License](LICENSE) © 2026 Yousa6261
