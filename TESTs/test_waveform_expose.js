'use strict';
/**
 * 右键变量 -> 自动识别变量类型并加入波形查看 (v1.4) 端到端全量测试
 * 覆盖:
 *   1. 全 C 数值/布尔/枚举/const/定点/多词类型自动识别与 (float) 强转生成
 *   2. GCC __attribute__ 修饰、无显式长度初始化数组 float lut[] = {...}、指针成员 p->x 空指针保护
 *   3. 真实工程 PCMC (PowerControl.c + main.c) 静态/跨文件/多维数组/结构体数组/同行多声明符解析
 *   4. 作用域安全拦截 (栈局部变量、函数内块级 static、裸指针)
 *   5. 跨文件 RTT_WaveFill_<Module> + main.c RTT_Waveform_AutoStep/AutoPoll 生成、CubeMX 顶层锚点、幂等与零残留清理
 *   6. 手写 RTT_SEND_JUSTFLOAT 冲突检测、原地追加与自动注释
 *   7. arm-none-eabi-gcc (-Wall -Wextra -Werror) 真实交叉编译验证 (零警告零错误)
 *   8. Python 网关 scan_workspace_wave_channels + 前端 app.js applyWorkspaceWaveChannels 通道名自动同步验证
 */

const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const H = require(path.join(ROOT, 'vscode-extension', 'c_helper.js'));

let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`[PASS] ${name}`);
  } else {
    failed++;
    console.error(`[FAIL] ${name}`, detail ? `-> ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : '');
  }
}

// =========================================================================
// 1. 全 C 类型自动识别与安全采样表达式测试
// =========================================================================
{
  const typeArena = [
    '#include <stdint.h>',
    '#include <stdbool.h>',
    'typedef float float32_t;',
    'typedef double float64_t;',
    'typedef int16_t q15_t;',
    'typedef int32_t q31_t;',
    'enum FaultCode { FAULT_NONE = 0, FAULT_OVP = 1 };',
    'typedef enum { MODE_IDLE = 0, MODE_BUCK = 1, MODE_BOOST = 2 } PowerMode_t;',
    'typedef struct {',
    '  float v_bus;',
    '  int16_t raw_adc[2];',
    '} Ctrl_t;',
    '',
    'volatile float g_f32 = 1.0f;',
    'float32_t g_cmsis_f32 = 2.0f;',
    'double g_f64 = 3.1415926;',
    'const float k_vref = 3.3f;',
    'int8_t g_i8 = -5;',
    'uint8_t g_u8 = 200;',
    'int16_t g_i16 = -1200;',
    'uint16_t g_u16 = 4095;',
    'int32_t g_i32 = -50000;',
    'uint32_t g_u32 = 100000u;',
    'int64_t g_i64 = -9000000LL;',
    'uint64_t g_u64 = 9000000ULL;',
    'unsigned long long g_ull = 42ULL;',
    'unsigned short int g_usi = 12;',
    'unsigned g_plain_u = 7;',
    'bool g_flag = true;',
    '_Bool g_c99_bool = 1;',
    'q15_t g_q15 = 16384;',
    'q31_t g_q31 = 1073741824;',
    'enum FaultCode g_fault = FAULT_NONE;',
    'PowerMode_t g_mode = MODE_BUCK;',
    '__attribute__((section(".ram_d1"), aligned(32))) volatile uint16_t g_dma_buf[4];',
    'const float g_lut[] = { 0.1f, 0.5f, 0.9f };',
    'Ctrl_t *g_pctrl = 0;',
    'float *g_raw_ptr = 0;',
    '',
    'void ISR_Loop(void) {',
    '  float stack_local = 0.0f;',
    '  static float block_static = 1.0f;',
    '  Ctrl_t *local_ptr = 0;',
    '  (void)stack_local; (void)block_static; (void)local_ptr;',
    '}'
  ].join('\n');

  const scalarCases = [
    ['g_f32', false, 'g_f32', 'float'],
    ['g_cmsis_f32', false, 'g_cmsis_f32', 'float'],
    ['g_f64', true, '(float)(g_f64)', 'double'],
    ['k_vref', false, 'k_vref', 'float'],          // const 常量在波形中 100% 允许只读观测!
    ['g_i8', true, '(float)(g_i8)', 'int'],
    ['g_u8', true, '(float)(g_u8)', 'uint'],
    ['g_i16', true, '(float)(g_i16)', 'int'],
    ['g_u16', true, '(float)(g_u16)', 'uint'],
    ['g_i32', true, '(float)(g_i32)', 'int'],
    ['g_u32', true, '(float)(g_u32)', 'uint'],
    ['g_i64', true, '(float)(g_i64)', 'int'],
    ['g_u64', true, '(float)(g_u64)', 'uint'],
    ['g_ull', true, '(float)(g_ull)', 'uint'],
    ['g_usi', true, '(float)(g_usi)', 'uint'],
    ['g_plain_u', true, '(float)(g_plain_u)', 'uint'],
    ['g_flag', true, '(float)(g_flag)', 'bool'],
    ['g_c99_bool', true, '(float)(g_c99_bool)', 'bool'],
    ['g_q15', true, '(float)(g_q15)', 'int'],
    ['g_q31', true, '(float)(g_q31)', 'int'],
    ['g_fault', true, '(float)(g_fault)', 'enum'],
    ['g_mode', true, '(float)(g_mode)', 'enum'],
  ];

  for (const [name, expCast, expExpr, expCat] of scalarCases) {
    const r = H.parseWaveformTargetAtCursor(typeArena, 0, name, []);
    check(`scalar ${name}: ok & needsCast=${expCast} & cat=${expCat}`,
      r.ok && !r.isAggregate && r.item.needsCast === expCast && r.item.readExpr === expExpr && r.item.category === expCat,
      r);
  }

  // GCC __attribute__ 修饰的 DMA 数组
  const rDma = H.parseWaveformTargetAtCursor(typeArena, 0, 'g_dma_buf', []);
  check('__attribute__ uint16_t g_dma_buf[4] expands to 4 cast leaves',
    rDma.ok && rDma.isAggregate && rDma.leaves.length === 4 && rDma.leaves[3].readExpr === '(float)(g_dma_buf[3])',
    rDma);

  // 无显式长度的花括号初始化数组 const float g_lut[] = { ... }
  const rLut = H.parseWaveformTargetAtCursor(typeArena, 0, 'g_lut', []);
  check('unsized const float g_lut[] = {0.1f, 0.5f, 0.9f} infers dim=3',
    rLut.ok && rLut.isAggregate && rLut.leaves.length === 3 && rLut.leaves[2].readExpr === 'g_lut[2]',
    rLut);

  // 指针成员表达式: float 成员不冗余强转但带空指针保护; 数组成员展开并逐项带空指针保护
  const rPtrFloat = H.parseWaveformTargetAtCursor(typeArena, 0, 'g_pctrl->v_bus', []);
  check('pointer member g_pctrl->v_bus resolves float with null guard',
    rPtrFloat.ok && !rPtrFloat.isAggregate && rPtrFloat.item.readExpr === '((g_pctrl) ? g_pctrl->v_bus : 0.0f)',
    rPtrFloat);

  const rPtrArr = H.parseWaveformTargetAtCursor(typeArena, 0, 'g_pctrl->raw_adc', []);
  check('pointer array member g_pctrl->raw_adc expands to 2 guarded cast leaves',
    rPtrArr.ok && rPtrArr.isAggregate && rPtrArr.leaves.length === 2 &&
    rPtrArr.leaves[1].readExpr === '((g_pctrl) ? (float)(g_pctrl->raw_adc[1]) : 0.0f)',
    rPtrArr);

  // 安全拦截: 裸指针、函数栈局部变量、函数内块级 static、局部指针箭头
  check('reject bare pointer g_raw_ptr', !H.parseWaveformTargetAtCursor(typeArena, 0, 'g_raw_ptr', []).ok);
  check('reject stack local stack_local', !H.parseWaveformTargetAtCursor(typeArena, 0, 'stack_local', []).ok);
  check('reject block-scoped static block_static with clear guidance',
    !H.parseWaveformTargetAtCursor(typeArena, 0, 'block_static', []).ok &&
    H.parseWaveformTargetAtCursor(typeArena, 0, 'block_static', []).reason.includes('块级 static'));
  check('reject local pointer arrow local_ptr->v_bus', !H.parseWaveformTargetAtCursor(typeArena, 0, 'local_ptr->v_bus', []).ok);
}

// =========================================================================
// 2. 真实工程 PCMC (PowerControl.c) 解析测试 (只读读取，绝不修改用户工程)
// =========================================================================
const pcmcPowerC = 'F:/qwe/NEW_Project/PCMC/Supercap/PowerControl.c';
const pcmcMainC = 'F:/qwe/NEW_Project/PCMC/Core/Src/main.c';
if (fs.existsSync(pcmcPowerC) && fs.existsSync(pcmcMainC)) {
  const pcSrc = fs.readFileSync(pcmcPowerC, 'utf8');
  const pcLines = pcSrc.split(/\r?\n/);

  const rMeasAll = H.parseWaveformTargetAtCursor(pcSrc, 0, 'meas', []);
  check('PCMC meas[5] expands to 5 float channels', rMeasAll.ok && rMeasAll.isAggregate && rMeasAll.leaves.length === 5);

  const rMeas0 = H.parseWaveformTargetAtCursor(pcSrc, 0, 'meas[0]', []);
  check('PCMC selecting meas[0] narrows directly to single scalar channel',
    rMeas0.ok && !rMeas0.isAggregate && rMeas0.item.expr === 'meas[0]' && rMeas0.item.readExpr === 'meas[0]');

  const rAccN = H.parseWaveformTargetAtCursor(pcSrc, 0, 'acc_n', []);
  check('PCMC static uint32_t acc_n on multi-declarator line recognized as static uint32_t scalar',
    rAccN.ok && !rAccN.isAggregate && rAccN.isStatic === true && rAccN.item.readExpr === '(float)(acc_n)', rAccN);

  const accLineIdx = pcLines.findIndex(l => l.includes('acc[5], acc_n'));
  const rWholeLine = H.parseWaveformTargetAtCursor(pcSrc, accLineIdx, '', []);
  check('PCMC blank-cursor on "static uint32_t acc[5], acc_n;" expands all 6 leaves (acc[0..4] + acc_n)',
    rWholeLine.ok && rWholeLine.isAggregate && rWholeLine.leaves.length === 6 &&
    rWholeLine.leaves[5].expr === 'acc_n' && rWholeLine.leaves[5].readExpr === '(float)(acc_n)',
    rWholeLine);

  const rAdc1 = H.parseWaveformTargetAtCursor(pcSrc, 0, 'hadc1_DMA', []);
  check('PCMC hadc1_DMA[Master_Count][3] resolves #define Master_Count=4 -> 12 uint32_t leaves',
    rAdc1.ok && rAdc1.isAggregate && rAdc1.leaves.length === 12 &&
    rAdc1.leaves[11].readExpr === '(float)(hadc1_DMA[3][2])');
}

// =========================================================================
// 3. CubeMX 顶层 USER CODE 锚点安全、跨文件交错通道生成、幂等与清空测试
// =========================================================================
{
  const cubeMain = [
    '/* USER CODE BEGIN Header */',
    '/* USER CODE END Header */',
    '#include "main.h"',
    '/* USER CODE BEGIN Includes */',
    '/* USER CODE END Includes */',
    '/* USER CODE BEGIN PV */',
    'volatile float g_ref = 1.0f;',
    'volatile int16_t g_err_i16 = -25;',
    '/* USER CODE END PV */',
    '/* USER CODE BEGIN PFP */',
    '/* USER CODE END PFP */',
    'int main(void)',
    '{',
    '  HAL_Init();',
    '  /* USER CODE BEGIN 2 */',
    '  /* USER CODE END 2 */',
    '  while (1)',
    '  {',
    '    /* USER CODE END WHILE */',
    '    /* USER CODE BEGIN 3 */',
    '  }',
    '  /* USER CODE END 3 */',
    '}',
    '/* USER CODE BEGIN 4 */',
    '/* USER CODE END 4 */',
    'void Error_Handler(void)',
    '{',
    '  /* USER CODE BEGIN Error_Handler_Debug */',
    '  while (1) {}',
    '  /* USER CODE END Error_Handler_Debug */',
    '}',
    '#ifdef USE_FULL_ASSERT',
    'void assert_failed(uint8_t *file, uint32_t line)',
    '{',
    '  /* USER CODE BEGIN 6 */',
    '  /* USER CODE END 6 */',
    '}',
    '#endif'
  ].join('\n');

  const powerModule = [
    '#include <stdint.h>',
    '#define Master_Count 4',
    'typedef struct { float k, b; } Cal_t;',
    'static Cal_t cal[2] = { {1.0f, 0.0f}, {2.0f, 0.5f} };',
    'static uint32_t acc[2] = { 100u, 200u }, acc_n = 7u;',
    'volatile float meas[2] = { 12.3f, 24.6f };',
    'void Power_Step(void) { acc[0] += acc_n; (void)cal; }'
  ].join('\n');

  // 交错通道顺序: CH0 来自 main.c, CH1 来自 PowerControl.c, CH2 来自 main.c, CH3/CH4 来自 PowerControl.c
  const cfgInterleaved = {
    hz: 500,
    mode: 'poll',
    channels: [
      { expr: 'g_ref', label: 'g_ref', cType: 'float', needsCast: false, file: 'Core/Src/main.c' },
      { expr: 'meas[0]', label: 'meas[0]', cType: 'float', needsCast: false, file: 'Supercap/PowerControl.c' },
      { expr: 'g_err_i16', label: 'g_err_i16', cType: 'int16_t', needsCast: true, file: 'Core/Src/main.c' },
      { expr: 'acc_n', label: 'acc_n', cType: 'uint32_t', needsCast: true, file: 'Supercap/PowerControl.c' },
      { expr: 'cal[1].b', label: 'cal[1].b', cType: 'float', needsCast: false, file: 'Supercap/PowerControl.c' }
    ]
  };

  const extItems = cfgInterleaved.channels.filter(c => c.file === 'Supercap/PowerControl.c');
  const fnName = H.waveFillFunctionNameForFile('Supercap/PowerControl.c');
  check('waveFillFunctionNameForFile -> RTT_WaveFill_PowerControl', fnName === 'RTT_WaveFill_PowerControl');

  const pcGen1 = H.upsertFileWaveformFill(powerModule, fnName, extItems);
  const pcGen2 = H.upsertFileWaveformFill(pcGen1.content, fnName, extItems);
  check('upsertFileWaveformFill is idempotent', pcGen1.content === pcGen2.content);

  const mGen1 = H.upsertMainWaveformCode(cubeMain, cfgInterleaved, 'Core/Src/main.c');
  const mGen2 = H.upsertMainWaveformCode(mGen1.content, cfgInterleaved, 'Core/Src/main.c');
  check('upsertMainWaveformCode is idempotent', mGen1.content === mGen2.content);

  // 验证生成函数定义落在顶层 USER CODE BEGIN 4 ~ USER CODE END 4 内，绝不误入 Error_Handler 或 #ifdef USE_FULL_ASSERT
  const posStepDef = mGen1.content.indexOf('void RTT_Waveform_AutoStep(void)\n{');
  const posBegin4 = mGen1.content.indexOf('/* USER CODE BEGIN 4 */');
  const posEnd4 = mGen1.content.indexOf('/* USER CODE END 4 */');
  const posErrHandler = mGen1.content.indexOf('void Error_Handler(void)');
  check('CubeMX: RTT_Waveform_AutoStep placed inside top-level USER CODE 4 before Error_Handler',
    posStepDef > posBegin4 && posStepDef < posEnd4 && posEnd4 < posErrHandler,
    { posBegin4, posStepDef, posEnd4, posErrHandler });

  check('interleaved channels use temporary buffer _tmp_RTT_WaveFill_PowerControl',
    mGen1.content.includes('float _tmp_RTT_WaveFill_PowerControl[3];') &&
    mGen1.content.includes('HAL_GetTick()') &&
    mGen1.content.includes('RTT_Waveform_AutoPoll();'));

  const parsedCfg = H.readWaveformConfig(mGen1.content);
  check('readWaveformConfig round-trips 5 channels & hz=500',
    parsedCfg.hz === 500 && parsedCfg.channels.length === 5 && parsedCfg.channels[3].expr === 'acc_n');

  // 连续通道零拷贝测试: 全部外部通道相邻时直接传 &_jf[0]
  const cfgContig = {
    hz: 1000,
    mode: 'isr',
    isrDiv: 20,
    channels: extItems
  };
  const mContig = H.upsertMainWaveformCode(mGen1.content, cfgContig, 'Core/Src/main.c');
  check('contiguous external channels use zero-copy &_jf[0] and ISR mode omits while(1) AutoPoll call',
    mContig.content.includes('RTT_WaveFill_PowerControl(&_jf[0]);') &&
    !mContig.content.includes('RTT_Waveform_AutoPoll();') &&
    mContig.content.includes('s_rtt_isr_div >= 20u'));

  // =========================================================================
  // 4. arm-none-eabi-gcc 真实交叉编译 + 链接验证 (-Wall -Wextra -Werror)
  // =========================================================================
  const gccCheck = cp.spawnSync('arm-none-eabi-gcc', ['--version'], { encoding: 'utf8' });
  if (gccCheck.status === 0) {
    const tmpBuild = fs.mkdtempSync(path.join(os.tmpdir(), 'rtt_wave_gcc_'));
    try {
      // 提供最小 main.h (模拟 STM32 HAL_Init / HAL_GetTick)
      fs.writeFileSync(path.join(tmpBuild, 'main.h'), [
        '#pragma once',
        '#include <stdint.h>',
        'static inline void HAL_Init(void) {}',
        'static inline uint32_t HAL_GetTick(void) { static uint32_t t = 0; return ++t; }'
      ].join('\n'), 'utf8');
      fs.writeFileSync(path.join(tmpBuild, 'PowerControl.c'), pcGen1.content, 'utf8');
      // 让 main() 执行一次循环后退出，便于链接成完整无警告固件对象
      const testableMain = mGen1.content.replace('while (1)', 'for (int _k = 0; _k < 2; ++_k)');
      fs.writeFileSync(path.join(tmpBuild, 'main.c'), testableMain, 'utf8');

      const rttCoreDir = path.join(ROOT, 'firmware', 'rtt_core');
      const seggerDir = path.join(rttCoreDir, 'SEGGER_RTT');
      const cFlags = [
        '-mcpu=cortex-m4', '-mthumb', '-mfpu=fpv4-sp-d16', '-mfloat-abi=hard',
        '-std=c99', '-Os', '-Wall', '-Wextra', '-Werror', '-Wcast-align',
        `-I${tmpBuild}`, `-I${rttCoreDir}`, `-I${seggerDir}`
      ];

      for (const [srcFile, objName] of [
        [path.join(tmpBuild, 'PowerControl.c'), 'PowerControl.o'],
        [path.join(tmpBuild, 'main.c'), 'main.o'],
        [path.join(rttCoreDir, 'rtt_waveform.c'), 'rtt_waveform.o'],
        [path.join(rttCoreDir, 'rtt_param_parser.c'), 'rtt_param_parser.o'],
      ]) {
        const res = cp.spawnSync('arm-none-eabi-gcc', [...cFlags, '-c', srcFile, '-o', path.join(tmpBuild, objName)], { encoding: 'utf8' });
        check(`arm-none-eabi-gcc (-Wall -Wextra -Werror) compiles ${objName}`, res.status === 0, res.stderr);
      }

      const seggerRes = cp.spawnSync('arm-none-eabi-gcc', [
        '-mcpu=cortex-m4', '-mthumb', '-mfpu=fpv4-sp-d16', '-mfloat-abi=hard', '-std=c99', '-Os',
        `-I${seggerDir}`, '-c', path.join(seggerDir, 'SEGGER_RTT.c'), '-o', path.join(tmpBuild, 'SEGGER_RTT.o')
      ], { encoding: 'utf8' });
      check('arm-none-eabi-gcc compiles SEGGER_RTT.o', seggerRes.status === 0, seggerRes.stderr);

      const seggerPrintfRes = cp.spawnSync('arm-none-eabi-gcc', [
        '-mcpu=cortex-m4', '-mthumb', '-mfpu=fpv4-sp-d16', '-mfloat-abi=hard', '-std=c99', '-Os',
        `-I${seggerDir}`, '-c', path.join(seggerDir, 'SEGGER_RTT_printf.c'), '-o', path.join(tmpBuild, 'SEGGER_RTT_printf.o')
      ], { encoding: 'utf8' });
      check('arm-none-eabi-gcc compiles SEGGER_RTT_printf.o', seggerPrintfRes.status === 0, seggerPrintfRes.stderr);

      const linkRes = cp.spawnSync('arm-none-eabi-gcc', [
        '-mcpu=cortex-m4', '-mthumb', '-mfpu=fpv4-sp-d16', '-mfloat-abi=hard',
        '--specs=nosys.specs', '-Wl,-e,main',
        path.join(tmpBuild, 'main.o'),
        path.join(tmpBuild, 'PowerControl.o'),
        path.join(tmpBuild, 'rtt_waveform.o'),
        path.join(tmpBuild, 'rtt_param_parser.o'),
        path.join(tmpBuild, 'SEGGER_RTT.o'),
        path.join(tmpBuild, 'SEGGER_RTT_printf.o'),
        '-o', path.join(tmpBuild, 'wave_test.elf')
      ], { encoding: 'utf8' });
      check('arm-none-eabi-gcc links multi-file RTT_WaveFill_PowerControl + RTT_Waveform_AutoStep into ELF',
        linkRes.status === 0, linkRes.stderr);
    } finally {
      fs.rmSync(tmpBuild, { recursive: true, force: true });
    }
  } else {
    console.log('[SKIP] arm-none-eabi-gcc not in PATH');
  }

  // 清空全部通道后源码零死代码残留验证
  const pcClean = H.upsertFileWaveformFill(pcGen1.content, fnName, []);
  check('clearing external file items removes RTT_WaveFill_PowerControl completely',
    !pcClean.content.includes('RTT_WaveFill_PowerControl') && pcClean.content.includes('Power_Step'));

  const mClean = H.upsertMainWaveformCode(mGen1.content, { hz: 1000, mode: 'poll', channels: [] }, 'Core/Src/main.c');
  check('clearing main.c channels removes AutoStep, AutoPoll, and extern prototypes cleanly',
    !mClean.content.includes('RTT_Waveform_Auto') &&
    !mClean.content.includes('RTT_WaveFill_PowerControl') &&
    !mClean.content.includes('@RTT_WAVE_CONFIG'));
}

// =========================================================================
// 5. 手写 RTT_SEND_JUSTFLOAT 冲突检测、追加与注释 + 前后端通道名同步测试
// =========================================================================
{
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'rtt_wave_sync_'));
  try {
    fs.mkdirSync(path.join(tmpWs, 'Core', 'Src'), { recursive: true });
    const manualMain = [
      '#include "rtt_waveform.h"',
      'int main(void) {',
      '  while (1) {',
      '    RTT_SEND_JUSTFLOAT(ref, s_plant_y);',
      '  }',
      '}'
    ].join('\n');
    const mainPath = path.join(tmpWs, 'Core', 'Src', 'main.c');
    fs.writeFileSync(mainPath, manualMain, 'utf8');

    const hits = H.scanManualJustFloatCalls(tmpWs);
    check('scanManualJustFloatCalls detects manual RTT_SEND_JUSTFLOAT in main.c',
      hits.length === 1 && hits[0].macro === 'RTT_SEND_JUSTFLOAT' && hits[0].line === 4, hits);

    const appRes = H.appendExprsToManualJustFloat(manualMain, ['(float)(acc_n)', '((p_ctrl) ? (float)(p_ctrl->i_L) : 0.0f)']);
    check('appendExprsToManualJustFloat appends cast & null-guarded exprs cleanly (total=4)',
      appRes.changed && appRes.totalChannels === 4 &&
      appRes.content.includes('RTT_SEND_JUSTFLOAT(ref, s_plant_y, (float)(acc_n), ((p_ctrl) ? (float)(p_ctrl->i_L) : 0.0f));'),
      appRes);

    fs.writeFileSync(mainPath, appRes.content, 'utf8');
    const jsScanned = H.scanWaveformChannels(tmpWs);
    check('c_helper.scanWaveformChannels strips casts & null-guards -> clean names',
      JSON.stringify(jsScanned) === JSON.stringify(['ref', 's_plant_y', 'acc_n', 'p_ctrl->i_L']),
      jsScanned);

    // 调用 Python rtt_bridge.scan_workspace_wave_channels 验证后端提取完全一致
    const pyScript = [
      'import json, sys',
      'from pathlib import Path',
      `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'host', 'server'))})`,
      'import rtt_bridge',
      `ws = Path(${JSON.stringify(tmpWs)})`,
      'print(json.dumps(rtt_bridge.scan_workspace_wave_channels(ws)))'
    ].join('\n');
    const pyRes1 = cp.spawnSync('python', ['-c', pyScript], { encoding: 'utf8' });
    check('rtt_bridge.scan_workspace_wave_channels matches manual RTT_SEND_JUSTFLOAT clean names',
      pyRes1.status === 0 && JSON.stringify(JSON.parse(pyRes1.stdout.trim())) === JSON.stringify(['ref', 's_plant_y', 'acc_n', 'p_ctrl->i_L']),
      pyRes1.stdout || pyRes1.stderr);

    // 注释旧手写调用并写入 @RTT_WAVE_CONFIG，再次验证前后端同步
    const commented = H.commentOutManualJustFloat(appRes.content);
    check('commentOutManualJustFloat comments out manual call safely',
      commented.changed && H.stripCommentsAndStrings(commented.content).indexOf('RTT_SEND_JUSTFLOAT') === -1);

    const autoMain = H.upsertMainWaveformCode(commented.content, {
      hz: 1000,
      mode: 'poll',
      channels: [
        { expr: 'meas[0]', label: 'meas[0]', cType: 'float', needsCast: false, file: 'Supercap/PowerControl.c' },
        { expr: 'acc_n', label: 'acc_n', cType: 'uint32_t', needsCast: true, file: 'Supercap/PowerControl.c' },
        { expr: 'v_out', label: 'v_out', cType: 'float', needsCast: false, file: 'Core/Src/main.c' }
      ]
    }, 'Core/Src/main.c');
    fs.writeFileSync(mainPath, autoMain.content, 'utf8');

    const pyRes2 = cp.spawnSync('python', ['-c', pyScript], { encoding: 'utf8' });
    check('rtt_bridge.scan_workspace_wave_channels extracts @RTT_WAVE_CONFIG channel labels',
      pyRes2.status === 0 && JSON.stringify(JSON.parse(pyRes2.stdout.trim())) === JSON.stringify(['meas[0]', 'acc_n', 'v_out']),
      pyRes2.stdout || pyRes2.stderr);

    // 验证 app.js 的 applyWorkspaceWaveChannels 联动更新示波器图例与右上角遥测磁贴
    const appSrc = fs.readFileSync(path.join(ROOT, 'host', 'web', 'app.js'), 'utf8');
    const secA = appSrc.indexOf('// ================= 实时遥测数据监控看板');
    const secB = appSrc.indexOf('// ================= 终端输出与交互');
    const sliceCode = appSrc.slice(secA, secB);

    function mkEl(tag) {
      const el = {
        tag, children: [], className: '', title: '', style: {}, listeners: {}, dataset: {}, parent: null,
        classList: { _s: new Set(), toggle(c, on) { on ? this._s.add(c) : this._s.delete(c); }, add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, has(c) { return this._s.has(c); } },
        append(...k) { k.forEach(x => { x.parent = this; }); this.children.push(...k); },
        appendChild(k) { k.parent = this; this.children.push(k); },
        remove() { if (this.parent) { const i = this.parent.children.indexOf(this); if (i >= 0) this.parent.children.splice(i, 1); this.parent = null; } },
        addEventListener(ev, fn) { this.listeners[ev] = fn; },
        getBoundingClientRect() { return { width: 600 }; },
        querySelector() { return null; }
      };
      Object.defineProperty(el, 'textContent', { get() { return this._t || ''; }, set(v) { this._t = String(v); if (v === '') this.children = []; } });
      Object.defineProperty(el, 'innerHTML', { get() { return this._h || ''; }, set(v) { this._h = String(v); this.children = []; } });
      return el;
    }
    const ctxStub = new Proxy({}, { get(t, p) { return t[p] !== undefined ? t[p] : () => {}; }, set(t, p, v) { t[p] = v; return true; } });
    const canvas = mkEl('canvas'); canvas.getContext = () => ctxStub; canvas.parentElement = mkEl('div');
    const nodes = { waveCanvas: canvas, 'wave-info': mkEl('span'), 'wave-legend': mkEl('div'), 'wave-window': mkEl('select'), 'btn-wave-pause': mkEl('button') };
    nodes['wave-window'].value = '2';
    const timers = [];
    const ls = {};
    const sandbox = {
      document: { getElementById: id => nodes[id] || null, createElement: mkEl },
      window: { addEventListener() {}, prompt: () => null },
      localStorage: { getItem: k => ls[k] || null, setItem: (k, v) => { ls[k] = v; } },
      performance: { now: () => 1000 },
      requestAnimationFrame: () => {},
      setTimeout: fn => { timers.push(fn); return timers.length; },
      clearTimeout: () => {},
      setInterval: () => 1,
      els: { telemetryGrid: mkEl('div'), teleRateBadge: mkEl('span'), btnClearTele: null, canvas },
      telemetryHistory: { target: new Array(100).fill(0), actual: new Array(100).fill(0) },
      MAX_HISTORY: 100,
      isConnected: true,
      ctx: ctxStub
    };
    const vmFn = new Function(...Object.keys(sandbox), sliceCode + '\nreturn { setupTelemetryDashboard, setupWavePanel, handleWave, applyWorkspaceWaveChannels, wave, teleMetrics: () => teleMetrics };');
    const ui = vmFn(...Object.values(sandbox));
    ui.setupTelemetryDashboard();
    ui.setupWavePanel();

    // 先下发工程通道名，再收到首帧 Ch1 波形
    ui.applyWorkspaceWaveChannels(['meas[0]', 'acc_n', 'v_out']);
    ui.handleWave({ nch: 3, frames: [[12.4, 512, 24.1]], fps: 500, decim: 1, resync: 0 });
    while (timers.length) timers.shift()();
    check('app.js: pre-synced workspace wave_channels populate legend & dashboard tiles automatically',
      nodes['wave-legend'].children[0].children[1].textContent === 'meas[0]' &&
      nodes['wave-legend'].children[1].children[1].textContent === 'acc_n' &&
      ui.teleMetrics().has('meas[0]') &&
      ui.teleMetrics().get('v_out').valEl.textContent === '24.1');

    // 运行中在 VS Code 修改波形通道 -> 热更新图例与看板磁贴，移除旧磁贴
    ui.applyWorkspaceWaveChannels(['raw4[0]', 'acc_n', 'i_cap']);
    while (timers.length) timers.shift()();
    check('app.js: live workspace_updated hot-renames legend & dashboard tiles and cleans old tile',
      !ui.teleMetrics().has('meas[0]') &&
      ui.teleMetrics().has('raw4[0]') &&
      ui.teleMetrics().get('i_cap').valEl.textContent === '24.1');

    // 空数组 (无配置工程) 不冲掉已有自定义名称
    ui.applyWorkspaceWaveChannels([]);
    check('app.js: empty wave_channels preserves existing custom channel names',
      ui.wave.names[0] === 'raw4[0]' && ui.wave.names[2] === 'i_cap');

    // 从 4 通道缩减到 2 通道时，自动清理越界通道上的旧工作区通道名，并支持 32 字符长通道名
    ui.applyWorkspaceWaveChannels(['a', 'b', 'c', 'd_very_long_struct_member_name']);
    check('app.js: preserves 32-char channel name without 24-char truncation',
      ui.wave.names[3] === 'd_very_long_struct_member_name', ui.wave.names[3]);
    ui.applyWorkspaceWaveChannels(['a', 'b']);
    check('app.js: shrinking workspace wave_channels clears stale auto-synced names beyond new length',
      ui.wave.names[0] === 'a' && ui.wave.names[1] === 'b' && ui.wave.names[2] === 'CH2',
      ui.wave.names);

    // =========================================================================
    // 6. 代码审查回归检查 (v1.4.1): extension.js / typedef / 同名文件 / 头文件重定向 / ISR 注释 / +Inf
    // =========================================================================
    const extSrc = fs.readFileSync(path.join(ROOT, 'vscode-extension', 'extension.js'), 'utf8');
    check('extension.js: no undeclared outputChannel identifier (uses getOutputChannel)',
      !/\boutputChannel\b/.test(extSrc));
    const rpIdxParent = extSrc.indexOf("path.resolve(__dirname, '..')");
    const rpIdxBackend = extSrc.indexOf("path.join(__dirname, 'backend')");
    check('extension.js: resolveRootPath checks parent repo root before packaged backend',
      rpIdxParent > 0 && rpIdxBackend > rpIdxParent, { rpIdxParent, rpIdxBackend });
    const addWaveFnSlice = extSrc.slice(extSrc.indexOf('async function addToWaveformCommand()'), extSrc.indexOf('async function manageWaveformCommand()'));
    check('extension.js: addToWaveformCommand avoids --patch-main race during auto-sync',
      addWaveFnSlice.includes("'--patch-cmake'") && !addWaveFnSlice.includes("'--patch-main'"));
    check('extension.js: has isHeaderFile + findDefiningSourceFile guard for .h files',
      extSrc.includes('isHeaderFile') && extSrc.includes('findDefiningSourceFile'));

    // typedef 与缩写标量识别
    const tdCode = [
      'typedef float ctrl_real_t;',
      'typedef struct { fp32 kp; u16 cnt; real32_T err; } Ctrl_t;',
      'typedef Ctrl_t MyCtrl_t;',
      'ctrl_real_t g_bus_ref = 12.0f;',
      'MyCtrl_t g_ctrl;'
    ].join('\n');
    const pAliasScalar = H.parseWaveformTargetAtCursor(tdCode, 3, 'g_bus_ref');
    check('c_helper: recognizes typedef float alias ctrl_real_t',
      pAliasScalar.ok && !pAliasScalar.isAggregate && pAliasScalar.item.needsCast === false, pAliasScalar);
    const pAliasStruct = H.parseWaveformTargetAtCursor(tdCode, 4, 'g_ctrl');
    check('c_helper: recognizes typedef struct alias MyCtrl_t & fp32/u16/real32_T leaves',
      pAliasStruct.ok && pAliasStruct.isAggregate &&
      pAliasStruct.leaves.length === 3 &&
      pAliasStruct.leaves[0].cType === 'fp32' && !pAliasStruct.leaves[0].needsCast &&
      pAliasStruct.leaves[1].cType === 'u16' && pAliasStruct.leaves[1].needsCast &&
      pAliasStruct.leaves[2].cType === 'real32_T' && !pAliasStruct.leaves[2].needsCast,
      pAliasStruct.leaves);

    // 跨目录同名 .c 文件不撞函数名 + ISR 注释指向 RTT_Waveform_AutoPoll
    const extList = ['Core/Src/tim.c', 'App/tim.c'];
    check('c_helper: waveFillFunctionNameForFile disambiguates same basename across directories',
      H.waveFillFunctionNameForFile('Core/Src/tim.c', extList) === 'RTT_WaveFill_Core_Src_tim' &&
      H.waveFillFunctionNameForFile('App/tim.c', extList) === 'RTT_WaveFill_App_tim' &&
      H.waveFillFunctionNameForFile('Supercap/PowerControl.c', ['Supercap/PowerControl.c']) === 'RTT_WaveFill_PowerControl');

    const mIsr = H.upsertMainWaveformCode('int main(void){ while(1){} }', {
      hz: 1000,
      mode: 'isr',
      isrDiv: 15,
      channels: [{ expr: 'v_cap', label: 'v_cap', cType: 'float', needsCast: false, file: 'Core/Src/main.c' }]
    }, 'Core/Src/main.c');
    check('c_helper: ISR mode comment tells user to call RTT_Waveform_AutoPoll()',
      mIsr.content.includes('调用 RTT_Waveform_AutoPoll()') && !mIsr.content.includes('调用 RTT_Waveform_AutoStep()'));

    // 头文件右键定位回真实 .c 定义文件 + 非 main.c 手写 RTT_SEND_JUSTFLOAT 扫描 + 32 字符通道名保留
    fs.mkdirSync(path.join(tmpWs, 'Supercap'), { recursive: true });
    fs.writeFileSync(path.join(tmpWs, 'Supercap', 'PowerControl.h'), 'extern volatile float g_vbus;\n', 'utf8');
    fs.writeFileSync(path.join(tmpWs, 'Supercap', 'PowerControl.c'), 'volatile float g_vbus = 24.0f;\n', 'utf8');
    fs.writeFileSync(path.join(tmpWs, 'Core', 'Src', 'main.c'), 'int main(void) { while(1){} }\n', 'utf8');
    fs.writeFileSync(path.join(tmpWs, 'Supercap', 'User_Task.c'),
      'void Task(void) { RTT_SEND_JUSTFLOAT(g_supercap.v_cap_filtered, (float)(acc_n)); }\n', 'utf8');

    const defSrc = H.findDefiningSourceFile(tmpWs, 'g_vbus', path.join(tmpWs, 'Supercap', 'PowerControl.h'));
    check('c_helper: findDefiningSourceFile resolves .h symbol to defining .c file',
      defSrc && path.resolve(defSrc) === path.resolve(path.join(tmpWs, 'Supercap', 'PowerControl.c')), defSrc);

    const jsOtherNames = H.scanWaveformChannels(tmpWs);
    check('c_helper: scanWaveformChannels finds manual RTT_SEND_JUSTFLOAT in non-main .c file & keeps >24 chars',
      JSON.stringify(jsOtherNames) === JSON.stringify(['g_supercap.v_cap_filtered', 'acc_n']), jsOtherNames);
    const pyRes3 = cp.spawnSync('python', ['-c', pyScript], { encoding: 'utf8' });
    check('rtt_bridge: scan_workspace_wave_channels finds non-main .c & preserves up to 32 chars',
      pyRes3.status === 0 && JSON.stringify(JSON.parse(pyRes3.stdout.trim())) === JSON.stringify(['g_supercap.v_cap_filtered', 'acc_n']),
      pyRes3.stdout || pyRes3.stderr);

    // 固件 rtt_waveform.c 保护 +Inf (0x7F800000) 不产生假帧尾失步
    const wfCSrc = fs.readFileSync(path.join(ROOT, 'firmware', 'rtt_core', 'rtt_waveform.c'), 'utf8');
    check('rtt_waveform.c sanitizes +Inf (0x7F800000u) payload words to qNaN',
      wfCSrc.includes('0x7F800000u') && wfCSrc.includes('0x7FC00000u'));

    // =========================================================================
    // 7. v1.2 机器人电控分享版回归检查 (FreeRTOS / C++ extern "C" / 主板探测 / 零隐私泄漏)
    // =========================================================================
    const readmeExtSrc = fs.readFileSync(path.join(ROOT, 'vscode-extension', 'README.md'), 'utf8');
    const cHelperSrc = fs.readFileSync(path.join(ROOT, 'vscode-extension', 'c_helper.js'), 'utf8');
    check('release hygiene: zero hardcoded F:\\.gemini / F:\\miniconda3 / F:\\qwe in extension files',
      !/(F:\\\\?\.gemini|F:\\\\?miniconda3|F:\\\\?qwe)/i.test(extSrc + '\n' + cHelperSrc + '\n' + readmeExtSrc));

    // (a) FreeRTOS 工程: main.c 绝不向 osKernelStart 后的死 while(1) 插轮询，改为注入 freertos.c StartDefaultTask
    const frWs = path.join(tmpWs, 'robot_freertos');
    fs.mkdirSync(path.join(frWs, 'Core', 'Src'), { recursive: true });
    fs.mkdirSync(path.join(frWs, 'rtt_core'), { recursive: true });
    fs.writeFileSync(path.join(frWs, 'rtt_core', 'rtt_param_parser.c'), '/* stub */\n', 'utf8');
    const frMain = [
      '#include "main.h"',
      '#include "cmsis_os.h"',
      '/* USER CODE BEGIN Includes */',
      '/* USER CODE END Includes */',
      '/* USER CODE BEGIN PFP */',
      '/* USER CODE END PFP */',
      'int main(void) {',
      '  HAL_Init();',
      '  /* USER CODE BEGIN 2 */',
      '  /* USER CODE END 2 */',
      '  osKernelInitialize();',
      '  MX_FREERTOS_Init();',
      '  osKernelStart();',
      '  while (1) {',
      '    /* USER CODE BEGIN 3 */',
      '  }',
      '}',
      '/* USER CODE BEGIN 4 */',
      '/* USER CODE END 4 */'
    ].join('\n');
    const frTask = [
      '#include "FreeRTOS.h"',
      '#include "cmsis_os.h"',
      '/* USER CODE BEGIN FunctionPrototypes */',
      '/* USER CODE END FunctionPrototypes */',
      'void StartDefaultTask(void *argument) {',
      '  for(;;) {',
      '    osDelay(1);',
      '  }',
      '}'
    ].join('\n');
    fs.writeFileSync(path.join(frWs, 'Core', 'Src', 'main.c'), frMain, 'utf8');
    fs.writeFileSync(path.join(frWs, 'Core', 'Src', 'freertos.c'), frTask, 'utf8');

    check('FreeRTOS: detectFreeRTOS returns true', H.detectFreeRTOS(frWs, frMain) === true);
    const frMainGen = H.upsertMainWaveformCode(frMain, {
      hz: 500, mode: 'poll',
      channels: [{ expr: 'lqr_k[0]', label: 'lqr_k[0]', cType: 'float', needsCast: false, file: 'Core/Src/wheel_leg.cpp' }]
    }, 'Core/Src/main.c', { isFreeRTOS: true });
    const posSched = frMainGen.content.indexOf('osKernelStart();');
    const posInit = frMainGen.content.indexOf('RTT_Param_Init();');
    const afterSched = frMainGen.content.slice(posSched);
    check('FreeRTOS: Init before osKernelStart, NO Poll in dead while(1) after osKernelStart',
      posInit > 0 && posInit < posSched &&
      !afterSched.includes('RTT_Param_Poll();') &&
      !afterSched.includes('RTT_Waveform_AutoPoll();'),
      { posInit, posSched });

    const frInjected = H.injectFreeRTOSPolling(frTask, { includeParamPoll: true, includeWavePoll: true });
    const frInjected2 = H.injectFreeRTOSPolling(frInjected.content, { includeParamPoll: true, includeWavePoll: true });
    check('FreeRTOS: injectFreeRTOSPolling injects Poll & AutoPoll into StartDefaultTask idempotently',
      frInjected.injected && !frInjected.slowWarning &&
      frInjected.content.includes('extern void RTT_Param_Poll(void);') &&
      frInjected.content.includes('extern void RTT_Waveform_AutoPoll(void);') &&
      frInjected.content.includes('RTT_Param_Poll();') &&
      frInjected.content.includes('RTT_Waveform_AutoPoll();') &&
      frInjected.content === frInjected2.content,
      frInjected);

    fs.writeFileSync(path.join(frWs, 'Core', 'Src', 'main.c'), frMainGen.content, 'utf8');
    fs.writeFileSync(path.join(frWs, 'Core', 'Src', 'freertos.c'), frInjected.content, 'utf8');
    const frDiag = H.inspectWorkspace(frWs);
    check('FreeRTOS: inspectWorkspace recognizes isFreeRTOS & mainHasPoll from freertos.c -> fullyIntegrated',
      frDiag.isFreeRTOS && frDiag.mainHasInit && frDiag.mainHasPoll && frDiag.fullyIntegrated, frDiag);

    // (b) C++ (.cpp) extern "C" 导出 + arm-none-eabi-g++ / gcc 真实混编链接验证
    const cppSrc = [
      '#include <stdint.h>',
      'volatile float lqr_k[2] = { 12.5f, 3.4f };',
      'struct LegState { float pitch; int16_t wheel_rpm; };',
      'static LegState g_leg = { 0.02f, 120 };'
    ].join('\n');
    const cppReg1 = H.upsertFileRegisterFunction(cppSrc, 'RTT_Register_wheel_leg', ['RTT_REGISTER_FLOAT("lqr_k[0]", lqr_k[0], -100.0f, 100.0f, NULL);'], true);
    const cppReg2 = H.upsertFileRegisterFunction(cppReg1.content, 'RTT_Register_wheel_leg', ['RTT_REGISTER_FLOAT("lqr_k[0]", lqr_k[0], -100.0f, 100.0f, NULL);'], true);
    const cppWf1 = H.upsertFileWaveformFill(cppReg2.content, 'RTT_WaveFill_wheel_leg', [
      { expr: 'g_leg.pitch', cType: 'float', needsCast: false, readExpr: 'g_leg.pitch' },
      { expr: 'g_leg.wheel_rpm', cType: 'int16_t', needsCast: true, readExpr: '(float)(g_leg.wheel_rpm)' }
    ], true);
    check('C++: upsertFileRegisterFunction & upsertFileWaveformFill emit extern "C" and stay idempotent',
      cppReg1.content === cppReg2.content &&
      cppReg1.content.includes('extern "C" {') &&
      cppWf1.content.includes('RTT_WaveFill_wheel_leg(float *dst)') &&
      (cppWf1.content.match(/extern "C" \{/g) || []).length === 2);

    const gppCheck = cp.spawnSync('arm-none-eabi-g++', ['--version'], { encoding: 'utf8' });
    if (gppCheck.status === 0) {
      const tmpCpp = fs.mkdtempSync(path.join(os.tmpdir(), 'rtt_cpp_mix_'));
      try {
        fs.writeFileSync(path.join(tmpCpp, 'wheel_leg.cpp'), cppWf1.content, 'utf8');
        fs.writeFileSync(path.join(tmpCpp, 'main.c'), [
          '#include "rtt_param_parser.h"',
          '#include "rtt_waveform.h"',
          'extern void RTT_Register_wheel_leg(void);',
          'extern void RTT_WaveFill_wheel_leg(float *dst);',
          'int main(void) {',
          '  float buf[2];',
          '  RTT_Param_Init();',
          '  RTT_Waveform_Init_Default();',
          '  RTT_Register_wheel_leg();',
          '  RTT_WaveFill_wheel_leg(buf);',
          '  RTT_Send_JustFloat(RTT_WAVEFORM_DEFAULT_CHANNEL, buf, 2u);',
          '  return 0;',
          '}'
        ].join('\n'), 'utf8');
        const rttCoreDir = path.join(ROOT, 'firmware', 'rtt_core');
        const seggerDir = path.join(rttCoreDir, 'SEGGER_RTT');
        const baseFlags = ['-mcpu=cortex-m4', '-mthumb', '-mfpu=fpv4-sp-d16', '-mfloat-abi=hard', '-Os', `-I${rttCoreDir}`, `-I${seggerDir}`];
        const rCpp = cp.spawnSync('arm-none-eabi-g++', [...baseFlags, '-fno-exceptions', '-fno-rtti', '-Wall', '-Wextra', '-Werror', '-c', path.join(tmpCpp, 'wheel_leg.cpp'), '-o', path.join(tmpCpp, 'wheel_leg.o')], { encoding: 'utf8' });
        const rC = cp.spawnSync('arm-none-eabi-gcc', [...baseFlags, '-std=c99', '-Wall', '-Wextra', '-Werror', '-c', path.join(tmpCpp, 'main.c'), '-o', path.join(tmpCpp, 'main.o')], { encoding: 'utf8' });
        const rWf = cp.spawnSync('arm-none-eabi-gcc', [...baseFlags, '-std=c99', '-c', path.join(rttCoreDir, 'rtt_waveform.c'), '-o', path.join(tmpCpp, 'rtt_waveform.o')], { encoding: 'utf8' });
        const rPm = cp.spawnSync('arm-none-eabi-gcc', [...baseFlags, '-std=c99', '-c', path.join(rttCoreDir, 'rtt_param_parser.c'), '-o', path.join(tmpCpp, 'rtt_param_parser.o')], { encoding: 'utf8' });
        const rSg = cp.spawnSync('arm-none-eabi-gcc', [...baseFlags, '-std=c99', '-c', path.join(seggerDir, 'SEGGER_RTT.c'), '-o', path.join(tmpCpp, 'SEGGER_RTT.o')], { encoding: 'utf8' });
        const rSp = cp.spawnSync('arm-none-eabi-gcc', [...baseFlags, '-std=c99', '-c', path.join(seggerDir, 'SEGGER_RTT_printf.c'), '-o', path.join(tmpCpp, 'SEGGER_RTT_printf.o')], { encoding: 'utf8' });
        const rLink = cp.spawnSync('arm-none-eabi-gcc', [
          '-mcpu=cortex-m4', '-mthumb', '-mfpu=fpv4-sp-d16', '-mfloat-abi=hard', '--specs=nosys.specs', '-Wl,-e,main',
          path.join(tmpCpp, 'main.o'), path.join(tmpCpp, 'wheel_leg.o'), path.join(tmpCpp, 'rtt_waveform.o'),
          path.join(tmpCpp, 'rtt_param_parser.o'), path.join(tmpCpp, 'SEGGER_RTT.o'), path.join(tmpCpp, 'SEGGER_RTT_printf.o'),
          '-o', path.join(tmpCpp, 'cpp_mix.elf')
        ], { encoding: 'utf8' });
        check('arm-none-eabi-g++ + gcc links C++ extern "C" RTT_Register & RTT_WaveFill cleanly',
          rCpp.status === 0 && rC.status === 0 && rWf.status === 0 && rPm.status === 0 && rSg.status === 0 && rSp.status === 0 && rLink.status === 0,
          rCpp.stderr || rC.stderr || rLink.stderr);
      } finally {
        fs.rmSync(tmpCpp, { recursive: true, force: true });
      }
    }

    // (c) 机器人主流板卡识别 (DJI A板 F427 MDK-ARM/.uvprojx, H743 cmake/stm32cubemx)
    const Module = require('module');
    const origLoad = Module._load;
    Module._load = function (req, parent, isMain) {
      if (req === 'vscode') return { window: {}, workspace: { getConfiguration: () => ({ get: () => '' }) }, commands: {}, env: {}, StatusBarAlignment: { Left: 1 } };
      return origLoad.apply(this, arguments);
    };
    let extMod;
    try {
      delete require.cache[require.resolve(path.join(ROOT, 'vscode-extension', 'extension.js'))];
      extMod = require(path.join(ROOT, 'vscode-extension', 'extension.js'));
    } finally {
      Module._load = origLoad;
    }
    const djiA = path.join(tmpWs, 'dji_a_keil');
    fs.mkdirSync(path.join(djiA, 'MDK-ARM'), { recursive: true });
    fs.writeFileSync(path.join(djiA, 'MDK-ARM', 'robot.uvprojx'), '<Device>STM32F427IIHx</Device>', 'utf8');
    const cA = extMod._internal.detectChipFromWorkspace(djiA);
    check('detectChipFromWorkspace: DJI A-board STM32F427 in MDK-ARM/*.uvprojx -> f427',
      cA.chip === 'f427' && cA.target === 'stm32f4x', cA);

    const h743Ws = path.join(tmpWs, 'robot_h743');
    fs.mkdirSync(path.join(h743Ws, 'cmake', 'stm32cubemx'), { recursive: true });
    fs.writeFileSync(path.join(h743Ws, 'cmake', 'stm32cubemx', 'CMakeLists.txt'), 'target_compile_definitions(x PRIVATE STM32H743xx)', 'utf8');
    const cH743 = extMod._internal.detectChipFromWorkspace(h743Ws);
    check('detectChipFromWorkspace: STM32H743 in cmake/stm32cubemx/CMakeLists.txt -> h743',
      cH743.chip === 'h743' && cH743.ram === '0x24000000', cH743);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
}

console.log(`\nWaveform auto-expose v1.4 tests: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
