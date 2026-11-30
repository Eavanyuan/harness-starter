#!/usr/bin/env node
/**
 * PreToolUse(Write | Edit | MultiEdit | NotebookEdit) 门禁 —— fail-closed。
 *
 * 为什么需要它：agent.md 里的 `writes` 是说明，不是约束。
 * 只要工具集里有 Write，它就能写仓库里的任何路径，文档里写「只写 docs/」并不拦得住。
 * 把「能写哪」变成机制，只有两条路：裁剪工具集（粗粒度），或拦路径（本文件）。
 *
 * 三类判据，都基于路径而非 agent 身份：
 *   generated → 手改必然被下一次 build 覆盖，直接拒
 *   protected → 考卷区（门禁代码、判定器脚本、配置、模板、agent 定义），改它要走人工放行
 *   sensitive → 凭据类文件，一律拒
 *
 * 为什么不做「这个 agent 只能写自己 writes 声明的路径」：
 *   CLI 的 PreToolUse 载荷里没有 agent 名，判不出是谁在写。硬要模拟就得靠 state 自报身份，
 *   而身份本身就是被约束对象的自述——那只是把「自觉」换了个位置。
 *
 * 放行受保护区：hooks/write-allowlist.txt
 *   格式：<路径 glob> | <原因> | <YYYY-MM-DD>
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readStdinJson } from './lib/verify.mjs';
import { WRITE_TOOLS, writeTarget } from './lib/write_tools.mjs';
import { recordDeny } from './lib/ledger.mjs';
import { firstHit } from './lib/glob.mjs';
import { classifyPath, loadGuards } from './lib/path_guards.mjs';
// 放行条语义的唯一实现：CI 侧的 scripts/check-allowlist.mjs 读同一份。
// 各写一份的后果不是重复，是 hook 放行而 CI 判红（或反过来），两边各自看都说得通。
import { parseAllowlist, coveringEntry } from './lib/write_scope.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function emit(decision, reason) {
  console.log(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: decision,
        permissionDecisionReason: reason,
      },
    })
  );
  if (decision === 'deny') {
    console.error(reason);
    process.exit(2);
  }
}

function deny(reason, suggestion, subject) {
  recordDeny('guard_write', 'deny', `${reason}｜${suggestion || ''}`, { target: subject });
  emit('deny', `[guard_write] 已拦截：${reason}${suggestion ? `\n做法：${suggestion}` : ''}`);
}

function loadConfig() {
  try {
    return JSON.parse(readFileSync(join(ROOT, 'harness.config.json'), 'utf8'));
  } catch {
    deny('harness.config.json 无法读取，写入白名单缺失', '修复配置后重试，不要直接放行', 'harness.config.json');
  }
}

/** `**` 与 `*` 的区别在 lib/glob.mjs 里统一维护——门禁与 CI 不能各有一份 glob。 */

/** 放行条路径：允许指向副本（HARNESS_ALLOWLIST）。
 *
 * 为什么需要出口：本文件是**可写状态**，不是只读配置。测试要验证"默认拒绝"就必须
 * 清空它——串行时 test/writes 靠 `cp -p` 备份 + trap 还原硬扛，代价是两个：
 *   1) 还原时 mtime 跳到"刚刚"，把声明了 hooks/write-allowlist.txt 的 verify 证据
 *      判成过期（实测 DOCGATE-V1 反复变"过时"）；
 *   2) 并行下"临时清空真文件"的窗口会被其它段看见，正确性依赖"碰巧只有一个写者"。
 * 指向副本后这两条同时消失：真文件既不被改内容，也不被改时间戳。
 */
function allowlistPath() {
  return process.env.HARNESS_ALLOWLIST || join(ROOT, 'hooks/write-allowlist.txt');
}

function activeAllowlist() {
  const p = allowlistPath();
  if (!existsSync(p)) return [];
  return parseAllowlist(readFileSync(p, 'utf8'));
}

const payload = readStdinJson();
if (payload === null) deny('hook 输入无法解析，按 fail-closed 处理', null, '(stdin payload)');

const tool = payload.tool_name || '';
if (!WRITE_TOOLS.has(tool)) process.exit(0);

const input = payload.tool_input || {};
const target = writeTarget(input);
if (!target) process.exit(0);

const abs = isAbsolute(target) ? target : resolve(ROOT, target);
const rel = relative(ROOT, abs).split('\\').join('/');

if (rel.startsWith('..') || isAbsolute(rel)) {
  deny(`写入仓库外路径：${target}`, '只改本仓库内的文件；仓库外操作属于环境变更，交给人做', target);
}

const guards = loadGuards(loadConfig());

// 示例文件必须先判：否则 deny 提示"改写 .env.example"，而它自己又被 sensitive 拦住，
// 门禁就把自己给出的唯一出路堵死了（这是上一版真实存在的死循环）。
const cls = classifyPath(rel, guards);
if (cls.sensitive) {
  const example = (guards.sensitiveExempt || [])[0] || '.env.example';
  deny(
    `写入凭据类文件 ${rel}`,
    `凭据不进仓库。确需示例，写 ${example.replace('**/', '')}（只放字段名与假值，不放真实凭据）`,
    rel
  );
}

const generated = cls.generated;
if (generated) {
  deny(
    `${rel} 是生成物（命中 ${generated}），手工修改会在下一次 build 被覆盖`,
    '改 agents/*.agent.md 或 harness.config.json，然后跑 npm run build:agents',
    rel
  );
}

const protectRule = cls.protect;
if (protectRule) {
  const today = new Date().toISOString().slice(0, 10);
  const entries = activeAllowlist();
  const entry = coveringEntry(rel, entries, today);
  if (!entry) {
    // 有一张纸条但已失效，是最常见的"我明明加了啊"。不说清原因，人只会照抄一行再撞一次。
    const stale = entries.find((e) => firstHit([e.glob], rel));
    const why = !stale
      ? ''
      : stale.valid
        ? `（第 ${stale.line} 行已于 ${stale.until} 到期；续期不算新授权，到期前要判定还需不需要改）`
        : `（第 ${stale.line} 行无效：${stale.reason}）`;
    deny(
      `${rel} 属于受保护区（命中 ${protectRule}）——门禁代码、判定器脚本、配置、模板与 agent 定义不允许在任务中被顺手改动${why}`,
      `若确实是本任务的一部分，由人往 hooks/write-allowlist.txt 加一行：\n    ${rel} | <为什么必须改> | <YYYY-MM-DD>\n然后说明改动并补测试，再继续`,
      rel
    );
  }
  console.error(`[guard_write] 受保护区已放行（allowlist）：${rel}`);
}

process.exit(0);
