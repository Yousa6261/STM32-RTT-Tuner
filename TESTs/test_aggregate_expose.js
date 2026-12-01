const fs = require('fs');
const h = require('F:/.gemini/RTTproject/vscode-extension/c_helper.js');
const src = fs.readFileSync('F:/qwe/NEW_Project/PCMC/Supercap/PowerControl.c', 'utf8');
const lines = src.split('\n');
const ln = (pat) => lines.findIndex(l => l.includes(pat));

let pass = 0, fail = 0;
function check(name, cond, info) { if (cond) { pass++; console.log('[PASS]', name); } else { fail++; console.log('[FAIL]', name, info === undefined ? '' : JSON.stringify(info).slice(0, 400)); } }

const cases = [
  ['raw4', 'volatile float raw4[5]', 5, 'raw4[4]', 'FLOAT'],
  ['meas', 'float meas[5]', 5, 'meas[0]', 'FLOAT'],
  ['raw_long', 'volatile float raw_long[5]', 5, 'raw_long[2]', 'FLOAT'],
  ['acc', 'static uint32_t acc[5], acc_n', 5, 'acc[3]', 'UINT'],
  ['hadc1_DMA', 'volatile uint32_t hadc1_DMA[Master_Count][3]', 12, 'hadc1_DMA[3][2]', 'UINT'],
  ['hadc2_DMA', 'volatile uint32_t hadc2_DMA[Master_Count][2]', 8, 'hadc2_DMA[1][1]', 'UINT'],
  ['cal', 'Cal_t cal[5]', 10, 'cal[4].b', 'FLOAT'],
];
for (const [name, linePat, n, sample, kind] of cases) {
  // a) right-click on the identifier (selected word) anywhere
  const r = h.parseAggregateAtCursor(src, 0, name, []);
  const okLeaves = r && r.leaves ? r.leaves.filter(l => l.ok) : [];
  check(`${name}: expands to ${n} leaves`, r && r.ok && okLeaves.length === n, r && { n: okLeaves.length, bad: r.leaves && r.leaves.filter(l => !l.ok) });
  check(`${name}: contains ${sample} (${kind})`, okLeaves.some(l => l.expr === sample && l.kind === kind), okLeaves.slice(0, 3));
  // b) cursor on the declaration line without selection
  const i = ln(linePat);
  const r2 = h.parseAggregateAtCursor(src, i, '', []);
  check(`${name}: detected from declaration line ${i + 1}`, r2 && r2.varName === (name === 'acc' ? 'acc' : name), r2 && r2.varName);
}
check('acc_n (scalar on same line) is NOT treated as aggregate', h.parseAggregateAtCursor(src, 0, 'acc_n', []) === null);
const narrowed = h.parseAggregateAtCursor(src, 0, 'cal[2]', []);
check('selecting cal[2] narrows to cal[2].k / cal[2].b', narrowed && narrowed.leaves.length === 2 && narrowed.leaves[0].expr === 'cal[2].k', narrowed && narrowed.leaves);
check('static flag on acc', h.parseAggregateAtCursor(src, 0, 'acc', []).isStatic === true);

// register function generation is idempotent and valid
const leaves = h.parseAggregateAtCursor(src, 0, 'raw4', []).leaves;
const regs = leaves.map(l => h.formatRegisterLine({ kind: l.kind, varName: l.expr }, 0, 4095, 'NULL', '  '));
const fn = h.registerFunctionNameForFile('F:/x/Supercap/PowerControl.c');
check('function name', fn === 'RTT_Register_PowerControl', fn);
let up = h.upsertFileRegisterFunction(src, fn, regs).content;
up = h.upsertFileRegisterFunction(up, fn, regs).content;
check('include added once', (up.match(/#include "rtt_param_parser.h"/g) || []).length === 1);
check('function defined once with 5 lines (idempotent)', (up.match(/void RTT_Register_PowerControl\(void\)/g) || []).length === 1 && (up.match(/RTT_REGISTER_FLOAT\("raw4\[/g) || []).length === 5);
console.log(up.split(/\r?\n/).slice(-10).join('\n'));

const mainSrc = fs.readFileSync('F:/qwe/NEW_Project/PCMC/Core/Src/main.c', 'utf8');
let m1 = h.ensureMainCallsRegisterFunction(mainSrc, fn).content;
m1 = h.ensureMainCallsRegisterFunction(m1, fn).content;
check('main: prototype once', (m1.match(/extern void RTT_Register_PowerControl\(void\);/g) || []).length === 1);
check('main: call once, right after RTT init', (m1.match(/^\s*RTT_Register_PowerControl\(\);/gm) || []).length === 1);
const ml = m1.split(/\r?\n/);
const ci = ml.findIndex(l => /^\s*RTT_Register_PowerControl\(\);/.test(l));
check('main: call placed after RTT_Waveform_Init_Default', /RTT_Waveform_Init_Default|RTT_Param_Init/.test(ml[ci - 1]), ml.slice(ci - 2, ci + 1));

// ================= v1.3 review fixes =================
const decl = (s, n) => h.findVariableDeclaration(s, n);
// 1) 单行花括号初始化 / 带括号的初始化 / 同一行多个声明符带初始化
const s1 = [
  'float g_a[3] = {1.0f, 2.0f, 3.0f};',
  'static uint16_t lut[4] = { sinf(1), 2, 3, 4 }, other_scalar = 5;',
  'volatile int32_t m[2][2] = {{1,2},{3,4}};',
  'uint32_t ml[3] = {',
  '  1, 2, 3',
  '};',
].join('\n');
check('decl: single-line brace initializer array found', decl(s1, 'g_a') && decl(s1, 'g_a').dims[0] === '3', decl(s1, 'g_a'));
check('decl: initializer containing ( ) found + second declarator on same line', decl(s1, 'lut') && decl(s1, 'other_scalar') && decl(s1, 'other_scalar').dims.length === 0, decl(s1, 'lut'));
check('decl: nested {{..}} initializer, 2-D dims', decl(s1, 'm') && decl(s1, 'm').dims.length === 2, decl(s1, 'm'));
check('decl: multi-line initializer start line found', decl(s1, 'ml') && decl(s1, 'ml').dims[0] === '3', decl(s1, 'ml'));
// 2) 同名: 全局优先于别的函数里的局部
const s2 = ['void f(void) {', '  float buf[8];', '  buf[0] = 1;', '}', 'volatile float buf[5];', 'void g(void) {', '  static float buf[9];', '}'].join('\n');
const d2 = decl(s2, 'buf');
check('decl: file-scope definition wins over same-named locals', d2 && d2.braceDepth === 0 && d2.dims[0] === '5', d2);
// 3) 不把结构体/typedef 行当变量
const s3 = 'typedef struct {\n  float kp;\n} PID_t;\nstruct Foo\n{\n  int x;\n};\nPID_t g_pid;';
check('decl: "struct Foo" tag line is not a variable', decl(s3, 'Foo') === null, decl(s3, 'Foo'));
check('decl: PID_t g_pid found', decl(s3, 'g_pid') && decl(s3, 'g_pid').baseType === 'PID_t');

// 4) CubeMX USER CODE 区域: include 与函数必须放在保留区内
const cube = [
  '/* USER CODE BEGIN Header */', '/* USER CODE END Header */', '#include "adc.h"', '/* USER CODE BEGIN Includes */', '/* USER CODE END Includes */',
  'void MX_ADC1_Init(void)', '{', '}', '', '/* USER CODE BEGIN 1 */', 'volatile float vbuf[3];', '/* USER CODE END 1 */', ''].join('\n');
const regL = ['RTT_REGISTER_FLOAT("vbuf[0]", vbuf[0], 0.0f, 10.0f, NULL);'];
const outCube = h.upsertFileRegisterFunction(cube, 'RTT_Register_adc', regL).content;
const inc = outCube.indexOf('#include "rtt_param_parser.h"');
check('cubemx: include placed inside USER CODE BEGIN Includes block',
  inc > outCube.indexOf('USER CODE BEGIN Includes') && inc < outCube.indexOf('USER CODE END Includes'), outCube);
const fnPos = outCube.indexOf('void RTT_Register_adc(void)');
check('cubemx: function placed inside the last USER CODE block (survives regeneration)',
  fnPos > outCube.indexOf('USER CODE BEGIN 1') && fnPos < outCube.indexOf('USER CODE END 1'), outCube);
const again = h.upsertFileRegisterFunction(outCube, 'RTT_Register_adc', regL).content;
check('cubemx: second upsert is idempotent', again === outCube);
// 5) $ 字符在替换文本中不被当作占位符
const withDollar = h.upsertFileRegisterFunction('void RTT_Register_x(void)\n{\n  RTT_REGISTER_FLOAT("a", a, 0.0f, 1.0f, NULL);\n}\n', 'RTT_Register_x', ['RTT_REGISTER_FLOAT("b$&", b, 0.0f, 1.0f, NULL);']).content;
check('upsert: "$&" in a name is inserted literally', withDollar.includes('"b$&"'), withDollar);

// 6) 工程范围内的注册统计 (多个文件, 去重, 跳过 Drivers/build)
const fs2 = require('fs'), os2 = require('os'), path2 = require('path');
const tmpd = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'rttws_'));
fs2.mkdirSync(path2.join(tmpd, 'Core', 'Src'), { recursive: true });
fs2.mkdirSync(path2.join(tmpd, 'Supercap'), { recursive: true });
fs2.mkdirSync(path2.join(tmpd, 'Drivers'), { recursive: true });
fs2.mkdirSync(path2.join(tmpd, 'build'), { recursive: true });
fs2.writeFileSync(path2.join(tmpd, 'Core', 'Src', 'main.c'), 'RTT_REGISTER_FLOAT("g_a", g_a, 0, 1, NULL);\n// RTT_REGISTER_FLOAT("commented", x, 0, 1, NULL);\n/* RTT_REGISTER_INT("blockcomment", y, 0, 1, NULL); */');
fs2.writeFileSync(path2.join(tmpd, 'Supercap', 'pc.c'), 'RTT_REGISTER_FLOAT("meas[0]", meas[0], 0, 1, NULL);\nRTT_REGISTER_FLOAT("g_a", g_a, 0, 1, NULL);');
fs2.writeFileSync(path2.join(tmpd, 'Drivers', 'x.c'), 'RTT_REGISTER_FLOAT("third_party", t, 0, 1, NULL);');
fs2.writeFileSync(path2.join(tmpd, 'build', 'y.c'), 'RTT_REGISTER_FLOAT("artifact", t, 0, 1, NULL);');
const reg = h.inspectWorkspace(tmpd).registeredParams.sort();
check('inspectWorkspace: registrations across files, deduped, comments/Drivers/build ignored', JSON.stringify(reg) === JSON.stringify(['g_a', 'meas[0]']), reg);
fs2.rmSync(tmpd, { recursive: true, force: true });

// 7) 嵌入式调试会话过滤
const Module = require('module');
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'vscode') return new Proxy({}, { get: () => () => {} });
  return origLoad.call(this, request, ...rest);
};
const ext = require('F:/.gemini/RTTproject/vscode-extension/extension.js')._internal;
Module._load = origLoad;
const E = ext.isEmbeddedDebugConfig;
check('debug filter: emberprobe / cortex-debug / .elf program are embedded', E({ type: 'emberprobe' }) && E({ type: 'cortex-debug' }) && E({ type: 'cppdbg', program: 'a/b/fw.elf' }) && E({ type: 'cppdbg', miDebuggerServerAddress: 'localhost:3333' }));
check('debug filter: python / node / native C++ are NOT embedded', !E({ type: 'python', program: 'x.py' }) && !E({ type: 'node' }) && !E({ type: 'cppdbg', program: 'a.out' }) && !E(null) && !E({}));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
