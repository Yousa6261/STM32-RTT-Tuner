# 第 1 步：一键接入当前 STM32 工程

无需手动拷贝源码或手改 `CMakeLists.txt` 与 `main.c`！

点击下方按钮，插件将自动完成三件事：
1. 将 **`rtt_core`**（含 `SEGGER_RTT`、参数解析器、JustFloat 波形流、Ch2 片上触发/故障黑匣子录波）同步到当前工程；
2. 自动向 **`CMakeLists.txt`** 注入源文件、头文件目录与 `-u _printf_float` 浮点格式化选项；
3. 自动在 **`Core/Src/main.c`** 的 CubeMX `USER CODE` 保护区内织入 `#include "rtt_param_parser.h"`、`RTT_Param_Init()` 与 `RTT_Param_Poll()`。

[🚀 一键接入当前 STM32 工程](command:stm32-rtt-tuner.syncCore)
