'use strict';
/**
 * VS Code 伴侣插件 v1.1 全面单元测试
 * 覆盖:
 *   1. P0 零配置路径探测、Python 探测、Walkthrough 三步向导完整性
 *   2. P0 单按钮 4 态状态机 (unintegrated -> needs_build -> ready)
 *   3. 右键暴露 C 变量 (全局标量、while(1) 内引用反查声明、结构体成员 g_pid.kp、static 局部变量)
 *   4. 四大安全拦截 (栈局部变量、const 只读 Flash 变量、double/int16_t/uint16_t 位宽不匹配及一键修复建议、指针/数组)
 *   5. CubeMX main.c 自动织入 (#include / RTT_Param_Init / RTT_Param_Poll) 与幂等去重注册
 * 运行: node TESTs/test_vscode_extension.js
 */
const Module = require('module');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) {
    passed++;
  } else {
    failed++;
    console.error(`  FAIL: ${name} -> ${detail}`);
  }
}

// ---- vscode 模块桩 ----
const registered = [];
const vscodeStub = {
  workspace: {
    getConfiguration: () => ({ get: () => '' }),
    workspaceFolders: undefined,
    onDidChangeWorkspaceFolders: () => ({ dispose() {} })
  },
  window: {
    createOutputChannel: () => ({ appendLine() {} }),
    createStatusBarItem: () => ({ show() {}, dispose() {} }),
    activeTextEditor: undefined
  },
  commands: { registerCommand: (id) => { registered.push(id); return { dispose() {} }; } },
  debug: { onDidStartDebugSession: () => ({ dispose() {} }) },
  StatusBarAlignment: { Left: 1 },
  ThemeColor: function (id) { this.id = id; },
  ViewColumn: { Beside: -2, One: 1 },
  env: {}, Uri: {}
};
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.call(this, request, ...rest);
};
const ext = require('../vscode-extension/extension.js');
const H = ext._internal.cHelper;
Module._load = origLoad;

// =========================================================================
// 1. package.json 零配置契约与 Walkthrough 校验
// =========================================================================
{
  const extDir = path.join(__dirname, '..', 'vscode-extension');
  const pkg = JSON.parse(fs.readFileSync(path.join(extDir, 'package.json'), 'utf8'));
  const declared = pkg.contributes.commands.map(c => c.command);
  ext.activate({ subscriptions: [] });

  check('all 10 declared commands registered on activate',
    declared.length >= 10 && declared.every(c => registered.includes(c)),
    JSON.stringify(declared.filter(c => !registered.includes(c))));

  const props = pkg.contributes.configuration.properties;
  check('rootPath default is empty (zero hardcoded path)', props['stm32RttTuner.rootPath'].default === '');
  check('pythonPath default is empty (auto-detect)', props['stm32RttTuner.pythonPath'].default === '');

  const editorCtx = pkg.contributes.menus['editor/context'] || [];
  check('right-click context menu has exposeVariable',
    editorCtx.some(m => m.command === 'stm32-rtt-tuner.exposeVariable'));

  const wt = (pkg.contributes.walkthroughs || [])[0];
  check('walkthrough has 3 steps and markdown files exist',
    wt && wt.steps.length === 3 && wt.steps.every(s => fs.existsSync(path.join(extDir, s.media.markdown))));

  const rootResolved = ext._internal.resolveRootPath();
  check('resolveRootPath auto-locates host/server/rtt_bridge.py',
    fs.existsSync(path.join(rootResolved, 'host', 'server', 'rtt_bridge.py')), rootResolved);

  const pyResolved = ext._internal.resolvePythonPath(rootResolved);
  check('resolvePythonPath returns valid python string', typeof pyResolved === 'string' && pyResolved.length > 0, pyResolved);
}

// =========================================================================
// 2. 右键暴露变量: C 语法解析与四大安全红线拦截测试
// =========================================================================
const sampleMain = [
  '/* USER CODE BEGIN Includes */',
  '#include "main.h"',
  '/* USER CODE END Includes */',
  '',
  '/* USER CODE BEGIN PV */',
  'float g_kp = 1.5f;                  /* line 5: 缺少 volatile 的全局 float */',
  'volatile int32_t g_speed = -500;    /* line 6: 有符号 32 位整数 */',
  'uint32_t g_period = 200u;           /* line 7: 无符号 32 位整数 */',
  'uint8_t g_enable = 1;               /* line 8: 布尔开关 */',
  'const float k_rom_gain = 3.14f;     /* line 9: Flash 只读常量 (应拦截) */',
  'double g_bad_double = 2.0;          /* line 10: 64位 double (应拦截并建议 float) */',
  'int16_t g_bad_i16 = 100;            /* line 11: 16位整数 (应拦截并建议 int32_t) */',
  'uint16_t g_bad_u16 = 50;            /* line 12: 16位无符号 (应拦截并建议 uint32_t) */',
  'float g_arr[4] = {0};               /* line 13: 数组 (应拦截) */',
  'float *g_ptr = 0;                   /* line 14: 指针 (应拦截) */',
  '/* USER CODE END PV */',
  '',
  'void On_Param_Changed(const char *name, void *var_ptr) {',
  '  (void)name; (void)var_ptr;',
  '}',
  '',
  'int main(void) {',
  '  float local_stack_var = 1.0f;     /* line 22: 函数内栈局部变量 (应拦截) */',
  '  static float s_static_local = 4.0f; /* line 23: 函数内 static 变量 (允许) */',
  '  /* USER CODE BEGIN 2 */',
  '  /* USER CODE END 2 */',
  '  while (1) {',
  '    /* USER CODE BEGIN 3 */',
  '    float out = g_kp * 2.0f;        /* line 28: 在主循环中使用 g_kp */',
  '  }',
  '}'
].join('\n');

{
  // (a) 全局 float (无 volatile)
  const pKp = H.parseVariableAtCursor(sampleMain, 5, '');
  check('parse global float g_kp', pKp.ok && pKp.varName === 'g_kp' && pKp.kind === 'FLOAT' && !pKp.isVolatile && pKp.initVal === 1.5, JSON.stringify(pKp));
  check('smart range for g_kp=1.5 -> [0, 15]', pKp.range.min === 0 && pKp.range.max === 15, JSON.stringify(pKp.range));

  // (b) 全局 volatile int32_t
  const pSpd = H.parseVariableAtCursor(sampleMain, 6, '');
  check('parse global int32_t g_speed=-500', pSpd.ok && pSpd.varName === 'g_speed' && pSpd.kind === 'INT' && pSpd.isVolatile && pSpd.initVal === -500);

  // (c) 全局 uint32_t
  const pPer = H.parseVariableAtCursor(sampleMain, 7, '');
  check('parse global uint32_t g_period=200u', pPer.ok && pPer.varName === 'g_period' && pPer.kind === 'UINT' && pPer.initVal === 200);

  // (d) 全局 uint8_t -> BOOL
  const pEn = H.parseVariableAtCursor(sampleMain, 8, '');
  check('parse global uint8_t g_enable -> BOOL', pEn.ok && pEn.varName === 'g_enable' && pEn.kind === 'BOOL');

  // (e) 在 while(1) 第 28 行右键点击 g_kp 的使用处 -> 自动反查到第 5 行全局声明!
  const pRef = H.parseVariableAtCursor(sampleMain, 28, 'g_kp');
  check('right-click variable usage in while(1) resolves global declaration',
    pRef.ok && pRef.varName === 'g_kp' && pRef.lineIndex === 5 && pRef.kind === 'FLOAT', JSON.stringify(pRef));

  // (f) 选中结构体成员表达式 g_pid.kp
  const pStruct = H.parseVariableAtCursor(sampleMain, 28, 'g_pid.kp');
  check('right-click struct member g_pid.kp',
    pStruct.ok && pStruct.isStructMember && pStruct.varName === 'g_pid.kp' && pStruct.macro === 'RTT_REGISTER_FLOAT');

  // (g) 安全拦截 1: const 变量
  const pConst = H.parseVariableAtCursor(sampleMain, 9, '');
  check('reject const Flash variable', !pConst.ok && pConst.reason.includes('const'), pConst.reason);

  // (h) 安全拦截 2: double / int16_t / uint16_t 位宽不匹配 + 一键修复建议
  const pDbl = H.parseVariableAtCursor(sampleMain, 10, '');
  check('reject double with suggestFixType=float', !pDbl.ok && pDbl.suggestFixType === 'float', JSON.stringify(pDbl));
  const pI16 = H.parseVariableAtCursor(sampleMain, 11, '');
  check('reject int16_t with suggestFixType=int32_t', !pI16.ok && pI16.suggestFixType === 'int32_t', JSON.stringify(pI16));
  const pU16 = H.parseVariableAtCursor(sampleMain, 12, '');
  check('reject uint16_t with suggestFixType=uint32_t', !pU16.ok && pU16.suggestFixType === 'uint32_t', JSON.stringify(pU16));

  // (i) 安全拦截 3: 数组与指针
  const pArr = H.parseVariableAtCursor(sampleMain, 13, '');
  check('reject array declaration', !pArr.ok && pArr.reason.includes('数组'));
  const pPtr = H.parseVariableAtCursor(sampleMain, 14, '');
  check('reject pointer declaration', !pPtr.ok && pPtr.reason.includes('指针'));

  // (j) 安全拦截 4: 函数内非 static 栈局部变量 vs 函数内 static 变量
  const pLocal = H.parseVariableAtCursor(sampleMain, 22, '');
  check('reject non-static stack local variable', !pLocal.ok && pLocal.reason.includes('栈局部变量'), pLocal.reason);
  const pStaticLocal = H.parseVariableAtCursor(sampleMain, 23, '');
  check('allow static local variable', pStaticLocal.ok && pStaticLocal.varName === 's_static_local' && pStaticLocal.isStatic);
}

// =========================================================================
// 3. 自动补全 volatile + 自动织入 main.c + 幂等插入 RTT_REGISTER_xxx
// =========================================================================
{
  const pKp = H.parseVariableAtCursor(sampleMain, 5, '');
  const cbs = H.detectCallbacksInFile(sampleMain);
  check('detect On_Param_Changed callback in file', cbs.includes('On_Param_Changed'), JSON.stringify(cbs));

  const withVol = H.ensureVolatileOnLine(sampleMain, pKp.lineIndex);
  check('ensureVolatileOnLine adds volatile to float g_kp', withVol.includes('volatile float g_kp = 1.5f;'));

  const regLine1 = H.formatRegisterLine(pKp, 0, 15, cbs[0], '  ');
  check('formatRegisterLine float', regLine1 === '  RTT_REGISTER_FLOAT("g_kp", g_kp, 0.0f, 15.0f, On_Param_Changed);', regLine1);

  const ins1 = H.insertRegisterMacro(withVol, regLine1, 'g_kp');
  check('insertRegisterMacro auto-weaves #include, RTT_Param_Init, RTT_Param_Poll',
    ins1.content.includes('#include "rtt_param_parser.h"') &&
    ins1.content.includes('RTT_Param_Init();') &&
    ins1.content.includes('RTT_Param_Poll();') &&
    ins1.content.includes(regLine1) &&
    !ins1.updatedExisting);

  // 再次对同一个变量 g_kp 注册新范围 [0, 100]，应原地更新而不重复插入!
  const regLine2 = H.formatRegisterLine(pKp, 0, 100, cbs[0], '  ');
  const ins2 = H.insertRegisterMacro(ins1.content, regLine2, 'g_kp');
  const matches = ins2.content.match(/RTT_REGISTER_FLOAT\("g_kp"/g) || [];
  check('insertRegisterMacro is idempotent on duplicate variable (updates in-place)',
    ins2.updatedExisting === true && matches.length === 1 && ins2.content.includes('100.0f'));

  // (k) 注释中带有 volatile 单词时，ensureVolatileOnLine 仍能正确给代码本体加上 volatile
  const lineWithComment = 'float g_iq = 0.5f; // remember volatile here';
  const fixedCommentLine = H.ensureVolatileOnLine(lineWithComment, 0);
  check('ensureVolatileOnLine ignores volatile inside comment',
    fixedCommentLine.startsWith('volatile float g_iq = 0.5f;'), fixedCommentLine);

  // (l) 跨文件 extern 声明自动注入与幂等防重 (如在 foc.c 右键暴露变量到 main.c)
  const extOnce = H.injectExternDeclaration(ins2.content, 'float', 'g_foc_iq');
  const extTwice = H.injectExternDeclaration(extOnce, 'float', 'g_foc_iq');
  const extMatches = extTwice.match(/extern\s+volatile\s+float\s+g_foc_iq\s*;/g) || [];
  check('injectExternDeclaration injects extern volatile and is idempotent',
    extMatches.length === 1, JSON.stringify(extMatches));

  // (m) 非 CubeMX 纯手写 main.c (无 USER CODE 注释) 的自动织入与变量注册
  const handwrittenMain = [
    '#include "stm32h7xx.h"',
    '',
    'volatile float g_bus_v = 24.0f;',
    '',
    'int main(void)',
    '{',
    '    SystemInit();',
    '    while (1)',
    '    {',
    '        __NOP();',
    '    }',
    '}'
  ].join('\n');
  const hwParsed = H.parseVariableAtCursor(handwrittenMain, 2, '');
  const hwRegLine = H.formatRegisterLine(hwParsed, 0, 60, 'NULL', '    ');
  const hwInserted = H.insertRegisterMacro(handwrittenMain, hwRegLine, 'g_bus_v');
  check('handwritten non-CubeMX main.c auto-weaves #include, Init, Poll, and RTT_REGISTER_FLOAT',
    hwInserted.content.includes('#include "rtt_param_parser.h"') &&
    hwInserted.content.includes('RTT_Param_Init();') &&
    hwInserted.content.includes('RTT_Param_Poll();') &&
    hwInserted.content.includes('RTT_REGISTER_FLOAT("g_bus_v", g_bus_v, 0.0f, 60.0f, NULL);'),
    hwInserted.content);
}

// =========================================================================
// 4. 单按钮 4 态状态机全流程演进验证 (unintegrated -> needs_build -> ready)
// =========================================================================
(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rtt_p0_sm_'));
  try {
    // 构造一个全新的 CubeMX CMake 工程目录 (尚未接入 RTT)
    fs.mkdirSync(path.join(tmp, 'Core', 'Src'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'Core', 'Inc'), { recursive: true });
    fs.copyFileSync(
      path.join('F:\\qwe\\NEW_Project\\TEST_DEBUG_H7', 'CMakeLists.txt'),
      path.join(tmp, 'CMakeLists.txt')
    );
    // 剥离 CMakeLists 中已有的 rtt_core 行以模拟全新工程
    let cmakeRaw = fs.readFileSync(path.join(tmp, 'CMakeLists.txt'), 'utf8');
    cmakeRaw = cmakeRaw.replace(/^\s*rtt_core.*\r?\n/gm, '').replace(/^target_link_options.*\r?\n/gm, '');
    fs.writeFileSync(path.join(tmp, 'CMakeLists.txt'), cmakeRaw, 'utf8');
    fs.writeFileSync(path.join(tmp, 'Core', 'Src', 'main.c'), sampleMain, 'utf8');

    // 状态 1: unintegrated
    const st1 = await ext._internal.computeWorkspaceState(tmp);
    check('State 1 (fresh CubeMX project) -> phase=unintegrated & warning=true',
      st1.phase === 'unintegrated' && st1.warning === true && st1.text.includes('一键接入'), JSON.stringify(st1));

    // 执行一键接入脚本 (--apply --patch-cmake --patch-main)
    const rootPath = ext._internal.resolveRootPath();
    const pyPath = ext._internal.resolvePythonPath(rootPath);
    const syncScript = path.join(rootPath, 'scripts', 'sync_to_project.py');
    const r = cp.spawnSync(pyPath, [syncScript, '--project', tmp, '--apply', '--patch-cmake', '--patch-main'], { encoding: 'utf8' });
    check('sync_to_project --patch-cmake --patch-main exits 0', r.status === 0, r.stderr);

    // 状态 2: 已接入但未编译 (.elf 不存在) -> needs_build
    const st2 = await ext._internal.computeWorkspaceState(tmp);
    check('State 2 (integrated, no .elf yet) -> phase=needs_build & fullyIntegrated=true',
      st2.phase === 'needs_build' && st2.diag.fullyIntegrated === true, JSON.stringify(st2));

    // 状态 3: 编译生成 .elf 后 -> ready
    fs.mkdirSync(path.join(tmp, 'build', 'Debug'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'build', 'Debug', 'demo.elf'), 'elf');
    const st3 = await ext._internal.computeWorkspaceState(tmp);
    // 若当前宿主机 19021 端口未开则为 ready，若恰巧开着则为 connected
    check('State 3 (integrated + .elf exists) -> phase=ready or connected',
      st3.phase === 'ready' || st3.phase === 'connected', JSON.stringify(st3));

    // 状态 4: 对真实硬件工程 TEST_DEBUG_H7 进行状态诊断
    if (fs.existsSync('F:\\qwe\\NEW_Project\\TEST_DEBUG_H7')) {
      const stReal = await ext._internal.computeWorkspaceState('F:\\qwe\\NEW_Project\\TEST_DEBUG_H7');
      check('Real project TEST_DEBUG_H7 is fullyIntegrated with >=6 registered params',
        stReal.diag.fullyIntegrated === true && stReal.diag.registeredParams.length >= 6,
        JSON.stringify(stReal.diag));
    }

    // =========================================================================
    // 5. Keil 替代五大实用功能验证 (CMake 加文件 / H7 DMA 段与 .ld 修补 / ELF 内存透视)
    // =========================================================================
    const bspDir = path.join(tmp, 'BSP', 'Motor');
    fs.mkdirSync(bspDir, { recursive: true });
    fs.writeFileSync(path.join(bspDir, 'foc_drv.c'), 'void foc_init(void){}\n', 'utf8');
    fs.writeFileSync(path.join(bspDir, 'foc_drv.h'), '#pragma once\n', 'utf8');

    const cmakeBefore = fs.readFileSync(path.join(tmp, 'CMakeLists.txt'), 'utf8');
    const addRes1 = H.addFileOrDirToCmake(cmakeBefore, tmp, path.join(tmp, 'BSP'));
    check('addFileOrDirToCmake adds BSP/Motor/foc_drv.c and BSP/Motor include dir',
      addRes1.changed &&
      addRes1.addedSources.includes('BSP/Motor/foc_drv.c') &&
      addRes1.addedIncDirs.includes('BSP/Motor'),
      JSON.stringify(addRes1));

    const addRes2 = H.addFileOrDirToCmake(addRes1.content, tmp, path.join(tmp, 'BSP'));
    check('addFileOrDirToCmake is idempotent on second call', !addRes2.changed);

    // 测试 H7 DMA 安全内存段修饰与幂等切换
    const dmaSrc = 'uint16_t g_adc_dma_buf[128];';
    const dec1 = H.decorateMemorySection(dmaSrc, 0, 'dma_d1');
    check('decorateMemorySection dma_d1 adds .ram_d1 and aligned(32)',
      dec1.ok && dec1.content.includes('section(".ram_d1"), aligned(32)'), dec1.content);
    const dec2 = H.decorateMemorySection(dec1.content, 0, 'dma_d2');
    check('decorateMemorySection switching dma_d1 -> dma_d2 replaces cleanly',
      dec2.ok && dec2.content.includes('section(".ram_d2")') && !dec2.content.includes('.ram_d1'), dec2.content);

    // 测试 STM32H7 链接脚本 (.ld) 自动补全 .ram_d1 / .ram_d2 / .ram_d3 / .itcmram
    const ldPathReal = 'F:\\qwe\\NEW_Project\\TEST_DEBUG_H7\\STM32H723xx_FLASH.ld';
    if (fs.existsSync(ldPathReal)) {
      const ldRaw = fs.readFileSync(ldPathReal, 'utf8');
      const ldFixed1 = H.ensureH7LinkerSections(ldRaw);
      check('ensureH7LinkerSections adds .ram_d1/.ram_d2/.ram_d3/.itcmram to CubeMX H7 .ld',
        ldFixed1.content.includes('.ram_d1 (NOLOAD)') &&
        ldFixed1.content.includes('>RAM_D1') &&
        ldFixed1.content.includes('.ram_d2 (NOLOAD)') &&
        ldFixed1.content.includes('.itcmram :'));
      const ldFixed2 = H.ensureH7LinkerSections(ldFixed1.content);
      check('ensureH7LinkerSections is idempotent on second call', !ldFixed2.changed);
    }

    // 测试 stm32_toolkit.py analyze-elf & list-globals
    const realElf = 'F:\\qwe\\NEW_Project\\TEST_DEBUG_H7\\build\\Debug\\TEST_DEBUG_H7.elf';
    if (fs.existsSync(realElf)) {
      const tkScript = path.join(rootPath, 'scripts', 'stm32_toolkit.py');
      const rMem = cp.spawnSync(pyPath, [tkScript, 'analyze-elf', '--elf', realElf], { encoding: 'utf8' });
      const memJson = JSON.parse(rMem.stdout);
      check('stm32_toolkit analyze-elf returns Keil summary & H7 regions',
        memJson.ok && memJson.keil_summary.code > 0 && memJson.regions.length === 6);

      const rGlob = cp.spawnSync(pyPath, [tkScript, 'list-globals', '--elf', realElf], { encoding: 'utf8' });
      const globJson = JSON.parse(rGlob.stdout);
      const names = (globJson.globals || []).map(g => g.name);
      check('stm32_toolkit list-globals finds g_zeta, g_wn, g_ref, g_plant, g_wave',
        globJson.ok && ['g_zeta', 'g_wn', 'g_ref', 'g_plant', 'g_wave'].every(n => names.includes(n)),
        JSON.stringify(names));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\nvscode extension v1.2 tests: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
