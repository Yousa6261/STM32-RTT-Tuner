'use strict';

const vscode = require('vscode');
const cp = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const crypto = require('crypto');
const path = require('path');
const cHelper = require('./c_helper');

let bridgeProc = null;
let currentPanel = null;
let outChannel = null;
let statusBarMain = null;
let statusTimer = null;
let cachedPythonPath = null;
let attachInFlight = null;       // 正在进行中的挂载 (F5 的两个钩子会几乎同时触发, 必须合并, 否则两个进程同时对同一个 OpenOCD 做 rtt stop/setup/start)
let lastMismatchWarnAt = 0;      // 固件与 ELF 不一致的提示节流 (60 秒内只弹一次)

/**
 * 判断一个调试配置/会话是不是嵌入式 (MCU) 调试。'*' 类型的钩子对所有调试 (Python/Node/C++ 本机程序…) 都会触发,
 * 不过滤的话, 在别的项目里调试 Python 也会弹出示波器面板并拉起后端。
 */
function isEmbeddedDebugConfig(config) {
  if (!config || typeof config !== 'object') return false;
  const type = String(config.type || '').toLowerCase();
  if (['emberprobe', 'cortex-debug', 'stlinkgdbtarget', 'probe-rs-debug', 'mcu-debug', 'jlink', 'openocd', 'platformio-debug'].includes(type)) {
    return true;
  }
  if (config.servertype || config.serverpath || config.miDebuggerServerAddress || config.gdbTarget) return true;
  const prog = String(config.executable || config.program || config.elf || '');
  return /\.(elf|axf)$/i.test(prog);
}

function getOutputChannel() {
  if (!outChannel) {
    outChannel = vscode.window.createOutputChannel('STM32 RTT Tuner');
  }
  return outChannel;
}

function log(msg) {
  const ch = getOutputChannel();
  const ts = new Date().toTimeString().slice(0, 8);
  ch.appendLine(`[${ts}] ${msg}`);
}

function isHeaderFile(fsPath) {
  return /\.(?:h|hh|hpp|hxx)$/i.test(String(fsPath || ''));
}

function getActiveWorkspacePath() {
  const folders = vscode.workspace.workspaceFolders;
  if (folders && folders.length > 0) {
    return folders[0].uri.fsPath;
  }
  const ed = vscode.window.activeTextEditor;
  if (ed && ed.document && ed.document.uri.scheme === 'file') {
    return path.dirname(ed.document.uri.fsPath);
  }
  return null;
}

/**
 * 零配置自动定位后端根目录:
 * 1. 用户显式配置的 stm32RttTuner.rootPath
 * 2. 插件上级目录 (path.resolve(__dirname, '..')) —— 仓库开发/软链接模式 (含 runtime/openocd 与最新源码)
 * 3. 插件内部打包目录 (__dirname/backend) —— 单包 .vsix 分发即插即用
 * 4. 当前工作区或其父级目录
 */
function resolveRootPath() {
  const cfg = vscode.workspace.getConfiguration('stm32RttTuner');
  const userRoot = (cfg.get('rootPath') || '').trim();
  const wsDir = getActiveWorkspacePath();

  const candidates = [
    userRoot,
    path.resolve(__dirname, '..'),
    path.join(__dirname, 'backend'),
    wsDir,
    wsDir ? path.resolve(wsDir, '..') : null
  ].filter(Boolean);

  for (const c of candidates) {
    try {
      if (fs.existsSync(path.join(c, 'host', 'server', 'rtt_bridge.py'))) {
        return c;
      }
    } catch (_) {}
  }
  return path.resolve(__dirname, '..');
}

/**
 * 零配置自动探测可用的 Python 3 解释器（跳过 Windows Store 假别名）
 */
function resolvePythonPath(rootPath) {
  const cfg = vscode.workspace.getConfiguration('stm32RttTuner');
  const userPy = (cfg.get('pythonPath') || '').trim();
  if (userPy) return userPy;
  if (cachedPythonPath) return cachedPythonPath;

  const home = os.homedir ? os.homedir() : (process.env.USERPROFILE || '');
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');

  const fileCandidates = [
    path.join(__dirname, 'runtime', 'python', 'python.exe'),
    path.join(rootPath, 'runtime', 'python', 'python.exe'),
    path.join(home, 'miniconda3', 'python.exe'),
    path.join(home, 'anaconda3', 'python.exe'),
    'C:\\Python312\\python.exe',
    'C:\\Python311\\python.exe',
    'C:\\Python310\\python.exe'
  ];

  // 搜索 %LOCALAPPDATA%\Programs\Python\Python3*\python.exe
  try {
    const pyProgDir = path.join(localAppData, 'Programs', 'Python');
    if (fs.existsSync(pyProgDir)) {
      const subs = fs.readdirSync(pyProgDir).filter(n => n.toLowerCase().startsWith('python3')).sort().reverse();
      for (const s of subs) {
        fileCandidates.push(path.join(pyProgDir, s, 'python.exe'));
      }
    }
  } catch (_) {}

  for (const p of fileCandidates) {
    if (p && fs.existsSync(p)) {
      cachedPythonPath = p;
      return p;
    }
  }

  // 验证 PATH 中的 python 是否为真实 Python 3 (过滤 Microsoft Store WindowsApps 0字节假别名)
  for (const cmd of ['python', 'python3', 'py']) {
    try {
      const r = cp.spawnSync(cmd, ['--version'], { timeout: 1500, windowsHide: true, encoding: 'utf8' });
      const out = `${r.stdout || ''} ${r.stderr || ''}`;
      if (r.status === 0 && /Python\s+3\./i.test(out)) {
        cachedPythonPath = cmd;
        return cmd;
      }
    } catch (_) {}
  }

  return 'python';
}

function getConfig() {
  const cfg = vscode.workspace.getConfiguration('stm32RttTuner');
  const rootPath = resolveRootPath();
  const pythonPath = resolvePythonPath(rootPath);
  return {
    rootPath,
    pythonPath,
    port: Number(cfg.get('port')) || 8765,
    autoAttachOnDebug: cfg.get('autoAttachOnDebug') !== false,
    openPanelOnDebug: cfg.get('openPanelOnDebug') !== false
  };
}

function checkPortOpen(port, host = '127.0.0.1', timeoutMs = 250) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, host);
  });
}

/**
 * 零依赖轻量 WebSocket 客户端: 向本地 rtt_bridge.py 发送 JSON 控制指令
 */
function sendWsActions(port, actions) {
  return new Promise((resolve) => {
    const key = crypto.randomBytes(16).toString('base64');
    const sock = net.connect(port, '127.0.0.1', () => {
      const req = [
        'GET / HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        `Origin: http://127.0.0.1:${port}`,
        '\r\n'
      ].join('\r\n');
      sock.write(req);
    });

    let upgraded = false;
    let buf = '';
    sock.setTimeout(1500);
    sock.on('data', (chunk) => {
      if (!upgraded) {
        buf += chunk.toString('latin1');
        if (buf.includes('\r\n\r\n')) {
          upgraded = true;
          for (const act of actions) {
            const payload = Buffer.from(JSON.stringify(act), 'utf8');
            const mask = crypto.randomBytes(4);
            let header;
            if (payload.length < 126) {
              header = Buffer.from([0x81, 0x80 | payload.length]);
            } else if (payload.length < 65536) {
              header = Buffer.alloc(4);
              header[0] = 0x81;
              header[1] = 0x80 | 126;
              header.writeUInt16BE(payload.length, 2);
            } else {
              continue;
            }
            const masked = Buffer.alloc(payload.length);
            for (let i = 0; i < payload.length; i++) {
              masked[i] = payload[i] ^ mask[i & 3];
            }
            sock.write(Buffer.concat([header, mask, masked]));
          }
          setTimeout(() => {
            sock.end();
            resolve(true);
          }, 150);
        }
      }
    });
    sock.on('timeout', () => { sock.destroy(); resolve(false); });
    sock.on('error', () => { sock.destroy(); resolve(false); });
  });
}

async function ensureBridgeServer() {
  const cfg = getConfig();
  const bridgeScript = path.join(cfg.rootPath, 'host', 'server', 'rtt_bridge.py');
  if (!fs.existsSync(bridgeScript)) {
    vscode.window.showErrorMessage(`未找到 rtt_bridge.py (${bridgeScript})，请检查插件目录完整性`);
    return false;
  }

  let open = await checkPortOpen(cfg.port);
  if (!open) {
    log(`正在后台启动 RTT 桥接网关: ${cfg.pythonPath} ${bridgeScript}`);
    bridgeProc = cp.spawn(cfg.pythonPath, [bridgeScript], {
      cwd: cfg.rootPath,
      windowsHide: true,
      env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8' })
    });
    bridgeProc.on('error', (err) => {
      // 找不到 Python / 无法启动时会触发 'error' 事件; 没有监听器的话会变成未捕获异常
      log(`[Bridge] 启动失败: ${err && err.message}`);
      vscode.window.showErrorMessage(`无法启动 RTT 桥接网关 (${cfg.pythonPath}): ${err && err.message}。请安装 Python 3 或在设置中指定 stm32RttTuner.pythonPath`);
      bridgeProc = null;
    });
    bridgeProc.stdout.on('data', (d) => log(`[Bridge] ${d.toString('utf8').trim()}`));
    bridgeProc.stderr.on('data', (d) => log(`[Bridge ERR] ${d.toString('utf8').trim()}`));
    bridgeProc.on('exit', (code) => {
      log(`RTT 桥接网关已退出 (code=${code})`);
      bridgeProc = null;
    });

    for (let i = 0; i < 25; i++) {
      await new Promise(r => setTimeout(r, 150));
      open = await checkPortOpen(cfg.port);
      if (open) break;
    }
  }

  if (open) {
    const wsPath = getActiveWorkspacePath();
    if (wsPath) {
      await sendWsActions(cfg.port, [{ type: 'set_workspace', path: wsPath }]);
    }
  }
  return open;
}

function findNewestElf(workspaceDir, debugConfig) {
  if (debugConfig && debugConfig.executable && fs.existsSync(debugConfig.executable)) {
    return debugConfig.executable;
  }
  if (!workspaceDir || !fs.existsSync(workspaceDir)) return null;

  const hits = [];
  function walk(dir, depth) {
    if (depth > 4) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!e.name.startsWith('.') && !e.name.startsWith('_backup')) {
          walk(full, depth + 1);
        }
      } else if (e.isFile() && (e.name.toLowerCase().endsWith('.elf') || e.name.toLowerCase().endsWith('.axf'))) {
        try {
          const st = fs.statSync(full);
          hits.push({ path: full, mtime: st.mtimeMs });
        } catch (_) {}
      }
    }
  }
  walk(workspaceDir, 0);
  hits.sort((a, b) => b.mtime - a.mtime);
  return hits.length > 0 ? hits[0].path : null;
}

function detectChipFromWorkspace(workspaceDir) {
  if (!workspaceDir) return { chip: 'h723', target: 'stm32h7x', ram: '0x24000000', part: 'STM32H723VG' };
  const probeFiles = [
    path.join(workspaceDir, 'CMakeLists.txt'),
    path.join(workspaceDir, 'cmake', 'stm32cubemx', 'CMakeLists.txt'),
    path.join(workspaceDir, '.eide', 'eide.yml')
  ];
  try {
    for (const f of fs.readdirSync(workspaceDir)) {
      if (f.endsWith('.ioc') || f.endsWith('.uvprojx')) probeFiles.push(path.join(workspaceDir, f));
    }
    const mdkDir = path.join(workspaceDir, 'MDK-ARM');
    if (fs.existsSync(mdkDir)) {
      for (const f of fs.readdirSync(mdkDir)) {
        if (f.endsWith('.uvprojx')) probeFiles.push(path.join(mdkDir, f));
      }
    }
  } catch (_) {}

  let blob = '';
  for (const f of probeFiles) {
    if (fs.existsSync(f)) {
      try { blob += '\n' + fs.readFileSync(f, 'utf8'); } catch (_) {}
    }
  }
  const up = blob.toUpperCase();
  if (up.includes('STM32H743') || up.includes('STM32H750') || up.includes('STM32H747')) {
    return { chip: 'h743', target: 'stm32h7x', ram: '0x24000000', part: 'STM32H743VI' };
  }
  if (up.includes('STM32H723') || up.includes('STM32H725') || up.includes('STM32H730') || up.includes('STM32H7')) {
    return { chip: 'h723', target: 'stm32h7x', ram: '0x24000000', part: 'STM32H723VG' };
  }
  if (up.includes('STM32G474') || up.includes('STM32G4')) {
    return { chip: 'g474', target: 'stm32g4x', ram: '0x20000000', part: 'STM32G474RE' };
  }
  if (up.includes('STM32F427') || up.includes('STM32F429') || up.includes('STM32F437')) {
    return { chip: 'f427', target: 'stm32f4x', ram: '0x20000000', part: 'STM32F427II' };
  }
  if (up.includes('STM32F405') || up.includes('STM32F446')) {
    return { chip: 'f405', target: 'stm32f4x', ram: '0x20000000', part: 'STM32F405RG' };
  }
  if (up.includes('STM32F407') || up.includes('STM32F4')) {
    return { chip: 'f407', target: 'stm32f4x', ram: '0x20000000', part: 'STM32F407IG' };
  }
  if (up.includes('STM32F103') || up.includes('STM32F1')) {
    return { chip: 'f103c8', target: 'stm32f1x', ram: '0x20000000', part: 'STM32F103C8' };
  }
  if (up.includes('STM32F334') || up.includes('STM32F3')) {
    return { chip: 'f334', target: 'stm32f3x', ram: '0x20000000', part: 'STM32F334C8' };
  }
  if (up.includes('STM32G0')) {
    return { chip: 'g071', target: 'stm32g0x', ram: '0x20000000', part: 'STM32G071RB' };
  }
  return { chip: 'h723', target: 'stm32h7x', ram: '0x24000000', part: 'STM32H723VG' };
}

/**
 * 计算单按钮状态机的当前状态 (纯逻辑 + 端口探测)
 */
async function computeWorkspaceState(wsDir) {
  const diag = cHelper.inspectWorkspace(wsDir);
  const chipInfo = detectChipFromWorkspace(wsDir);
  const elfPath = findNewestElf(wsDir, null);

  if (diag.isStm32Project && !diag.fullyIntegrated) {
    return {
      phase: 'unintegrated',
      text: '$(add) RTT: 一键接入此工程',
      tooltip: '检测到 STM32 工程尚未完整接入 RTT · 点击一键注入 rtt_core、配置 CMakeLists 并织入 main.c 初始化代码',
      warning: true,
      diag,
      chipInfo,
      elfPath
    };
  }
  const nParams = diag.registeredParams.length;
  const nWave = (diag.waveChannels || []).length;
  const countsTag = (nParams > 0 || nWave > 0)
    ? ` (${[nParams > 0 ? `${nParams}参数` : '', nWave > 0 ? `${nWave}波形` : ''].filter(Boolean).join('·')})`
    : '';
  if (diag.fullyIntegrated && !elfPath) {
    return {
      phase: 'needs_build',
      text: `$(tools) RTT: 已接入${countsTag} · 打开面板`,
      tooltip: `已注册 ${nParams} 个 RTT 参数、${nWave} 路波形，尚未找到编译后的 .elf 文件 · 点击打开面板或查看操作菜单`,
      warning: false,
      diag,
      chipInfo,
      elfPath
    };
  }
  const ocdOpen = await checkPortOpen(19021, '127.0.0.1', 150);
  if (ocdOpen) {
    return {
      phase: 'connected',
      text: `$(vm-active) RTT: 已连硬件 (${chipInfo.chip.toUpperCase()})${countsTag}`,
      tooltip: `RTT 端口 19021 已激活 (${chipInfo.part}) · 点击打开示波与调参面板`,
      warning: false,
      diag,
      chipInfo,
      elfPath
    };
  }
  return {
    phase: 'ready',
    text: `$(pulse) RTT: 示波调参${countsTag}`,
    tooltip: `点击打开 STM32 RTT 实时调参、Ch1/Ch2 触发示波与阶跃分析面板 (${chipInfo.part})`,
    warning: false,
    diag,
    chipInfo,
    elfPath
  };
}

async function updateStatusBarState() {
  if (!statusBarMain) return;
  const wsDir = getActiveWorkspacePath();
  const st = await computeWorkspaceState(wsDir);
  statusBarMain.text = st.text;
  statusBarMain.tooltip = st.tooltip;
  if (st.warning && vscode.ThemeColor) {
    statusBarMain.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
  } else {
    statusBarMain.backgroundColor = undefined;
  }
}

/**
 * 单按钮智能主入口: 按当前工程状态自动做最合理的一步
 */
async function smartActionCommand() {
  const wsDir = getActiveWorkspacePath();
  const st = await computeWorkspaceState(wsDir);

  if (st.phase === 'unintegrated') {
    const pick = await vscode.window.showInformationMessage(
      `检测到当前工程 (${path.basename(wsDir)}) 尚未完整接入 RTT，是否一键自动配置 (rtt_core + CMakeLists.txt + main.c)？`,
      '🚀 一键自动接入',
      '仅打开调参面板',
      '查看三步向导'
    );
    if (pick === '🚀 一键自动接入') {
      await syncCoreCommand();
    } else if (pick === '仅打开调参面板') {
      await openPanelCommand();
    } else if (pick === '查看三步向导') {
      await openWalkthroughCommand();
    }
    return;
  }

  // 若面板已打开，再次点击主按钮时弹出快捷操作菜单；否则直接打开面板并尝试自动连接
  if (currentPanel) {
    await showQuickMenuCommand();
  } else {
    await openPanelCommand();
  }
}

async function showQuickMenuCommand() {
  const wsDir = getActiveWorkspacePath();
  const st = await computeWorkspaceState(wsDir);
  const items = [
    {
      label: '$(flame) 🔨 一键编译 + 热烧录 + 自动重连 RTT (Alt+B)',
      description: '替代 Keil F7+F8：自动增量编译、免断开热烧录并输出 Flash/RAM 占用报告',
      action: 'build_flash'
    },
    {
      label: '$(pulse) 打开内嵌实时调参 & 示波面板',
      description: '在编辑器右侧分屏打开 Ch0 调参 / Ch1 连续流 / Ch2 触发与黑匣子面板',
      action: 'panel'
    },
    {
      label: '$(symbol-variable) 暴露当前光标处 C 变量到 RTT',
      description: '自动检查类型/作用域并在 main.c 生成 RTT_REGISTER_xxx(...)',
      action: 'expose'
    },
    {
      label: '$(graph-line) 📈 自动识别当前光标变量类型并加入波形查看',
      description: '支持 float / int / uint / bool / enum / 数组 / 结构体 / static 变量，自动强转并同步示波器通道名',
      action: 'add_waveform'
    },
    {
      label: `$(list-selection) 📈 管理/清空已加入的波形通道与采样率 (${(st.diag.waveChannels || []).length} 路)`,
      description: '勾选移除波形通道、切换 100Hz~1000Hz 或高速中断同步采样模式',
      action: 'manage_waveform'
    },
    {
      label: '$(eye) 🔍 免重编直接读写全局变量 (Keil Watch 实时内存)',
      description: '从 .elf 符号表检索全部 RAM 变量，通过 SWD AHB-AP 零停机直接读取或修改',
      action: 'live_watch'
    },
    {
      label: '$(pie-chart) 📊 查看 Flash / H7 多区 RAM 透视与 DMA 体检报告',
      description: 'Keil 风格 Code/RO/RW/ZI 统计 + DTCM/AXI_D1/D2 占用 + H7 DMA 陷阱告警',
      action: 'memory'
    },
    {
      label: '$(bug) 🚨 一键 HardFault 死机现场诊断 (定位崩溃源码行)',
      description: '自动读取 CFSR/HFSR/BFAR/MMFAR 与异常栈帧 PC，直接跳转到崩溃的那行 C 代码',
      action: 'hardfault'
    },
    {
      label: '$(shield) 🛡️ 移入 H7 DMA 安全内存段 (AXI SRAM / D2) 或 ITCM 加速',
      description: '为当前光标处的数组/函数添加段属性并自动补全 STM32H7 链接脚本 (.ld)',
      action: 'decorate_section'
    },
    {
      label: '$(new-file) 📁 将当前文件/文件夹加入 CMakeLists.txt',
      description: '自动注入 target_sources 与 target_include_directories (替代 Keil 魔术棒加文件)',
      action: 'add_cmake'
    },
    {
      label: '$(repo-sync) 一键接入 / 更新当前 STM32 工程',
      description: `同步 rtt_core + 自动补全 CMakeLists.txt + 织入 main.c (${st.diag.registeredParams.length} 个已注册参数)`,
      action: 'sync'
    },
    {
      label: '$(plug) 零冲突挂载当前调试会话 (OpenOCD Tcl)',
      description: st.elfPath ? `从 ${path.basename(st.elfPath)} 提取 _SEGGER_RTT 精确地址并开启 19021~19023` : '自动查找 ELF 并挂载',
      action: 'attach'
    },
    {
      label: '$(heart) 🩺 一键检测本机环境 (Python / OpenOCD / GCC)',
      description: '排查队友电脑缺少 OpenOCD、Python 或 ARM GCC 工具链时的快速体检',
      action: 'check_env'
    },
    {
      label: '$(mortar-board) 打开三步快速上手向导',
      description: '查看图文指引与快捷按钮',
      action: 'walkthrough'
    },
    {
      label: '$(globe) 在外部浏览器中打开调参台',
      description: 'http://127.0.0.1:8765',
      action: 'browser'
    },
    {
      label: '$(hubot) 复制 Antigravity MCP 配置',
      description: '用于 AI 自动闭环阶跃实验与参数整定',
      action: 'mcp'
    }
  ];

  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: `STM32 RTT Tuner · 当前工程: ${wsDir ? path.basename(wsDir) : '未打开'} (${st.chipInfo.part})`
  });
  if (!picked) return;
  if (picked.action === 'build_flash') await buildFlashReconnectCommand();
  else if (picked.action === 'panel') await openPanelCommand();
  else if (picked.action === 'expose') await exposeVariableCommand();
  else if (picked.action === 'add_waveform') await addToWaveformCommand();
  else if (picked.action === 'manage_waveform') await manageWaveformCommand();
  else if (picked.action === 'live_watch') await liveWatchVariableCommand();
  else if (picked.action === 'memory') await analyzeMemoryCommand();
  else if (picked.action === 'hardfault') await diagnoseHardFaultCommand();
  else if (picked.action === 'decorate_section') await decorateMemorySectionCommand();
  else if (picked.action === 'add_cmake') await addToCmakeCommand();
  else if (picked.action === 'sync') await syncCoreCommand();
  else if (picked.action === 'attach') await attachRunningDebugger(false);
  else if (picked.action === 'check_env') await checkEnvironmentCommand();
  else if (picked.action === 'walkthrough') await openWalkthroughCommand();
  else if (picked.action === 'browser') {
    const ok = await ensureBridgeServer();
    if (ok) vscode.env.openExternal(vscode.Uri.parse(`http://127.0.0.1:${getConfig().port}`));
  } else if (picked.action === 'mcp') await copyMcpConfigCommand();
}

/**
 * 核心亮点功能: 右键任意 C 变量 -> 自动校验 + 补 volatile + 插入 RTT_REGISTER_xxx(...)
 */
async function exposeVariableCommand() {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !editor.document) {
    vscode.window.showWarningMessage('请先在编辑器中打开 C 源文件（如 Core/Src/main.c）并将光标放在目标变量上');
    return;
  }

  let doc = editor.document;
  let src = doc.getText();
  let pos = editor.selection.active;
  let selectedTxt = doc.getText(editor.selection).trim();

  // 若用户未拖拽选中文本，直接提取光标下的标识符（含 g_pid.kp / cal[2].k / raw4[0] 形式）
  if (!selectedTxt && typeof doc.getWordRangeAtPosition === 'function') {
    const range = doc.getWordRangeAtPosition(pos, /[a-zA-Z_]\w*(?:\[\d+\]|\.[a-zA-Z_]\w*)+|[a-zA-Z_]\w*/);
    if (range) {
      selectedTxt = doc.getText(range).trim();
    }
  }

  // 若在 .h/.hpp 头文件中右键，自动重定向到定义该变量的 .c 源文件，绝不向头文件写入函数定义导致多重定义链接错误
  if (isHeaderFile(doc.uri.fsPath)) {
    const wsDirForHdr = getActiveWorkspacePath();
    let rootSym = (selectedTxt.match(/^([A-Za-z_]\w*)/) || [])[1] || '';
    if (!rootSym) {
      const lineTxt = doc.lineAt(pos.line).text;
      const declInHdr = cHelper.findVariableDeclaration(lineTxt, (lineTxt.match(/\b([A-Za-z_]\w*)\s*(?:\[[^\]]*\])*\s*[;=,]/) || [])[1] || '');
      if (declInHdr) rootSym = declInHdr.name;
    }
    const defPath = (wsDirForHdr && rootSym)
      ? cHelper.findDefiningSourceFile(wsDirForHdr, rootSym, doc.uri.fsPath)
      : null;
    if (!defPath) {
      vscode.window.showWarningMessage(
        `⚠️ 当前文件是头文件 (${path.basename(doc.uri.fsPath)})，无法直接向 .h 文件写入注册函数。请在定义 "${rootSym || '该变量'}" 的 .c 源文件中右键暴露！`
      );
      return;
    }
    doc = await vscode.workspace.openTextDocument(defPath);
    src = doc.getText();
    const defDecl = cHelper.findVariableDeclaration(src, rootSym);
    pos = new vscode.Position(defDecl ? defDecl.lineIndex : 0, 0);
  }

  // v1.3: 数组 / 结构体变量 -> 展开为逐个元素/成员注册
  const agg = cHelper.parseAggregateAtCursor(src, pos.line, selectedTxt, collectIncludedHeaderTexts(doc.uri.fsPath, src));
  if (agg) {
    await exposeAggregateVariable(doc, agg);
    return;
  }

  let info = cHelper.parseVariableAtCursor(src, pos.line, selectedTxt);

  // 若遇到可一键修复的位宽不匹配 (如 double / int16_t / uint16_t)，提供一键修改类型并继续按钮！
  if (!info.ok && info.suggestFixType && typeof info.lineIndex === 'number') {
    const fixLabel = `一键改为 ${info.suggestFixType} 并继续暴露`;
    const choice = await vscode.window.showWarningMessage(info.reason, fixLabel, '取消');
    if (choice !== fixLabel) return;

    const eol = src.includes('\r\n') ? '\r\n' : '\n';
    const lines = src.split(/\r?\n/);
    lines[info.lineIndex] = lines[info.lineIndex].replace(info.cType, info.suggestFixType);
    src = lines.join(eol);
    info = cHelper.parseVariableAtCursor(src, info.lineIndex, info.varName);
  }

  if (!info.ok) {
    vscode.window.showWarningMessage(`⚠️ 无法暴露变量: ${info.reason}`);
    return;
  }

  // 询问 [min, max] 范围 (BOOL 类型无需询问范围，直接 0..1)
  let minVal = info.range.min;
  let maxVal = info.range.max;
  if (info.kind !== 'BOOL') {
    const defaultRangeStr = `${info.range.min}, ${info.range.max}`;
    const inputStr = await vscode.window.showInputBox({
      title: `暴露变量 "${info.varName}" (${info.cType}) 为 RTT 实时可调参数`,
      prompt: '请输入允许在线调节的 [最小值, 最大值] 安全边界（直接按 Enter 采用智能推荐范围）',
      value: defaultRangeStr,
      validateInput: (val) => {
        const parts = String(val || '').split(/[,\s]+/).filter(Boolean).map(Number);
        if (parts.length !== 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) {
          return '请输入两个以逗号分隔的数值，例如: 0, 100';
        }
        if (parts[0] >= parts[1]) {
          return '最小值必须小于最大值';
        }
        return null;
      }
    });
    if (inputStr === undefined) return; // 用户按 Esc 取消
    const parts = inputStr.split(/[,\s]+/).filter(Boolean).map(Number);
    minVal = parts[0];
    maxVal = parts[1];
  }

  // 自动检测文件中是否已有回调函数 (如 On_Param_Changed)
  const cbs = cHelper.detectCallbacksInFile(src);
  const cbName = cbs.length > 0 ? cbs[0] : 'NULL';
  const regLine = cHelper.formatRegisterLine(info, minVal, maxVal, cbName, '  ');

  // 1. 若不是结构体成员且声明行缺少 volatile，自动补上 volatile
  let updatedSrc = src;
  if (!info.isStructMember && !info.isVolatile && typeof info.lineIndex === 'number') {
    updatedSrc = cHelper.ensureVolatileOnLine(updatedSrc, info.lineIndex);
  }

  // 判断当前文件是否为 main.c (或包含 main 函数)；若用户在其他 .c 文件 (如 foc.c / pid.c) 右键全局变量，
  // 自动在当前文件补 volatile，并把 extern + RTT_REGISTER_xxx 写入工程的 main.c！
  const wsDir = getActiveWorkspacePath();
  const diag = cHelper.inspectWorkspace(wsDir);
  const isCurrentMain = /\bmain\s*\(/.test(cHelper.stripCommentsAndStrings(updatedSrc)) ||
    (diag.mainFile && path.resolve(doc.uri.fsPath) === path.resolve(diag.mainFile));

  if (!isCurrentMain && diag.mainFile && fs.existsSync(diag.mainFile)) {
    if (info.isStatic) {
      vscode.window.showWarningMessage(
        `⚠️ 变量 "${info.varName}" 在 ${path.basename(doc.uri.fsPath)} 中带有 static 修饰，无法在 main.c 中通过 extern 引用。请先去掉 static 修饰后再右键暴露。`
      );
      return;
    }
    if (updatedSrc !== src) {
      const fullRangeCur = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
      const editCur = new vscode.WorkspaceEdit();
      editCur.replace(doc.uri, fullRangeCur, updatedSrc);
      await vscode.workspace.applyEdit(editCur);
      await doc.save();
    }
    const mainDoc = await vscode.workspace.openTextDocument(diag.mainFile);
    let mainTxt = mainDoc.getText();
    const cbsMain = cHelper.detectCallbacksInFile(mainTxt);
    const cbMain = cbsMain.length > 0 ? cbsMain[0] : 'NULL';
    const regLineMain = cHelper.formatRegisterLine(info, minVal, maxVal, cbMain, '  ');
    if (!info.isStructMember) {
      mainTxt = cHelper.injectExternDeclaration(mainTxt, info.cType, info.varName);
    }
    const insMain = cHelper.insertRegisterMacro(mainTxt, regLineMain, info.varName);
    const fullRangeMain = new vscode.Range(mainDoc.positionAt(0), mainDoc.positionAt(mainDoc.getText().length));
    const editMain = new vscode.WorkspaceEdit();
    editMain.replace(mainDoc.uri, fullRangeMain, insMain.content);
    await vscode.workspace.applyEdit(editMain);
    await mainDoc.save();
    const shownEditor = await vscode.window.showTextDocument(mainDoc, vscode.ViewColumn.One);
    const tLine = Math.min(insMain.lineIndex, mainDoc.lineCount - 1);
    const lRange = mainDoc.lineAt(tLine).range;
    shownEditor.selection = new vscode.Selection(lRange.start, lRange.end);
    shownEditor.revealRange(lRange, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    await updateStatusBarState();
    vscode.window.showInformationMessage(
      `✅ 已跨文件暴露变量 "${info.varName}" 并自动在 main.c 添加 extern 与 ${regLineMain.trim()}`
    );
    return;
  }

  // 2. 插入或更新 RTT_REGISTER_xxx(...) 并自动确保头文件/Init/Poll 存在
  const ins = cHelper.insertRegisterMacro(updatedSrc, regLine, info.varName);

  // 3. 应用编辑并保存文档
  const fullRange = new vscode.Range(
    doc.positionAt(0),
    doc.positionAt(doc.getText().length)
  );
  const edit = new vscode.WorkspaceEdit();
  edit.replace(doc.uri, fullRange, ins.content);
  await vscode.workspace.applyEdit(edit);
  await doc.save();

  // 4. 将光标滚动并高亮到新插入的 RTT_REGISTER_xxx 行
  const shownSelf = (doc === editor.document)
    ? editor
    : await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
  const targetLine = Math.min(ins.lineIndex, doc.lineCount - 1);
  const lineRange = doc.lineAt(targetLine).range;
  shownSelf.selection = new vscode.Selection(lineRange.start, lineRange.end);
  shownSelf.revealRange(lineRange, vscode.TextEditorRevealType.InCenterIfOutsideViewport);

  await updateStatusBarState();
  const actionVerb = ins.updatedExisting ? '已更新' : '已自动注册';
  vscode.window.showInformationMessage(
    `✅ ${actionVerb} RTT 参数 "${info.varName}": ${regLine.trim()}（重新编译烧录后即可在面板中实时拖动）`
  );
}

/**
 * 读取当前 C 文件 #include "xxx.h" 引用的工程内头文件 (再展开一层), 用于解析 typedef struct 与 #define 维度
 */
function collectIncludedHeaderTexts(filePath, src) {
  const wsDir = getActiveWorkspacePath();
  if (!wsDir) return [];
  const skip = new Set(['build', '.git', 'Drivers', 'Middlewares', 'node_modules', '.vscode', '.agents']);
  const index = new Map();
  (function walk(dir, depth) {
    if (depth > 5) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!skip.has(e.name) && !e.name.startsWith('_backup')) walk(path.join(dir, e.name), depth + 1);
      } else if (/\.h$/i.test(e.name) && !index.has(e.name)) {
        index.set(e.name, path.join(dir, e.name));
      }
    }
  })(wsDir, 0);

  const texts = [];
  const seen = new Set();
  const queue = [{ text: src, dir: path.dirname(filePath), level: 0 }];
  while (queue.length > 0 && texts.length < 40) {
    const cur = queue.shift();
    const re = /^[ \t]*#[ \t]*include[ \t]*"([^"]+)"/gm;
    let m;
    while ((m = re.exec(cur.text)) !== null) {
      const local = path.join(cur.dir, m[1]);
      const hit = fs.existsSync(local) ? local : index.get(path.basename(m[1]));
      if (!hit || seen.has(hit)) continue;
      seen.add(hit);
      try {
        const t = fs.readFileSync(hit, 'utf8');
        texts.push(t);
        if (cur.level < 1) queue.push({ text: t, dir: path.dirname(hit), level: cur.level + 1 });
      } catch (_) {}
    }
  }
  return texts;
}

/**
 * 数组 / 结构体变量: 多选要暴露的元素或成员 -> 生成 RTT_REGISTER_xxx 行。
 * - 变量在 main.c: 直接插入 main.c 的注册区
 * - 变量在其他 .c (含 static): 在该文件末尾生成 RTT_Register_<文件名>() 并由 main.c 在 RTT_Param_Init() 之后调用
 */
async function exposeAggregateVariable(editorOrDoc, agg) {
  const doc = editorOrDoc.document || editorOrDoc;
  if (!agg.ok) {
    vscode.window.showWarningMessage(`⚠️ 无法暴露 "${agg.varName}": ${agg.reason}`);
    return;
  }
  const okLeaves = agg.leaves.filter(l => l.ok);
  const badLeaves = agg.leaves.filter(l => !l.ok);
  if (okLeaves.length === 0) {
    const why = badLeaves.length > 0 ? badLeaves[0].reason : '没有可注册的标量成员';
    vscode.window.showWarningMessage(`⚠️ "${agg.varName}" 中没有可直接注册的元素: ${why}`);
    return;
  }

  const MAX_PICK = 64;
  const items = okLeaves.map((l, i) => ({
    label: l.expr,
    description: `${l.cType} → ${l.macro}`,
    picked: i < 32,
    leaf: l
  }));
  const dimsTxt = agg.dims.length ? agg.dims.map(d => `[${d}]`).join('') : '';
  const picked = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    title: `暴露 ${agg.baseType} ${agg.varName}${dimsTxt} (共 ${okLeaves.length} 个可注册元素${badLeaves.length ? `，${badLeaves.length} 个类型不支持已跳过` : ''})`,
    placeHolder: '勾选要在 RTT 面板中实时查看/调节的元素 (固件注册表上限 64 项)'
  });
  if (!picked || picked.length === 0) return;
  if (picked.length > MAX_PICK) {
    vscode.window.showWarningMessage(`一次最多注册 ${MAX_PICK} 项 (固件 RTT_MAX_PARAM_COUNT=64)，请减少勾选`);
    return;
  }
  // 固件注册表总共只有 64 项: 累计 (含其他文件里已注册的) 超出时, 多出的项会注册失败且不会在网页出现, 且没有任何提示
  {
    const already = new Set(cHelper.inspectWorkspace(getActiveWorkspacePath()).registeredParams);
    const fresh = picked.filter(p => !already.has(p.leaf.expr)).length;
    if (already.size + fresh > MAX_PICK) {
      vscode.window.showWarningMessage(
        `工程中已注册 ${already.size} 项，再加 ${fresh} 项会超过固件上限 ${MAX_PICK} (RTT_MAX_PARAM_COUNT)，超出的项不会出现在面板中。请减少勾选，或在 rtt_param_parser.h 中调大该宏`);
      return;
    }
  }

  // 每种类型只问一次范围
  const ranges = {};
  for (const kind of [...new Set(picked.map(p => p.leaf.kind))]) {
    if (kind === 'BOOL') { ranges[kind] = [0, 1]; continue; }
    let def = cHelper.suggestRange(agg.varName, kind, null);
    if (/adc|dma|raw|acc/i.test(agg.varName)) def = { min: 0, max: kind === 'FLOAT' ? 4095 : 4095 * 4096 };
    const input = await vscode.window.showInputBox({
      title: `${agg.varName} 中 ${kind} 类型元素的允许范围 [最小值, 最大值]`,
      prompt: '网页滑块的安全边界，超出范围的写入会被固件拒绝 (直接回车使用推荐值)',
      value: `${def.min}, ${def.max}`,
      validateInput: (val) => {
        const p = String(val || '').split(/[,\s]+/).filter(Boolean).map(Number);
        if (p.length !== 2 || !p.every(Number.isFinite)) return '请输入两个数值，例如: 0, 4095';
        return p[0] < p[1] ? null : '最小值必须小于最大值';
      }
    });
    if (input === undefined) return;
    const p = input.split(/[,\s]+/).filter(Boolean).map(Number);
    ranges[kind] = [p[0], p[1]];
  }

  const regLines = picked.map(p => cHelper.formatRegisterLine(
    { kind: p.leaf.kind, varName: p.leaf.expr }, ranges[p.leaf.kind][0], ranges[p.leaf.kind][1], 'NULL', '  '));

  const wsDir = getActiveWorkspacePath();
  const diag = cHelper.inspectWorkspace(wsDir);
  const curSrc = doc.getText();
  const isMain = /\bmain\s*\(/.test(cHelper.stripCommentsAndStrings(curSrc)) ||
    (diag.mainFile && path.resolve(doc.uri.fsPath) === path.resolve(diag.mainFile));

  const replaceAll = async (d, text) => {
    const e = new vscode.WorkspaceEdit();
    e.replace(d.uri, new vscode.Range(d.positionAt(0), d.positionAt(d.getText().length)), text);
    await vscode.workspace.applyEdit(e);
    await d.save();
  };

  if (isMain) {
    let txt = curSrc;
    for (let i = 0; i < regLines.length; i++) {
      txt = cHelper.insertRegisterMacro(txt, regLines[i], picked[i].leaf.expr).content;
    }
    await replaceAll(doc, txt);
  } else {
    if (!diag.mainFile || !fs.existsSync(diag.mainFile)) {
      vscode.window.showWarningMessage('未找到工程的 main.c，无法插入注册函数调用');
      return;
    }
    const fnName = cHelper.registerFunctionNameForFile(doc.uri.fsPath);
    const isCpp = cHelper.isCppSourceFile(doc.uri.fsPath);
    await replaceAll(doc, cHelper.upsertFileRegisterFunction(curSrc, fnName, regLines, isCpp).content);
    const mainDoc = await vscode.workspace.openTextDocument(diag.mainFile);
    const mres = cHelper.ensureMainCallsRegisterFunction(mainDoc.getText(), fnName);
    if (mres.changed) await replaceAll(mainDoc, mres.content);
  }

  await updateStatusBarState();
  const where = isMain ? 'main.c' : `${path.basename(doc.uri.fsPath)} 末尾的 ${cHelper.registerFunctionNameForFile(doc.uri.fsPath)}() (已在 main.c 的 RTT_Param_Init 之后调用)`;
  const skipped = badLeaves.length ? `；跳过 ${badLeaves.length} 个不支持的成员 (${badLeaves.slice(0, 3).map(b => b.expr).join(', ')}${badLeaves.length > 3 ? ' …' : ''})` : '';
  const volNote = agg.isVolatile ? '' : `；⚠ ${agg.varName} 未声明 volatile，Release(-Os) 下通过面板写入的值可能被编译器优化掉，建议加上 volatile`;
  const pick = await vscode.window.showInformationMessage(
    `✅ 已注册 ${picked.length} 个元素 (${picked[0].leaf.expr} …) 到 ${where}${skipped}${volNote}。重新编译烧录后即可在面板中查看`,
    '🔨 编译并烧录 (Alt+B)'
  );
  if (pick) await buildFlashReconnectCommand();
}

/**
 * 通过 VS Code TextDocument + WorkspaceEdit 无冲突写入并保存任意文件
 */
async function replaceDocumentFile(filePath, newContent) {
  const d = await vscode.workspace.openTextDocument(filePath);
  if (d.getText() === newContent) return false;
  const edit = new vscode.WorkspaceEdit();
  edit.replace(d.uri, new vscode.Range(d.positionAt(0), d.positionAt(d.getText().length)), newContent);
  await vscode.workspace.applyEdit(edit);
  await d.save();
  return true;
}

/**
 * 将最新的波形通道配置同步应用到工程中的所有关联 .c 文件与 main.c，并实时推送通道名给网关与网页示波器
 */
async function applyWaveformConfigToWorkspace(wsDir, mainFilePath, prevConfig, nextConfig) {
  const normRel = (p) => String(p || '').replace(/\\/g, '/');
  const mainRel = wsDir
    ? normRel(path.relative(wsDir, mainFilePath))
    : path.basename(mainFilePath);

  const extRelSet = new Set();
  for (const ch of [...(prevConfig.channels || []), ...(nextConfig.channels || [])]) {
    const f = normRel(ch.file || mainRel);
    if (f && f !== mainRel) extRelSet.add(f);
  }

  const nextExtFiles = [...new Set(
    (nextConfig.channels || []).map(c => normRel(c.file || mainRel)).filter(f => f && f !== mainRel)
  )];
  for (const relFile of extRelSet) {
    const absFile = wsDir ? path.resolve(wsDir, relFile) : path.resolve(path.dirname(mainFilePath), relFile);
    if (!fs.existsSync(absFile)) continue;
    const fileItems = (nextConfig.channels || []).filter(c => normRel(c.file || mainRel) === relFile);
    const fnName = cHelper.waveFillFunctionNameForFile(relFile, nextExtFiles);
    const doc = await vscode.workspace.openTextDocument(absFile);
    const up = cHelper.upsertFileWaveformFill(doc.getText(), fnName, fileItems, cHelper.isCppSourceFile(absFile));
    if (up.changed) {
      await replaceDocumentFile(absFile, up.content);
    }
  }

  const mainDoc = await vscode.workspace.openTextDocument(mainFilePath);
  const isFreeRTOS = cHelper.detectFreeRTOS(wsDir, mainDoc.getText());
  const mUp = cHelper.upsertMainWaveformCode(mainDoc.getText(), nextConfig, mainRel, { isFreeRTOS });
  if (mUp.changed) {
    await replaceDocumentFile(mainFilePath, mUp.content);
  }

  // FreeRTOS 工程: 不往 main.c 调度器之后的死 while(1) 插轮询，改为同步到 freertos.c 的 StartDefaultTask
  let freeRtosNote = '';
  if (isFreeRTOS) {
    const hasChannels = Array.isArray(nextConfig.channels) && nextConfig.channels.length > 0;
    const wantPoll = hasChannels && nextConfig.mode !== 'isr';
    const frFile = cHelper.locateFreeRTOSFile(wsDir);
    if (frFile && fs.existsSync(frFile)) {
      const frDoc = await vscode.workspace.openTextDocument(frFile);
      const frRes = cHelper.injectFreeRTOSPolling(frDoc.getText(), {
        includeParamPoll: true,
        includeWavePoll: wantPoll,
        removeWavePoll: !wantPoll,
        isCpp: cHelper.isCppSourceFile(frFile)
      });
      if (frRes.changed) {
        await replaceDocumentFile(frFile, frRes.content);
      }
      if (wantPoll) {
        if (frRes.needsManualTaskCall) {
          const snippet = 'extern void RTT_Param_Poll(void);\nextern void RTT_Waveform_AutoPoll(void);\nRTT_Param_Poll();\nRTT_Waveform_AutoPoll();';
          await vscode.env.clipboard.writeText(snippet);
          freeRtosNote = `；检测到 FreeRTOS 自定义任务框架，已复制任务调用片段到剪贴板，请粘贴到 1ms~5ms 任务循环内`;
        } else if (frRes.slowWarning) {
          freeRtosNote = `；已注入 ${path.basename(frFile)} 的 StartDefaultTask（检测到 osDelay(${frRes.delayMs}) 较慢，建议改为 osDelay(1) 提升波形刷新率）`;
        } else if (frRes.injected) {
          freeRtosNote = `；已自动同步轮询入口到 FreeRTOS 任务 (${path.basename(frFile)})`;
        }
      }
    } else if (wantPoll) {
      const snippet = 'extern void RTT_Param_Poll(void);\nextern void RTT_Waveform_AutoPoll(void);\nRTT_Param_Poll();\nRTT_Waveform_AutoPoll();';
      await vscode.env.clipboard.writeText(snippet);
      freeRtosNote = '；检测到 FreeRTOS 且未找到 freertos.c，已复制任务调用片段到剪贴板，请放入机器人低优先级任务循环中';
    }
  }

  await updateStatusBarState();
  const cfg = getConfig();
  if (wsDir && await checkPortOpen(cfg.port)) {
    await sendWsActions(cfg.port, [{ type: 'set_workspace', path: wsDir }]);
  }
  return { isFreeRTOS, freeRtosNote };
}

/**
 * 核心新功能 (v1.4): 右键任意 C 变量 / 数组 / 结构体 / 成员 -> 自动识别类型并一键加入 Ch1 波形查看
 */
async function addToWaveformCommand() {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !editor.document) {
    vscode.window.showWarningMessage('请先打开 C 源文件并将光标放在要查看波形的变量、数组或结构体上右键');
    return;
  }

  const doc = editor.document;
  let curFilePath = doc.uri.fsPath;
  let src = doc.getText();
  const pos = editor.selection.active;
  let selectedTxt = doc.getText(editor.selection).trim();

  if (!selectedTxt && typeof doc.getWordRangeAtPosition === 'function') {
    const range = doc.getWordRangeAtPosition(
      pos,
      /[a-zA-Z_]\w*(?:->[a-zA-Z_]\w*)?(?:\[\d+\]|\.[a-zA-Z_]\w*)*|[a-zA-Z_]\w*/
    );
    if (range) {
      selectedTxt = doc.getText(range).trim();
    }
  }

  const extraHeaders = collectIncludedHeaderTexts(curFilePath, src);
  const parsed = cHelper.parseWaveformTargetAtCursor(src, pos.line, selectedTxt, extraHeaders);
  if (!parsed.ok) {
    const pick = await vscode.window.showWarningMessage(
      `⚠️ ${parsed.reason}`,
      '⚙️ 管理已有波形通道'
    );
    if (pick === '⚙️ 管理已有波形通道') await manageWaveformCommand();
    return;
  }

  const wsDir = getActiveWorkspacePath();
  let diag = cHelper.inspectWorkspace(wsDir);
  if (isHeaderFile(curFilePath)) {
    const firstRoot = String(parsed.varName || '').split(',')[0].trim();
    const rootSym = (firstRoot.match(/^([A-Za-z_]\w*)/) || [])[1] || '';
    const defPath = (wsDir && rootSym)
      ? cHelper.findDefiningSourceFile(wsDir, rootSym, curFilePath)
      : null;
    if (!defPath) {
      vscode.window.showWarningMessage(
        `⚠️ 当前文件是头文件 (${path.basename(curFilePath)})，无法直接向 .h 写入波形采样函数。请在定义 "${rootSym || '该变量'}" 的 .c 源文件中右键加入波形！`
      );
      return;
    }
    curFilePath = defPath;
    try { src = fs.readFileSync(curFilePath, 'utf8'); } catch (_) {}
  }

  const isCurMain = /\bmain\s*\(/.test(cHelper.stripCommentsAndStrings(src)) ||
    (diag.mainFile && path.resolve(curFilePath) === path.resolve(diag.mainFile));
  const mainFilePath = isCurMain ? curFilePath : diag.mainFile;

  if (!mainFilePath || !fs.existsSync(mainFilePath)) {
    vscode.window.showWarningMessage('未在工程中找到 main.c，无法织入波形轮询入口');
    return;
  }

  // 若工程尚未导入 rtt_core 驱动库，提供一键自动导入再继续
  if (wsDir && diag.isStm32Project && !diag.hasRttCore) {
    const syncPick = await vscode.window.showInformationMessage(
      `检测到工程 (${path.basename(wsDir)}) 尚未导入 rtt_core 波形驱动库，是否先自动导入并配置 CMakeLists.txt？`,
      '🚀 自动导入并继续加入波形',
      '仅写入波形代码'
    );
    if (!syncPick) return;
    if (syncPick === '🚀 自动导入并继续加入波形') {
      const cfg = getConfig();
      const syncScript = path.join(cfg.rootPath, 'scripts', 'sync_to_project.py');
      if (fs.existsSync(syncScript)) {
        await new Promise((resolve) => {
          cp.execFile(
            cfg.pythonPath,
            [syncScript, '--project', wsDir, '--apply', '--patch-cmake'],
            { cwd: cfg.rootPath, windowsHide: true },
            () => resolve()
          );
        });
        diag = cHelper.inspectWorkspace(wsDir);
      }
    }
  }

  const normRel = (p) => String(p || '').replace(/\\/g, '/');
  const curRel = wsDir ? normRel(path.relative(wsDir, curFilePath)) : path.basename(curFilePath);
  const mainDoc = await vscode.workspace.openTextDocument(mainFilePath);
  const prevConfig = cHelper.readWaveformConfig(mainDoc.getText());
  const existingKeys = new Map();
  prevConfig.channels.forEach((c, idx) => {
    existingKeys.set(`${normRel(c.file)}::${c.expr}`, idx);
  });

  let candidates = [];
  let skippedInfo = '';

  if (!parsed.isAggregate) {
    const key = `${curRel}::${parsed.item.expr}`;
    if (existingKeys.has(key)) {
      const chIdx = existingKeys.get(key);
      const act = await vscode.window.showInformationMessage(
        `📈 "${parsed.item.expr}" (${parsed.item.cType}) 已经在波形通道 CH${chIdx} 中！`,
        '🔨 编译并烧录 (Alt+B)',
        '📊 打开示波面板',
        '⚙️ 管理/移除通道'
      );
      if (act === '🔨 编译并烧录 (Alt+B)') await buildFlashReconnectCommand();
      else if (act === '📊 打开示波面板') await openPanelCommand();
      else if (act === '⚙️ 管理/移除通道') await manageWaveformCommand();
      return;
    }
    candidates = [parsed.item];
  } else {
    const okLeaves = parsed.leaves.filter(l => l.ok);
    const badLeaves = parsed.leaves.filter(l => !l.ok);
    if (okLeaves.length === 0) {
      const why = badLeaves.length > 0 ? badLeaves[0].reason : '没有可转为数值波形的标量成员';
      vscode.window.showWarningMessage(`⚠️ "${parsed.varName}" 中没有可观测的数值通道: ${why}`);
      return;
    }
    if (badLeaves.length > 0) {
      skippedInfo = `（跳过 ${badLeaves.length} 个指针/非标量成员）`;
    }
    const remain = Math.max(0, cHelper.MAX_WAVEFORM_CHANNELS - prevConfig.channels.length);
    let autoPickBudget = Math.min(8, remain);
    const qpItems = okLeaves.map((leaf) => {
      const key = `${curRel}::${leaf.expr}`;
      const existIdx = existingKeys.has(key) ? existingKeys.get(key) : -1;
      const shouldPick = existIdx < 0 && autoPickBudget > 0;
      if (shouldPick) autoPickBudget--;
      return {
        label: leaf.expr,
        description: existIdx >= 0 ? `${leaf.desc} · ✓ 已在 CH${existIdx}` : leaf.desc,
        picked: shouldPick,
        existIdx,
        leaf
      };
    });
    const dimsTxt = (parsed.dims && parsed.dims.length) ? parsed.dims.map(d => `[${d}]`).join('') : '';
    const picked = await vscode.window.showQuickPick(qpItems, {
      canPickMany: true,
      title: `📈 加入波形查看: ${parsed.baseType} ${parsed.varName}${dimsTxt} (当前已用 ${prevConfig.channels.length}/${cHelper.MAX_WAVEFORM_CHANNELS} 路)`,
      placeHolder: '勾选要加入 Ch1 高速示波器的元素/成员（整数/布尔/双精度将自动强转为 float）'
    });
    if (!picked || picked.length === 0) return;
    candidates = picked.filter(p => p.existIdx < 0).map(p => p.leaf);
    if (candidates.length === 0) {
      vscode.window.showInformationMessage('所选元素均已在波形通道列表中，无需重复添加');
      return;
    }
  }

  if (prevConfig.channels.length + candidates.length > cHelper.MAX_WAVEFORM_CHANNELS) {
    const pick = await vscode.window.showWarningMessage(
      `当前已有 ${prevConfig.channels.length} 路波形，再加 ${candidates.length} 路将超过单帧上限 ${cHelper.MAX_WAVEFORM_CHANNELS} 路 (RTT_WAVEFORM_MAX_CHANNELS=16)。`,
      '⚙️ 先清理已有波形通道',
      '取消'
    );
    if (pick === '⚙️ 先清理已有波形通道') await manageWaveformCommand();
    return;
  }

  // 首次启用自动波形托管时，检查工程中是否已有手写 RTT_SEND_JUSTFLOAT 调用，防止 Ch1 帧长冲突
  if (prevConfig.channels.length === 0 && wsDir) {
    const manualHits = cHelper.scanManualJustFloatCalls(wsDir);
    if (manualHits.length > 0) {
      const h0 = manualHits[0];
      const sameFile = manualHits.length === 1 &&
        path.resolve(h0.file) === path.resolve(curFilePath) &&
        h0.macro === 'RTT_SEND_JUSTFLOAT';
      const opts = sameFile
        ? ['追加到现有手写 RTT_SEND_JUSTFLOAT 中 (保持原采样率)', '改由插件自动托管波形 (注释旧手写调用)', '取消']
        : ['改由插件自动托管波形 (自动注释旧手写调用，防通道错位)', '取消'];
      const choice = await vscode.window.showWarningMessage(
        `检测到 ${path.basename(h0.file)}:${h0.line} 已有手写 ${h0.macro}(...) 调用。同一个 RTT Ch1 通道不能混发两种不同长度的帧，请选择处理方式：`,
        ...opts
      );
      if (!choice || choice === '取消') return;
      if (choice.startsWith('追加到现有手写')) {
        const curDoc = await vscode.workspace.openTextDocument(curFilePath);
        const appRes = cHelper.appendExprsToManualJustFloat(curDoc.getText(), candidates.map(c => c.readExpr));
        if (appRes.exceeded) {
          vscode.window.showWarningMessage(`追加后超过 ${cHelper.MAX_WAVEFORM_CHANNELS} 路上限，未修改`);
          return;
        }
        if (appRes.changed) {
          await replaceDocumentFile(curFilePath, appRes.content);
          await updateStatusBarState();
          const cfg = getConfig();
          if (await checkPortOpen(cfg.port)) {
            await sendWsActions(cfg.port, [{ type: 'set_workspace', path: wsDir }]);
          }
        }
        const act = await vscode.window.showInformationMessage(
          `📈 已将 ${candidates.map(c => c.expr).join(', ')} 追加到 ${path.basename(curFilePath)} 的 RTT_SEND_JUSTFLOAT(...) 中（共 ${appRes.totalChannels} 路）！`,
          '🔨 编译并烧录 (Alt+B)',
          '📊 打开示波面板'
        );
        if (act === '🔨 编译并烧录 (Alt+B)') await buildFlashReconnectCommand();
        else if (act === '📊 打开示波面板') await openPanelCommand();
        return;
      }
      // 注释所有旧手写调用
      const uniqueFiles = [...new Set(manualHits.map(h => h.file))];
      for (const mf of uniqueFiles) {
        const md = await vscode.workspace.openTextDocument(mf);
        const cm = cHelper.commentOutManualJustFloat(md.getText());
        if (cm.changed) await replaceDocumentFile(mf, cm.content);
      }
    }
  }

  const usedLabels = new Set(prevConfig.channels.map(c => c.label || c.expr));
  const newChannels = prevConfig.channels.slice();
  const addedSummary = [];
  const fileStem = path.basename(curFilePath, path.extname(curFilePath));

  for (const it of candidates) {
    let label = it.label || it.expr;
    if (usedLabels.has(label)) {
      label = `${fileStem}:${label}`;
    }
    usedLabels.add(label);
    const chIdx = newChannels.length;
    newChannels.push({
      expr: it.expr,
      label,
      cType: it.cType,
      needsCast: it.needsCast,
      readExpr: it.readExpr,
      file: curRel
    });
    addedSummary.push(`CH${chIdx}=${label} (${it.cType}${it.needsCast ? '→float' : ''})`);
  }

  const nextConfig = Object.assign({}, prevConfig, { channels: newChannels });
  const applyRes = await applyWaveformConfigToWorkspace(wsDir, mainFilePath, prevConfig, nextConfig);
  const rtNote = (applyRes && applyRes.freeRtosNote) ? applyRes.freeRtosNote : '';

  const brief = addedSummary.length <= 3
    ? addedSummary.join('，')
    : `${addedSummary.slice(0, 2).join('，')} 等 ${addedSummary.length} 路`;
  const act = await vscode.window.showInformationMessage(
    `📈 已加入波形查看: ${brief}${skippedInfo}（当前共 ${newChannels.length}/${cHelper.MAX_WAVEFORM_CHANNELS} 路，通道名已自动同步至示波器${rtNote}）`,
    '🔨 编译并烧录 (Alt+B)',
    '📊 打开示波面板',
    '⚙️ 管理通道/采样率'
  );
  if (act === '🔨 编译并烧录 (Alt+B)') await buildFlashReconnectCommand();
  else if (act === '📊 打开示波面板') await openPanelCommand();
  else if (act === '⚙️ 管理通道/采样率') await manageWaveformCommand();
}

/**
 * 管理已加入的自动波形通道：勾选增删通道、切换采样频率或高速中断同步模式、一键清空还原
 */
async function manageWaveformCommand() {
  const wsDir = getActiveWorkspacePath();
  const diag = cHelper.inspectWorkspace(wsDir);
  if (!diag.mainFile || !fs.existsSync(diag.mainFile)) {
    vscode.window.showWarningMessage('当前工程未找到 main.c');
    return;
  }
  const mainDoc = await vscode.workspace.openTextDocument(diag.mainFile);
  const prevConfig = cHelper.readWaveformConfig(mainDoc.getText());
  if (prevConfig.channels.length === 0) {
    vscode.window.showInformationMessage(
      '当前尚无自动托管的波形通道。请在任意 .c 文件中右键变量，选择「📈 [RTT] 自动识别变量类型并加入波形查看」！'
    );
    return;
  }

  const modeDesc = prevConfig.mode === 'isr'
    ? `中断同步采样 (1/${prevConfig.isrDiv} 分频)`
    : `主循环 ${prevConfig.hz} Hz (${Math.max(1, Math.round(1000 / prevConfig.hz))} ms)`;
  const previewNames = prevConfig.channels.slice(0, 4).map((c, i) => `CH${i}:${c.label}`).join(' · ') +
    (prevConfig.channels.length > 4 ? ` …` : '');

  const topChoice = await vscode.window.showQuickPick([
    {
      label: `$(checklist) 勾选保留 / 移除波形通道 (当前 ${prevConfig.channels.length}/${cHelper.MAX_WAVEFORM_CHANNELS} 路)`,
      description: previewNames,
      action: 'select_channels'
    },
    {
      label: `$(dashboard) 切换波形采样率 / 中断同步模式`,
      description: `当前: ${modeDesc}`,
      action: 'change_rate'
    },
    {
      label: `$(trash) 一键清空全部波形通道并还原干净源码`,
      description: '自动清理 RTT_WaveFill_* 与 RTT_Waveform_Auto* 生成代码',
      action: 'clear_all'
    }
  ], {
    title: '📈 RTT 波形通道与采样配置管理',
    placeHolder: '选择要执行的操作'
  });
  if (!topChoice) return;

  if (topChoice.action === 'clear_all') {
    const nextConfig = Object.assign({}, prevConfig, { channels: [] });
    await applyWaveformConfigToWorkspace(wsDir, diag.mainFile, prevConfig, nextConfig);
    vscode.window.showInformationMessage('🧹 已清空全部自动波形通道，并移除工程内生成的采样代码。');
    return;
  }

  if (topChoice.action === 'select_channels') {
    const items = prevConfig.channels.map((ch, idx) => ({
      label: `CH${idx}: ${ch.label}`,
      description: `${ch.cType}${ch.needsCast ? ' → (float)' : ''} · 来自 ${ch.file}`,
      picked: true,
      ch
    }));
    const kept = await vscode.window.showQuickPick(items, {
      canPickMany: true,
      title: '勾选要保留的波形通道（取消勾选即移除；全部取消则彻底清理生成代码）',
      placeHolder: '按 Enter 确认更新'
    });
    if (!kept) return;
    const nextConfig = Object.assign({}, prevConfig, { channels: kept.map(k => k.ch) });
    await applyWaveformConfigToWorkspace(wsDir, diag.mainFile, prevConfig, nextConfig);
    vscode.window.showInformationMessage(
      kept.length > 0
        ? `✅ 已更新波形通道列表（当前共 ${kept.length} 路：${kept.map((k, i) => `CH${i}=${k.ch.label}`).join(', ')}）`
        : '🧹 已移除全部波形通道并清理生成代码'
    );
    return;
  }

  if (topChoice.action === 'change_rate') {
    const ratePick = await vscode.window.showQuickPick([
      { label: '1000 Hz (每 1ms 采样，主循环零中断开销 · 推荐)', mode: 'poll', hz: 1000 },
      { label: '500 Hz (每 2ms 采样，适合多通道或无线调试器)', mode: 'poll', hz: 500 },
      { label: '200 Hz (每 5ms 采样，适合母线电压/温度中速观测)', mode: 'poll', hz: 200 },
      { label: '100 Hz (每 10ms 采样，低带宽长时间记录)', mode: 'poll', hz: 100 },
      { label: '⚡ 高速中断同步模式 (生成分频入口供放入定时器/ADC 中断内调用)', mode: 'isr', hz: 1000 }
    ], {
      title: '选择 Ch1 波形采样率与触发方式',
      placeHolder: `当前: ${modeDesc}`
    });
    if (!ratePick) return;

    let isrDiv = prevConfig.isrDiv || 10;
    if (ratePick.mode === 'isr') {
      const divInput = await vscode.window.showInputBox({
        title: '设置中断分频系数 (例如 68kHz 中断填 10 → 6.8kHz 波形采样)',
        prompt: '每次在中断中调用 RTT_Waveform_AutoPoll() 时，每 N 次发送一帧 JustFloat 波形',
        value: String(isrDiv),
        validateInput: (v) => (/^\d+$/.test(String(v || '').trim()) && Number(v) >= 1 && Number(v) <= 100000)
          ? null : '请输入 1 ~ 100000 之间的正整数'
      });
      if (divInput === undefined) return;
      isrDiv = Number(divInput.trim());
    }

    const nextConfig = Object.assign({}, prevConfig, {
      mode: ratePick.mode,
      hz: ratePick.hz,
      isrDiv
    });
    await applyWaveformConfigToWorkspace(wsDir, diag.mainFile, prevConfig, nextConfig);

    if (ratePick.mode === 'isr') {
      const snippet = 'extern void RTT_Waveform_AutoPoll(void);\nRTT_Waveform_AutoPoll();';
      await vscode.env.clipboard.writeText(snippet);
      vscode.window.showInformationMessage(
        `⚡ 已切换为中断同步采样 (1/${isrDiv} 分频)，调用代码片段已复制到剪贴板，粘贴到控制/ADC 中断内即可！`
      );
    } else {
      vscode.window.showInformationMessage(`✅ 已切换为主循环自动采样: ${ratePick.hz} Hz`);
    }
  }
}

/**
 * 挂载入口: 合并并发调用。F5 时 resolveDebugConfiguration 与 onDidStartDebugSession 两个钩子会先后触发,
 * 若各自独立运行 rtt_attach.py, 两个 Python 进程会同时对同一个 OpenOCD 做 rtt stop/setup/start, 互相打断。
 */
function attachRunningDebugger(silent = false, sessionConfig = null, waitForSession = false) {
  if (attachInFlight) {
    if (!silent) vscode.window.showInformationMessage('RTT 正在挂载中，请稍候…');
    return attachInFlight;
  }
  attachInFlight = attachRunningDebuggerImpl(silent, sessionConfig, waitForSession)
    .catch((e) => {
      log(`[attach] 异常: ${e && e.stack ? e.stack : e}`);
      return false;
    })
    .finally(() => { attachInFlight = null; });
  return attachInFlight;
}

async function attachRunningDebuggerImpl(silent = false, sessionConfig = null, waitForSession = false) {
  const cfg = getConfig();
  const wsDir = getActiveWorkspacePath();
  const attachScript = path.join(cfg.rootPath, 'scripts', 'rtt_attach.py');
  if (!fs.existsSync(attachScript)) {
    if (!silent) vscode.window.showErrorMessage(`未找到挂载脚本: ${attachScript}`);
    return false;
  }

  const elfPath = findNewestElf(wsDir, sessionConfig);
  const chipInfo = detectChipFromWorkspace(wsDir);
  const args = [attachScript, '--scan', chipInfo.ram, '0x20000'];
  if (elfPath) {
    args.push('--elf', elfPath);
  }

  const runOnce = () => new Promise((resolve) => {
    cp.execFile(cfg.pythonPath, args, { cwd: cfg.rootPath, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, out: (stdout || '') + (stderr || '') });
    });
  });

  log(`正在执行 OpenOCD Tcl 零冲突挂载: ${cfg.pythonPath} ${args.join(' ')}`);
  let res = await runOnce();

  // 当 F5 调试刚启动时 (如 EmberProbe 先做 2~3 秒无端口烧录再拉起 6666 调试服务), 循环等待其 Tcl 端口就绪,
  // 绝不在烧录间隙自己拉起第二个 OpenOCD 抢占 USB 调试器
  if (res.code !== 0 && waitForSession) {
    for (let i = 0; i < 18; i++) {
      await new Promise(r => setTimeout(r, 800));
      res = await runOnce();
      if (res.code === 0) break;
    }
  }

  log(`[rtt_attach] ${res.out.trim()}`);

  // 芯片里跑的固件与 ELF 不一致: 提醒一次 (60 秒节流), 但不中断挂载 (rtt_attach 已改为在 RAM 中扫描控制块)
  if (res.out.includes('不一致')) {
    const now = Date.now();
    if (now - lastMismatchWarnAt > 60000) {
      lastMismatchWarnAt = now;
      vscode.window.showWarningMessage(res.out.trim(), '🔨 重新编译并烧录 (Alt+B)').then((pick) => {
        if (pick) buildFlashReconnectCommand();
      });
    }
  }

  // 若是后台静默探测 (如刚打开面板或 F5 正在烧录中) 且尚未发现运行中的 OpenOCD,
  // 绝不静默拉起独立 OpenOCD 霸占 USB 调试器 (否则会导致用户随后按 F5 时 EmberProbe 打不开调试器)
  if (res.code !== 0 && (silent || waitForSession)) {
    await updateStatusBarState();
    return false;
  }

  const ok = await ensureBridgeServer();
  if (ok) {
    await sendWsActions(cfg.port, [
      ...(wsDir ? [{ type: 'set_workspace', path: wsDir }] : []),
      {
        type: 'connect',
        mode: res.code === 0 ? 'telnet' : 'auto',
        target: chipInfo.part,
        host: '127.0.0.1',
        port: 19021,
        speed: 4000,
        openocd_target: chipInfo.target,
        openocd_ram: chipInfo.ram,
        chip: chipInfo.chip
      }
    ]);
  }

  await updateStatusBarState();
  if (res.code === 0) {
    const elfNote = elfPath ? ` (ELF: ${path.basename(elfPath)})` : '';
    if (res.out.includes('暂停在断点')) {
      vscode.window.showInformationMessage(
        `⏸️ RTT 已挂载${elfNote}，但调试器当前停在 main() 入口断点。点击下方按钮或按 F5 继续运行即可加载参数与波形！`,
        '▶ 继续运行芯片 (F5)'
      ).then((pick) => {
        if (pick === '▶ 继续运行芯片 (F5)' && vscode.commands) {
          vscode.commands.executeCommand('workbench.action.debug.continue');
        }
      });
    } else if (!silent) {
      vscode.window.showInformationMessage(`⚡ RTT 已零冲突挂载到当前调试会话${elfNote}，Ch0/Ch1/Ch2 已激活！`);
    } else {
      vscode.window.setStatusBarMessage(`$(check) RTT 已自动挂载调试会话${elfNote}`, 5000);
    }
    return true;
  } else {
    if (!silent) {
      vscode.window.showWarningMessage(`已通知网关尝试直接连接硬件 (${chipInfo.part}): ${res.out.trim()}`);
    }
    return false;
  }
}

async function saveExportedFileToWorkspace(filename, content) {
  const wsDir = getActiveWorkspacePath();
  const safeName = path.basename(filename || 'rtt_tuned_params.h');
  if (!wsDir) {
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(safeName)
    });
    if (uri) {
      fs.writeFileSync(uri.fsPath, content, 'utf8');
      vscode.window.showInformationMessage(`已保存: ${uri.fsPath}`);
    }
    return;
  }

  let destPath = path.join(wsDir, safeName);
  if (safeName.endsWith('.h')) {
    const coreInc = path.join(wsDir, 'Core', 'Inc');
    if (fs.existsSync(coreInc) && fs.statSync(coreInc).isDirectory()) {
      destPath = path.join(coreInc, safeName);
    }
  }

  fs.writeFileSync(destPath, content, 'utf8');
  log(`已将导出文件写入当前工程: ${destPath}`);
  const choice = await vscode.window.showInformationMessage(
    `💾 已直接固化到当前工程: ${path.relative(wsDir, destPath)}`,
    '打开文件',
    '复制 #include'
  );
  if (choice === '打开文件') {
    const doc = await vscode.workspace.openTextDocument(destPath);
    await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
  } else if (choice === '复制 #include') {
    await vscode.env.clipboard.writeText(`#include "${safeName}"\n/* 初始化后调用: RTT_APPLY_TUNED_PARAMS(); */\n`);
    vscode.window.showInformationMessage('已复制 #include 代码片段到剪贴板');
  }
}

function runToolkitJson(subCmd, extraArgs = []) {
  const cfg = getConfig();
  const scriptPath = path.join(cfg.rootPath, 'scripts', 'stm32_toolkit.py');
  return new Promise((resolve) => {
    cp.execFile(
      cfg.pythonPath,
      [scriptPath, subCmd, ...extraArgs],
      { cwd: cfg.rootPath, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        try {
          const parsed = JSON.parse((stdout || '').trim());
          resolve(parsed);
        } catch (_) {
          resolve({
            ok: false,
            error: ((stderr || '') + '\n' + (stdout || '')).trim() || (err ? err.message : '执行失败')
          });
        }
      }
    );
  });
}

async function jumpToFileLine(filePath, lineNum) {
  if (!filePath || !fs.existsSync(filePath)) return;
  const doc = await vscode.workspace.openTextDocument(filePath);
  const ed = await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
  const idx = Math.max(0, Math.min((lineNum || 1) - 1, doc.lineCount - 1));
  const range = doc.lineAt(idx).range;
  ed.selection = new vscode.Selection(range.start, range.end);
  ed.revealRange(range, vscode.TextEditorRevealType.InCenter);
}

/**
 * 实用功能 1: 一键 "编译 -> 零冲突热烧录 -> 自动重连 RTT" (替代 Keil F7+F8, 快捷键 Alt+B)
 */
async function buildFlashReconnectCommand() {
  const wsDir = getActiveWorkspacePath();
  if (!wsDir) {
    vscode.window.showWarningMessage('请先打开 STM32 工程文件夹');
    return;
  }
  if (!fs.existsSync(path.join(wsDir, 'CMakeLists.txt'))) {
    const diag = cHelper.inspectWorkspace(wsDir);
    const kindHint = diag.projectType === 'keil' ? 'Keil MDK (.uvprojx)' : diag.projectType === 'eide' ? 'EIDE' : '非 CMake';
    vscode.window.showInformationMessage(
      `当前工程为 ${kindHint} 工程（无 CMakeLists.txt），请先在原 IDE 中编译烧录，再直接打开 RTT 示波调参面板或使用零冲突挂载！`
    );
    return;
  }
  if (vscode.workspace.saveAll) {
    await vscode.workspace.saveAll(false);
  }
  const chipInfo = detectChipFromWorkspace(wsDir);
  vscode.window.setStatusBarMessage('$(sync~spin) 正在增量编译并热烧录 STM32 固件...', 15000);
  log(`[Build & Flash] 开始编译并烧录: ${wsDir} (target=${chipInfo.target})`);

  const res = await runToolkitJson('build-flash', ['--project', wsDir, '--target', chipInfo.target]);
  if (!res.ok) {
    if (res.stage === 'build' && Array.isArray(res.errors) && res.errors.length > 0) {
      const e0 = res.errors[0];
      log(`[Build Error] ${e0.file}:${e0.line}:${e0.col}: ${e0.message}`);
      const pick = await vscode.window.showErrorMessage(
        `❌ 编译错误 (${path.basename(e0.file)}:${e0.line}): ${e0.message}`,
        '跳转到错误行',
        '查看完整输出'
      );
      if (pick === '跳转到错误行') {
        await jumpToFileLine(e0.file, e0.line);
      } else if (pick === '查看完整输出') {
        const oc = getOutputChannel();
        oc.appendLine(res.build_log || '');
        oc.show(true);
      }
      return;
    }
    vscode.window.showErrorMessage(`❌ 编译/烧录失败: ${res.error || '未知错误'}`);
    const oc = getOutputChannel();
    if (res.build_log) oc.appendLine(res.build_log);
    if (res.flash_log) oc.appendLine(res.flash_log);
    return;
  }

  // 编译并烧录成功：输出 Keil 风格内存汇总 + 刷新 RTT 连接与参数列表
  const mem = res.memory && res.memory.keil_summary ? res.memory.keil_summary.text : '';
  if (mem) log(`[Keil Size] ${mem}`);

  const cfg = getConfig();
  if (await checkPortOpen(cfg.port)) {
    await sendWsActions(cfg.port, [
      { type: 'set_workspace', path: wsDir },
      {
        type: 'connect',
        mode: 'auto',
        target: chipInfo.part,
        host: '127.0.0.1',
        port: 19021,
        speed: 4000,
        openocd_target: chipInfo.target,
        openocd_ram: chipInfo.ram,
        chip: chipInfo.chip
      },
      { type: 'send_raw', payload: '$GET:ALL' }
    ]);
  }
  await updateStatusBarState();

  const dmaWarns = (res.memory && res.memory.dma_warnings) || [];
  if (dmaWarns.length > 0) {
    vscode.window.showWarningMessage(`⚠️ ${dmaWarns[0].message}`);
  }

  const pick = await vscode.window.showInformationMessage(
    `🔨 编译并热烧录成功！${mem ? ' · ' + mem : ''}`,
    '查看多区内存报告',
    '打开示波面板'
  );
  if (pick === '查看多区内存报告') {
    await analyzeMemoryCommand();
  } else if (pick === '打开示波面板') {
    await openPanelCommand();
  }
}

/**
 * 实用功能 2: 右键文件或文件夹 -> 一键加入 CMakeLists.txt 编译与头文件路径
 */
async function addToCmakeCommand(uri) {
  const wsDir = getActiveWorkspacePath();
  if (!wsDir) {
    vscode.window.showWarningMessage('请先打开含 CMakeLists.txt 的 STM32 工程文件夹');
    return;
  }
  const cmakePath = path.join(wsDir, 'CMakeLists.txt');
  if (!fs.existsSync(cmakePath)) {
    vscode.window.showWarningMessage(`当前工程根目录下未找到 CMakeLists.txt (${cmakePath})`);
    return;
  }

  let targetFsPath = uri && uri.fsPath ? uri.fsPath : null;
  if (!targetFsPath && vscode.window.activeTextEditor && vscode.window.activeTextEditor.document) {
    targetFsPath = vscode.window.activeTextEditor.document.uri.fsPath;
  }
  if (!targetFsPath) {
    vscode.window.showWarningMessage('请在左侧资源管理器右键文件/文件夹，或在打开的 .c/.h 文件中右键');
    return;
  }

  const cmakeTxt = fs.readFileSync(cmakePath, 'utf8');
  const res = cHelper.addFileOrDirToCmake(cmakeTxt, wsDir, targetFsPath);
  if (!res.changed) {
    vscode.window.showInformationMessage(
      `✅ ${path.basename(targetFsPath)} 的源文件与头文件路径已在 CMakeLists.txt 中，无需重复添加`
    );
    return;
  }

  fs.writeFileSync(cmakePath, res.content, 'utf8');
  const summary = [];
  if (res.addedSources.length > 0) summary.push(`源文件 +${res.addedSources.length} (${res.addedSources.join(', ')})`);
  if (res.addedIncDirs.length > 0) summary.push(`头文件目录 +${res.addedIncDirs.length} (${res.addedIncDirs.join(', ')})`);
  vscode.window.showInformationMessage(`📁 已加入 CMakeLists.txt：${summary.join('；')}`);
}

/**
 * 实用功能 3: 免重编 Keil Watch 式全局变量直接读写 (通过 OpenOCD Tcl AHB-AP 后台实时读写)
 */
async function liveWatchVariableCommand() {
  const wsDir = getActiveWorkspacePath();
  const elfPath = findNewestElf(wsDir, null);
  if (!elfPath) {
    vscode.window.showWarningMessage('未找到编译生成的 .elf 文件，请先按 Alt+B 编译工程');
    return;
  }
  const chipInfo = detectChipFromWorkspace(wsDir);

  // 检查光标处是否选中了变量名
  let varName = '';
  let cTypeHint = 'auto';
  const editor = vscode.window.activeTextEditor;
  if (editor && editor.document) {
    const sel = editor.document.getText(editor.selection).trim();
    if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(sel)) {
      varName = sel;
    } else {
      const parsed = cHelper.parseVariableAtCursor(editor.document.getText(), editor.selection.active.line, sel);
      if (parsed.ok && !parsed.isStructMember) {
        varName = parsed.varName;
        cTypeHint = parsed.cType || 'auto';
      }
    }
  }

  if (!varName) {
    const ls = await runToolkitJson('list-globals', ['--elf', elfPath]);
    if (!ls.ok || !Array.isArray(ls.globals) || ls.globals.length === 0) {
      vscode.window.showWarningMessage(`未能从 ${path.basename(elfPath)} 读取全局变量列表: ${ls.error || '无符号'}`);
      return;
    }
    const items = ls.globals.map(g => ({
      label: `$(symbol-variable) ${g.name}`,
      description: `${g.addr} (${g.size} Bytes)${g.is_global ? '' : ' · static'}`,
      varName: g.name
    }));
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: `🔍 选择要免重编实时读取/修改的 RAM 全局变量 (来自 ${path.basename(elfPath)})`
    });
    if (!picked) return;
    varName = picked.varName;
  }

  const readRes = await runToolkitJson('rw-var', [
    '--elf', elfPath, '--var', varName, '--type', cTypeHint, '--target', chipInfo.target
  ]);
  if (!readRes.ok) {
    vscode.window.showErrorMessage(`❌ 读取变量 "${varName}" 失败: ${readRes.error}`);
    return;
  }

  let valDisplay = '';
  let defaultInput = '';
  if (readRes.value && typeof readRes.value === 'object') {
    valDisplay = `float=${readRes.value.float} | int32=${readRes.value.int32} | hex=${readRes.value.hex}`;
    defaultInput = String(readRes.value.float);
  } else {
    valDisplay = `${readRes.value} (raw=${readRes.raw_u32})`;
    defaultInput = String(readRes.value);
  }

  const newVal = await vscode.window.showInputBox({
    title: `🔍 Keil Watch 免重编实时读写: ${readRes.name} @ ${readRes.addr} (${readRes.size}B)`,
    prompt: `当前硬件实时值: ${valDisplay}。输入新数值并按 Enter 立即后台写入 MCU RAM（按 Esc 仅查看不修改）`,
    value: defaultInput
  });
  if (newVal === undefined || newVal.trim() === '') return;

  const writeType = (cTypeHint === 'auto' && newVal.includes('.')) ? 'float' : cTypeHint;
  const writeRes = await runToolkitJson('rw-var', [
    '--elf', elfPath, '--var', varName, '--type', writeType, '--write', newVal.trim(), '--target', chipInfo.target
  ]);
  if (writeRes.ok) {
    const afterVal = (writeRes.value && typeof writeRes.value === 'object')
      ? `float=${writeRes.value.float}, int32=${writeRes.value.int32}`
      : String(writeRes.value);
    vscode.window.showInformationMessage(
      `✅ 已免重编直接写入 RAM: ${writeRes.name} (${writeRes.addr}) = ${afterVal}`
    );
  } else {
    vscode.window.showErrorMessage(`❌ 写入变量 "${varName}" 失败: ${writeRes.error}`);
  }
}

/**
 * 实用功能 4: 一键为数组/函数添加 STM32H7 DMA 安全内存段 (AXI SRAM / D2) 或 ITCM 零等待加速，并自动修补 .ld
 */
async function decorateMemorySectionCommand() {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !editor.document) {
    vscode.window.showWarningMessage('请先打开 C 源文件并将光标放在目标数组/缓冲区或函数声明行上');
    return;
  }

  const options = [
    {
      label: '$(shield) D1 AXI SRAM (.ram_d1, 32字节对齐) — 推荐大容量 DMA 缓冲区',
      description: '0x24000000 (320KB) · 支持 DMA1 / DMA2 / MDMA，自动满足 Cortex-M7 D-Cache 32B 对齐',
      mode: 'dma_d1'
    },
    {
      label: '$(shield) D2 AHB SRAM (.ram_d2, 32字节对齐) — 外设 DMA 专属高速区',
      description: '0x30000000 (32KB) · ADC3 / SPI / UART / TIM 等 D2 域外设 DMA 首选',
      mode: 'dma_d2'
    },
    {
      label: '$(shield) D3 SRAM4 (.ram_d3, 32字节对齐) — BDMA 低功耗访问区',
      description: '0x38000000 (16KB) · 支持 BDMA 访问',
      mode: 'dma_d3'
    },
    {
      label: '$(zap) ITCM 零等待指令 RAM (.itcmram) — 高频控制环中断函数加速',
      description: '0x00000000 (64KB) · 将 FOC / 数字电源高频 ISR 放入 550MHz 零等待 ITCM 执行',
      mode: 'itcm'
    }
  ];

  const picked = await vscode.window.showQuickPick(options, {
    placeHolder: '选择要应用的 STM32H7 内存段修饰（插件将自动同步修补 .ld 链接脚本）'
  });
  if (!picked) return;

  const doc = editor.document;
  const lineIdx = editor.selection.active.line;
  const res = cHelper.decorateMemorySection(doc.getText(), lineIdx, picked.mode);
  if (!res.ok) {
    vscode.window.showWarningMessage(`⚠️ ${res.reason}`);
    return;
  }

  const fullRange = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
  const edit = new vscode.WorkspaceEdit();
  edit.replace(doc.uri, fullRange, res.content);
  await vscode.workspace.applyEdit(edit);
  await doc.save();

  // 自动检查并修补工程中的 STM32H7*.ld 链接脚本
  const wsDir = getActiveWorkspacePath();
  let ldPatchedName = '';
  if (wsDir && fs.existsSync(wsDir)) {
    try {
      const ldFiles = fs.readdirSync(wsDir).filter(f => f.toLowerCase().endsWith('.ld'));
      for (const f of ldFiles) {
        const ldPath = path.join(wsDir, f);
        const ldRaw = fs.readFileSync(ldPath, 'utf8');
        const ldFixed = cHelper.ensureH7LinkerSections(ldRaw);
        if (ldFixed.changed) {
          fs.writeFileSync(ldPath, ldFixed.content, 'utf8');
          ldPatchedName = f;
        }
      }
    } catch (_) {}
  }

  const ldNote = ldPatchedName ? `，并已自动在链接脚本 ${ldPatchedName} 中补全段定义` : '';
  vscode.window.showInformationMessage(`🛡️ 已添加 ${res.attr}${ldNote}！`);
}

/**
 * 实用功能 4b: 查看 Flash / H7 多区 RAM 内存占用与 DMA 陷阱体检报告
 */
async function analyzeMemoryCommand() {
  const wsDir = getActiveWorkspacePath();
  const elfPath = findNewestElf(wsDir, null);
  if (!elfPath) {
    vscode.window.showWarningMessage('未找到 .elf 文件，请先按 Alt+B 编译工程');
    return;
  }

  const res = await runToolkitJson('analyze-elf', ['--elf', elfPath]);
  if (!res.ok) {
    vscode.window.showErrorMessage(`分析 ELF 失败: ${res.error}`);
    return;
  }

  const oc = getOutputChannel();
  oc.appendLine('\n============================================================');
  oc.appendLine(`📊 STM32 内存透视报告 (${path.basename(elfPath)})`);
  oc.appendLine(`   ${res.keil_summary.text}`);
  oc.appendLine('------------------------------------------------------------');
  for (const r of res.regions || []) {
    const barLen = Math.min(20, Math.round((r.pct / 100) * 20));
    const bar = '█'.repeat(barLen) + '░'.repeat(20 - barLen);
    oc.appendLine(
      `   ${r.name.padEnd(12)} [${bar}] ${String(r.pct).padStart(5)}%  (${(r.used / 1024).toFixed(2)} KB / ${(r.capacity / 1024).toFixed(0)} KB) — ${r.desc}`
    );
  }
  if (res.top_ram_vars && res.top_ram_vars.length > 0) {
    oc.appendLine('------------------------------------------------------------');
    oc.appendLine('   Top RAM 变量: ' + res.top_ram_vars.slice(0, 6).map(v => `${v.name}(${v.size}B@${v.addr})`).join(', '));
  }
  if (res.dma_warnings && res.dma_warnings.length > 0) {
    oc.appendLine('------------------------------------------------------------');
    for (const w of res.dma_warnings) {
      oc.appendLine(`   ⚠️ [H7 DMA 陷阱] ${w.message}`);
    }
  }
  oc.appendLine('============================================================\n');
  oc.show(true);

  vscode.window.showInformationMessage(`📊 ${res.keil_summary.text}（详情已输出到下方 STM32 RTT Tuner 面板）`);
}

/**
 * 实用功能 5: 一键 HardFault 死机现场诊断 (自动读取 CFSR/HFSR/BFAR/MMFAR 并跳转到崩溃 C 源码行)
 */
async function diagnoseHardFaultCommand() {
  const wsDir = getActiveWorkspacePath();
  const elfPath = findNewestElf(wsDir, null);
  if (!elfPath) {
    vscode.window.showWarningMessage('未找到 .elf 文件，无法反查符号与源码行');
    return;
  }
  const chipInfo = detectChipFromWorkspace(wsDir);
  const res = await runToolkitJson('hardfault', ['--elf', elfPath, '--target', chipInfo.target]);
  if (!res.ok) {
    vscode.window.showErrorMessage(`❌ HardFault 诊断失败: ${res.error}`);
    return;
  }

  const loc = res.crash_location || res.current_pc || {};
  const locText = loc.file
    ? `${loc.func} (${path.basename(loc.file)}:${loc.line})`
    : `${loc.func || 'unknown'} @ ${loc.addr || ''}`;

  const oc = getOutputChannel();
  oc.appendLine('\n==================== 🚨 Cortex-M 现场诊断 ====================');
  oc.appendLine(`状态: ${res.is_faulted ? '🚨 处于异常/HardFault 死机状态 (IPSR=' + res.ipsr + ')' : '✅ 正常运行 (IPSR=0)'}`);
  oc.appendLine(`当前/崩溃位置: ${locText}`);
  oc.appendLine(`核心寄存器: ${JSON.stringify(res.registers)}`);
  if (res.fault_address) oc.appendLine(`故障访问地址: ${res.fault_address}`);
  if (res.reasons && res.reasons.length > 0) {
    for (const r of res.reasons) oc.appendLine(`  • ${r}`);
  }
  if (res.stacked_frame) {
    oc.appendLine(`异常入栈帧 (${res.stacked_frame.sp_used}@${res.stacked_frame.sp_addr}): ReturnPC=${res.stacked_frame.return_pc}, LR=${res.stacked_frame.lr}`);
  }
  oc.appendLine('==============================================================\n');

  if (res.is_faulted) {
    const reasonStr = (res.reasons && res.reasons.length > 0) ? res.reasons[0] : `IPSR=${res.ipsr}`;
    const pick = await vscode.window.showErrorMessage(
      `🚨 检测到芯片异常死机！原因: ${reasonStr} · 崩溃位置: ${locText}`,
      '跳转到崩溃源码行',
      '查看寄存器详情'
    );
    if (pick === '跳转到崩溃源码行' && loc.file) {
      await jumpToFileLine(loc.file, loc.line);
    } else if (pick === '查看寄存器详情') {
      oc.show(true);
    }
  } else {
    const pick = await vscode.window.showInformationMessage(
      `✅ 芯片运行正常（CFSR=0, 无 HardFault/BusFault）。当前采样 PC 位于: ${locText}`,
      ...(loc.file ? ['跳转到当前执行行'] : []),
      '查看寄存器快照'
    );
    if (pick === '跳转到当前执行行' && loc.file) {
      await jumpToFileLine(loc.file, loc.line);
    } else if (pick === '查看寄存器快照') {
      oc.show(true);
    }
  }
}

function buildWebviewHtml(port, wsDir) {
  const wsLabel = wsDir ? path.basename(wsDir) : '未打开工程目录';
  const nonce = Date.now();
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    html, body {
      margin: 0; padding: 0; width: 100%; height: 100%;
      overflow: hidden; background: #0d1117; color: #e6edf3;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      display: flex; flex-direction: column;
    }
    .vscode-bar {
      display: flex; align-items: center; justify-content: space-between;
      padding: 4px 10px; background: #161b22; border-bottom: 1px solid #30363d;
      font-size: 12px; gap: 6px; flex-shrink: 0;
    }
    .vscode-bar-left, .vscode-bar-right {
      display: flex; align-items: center; gap: 5px; flex-wrap: wrap;
    }
    .ws-badge {
      color: #58a6ff; font-weight: 600; padding: 2px 6px;
      background: rgba(56,139,253,0.15); border-radius: 4px;
    }
    .v-btn {
      background: #21262d; color: #c9d1d9; border: 1px solid #30363d;
      border-radius: 4px; padding: 3px 8px; font-size: 11px; cursor: pointer;
    }
    .v-btn:hover { background: #30363d; border-color: #8b949e; }
    .v-btn.primary { background: #1f6feb; border-color: #388bfd; color: #fff; }
    .v-btn.success { background: #238636; border-color: #2ea043; color: #fff; }
    iframe {
      flex: 1; width: 100%; border: none; background: #0d1117;
    }
  </style>
</head>
<body>
  <div class="vscode-bar">
    <div class="vscode-bar-left">
      <span>🎯 工程:</span>
      <span class="ws-badge" title="${wsDir || ''}">${wsLabel}</span>
      <button class="v-btn success" onclick="sendCmd('build_flash')" title="增量编译 + 免断开热烧录 + 自动重连 RTT (快捷键 Alt+B)">🔨 编译烧录 (Alt+B)</button>
      <button class="v-btn" onclick="sendCmd('live_watch')" title="免重新编译，直接通过 SWD 实时读取或修改任意全局变量 (替代 Keil Watch)">🔍 免重编Watch</button>
      <button class="v-btn" onclick="sendCmd('memory')" title="查看 Keil 风格 Code/RO/RW/ZI 与 STM32H7 多区 RAM 透视报告">📊 内存透视</button>
      <button class="v-btn" onclick="sendCmd('hardfault')" title="读取 Cortex-M 故障寄存器并定位死机崩溃源码行">🚨 死机诊断</button>
    </div>
    <div class="vscode-bar-right">
      <button class="v-btn primary" onclick="sendCmd('attach')">⚡ 挂载调试器</button>
      <button class="v-btn" onclick="sendCmd('sync')">🚀 接入工程</button>
      <button class="v-btn" onclick="reloadFrame()">🔄 刷新</button>
      <button class="v-btn" onclick="sendCmd('browser')">🌐 浏览器</button>
    </div>
  </div>
  <iframe id="rtt-frame" src="http://127.0.0.1:${port}/?vscode=1&t=${nonce}" allow="clipboard-read; clipboard-write"></iframe>
  <script>
    const vscode = acquireVsCodeApi();
    function sendCmd(cmd) {
      vscode.postMessage({ type: cmd });
    }
    function reloadFrame() {
      const f = document.getElementById('rtt-frame');
      f.src = 'http://127.0.0.1:${port}/?vscode=1&t=' + Date.now();
    }
    window.addEventListener('message', (e) => {
      const d = e.data;
      if (d && d.type === 'rtt_export_file') {
        vscode.postMessage(d);
      }
    });
  </script>
</body>
</html>`;
}

async function openPanelCommand(skipAutoAttach = false) {
  const ok = await ensureBridgeServer();
  if (!ok) return;

  const cfg = getConfig();
  const wsDir = getActiveWorkspacePath();

  if (currentPanel) {
    currentPanel.reveal(vscode.ViewColumn.Beside);
    return;
  }

  currentPanel = vscode.window.createWebviewPanel(
    'stm32RttTunerPanel',
    'STM32 RTT 实时调参 & 示波器',
    vscode.ViewColumn.Beside,
    {
      enableScripts: true,
      retainContextWhenHidden: true
    }
  );

  currentPanel.webview.html = buildWebviewHtml(cfg.port, wsDir);

  currentPanel.webview.onDidReceiveMessage(async (msg) => {
    if (!msg) return;
    if (msg.type === 'rtt_export_file') {
      await saveExportedFileToWorkspace(msg.filename, msg.content);
    } else if (msg.type === 'build_flash') {
      await buildFlashReconnectCommand();
    } else if (msg.type === 'live_watch') {
      await liveWatchVariableCommand();
    } else if (msg.type === 'memory') {
      await analyzeMemoryCommand();
    } else if (msg.type === 'hardfault') {
      await diagnoseHardFaultCommand();
    } else if (msg.type === 'attach') {
      await attachRunningDebugger(false);
    } else if (msg.type === 'sync') {
      await syncCoreCommand();
    } else if (msg.type === 'walkthrough') {
      await openWalkthroughCommand();
    } else if (msg.type === 'mcp') {
      await copyMcpConfigCommand();
    } else if (msg.type === 'browser') {
      vscode.env.openExternal(vscode.Uri.parse(`http://127.0.0.1:${cfg.port}`));
    }
  });

  // 打开面板时自动尝试零冲突挂载当前正在运行的 OpenOCD (如 EmberProbe 或 F5 调试会话)
  if (skipAutoAttach !== true) {
    const hasDebug = Boolean(vscode.debug && vscode.debug.activeDebugSession);
    attachRunningDebugger(true, null, hasDebug).catch(() => {});
  }

  currentPanel.onDidDispose(() => {
    currentPanel = null;
  });
}

async function syncCoreCommand() {
  const cfg = getConfig();
  const wsDir = getActiveWorkspacePath();
  if (!wsDir) {
    vscode.window.showWarningMessage('请先在 VS Code 中打开目标 STM32 工程文件夹');
    return;
  }

  const syncScript = path.join(cfg.rootPath, 'scripts', 'sync_to_project.py');
  if (!fs.existsSync(syncScript)) {
    vscode.window.showErrorMessage(`未找到同步脚本: ${syncScript}`);
    return;
  }

  log(`正在一键接入工程 (rtt_core + CMakeLists + main.c): ${wsDir}`);
  cp.execFile(
    cfg.pythonPath,
    [syncScript, '--project', wsDir, '--apply', '--patch-cmake', '--patch-main'],
    { cwd: cfg.rootPath, windowsHide: true },
    async (err, stdout, stderr) => {
      const out = (stdout || '') + (stderr || '');
      log(out.trim());
      if (err) {
        vscode.window.showErrorMessage(`接入 rtt_core 失败: ${out.trim()}`);
        return;
      }
      await updateStatusBarState();
      const diag = cHelper.inspectWorkspace(wsDir);
      const actions = [];
      if (diag.mainFile) actions.push('打开 main.c 右键暴露变量');
      actions.push('打开示波调参面板');

      const pick = await vscode.window.showInformationMessage(
        `✅ 已一键打通 ${path.basename(wsDir)}：rtt_core 源码、CMakeLists.txt 与 main.c 初始化均已就绪！`,
        ...actions
      );
      if (pick === '打开 main.c 右键暴露变量' && diag.mainFile) {
        const doc = await vscode.workspace.openTextDocument(diag.mainFile);
        await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
      } else if (pick === '打开示波调参面板') {
        await openPanelCommand();
      }
    }
  );
}

async function checkEnvironmentCommand() {
  const cfg = getConfig();
  const oc = getOutputChannel();
  oc.appendLine('\n==================== 🩺 STM32 RTT Tuner 环境自检 ====================');
  oc.appendLine(`插件后端目录: ${cfg.rootPath}`);
  oc.appendLine(`探测到的 Python: ${cfg.pythonPath}`);

  const res = await runToolkitJson('check-env', []);
  if (!res || !res.tools) {
    oc.appendLine(`❌ 无法调用 stm32_toolkit.py check-env: ${(res && res.error) || '请确认已安装 Python 3.8+ 并加入 PATH'}`);
    oc.show(true);
    vscode.window.showErrorMessage(
      '❌ 未检测到可用的 Python 3 环境。请安装 Python 3.8+（勾选 Add to PATH），或下载 GitHub Release 的免环境便携绿色包！'
    );
    return;
  }

  for (const [k, v] of Object.entries(res.tools)) {
    oc.appendLine(`  ${v ? '✅' : '❌'} ${k.padEnd(24)} : ${v || '未找到'}`);
  }
  if (Array.isArray(res.active_openocd_tcl_ports) && res.active_openocd_tcl_ports.length > 0) {
    oc.appendLine(`  🔌 当前运行中的 OpenOCD Tcl 端口: ${res.active_openocd_tcl_ports.join(', ')}`);
  }
  const missing = Array.isArray(res.missing) ? res.missing : [];
  if (missing.length > 0) {
    oc.appendLine('---------------------------------------------------------------------');
    if (missing.includes('openocd')) {
      oc.appendLine('  💡 缺少 OpenOCD：安装 EmberProbe / EIDE 插件、xPack OpenOCD 或使用便携绿色包即可自动识别。');
    }
    if (missing.includes('arm-none-eabi-gcc') || missing.includes('cmake') || missing.includes('ninja')) {
      oc.appendLine('  💡 缺少 CMake 编译链：仅用 Keil/CubeIDE 编译烧录时可忽略，仍可正常使用 RTT 调参与示波！如需 VS Code 内 Alt+B 编译，请安装 STM32CubeCLT。');
    }
  }
  oc.appendLine('=====================================================================\n');
  oc.show(true);

  if (missing.length === 0) {
    vscode.window.showInformationMessage('✅ 本机 STM32 RTT 全部环境（Python / OpenOCD / GCC / CMake / Ninja）均已就绪！');
  } else if (!missing.includes('openocd')) {
    vscode.window.showInformationMessage(
      `✅ RTT 调参与示波核心环境（Python + OpenOCD）已就绪！缺少 CMake 编译工具 (${missing.join(', ')})，若用 Keil/CubeIDE 编译不影响 RTT 使用。`
    );
  } else {
    vscode.window.showWarningMessage(
      `⚠️ 环境自检发现缺少: ${missing.join(', ')}（详情及下载建议已输出到下方 STM32 RTT Tuner 面板）`
    );
  }
}

async function openWalkthroughCommand() {
  try {
    const pkgMeta = require('./package.json');
    const extId = `${pkgMeta.publisher || 'yousa6261'}.${pkgMeta.name || 'stm32-rtt-tuner-companion'}`;
    await vscode.commands.executeCommand(
      'workbench.action.openWalkthrough',
      `${extId}#stm32-rtt-tuner.walkthrough`,
      false
    );
  } catch (_) {
    vscode.window.showInformationMessage('可通过 VS Code 欢迎页 (Get Started) 查看「STM32 RTT 实时调参与示波器 · 三步上手」向导');
  }
}

async function copyMcpConfigCommand() {
  const cfg = getConfig();
  const mcpServerFs = path.join(cfg.rootPath, 'host', 'server', 'rtt_mcp_server.py');
  if (!fs.existsSync(mcpServerFs)) {
    // 之前这里不检查, 会把指向不存在文件的配置复制给用户, AI 端报错且难以排查
    vscode.window.showWarningMessage(`MCP 服务脚本不存在 (${mcpServerFs})，该功能当前版本尚未提供，未复制配置。`);
    return;
  }
  const mcpServerPath = mcpServerFs.replace(/\\/g, '/');
  const snippet = JSON.stringify({
    mcpServers: {
      'stm32-rtt-tuner': {
        command: cfg.pythonPath,
        args: [mcpServerPath]
      }
    }
  }, null, 2);
  await vscode.env.clipboard.writeText(snippet);
  vscode.window.showInformationMessage(
    'Antigravity MCP 配置已复制：在 MCP Servers -> Manage MCP Servers -> View raw config 中合并 stm32-rtt-tuner 条目即可启用 AI 自动闭环调参。'
  );
}

function stopServerCommand() {
  if (bridgeProc) {
    bridgeProc.kill();
    bridgeProc = null;
    vscode.window.showInformationMessage('已停止由插件拉起的后台 RTT 桥接网关');
  } else {
    vscode.window.showInformationMessage('当前没有由插件托管运行的后台网关进程');
  }
}

function createSidebarTreeProvider() {
  const items = [
    {
      label: '📊 打开 RTT 调参 & 示波主面板',
      tooltip: '在编辑器右侧分屏打开实时调参滑块、Ch1 连续波形、Ch2 触发与黑匣子面板',
      cmd: 'stm32-rtt-tuner.openPanel'
    },
    {
      label: '🔨 一键编译 + 热烧录 + 重连 (Alt+B)',
      tooltip: '替代 Keil F7+F8：自动保存、增量编译、零冲突热烧录并输出 Keil 内存统计',
      cmd: 'stm32-rtt-tuner.buildFlashReconnect'
    },
    {
      label: '🔍 免重编直接读写全局变量 (Keil Watch)',
      tooltip: '从 .elf 符号表检索全部 RAM 变量，通过 SWD AHB-AP 零停机直接读取或修改',
      cmd: 'stm32-rtt-tuner.liveWatchVariable'
    },
    {
      label: '⚡ 暴露当前光标 C 变量为调参滑块',
      tooltip: '自动校验类型/作用域、补齐 volatile 并在 main.c 生成 RTT_REGISTER_xxx',
      cmd: 'stm32-rtt-tuner.exposeVariable'
    },
    {
      label: '📈 自动识别当前变量类型并加入波形查看',
      tooltip: '支持所有整型/浮点/布尔/枚举/数组/结构体/static变量，自动强转并同步网页示波器通道名',
      cmd: 'stm32-rtt-tuner.addToWaveform'
    },
    {
      label: '📈 管理/清空已加入的波形通道与采样率',
      tooltip: '勾选增删波形通道、切换采样频率或高速中断同步模式',
      cmd: 'stm32-rtt-tuner.manageWaveform'
    },
    {
      label: '🛡️ 移入 H7 DMA 安全内存段 / ITCM 加速',
      tooltip: '为数组或函数添加 .ram_d1 / .ram_d2 / .itcmram 段修饰并自动补全 .ld 链接脚本',
      cmd: 'stm32-rtt-tuner.decorateMemorySection'
    },
    {
      label: '📁 将当前文件/文件夹加入 CMakeLists',
      tooltip: '替代 Keil 魔术棒加文件：自动注入 target_sources 与 target_include_directories',
      cmd: 'stm32-rtt-tuner.addToCmake'
    },
    {
      label: '📊 查看 Flash / H7 多区 RAM 内存透视报告',
      tooltip: '显示 Code/RO/RW/ZI 与 DTCM/AXI_D1/D2 进度条及 H7 DMA 陷阱告警',
      cmd: 'stm32-rtt-tuner.analyzeMemory'
    },
    {
      label: '🚨 一键 HardFault 死机现场诊断',
      tooltip: '自动读取 CFSR/HFSR/BFAR/MMFAR 与异常栈帧 PC，直接跳转到崩溃源码行',
      cmd: 'stm32-rtt-tuner.diagnoseHardFault'
    },
    {
      label: '🚀 一键将 rtt_core 接入当前工程',
      tooltip: '自动复制 rtt_core、修补 CMakeLists.txt 并在 main.c 织入初始化与轮询代码',
      cmd: 'stm32-rtt-tuner.syncCore'
    },
    {
      label: '🔌 零冲突挂载当前调试器 (OpenOCD Tcl)',
      tooltip: '从最新 .elf 提取 _SEGGER_RTT 精确地址并挂载到运行中的 OpenOCD',
      cmd: 'stm32-rtt-tuner.attachDebugger'
    },
    {
      label: '🩺 一键检测本机环境 (Python / OpenOCD / GCC)',
      tooltip: '自动检查本机是否缺少 Python / OpenOCD / ARM GCC 并给出修复建议',
      cmd: 'stm32-rtt-tuner.checkEnvironment'
    },
    {
      label: '📖 打开三步图文上手向导',
      tooltip: '查看快速上手指南',
      cmd: 'stm32-rtt-tuner.openWalkthrough'
    },
    {
      label: '🌐 在外部浏览器中打开调参台',
      tooltip: 'http://127.0.0.1:8765',
      cmd: 'stm32-rtt-tuner.openBrowser'
    }
  ];

  return {
    getTreeItem(element) {
      return {
        label: element.label,
        tooltip: element.tooltip,
        collapsibleState: 0, // None
        command: {
          command: element.cmd,
          title: element.label
        }
      };
    },
    getChildren(element) {
      if (element) return [];
      return items;
    }
  };
}

function activate(context) {
  log('STM32 RTT Tuner Companion 已激活');

  // 1. 最优先注册全部命令，确保右键菜单、快捷键与侧边栏 100% 可用
  context.subscriptions.push(
    vscode.commands.registerCommand('stm32-rtt-tuner.smartAction', smartActionCommand),
    vscode.commands.registerCommand('stm32-rtt-tuner.exposeVariable', exposeVariableCommand),
    vscode.commands.registerCommand('stm32-rtt-tuner.addToWaveform', addToWaveformCommand),
    vscode.commands.registerCommand('stm32-rtt-tuner.manageWaveform', manageWaveformCommand),
    vscode.commands.registerCommand('stm32-rtt-tuner.liveWatchVariable', liveWatchVariableCommand),
    vscode.commands.registerCommand('stm32-rtt-tuner.decorateMemorySection', decorateMemorySectionCommand),
    vscode.commands.registerCommand('stm32-rtt-tuner.addToCmake', addToCmakeCommand),
    vscode.commands.registerCommand('stm32-rtt-tuner.buildFlashReconnect', buildFlashReconnectCommand),
    vscode.commands.registerCommand('stm32-rtt-tuner.analyzeMemory', analyzeMemoryCommand),
    vscode.commands.registerCommand('stm32-rtt-tuner.diagnoseHardFault', diagnoseHardFaultCommand),
    vscode.commands.registerCommand('stm32-rtt-tuner.openPanel', openPanelCommand),
    vscode.commands.registerCommand('stm32-rtt-tuner.syncCore', syncCoreCommand),
    vscode.commands.registerCommand('stm32-rtt-tuner.attachDebugger', () => attachRunningDebugger(false)),
    vscode.commands.registerCommand('stm32-rtt-tuner.showMenu', showQuickMenuCommand),
    vscode.commands.registerCommand('stm32-rtt-tuner.checkEnvironment', checkEnvironmentCommand),
    vscode.commands.registerCommand('stm32-rtt-tuner.openWalkthrough', openWalkthroughCommand),
    vscode.commands.registerCommand('stm32-rtt-tuner.openBrowser', async () => {
      const ok = await ensureBridgeServer();
      if (ok) {
        const cfg = getConfig();
        vscode.env.openExternal(vscode.Uri.parse(`http://127.0.0.1:${cfg.port}`));
      }
    }),
    vscode.commands.registerCommand('stm32-rtt-tuner.copyMcpConfig', copyMcpConfigCommand),
    vscode.commands.registerCommand('stm32-rtt-tuner.stopServer', stopServerCommand)
  );

  // 2. 注册左侧活动栏图标视图 (STM32 RTT 调参与 Keil 替代工具箱)
  if (vscode.window && typeof vscode.window.registerTreeDataProvider === 'function') {
    context.subscriptions.push(
      vscode.window.registerTreeDataProvider('stm32-rtt-tuner.sidebarView', createSidebarTreeProvider())
    );
  }

  // 3. 底部状态栏主按钮 (4 态状态机自动切换图标与行为)
  statusBarMain = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 98);
  statusBarMain.text = '$(pulse) RTT: 示波调参';
  statusBarMain.tooltip = '点击自动诊断/接入 STM32 工程或打开 RTT 调参示波面板';
  statusBarMain.command = 'stm32-rtt-tuner.smartAction';
  statusBarMain.show();
  updateStatusBarState();

  statusTimer = setInterval(() => {
    updateStatusBarState();
  }, 5000);

  context.subscriptions.push(
    statusBarMain,
    { dispose: () => { if (statusTimer) clearInterval(statusTimer); } }
  );

  // 拦截 F5 调试配置解析阶段 (在 EmberProbe / Cortex-Debug 烧录和抢占 USB 之前执行!):
  // 1) 立即释放网关的独立 OpenOCD 进程, 100% 避免与调试器争抢 CMSIS-DAP/ST-Link;
  // 2) 立即弹出右侧 RTT 示波面板, 并在后台等待调试器的 OpenOCD Tcl 6666 端口就绪后零冲突挂载。
  if (vscode.debug && typeof vscode.debug.registerDebugConfigurationProvider === 'function') {
    context.subscriptions.push(
      vscode.debug.registerDebugConfigurationProvider('*', {
        async resolveDebugConfiguration(_folder, config) {
          // 无论发生什么都不能抛异常或拖慢启动: 异常会让用户的 F5 调试直接失败
          try {
            if (!config || !config.type || !isEmbeddedDebugConfig(config)) return config;
            const cfg = getConfig();
            if (!cfg.autoAttachOnDebug) return config;
            log(`[Pre-Debug] 捕获 F5 启动请求 (type="${config.type}")，准备释放独立 OpenOCD 并弹出面板`);
            if (await checkPortOpen(cfg.port)) {
              await sendWsActions(cfg.port, [{ type: 'prepare_external_debug' }]);
              await new Promise(r => setTimeout(r, 350));
            }
            if (cfg.openPanelOnDebug) {
              openPanelCommand(true).catch(() => {});
            }
            setTimeout(() => {
              attachRunningDebugger(true, config, true).catch(() => {});
            }, 1500);
          } catch (e) {
            log(`[Pre-Debug] 忽略异常 (不影响调试启动): ${e && e.message}`);
          }
          return config;
        }
      })
    );
  }

  // 监听 F5 调试启动完成事件 (双重保险; 与上面的钩子共用 attachInFlight, 不会重复挂载)
  context.subscriptions.push(
    vscode.debug.onDidStartDebugSession(async (session) => {
      try {
        const cfg = getConfig();
        if (!cfg.autoAttachOnDebug || !isEmbeddedDebugConfig(session.configuration)) return;
        log(`检测到调试会话已就绪: name="${session.name}", type="${session.type}"`);
        if (cfg.openPanelOnDebug) {
          await openPanelCommand(true);
        }
        await attachRunningDebugger(true, session.configuration, true);
      } catch (e) {
        log(`[Debug-Start] 忽略异常: ${e && e.message}`);
      }
    })
  );

  // 监听工作区文件夹变化，自动更新状态栏并同步给网关
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(async () => {
      await updateStatusBarState();
      const cfg = getConfig();
      const wsDir = getActiveWorkspacePath();
      if (wsDir && await checkPortOpen(cfg.port)) {
        await sendWsActions(cfg.port, [{ type: 'set_workspace', path: wsDir }]);
      }
    })
  );
}

function deactivate() {
  if (statusTimer) {
    clearInterval(statusTimer);
    statusTimer = null;
  }
  if (bridgeProc) {
    try { bridgeProc.kill(); } catch (_) {}
    bridgeProc = null;
  }
}

module.exports = {
  activate,
  deactivate,
  _internal: {
    resolveRootPath,
    resolvePythonPath,
    getConfig,
    findNewestElf,
    detectChipFromWorkspace,
    computeWorkspaceState,
    buildWebviewHtml,
    isEmbeddedDebugConfig,
    cHelper
  }
};
