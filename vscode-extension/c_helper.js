'use strict';

const fs = require('fs');
const path = require('path');

/**
 * 剥离 C 源码中的块注释、行注释与字符串字面量（保留换行符以维持行号对齐）
 */
function stripCommentsAndStrings(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = i + 1 < n ? src[i + 1] : '';
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        out += src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < n) {
        out += '  ';
        i += 2;
      }
    } else if (ch === '/' && next === '/') {
      while (i < n && src[i] !== '\n') {
        out += ' ';
        i++;
      }
    } else if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ' ';
      i++;
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\' && i + 1 < n) {
          out += '  ';
          i += 2;
          continue;
        }
        out += src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < n) {
        out += ' ';
        i++;
      }
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

/**
 * 计算指定行号 (0-based) 之前的花括号嵌套深度 { }
 * depth === 0 表示位于文件全局作用域；depth > 0 表示位于函数或复合语句内部
 */
function getBraceDepthAtLine(src, targetLine) {
  const clean = stripCommentsAndStrings(src);
  const lines = clean.split('\n');
  let depth = 0;
  const limit = Math.min(targetLine, lines.length - 1);
  for (let l = 0; l < limit; l++) {
    const line = lines[l];
    for (let k = 0; k < line.length; k++) {
      if (line[k] === '{') depth++;
      else if (line[k] === '}') depth = Math.max(0, depth - 1);
    }
  }
  return depth;
}

/**
 * 根据变量名、类型与初始值智能推荐 [min, max] 调参安全范围
 */
function suggestRange(varName, rttKind, initVal) {
  if (rttKind === 'BOOL') return { min: 0, max: 1 };
  const lowName = String(varName || '').toLowerCase();
  const v = Number(initVal);
  const hasVal = Number.isFinite(v) && v !== 0;

  if (rttKind === 'UINT') {
    if (hasVal && v > 0) {
      const top = Math.max(10, Math.ceil(v * 5));
      return { min: 0, max: top };
    }
    return { min: 0, max: 1000 };
  }

  // PID 参数特化推荐
  if (lowName.includes('kp') || lowName.includes('ki') || lowName.includes('kd')) {
    const top = hasVal && v > 0 ? Math.max(10, Number((v * 10).toPrecision(2))) : 50;
    return { min: 0, max: top };
  }
  if (lowName.includes('freq') || lowName.includes('hz')) {
    const top = hasVal && v > 0 ? Math.max(100, Number((v * 20).toPrecision(2))) : 200;
    return { min: 0.1, max: top };
  }
  if (lowName.includes('offset') || lowName.includes('bias') || lowName.includes('iq') || lowName.includes('id')) {
    const span = hasVal ? Math.max(10, Number((Math.abs(v) * 5).toPrecision(2))) : 50;
    return { min: -span, max: span };
  }
  if (lowName.includes('mode') || lowName.includes('state')) {
    return { min: 0, max: hasVal && v > 0 ? Math.max(3, Math.ceil(v * 2)) : 3 };
  }
  if (lowName.includes('duty') || lowName.includes('pct')) {
    return { min: 0, max: 100 };
  }

  if (hasVal) {
    if (v > 0) {
      const top = Math.max(10, Number((v * 10).toPrecision(2)));
      return { min: 0, max: top };
    } else {
      const span = Math.max(10, Number((Math.abs(v) * 5).toPrecision(2)));
      return { min: -span, max: span };
    }
  }
  return rttKind === 'INT' ? { min: -100, max: 100 } : { min: 0, max: 100 };
}

/**
 * 将 C 类型声明映射为 RTT 注册宏类型
 */
function classifyCType(typeStr, varName) {
  const norm = typeStr.replace(/\s+/g, ' ').trim();
  const tokens = norm.split(' ').filter(t => t && t !== 'volatile' && t !== 'static' && t !== 'extern' && t !== 'register');
  const coreType = tokens.join(' ');
  const lowName = String(varName || '').toLowerCase();

  if (coreType === 'float') {
    return { ok: true, kind: 'FLOAT', macro: 'RTT_REGISTER_FLOAT', cType: 'float' };
  }
  if (coreType === 'double') {
    return {
      ok: false,
      reason: 'double 是 64 位双精度浮点，而 RTT_REGISTER_FLOAT 按 32 位 float 写入内存。建议将变量类型改为 float（STM32 单精度 FPU 速度也快 10 倍）。',
      suggestFixType: 'float'
    };
  }
  if (coreType === 'bool' || coreType === '_Bool') {
    return { ok: true, kind: 'BOOL', macro: 'RTT_REGISTER_BOOL', cType: coreType };
  }
  if (coreType === 'uint8_t' || coreType === 'unsigned char') {
    // uint8_t 在 RTT_Param_Parser 中仅用于 PARAM_TYPE_BOOL (写入 1 字节 0/1)
    return { ok: true, kind: 'BOOL', macro: 'RTT_REGISTER_BOOL', cType: coreType };
  }
  if (['int32_t', 'int', 'signed int', 'long', 'signed long'].includes(coreType)) {
    return { ok: true, kind: 'INT', macro: 'RTT_REGISTER_INT', cType: coreType };
  }
  if (['uint32_t', 'unsigned int', 'unsigned', 'unsigned long'].includes(coreType)) {
    return { ok: true, kind: 'UINT', macro: 'RTT_REGISTER_UINT', cType: coreType };
  }
  if (['int16_t', 'short', 'signed short', 'int8_t', 'char', 'signed char'].includes(coreType)) {
    return {
      ok: false,
      reason: `${coreType} 宽度不足 4 字节，RTT_REGISTER_INT 会按 32 位写入并破坏相邻内存！请先将该变量类型改为 int32_t。`,
      suggestFixType: 'int32_t'
    };
  }
  if (['uint16_t', 'unsigned short'].includes(coreType)) {
    return {
      ok: false,
      reason: `${coreType} 宽度为 2 字节，RTT_REGISTER_UINT 会按 32 位写入并破坏相邻内存！请先将该变量类型改为 uint32_t（或布尔开关用 uint8_t）。`,
      suggestFixType: 'uint32_t'
    };
  }
  return {
    ok: false,
    reason: `暂不支持直接映射类型 "${coreType || norm}"（支持 float / int32_t / uint32_t / bool / uint8_t）。`
  };
}

/**
 * 解析光标所在行或用户选中的 C 变量声明 / 结构体成员
 * @param {string} src         完整 C 文件内容
 * @param {number} lineIndex   0-based 光标所在行
 * @param {string} selectedTxt 用户高亮选中的文本 (可为空)
 */
function parseVariableAtCursor(src, lineIndex, selectedTxt = '') {
  const lines = src.split('\n');
  const rawLine = lines[lineIndex] || '';
  const cleanFile = stripCommentsAndStrings(src);
  const cleanLines = cleanFile.split('\n');
  const cleanLine = (cleanLines[lineIndex] || '').trim();

  // 1. 检查是否选中了结构体成员表达式，如 g_pid.kp 或 motor.target_speed
  const sel = String(selectedTxt || '').trim();
  if (/^[a-zA-Z_]\w*(\.[a-zA-Z_]\w*)+$/.test(sel)) {
    const range = suggestRange(sel, 'FLOAT', 0);
    return {
      ok: true,
      isStructMember: true,
      varName: sel,
      kind: 'FLOAT',
      macro: 'RTT_REGISTER_FLOAT',
      cType: 'float (struct member)',
      initVal: null,
      isVolatile: true,
      isStatic: false,
      lineIndex,
      range
    };
  }

  // 2. 检查是否为指针或数组声明，给出针对性提示
  const arrOrPtrRe = /^\s*(?:(?:static|volatile|const|extern)\s+)*(?:(?:unsigned|signed)\s+[a-zA-Z_]\w*|[a-zA-Z_]\w*)\s*(\*+\s*[a-zA-Z_]\w*|[a-zA-Z_]\w*\s*\[[^\]]*\])/;
  if (arrOrPtrRe.test(cleanLine)) {
    return {
      ok: false,
      reason: '指针或数组不能直接注册为标量调参滑块。请将光标放在单个标量变量（如 float / int32_t / uint8_t）上，或选中具体的结构体成员。'
    };
  }

  // 3. 在当前行匹配 C 变量声明:
  //    支持修饰符: static / volatile / const / extern / unsigned / signed
  //    示例: volatile float g_amp = 1.0f;
  //          static int32_t s_mode = 0;
  const declRe = /^\s*((?:(?:static|volatile|const|extern)\s+)*)((?:unsigned|signed)\s+[a-zA-Z_]\w*|[a-zA-Z_]\w*)\s+([a-zA-Z_]\w*)\s*(?:=\s*([^;,]+))?\s*;/;
  let m = cleanLine.match(declRe);

  // 若当前行不是声明行，或者用户明确选中/点击了另一个标识符 (例如在 float out = g_kp * 2.0f; 中右键点击了 g_kp)，
  // 在全文搜索该标识符的声明行！
  if ((!m || (sel && /^[a-zA-Z_]\w*$/.test(sel) && m[3] !== sel)) && /^[a-zA-Z_]\w*$/.test(sel)) {
    for (let i = 0; i < cleanLines.length; i++) {
      const cm = cleanLines[i].trim().match(declRe);
      if (cm && cm[3] === sel) {
        m = cm;
        lineIndex = i;
        break;
      }
    }
  }

  if (!m) {
    return {
      ok: false,
      reason: '未在当前行识别到 C 变量声明（例如 `volatile float g_kp = 1.0f;`），请将光标放在变量定义行，或选中结构体成员如 `g_pid.kp`。'
    };
  }

  const qualifiers = (m[1] || '').trim().split(/\s+/).filter(Boolean);
  const rawType = (m[2] || '').trim();
  const varName = (m[3] || '').trim();
  const rawInit = (m[4] || '').trim();

  // 安全检查 A: const 只读变量位于 Flash，绝对禁止写入
  if (qualifiers.includes('const')) {
    return {
      ok: false,
      varName,
      lineIndex,
      reason: `变量 "${varName}" 带有 const 修饰（存储在 Flash 只读区），运行时通过 RTT 修改会触发 HardFault！请先去掉 const 并加上 volatile。`
    };
  }

  // 安全检查 B: 函数内部非 static 的栈局部变量，绝对禁止注册指针
  const braceDepth = getBraceDepthAtLine(src, lineIndex);
  const isStatic = qualifiers.includes('static');
  const isExtern = qualifiers.includes('extern');
  const isVolatile = qualifiers.includes('volatile');

  if (braceDepth > 0 && !isStatic && !isExtern) {
    return {
      ok: false,
      varName,
      lineIndex,
      reason: `变量 "${varName}" 是函数内部的栈局部变量，函数返回后内存即失效，注册指针会导致栈踩踏！请将其移至全局作用域（USER CODE BEGIN PV）或加上 static。`
    };
  }

  // 安全检查 C: 类型匹配与位宽校验
  const typeInfo = classifyCType(rawType, varName);
  if (!typeInfo.ok) {
    return {
      ok: false,
      varName,
      lineIndex,
      cType: rawType,
      reason: typeInfo.reason,
      suggestFixType: typeInfo.suggestFixType || null
    };
  }

  // 解析初始数值
  let initVal = null;
  if (rawInit) {
    if (rawInit === 'true') initVal = 1;
    else if (rawInit === 'false') initVal = 0;
    else {
      const numStr = rawInit.replace(/[fFuUlL]+$/, '').trim();
      const parsed = Number(numStr);
      if (Number.isFinite(parsed)) initVal = parsed;
    }
  }

  const range = suggestRange(varName, typeInfo.kind, initVal);
  return {
    ok: true,
    varName,
    kind: typeInfo.kind,
    macro: typeInfo.macro,
    cType: typeInfo.cType,
    initVal,
    isVolatile,
    isStatic,
    braceDepth,
    lineIndex,
    rawLine,
    range
  };
}

/**
 * 生成单行 RTT_REGISTER_xxx(...) C 代码
 */
function formatRegisterLine(info, minVal, maxVal, callbackName = 'NULL', indent = '  ') {
  const cb = (callbackName && callbackName.trim()) ? callbackName.trim() : 'NULL';
  if (info.kind === 'BOOL') {
    return `${indent}RTT_REGISTER_BOOL("${info.varName}", ${info.varName}, ${cb});`;
  }
  if (info.kind === 'FLOAT') {
    const fmtF = (v) => {
      const n = Number(v);
      if (!Number.isFinite(n)) return '0.0f';
      const s = Number.isInteger(n) ? `${n}.0` : String(n);
      return `${s}f`;
    };
    return `${indent}RTT_REGISTER_FLOAT("${info.varName}", ${info.varName}, ${fmtF(minVal)}, ${fmtF(maxVal)}, ${cb});`;
  }
  if (info.kind === 'UINT') {
    return `${indent}RTT_REGISTER_UINT("${info.varName}", ${info.varName}, ${Math.max(0, Math.round(Number(minVal) || 0))}u, ${Math.max(0, Math.round(Number(maxVal) || 1000))}u, ${cb});`;
  }
  return `${indent}RTT_REGISTER_INT("${info.varName}", ${info.varName}, ${Math.round(Number(minVal) || 0)}, ${Math.round(Number(maxVal) || 100)}, ${cb});`;
}

/**
 * 扫描 main.c 中已有的参数回调函数名 (如 On_Param_Changed)
 */
function detectCallbacksInFile(src) {
  const names = new Set();
  const cbRe = /RTT_REGISTER_(?:FLOAT|INT|UINT|BOOL)\s*\([^)]*,\s*([a-zA-Z_]\w*)\s*\)/g;
  let m;
  while ((m = cbRe.exec(src)) !== null) {
    if (m[1] && m[1] !== 'NULL') names.add(m[1]);
  }
  const fnRe = /void\s+([a-zA-Z_]\w*)\s*\(\s*const\s+char\s*\*\s*\w*\s*,\s*void\s*\*\s*\w*\s*\)/g;
  while ((m = fnRe.exec(src)) !== null) {
    if (m[1]) names.add(m[1]);
  }
  return Array.from(names);
}

/** 判断是否为 C++ 源文件 (.cpp / .cc / .cxx) */
function isCppSourceFile(filePath) {
  return /\.(?:cpp|cc|cxx)$/i.test(String(filePath || ''));
}

/** 定位 CubeMX / 常见工程中的 FreeRTOS 任务源文件 (如 Core/Src/freertos.c) */
function locateFreeRTOSFile(wsDir) {
  if (!wsDir || !fs.existsSync(wsDir)) return null;
  const candidates = [
    path.join(wsDir, 'Core', 'Src', 'freertos.c'),
    path.join(wsDir, 'Core', 'Src', 'freertos.cpp'),
    path.join(wsDir, 'Src', 'freertos.c'),
    path.join(wsDir, 'User', 'freertos.c'),
    path.join(wsDir, 'freertos.c')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

/** 检测当前 STM32 工程是否运行 FreeRTOS (存在 osKernelStart / vTaskStartScheduler / freertos.c) */
function detectFreeRTOS(wsDir, mainSrc = '') {
  const cleanMain = stripCommentsAndStrings(String(mainSrc || ''));
  if (/\b(?:osKernelStart|vTaskStartScheduler)\s*\(/.test(cleanMain)) return true;
  if (/#\s*include\s+["<](?:FreeRTOS|cmsis_os2?|task)\.h[">]/.test(String(mainSrc || ''))) return true;
  return Boolean(locateFreeRTOSFile(wsDir));
}

/**
 * 在 FreeRTOS 的 freertos.c (StartDefaultTask) 中幂等注入/更新/清理 RTT_Param_Poll() 与 RTT_Waveform_AutoPoll()
 * 若工程采用自定义任务框架 (不含 StartDefaultTask)，返回 needsManualTaskCall: true 而不破坏用户代码。
 */
function injectFreeRTOSPolling(freertosSrc, opts = {}) {
  const includeParamPoll = opts.includeParamPoll !== false;
  const includeWavePoll = Boolean(opts.includeWavePoll);
  const removeWavePoll = Boolean(opts.removeWavePoll);
  const isCpp = Boolean(opts.isCpp);
  const eol = freertosSrc.includes('\r\n') ? '\r\n' : '\n';
  let out = freertosSrc;

  // 若要求移除自动波形轮询，先清理原型的 extern 声明与调用行
  if (removeWavePoll && !includeWavePoll) {
    out = out.replace(/^[ \t]*(?:extern\s+(?:"C"\s+)?)?void\s+RTT_Waveform_AutoPoll\s*\(\s*void\s*\)\s*;[ \t]*\r?\n?/gm, '');
    out = out.replace(/^[ \t]*RTT_Waveform_AutoPoll\s*\(\s*\)\s*;[ \t]*\r?\n?/gm, '');
  }

  const clean = stripCommentsAndStrings(out);
  const taskMatch = clean.match(/\bvoid\s+StartDefaultTask\s*\([^)]*\)\s*\{/);
  if (!taskMatch) {
    const alreadyHasPoll = /\bRTT_Param_Poll\s*\(/.test(clean);
    return {
      content: out,
      changed: out !== freertosSrc,
      injected: false,
      alreadyHasPoll,
      needsManualTaskCall: !alreadyHasPoll || includeWavePoll,
      delayMs: null,
      slowWarning: false
    };
  }

  // 计算 StartDefaultTask 函数体精确起止位置
  const openBraceIdx = taskMatch.index + taskMatch[0].length - 1;
  let depth = 0;
  let closeBraceIdx = -1;
  for (let i = openBraceIdx; i < clean.length; i++) {
    if (clean[i] === '{') depth++;
    else if (clean[i] === '}') {
      depth--;
      if (depth === 0) { closeBraceIdx = i; break; }
    }
  }
  if (closeBraceIdx < 0) {
    return { content: out, changed: out !== freertosSrc, injected: false, needsManualTaskCall: true, delayMs: null, slowWarning: false };
  }

  const fnBodyOrig = out.slice(openBraceIdx, closeBraceIdx + 1);
  const fnBodyClean = clean.slice(openBraceIdx, closeBraceIdx + 1);
  const loopMatch = fnBodyClean.match(/(?:for\s*\(\s*;\s*;\s*\)|while\s*\(\s*1\s*\))\s*\{/);
  if (!loopMatch) {
    return { content: out, changed: out !== freertosSrc, injected: false, needsManualTaskCall: true, delayMs: null, slowWarning: false };
  }

  // 检查循环里的 osDelay / vTaskDelay 延时，超过 20ms 时提醒用户适当调小周期以保证波形/调参响应
  let delayMs = null;
  const dm = fnBodyClean.slice(loopMatch.index).match(/\b(?:osDelay|vTaskDelay)\s*\(\s*(?:pdMS_TO_TICKS\s*\(\s*)?(\d+)\s*\)?\s*\)/);
  if (dm) delayMs = Number(dm[1]);

  let fnBodyNew = fnBodyOrig;
  const loopOpenEnd = loopMatch.index + loopMatch[0].length;
  const afterOpen = fnBodyOrig.slice(loopOpenEnd);
  const nextLineIndentM = afterOpen.match(/\r?\n([ \t]+)\S/);
  const indent = nextLineIndentM ? nextLineIndentM[1] : '    ';

  const hasParamPoll = /\bRTT_Param_Poll\s*\(/.test(fnBodyClean);
  const hasWavePoll = /\bRTT_Waveform_AutoPoll\s*\(/.test(fnBodyClean);
  const toInsert = [];
  if (includeParamPoll && !hasParamPoll) toInsert.push(`${indent}RTT_Param_Poll();`);
  if (includeWavePoll && !hasWavePoll) toInsert.push(`${indent}RTT_Waveform_AutoPoll();`);

  if (toInsert.length > 0) {
    if (includeWavePoll && !hasWavePoll && hasParamPoll && !includeParamPoll) {
      fnBodyNew = fnBodyNew.replace(/^([ \t]*)(RTT_Param_Poll\s*\(\s*\)\s*;)/m, `$1$2${eol}$1RTT_Waveform_AutoPoll();`);
    } else if (includeWavePoll && !hasWavePoll && hasParamPoll) {
      fnBodyNew = fnBodyNew.replace(/^([ \t]*)(RTT_Param_Poll\s*\(\s*\)\s*;)/m, `$1$2${eol}$1RTT_Waveform_AutoPoll();`);
    } else {
      fnBodyNew = fnBodyNew.slice(0, loopOpenEnd) + `${eol}${toInsert.join(eol)}` + fnBodyNew.slice(loopOpenEnd);
    }
    out = out.slice(0, openBraceIdx) + fnBodyNew + out.slice(closeBraceIdx + 1);
  }

  // 注入所需的 extern 声明到 USER CODE END FunctionPrototypes 或最后一个 #include 后
  const extPrefix = isCpp ? 'extern "C" ' : 'extern ';
  const neededProtos = [];
  if (includeParamPoll && !/\bvoid\s+RTT_Param_Poll\s*\(\s*void\s*\)\s*;/.test(stripCommentsAndStrings(out))) {
    neededProtos.push(`${extPrefix}void RTT_Param_Poll(void);`);
  }
  if (includeWavePoll && !/\bvoid\s+RTT_Waveform_AutoPoll\s*\(\s*void\s*\)\s*;/.test(stripCommentsAndStrings(out))) {
    neededProtos.push(`${extPrefix}void RTT_Waveform_AutoPoll(void);`);
  }
  if (neededProtos.length > 0) {
    const protoText = neededProtos.join(eol);
    if (out.includes('/* USER CODE END FunctionPrototypes */')) {
      out = out.replace('/* USER CODE END FunctionPrototypes */', () => `${protoText}${eol}/* USER CODE END FunctionPrototypes */`);
    } else if (out.includes('/* USER CODE END PFP */')) {
      out = out.replace('/* USER CODE END PFP */', () => `${protoText}${eol}/* USER CODE END PFP */`);
    } else {
      const incs = [...out.matchAll(/^[ \t]*#[ \t]*include[^\r\n]*$/gm)];
      if (incs.length > 0) {
        const last = incs[incs.length - 1];
        const pos = last.index + last[0].length;
        out = out.slice(0, pos) + `${eol}${protoText}` + out.slice(pos);
      } else {
        out = `${protoText}${eol}${out}`;
      }
    }
  }

  return {
    content: out,
    changed: out !== freertosSrc,
    injected: true,
    alreadyHasPoll: hasParamPoll,
    needsManualTaskCall: false,
    delayMs,
    slowWarning: delayMs !== null && delayMs > 20
  };
}

/**
 * 无损、幂等地向 STM32CubeMX main.c 注入头文件、RTT_Param_Init() 与 RTT_Param_Poll()
 * FreeRTOS 工程下 (检测到 osKernelStart / vTaskStartScheduler) 绝不把 RTT_Param_Poll() 写入调度器之后不可达的 while(1)。
 */
function injectMainCBoilerplate(src, options = {}) {
  let out = src;
  const eol = out.includes('\r\n') ? '\r\n' : '\n';
  const notes = [];
  const isFreeRTOS = options.isFreeRTOS !== undefined
    ? Boolean(options.isFreeRTOS)
    : /\b(?:osKernelStart|vTaskStartScheduler)\s*\(/.test(stripCommentsAndStrings(src));

  // 1. 注入 #include "rtt_param_parser.h" / "rtt_waveform.h" / "rtt_capture.h"
  const reqHeaders = ['rtt_param_parser.h', 'rtt_waveform.h', 'rtt_capture.h'];
  const missingHeaders = reqHeaders.filter(h => !new RegExp(`#\\s*include\\s+["<]${h}[">]`).test(out));
  if (missingHeaders.length > 0) {
    const incLines = missingHeaders.map(h => `#include "${h}"`).join(eol);
    if (out.includes('/* USER CODE BEGIN Includes */')) {
      out = out.replace(
        '/* USER CODE BEGIN Includes */',
        `/* USER CODE BEGIN Includes */${eol}${incLines}`
      );
      notes.push(`已注入头文件: ${missingHeaders.join(', ')}`);
    } else if (out.includes('#include "main.h"')) {
      out = out.replace(
        '#include "main.h"',
        `#include "main.h"${eol}${incLines}`
      );
      notes.push(`已在 main.h 后注入头文件: ${missingHeaders.join(', ')}`);
    } else {
      // 通用非 CubeMX C 文件: 插在最后一个 #include 之后
      const lines = out.split(/\r?\n/);
      let lastInc = -1;
      for (let i = 0; i < lines.length; i++) {
        if (/^\s*#\s*include\b/.test(lines[i])) lastInc = i;
      }
      if (lastInc >= 0) {
        lines.splice(lastInc + 1, 0, incLines);
        out = lines.join(eol);
        notes.push(`已在 #include 之后注入头文件: ${missingHeaders.join(', ')}`);
      }
    }
  }

  // 2. 注入 RTT_Param_Init() 与 RTT_Waveform_Init_Default() 到 USER CODE BEGIN 2 (或调度器/while(1) 之前)
  if (!/\bRTT_Param_Init\s*\(/.test(out)) {
    const initBlock = [
      '  RTT_Param_Init();',
      '  RTT_Waveform_Init_Default();'
    ].join(eol);
    if (out.includes('/* USER CODE END 2 */')) {
      out = out.replace(
        '/* USER CODE END 2 */',
        `${initBlock}${eol}  /* USER CODE END 2 */`
      );
      notes.push('已在 USER CODE BEGIN 2 注入 RTT_Param_Init()');
    } else {
      const schedMatch = isFreeRTOS
        ? out.match(/^(\s*)(?:osKernelInitialize|MX_FREERTOS_Init|osKernelStart|vTaskStartScheduler)\s*\(/m)
        : null;
      const anchorMatch = schedMatch || out.match(/^(\s*)(?:while\s*\(\s*1\s*\)|for\s*\(\s*;\s*;\s*\))/m);
      if (anchorMatch) {
        const ind = anchorMatch[1] || '  ';
        const block = `${ind}RTT_Param_Init();${eol}${ind}RTT_Waveform_Init_Default();${eol}`;
        out = out.replace(anchorMatch[0], block + anchorMatch[0]);
        notes.push(schedMatch ? '已在 FreeRTOS 调度器启动前注入 RTT_Param_Init()' : '已在主循环前注入 RTT_Param_Init()');
      }
    }
  } else if (!/\bRTT_Waveform_Init(?:_Default)?\s*\(/.test(out)) {
    out = out.replace(/^(\s*RTT_Param_Init\s*\(\s*\)\s*;)/m, `$1${eol}  RTT_Waveform_Init_Default();`);
    notes.push('已在 RTT_Param_Init() 后补齐 RTT_Waveform_Init_Default()');
  }

  // 3. 注入 RTT_Param_Poll() 到主循环 (FreeRTOS 工程跳过 osKernelStart() 之后永不执行的 main while(1))
  if (isFreeRTOS) {
    notes.push('检测到 FreeRTOS，已跳过 main.c 调度器之后的不可达 while(1)');
  } else if (!/\bRTT_Param_Poll\s*\(/.test(out)) {
    const pollBlock = /\bRTT_Capture_Init\s*\(/.test(out)
      ? `    RTT_Param_Poll();${eol}    RTT_Capture_Poll();`
      : `    RTT_Param_Poll();`;
    if (out.includes('/* USER CODE BEGIN 3 */')) {
      out = out.replace(
        '/* USER CODE BEGIN 3 */',
        `/* USER CODE BEGIN 3 */${eol}${pollBlock}`
      );
      notes.push('已在主循环 USER CODE BEGIN 3 注入 RTT_Param_Poll()');
    } else {
      const whileOpen = out.match(/((?:while\s*\(\s*1\s*\)|for\s*\(\s*;\s*;\s*\))\s*\{)/);
      if (whileOpen) {
        out = out.replace(whileOpen[1], `${whileOpen[1]}${eol}${pollBlock}`);
        notes.push('已在 while(1) 内部注入 RTT_Param_Poll()');
      }
    }
  }

  return { content: out, changed: out !== src, notes, isFreeRTOS };
}

/**
 * 跨文件暴露变量时，在 main.c 中幂等注入 extern volatile <cType> <varName>;
 */
function injectExternDeclaration(mainSrc, cType, varName) {
  const escaped = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`\\b${escaped}\\b`).test(stripCommentsAndStrings(mainSrc))) {
    return mainSrc;
  }
  const eol = mainSrc.includes('\r\n') ? '\r\n' : '\n';
  const extLine = `extern volatile ${cType} ${varName};`;
  if (mainSrc.includes('/* USER CODE END PV */')) {
    return mainSrc.replace('/* USER CODE END PV */', `${extLine}${eol}/* USER CODE END PV */`);
  }
  const mainFn = mainSrc.match(/^(\s*(?:int|void)\s+main\s*\()/m);
  if (mainFn) {
    return mainSrc.replace(mainFn[1], `${extLine}${eol}${eol}${mainFn[1]}`);
  }
  return extLine + eol + mainSrc;
}

/**
 * 将变量的声明行补上 volatile（若尚未包含 volatile）
 */
function ensureVolatileOnLine(src, lineIndex) {
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const lines = src.split(/\r?\n/);
  if (lineIndex < 0 || lineIndex >= lines.length) return src;
  const line = lines[lineIndex];
  const codeOnly = line.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/g, '');
  if (/\bvolatile\b/.test(codeOnly)) return src;
  lines[lineIndex] = line.replace(/^(\s*(?:static\s+)?)/, '$1volatile ');
  return lines.join(eol);
}

/**
 * 将生成的 RTT_REGISTER_xxx(...) 插入或更新到 main.c 中
 */
function insertRegisterMacro(src, regLine, varName) {
  // 先确保基础头文件与 RTT_Param_Init/Poll 已就位
  const base = injectMainCBoilerplate(src);
  let out = base.content;
  const eol = out.includes('\r\n') ? '\r\n' : '\n';
  const lines = out.split(/\r?\n/);

  // 1. 检查是否已经注册过同名变量 -> 若存在则直接原地更新该行 (幂等!)
  const escaped = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const dupRe = new RegExp(`^(\\s*)RTT_REGISTER_(?:FLOAT|INT|UINT|BOOL)\\s*\\(\\s*"${escaped}"\\s*,.*$`);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(dupRe);
    if (m) {
      const indent = m[1] || '  ';
      lines[i] = regLine.replace(/^\s*/, indent);
      return {
        content: lines.join(eol),
        lineIndex: i,
        updatedExisting: true,
        boilerplateNotes: base.notes
      };
    }
  }

  // 2. 找到最后一个 RTT_REGISTER_xxx 行，插在它后面
  let lastRegIdx = -1;
  let indent = '  ';
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)RTT_REGISTER_(?:FLOAT|INT|UINT|BOOL)\b/);
    if (m) {
      lastRegIdx = i;
      indent = m[1] || '  ';
    }
  }
  if (lastRegIdx >= 0) {
    const formatted = regLine.replace(/^\s*/, indent);
    lines.splice(lastRegIdx + 1, 0, formatted);
    return {
      content: lines.join(eol),
      lineIndex: lastRegIdx + 1,
      updatedExisting: false,
      boilerplateNotes: base.notes
    };
  }

  // 3. 若尚无任何 RTT_REGISTER_xxx，插在 RTT_Waveform_Init_Default / RTT_Capture_Init / RTT_Param_Init 之后
  for (const anchor of ['RTT_Capture_Init', 'RTT_Waveform_Init_Default', 'RTT_Param_Init']) {
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(new RegExp(`^(\\s*)${anchor}\\s*\\(`));
      if (m) {
        indent = m[1] || '  ';
        const formatted = regLine.replace(/^\s*/, indent);
        lines.splice(i + 1, 0, formatted);
        return {
          content: lines.join(eol),
          lineIndex: i + 1,
          updatedExisting: false,
          boilerplateNotes: base.notes
        };
      }
    }
  }

  // 4. 兜底: 插在 /* USER CODE END 2 */ 之前
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes('/* USER CODE END 2 */')) {
      lines.splice(i, 0, regLine);
      return {
        content: lines.join(eol),
        lineIndex: i,
        updatedExisting: false,
        boilerplateNotes: base.notes
      };
    }
  }

  return {
    content: out + eol + regLine + eol,
    lineIndex: lines.length,
    updatedExisting: false,
    boilerplateNotes: base.notes
  };
}

/**
 * 统计整个工程中已注册的 RTT 参数名 (去重)。跳过 Drivers/Middlewares/build 等第三方与产物目录;
 * 以 (路径, mtime, 大小) 缓存每个文件的扫描结果, 状态栏 5 秒轮询时几乎没有开销。
 */
const _regScanCache = new Map();
function scanRegisteredParams(wsDir) {
  const skip = new Set(['build', 'Drivers', 'Middlewares', 'node_modules', '.git', '.vscode', '.agents', 'cmake', 'rtt_core']);
  const names = new Set();
  const regRe = /RTT_REGISTER_(?:FLOAT|INT|UINT|BOOL)\s*\(\s*"([^"]+)"/g;
  (function walk(dir, depth) {
    if (depth > 4) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!skip.has(e.name) && !e.name.startsWith('_backup')) walk(full, depth + 1);
      } else if (/\.(?:c|cpp|cc|cxx)$/i.test(e.name)) {
        let st;
        try { st = fs.statSync(full); } catch (_) { continue; }
        if (st.size > 1024 * 1024) continue;
        const key = `${full}|${st.mtimeMs}|${st.size}`;
        let found = _regScanCache.get(key);
        if (!found) {
          found = [];
          try {
            const txt = stripCommentsAndStringsKeepLiterals(fs.readFileSync(full, 'utf8'));
            let m;
            regRe.lastIndex = 0;
            while ((m = regRe.exec(txt)) !== null) found.push(m[1]);
          } catch (_) {}
          _regScanCache.set(key, found);
          if (_regScanCache.size > 500) _regScanCache.clear();
        }
        found.forEach(n => names.add(n));
      }
    }
  })(wsDir, 0);
  return Array.from(names);
}

/** 仅去掉注释 (保留字符串字面量, 因为参数名就写在字符串里) */
function stripCommentsAndStringsKeepLiterals(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/\/\/[^\n]*/g, '');
}

/** 检查工程内任意非 rtt_core 的 .c/.cpp 文件是否已调用 RTT_Param_Poll() (用于 FreeRTOS 自定义任务场景) */
function hasPollCallInWorkspace(wsDir) {
  if (!wsDir || !fs.existsSync(wsDir)) return false;
  const skip = new Set(['build', 'Drivers', 'Middlewares', 'node_modules', '.git', '.vscode', '.agents', 'cmake', 'rtt_core', 'mcu_firmware_template']);
  let found = false;
  (function walk(dir, depth) {
    if (found || depth > 4) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (found) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!skip.has(e.name) && !e.name.startsWith('_backup')) walk(full, depth + 1);
      } else if (/\.(?:c|cpp|cc|cxx)$/i.test(e.name)) {
        try {
          const raw = fs.readFileSync(full, 'utf8');
          if (!raw.includes('RTT_Param_Poll')) continue;
          if (/\bRTT_Param_Poll\s*\(\s*\)/.test(stripCommentsAndStrings(raw))) {
            found = true;
            return;
          }
        } catch (_) {}
      }
    }
  })(wsDir, 0);
  return found;
}

/**
 * 扫描当前工程目录的集成完整度，驱动单按钮状态机
 */
function inspectWorkspace(wsDir) {
  const result = {
    hasWorkspace: Boolean(wsDir && fs.existsSync(wsDir)),
    isStm32Project: false,
    projectType: 'generic',
    isFreeRTOS: false,
    freertosFile: null,
    hasRttCore: false,
    cmakePatched: false,
    mainFile: null,
    mainHasInit: false,
    mainHasPoll: false,
    registeredParams: [],
    waveChannels: [],
    fullyIntegrated: false
  };
  if (!result.hasWorkspace) return result;

  const cmakePath = path.join(wsDir, 'CMakeLists.txt');
  const eidePath = path.join(wsDir, '.eide', 'eide.yml');
  const mainCandidates = [
    path.join(wsDir, 'Core', 'Src', 'main.c'),
    path.join(wsDir, 'Core', 'Src', 'main.cpp'),
    path.join(wsDir, 'Src', 'main.c'),
    path.join(wsDir, 'User', 'main.c'),
    path.join(wsDir, 'main.c')
  ];
  for (const c of mainCandidates) {
    if (fs.existsSync(c)) {
      result.mainFile = c;
      break;
    }
  }

  let hasIoc = false;
  let hasKeil = false;
  try {
    const rootFiles = fs.readdirSync(wsDir);
    hasIoc = rootFiles.some(f => f.endsWith('.ioc'));
    hasKeil = rootFiles.some(f => f.endsWith('.uvprojx'));
    const mdkDir = path.join(wsDir, 'MDK-ARM');
    if (!hasKeil && fs.existsSync(mdkDir)) {
      hasKeil = fs.readdirSync(mdkDir).some(f => f.endsWith('.uvprojx'));
    }
  } catch (_) {}
  const hasEide = fs.existsSync(eidePath);

  if (fs.existsSync(cmakePath)) result.projectType = 'cmake';
  else if (hasEide) result.projectType = 'eide';
  else if (hasKeil) result.projectType = 'keil';

  result.isStm32Project = Boolean(fs.existsSync(cmakePath) || result.mainFile || hasIoc || hasKeil || hasEide);

  const rttCandidates = [
    path.join(wsDir, 'rtt_core', 'rtt_param_parser.c'),
    path.join(wsDir, 'Drivers', 'rtt_core', 'rtt_param_parser.c'),
    path.join(wsDir, 'Core', 'rtt_core', 'rtt_param_parser.c'),
    path.join(wsDir, 'mcu_firmware_template', 'rtt_param_parser.c')
  ];
  result.hasRttCore = rttCandidates.some(p => fs.existsSync(p));

  if (fs.existsSync(cmakePath)) {
    try {
      const cmakeTxt = fs.readFileSync(cmakePath, 'utf8');
      result.cmakePatched = cmakeTxt.includes('rtt_param_parser.c') && cmakeTxt.includes('_printf_float');
    } catch (_) {}
  } else {
    result.cmakePatched = true; // 非 CMake 工程 (如 Keil / EIDE) 不强制要求 CMakeLists
  }

  let mainTxt = '';
  if (result.mainFile) {
    try {
      mainTxt = fs.readFileSync(result.mainFile, 'utf8');
      result.mainHasInit = /\bRTT_Param_Init\s*\(/.test(mainTxt);
      result.mainHasPoll = /\bRTT_Param_Poll\s*\(/.test(mainTxt);
    } catch (_) {}
  }
  result.freertosFile = locateFreeRTOSFile(wsDir);
  result.isFreeRTOS = detectFreeRTOS(wsDir, mainTxt);
  if (!result.mainHasPoll && result.isFreeRTOS) {
    if (result.freertosFile) {
      try {
        const frTxt = fs.readFileSync(result.freertosFile, 'utf8');
        if (/\bRTT_Param_Poll\s*\(\s*\)/.test(stripCommentsAndStrings(frTxt))) {
          result.mainHasPoll = true;
        }
      } catch (_) {}
    }
    if (!result.mainHasPoll) {
      result.mainHasPoll = hasPollCallInWorkspace(wsDir);
    }
  }
  // 注册可能分散在多个 .c/.cpp 文件 (右键数组/static 变量时会在变量所在文件生成 RTT_Register_<File>()),
  // 全部统计, 用于状态栏数量与 64 项上限检查
  result.registeredParams = scanRegisteredParams(wsDir);
  result.waveChannels = scanWaveformChannels(wsDir, result.mainFile);

  result.fullyIntegrated = Boolean(
    result.hasRttCore &&
    result.cmakePatched &&
    result.mainHasInit &&
    result.mainHasPoll
  );
  return result;
}

/**
 * 实用功能 2: 右键文件或文件夹 -> 一键加入 CMakeLists.txt 编译与头文件路径 (替代 Keil 魔术棒 Add Files)
 */
function addFileOrDirToCmake(cmakeTxt, wsDir, targetPath) {
  const eol = cmakeTxt.includes('\r\n') ? '\r\n' : '\n';
  const absWs = path.resolve(wsDir);
  const absTarget = path.resolve(targetPath);

  const srcExts = new Set(['.c', '.cpp', '.cc', '.cxx', '.s', '.S']);
  const incExts = new Set(['.h', '.hpp', '.hh']);

  const foundSources = new Set();
  const foundIncDirs = new Set();

  function toRelPosix(absP) {
    return path.relative(absWs, absP).replace(/\\/g, '/');
  }

  function scanDir(dir, depth) {
    if (depth > 5) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!e.name.startsWith('.') && e.name !== 'build' && e.name !== 'CMakeFiles') {
          scanDir(full, depth + 1);
        }
      } else if (e.isFile()) {
        const ext = path.extname(e.name);
        if (srcExts.has(ext)) {
          foundSources.add(toRelPosix(full));
        } else if (incExts.has(ext)) {
          foundIncDirs.add(toRelPosix(dir) || '.');
        }
      }
    }
  }

  if (fs.existsSync(absTarget) && fs.statSync(absTarget).isDirectory()) {
    scanDir(absTarget, 0);
  } else {
    const ext = path.extname(absTarget);
    const dir = path.dirname(absTarget);
    const stem = path.basename(absTarget, ext);
    if (srcExts.has(ext)) {
      foundSources.add(toRelPosix(absTarget));
      // 若同目录有 .h，或 ../Inc 下有同名 .h，顺带把头文件目录加入
      try {
        if (fs.readdirSync(dir).some(f => incExts.has(path.extname(f)))) {
          foundIncDirs.add(toRelPosix(dir) || '.');
        }
      } catch (_) {}
      const siblingInc = path.resolve(dir, '..', 'Inc');
      if (fs.existsSync(siblingInc) && fs.existsSync(path.join(siblingInc, `${stem}.h`))) {
        foundIncDirs.add(toRelPosix(siblingInc));
      }
    } else if (incExts.has(ext)) {
      foundIncDirs.add(toRelPosix(dir) || '.');
      // 若同目录或 ../Src 下有同名 .c，顺带把对应 .c 加入编译
      for (const sExt of ['.c', '.cpp']) {
        const sameDirC = path.join(dir, `${stem}${sExt}`);
        const siblingSrcC = path.resolve(dir, '..', 'Src', `${stem}${sExt}`);
        if (fs.existsSync(sameDirC)) foundSources.add(toRelPosix(sameDirC));
        if (fs.existsSync(siblingSrcC)) foundSources.add(toRelPosix(siblingSrcC));
      }
    }
  }

  let out = cmakeTxt;
  const addedSources = [];
  const addedIncDirs = [];

  // 1. 注入源文件到 target_sources(${CMAKE_PROJECT_NAME} PRIVATE ...)
  const sourcesToAdd = [...foundSources].filter(s => !out.includes(s));
  if (sourcesToAdd.length > 0) {
    const tsRe = /(target_sources\s*\(\s*\$\{CMAKE_PROJECT_NAME\}\s+PRIVATE\b[\s\S]*?)(\r?\n\s*\))/;
    const m = out.match(tsRe);
    if (m) {
      const insertLines = sourcesToAdd.map(s => `    ${s}`).join(eol);
      out = out.replace(tsRe, `$1${eol}${insertLines}$2`);
    } else {
      const block = [
        '',
        'target_sources(${CMAKE_PROJECT_NAME} PRIVATE',
        ...sourcesToAdd.map(s => `    ${s}`),
        ')'
      ].join(eol);
      out = out.trimEnd() + eol + block + eol;
    }
    addedSources.push(...sourcesToAdd);
  }

  // 2. 注入头文件目录到 target_include_directories(${CMAKE_PROJECT_NAME} PRIVATE ...)
  const incsToAdd = [...foundIncDirs].filter(inc => {
    const escaped = inc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return !new RegExp(`(^|\\s)${escaped}(\\s|\\)|$)`, 'm').test(out);
  });
  if (incsToAdd.length > 0) {
    const tiRe = /(target_include_directories\s*\(\s*\$\{CMAKE_PROJECT_NAME\}\s+PRIVATE\b[\s\S]*?)(\r?\n\s*\))/;
    const m = out.match(tiRe);
    if (m) {
      const insertLines = incsToAdd.map(d => `    ${d}`).join(eol);
      out = out.replace(tiRe, `$1${eol}${insertLines}$2`);
    } else {
      const block = [
        '',
        'target_include_directories(${CMAKE_PROJECT_NAME} PRIVATE',
        ...incsToAdd.map(d => `    ${d}`),
        ')'
      ].join(eol);
      out = out.trimEnd() + eol + block + eol;
    }
    addedIncDirs.push(...incsToAdd);
  }

  return {
    content: out,
    changed: out !== cmakeTxt,
    addedSources,
    addedIncDirs,
    totalFoundSources: foundSources.size,
    totalFoundIncDirs: foundIncDirs.size
  };
}

/**
 * 实用功能 4: 一键为数组/变量或中断函数添加 STM32H7 DMA 安全内存段 (AXI SRAM D1 / D2) 或 ITCM 零等待加速修饰
 * mode: 'dma_d1' | 'dma_d2' | 'dma_d3' | 'itcm'
 */
function decorateMemorySection(src, lineIndex, mode = 'dma_d1') {
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const lines = src.split(/\r?\n/);
  if (lineIndex < 0 || lineIndex >= lines.length) {
    return { ok: false, reason: '光标行超出范围' };
  }

  const attrMap = {
    dma_d1: '__attribute__((section(".ram_d1"), aligned(32)))',
    dma_d2: '__attribute__((section(".ram_d2"), aligned(32)))',
    dma_d3: '__attribute__((section(".ram_d3"), aligned(32)))',
    itcm: '__attribute__((section(".itcmram"), long_call))'
  };
  const attr = attrMap[mode] || attrMap.dma_d1;

  // 先清除该行已有的 __attribute__((section(...))) 以支持幂等切换
  let line = lines[lineIndex].replace(/__attribute__\s*\(\(\s*section\s*\([^)]*\)[^)]*\)\)\s*/g, '');

  if (mode === 'itcm') {
    // 函数或声明行: 插在行首缩进之后
    lines[lineIndex] = line.replace(/^(\s*)/, `$1${attr} `);
  } else {
    // 变量/数组声明: 插在分号或 `=` 之前，或者插在行首缩进之后
    if (/;/.test(line) && !/=/.test(line)) {
      lines[lineIndex] = line.replace(/;/, ` ${attr};`);
    } else {
      lines[lineIndex] = line.replace(/^(\s*)/, `$1${attr} `);
    }
  }

  return {
    ok: true,
    content: lines.join(eol),
    lineIndex,
    attr,
    updatedLine: lines[lineIndex]
  };
}

/**
 * 自动检查并补全 STM32H7 GCC 链接脚本 (.ld) 中的 .ram_d1 / .ram_d2 / .ram_d3 段定义
 * 解决 CubeMX 默认生成的 STM32H7*.ld 虽有 MEMORY { RAM_D1, RAM_D2 } 但未定义对应 SECTIONS 的痛点
 */
function ensureH7LinkerSections(ldContent) {
  if (!/\bRAM_D1\b/.test(ldContent)) {
    return { content: ldContent, changed: false };
  }
  const eol = ldContent.includes('\r\n') ? '\r\n' : '\n';
  let out = ldContent;
  const blocks = [];

  if (!/\.ram_d1\b/.test(out) && /\bRAM_D1\b/.test(out)) {
    blocks.push([
      '  /* STM32H7 D1 AXI SRAM (0x24000000, 支持 DMA1/DMA2/MDMA) */',
      '  .ram_d1 (NOLOAD) :',
      '  {',
      '    . = ALIGN(32);',
      '    *(.ram_d1)',
      '    *(.ram_d1*)',
      '    . = ALIGN(32);',
      '  } >RAM_D1'
    ].join(eol));
  }
  if (!/\.ram_d2\b/.test(out) && /\bRAM_D2\b/.test(out)) {
    blocks.push([
      '  /* STM32H7 D2 AHB SRAM1/2 (0x30000000, 外设 DMA 推荐区) */',
      '  .ram_d2 (NOLOAD) :',
      '  {',
      '    . = ALIGN(32);',
      '    *(.ram_d2)',
      '    *(.ram_d2*)',
      '    . = ALIGN(32);',
      '  } >RAM_D2'
    ].join(eol));
  }
  if (!/\.ram_d3\b/.test(out) && /\bRAM_D3\b/.test(out)) {
    blocks.push([
      '  /* STM32H7 D3 SRAM4 (0x38000000, BDMA 专属访问区) */',
      '  .ram_d3 (NOLOAD) :',
      '  {',
      '    . = ALIGN(32);',
      '    *(.ram_d3)',
      '    *(.ram_d3*)',
      '    . = ALIGN(32);',
      '  } >RAM_D3'
    ].join(eol));
  }
  if (!/\.itcmram\b/.test(out) && /\bITCMRAM\b/.test(out)) {
    blocks.push([
      '  /* STM32H7 ITCM 零等待指令 RAM (0x00000000, 64KB) */',
      '  .itcmram :',
      '  {',
      '    . = ALIGN(4);',
      '    *(.itcmram)',
      '    *(.itcmram*)',
      '    . = ALIGN(4);',
      '  } >ITCMRAM AT> FLASH'
    ].join(eol));
  }

  if (blocks.length === 0) {
    return { content: out, changed: false };
  }

  const patchText = eol + blocks.join(eol + eol) + eol;
  if (out.includes('/DISCARD/')) {
    out = out.replace(/(\s*\/\*[^\n]*\*\/\s*\r?\n\s*\/DISCARD\/|\s*\/DISCARD\/)/, `${patchText}$1`);
  } else {
    const lastBrace = out.lastIndexOf('}');
    if (lastBrace > 0) {
      out = out.slice(0, lastBrace) + patchText + out.slice(lastBrace);
    }
  }
  return { content: out, changed: out !== ldContent };
}

/* ==========================================================================
 * 数组 / 结构体 (复合变量) 展开注册
 *   volatile float raw4[5];            -> raw4[0] .. raw4[4]
 *   volatile uint32_t hadc1_DMA[4][3]; -> hadc1_DMA[0][0] .. hadc1_DMA[3][2]
 *   static Cal_t cal[5];               -> cal[0].k, cal[0].b, ...
 *   static uint32_t acc[5], acc_n;     -> 同一行多个声明符分别识别
 * ========================================================================== */

const MAX_AGGREGATE_LEAVES = 256;
const C_KEYWORDS = new Set(['return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'goto', 'sizeof', 'typedef', 'struct', 'union', 'enum', 'default', 'break', 'continue']);

/** 按顶层逗号切分 (忽略 [] {} () 内部的逗号) */
function splitTopLevel(s, sep = ',') {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
    if (ch === sep && depth === 0) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/** 收集 #define NAME <整数表达式> */
function collectDefines(texts) {
  const defs = {};
  for (const t of texts) {
    const re = /^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)[ \t]+([^\r\n]+)/gm;
    let m;
    while ((m = re.exec(stripCommentsAndStrings(t))) !== null) {
      defs[m[1]] = m[2].trim();
    }
  }
  return defs;
}

/** 解析数组维度表达式: 支持字面量、#define 宏与 + - * / ( ) 组合; 无法解析返回 null */
function resolveDim(expr, defines, depth = 0) {
  if (depth > 8) return null;
  let e = String(expr || '').trim();
  if (!e) return null;
  e = e.replace(/\b([A-Za-z_]\w*)\b/g, (w) => {
    if (defines && Object.prototype.hasOwnProperty.call(defines, w)) {
      const v = resolveDim(defines[w], defines, depth + 1);
      return v === null ? w : String(v);
    }
    return w;
  });
  e = e.replace(/(\d+)[uUlL]+\b/g, '$1');
  if (!/^[\d\s+\-*/()]+$/.test(e)) return null;
  try {
    // eslint-disable-next-line no-new-func
    const v = Function(`"use strict"; return (${e});`)();
    return Number.isInteger(v) && v > 0 && v <= 65536 ? v : null;
  } catch (_) {
    return null;
  }
}

/** 解析一个成员/变量声明符: "a[4][3]" / "*p" / "x = 1" -> { name, dims[], isPointer, init } */
function parseDeclarator(d) {
  const s = d.trim();
  const eq = splitTopLevel(s, '=');
  const lhs = (eq[0] || '').trim();
  const init = eq.length > 1 ? eq.slice(1).join('=').trim() : '';
  const m = lhs.match(/^(\**)\s*([A-Za-z_]\w*)\s*((?:\[[^\]]*\]\s*)*)$/);
  if (!m) return null;
  const dims = [];
  const dre = /\[([^\]]*)\]/g;
  let dm;
  while ((dm = dre.exec(m[3] || '')) !== null) dims.push(dm[1].trim());
  return { name: m[2], dims, isPointer: m[1].length > 0, init };
}

/**
 * 解析 typedef struct {...} Name; / struct Tag {...}; 得到成员表
 * 返回 Map: 'Name' 或 'struct Tag' -> [{ type, name, dims[], isPointer }]
 */
function parseStructTypes(texts) {
  const map = new Map();
  for (const raw of texts) {
    const t = stripCommentsAndStrings(raw);
    const re = /\b(typedef\s+)?(struct|union)\s*([A-Za-z_]\w*)?\s*\{/g;
    let m;
    while ((m = re.exec(t)) !== null) {
      // 找到配对的右花括号
      let depth = 0;
      let i = m.index + m[0].length - 1;
      let end = -1;
      for (; i < t.length; i++) {
        if (t[i] === '{') depth++;
        else if (t[i] === '}') {
          depth--;
          if (depth === 0) { end = i; break; }
        }
      }
      if (end < 0) continue;
      const body = t.slice(m.index + m[0].length, end);
      const tail = t.slice(end + 1, end + 200);
      const members = [];
      // 只解析顶层成员 (嵌套的匿名 struct/union 跳过)
      let flat = '';
      let d2 = 0;
      for (const ch of body) {
        if (ch === '{') d2++;
        if (d2 === 0) flat += ch;
        if (ch === '}') d2--;
      }
      for (const stmt of flat.split(';')) {
        const st = stmt.replace(/\s+/g, ' ').trim();
        if (!st || st.includes('(') || st.includes(':')) continue;   // 跳过函数指针与位域
        const dm = st.match(/^((?:(?:const|volatile|struct|union|enum|unsigned|signed)\s+)*[A-Za-z_]\w*(?:\s+(?:int|char|long|short))*)\s+(.+)$/);
        if (!dm) continue;
        const baseType = dm[1].replace(/\b(const|volatile)\b/g, '').replace(/\s+/g, ' ').trim();
        for (const decl of splitTopLevel(dm[2])) {
          const pd = parseDeclarator(decl);
          if (pd) members.push({ type: baseType, name: pd.name, dims: pd.dims, isPointer: pd.isPointer });
        }
      }
      if (m[3]) map.set(`${m[2]} ${m[3]}`, members);
      if (m[1]) {
        const tn = tail.match(/^\s*([A-Za-z_]\w*)\s*[;,\[]/);
        if (tn) map.set(tn[1], members);
      }
    }
  }
  return map;
}

/** 去掉一行中的初始化部分 (= 后面直到同级逗号/分号; 正确处理嵌套花括号与括号; 多行初始化时一直去到行尾) */
function stripInitializers(line) {
  let out = '';
  let depth = 0;
  let skipping = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (skipping) {
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) depth--;
      else if ((ch === ',' && depth <= 0) || ch === ';') { skipping = false; out += ch; }
      continue;
    }
    if (ch === '=') { skipping = true; depth = 0; continue; }
    out += ch;
  }
  return out;
}

/** 剥离 GCC __attribute__((...)) 与常见对齐宏，保持换行数不变 */
function stripAttributes(src) {
  return src
    .replace(/__attribute__\s*\(\((?:[^()]*|\((?:[^()]*|\([^()]*\))*\))*\)\)/g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\b(?:__ALIGN_BEGIN|__ALIGN_END|__packed|__weak)\b/g, (m) => ' '.repeat(m.length));
}

/** 推断未写长度但带花括号初始化的一维数组元素个数: float lut[] = { 1, 2, 3 }; -> '3' */
function inferUnsizedArrayDim(cleanLines, startLine, varName) {
  let chunk = '';
  for (let k = startLine; k < Math.min(cleanLines.length, startLine + 40); k++) {
    chunk += (k > startLine ? '\n' : '') + cleanLines[k];
    if (cleanLines[k].includes(';')) break;
  }
  const semi = chunk.indexOf(';');
  if (semi >= 0) chunk = chunk.slice(0, semi);
  const esc = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = chunk.match(new RegExp(`\\b${esc}\\s*\\[\\s*\\]\\s*=\\s*\\{([\\s\\S]*)\\}`));
  if (!m) return null;
  // 截取第一对配对的花括号内容
  const afterEq = chunk.slice(chunk.indexOf('{', m.index));
  let depth = 0;
  let end = -1;
  for (let i = 0; i < afterEq.length; i++) {
    if (afterEq[i] === '{') depth++;
    else if (afterEq[i] === '}') {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end <= 0) return null;
  const inner = afterEq.slice(1, end);
  const elems = splitTopLevel(inner, ',').filter(x => x.trim().length > 0);
  return elems.length > 0 ? String(elems.length) : null;
}

const C_BASE_TYPE_PATTERN =
  '(?:(?:struct|union|enum)\\s+[A-Za-z_]\\w*' +
  '|(?:unsigned|signed)\\s+(?:long\\s+long(?:\\s+int)?|long(?:\\s+int)?|short(?:\\s+int)?|int|char)' +
  '|long\\s+long(?:\\s+int)?|long\\s+(?:int|double)|short\\s+int' +
  '|unsigned|signed|[A-Za-z_]\\w*)';

const C_DECL_LINE_RE = new RegExp(
  `^\\s*((?:(?:static|volatile|const|extern)\\s+)*)(${C_BASE_TYPE_PATTERN})((?:\\s+(?:const|volatile))*)\\s+([^;(){}]+?)\\s*(?:;|$)`
);

/** 解析单行上的全部变量声明符 */
function parseDeclarationsOnLine(cleanLines, src, lineIdx) {
  const stripped = stripInitializers(cleanLines[lineIdx]);
  const m = stripped.match(C_DECL_LINE_RE);
  if (!m || C_KEYWORDS.has(m[2])) return [];
  const quals = `${m[1]} ${m[3]}`.trim().split(/\s+/).filter(Boolean);
  const baseType = m[2].replace(/\s+/g, ' ').trim();
  const braceDepth = getBraceDepthAtLine(src, lineIdx);
  const out = [];
  for (const d of splitTopLevel(m[4])) {
    const pd = parseDeclarator(d);
    if (!pd || C_KEYWORDS.has(pd.name)) continue;
    const dims = pd.dims.slice();
    if (dims.length === 1 && dims[0] === '') {
      const inferred = inferUnsizedArrayDim(cleanLines, lineIdx, pd.name);
      if (inferred) dims[0] = inferred;
    }
    out.push({
      lineIndex: lineIdx,
      qualifiers: quals,
      baseType,
      name: pd.name,
      dims,
      isPointer: pd.isPointer,
      isStatic: quals.includes('static'),
      isExtern: quals.includes('extern'),
      isVolatile: quals.includes('volatile'),
      isConst: quals.includes('const'),
      braceDepth
    });
  }
  return out;
}

/** 在源码中查找变量的定义 (数组 / 结构体类型 / 多词整数类型 / __attribute__ / 同一行多个声明符 / 带初始化的声明)。
 *  同名时优先级: 文件作用域定义 > 函数内 static > 函数内局部 > extern 声明 (避免把别的函数里同名的局部数组当成全局变量) */
function findVariableDeclaration(src, name) {
  const clean = stripAttributes(stripCommentsAndStrings(src)).split('\n');
  const hits = [];
  for (let i = 0; i < clean.length; i++) {
    if (!clean[i].includes(name)) continue;          // 快速排除
    for (const decl of parseDeclarationsOnLine(clean, src, i)) {
      if (decl.name === name) hits.push(decl);
    }
  }
  if (hits.length === 0) return null;
  const rank = (h) => (h.isExtern ? 3 : h.braceDepth === 0 ? 0 : h.isStatic ? 1 : 2);
  hits.sort((a, b) => rank(a) - rank(b) || a.lineIndex - b.lineIndex);
  return hits[0];
}

/** 递归展开复合类型为可注册的标量叶子 */
function expandAggregateLeaves(baseType, expr, dims, ctx, depth = 0, out = []) {
  if (out.length >= MAX_AGGREGATE_LEAVES) return out;
  if (dims && dims.length > 0) {
    const n = resolveDim(dims[0], ctx.defines);
    if (n === null) {
      out.push({ expr: `${expr}[?]`, cType: baseType, ok: false, reason: `数组维度 "${dims[0]}" 无法解析 (请用数字或 #define 常量)` });
      return out;
    }
    for (let i = 0; i < n && out.length < MAX_AGGREGATE_LEAVES; i++) {
      expandAggregateLeaves(baseType, `${expr}[${i}]`, dims.slice(1), ctx, depth, out);
    }
    return out;
  }
  const t = baseType.replace(/\b(const|volatile)\b/g, '').replace(/\s+/g, ' ').trim();
  const members = ctx.structs.get(t) || ctx.structs.get(t.replace(/^(struct|union)\s+/, '')) || null;
  if (members) {
    if (depth >= 4) {
      out.push({ expr, cType: t, ok: false, reason: '结构体嵌套过深 (>4 层)' });
      return out;
    }
    for (const mb of members) {
      if (mb.isPointer) {
        out.push({ expr: `${expr}.${mb.name}`, cType: `${mb.type} *`, ok: false, reason: '指针成员不能注册为调参项' });
        continue;
      }
      expandAggregateLeaves(mb.type, `${expr}.${mb.name}`, mb.dims, ctx, depth + 1, out);
    }
    return out;
  }
  const ti = classifyCType(t, expr);
  if (ti.ok) {
    out.push({ expr, cType: ti.cType, ok: true, kind: ti.kind, macro: ti.macro });
  } else {
    out.push({ expr, cType: t, ok: false, reason: ti.reason });
  }
  return out;
}

/**
 * 若光标处 / 选中的是数组或结构体变量, 返回其全部标量叶子; 标量变量返回 null (交给 parseVariableAtCursor)
 * @param {string[]} extraTexts 该文件 #include 的工程头文件内容 (用于解析 typedef struct 与 #define)
 */
function parseAggregateAtCursor(src, lineIndex, selectedTxt = '', extraTexts = []) {
  const sel = String(selectedTxt || '').trim();
  const texts = [src, ...extraTexts];
  const ctx = { defines: collectDefines(texts), structs: parseStructTypes(texts) };

  // 候选名称: 选中的根标识符 (raw4 / cal[2].k -> cal) 或当前行声明的变量
  let name = '';
  const selRoot = sel.match(/^([A-Za-z_]\w*)/);
  if (selRoot) name = selRoot[1];
  let decl = name ? findVariableDeclaration(src, name) : null;
  if (!decl) {
    const clean = stripAttributes(stripCommentsAndStrings(src)).split('\n');
    const lineDecls = (lineIndex >= 0 && lineIndex < clean.length)
      ? parseDeclarationsOnLine(clean, src, lineIndex)
      : [];
    if (lineDecls.length > 0) {
      name = lineDecls[0].name;
      decl = findVariableDeclaration(src, name) || lineDecls[0];
    }
  }
  if (!decl) return null;

  const t = decl.baseType.replace(/^(struct|union)\s+/, '');
  const isStructType = ctx.structs.has(decl.baseType) || ctx.structs.has(t);
  if (decl.isPointer || (decl.dims.length === 0 && !isStructType)) return null;   // 标量 / 指针走原流程

  if (decl.isConst) {
    return { ok: false, varName: decl.name, lineIndex: decl.lineIndex, reason: `"${decl.name}" 带 const 修饰 (位于 Flash 只读区), 不能在线修改` };
  }
  if (decl.braceDepth > 0 && !decl.isStatic && !decl.isExtern) {
    return { ok: false, varName: decl.name, lineIndex: decl.lineIndex, reason: `"${decl.name}" 是函数内的栈局部变量, 函数返回后地址失效, 不能注册。请移到全局或加 static` };
  }

  // 若用户选中的是具体元素/成员 (如 raw4[2] 或 cal[1].k), 只保留匹配的叶子
  let leaves = expandAggregateLeaves(decl.baseType, decl.name, decl.dims, ctx);
  if (sel && sel !== decl.name && /^[A-Za-z_]\w*(\[\d+\]|\.[A-Za-z_]\w*)+$/.test(sel)) {
    const narrowed = leaves.filter(l => l.expr === sel || l.expr.startsWith(sel + '[') || l.expr.startsWith(sel + '.'));
    if (narrowed.length > 0) leaves = narrowed;
  }
  return {
    ok: true,
    isAggregate: true,
    varName: decl.name,
    baseType: decl.baseType,
    dims: decl.dims,
    isStatic: decl.isStatic,
    isVolatile: decl.isVolatile,
    lineIndex: decl.lineIndex,
    leaves,
    truncated: leaves.length >= MAX_AGGREGATE_LEAVES
  };
}

/**
 * 在 CubeMX 生成的 .c 文件中寻找最安全的【文件顶层】USER CODE END 锚点 (braceDepth === 0):
 * - 优先选择 USER CODE END 4 (main.c 标准函数区, 避开 Error_Handler 内部与 #ifdef USE_FULL_ASSERT 的 USER CODE END 6)
 * - 其次选择最后一个非头部声明区的顶层 USER CODE END (如外设 tim.c / adc.c 末尾的 USER CODE END 1)
 * - 若文件无顶层 USER CODE END (如用户自建的 PowerControl.c), 返回 null (直接追加在文件末尾)
 */
function findTopLevelUserCodeEnd(src) {
  const earlyTags = new Set(['Header', 'Includes', 'PTD', 'PD', 'PM', 'PV', 'PFP']);
  const matches = [...src.matchAll(/\/\*\s*USER CODE END\s+([^*\r\n]*?)\s*\*\//g)];
  const topLevel = [];
  for (const m of matches) {
    const tag = (m[1] || '').trim();
    const lineIdx = src.slice(0, m.index).split('\n').length - 1;
    if (getBraceDepthAtLine(src, lineIdx) !== 0) continue;
    topLevel.push({ index: m.index, tag, text: m[0] });
  }
  if (topLevel.length === 0) return null;
  const end4 = topLevel.find(x => x.tag === '4');
  if (end4) return end4;
  const nonEarly = topLevel.filter(x => !earlyTags.has(x.tag) && x.tag !== '6');
  if (nonEarly.length > 0) return nonEarly[nonEarly.length - 1];
  return topLevel[topLevel.length - 1];
}

/** 由文件名生成注册函数名: PowerControl.c -> RTT_Register_PowerControl */
function registerFunctionNameForFile(filePath) {
  const base = String(filePath || 'module').replace(/\\/g, '/').split('/').pop().replace(/\.[^.]+$/, '');
  return `RTT_Register_${base.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

/**
 * 在变量所在的 .c/.cpp 文件末尾创建/更新 void RTT_Register_<File>(void) { RTT_REGISTER_xxx(...); }
 * 这样 static 变量与数组/结构体都能在定义它的文件里直接取地址, 无需 extern。幂等: 同名注册行原地更新。
 * 若为 .cpp 文件 (isCpp=true)，自动使用 extern "C" 导出防止 C++ 名字修饰导致 main.c 链接失败。
 */
function upsertFileRegisterFunction(src, fnName, regLines, isCpp = false) {
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  let out = src;
  // CubeMX 生成的文件: 只有 /* USER CODE BEGIN x */ ... /* USER CODE END x */ 之间的内容在重新生成代码时才会保留,
  // 所以 include 与函数都必须放进这些区域, 否则下次在 CubeMX 里点 Generate Code 会被静默删除 (只剩调用 -> 链接失败)
  const incMarker = out.match(/\/\*\s*USER CODE BEGIN Includes\s*\*\/[^\r\n]*/);
  if (!/#\s*include\s*["<]rtt_param_parser\.h[">]/.test(out)) {
    if (incMarker) {
      const pos = incMarker.index + incMarker[0].length;
      out = out.slice(0, pos) + `${eol}#include "rtt_param_parser.h"` + out.slice(pos);
    } else {
      const incs = [...out.matchAll(/^[ \t]*#[ \t]*include[^\r\n]*$/gm)];
      if (incs.length > 0) {
        const last = incs[incs.length - 1];
        const pos = last.index + last[0].length;
        out = out.slice(0, pos) + `${eol}#include "rtt_param_parser.h"` + out.slice(pos);
      } else {
        out = `#include "rtt_param_parser.h"${eol}` + out;
      }
    }
  }
  const begin = `/* ---- ${fnName}: auto-generated by STM32 RTT Tuner (右键变量 -> 暴露为 RTT 参数) ---- */`;
  const fnRe = new RegExp(`void\\s+${fnName}\\s*\\(\\s*void\\s*\\)\\s*\\{([\\s\\S]*?)\\n\\}`);
  const fm = out.match(fnRe);
  let bodyLines = [];
  if (fm) {
    bodyLines = fm[1].split(/\r?\n/).filter(l => l.trim());
  }
  for (const rl of regLines) {
    const nameM = rl.match(/RTT_REGISTER_\w+\s*\(\s*"([^"]+)"/);
    const idx = nameM ? bodyLines.findIndex(l => l.includes(`"${nameM[1]}"`)) : -1;
    const line = '  ' + rl.trim();
    if (idx >= 0) bodyLines[idx] = line;
    else bodyLines.push(line);
  }
  const plainFnText = `void ${fnName}(void)${eol}{${eol}${bodyLines.join(eol)}${eol}}`;
  const wrappedFnText = isCpp
    ? [`#ifdef __cplusplus`, `extern "C" {`, `#endif`, plainFnText, `#ifdef __cplusplus`, `}`, `#endif`].join(eol)
    : plainFnText;
  if (fm) {
    const alreadyExternC = new RegExp(`extern\\s+"C"\\s*\\{[\\s\\S]{0,120}void\\s+${fnName}`).test(out);
    out = out.replace(fnRe, () => (isCpp && !alreadyExternC ? wrappedFnText : plainFnText));
  } else {
    const anchor = findTopLevelUserCodeEnd(out);
    if (anchor) {
      out = out.slice(0, anchor.index) + `${begin}${eol}${wrappedFnText}${eol}${eol}` + out.slice(anchor.index);
    } else {
      out = out.replace(/\s*$/, '') + `${eol}${eol}${begin}${eol}${wrappedFnText}${eol}`;
    }
  }
  return { content: out, fnName };
}

/** 在 main.c 中确保存在 extern 原型与 RTT_Register_<File>(); 调用 (位于 RTT_Param_Init 之后) */
function ensureMainCallsRegisterFunction(mainSrc, fnName) {
  const base = injectMainCBoilerplate(mainSrc);
  let out = base.content;
  const eol = out.includes('\r\n') ? '\r\n' : '\n';
  const clean = stripCommentsAndStrings(out);
  if (!new RegExp(`\\b${fnName}\\s*\\(\\s*void\\s*\\)\\s*;`).test(clean)) {
    const proto = `extern void ${fnName}(void);`;
    if (out.includes('/* USER CODE END PFP */')) {
      out = out.replace('/* USER CODE END PFP */', `${proto}${eol}/* USER CODE END PFP */`);
    } else {
      const mainFn = out.match(/^(\s*(?:int|void)\s+main\s*\()/m);
      out = mainFn ? out.replace(mainFn[1], `${proto}${eol}${eol}${mainFn[1]}`) : proto + eol + out;
    }
  }
  if (new RegExp(`^\\s*${fnName}\\s*\\(\\s*\\)\\s*;`, 'm').test(stripCommentsAndStrings(out))) {
    return { content: out, changed: out !== mainSrc };
  }
  const lines = out.split(/\r?\n/);
  let anchorIdx = -1;
  let indent = '  ';
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)(RTT_Param_Init|RTT_Waveform_Init_Default|RTT_Capture_Init|RTT_Register_\w+|RTT_REGISTER_\w+)\s*\(/);
    if (m) { anchorIdx = i; indent = m[1] || '  '; }
  }
  if (anchorIdx >= 0) {
    lines.splice(anchorIdx + 1, 0, `${indent}${fnName}();`);
  } else {
    const end2 = lines.findIndex(l => l.includes('/* USER CODE END 2 */'));
    lines.splice(end2 >= 0 ? end2 : lines.length, 0, `  ${fnName}();`);
  }
  out = lines.join(eol);
  return { content: out, changed: out !== mainSrc };
}

/* ==========================================================================
 * v1.4: 右键变量 -> 自动识别变量类型并加入 Ch1 波形查看 (JustFloat)
 *   - 只读采样，支持所有数值/布尔/枚举类型:
 *       float / float32_t (直接读取)
 *       double / float64_t / int8_t / uint8_t / int16_t / uint16_t / int32_t /
 *       uint32_t / int64_t / uint64_t / short / int / long / bool / _Bool /
 *       q7_t / q15_t / q31_t / enum / const 只读常量 -> 自动强转 (float)(expr)
 *   - 支持一维/多维数组、结构体、结构体数组、同行多声明符 (static uint32_t acc[5], acc_n;)
 *   - 支持跨文件与 static 模块私有变量: 在定义文件生成 RTT_WaveFill_<File>(float *dst),
 *     在 main.c 聚合为单次原子 RTT_Send_JustFloat(1, _jf, N), 并通过 @RTT_WAVE_CONFIG
 *     自动将通道名同步至网页示波器图例与数字看板!
 * ========================================================================== */

const MAX_WAVEFORM_CHANNELS = 16;

const WAVE_FLOAT_TYPES = new Set(['float', 'float32_t', 'fp32', 'real32_T']);
const WAVE_DOUBLE_TYPES = new Set(['double', 'long double', 'float64_t', 'fp64', 'real64_T', 'real_T']);
const WAVE_BOOL_TYPES = new Set(['bool', '_Bool', 'boolean_T', 'FunctionalState', 'FlagStatus', 'ITStatus']);
const WAVE_SIGNED_INT_TYPES = new Set([
  'int8_t', 'int16_t', 'int32_t', 'int64_t',
  'int_least8_t', 'int_least16_t', 'int_least32_t', 'int_least64_t',
  'int_fast8_t', 'int_fast16_t', 'int_fast32_t', 'int_fast64_t',
  'char', 'signed char', 'short', 'signed short', 'short int', 'signed short int',
  'int', 'signed', 'signed int', 'long', 'signed long', 'long int', 'signed long int',
  'long long', 'signed long long', 'long long int', 'signed long long int',
  'ptrdiff_t', 'ssize_t', 'intptr_t',
  'q7_t', 'q15_t', 'q31_t', 'q63_t',
  's8', 's16', 's32', 's64', 'vs8', 'vs16', 'vs32', 'vs64', 'sc8', 'sc16', 'sc32',
  'int8_T', 'int16_T', 'int32_T', 'int64_T'
]);
const WAVE_UNSIGNED_INT_TYPES = new Set([
  'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t',
  'uint_least8_t', 'uint_least16_t', 'uint_least32_t', 'uint_least64_t',
  'uint_fast8_t', 'uint_fast16_t', 'uint_fast32_t', 'uint_fast64_t',
  'unsigned char', 'unsigned short', 'unsigned short int',
  'unsigned', 'unsigned int', 'unsigned long', 'unsigned long int',
  'unsigned long long', 'unsigned long long int',
  'size_t', 'uintptr_t',
  'u8', 'u16', 'u32', 'u64', 'vu8', 'vu16', 'vu32', 'vu64', 'uc8', 'uc16', 'uc32',
  'uint8_T', 'uint16_T', 'uint32_T', 'uint64_T', 'ulong'
]);

/** 解析源码与头文件中的 enum Tag {...} 与 typedef enum {...} Name; */
function parseEnumTypes(texts) {
  const enums = new Set(['HAL_StatusTypeDef', 'ErrorStatus', 'HAL_LockTypeDef']);
  for (const raw of texts) {
    const t = stripCommentsAndStrings(raw);
    const re = /\b(typedef\s+)?enum\s*([A-Za-z_]\w*)?\s*\{/g;
    let m;
    while ((m = re.exec(t)) !== null) {
      if (m[2]) {
        enums.add(`enum ${m[2]}`);
        enums.add(m[2]);
      }
      let depth = 0;
      let i = m.index + m[0].length - 1;
      let end = -1;
      for (; i < t.length; i++) {
        if (t[i] === '{') depth++;
        else if (t[i] === '}') {
          depth--;
          if (depth === 0) { end = i; break; }
        }
      }
      if (end >= 0 && m[1]) {
        const tail = t.slice(end + 1, end + 120);
        const tn = tail.match(/^\s*([A-Za-z_]\w*)\s*[;,]/);
        if (tn) enums.add(tn[1]);
      }
    }
  }
  return enums;
}

/** 解析简单 typedef 别名链: typedef float ctrl_real_t; / typedef struct S S_Alias_t; */
function parseTypedefAliases(texts) {
  const aliases = new Map();
  for (const raw of texts || []) {
    const clean = stripAttributes(stripCommentsAndStrings(raw));
    // 用 '#' 折叠任意层级的 {...} 花括号块，确保 typedef struct/enum {...} Name 不会被误拆成别名 'struct'
    let flat = '';
    let depth = 0;
    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i];
      if (ch === '{') {
        if (depth === 0) flat += '#';
        depth++;
      } else if (ch === '}') {
        if (depth > 0) depth--;
      } else if (depth === 0) {
        flat += ch;
      }
    }
    const stmts = flat.split(';');
    for (const stmt of stmts) {
      const s = stmt.replace(/\s+/g, ' ').trim();
      if (!s.startsWith('typedef ')) continue;
      if (/[()*[\]{}#]/.test(s)) continue;
      const m = s.match(/^typedef\s+(.+?)\s+([A-Za-z_]\w*)$/);
      if (!m) continue;
      const orig = m[1].replace(/\b(const|volatile|register)\b/g, '').replace(/\s+/g, ' ').trim();
      const alias = m[2];
      if (orig && alias && orig !== alias) {
        aliases.set(alias, orig);
      }
    }
  }
  return aliases;
}

/** 追踪 typedef 别名链 (最多 5 跳，带环路检测) */
function resolveTypedefChain(typeStr, typedefMap) {
  let cur = String(typeStr || '').replace(/\s+/g, ' ').trim();
  if (!typedefMap || typedefMap.size === 0) return cur;
  const visited = new Set();
  for (let i = 0; i < 5; i++) {
    if (visited.has(cur)) break;
    visited.add(cur);
    const next = typedefMap.get(cur);
    if (!next) break;
    cur = next;
  }
  return cur;
}

/**
 * 识别任意 C 标量类型是否可安全采样为 JustFloat (float32) 波形通道
 */
function classifyWaveformCType(typeStr, enumTypes = null, typedefMap = null) {
  const norm = String(typeStr || '').replace(/\s+/g, ' ').trim();
  const tokens = norm.split(' ').filter(t => t && !['volatile', 'static', 'extern', 'const', 'register'].includes(t));
  const coreType = tokens.join(' ');
  const classifyCore = (t, displayType) => {
    const via = displayType !== t ? `${displayType} (${t})` : displayType;
    if (WAVE_FLOAT_TYPES.has(t)) {
      return { ok: true, cType: displayType, category: 'float', needsCast: false, desc: `${via} (单精度浮点，直接采样)` };
    }
    if (WAVE_DOUBLE_TYPES.has(t)) {
      return { ok: true, cType: displayType, category: 'double', needsCast: true, desc: `${via} → 自动转为 float` };
    }
    if (WAVE_BOOL_TYPES.has(t)) {
      return { ok: true, cType: displayType, category: 'bool', needsCast: true, desc: `${via} (布尔 0/1 逻辑电平) → float` };
    }
    if (WAVE_SIGNED_INT_TYPES.has(t)) {
      return { ok: true, cType: displayType, category: 'int', needsCast: true, desc: `${via} (有符号整型) → 自动转为 float` };
    }
    if (WAVE_UNSIGNED_INT_TYPES.has(t)) {
      return { ok: true, cType: displayType, category: 'uint', needsCast: true, desc: `${via} (无符号整型) → 自动转为 float` };
    }
    if (t.startsWith('enum ') || (enumTypes && enumTypes.has(t))) {
      return { ok: true, cType: displayType, category: 'enum', needsCast: true, desc: `${via} (状态枚举值) → 自动转为 float` };
    }
    return null;
  };

  const direct = classifyCore(coreType, coreType);
  if (direct) return direct;

  if (typedefMap && typedefMap.size > 0) {
    const resolved = resolveTypedefChain(coreType, typedefMap);
    if (resolved !== coreType) {
      const aliased = classifyCore(resolved, coreType);
      if (aliased) return aliased;
    }
  }

  return {
    ok: false,
    cType: coreType || norm,
    reason: `类型 "${coreType || norm}" 不是可直接转为数值的标量类型`
  };
}

/** 生成将 C 表达式安全读取为 float 的右值代码 */
function buildWaveformReadExpr(expr, needsCast, nullGuardPtr = '') {
  const valExpr = needsCast ? `(float)(${expr})` : expr;
  if (nullGuardPtr) {
    return `((${nullGuardPtr}) ? ${valExpr} : 0.0f)`;
  }
  return valExpr;
}

/** 递归展开复合变量 (多维数组 / 结构体 / 联合体) 的全部可观测波形标量叶子 */
function expandWaveformLeaves(baseType, expr, dims, ctx, depth = 0, out = [], nullGuardPtr = '') {
  if (out.length >= MAX_AGGREGATE_LEAVES) return out;
  if (dims && dims.length > 0) {
    const n = resolveDim(dims[0], ctx.defines);
    if (n === null) {
      out.push({
        expr: `${expr}[?]`,
        cType: baseType,
        ok: false,
        reason: `数组维度 "${dims[0]}" 无法解析 (请用整数常量或 #define 宏)`
      });
      return out;
    }
    for (let i = 0; i < n && out.length < MAX_AGGREGATE_LEAVES; i++) {
      expandWaveformLeaves(baseType, `${expr}[${i}]`, dims.slice(1), ctx, depth, out, nullGuardPtr);
    }
    return out;
  }
  const t = baseType.replace(/\b(const|volatile)\b/g, '').replace(/\s+/g, ' ').trim();
  const resolvedT = resolveTypedefChain(t, ctx.typedefs);
  const members =
    ctx.structs.get(t) || ctx.structs.get(t.replace(/^(struct|union)\s+/, '')) ||
    ctx.structs.get(resolvedT) || ctx.structs.get(resolvedT.replace(/^(struct|union)\s+/, '')) || null;
  if (members) {
    if (depth >= 4) {
      out.push({ expr, cType: t, ok: false, reason: '结构体嵌套超过 4 层' });
      return out;
    }
    for (const mb of members) {
      if (mb.isPointer) {
        out.push({ expr: `${expr}.${mb.name}`, cType: `${mb.type} *`, ok: false, reason: '指针成员已跳过' });
        continue;
      }
      const subExpr = `${expr}.${mb.name}`;
      expandWaveformLeaves(mb.type, subExpr, mb.dims, ctx, depth + 1, out, nullGuardPtr);
    }
    return out;
  }
  const wi = classifyWaveformCType(t, ctx.enums, ctx.typedefs);
  if (wi.ok) {
    out.push({
      expr,
      label: expr,
      cType: wi.cType,
      category: wi.category,
      needsCast: wi.needsCast,
      desc: wi.desc,
      readExpr: buildWaveformReadExpr(expr, wi.needsCast, nullGuardPtr),
      ok: true
    });
  } else {
    out.push({ expr, cType: t, ok: false, reason: wi.reason });
  }
  return out;
}

/** 在当前源码及 #include 头文件中查找变量声明 */
function findDeclarationWithHeaders(src, extraTexts, name) {
  const local = findVariableDeclaration(src, name);
  if (local) return { decl: local, fromHeader: false };
  for (const htxt of extraTexts || []) {
    const hd = findVariableDeclaration(htxt, name);
    if (hd && hd.braceDepth === 0) {
      return { decl: Object.assign({}, hd, { fromHeader: true }), fromHeader: true };
    }
  }
  return { decl: null, fromHeader: false };
}

/**
 * 解析光标处或选中的变量/数组/结构体/成员表达式，用于一键加入波形查看
 * 返回:
 *   - { ok: false, reason }
 *   - { ok: true, isAggregate: false, varName, item: { expr, label, cType, category, needsCast, desc, readExpr }, isStatic }
 *   - { ok: true, isAggregate: true, varName, baseType, dims, leaves: [...], isStatic }
 */
function parseWaveformTargetAtCursor(src, lineIndex, selectedTxt = '', extraTexts = []) {
  const sel = String(selectedTxt || '').trim();
  const texts = [src, ...(extraTexts || [])];
  const ctx = {
    defines: collectDefines(texts),
    structs: parseStructTypes(texts),
    enums: parseEnumTypes(texts),
    typedefs: parseTypedefAliases(texts)
  };

  // 1. 处理指针箭头表达式: 如 p_motor->speed 或 p_ctrl->arr[0] (自动生成空指针保护 ((p_motor) ? (float)(...) : 0.0f))
  const arrowMatch = sel.match(/^([A-Za-z_]\w*)->([A-Za-z_]\w*(?:\[\d+\]|\.[A-Za-z_]\w*)*)$/);
  if (arrowMatch) {
    const ptrName = arrowMatch[1];
    const { decl } = findDeclarationWithHeaders(src, extraTexts, ptrName);
    if (decl && decl.braceDepth > 0) {
      return {
        ok: false,
        varName: sel,
        reason: `指针 "${ptrName}" 定义在函数内部（局部作用域），无法在函数外部自动采样波形。`
      };
    }
    let resolvedLeaf = null;
    if (decl && decl.isPointer) {
      const t = decl.baseType.replace(/\b(const|volatile)\b/g, '').replace(/\s+/g, ' ').trim();
      const resolvedT = resolveTypedefChain(t, ctx.typedefs);
      const members =
        ctx.structs.get(t) || ctx.structs.get(t.replace(/^(struct|union)\s+/, '')) ||
        ctx.structs.get(resolvedT) || ctx.structs.get(resolvedT.replace(/^(struct|union)\s+/, '')) || null;
      if (members) {
        const fakeLeaves = [];
        for (const mb of members) {
          if (!mb.isPointer) {
            expandWaveformLeaves(mb.type, `${ptrName}->${mb.name}`, mb.dims, ctx, 1, fakeLeaves, ptrName);
          }
        }
        const hit = fakeLeaves.filter(l => l.ok && (l.expr === sel || l.expr.startsWith(sel + '[') || l.expr.startsWith(sel + '.')));
        if (hit.length === 1 && hit[0].expr === sel) resolvedLeaf = hit[0];
        else if (hit.length > 1) {
          return {
            ok: true,
            isAggregate: true,
            varName: sel,
            baseType: decl.baseType,
            dims: [],
            isStatic: Boolean(decl.isStatic),
            leaves: hit
          };
        }
      }
    }
    const item = resolvedLeaf || {
      expr: sel,
      label: sel,
      cType: 'pointer member',
      category: 'auto',
      needsCast: true,
      desc: '结构体指针成员 → 空指针保护 + (float) 采样',
      readExpr: buildWaveformReadExpr(sel, true, ptrName),
      ok: true
    };
    return {
      ok: true,
      isAggregate: false,
      varName: sel,
      isStatic: Boolean(decl && decl.isStatic),
      item
    };
  }

  // 2. 确定目标根变量名与声明
  let rootName = '';
  const selRoot = sel.match(/^([A-Za-z_]\w*)/);
  if (selRoot && !C_KEYWORDS.has(selRoot[1])) {
    rootName = selRoot[1];
  }

  let decl = null;
  if (rootName) {
    decl = findDeclarationWithHeaders(src, extraTexts, rootName).decl;
  }

  // 若未选中标识符 (例如光标在声明行空白处或行尾分号后)，解析当前行的全部声明符
  if (!decl && !rootName) {
    const clean = stripAttributes(stripCommentsAndStrings(src)).split('\n');
    const lineDecls = (lineIndex >= 0 && lineIndex < clean.length)
      ? parseDeclarationsOnLine(clean, src, lineIndex)
      : [];
    if (lineDecls.length === 1) {
      rootName = lineDecls[0].name;
      decl = findDeclarationWithHeaders(src, extraTexts, rootName).decl || lineDecls[0];
    } else if (lineDecls.length > 1) {
      // 同行多声明符 (如 static uint32_t acc[5], acc_n;) 且光标未落在具体变量上: 展开整行供用户勾选!
      const badScope = lineDecls.find(d => d.braceDepth > 0);
      if (badScope) {
        return {
          ok: false,
          varName: badScope.name,
          reason: `变量 "${badScope.name}" 位于函数内部作用域，函数外部无法读取。请将其移至文件全局作用域。`
        };
      }
      const allLeaves = [];
      for (const d of lineDecls) {
        if (d.isPointer) {
          allLeaves.push({ expr: d.name, cType: `${d.baseType} *`, ok: false, reason: '指针变量不能直接作为波形曲线' });
          continue;
        }
        expandWaveformLeaves(d.baseType, d.name, d.dims, ctx, 0, allLeaves);
      }
      return {
        ok: true,
        isAggregate: true,
        varName: lineDecls.map(d => d.name).join(', '),
        baseType: lineDecls[0].baseType,
        dims: [],
        isStatic: lineDecls.some(d => d.isStatic),
        leaves: allLeaves
      };
    }
  }

  // 3. 若选中的是形如 g_pid.kp 的结构体成员且结构体定义在未扫描到的外部库头文件中, 兜底按 (float)(sel) 安全采样
  if (!decl && /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)+$/.test(sel)) {
    return {
      ok: true,
      isAggregate: false,
      varName: sel,
      isStatic: false,
      item: {
        expr: sel,
        label: sel,
        cType: 'struct member',
        category: 'auto',
        needsCast: true,
        desc: '结构体成员 → 自动转为 float',
        readExpr: buildWaveformReadExpr(sel, true),
        ok: true
      }
    };
  }

  if (!decl) {
    return {
      ok: false,
      reason: '未在当前文件或引用头文件中找到该变量的定义。请将光标放在全局变量、static 模块变量、数组或结构体成员上右键。'
    };
  }

  // 4. 作用域与指针安全检查 (注意: const 只读变量对于波形观测是 100% 合法安全的!)
  if (decl.braceDepth > 0) {
    if (decl.isStatic) {
      return {
        ok: false,
        varName: decl.name,
        lineIndex: decl.lineIndex,
        reason: `变量 "${decl.name}" 是定义在函数内部的块级 static 变量，函数外部无法按名称访问。请将其声明移到函数外的文件顶部（保留 static 即可），即可右键加入波形！`
      };
    }
    return {
      ok: false,
      varName: decl.name,
      lineIndex: decl.lineIndex,
      reason: `变量 "${decl.name}" 是函数内的栈局部变量，函数返回后即销毁。请将其移至全局/文件作用域（如 USER CODE BEGIN PV），或在函数内直接调用 RTT_SEND_JUSTFLOAT(${decl.name})。`
    };
  }

  if (decl.isPointer) {
    return {
      ok: false,
      varName: decl.name,
      lineIndex: decl.lineIndex,
      reason: `"${decl.name}" 是指针变量 (${decl.baseType} *)，其本身存放内存地址而非物理量。请直接右键被指向的变量，或选中如 ${decl.name}->member 的具体成员表达式。`
    };
  }

  // 5. 判断是标量还是复合变量 (数组 / struct / union)
  const cleanType = decl.baseType.replace(/^(struct|union)\s+/, '');
  const resolvedBase = resolveTypedefChain(decl.baseType, ctx.typedefs);
  const resolvedClean = resolvedBase.replace(/^(struct|union)\s+/, '');
  const isStructType = ctx.structs.has(decl.baseType) || ctx.structs.has(cleanType) ||
    ctx.structs.has(resolvedBase) || ctx.structs.has(resolvedClean);

  if (decl.dims.length === 0 && !isStructType) {
    // 若结构体定义在外部未扫描头文件中, 且用户明确选中了 g_pid.kp 成员
    if (sel && sel.startsWith(decl.name + '.') && /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)+$/.test(sel)) {
      return {
        ok: true,
        isAggregate: false,
        varName: sel,
        isStatic: decl.isStatic,
        item: {
          expr: sel,
          label: sel,
          cType: `${decl.baseType} member`,
          category: 'auto',
          needsCast: true,
          desc: `${decl.baseType} 成员 → 自动转为 float`,
          readExpr: buildWaveformReadExpr(sel, true),
          ok: true
        }
      };
    }

    const wi = classifyWaveformCType(decl.baseType, ctx.enums, ctx.typedefs);
    if (!wi.ok) {
      return {
        ok: false,
        varName: decl.name,
        lineIndex: decl.lineIndex,
        cType: decl.baseType,
        reason: `无法将 "${decl.name}" (${decl.baseType}) 加入波形: ${wi.reason}（若它是自定义结构体，请确认对应的 .h 头文件已被 #include，或直接选中具体成员如 ${decl.name}.xxx）`
      };
    }
    return {
      ok: true,
      isAggregate: false,
      varName: decl.name,
      isStatic: decl.isStatic,
      lineIndex: decl.lineIndex,
      item: {
        expr: decl.name,
        label: decl.name,
        cType: wi.cType,
        category: wi.category,
        needsCast: wi.needsCast,
        desc: wi.desc,
        readExpr: buildWaveformReadExpr(decl.name, wi.needsCast),
        ok: true
      }
    };
  }

  // 6. 展开数组 / 结构体叶子
  let leaves = expandWaveformLeaves(decl.baseType, decl.name, decl.dims, ctx);
  if (sel && sel !== decl.name && /^[A-Za-z_]\w*(\[\d+\]|\.[A-Za-z_]\w*)+$/.test(sel)) {
    const narrowed = leaves.filter(l => l.expr === sel || l.expr.startsWith(sel + '[') || l.expr.startsWith(sel + '.'));
    if (narrowed.length === 1 && narrowed[0].ok && narrowed[0].expr === sel) {
      return {
        ok: true,
        isAggregate: false,
        varName: sel,
        isStatic: decl.isStatic,
        lineIndex: decl.lineIndex,
        item: narrowed[0]
      };
    }
    if (narrowed.length > 0) {
      leaves = narrowed;
    }
  }

  return {
    ok: true,
    isAggregate: true,
    varName: decl.name,
    baseType: decl.baseType,
    dims: decl.dims,
    isStatic: decl.isStatic,
    isVolatile: decl.isVolatile,
    lineIndex: decl.lineIndex,
    leaves,
    truncated: leaves.length >= MAX_AGGREGATE_LEAVES
  };
}

/** 在工程目录中查找全局变量/静态变量的真实 .c 定义文件 (排除 extern 声明，避免把函数写入 .h 头文件) */
function findDefiningSourceFile(wsDir, varName, hintPath = null) {
  if (!wsDir || !fs.existsSync(wsDir) || !varName) return null;
  const skip = new Set(['build', 'Drivers', 'Middlewares', 'node_modules', '.git', '.vscode', '.agents', 'cmake', 'rtt_core', 'mcu_firmware_template']);
  const hintStem = hintPath ? path.basename(hintPath, path.extname(hintPath)).toLowerCase() : '';
  const candidates = [];

  (function walk(dir, depth) {
    if (depth > 5) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!skip.has(e.name) && !e.name.startsWith('_backup')) walk(full, depth + 1);
      } else if (/\.(?:c|cpp|cc|cxx)$/i.test(e.name)) {
        try {
          const raw = fs.readFileSync(full, 'utf8');
          if (!raw.includes(varName)) continue;
          const decl = findVariableDeclaration(raw, varName);
          if (decl && !decl.isExtern && decl.braceDepth === 0) {
            const stem = path.basename(full, path.extname(full)).toLowerCase();
            candidates.push({
              file: full,
              sameStem: Boolean(hintStem && stem === hintStem),
              isStatic: Boolean(decl.isStatic)
            });
          }
        } catch (_) {}
      }
    }
  })(wsDir, 0);

  if (candidates.length === 0) return null;
  candidates.sort((a, b) =>
    (b.sameStem ? 1 : 0) - (a.sameStem ? 1 : 0) ||
    (a.isStatic ? 1 : 0) - (b.isStatic ? 1 : 0) ||
    a.file.localeCompare(b.file)
  );
  return candidates[0].file;
}

/** 由文件名生成跨文件波形填充函数名: 唯一时保持 RTT_WaveFill_<Base>；若存在跨目录同名文件则自动带目录前缀防冲突 */
function waveFillFunctionNameForFile(filePath, allRelFiles = null) {
  const norm = String(filePath || 'module').replace(/\\/g, '/');
  const fileName = norm.split('/').pop();
  const base = fileName.replace(/\.[^.]+$/, '');
  const noExt = norm.replace(/\.[^.]+$/, '');
  let hasCollision = false;
  if (Array.isArray(allRelFiles)) {
    for (const other of allRelFiles) {
      const on = String(other || '').replace(/\\/g, '/');
      if (on && on !== norm && on.split('/').pop().replace(/\.[^.]+$/, '').toLowerCase() === base.toLowerCase()) {
        hasCollision = true;
        break;
      }
    }
  }
  const rawName = hasCollision ? noExt : base;
  return `RTT_WaveFill_${rawName.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

/** 从 main.c 读取已配置的自动波形通道元数据 (@RTT_WAVE_CONFIG JSON) */
function readWaveformConfig(mainSrc) {
  const def = { hz: 1000, mode: 'poll', isrDiv: 10, channels: [] };
  if (!mainSrc) return def;
  const m = String(mainSrc).match(/\/\*\s*@RTT_WAVE_CONFIG:\s*(\{[^\r\n]*?\})\s*\*\//);
  if (!m) return def;
  try {
    const parsed = JSON.parse(m[1]);
    return {
      hz: Number(parsed.hz) > 0 ? Number(parsed.hz) : 1000,
      mode: parsed.mode === 'isr' ? 'isr' : 'poll',
      isrDiv: Math.max(1, Number(parsed.isrDiv) | 0 || 10),
      channels: Array.isArray(parsed.channels) ? parsed.channels : []
    };
  } catch (_) {
    return def;
  }
}

function extractManualJustFloatNamesFromSource(txt) {
  const clean = stripCommentsAndStrings(txt);
  const jf = clean.match(/\bRTT_SEND_JUSTFLOAT\s*\(([^;]+?)\)\s*;/);
  if (!jf) return [];
  return splitTopLevel(jf[1], ',').map(s => {
    let e = s.trim().replace(/^\(\s*(?:float|float32_t)\s*\)\s*/, '').trim();
    while (e.startsWith('(') && e.endsWith(')')) {
      let depth = 0, ok = true;
      for (let i = 0; i < e.length - 1; i++) {
        if (e[i] === '(') depth++;
        else if (e[i] === ')' && --depth === 0) { ok = false; break; }
      }
      if (!ok) break;
      e = e.slice(1, -1).trim();
    }
    const nullGuard = e.match(/^.+?\?\s*(?:\(\s*(?:float|float32_t)\s*\)\s*)?\(?([^():?]+)\)?\s*:\s*0\.0f$/);
    if (nullGuard) e = nullGuard[1].trim();
    return e;
  }).filter(Boolean);
}

/** 扫描工程当前的 Ch1 波形通道名称列表 (优先读取 @RTT_WAVE_CONFIG, 否则回退解析手写 RTT_SEND_JUSTFLOAT 参数名) */
function scanWaveformChannels(wsDir, mainFileHint = null) {
  if (!wsDir || !fs.existsSync(wsDir)) return [];
  let mainFile = mainFileHint;
  if (!mainFile) {
    for (const rel of [['Core', 'Src', 'main.c'], ['Src', 'main.c'], ['User', 'main.c'], ['main.c']]) {
      const p = path.join(wsDir, ...rel);
      if (fs.existsSync(p)) { mainFile = p; break; }
    }
  }
  if (mainFile && fs.existsSync(mainFile)) {
    try {
      const txt = fs.readFileSync(mainFile, 'utf8');
      const cfg = readWaveformConfig(txt);
      if (cfg.channels.length > 0) {
        return cfg.channels.map((c, i) => String(c.label || c.expr || `CH${i}`));
      }
      const inMain = extractManualJustFloatNamesFromSource(txt);
      if (inMain.length > 0) return inMain;
    } catch (_) {}
  }
  // main.c 无波形配置时，继续查找其他 .c 文件 (如定时器/HRTIM 中断回调) 中的手写 RTT_SEND_JUSTFLOAT
  const hits = scanManualJustFloatCalls(wsDir).filter(h => h.macro === 'RTT_SEND_JUSTFLOAT');
  for (const h of hits) {
    try {
      const names = extractManualJustFloatNamesFromSource(fs.readFileSync(h.file, 'utf8'));
      if (names.length > 0) return names;
    } catch (_) {}
  }
  return [];
}

/** 扫描工程内是否存在用户手写的 RTT_SEND_JUSTFLOAT / RTT_Send_JustFloat* 调用 (排除 rtt_core 与插件自动生成的块) */
function scanManualJustFloatCalls(wsDir) {
  if (!wsDir || !fs.existsSync(wsDir)) return [];
  const skip = new Set(['build', 'Drivers', 'Middlewares', 'node_modules', '.git', '.vscode', '.agents', 'cmake', 'rtt_core', 'mcu_firmware_template']);
  const hits = [];
  const callRe = /\b(RTT_SEND_JUSTFLOAT|RTT_Send_JustFloat(?:_\d+Ch)?)\s*\(/g;
  (function walk(dir, depth) {
    if (depth > 4) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!skip.has(e.name) && !e.name.startsWith('_backup')) walk(full, depth + 1);
      } else if (/\.(?:c|cpp|cc|cxx)$/i.test(e.name)) {
        try {
          let raw = fs.readFileSync(full, 'utf8');
          // 排除插件自动生成的 RTT_Waveform_Auto 区域
          raw = raw.replace(/\/\*\s*----\s*RTT_Waveform_Auto:[\s\S]*?----\s*END RTT_Waveform_Auto\s*----\s*\*\//g, (m) => m.replace(/[^\n]/g, ' '));
          const clean = stripCommentsAndStrings(raw);
          let m;
          callRe.lastIndex = 0;
          while ((m = callRe.exec(clean)) !== null) {
            const lineNum = clean.slice(0, m.index).split('\n').length;
            hits.push({ file: full, line: lineNum, macro: m[1] });
          }
        } catch (_) {}
      }
    }
  })(wsDir, 0);
  return hits;
}

/** 将新表达式直接追加到同文件手写的 RTT_SEND_JUSTFLOAT(a, b) 调用末尾 */
function appendExprsToManualJustFloat(src, readExprs) {
  const re = /(\bRTT_SEND_JUSTFLOAT\s*\()([^;]+?)(\)\s*;)/;
  const m = src.match(re);
  if (!m) return { content: src, changed: false, totalChannels: 0 };
  const existing = splitTopLevel(m[2], ',').map(s => s.trim()).filter(Boolean);
  const existingSet = new Set(existing);
  for (const ex of readExprs) {
    if (!existingSet.has(ex)) {
      existing.push(ex);
      existingSet.add(ex);
    }
  }
  if (existing.length > MAX_WAVEFORM_CHANNELS) {
    return { content: src, changed: false, totalChannels: existing.length, exceeded: true };
  }
  const updated = src.replace(re, () => `${m[1]}${existing.join(', ')}${m[3]}`);
  return { content: updated, changed: updated !== src, totalChannels: existing.length };
}

/** 注释掉文件中的手写 RTT_SEND_JUSTFLOAT / RTT_Send_JustFloat* 调用，避免与自动托管通道帧长冲突 */
function commentOutManualJustFloat(src) {
  let withoutAuto = src;
  const autoBlocks = [];
  withoutAuto = withoutAuto.replace(/\/\*\s*----\s*RTT_Waveform_Auto:[\s\S]*?----\s*END RTT_Waveform_Auto\s*----\s*\*\//g, (m) => {
    const tok = `__RTT_AUTO_BLOCK_${autoBlocks.length}__`;
    autoBlocks.push({ tok, text: m });
    return tok;
  });
  let out = withoutAuto.replace(
    /^([ \t]*)((?:RTT_SEND_JUSTFLOAT|RTT_Send_JustFloat(?:_\d+Ch)?)\s*\([\s\S]*?\)\s*;)/gm,
    '$1/* [已改由 RTT 插件自动托管波形] $2 */'
  );
  for (const b of autoBlocks) {
    out = out.replace(b.tok, () => b.text);
  }
  return { content: out, changed: out !== src };
}

/**
 * 在非 main.c 的源文件 (.c / .cpp) 末尾创建/更新/移除 void RTT_WaveFill_<File>(float *dst)
 * items 为空数组时自动彻底清理该函数块，不留死代码。isCpp=true 时自动添加 extern "C" 导出。
 */
function upsertFileWaveformFill(src, fnName, items, isCpp = false) {
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const exactBlockRe = new RegExp(
    `\\/\\*\\s*----\\s*${fnName}:[\\s\\S]*?----\\s*END ${fnName}\\s*----\\s*\\*\\/`
  );
  const anyWaveFillBlockRe = /\/\*\s*----\s*(RTT_WaveFill_\w+):[\s\S]*?----\s*END \1\s*----\s*\*\//;
  const removeBlockRe = new RegExp(
    `(?:\\r?\\n)*\\/\\*\\s*----\\s*${fnName}:[\\s\\S]*?----\\s*END ${fnName}\\s*----\\s*\\*\\/(?:\\r?\\n)*`
  );
  const removeAnyWaveFillBlockRe = /(?:\r?\n)*\/\*\s*----\s*(RTT_WaveFill_\w+):[\s\S]*?----\s*END \1\s*----\s*\*\/(?:\r?\n)*/g;
  const legacyFnRe = new RegExp(`void\\s+${fnName}\\s*\\(\\s*float\\s*\\*\\s*\\w+\\s*\\)\\s*\\{[\\s\\S]*?\\r?\\n\\}`);

  if (!items || items.length === 0) {
    let cleaned = src.replace(removeBlockRe, eol);
    cleaned = cleaned.replace(removeAnyWaveFillBlockRe, eol);
    cleaned = cleaned.replace(legacyFnRe, '');
    return { content: cleaned, changed: cleaned !== src, fnName };
  }

  const lines = items.map((it, idx) => {
    const rExpr = it.readExpr || buildWaveformReadExpr(it.expr, it.needsCast !== false && it.cType !== 'float');
    return `  dst[${idx}] = ${rExpr}; /* ${it.expr} (${it.cType || 'float'}) */`;
  });

  const blockLines = [
    `/* ---- ${fnName}: auto-generated by STM32 RTT Tuner (右键变量 -> 加入波形查看) ---- */`
  ];
  if (isCpp) {
    blockLines.push(`#ifdef __cplusplus`, `extern "C" {`, `#endif`);
  }
  blockLines.push(
    `void ${fnName}(float *dst);`,
    `void ${fnName}(float *dst)`,
    `{`,
    ...lines,
    `}`
  );
  if (isCpp) {
    blockLines.push(`#ifdef __cplusplus`, `}`, `#endif`);
  }
  blockLines.push(`/* ---- END ${fnName} ---- */`);
  const blockText = blockLines.join(eol);

  let out = src;
  if (exactBlockRe.test(out)) {
    out = out.replace(exactBlockRe, () => blockText);
  } else if (anyWaveFillBlockRe.test(out)) {
    out = out.replace(anyWaveFillBlockRe, () => blockText);
  } else if (legacyFnRe.test(out)) {
    out = out.replace(legacyFnRe, () => blockText);
  } else {
    const anchor = findTopLevelUserCodeEnd(out);
    if (anchor) {
      out = out.slice(0, anchor.index) + `${blockText}${eol}` + out.slice(anchor.index);
    } else {
      out = out.replace(/\s*$/, '') + `${eol}${eol}${blockText}${eol}`;
    }
  }
  return { content: out, changed: out !== src, fnName };
}

/**
 * 在 main.c 中幂等生成/更新/清理自动波形采样代码:
 *   1. 确保 #include "rtt_waveform.h" 与 RTT_Waveform_Init_Default() 已就位
 *   2. 在 PFP 区维护 extern void RTT_WaveFill_<Module>(float *dst); 与 AutoStep / AutoPoll 原型
 *   3. 在 while(1) 内维护 RTT_Waveform_AutoPoll(); (mode === 'poll' 时)
 *   4. 在顶层 USER CODE BEGIN 4 (或文件末尾) 生成 @RTT_WAVE_CONFIG + RTT_Waveform_AutoStep + RTT_Waveform_AutoPoll
 *   当 config.channels 为空时，自动移除全部生成代码，还原干净源码。
 */
function upsertMainWaveformCode(mainSrc, config, mainRelFile = 'Core/Src/main.c', options = {}) {
  const eol = mainSrc.includes('\r\n') ? '\r\n' : '\n';
  const normRel = (p) => String(p || '').replace(/\\/g, '/');
  const mainRel = normRel(mainRelFile);
  const channels = Array.isArray(config && config.channels) ? config.channels.slice(0, MAX_WAVEFORM_CHANNELS) : [];
  const hz = Math.max(1, Math.min(1000, Number(config && config.hz) || 1000));
  const mode = (config && config.mode === 'isr') ? 'isr' : 'poll';
  const isrDiv = Math.max(1, Number(config && config.isrDiv) | 0 || 10);
  const isFreeRTOS = options.isFreeRTOS !== undefined
    ? Boolean(options.isFreeRTOS)
    : /\b(?:osKernelStart|vTaskStartScheduler)\s*\(/.test(stripCommentsAndStrings(mainSrc));

  const exactAutoBlockRe = /\/\*\s*----\s*RTT_Waveform_Auto:[\s\S]*?----\s*END RTT_Waveform_Auto\s*----\s*\*\//;
  const removeAutoBlockRe = /(?:\r?\n)*\/\*\s*----\s*RTT_Waveform_Auto:[\s\S]*?----\s*END RTT_Waveform_Auto\s*----\s*\*\/(?:\r?\n)*/;
  const protoLineRe = /^[ \t]*(?:extern\s+)?void\s+(?:RTT_WaveFill_\w+\s*\(\s*float\s*\*\s*\w*\s*\)|RTT_Waveform_Auto(?:Step|Poll)\s*\(\s*void\s*\))\s*;[ \t]*\r?\n?/gm;
  const pollCallRe = /^[ \t]*RTT_Waveform_AutoPoll\s*\(\s*\)\s*;[ \t]*\r?\n?/gm;

  // 若通道已全部清空 -> 移除所有自动生成的原型、轮询调用与函数块
  if (channels.length === 0) {
    let cleaned = mainSrc
      .replace(removeAutoBlockRe, eol)
      .replace(protoLineRe, '')
      .replace(pollCallRe, '');
    return { content: cleaned, changed: cleaned !== mainSrc, isFreeRTOS };
  }

  // 1. 确保头文件与 RTT_Param_Init / RTT_Waveform_Init_Default / RTT_Param_Poll 存在
  let out = injectMainCBoilerplate(mainSrc, { isFreeRTOS }).content;

  // 先清除旧的原型行与轮询行，再按最新通道表干净重建 (避免删除某个模块文件后残留旧 extern RTT_WaveFill_xxx)
  out = out.replace(protoLineRe, '').replace(pollCallRe, '');

  // 2. 按文件分组统计外部模块填充函数
  const extFilesAll = [...new Set(channels.map(ch => normRel(ch.file || mainRel)).filter(f => f && f !== mainRel))];
  const extFilesOrder = [];
  const extFileMap = new Map(); // relFile -> { fnName, indices: [], items: [] }
  channels.forEach((ch, idx) => {
    const f = normRel(ch.file || mainRel);
    if (f !== mainRel) {
      if (!extFileMap.has(f)) {
        const fnName = waveFillFunctionNameForFile(f, extFilesAll);
        extFileMap.set(f, { fnName, indices: [], items: [] });
        extFilesOrder.push(f);
      }
      const g = extFileMap.get(f);
      g.indices.push(idx);
      g.items.push(ch);
    }
  });

  // 3. 注入原型声明 (USER CODE END PFP 或 main() 之前)
  const protos = [
    ...extFilesOrder.map(f => `extern void ${extFileMap.get(f).fnName}(float *dst);`),
    'void RTT_Waveform_AutoStep(void);',
    'void RTT_Waveform_AutoPoll(void);'
  ].join(eol);

  if (out.includes('/* USER CODE END PFP */')) {
    out = out.replace('/* USER CODE END PFP */', () => `${protos}${eol}/* USER CODE END PFP */`);
  } else {
    const mainFn = out.match(/^(\s*(?:int|void)\s+main\s*\()/m);
    out = mainFn ? out.replace(mainFn[1], () => `${protos}${eol}${eol}${mainFn[1]}`) : `${protos}${eol}${out}`;
  }

  // 4. 裸机模式在 while(1) 中注入 RTT_Waveform_AutoPoll(); FreeRTOS 模式跳过调度器后不可达的 while(1)，交由 freertos.c 任务调用
  if (mode === 'poll' && !isFreeRTOS) {
    if (/^[ \t]*RTT_Param_Poll\s*\(\s*\)\s*;/m.test(out)) {
      out = out.replace(/^([ \t]*)(RTT_Param_Poll\s*\(\s*\)\s*;)/m, `$1$2${eol}$1RTT_Waveform_AutoPoll();`);
    } else if (out.includes('/* USER CODE BEGIN 3 */')) {
      out = out.replace('/* USER CODE BEGIN 3 */', `/* USER CODE BEGIN 3 */${eol}    RTT_Waveform_AutoPoll();`);
    } else {
      const whileOpen = out.match(/((?:while\s*\(\s*1\s*\)|for\s*\(\s*;\s*;\s*\))\s*\{)/);
      if (whileOpen) {
        out = out.replace(whileOpen[1], `${whileOpen[1]}${eol}    RTT_Waveform_AutoPoll();`);
      }
    }
  }

  // 5. 组装 RTT_Waveform_AutoStep 函数体
  const stepLines = [`  float _jf[${channels.length}];`];
  for (const f of extFilesOrder) {
    const g = extFileMap.get(f);
    const isContiguous = g.indices.every((v, k) => v === g.indices[0] + k);
    if (isContiguous) {
      stepLines.push(`  ${g.fnName}(&_jf[${g.indices[0]}]);`);
    } else {
      const tmp = `_tmp_${g.fnName}`;
      stepLines.push(`  float ${tmp}[${g.indices.length}];`);
      stepLines.push(`  ${g.fnName}(${tmp});`);
      g.indices.forEach((jfIdx, k) => {
        stepLines.push(`  _jf[${jfIdx}] = ${tmp}[${k}];`);
      });
    }
  }
  channels.forEach((ch, idx) => {
    const f = normRel(ch.file || mainRel);
    if (f === mainRel) {
      const rExpr = ch.readExpr || buildWaveformReadExpr(ch.expr, ch.needsCast !== false && ch.cType !== 'float');
      stepLines.push(`  _jf[${idx}] = ${rExpr}; /* CH${idx}: ${ch.expr} (${ch.cType || 'float'}) */`);
    }
  });
  stepLines.push(`  RTT_Send_JustFloat(RTT_WAVEFORM_DEFAULT_CHANNEL, _jf, ${channels.length}u);`);

  // 6. 组装 RTT_Waveform_AutoPoll 函数体 (自动识别工程是否含 STM32 HAL_GetTick)
  const usesHal = /\b(?:HAL_Init|HAL_Delay|HAL_GetTick)\s*\(/.test(out) || /#\s*include\s+["<](?:main\.h|stm32[a-z0-9_]*hal\.h)[">]/i.test(out);
  const periodMs = Math.max(1, Math.round(1000 / hz));
  let pollBodyLines;
  if (mode === 'isr') {
    pollBodyLines = [
      `  /* 当前配置为中断同步模式: 请在控制/采样中断内调用 RTT_Waveform_AutoPoll() (内置 1/${isrDiv} 分频；若需每拍无分频直发可调 RTT_Waveform_AutoStep()) */`,
      `  static uint32_t s_rtt_isr_div = 0u;`,
      `  if (++s_rtt_isr_div >= ${isrDiv}u)`,
      `  {`,
      `    s_rtt_isr_div = 0u;`,
      `    RTT_Waveform_AutoStep();`,
      `  }`
    ];
  } else if (usesHal) {
    pollBodyLines = [
      `  static uint32_t s_rtt_wave_ms = 0u;`,
      `  uint32_t now = HAL_GetTick();`,
      `  if ((uint32_t)(now - s_rtt_wave_ms) >= ${periodMs}u)`,
      `  {`,
      `    s_rtt_wave_ms = now;`,
      `    RTT_Waveform_AutoStep();`,
      `  }`
    ];
  } else {
    const loopDiv = Math.max(1, Math.round(100000 / hz));
    pollBodyLines = [
      `  static uint32_t s_rtt_wave_div = 0u;`,
      `  if (++s_rtt_wave_div >= ${loopDiv}u)`,
      `  {`,
      `    s_rtt_wave_div = 0u;`,
      `    RTT_Waveform_AutoStep();`,
      `  }`
    ];
  }

  const cleanMeta = {
    hz,
    mode,
    ...(mode === 'isr' ? { isrDiv } : {}),
    channels: channels.map(c => ({
      expr: c.expr,
      label: c.label || c.expr,
      cType: c.cType || 'float',
      needsCast: Boolean(c.needsCast !== undefined ? c.needsCast : (c.cType !== 'float' && c.cType !== 'float32_t')),
      ...(c.readExpr && c.readExpr !== buildWaveformReadExpr(c.expr, c.cType !== 'float' && c.cType !== 'float32_t') ? { readExpr: c.readExpr } : {}),
      file: normRel(c.file || mainRel)
    }))
  };

  const autoBlock = [
    `/* ---- RTT_Waveform_Auto: auto-generated by STM32 RTT Tuner (右键变量 -> 加入波形查看) ---- */`,
    `/* @RTT_WAVE_CONFIG: ${JSON.stringify(cleanMeta)} */`,
    `void RTT_Waveform_AutoStep(void)`,
    `{`,
    ...stepLines,
    `}`,
    ``,
    `void RTT_Waveform_AutoPoll(void)`,
    `{`,
    ...pollBodyLines,
    `}`,
    `/* ---- END RTT_Waveform_Auto ---- */`
  ].join(eol);

  if (exactAutoBlockRe.test(out)) {
    out = out.replace(exactAutoBlockRe, () => autoBlock);
  } else {
    const anchor = findTopLevelUserCodeEnd(out);
    if (anchor) {
      out = out.slice(0, anchor.index) + `${autoBlock}${eol}` + out.slice(anchor.index);
    } else {
      out = out.replace(/\s*$/, '') + `${eol}${eol}${autoBlock}${eol}`;
    }
  }

  return { content: out, changed: out !== mainSrc };
}

module.exports = {
  stripCommentsAndStrings,
  getBraceDepthAtLine,
  suggestRange,
  classifyCType,
  parseVariableAtCursor,
  formatRegisterLine,
  detectCallbacksInFile,
  injectMainCBoilerplate,
  injectExternDeclaration,
  ensureVolatileOnLine,
  insertRegisterMacro,
  inspectWorkspace,
  addFileOrDirToCmake,
  decorateMemorySection,
  ensureH7LinkerSections,
  // v1.3: 数组 / 结构体展开
  collectDefines,
  resolveDim,
  parseStructTypes,
  findVariableDeclaration,
  expandAggregateLeaves,
  parseAggregateAtCursor,
  registerFunctionNameForFile,
  upsertFileRegisterFunction,
  ensureMainCallsRegisterFunction,
  // v1.4: 自动识别变量类型并加入波形查看
  MAX_WAVEFORM_CHANNELS,
  parseEnumTypes,
  parseTypedefAliases,
  findDefiningSourceFile,
  classifyWaveformCType,
  buildWaveformReadExpr,
  expandWaveformLeaves,
  parseWaveformTargetAtCursor,
  waveFillFunctionNameForFile,
  readWaveformConfig,
  scanWaveformChannels,
  scanManualJustFloatCalls,
  appendExprsToManualJustFloat,
  commentOutManualJustFloat,
  upsertFileWaveformFill,
  upsertMainWaveformCode,
  // v1.5: FreeRTOS 与 C/C++ 混合工程支持
  isCppSourceFile,
  locateFreeRTOSFile,
  detectFreeRTOS,
  injectFreeRTOSPolling,
  findTopLevelUserCodeEnd
};
