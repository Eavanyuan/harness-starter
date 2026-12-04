#!/usr/bin/env node
/**
 * SessionStart 提醒 —— fail-open。
 *
 * 上下文压缩或换人接手后，最容易丢的不是代码，而是"现在推进到哪了"。
 * 输出内容按 modelTiers 的 scaffold 档分流（这是 scaffold 的真实行为，不只是展示）：
 *   full  → 档位行 + 进行中的任务与卡点清单 + 最新一份 handoff 前 25 行 + 接手提醒
 *   light → 档位行 + 一行豁免说明 + handoff 路径（不注入任务清单与内容，强模型自己找）
 * 两种档位都不豁免技能加载与 verify 证据链——那些是门禁，不是脚手架。
 *
 * 为什么必须真的分流：modelTiers 曾经长期没有代码读它，文档却在宣传"定义分层"。
 * 配置不生效比配置不存在更糟。现在 scaffold 既被读取、也改变输出，doctor 的
 * "配置键均有消费者"与这里的分支互为印证。
 */
import { readdirSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { REPO_ROOT, loadConfig, isAbandoned } from './lib/verify.mjs';
import { recordEvent } from './lib/ledger.mjs';

// HARNESS_ROOT 只给自测与 vendored 安装用，语义与 guard_state 一致。
const ROOT = process.env.HARNESS_ROOT ? resolve(process.env.HARNESS_ROOT) : REPO_ROOT;
const TASKS = join(ROOT, '.ai/tasks');

/** full 档注入的 handoff 行数上限。超过就只给前 N 行 + 原文路径： */
/** "读回全部"会把开场提示变成第二份任务文档，那和"不注入"一样难读。 */
const HANDOFF_MAX_LINES = 25;

/**
 * 任务目录下的 handoff.md（工作记忆，见 AGENTS.md「交接笔记」）。
 *
 * 它**不是**状态源：进度与判据只认 state.json。handoff 是模型自己写的压缩笔记——
 * 上下文将满时，最贵的不是"还剩几项"，而是"已经确认了什么、下一步从哪接"。
 * 这份东西的写入方是模型（Write 工具），读取方是这里（接手开场只读前 25 行）。
 */
function handoffOf(name) {
  const file = join(TASKS, name, 'handoff.md');
  if (!existsSync(file)) return null;
  let mtimeMs = 0;
  let body = '';
  try {
    mtimeMs = statSync(file).mtimeMs;
    body = readFileSync(file, 'utf8');
  } catch {
    return null; // 读不到就当没有：开场提示不该为了它整段失败
  }
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (!lines.length) return null;
  return { name, path: `.ai/tasks/${name}/handoff.md`, lines, mtimeMs };
}

/** 人读的"多久以前"，只到天；用来判断这份笔记还值不值得信。 */
function ago(ms) {
  const min = Math.max(0, Math.round((Date.now() - ms) / 60000));
  if (min < 60) return `${min} 分钟前`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} 小时前`;
  return `${Math.round(h / 24)} 天前`;
}

/** `claude-*` 这类前缀通配，够用即可，不引入 glob 库。 */
function matches(pattern, value) {
  if (!pattern || !value) return false;
  const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
  return re.test(value);
}

function scaffoldInfo() {
  const config = loadConfig(ROOT);
  if (!config) return null;
  const model = process.env.HARNESS_MODEL || process.env.ZCODE_MODEL || process.env.ANTHROPIC_MODEL || process.env.CLAUDE_MODEL || '';
  const tiers = config.modelTiers || [];
  if (!tiers.length) return null;

  if (!model) {
    const fallback = tiers.find((t) => t.scaffold === 'full') || tiers[0];
    return {
      line: `[harness] 未识别模型（设 HARNESS_MODEL 可判档）→ scaffold=${fallback.scaffold}`,
      scaffold: fallback.scaffold,
    };
  }

  const matched = tiers.find((t) => (t.agents || []).some((p) => matches(p, model)));
  if (!matched) {
    return {
      line: `[harness] 模型 ${model} 不在任何 modelTiers 里 → 按常规档 scaffold=full`,
      scaffold: 'full',
    };
  }
  return {
    line: `[harness] 模型 ${model} → scaffold=${matched.scaffold}（${matched.label || matched.id}）`,
    scaffold: matched.scaffold,
  };
}

/**
 * 能力自检行 —— 与 scaffold 档位无关，任何档位都打。
 *
 * 起因是真实事故（TDC 第一个任务）：writes.json 声明 orchestrator 有 agent.spawn，
 * 实际宿主会话根本没有派子 agent 的能力，于是 rs/wbs/adr 三阶段全靠 orchestrator 直做，
 * 到 impl 才卡住，整条流程白跑一半。声明与运行时的脱节无法在 hook 里判出来
 * （hook 不知道宿主有没有 spawn 工具），但可以在开场就把这件事摆到台面上：
 * 让它成为第一件被确认或推翻的事，而不是跑了一半才发现的偏离。
 */
function runtimeLine() {
  const config = loadConfig(ROOT);
  const rt = (config && config.runtime) || null;
  if (!rt) return null;
  const val = (k) => rt[k] || 'unknown';
  const pending = ['spawn_agents', 'shell', 'ask_user'].filter((k) => val(k) === 'unknown');
  return (
    `[harness] 能力自检：spawn_agents=${val('spawn_agents')} shell=${val('shell')} ask_user=${val('ask_user')}` +
    (pending.length
      ? `｜未验证：${pending.join('、')}——本会话第一件事是确认这些工具真实可用；缺哪项就按 direct 模式推进（本模型直做），并在 state.json 记录偏离`
      : '｜已声明，与本次实际可用工具不符时立刻改回 unknown 并记偏离')
  );
}

try {
  // #22：session 心跳入账（events.jsonl，与 deny.jsonl 分文件）。只有 deny 才留痕时，
  // "编码时段门禁到底在不在线"无法自证——这条心跳就是在线证明。
  recordEvent('session_start', 'session', {
    scaffold: (scaffoldInfo() || {}).scaffold || null,
    node: process.version,
  });

  const info = scaffoldInfo();
  const rtLine = runtimeLine();
  if (rtLine) console.log(rtLine);

  // light 档：豁免逐任务 TODO 提醒。流程脚手架只到这一行为止，
  // 技能加载与证据链是门禁，任何档位都照跑。
  // 注意：这里**不能 process.exit** —— "有人卡着等你拍板"要在读完 tasks 后才能判，
  // 所以先记下档位，读完之后再决定注入多少。
  const light = !!(info && info.scaffold === 'light');
  if (info) {
    console.log(info.line);
    if (light) console.log('[harness] scaffold=light：豁免逐任务 TODO 提醒（技能加载与证据链不豁免）');
  }

  if (!existsSync(TASKS)) process.exit(0);

  const states = [];
  for (const d of readdirSync(TASKS, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const p = join(TASKS, d.name, 'state.json');
    if (!existsSync(p)) continue;
    try {
      states.push(JSON.parse(readFileSync(p, 'utf8')));
    } catch {
      states.push({ meta: { task: d.name }, stage: 'unparseable' });
    }
  }

  if (states.length === 0) process.exit(0);

  // 已封存的任务不进"进行中"清单：开场那几行是给接手人看的行动项，列一个明确不做了的任务
  // 只会稀释它——清单一旦有噪音，剩下那几行也就没人读了。
  const doing = states.filter((s) => s.stage && s.stage !== 'done' && !isAbandoned(s));
  const stuck = doing.filter((s) => (s.blockers || []).some((b) => !b.resolved));

  // light 档：TODO 清单豁免，但"有人卡在等你拍板"这件事不豁免。
  // 强模型能自己翻到 state.json 看进度，但它不会主动知道"这个停点是冲人来的"。
  // 开场把恢复命令摆出来，成本一行，省掉"任务停了三天没人管"。
  if (info && info.scaffold === 'light') {
    if (stuck.length) {
      console.log(`[harness] 有任务停在等人：${stuck.map((s) => s.meta?.task || '?').join('、')}（详见各 state.json）`);
      console.log(`[harness] 恢复入口：node scripts/harness-cli.mjs resume . <slug>`);
    }
    // handoff 只给路径不给内容：light 档的约定是"强模型自己去找"，
    // 但"存在这份笔记"不是它能猜到的，所以这一行不豁免。
    const hs = doing.slice(0, 3).map((s) => handoffOf(s.meta?.task || '?')).filter(Boolean);
    if (hs.length) {
      console.log(`[harness] 工作记忆：${hs.map((h) => `${h.path}（${ago(h.mtimeMs)}）`).join('、')}——接手先读，state.json 仍是唯一事实源`);
    }
    process.exit(0);
  }

  const lines = [];
  for (const s of doing.slice(0, 3)) {
    const todos = s.todos || [];
    const open = todos.filter((t) => t.status !== 'completed' && t.status !== 'done').length;
    const blocked = (s.blockers || []).filter((b) => !b.resolved).length;
    const name = s.meta?.task || '?';
    lines.push(
      `· ${name} — stage=${s.stage} tier=${s.meta?.flow_tier || '?'} 未完成 ${open} 项` +
        (blocked ? ` · ${blocked} 个 blocker 待决` : '')
    );
    // 只报"有几个待决"等于告诉你屋里有人却不给门牌号：恢复命令必须同时给出。
    if (blocked) lines.push(`    恢复：node scripts/harness-cli.mjs resume . ${name}   （决策单 .ai/tasks/${name}/DECISIONS.md）`);
  }

  if (lines.length) {
    console.log('[harness] 进行中的任务：');
    for (const l of lines) console.log(l);
    console.log('接手前先读对应 state.json；不要凭会话记忆推断进度。');
  }

  // 工作记忆（handoff.md）：只注入**最新的一份**全文，其余给路径。
  // 全部注入等于把开场变成第二份任务文档——和目标（让接手人 30 秒内知道从哪接）相反。
  // 内容加 `| ` 前缀：一眼能分辨"harness 说的"和"上一段自己说的"。
  const handoffs = doing
    .slice(0, 3)
    .map((s) => handoffOf(s.meta?.task || '?'))
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (handoffs.length) {
    const top = handoffs[0];
    console.log(`[harness] 工作记忆 handoff：${top.path}（${ago(top.mtimeMs)} · ${top.lines.length} 行）`);
    for (const l of top.lines.slice(0, HANDOFF_MAX_LINES)) console.log(`  | ${l}`);
    if (top.lines.length > HANDOFF_MAX_LINES) {
      console.log(`  | …（还有 ${top.lines.length - HANDOFF_MAX_LINES} 行，读原文）`);
    }
    console.log('  handoff 是上一段留下的压缩笔记；与 state.json 冲突时以 state.json 为准。');
    for (const h of handoffs.slice(1)) {
      console.log(`[harness] 另有 handoff：${h.path}（${ago(h.mtimeMs)} · ${h.lines.length} 行）`);
    }
  } else if (doing.length) {
    console.log(
      '[harness] 进行中的任务没有 handoff.md —— 阶段切换或上下文将满时，把「已确认事实 / 未决问题 / 下一步 / 关键文件行号」写进 .ai/tasks/<slug>/handoff.md，接手的人先读它。'
    );
  }
} catch {
  process.exit(0);
}
