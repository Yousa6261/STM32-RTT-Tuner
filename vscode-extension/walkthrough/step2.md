# 第 2 步：右键任意 C 变量 → 暴露为实时可调参数

告别手写 `RTT_REGISTER_FLOAT(...)` 注册宏！

1. 在 `Core/Src/main.c` 中找到你想在线调节的全局变量（例如 `volatile float g_amp = 1.0f;` 或结构体成员 `g_pid.kp`）；
2. 将光标放在该变量上，**点击鼠标右键 → 选择「RTT: 暴露此变量为实时可调参数」**；
3. 插件会自动检查变量类型与作用域（拦截局部变量或 `const` 只读变量）、自动补全 `volatile`，并按你确认的 `[min, max]` 范围把 `RTT_REGISTER_xxx(...)` 插入到 `main.c` 的初始化区！

[🎯 在当前编辑器中暴露光标处变量](command:stm32-rtt-tuner.exposeVariable)
