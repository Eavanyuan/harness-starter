#!/usr/bin/env node
/**
 * SessionStart 提醒 —— fail-open。
 *
 * 上下文压缩或换人接手后，最容易丢的不是代码，而是"现在推进到哪了"。
 * 输出内容按 modelTiers 的 scaffold 档分流（这是 scaffold 的真实行为，不只是展示）：
 *   full  → 档位行 + 进行中的任务与卡点清单 + meter（已发生的成本）+ 最新一份 handoff 前 25 行 + 接手提醒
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

/**
 * meter —— 把本任务**已经发生**的成本回灌给模型（full 档）。
 *
 * 起因：我们的度量一直只往人那边流（stderr 超预算提示、日志头 `# budget:`、
 * ledger-report 的表格），模型自己看不到"这个任务已经跑了多久、离声明预算
 * 还剩多少"。于是它只能在收尾时被动挨一条告警，无法在过程中据此收敛。
 *
 * 事实源只有 .ai/ledger/usage.jsonl（verify-run 每次产证追加一行）。三条硬规矩：
 *   1. 只认 kind=verify 且带 task 的行——没声明归属的证据摊不到任何任务头上，
 *      硬摊会造出一份不存在的成本。
 *   2. 只报**亲眼看到**的字段：耗时、退出码、声明预算。token/成本至今采不到
 *      （宿主没有 Stop 钩子），所以不写数字，并在行尾说清这一维缺失——
 *      缺一个维度不能看起来像"成本为零"。
 *   3. 读不到就整段不输出（fail-open）：开场提示不该因为账本坏了而少一段，
 *      也不该打出一行"0 次产证"——那是把"没统计到"说成"没发生过"。
 */
const LEDGER_DIR = process.env.HARNESS_LEDGER_DIR
  ? resolve(process.env.HARNESS_LEDGER_DIR)
  : join(ROOT, '.ai/ledger');

let usageCache;
function usageRows() {
  if (usageCache !== undefined) return usageCache;
  usageCache = [];
  try {
    const file = join(LEDGER_DIR, 'usage.jsonl');
    if (existsSync(file)) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line);
          if (row && row.kind === 'verify' && typeof row.task === 'string' && row.task) usageCache.push(row);
        } catch {
          // 坏行跳过：一条脏记录不该让整个 meter 消失。
        }
      }
    }
  } catch {
    usageCache = [];
  }
  return usageCache;
}

/** 时长文案：meter 是给模型看的，但数字形态要一眼可比。 */
function fmtDur(ms) {
  if (!(ms > 0)) return '0 秒';
  if (ms < 60000) return `${Math.round(ms / 1000)} 秒`;
  if (ms < 3600000) return `${(ms / 60000).toFixed(1)} 分钟`;
  return `${(ms / 3600000).toFixed(1)} 小时`;
}

function meterOf(name) {
  const rows = usageRows().filter((r) => r.task === name);
  if (!rows.length) return null;
  const total = rows.reduce((a, r) => a + (Number(r.duration_ms) || 0), 0);
  const red = rows.filter((r) => Number(r.exit_code) !== 0).length;
  // Σ实际/Σ声明 只在声明过预算的行上算：把没声明的运行混进分母，
  // 会把"预算用了多少"稀释成一个没人能解读的百分比。
  const declared = rows.filter((r) => Number(r.expected_ms) > 0);
  const sumExp = declared.reduce((a, r) => a + Number(r.expected_ms), 0);
  const sumAct = declared.reduce((a, r) => a + (Number(r.duration_ms) || 0), 0);
  const last = rows.reduce((m, r) => Math.max(m, Date.parse(r.ts) || 0), 0);

  const parts = [`产证 ${rows.length} 次`, `累计 ${fmtDur(total)}`];
  if (red) parts.push(`红 ${red} 次`);
  if (sumExp > 0) parts.push(`Σ实际/Σ声明=${Math.round((sumAct * 100) / sumExp)}%`);
  if (last) parts.push(`最近 ${ago(last)}`);
  return `· ${name} — ${parts.join('｜')}`;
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

  // meter：把已发生的成本摆给模型看（full 档）。放在 handoff 之前——
  // 先知道"已经花了多少"，再读"上一段留下的笔记"，顺序与决策顺序一致。
  const meters = doing.slice(0, 3).map((s) => meterOf(s.meta?.task || '?')).filter(Boolean);
  if (meters.length) {
    console.log('[harness] meter（本任务已发生的成本，模型自用）：');
    for (const m of meters) console.log(m);
    console.log('  未含 token/成本：宿主没有 Stop 钩子，这一维采不到——别把缺项读成零。');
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
