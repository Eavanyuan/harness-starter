#!/usr/bin/env node
/**
 * PreToolUse(Write | Edit | MultiEdit) 结构哨兵 —— 只管一件事：
 * **这一笔写下去，结构化文件会不会被写坏。**
 *
 * 存在的理由（2026-11-29 复盘，R10）：
 *   Edit 的宽松匹配把一份 yml 里两行的缩进改掉了，从头到尾没有任何机关发现。
 *   guard_write 只判路径（能不能写），guard_state 只判 state.json，
 *   于是"写得动、但写坏了"这一类落在两者之间的缝里。
 *   复盘里这属于"关口防住了格式，没防住实际损失"。
 *
 * 边界说清楚（这是本文件最容易被误解的地方）：
 *   零依赖下**做不了 YAML 解析**。所以这里三件事，两件能判死，一件只告警：
 *     json-parse    JSON 严格解析           —— 能判死，坏 JSON 是确定的坏
 *     yaml-tab      YAML 用 tab 做缩进      —— 能判死，YAML 规范本身禁止
 *     indent-shift  只有缩进变、内容没变     —— 只告警，可能是有意对齐
 *   不做的：TOML/XML 语义、YAML 缩进层级合法性、键重复。
 *   半吊子解析器的误拦率高于它的价值——把工程节奏拖垮的门禁，最后一定被关掉。
 *   indent-shift 只对 Edit/MultiEdit 生效：它有 old_string 可比，判据是可证的，
 *   不是猜的。
 *
 * 判不出来就放行（与 guard_state 相反）：
 *   guard_state 判不出来要阻断，因为"没证据的完成态"本身就是事故形态。
 *   这里的 null 只表示"载荷推不出结果"（如 insert 类命令、old_string 没命中），
 *   那次写入本来也会失败或被工具自己拒绝。阻断它只会训练人去关 hook。
 *
 * 退出码：0 放行；2 阻断；其它视为 hook 自身故障（fail-closed，按阻断处理）。
 * 开关：harness.config.json → gates.syntaxGuard.enabled = false 可整体停用。
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readStdinJson } from './lib/verify.mjs';
import { WRITE_TOOLS, writeTarget, prospectiveContent } from './lib/write_tools.mjs';
import { recordDeny } from './lib/ledger.mjs';

const ROOT = process.env.HARNESS_ROOT
  ? resolve(process.env.HARNESS_ROOT)
  : resolve(dirname(fileURLToPath(import.meta.url)), '..');

const DEFAULTS = {
  enabled: true,
  blockOn: ['json-parse', 'yaml-tab'],
  warnOn: ['indent-shift'],
};

const YAML = /\.ya?ml$/i;
const TOML = /\.toml$/i;
const JSON_FILE = /\.json$/i;

function block(code, reason, suggestion, subject) {
  recordDeny('guard_syntax', 'block', `${code}｜${reason}｜${suggestion}`, { root: ROOT, target: subject });
  console.error(`[guard_syntax] BLOCK (${code})\n${reason}${suggestion ? `\n做法：${suggestion}` : ''}`);
  process.exit(2);
}

function warn(code, reason, subject) {
  // 告警不阻断，但必须留账：误拦率与真命中率都靠这里统计（ledger-report.mjs）。
  recordDeny('guard_syntax', 'warn', `${code}｜${reason}`, { root: ROOT, target: subject });
  console.error(`[guard_syntax] WARN (${code})\n${reason}`);
}

function loadGuardConfig() {
  try {
    const cfg = JSON.parse(readFileSync(`${ROOT}/harness.config.json`, 'utf8'));
    return { ...DEFAULTS, ...((cfg.gates && cfg.gates.syntaxGuard) || {}) };
  } catch {
    // 配置读不出来时用默认值：本 hook 不是凭据门禁，不该因配置缺失把全仓写死。
    return DEFAULTS;
  }
}

/** 取 diff 两侧（能比才比：Write 没有"另一侧"，indent-shift 对它无意义）。 */
function editPairs(tool, input) {
  const i = input || {};
  if (tool === 'Edit' || tool === 'str_replace_editor') {
    return [[String(i.old_string ?? i.old_str ?? ''), String(i.new_string ?? i.new_str ?? '')]];
  }
  if (tool === 'MultiEdit') {
    return (i.edits || []).map((e) => [String(e.old_string ?? ''), String(e.new_string ?? '')]);
  }
  return [];
}

/**
 * 只有缩进变了、去掉缩进后内容一模一样 —— 这正是"宽松匹配改到别处"的指纹。
 * 判据是等价的 trimmed 序列，不做行数猜测：行数变了就是真改动，交给评审。
 */
function isIndentOnly(oldStr, newStr) {
  if (!oldStr || oldStr === newStr) return false;
  const a = oldStr.split('\n').map((l) => l.trimEnd());
  const b = newStr.split('\n').map((l) => l.trimEnd());
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] === b[i]) continue;
    if (a[i].trim() !== b[i].trim()) return false;
    // 内容相同但缩进不同
  }
  return true;
}

const cfg = loadGuardConfig();
if (cfg.enabled === false) process.exit(0);

const payload = readStdinJson();
if (payload === null) block('input', 'hook 输入无法解析（stdin 不是合法 JSON）', '按 fail-closed 处理', '(stdin)');

const tool = payload.tool_name || '';
if (!WRITE_TOOLS.has(tool)) process.exit(0);

const input = payload.tool_input || {};
const target = writeTarget(input);
if (!target) process.exit(0);

const abs = isAbsolute(target) ? target : resolve(ROOT, target);
const rel = relative(ROOT, abs).split('\\').join('/');
if (rel.startsWith('..') || isAbsolute(rel)) process.exit(0); // 仓库外路径归 guard_write 判

const isYaml = YAML.test(rel);
const isJson = JSON_FILE.test(rel);
const isStructured = isYaml || isJson || TOML.test(rel);
if (!isStructured) process.exit(0);

const blockSet = new Set(cfg.blockOn || []);
const warnSet = new Set(cfg.warnOn || []);

// ---- indent-shift：不依赖文件内容，先判（载荷里就有，不需要读盘）----
// 只对结构化文件生效。给 Java 代码做"整体包进 if"的缩进重排是正常操作，
// 对它告警等于教人忽略告警；而 YAML/JSON 的缩进是语义，不是排版。
if (warnSet.has('indent-shift')) {
  for (const [oldStr, newStr] of editPairs(tool, input)) {
    if (isIndentOnly(oldStr, newStr)) {
      const firstLine = newStr.split('\n').find((l) => l.trim()) || '';
      warn(
        'indent-shift',
        `${rel}：这次替换只改了缩进，内容一字未变（${JSON.stringify(firstLine.trim().slice(0, 40))}）。\n` +
          '如果本来只想改内容，说明 old_string 匹到了错误的位置——检查是否改到了相邻块。',
        rel
      );
    }
  }
}

if (!isYaml && !isJson) process.exit(0); // TOML 只做 indent-shift，不做解析

const text = prospectiveContent(tool, input, abs, (p) => (existsSync(p) ? readFileSync(p, 'utf8') : null));
if (text === null) process.exit(0); // 推不出来 ≠ 写坏了

if (isJson && blockSet.has('json-parse')) {
  try {
    JSON.parse(text);
  } catch (err) {
    block(
      'json-parse',
      `${rel} 写完之后不是合法 JSON：${err.message}\n` +
        '坏 JSON 的下场不是"报错"，是接手的工具静默读到空配置。',
      '撤销这一笔，重新按当前文件内容构造改动（别用旧快照的 old_string）',
      rel
    );
  }
}

if (isYaml && blockSet.has('yaml-tab')) {
  const bad = text.split('\n').findIndex((line) => /^[ \t]*\t/.test(line));
  if (bad >= 0) {
    block(
      'yaml-tab',
      `${rel} 第 ${bad + 1} 行用 tab 做缩进——YAML 规范禁止，解析器会直接拒绝整份文件。\n` +
        `  该行：${JSON.stringify(text.split('\n')[bad].slice(0, 60))}`,
      '缩进统一用空格（同一文件内保持既有的缩进宽度）',
      rel
    );
  }
}

process.exit(0);
