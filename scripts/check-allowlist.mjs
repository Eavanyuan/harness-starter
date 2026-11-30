#!/usr/bin/env node
/**
 * 考卷区授权链门禁 —— 「改了受保护区，必须有人签过字」。
 *
 * 为什么需要它：`hooks/write-allowlist.txt` 只被 `hooks/guard_write.mjs` 读，
 * 而那是 PreToolUse hook ——只拦 agent 走的那条路。另一个编辑器、另一个运行时、
 * 人手动 commit 全是直通的。于是"授权"这件事只活在会话里，仓库里看不到。
 * 实证：2026-11-27 那批改了 5 个受保护文件、全量套件绿、没有任何一步提示
 * "你没登记放行条"——复发不是因为人不小心，是因为只有"记得"这一道。
 *
 * 回答的问题只有一个：这次改动里出现受保护路径时，放行条里有没有一条**有效**的覆盖它。
 * 不判理由写得对不对（语义，归 CR），也不阻止改（hook 已经在阻止）。
 *
 * 待测对象：
 *   harness.config.json → gates.writeGuards.protected   什么算保护区
 *   hooks/write-allowlist.txt                           谁签过字
 *   git 基线..HEAD 的 diff                              这次动了什么（删除也算）
 *
 * 用法：
 *   node scripts/check-allowlist.mjs                # 本地：merge-base(origin/main) .. HEAD（并入工作树）
 *   node scripts/check-allowlist.mjs --base <ref>   # 显式基线
 *   HARNESS_BASE=<sha> node scripts/check-allowlist.mjs
 *
 * 退出码：0 无缺口 / 1 有缺口 / 2 环境不可判（不是 git 仓库、配置读不了）/ 64 用法错。
 *
 * 基线拿不到时的口径刻意不对称：本地降级为"工作树未提交改动"并打 notice，
 * CI 直接判红。本仓踩过的那个坑是——空转的兜底比没有兜底更坏，
 * 它给出"已检查"的错觉。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { firstHit } from '../hooks/lib/glob.mjs';
import { parseAllowlist, coveringEntry } from '../hooks/lib/write_scope.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// HARNESS_ROOT 与 hooks 同一个开关（自测与 vendored 安装用）：判据读哪个仓库的
// 配置与放行条由它决定。自测要在临时仓库里造历史，不能读本仓的放行条。
const ROOT = process.env.HARNESS_ROOT ? resolve(process.env.HARNESS_ROOT) : REPO_ROOT;
const IN_CI = !!process.env.CI;

/**
 * 放行条自己不进判定：它是"授权账本"，不是被授权的对象。
 *
 * 若它也要求条目，逻辑立刻自指——为过检查补一行，这行改动本身就成了
 * `hooks/**` 下的受保护改动，于是永远差一条；唯一出路是给自己发通行证，
 * 而那正是 `test/writes.test.sh` 钉死禁止的事。真正的防线在 hook（agent 读不到笔），
 * 不在 CI 的账本核对里。
 */
const ALLOWLIST_REL = 'hooks/write-allowlist.txt';

function usage() {
  console.log('用法：node scripts/check-allowlist.mjs [--base <ref>]');
  console.log('  基线优先级：--base > HARNESS_BASE > merge-base(origin/main…) > 本地工作树');
}

/**
 * git 调用。`raw` 用于 `-z` 输出：**不能 trim**。
 * 仓库里有中文路径（templates/FS-功能规格.md），不用 `-z` 会被 core.quotePath
 * 转成八进制转义，于是"改了模板"这件事在 diff 里认不出来——判据静默失效。
 */
function git(args, { raw = false } = {}) {
  const out = execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return raw ? out : out.trim();
}

function tryGit(args, opts) {
  try {
    return git(args, opts);
  } catch {
    return null;
  }
}

const splitZ = (s) => (s || '').split('\0').filter((x) => x !== '');

// ---- 参数 ----
const argv = process.argv.slice(2);
let baseArg = null;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--base') {
    const v = argv[++i];
    if (!v || v.startsWith('--')) {
      console.error('[check-allowlist] --base 需要一个 ref 值');
      process.exit(64);
    }
    baseArg = v;
  } else if (a === '--help' || a === '-h') {
    usage();
    process.exit(0);
  } else {
    // 拼错的 flag 不许静默忽略：`--bse` 被当成"没传"，就会跑成另一个基线下的结论。
    console.error(`[check-allowlist] 未知参数：${a}`);
    usage();
    process.exit(64);
  }
}

// ---- 环境 ----
if (tryGit(['rev-parse', '--git-dir']) === null) {
  console.error(`[check-allowlist] ${ROOT} 不是 git 仓库，无法取基线（判不了不等于没问题）`);
  process.exit(2);
}

const configPath = join(ROOT, 'harness.config.json');
let config;
try {
  config = JSON.parse(readFileSync(configPath, 'utf8'));
} catch (e) {
  console.error(`[check-allowlist] harness.config.json 读不了或不是 JSON：${e.message}`);
  process.exit(2);
}
const protectedGlobs = ((config.gates || {}).writeGuards || {}).protected || [];
if (!protectedGlobs.length) {
  // 保护区清单空了 = 这道检查恒绿。那正是"只剩形式"的样子，必须自己说出来。
  console.error('[check-allowlist] gates.writeGuards.protected 为空 —— 本检查无判据可依，按失败处理');
  process.exit(2);
}

// ---- 基线 ----
const notes = [];
let baseRef = null;
if (baseArg) {
  if (tryGit(['rev-parse', '--verify', '--quiet', `${baseArg}^{commit}`]) === null) {
    console.error(`[check-allowlist] --base 指向不存在的 ref：${baseArg}`);
    process.exit(64);
  }
  baseRef = baseArg;
} else if (process.env.HARNESS_BASE) {
  const v = process.env.HARNESS_BASE;
  if (tryGit(['rev-parse', '--verify', '--quiet', `${v}^{commit}`]) !== null) baseRef = v;
  else notes.push(`HARNESS_BASE=${v} 取不到（新分支首推 / 被 force push 抹掉？），改用库里能拿到的基线`);
}
if (!baseRef) {
  baseRef = ['origin/main', 'origin/master', 'master', 'main'].find(
    (r) => tryGit(['rev-parse', '--verify', '--quiet', `${r}^{commit}`]) !== null
  );
}
const baseSha = baseRef ? tryGit(['merge-base', 'HEAD', baseRef]) : null;

let changed = [];
let scope = '';
if (baseSha) {
  changed = splitZ(git(['diff', '--name-only', '-z', `${baseSha}...HEAD`], { raw: true }));
  const n = (tryGit(['rev-list', '--count', `${baseSha}..HEAD`]) || '0').trim();
  scope = `基线 ${baseRef} @${baseSha.slice(0, 7)} → HEAD（${n} 个提交）`;
  if (!IN_CI) {
    // 本地把工作树也并进来。只判提交区间的话，开发期跑 `npm run gate` 永远绿——
    // 改动还没提交，而这道检查判的是"已提交的 diff"，判据在真正需要它的那一刻缺席。
    // CI 不并：那边工作树本来就是干净的。
    const wt = splitZ(git(['diff', '--name-only', '-z', 'HEAD'], { raw: true }));
    const untracked = splitZ(git(['ls-files', '--others', '--exclude-standard', '-z'], { raw: true }));
    const extra = [...new Set([...wt, ...untracked])].filter((p) => !changed.includes(p));
    if (extra.length) {
      changed = [...changed, ...extra];
      scope += ` + 工作树未提交 ${extra.length} 个`;
    }
  }
} else if (IN_CI) {
  console.error('[check-allowlist] 取不到任何基线（--base / HARNESS_BASE / origin/main 都没有）');
  console.error('  CI 上不降级：判不了就等于兜底空转，而空转比没有更坏');
  process.exit(1);
} else {
  // 本地降级：未提交 + 已暂存 vs HEAD。删掉的受保护文件也算——删一个判定器同样要签字。
  const tracked = splitZ(git(['diff', '--name-only', '-z', 'HEAD'], { raw: true }));
  const untracked = splitZ(git(['ls-files', '--others', '--exclude-standard', '-z'], { raw: true }));
  changed = [...new Set([...tracked, ...untracked])];
  scope = `取不到基线，按工作树未提交改动判定（${changed.length} 个文件）`;
  notes.push('本地口径降级：未提交改动只在工作树里有，CI 上看不到——提交后请再跑一次');
}

// ---- 放行条 ----
// 与 guard_write 同一个出口（HARNESS_ALLOWLIST 可指向副本），两道门禁读的必须是同一份。
const allowPath = process.env.HARNESS_ALLOWLIST || join(ROOT, ALLOWLIST_REL);
// 文件不存在 = 一条放行条都没有。这是 fail-closed，不是"跳过检查"。
const entries = existsSync(allowPath) ? parseAllowlist(readFileSync(allowPath, 'utf8')) : [];
const today = new Date().toISOString().slice(0, 10);

console.log(`[check-allowlist] ${scope}`);

const rows = [];
for (const p of changed) {
  if (p === ALLOWLIST_REL) continue;
  const rule = firstHit(protectedGlobs, p);
  if (!rule) continue;
  const entry = coveringEntry(p, entries, today);
  rows.push({ path: p, rule, entry, stale: entry ? null : entries.find((e) => firstHit([e.glob], p)) });
}

let missing = 0;
for (const r of rows) {
  if (r.entry) {
    console.log(`  \u2713 ${r.path} — 放行条 ${r.entry.until} 到期（第 ${r.entry.line} 行）`);
    continue;
  }
  missing += 1;
  console.log(`  \u2717 ${r.path} — 命中 protected（${r.rule}），无有效放行条`);
  console.log(`      补：${r.path} | <为什么必须改> | <YYYY-MM-DD>`);
  if (r.stale) {
    console.log(
      r.stale.valid
        ? `      注：第 ${r.stale.line} 行已于 ${r.stale.until} 到期。续期不解决问题，只把判定推迟`
        : `      注：第 ${r.stale.line} 行无效 —— ${r.stale.reason}`
    );
  }
}

// 畸形行整体报一遍：它们是"看起来有效的通行证"的来源，即使这一次没被用到。
const malformed = entries.filter((e) => !e.valid);
if (malformed.length) {
  console.log('');
  console.log('notice：放行条里有格式非法的行（按无效处理，不参与判定）');
  for (const e of malformed) console.log(`  第 ${e.line} 行：${e.reason}`);
}

// 整目录放行条 = 把保护取消掉的形状。不拦（批量重构偶尔真需要），但必须出现在日志里。
const blanket = rows.filter((r) => r.entry && r.entry.glob.endsWith('/**')).map((r) => r.entry.glob);
if (blanket.length) {
  console.log('');
  console.log('notice：放行条用的是整目录 glob —— 等于取消该目录的保护，请确认是有意的');
  for (const g of [...new Set(blanket)]) console.log(`  ${g}`);
}

for (const n of notes) console.log(`notice：${n}`);

console.log('');
if (!rows.length) {
  console.log(`本次改动 ${changed.length} 个文件，未触及受保护区。`);
  process.exit(0);
}
console.log(`受保护改动 ${rows.length} 个，缺放行条 ${missing} 条。`);
process.exit(missing ? 1 : 0);
