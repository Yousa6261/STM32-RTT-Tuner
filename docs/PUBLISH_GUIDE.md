# 发布与上传操作手册 (GitHub Release / VS Code Marketplace / Open VSX)

本项目支持**三条互补的分发渠道**，推荐先发 **GitHub Release**（零审核、1 分钟可发给队友用），再按需上架 **VS Code 官方扩展商店** 与 **Open VSX**（供 Cursor / Windsurf / Antigravity 搜索安装）。

---

## 一、本地一键打包与自检（发布前必跑）

在仓库根目录 `F:\.gemini\RTTproject` 运行：

```powershell
# 1. 构建轻量自包含 .vsix 插件 (~300 KB) + 一键安装脚本
python scripts\package_vsix.py

# 2. 构建 Windows 免环境便携绿色包 (~15 MB, 内置 Python 3.12 + OpenOCD 0.12 + .vsix)
python scripts\build_release.py

# 3. 运行全量回归测试 (含 arm-none-eabi-gcc / g++ 混编与打包沙箱测试)
python TESTs\run_all.py
```

成功后 `dist/` 目录下会生成两份对外分发产物：
1. `dist\stm32-rtt-tuner-companion-1.2.0.vsix` — 发给已装 VS Code + Python/OpenOCD 的同学（在 VS Code 扩展页右上角 `...` -> `从 VSIX 安装...` 即可，或与 `dist\install.bat` + `dist\install_extension.py` 一起发）。
2. `dist\STM32-RTT-Tuner-v1.2.0-Windows-Portable.zip` — 发给 **Keil / CLion 队友** 或 **电脑没装 Python/OpenOCD 的同学**（解压后双击 `RTT_Tuner.exe` 直接用网页版，或双击 `4_install_vscode_plugin.bat` 一键安装 VS Code 插件）。

---

## 二、渠道 1：发布到 GitHub Release（推荐最先做，零审核）

源码已推送到 `https://github.com/Yousa6261/STM32-RTT-Tuner`。发布 Release 只需 30 秒：

1. 打开浏览器访问：https://github.com/Yousa6261/STM32-RTT-Tuner/releases/new
2. **Tag version** 填写：`v1.2.0`（Target 选 `main`）
3. **Release title** 填写：`v1.2.0 — 机器人电控分享版 (FreeRTOS / C++ / 自动识别变量加波形 / 分组调参)`
4. 将以下两个文件拖进 **Attach binaries** 上传框：
   - `dist\stm32-rtt-tuner-companion-1.2.0.vsix`
   - `dist\STM32-RTT-Tuner-v1.2.0-Windows-Portable.zip`
5. Release 说明可直接粘贴下方模板，点 **Publish release** 即可把链接甩到队群：

```markdown
### 本版亮点（面向 STM32 / 全向轮 / 轮腿机器人电控）
- **右键变量自动识别类型并加入高速波形**：支持所有整型/浮点/布尔/枚举/数组/结构体/`typedef` 别名与 `static` 变量，自动同步示波器通道名（含 `+Inf` 防失步保护）。
- **FreeRTOS & C/C++ 混合工程零坑接入**：自动检测 `osKernelStart()` / `vTaskStartScheduler()` 并将轮询写入 `freertos.c`（不再误插死 `while(1)`）；`.cpp` 自动包裹 `extern "C"`。
- **主流机器人板卡预设与跨工具 OpenOCD 发现**：内置 DJI C板 (F407) / A板 (F427) / 达妙 H723 / H743 / F405，自动复用本机 EmberProbe / EIDE / xPack / CubeCLT 的 OpenOCD，新增一键环境自检。
- **调参面板分组折叠 & 一键恢复初始参数**：轮腿 LQR 矩阵、串级 PID 按前缀折叠，调参发散时一键分块恢复开机默认值。

### 下载说明
- **VS Code 已有环境用户**：下载 `stm32-rtt-tuner-companion-1.2.0.vsix`，在 VS Code 扩展面板右上角 `...` -> `从 VSIX 安装`。
- **Keil / CLion / 零环境电脑用户**：下载 `STM32-RTT-Tuner-v1.2.0-Windows-Portable.zip` 解压即用（内置免安装 Python + OpenOCD + VS Code 插件一键安装脚本）。
- 机器人 3 分钟上手指南：[docs/ROBOTICS_QUICKSTART.md](https://github.com/Yousa6261/STM32-RTT-Tuner/blob/main/docs/ROBOTICS_QUICKSTART.md)
```

---

## 三、渠道 2：上架 VS Code 官方扩展商店（Marketplace）

上架后，队友直接在 VS Code 扩展栏搜索 **`STM32 RTT Tuner`** 即可一键安装并在后续自动接收更新。

### 首次准备（只需做一次，约 5 分钟）
1. **创建 Azure DevOps PAT（个人访问令牌）**：
   - 登录 [Azure DevOps](https://dev.azure.com/)（用微软账号 / GitHub 账号即可免费创建组织）。
   - 点击右上角用户设置图标 -> **Personal access tokens** -> **+ New Token**：
     - **Organization**：选 **All accessible organizations**（必须！）
     - **Scopes**：点 **Show all scopes** -> 勾选 **Marketplace -> Manage**。
   - 生成后立即复制保存 PAT（只显示一次）。
2. **创建 Publisher（发布者账号）**：
   - 打开 [Visual Studio Marketplace Manage](https://marketplace.visualstudio.com/manage) 登录并创建 Publisher，ID 填 `yousa6261`（与 `vscode-extension/package.json` 的 `"publisher"` 字段保持一致；若该 ID 已被占用，将 `vscode-extension/package.json` 中的 `"publisher"` 改成你的实际 ID 后重新执行下方命令即可）。

### 命令行一键校验与发布
> 注意：上架前先跑一次 `python scripts\package_vsix.py`，确保 `vscode-extension\backend\` 已同步为最新后端文件！

```powershell
# 1. 同步最新后端文件到 vscode-extension/backend/
python F:\.gemini\RTTproject\scripts\package_vsix.py

# 2. 进入插件目录
cd F:\.gemini\RTTproject\vscode-extension

# 3. 本地预检打包内容 (Windows PowerShell 建议用 npx.cmd 避免脚本执行策略拦截)
npx.cmd --yes @vscode/vsce ls

# 4. 登录你的 Publisher (按提示粘贴上一步生成的 PAT)
npx.cmd --yes @vscode/vsce login yousa6261

# 5. 正式发布到 VS Code 官方插件市场！
npx.cmd --yes @vscode/vsce publish
```

> 发布成功后约 2~5 分钟即可在 `https://marketplace.visualstudio.com/items?itemName=yousa6261.stm32-rtt-tuner-companion` 与 VS Code 商店搜到。之后每次发新版只需提升 `package.json` 版本号并执行 `npx.cmd @vscode/vsce publish`。

---

## 四、渠道 3：同步上架 Open VSX（供 Cursor / Windsurf / Antigravity 用户搜索）

Cursor、Windsurf、Antigravity 等编辑器使用 **Open VSX** 插件市场而非微软官方市场：

1. 用 GitHub 账号登录 [open-vsx.org](https://open-vsx.org/)，签署发布协议并生成 **Access Token**，创建命名空间 `yousa6261`：
   ```powershell
   npx.cmd --yes ovsx create-namespace yousa6261 -p <你的_OPEN_VSX_TOKEN>
   ```
2. 直接发布刚刚由 `package_vsix.py`（或 `vsce package`）打出的 `.vsix` 包：
   ```powershell
   npx.cmd --yes ovsx publish F:\.gemini\RTTproject\dist\stm32-rtt-tuner-companion-1.2.0.vsix -p <你的_OPEN_VSX_TOKEN>
   ```
