/**
 * 校验核心库 —— hook 与 CI 共用同一份逻辑。
 *
 * 为什么必须共用：如果 hook 校一套、CI 校另一套，两边迟早不一致；
 * 更糟的是 CI 更松，于是"本地被拦、提交却能过"，门禁就成了摆设。
 *
 * 但"共用"不等于"等权"。两种执行环境的**可观测事实**不同：
 *
 *   本地 hook 跑在开发者工作树里，mtime 真实，能判"日志是不是这次改完才跑的"。
 *   CI 跑在全新 checkout 上，git 不保存 mtime —— 检出后所有文件 mtime 都是检出时刻，
 *   按检出顺序可比，按语义不可比。同一份完全合规的证据，在 CI 上会被 mtime 规则误杀。
 *
 * 所以按 mode 分两套判据，而不是让 CI 去猜：
 *
 *   local：存在 + exit_code=0 + 日志晚于**与 HEAD 有差异的**源码 + 未超时效（verifyFreshnessHours）
 *   ci   ：存在 + exit_code=0 + 声明文件存在 + 日志已入库（git 可复现的事实）
 *
 * CI **不判新鲜度**。这不是妥协，是承认边界：git 里没有"什么时候跑的"这个事实，
 * 只有"这个文件在不在这个 commit 里"。假装能判，就会像之前那样把合规 PR 判红。
 * 新鲜度由本地 hook 兜第一道，人审兜第二道（见 .ai/rules/verification.md）。
 *
 * 只做可判定的检查：文件存在、正则匹配、mtime 比较、字段齐备。
 * 任何需要"理解代码质量"的判断都不放在这里。
 */
import { existsSync, statSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { globToRe } from './glob.mjs';
import {
  checkCompleteness as checkDocCompleteness,
  missingDeclarations as missingDocDeclarations,
  docKinds,
  declaredPathOf,
  declaredFile,
} from './doc_completeness.mjs';
import { loadKnownEnv, sigFromText, testNameFromCmd, findKnownMatch } from './known_env.mjs';

/** 仓库根：以库文件位置为准，不依赖 cwd（hook 可能被从任意目录唤起）。 */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export const AUDIT_KEYS = ['compile', 'tests', 'feature_complete', 'quality_clean'];
export const OODA_STAGES = ['observe', 'orient', 'decide', 'act', 'audit'];

/**
 * state schema 版本化（方案 §9）：趁 .ai/tasks 还没有存量做，成本≈0。
 * 迁移链按版本号逐步升级；不可识别的版本显式报错而非静默跳过（失效点 15：
 * 枚举不闭合的"版本"会让未知形态的 state 绕过所有校验）。
 * 注意：migrate 只产出"校验视图"，hook 不改写落盘内容——缺 schema_version 的
 * 存量 state 按链首（0）升级后校验，磁盘上一个字节都不动。
 */
export const SCHEMA_VERSION = 3;

const MIGRATIONS = {
  // 0 → 1：任务类型与追溯字段（change/bugfix 双入口）。只补默认值，不删既有字段。
  0: (s) => {
    s.meta = s.meta || {};
    if (s.meta.task_type === undefined || s.meta.task_type === null) s.meta.task_type = 'feature';
    return s;
  },
  // 1 → 2：TODO 验收标准入 state（todo.acceptance）。
  // 存量任务显式关掉，不追溯——与"旧日志没有计数行则跳过（不追溯存量）"同律：
  // 升级不该让历史任务和自己的全部夹具集体转红，那只会催生一次批量改数据。
  // 要收紧某个老任务，把它重开时手动把 acceptance_required 翻成 true。
  1: (s) => {
    s.meta = s.meta || {};
    if (s.meta.acceptance_required === undefined || s.meta.acceptance_required === null) {
      s.meta.acceptance_required = false;
    }
    return s;
  },
  // 2 → 3：blocker 增加 blocks_phase（这条阻断最晚必须在哪个阶段前定下来）。
  //
  // 为什么需要它：`blockers[]` 以前只有 resolved 布尔，于是"收尾前必须定、但不挡评审"
  // 这类问题没有表达方式——它要么立刻卡住当前阶段，要么只能不登记。实测代价：许可证问题
  // 登记在案，TODO 全完、却没有可推迟的锚点，流程卡在 impl 等人。
  //
  // **这个迁移故意什么都不写**，理由值得留在这里：
  // 方案原写"老条目补 blocks_phase: 'impl'，语义不变"。实测不成立——impl 排在
  // rs/adr/fs_review/wbs 之后，补 impl 等于宣布"这些阶段上登记的老 blocker 不必再挡"，
  // 存量任务集体免检，`test:harness-cli` 的「回填决策后仍待决 → exit 3」直接翻绿抓出来。
  // 所以 v3 的缺省语义定为"无条件挡"（见 blocksAt），迁移无需搬运任何数据：
  // 版本号只用来声明"可能读到一个新字段"，不用来改写判定。
  2: (s) => s,
};

export function migrate(state) {
  if (!state || typeof state !== 'object') {
    throw new Error('state 不是对象，无法迁移');
  }
  state.meta = state.meta || {};
  let v = state.meta.schema_version;
  if (v === undefined || v === null) v = 0;
  if (!Number.isInteger(v) || v < 0) {
    throw new Error(`meta.schema_version 非法：${JSON.stringify(v)}（必须是整数）`);
  }
  if (v > SCHEMA_VERSION) {
    throw new Error(`state schema v${v} 高于本工具已知版本 v${SCHEMA_VERSION}——升级 harness 后再校验这份 state`);
  }
  const from = v;
  while (v < SCHEMA_VERSION) {
    MIGRATIONS[v](state);
    v += 1;
    state.meta.schema_version = v;
  }
  return { state, from, to: SCHEMA_VERSION };
}

/**
 * TODO 状态枚举必须闭合（失效点 15）：校验器只挑 completed/done 处理时，
 * 拼错的 status（complted / Complete / 已完成）会被当成"未完成"静默跳过——
 * TODO 就从证据链里蒸发了，CI 照样绿灯。done 是 completed 的历史别名，保留兼容。
 */
export const TODO_STATUSES = ['pending', 'doing', 'completed', 'done'];

/**
 * 验收标准的占位形态：`<待填>`、`TODO`、`TBD`、`—` 这类写上去等于没写的东西。
 * 机器只判"有没有写"，判不了"写得对不对"——后者归 CR §0 逐条核。
 * 不要在这里加语义判断（"实现完成"这种不可证伪句也拦不住），那会把这条判据
 * 变成一场与模型的措辞博弈，而真正的防线是审查者手里有 FS 小节可以对照。
 */
export const ACCEPTANCE_PLACEHOLDER_RE = /^(?:<[^>]{0,40}>|待[填补写充]|todo|tbd|n\/a|\.{2,}|…|[-—])$/i;

/**
 * 任务类型与追溯字段（变更/修复流程的机器可判子集）。
 * change/bugfix 的完整流程裁剪表在 guides/需求变更与Bug修复.md，
 * 这里只判"有没有"，不判"对不对"——影响分析质量归 CR 人审。
 * 缺省 feature：老 state 没有该字段时零影响，不制造一次全量迁移。
 */
export const TASK_TYPES = ['feature', 'change', 'bugfix'];
export const CHANGE_TIERS = [1, 2, 3];

/**
 * 任务的收口状态（meta.status）——**第二条轴**，与 stage 正交。
 *
 * stage 回答"走到哪了"，status 回答"还打算走吗"。这两件事不能合用一格：
 *   · 把 stage 覆盖成 "abandoned"，就再也答不出"任务一般死在哪一阶段"——
 *     而那个数字恰恰是流程该不该减重的证据（我们自己的两条僵尸都死在 impl）；
 *   · 只留 stage 不动，一个停在 impl、TODO 还挂着的任务与一个正常推进的任务长得一模一样。
 *
 * 缺省（字段不存在）= active，老 state 零影响。abandoned 的语义是**不再续跑**，
 * 不是"工作没做"——对账补登记类的任务会用它封存（产物已交付、不补收尾阶段）。
 * 所以它只豁免"必须做完"的判据（TODO 收尾、产物登记），**不豁免**"做过就得有证据"。
 */
export const TASK_STATUSES = ['active', 'abandoned'];

/** 任务是否已按"不再续跑"封存。任一门禁要跳过某类任务，先问这一句，不要各写各的字符串比较。 */
export function isAbandoned(state) {
  return !!(state && state.meta && state.meta.status === 'abandoned');
}

/**
 * S 档收尾折叠生效日（P2-①，2026-11-11 定案）：这天起创建的 S 档任务允许
 * review → done 直达，ci/retro 的判据折进 done 出口（gate 全量日志 + retro 落盘）。
 * 存量 S 档任务（走满 9 阶段的）不重判——判据不追溯，与 retroCheckFromDate 同政策。
 */
const S_FOLD_FROM = '2026-11-12';

function createdOnOrAfter(meta, date) {
  const c = String((meta && meta.created_at) || '').slice(0, 10);
  return !!c && c >= date;
}

/** 基线只接受 git commit hash（7-40 位十六进制）。RS 修订号这类形态机器验证不了，不收。 */
export const COMMIT_HASH_RE = /^[0-9a-f]{7,40}$/;

/** 日志头长度上限。只看头部，避免大日志拖慢 hook。 */
const LOG_HEAD_BYTES = 4000;

/**
 * #16（实测：裸构建输出被当证据）：标准头必须是**结构化前几行**，不是"文件里任何位置"。
 * `# cmd` / `# exit_code:` 必须出现在前 5 行——把别处贴来的 BUILD SUCCESS 补个头混进来，
 * 机器分不出来；窗口限死之后，非 verify-run.sh 产的日志一概不算证据。
 */
const LOG_HEADER_LINES = 5;

export function readHead(absPath, bytes = LOG_HEAD_BYTES) {
  const buf = readFileSync(absPath);
  return buf.subarray(0, bytes).toString('utf8');
}

/** 解析 verify 日志头里的 exit_code（只认前 LOG_HEADER_LINES 行）。格式见 scripts/verify-run.sh。 */
export function parseExitCode(head) {
  for (const line of head.split('\n').slice(0, LOG_HEADER_LINES)) {
    const m = line.match(/^#\s*exit_code:\s*(-?\d+)\s*$/);
    if (m) return Number(m[1]);
  }
  return null;
}

/**
 * 解析 verify 日志头里的 commit 绑定（P1-③后半，2026-11-11）。只认窗口内的行；
 * 旧日志没有这行 → null，不追溯存量（与 # tests 计数同一政策）。
 */
export function parseCommit(head) {
  for (const line of head.split('\n').slice(0, LOG_HEADER_LINES)) {
    const m = line.match(/^#\s*commit:\s*([0-9a-f]{7,40})\s*$/);
    if (m) return m[1];
  }
  return null;
}

/**
 * 解析 verify 日志头里的任务归属（复审补，防跨任务借证据）。无此行 → null（不追溯）。
 * 窗口放查 8 行：# task: 排在 commit 之后、tests 之前，5 行窗口罩不住。
 */
export function parseLogTask(head) {
  for (const line of head.split('\n').slice(0, 8)) {
    const m = line.match(/^#\s*task:\s*(\S+)\s*$/);
    if (m) return m[1];
  }
  return null;
}

/**
 * 解析证据的作用域（R6）：`# scope: a/**,b/**` → ['a/**','b/**']，无此行 → null。
 *
 * 窗口放到 10 行：scope 排在 exit_code / task / tests / test-selection 之后，
 * 5 行窗口罩不住。**解析不到就返回 null**，调用方据此保持旧的 72h/mtime 口径——
 * 老日志不该因为新判据而改变含义。
 */
export function parseLogScope(head) {
  for (const line of String(head || '').split('\n').slice(0, 10)) {
    const m = line.match(/^#\s*scope:\s*(.+?)\s*$/);
    if (m) {
      const globs = m[1].split(',').map((s) => s.trim()).filter(Boolean);
      return globs.length ? globs : null;
    }
  }
  return null;
}

/**
 * 证据文件的定位：优先声明的路径，找不到再按 `<task>` 目录互推（扁 ↔ 嵌）。
 *
 * 为什么要这一步：日志路径从 `.ai/verify/<id>.log` 演进到按任务分目录时，
 * 存量 51 个任务的 `verify.log_path` 全是扁的。它们的文件还在，所以扁路径直接命中；
 * 但一旦某条被重跑、证据落到新位置，声明就与事实分叉了——那时要么改声明（改写历史），
 * 要么兜底查找（多一层兼容）。选后者，与 R5「不动历史记录的来源」同一条判断。
 *
 * 两边都在时取**较新的那一份**：证据问的是"最近一次真跑过没有"，
 * 而不是"当初登记的路径上有没有一份文件"。
 */
export function locateEvidence(repo, logPath, task) {
  const declared = resolve(repo, logPath);
  const base = String(logPath).split('/').pop();
  const cands = [declared];
  const addDir = (dir) => {
    const p = resolve(repo, dir, base);
    if (!cands.includes(p)) cands.push(p);
  };
  const slug = String(task || '').trim();
  if (base && slug && !slug.includes('/') && !slug.includes('..')) {
    addDir(join('.ai/verify', slug)); // 扁 → 嵌
    addDir('.ai/verify');            // 嵌 → 扁
  } else if (base) {
    // 不知道任务时，两个方向都探一遍：扁 ↔ 嵌。候选多于一个就判歧义（见下），
    // 不猜"大概是哪个任务的那份"——猜错等于借用别人的证据，比判失败更糟。
    addDir('.ai/verify');
    try {
      for (const e of readdirSync(join(repo, '.ai/verify'), { withFileTypes: true })) {
        if (e.isDirectory()) addDir(join('.ai/verify', e.name));
      }
    } catch { /* 目录不存在：只剩声明那一条 */ }
  }
  const found = [...new Set(cands)].filter((p) => existsSync(p));
  if (!found.length) return { abs: declared, rel: logPath, found: false, candidates: [] };
  // 已声明的路径存在就用它：声明与事实一致时不该因为"别处更新"就换证据。
  // 只有在声明失效（不存在）时才走兜底，并取最新的那一份。
  if (existsSync(declared)) return { abs: declared, rel: logPath, found: true, candidates: found };
  const newest = found.reduce((a, b) => (statSync(b).mtimeMs > statSync(a).mtimeMs ? b : a));
  return {
    abs: newest,
    rel: relative(repo, newest).split(sep).join('/'),
    found: true,
    fallback: true,
    ambiguous: found.length > 1,
    candidates: found,
  };
}

/**
 * #17（实测：同一事实三个版本 27/6/16，谁也无法对账）：
 * audit.tests 写了 N/M 形态时，日志头的 `# tests: total=T` 必须能对上（M === T）。
 * 旧日志没有计数行则跳过（不追溯存量）；新日志由 verify-run.sh 从 surefire-reports
 * 提取计数写进头部——`mvn -q` 会把 Tests run 从 stdout 吞掉，成功证据里必须另给数字。
 */
export function checkAuditTestsMatch(todo, repo) {
  const tests = todo.audit && todo.audit.tests;
  if (typeof tests !== 'string') return { ok: true };
  const m = tests.match(/(\d+)\s*\/\s*(\d+)/);
  if (!m || !todo.verify || !todo.verify.log_path) return { ok: true };
  const abs = resolve(repo, todo.verify.log_path);
  if (!existsSync(abs)) return { ok: true };
  const t = readHead(abs).match(/^#\s*tests:.*total=(\d+)/m);
  if (!t) return { ok: true };
  if (Number(m[2]) !== Number(t[1])) {
    return { ok: false, reason: `audit.tests 写 ${m[1]}/${m[2]}，日志头是 total=${t[1]}——手工摘要与日志对不上，以日志为准改 audit` };
  }
  return { ok: true };
}

/** 读 harness.config.json；缺失或损坏时返回 null，由调用方决定默认值。 */
export function loadConfig(repo = REPO_ROOT) {
  try {
    return JSON.parse(readFileSync(join(repo, 'harness.config.json'), 'utf8'));
  } catch {
    return null;
  }
}

function git(repo, args) {
  try {
    // 只去**尾部**空白，绝不整体 trim()。
    // 原因（实测）：`git status --porcelain` 的每条目以 2 位状态位开头，工作区改动
    // 是 " M path"——前导空格是数据的一部分。整体 trim() 会吃掉**第一条**的前导空格，
    // 之后固定 slice(3) 就多切一个字符：" M pom.xml" → "om.xml"。
    // 而 git 按路径字母序输出，Maven 仓库里 pom.xml 几乎总是第一条，于是"最该被抓到的
    // 那个基建文件"恰好被切坏：INFRA_RE 匹配不上它，未声明改动判据整条漏判。
    return execFileSync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).replace(/\s+$/, '');
  } catch {
    return null;
  }
}

export function isGitRepo(repo) {
  return git(repo, ['rev-parse', '--is-inside-work-tree']) === 'true';
}

/**
 * 某个路径"最近有没有动静"：最后一次改动它的提交时间 + 是否有未提交改动。
 *
 * 为什么不用文件 mtime：**mtime 是"上次写盘的时间"，不是"上次被编辑的时间"**。
 * clone / checkout 会按检出顺序重排整棵树的 mtime（实测新克隆的仓库里 14 个历史任务
 * 全被判成"刚改过源码但没重跑证据"），`touch` 也能把它推到未来。用它判"停滞了几天"，
 * 判出来的是检出顺序，不是人意。
 *
 * 提交时间回答的才是真问题：**这份进度有没有落到仓库里**。没提交 = 只在自己机器上，
 * 换个人接手就是不存在——所以"有未提交改动"按"正在动"算（不冤枉 WIP），
 * 而超过 N 天没有任何提交，才是真的没人碰。
 *
 * 返回 { at, dirty, clock }：clock 说明时间取自哪（git | none），
 * 让调用方能把"判不了"和"判定未停滞"分开说。
 */
export function pathActivity(repo, relPath) {
  if (!isGitRepo(repo)) return { at: null, dirty: null, clock: 'none' };
  const st = git(repo, ['status', '--porcelain', '-uall', '--', relPath]);
  const dirty = !!(st && st.trim());
  const raw = git(repo, ['log', '-1', '--format=%ct', '--', relPath]);
  const sec = raw && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : null;
  return { at: sec === null ? null : sec * 1000, dirty, clock: 'git' };
}

/**
 * 改动条目（含 git 状态符）。`gitChangedFiles()` 只给路径，这里给路径 + 状态。
 *
 * 为什么需要状态：未跟踪（`??`）和"改了已跟踪的文件"是两种完全不同的事。
 * 未跟踪只说明仓库里有东西没入库（可能是别人留下的半成品、构建产物、整片新目录），
 * 拿它当"改动了构建基建"的证据，会让一个本来很准的判据在大仓库里天天报红。
 * 判据只对 git 已经知道的东西发火（M/A/D/R），未跟踪的只提示。
 */
export function gitStatusEntries(repo) {
  // -uall：未跟踪目录要展开成文件。
  // 默认（-unormal）会把新增目录压成一行 "?? .github/"，于是新目录**里面**的
  // 基建文件（.github/workflows/*.yml、新模块的 pom.xml）永远拿不到具体路径，
  // INFRA_RE 也就永远匹配不上——"新增一个 CI 配置目录"正好从这条缝里过去。
  const out = git(repo, ['status', '--porcelain', '-uall']);
  if (!out) return [];
  const entries = [];
  for (const line of out.split('\n')) {
    if (!line) continue;
    // 状态位固定 2 字符 + 1 空格，之后是路径。**不能**先 trim：
    // 未跟踪是 "?? path"、工作区修改是 " M path"，前导空格是状态位的一部分。
    const code = line.slice(0, 2).trim();
    const p = line.slice(3);
    // 重命名/复制条目是 "old -> new"（porcelain v1 不用 -z 时的形态）。
    // 直接拿去 resolve 会得到一个不存在的路径，候选集里那个真实改动就被漏掉了。
    const arrow = p.indexOf(' -> ');
    const path = (arrow >= 0 ? p.slice(arrow + 4) : p).replace(/^"(.*)"$/, '$1');
    if (!path || path.startsWith('.ai/')) continue;
    entries.push({ path, status: code });
  }
  return entries;
}

export function gitChangedFiles(repo) {
  return gitStatusEntries(repo).map((e) => e.path);
}

/**
 * 该路径是否已被 git 跟踪。
 * 返回 true / false；仓库不是 git 仓库时返回 null（无从判断）。
 */
export function gitTracked(repo, relPath) {
  if (!isGitRepo(repo)) return null;
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', '--', relPath], {
      cwd: repo,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

/** glob 语义见 lib/glob.mjs：四种实现漂过一次，现在只留一份。 */

/**
 * 各栈声明的源码 glob（v2 projects 数组 + v1 stacks 对象统一提取），
 * 加上 gates.extraSourceGlobs 里显式列出的目录。
 *
 * 为什么要有 extraSourceGlobs：本仓库最大的使用场景就是 dogfood —— 改的是
 * hooks/ 与 scripts/，而模板配置默认只声明了 backend/ frontend/。
 * 那两个目录在本仓不存在，于是"改完门禁却没重跑证据"完全不在新鲜度口径内，
 * 证据链对自己最该管的地方是瞎的。加一条显式清单，比往 stacks 里塞一个
 * 没有 lint/test 的假栈干净。
 */
export function stackSourceGlobs(config) {
  const projects = Array.isArray(config && config.projects)
    ? config.projects
    : Object.values((config && config.stacks) || {});
  const extra = ((config && config.gates) || {}).extraSourceGlobs || [];
  return projects
    .map((s) => s && s.srcGlob)
    .filter(Boolean)
    .concat(extra.filter(Boolean));
}

/**
 * 高危命令规则的规范形态。
 *
 * 两种写法都收（失效点教训：改格式不能把存量配置一次性打死）：
 *   "正则"                      —— 建议文案留空，由调用方给通用文案
 *   { "pattern": "...", "hint": "..." } —— 每条规则给**自己的**修复建议
 *
 * 为什么必须有 hint：15 条规则共用一段"强推类改用 --force-with-lease"的文案，
 * 拦到 -DskipTests 时给出的建议与实际问题无关——被拦的人照着提示修，修不好。
 * 文案错位不算安全漏洞，但它让门禁从"教人改对"退化成"挡路"。
 */
export function blockedRules(gates) {
  const out = [];
  for (const item of (gates && gates.blockedCommands) || []) {
    if (typeof item === 'string') {
      out.push({ pattern: item, hint: null });
    } else if (item && typeof item.pattern === 'string') {
      out.push({ pattern: item.pattern, hint: typeof item.hint === 'string' ? item.hint : null });
    }
  }
  return out;
}

/** 规则的通用兜底文案：不知道具体是哪类时，只给出唯一确定正确的出路。 */
export const GENERIC_RULE_HINT =
  '这条规则没有等价的安全写法；确实需要例外时写入 hooks/allowlist.txt（<命令前缀> | <原因> | <YYYY-MM-DD>），到期自动失效';

/**
 * 证据链校验。mode 决定判据强度，默认 local（hook 侧）。
 *
 * opts:
 *   mode        'local' | 'ci'
 *   config      已解析的 harness.config.json（省一次读盘）
 *   now         当前时间（测试注入用）
 */
/**
 * 已知环境问题匹配（R9 接线，2026-11-30）。
 *
 * 只做一件事：把"环境坏了"从"我把代码改坏了"里分出来，让本轮不阻断。
 * 匹配用**测试名 + 错误签名**两个条件（见 hooks/lib/known_env.mjs）：只看测试名
 * 会把同一个用例的新失败也放过，那是把登记处变成免责声明。
 *
 * 三重保守：
 *   1. 测试名只从 `# cmd:` 的 -Dtest/--test 取，取不到就不匹配（保持红）；
 *   2. 条目没有 error_sig 不参与匹配；
 *   3. 登记处读坏了不在这里判——那是 known-issues 的用法错，不是证据本身的问题。
 */
function matchKnownEnv(repo, head, abs) {
  let data;
  try {
    data = loadKnownEnv(repo);
  } catch {
    return null;
  }
  if (!data || !Array.isArray(data.issues) || !data.issues.length) return null;
  const test = testNameFromCmd(head);
  if (!test) return null;
  let text;
  try {
    text = readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
  const m = findKnownMatch(data.issues, test, sigFromText(text));
  return m.kind === 'known' ? m.issue : null;
}

export function checkVerify(todo, repo, opts = {}) {
  const mode = opts.mode === 'ci' ? 'ci' : 'local';
  const config = opts.config || loadConfig(repo) || {};
  const gates = config.gates || {};

  if (gates.requireVerifyLog === false) {
    return { ok: true, reason: 'requireVerifyLog=false，跳过证据校验' };
  }

  const v = todo.verify;
  if (!v || !v.log_path) {
    return { ok: false, reason: '缺少 verify.log_path（没有证据就不算完成）' };
  }
  // 定位而不是直接 resolve：扁/嵌两种布局互为兜底（见 locateEvidence）。
  // 路径演进不该让一条"声明写岔了、文件其实在"的证据变成红——那只会催生改数据。
  const located = locateEvidence(repo, v.log_path, opts.task);
  if (!located.found) {
    return { ok: false, reason: `verify 日志不存在：${v.log_path}` };
  }
  if (located.ambiguous) {
    const names = located.candidates.map((p) => relative(repo, p)).join('、');
    return {
      ok: false,
      reason: `声明的证据路径 ${v.log_path} 不存在，而 .ai/verify 下有多份同名日志（${names}）—— 分不清属于哪个任务，先跑一次并用 state todo done 写回真实路径`,
    };
  }
  const abs = located.abs;

  const head = readHead(abs);
  const code = parseExitCode(head);
  if (code === null) {
    return { ok: false, reason: `日志缺少 exit_code 头（格式见 scripts/verify-run.sh）` };
  }
  if (code !== 0) {
    // 环境坏了 vs 代码改坏了：前者不该让一个任务停在这里重新定性半小时。
    // 命中只放行"这一轮"，不写回任何结论——登记处仍是人维护的事实。
    const known = matchKnownEnv(repo, head, abs);
    if (known) {
      console.log(
        `[verify] 已知环境问题 ${known.id}（${known.verdict || 'unknown'}）：${known.test} —— 本轮不阻断。` +
          ` 确认确是同一失败后记一次命中：node scripts/known-issues.mjs hit ${known.id}`
      );
      return { ok: true, known: known.id, reason: `命中已知环境问题 ${known.id}（${known.test}）` };
    }
    return { ok: false, reason: `日志 exit_code = ${code}，不是 0` };
  }

  // 证据绑提交（P1-③后半）：新日志头部带 # commit: <hash>，它必须是当前 HEAD 的祖先——
  // 被丢弃分支 / rebase 前旧线上的运行不再能冒充本线的证据（防跨任务、跨分支挪用）。
  // 旧日志无此行不追溯；拿不到 HEAD（非 git 目录的测试夹具）时跳过——判不了就不硬判。
  const logCommit = parseCommit(head);
  if (logCommit && git(repo, ['rev-parse', 'HEAD']) !== null) {
    const ancestor = git(repo, ['merge-base', '--is-ancestor', logCommit, 'HEAD']);
    if (ancestor === null) {
      return {
        ok: false,
        reason: `证据绑定的提交 ${logCommit} 不在当前 HEAD 的历史里（跨线/被丢弃的运行，请在本线重跑）`,
      };
    }
  }

  const declared = Array.isArray(todo.files) ? todo.files : [];

  if (mode === 'ci') {
    // CI 只认 git 里存在的事实：文件在不在、日志进没进版本库。
    // 旁挂边界（2026-11-21 CI 红实测）：声明的文件在仓外（../TDC-*/...）是旁挂模式的合法形态——
    // 约束 A 决定目标仓代码永不进本仓，CI checkout 里必然不存在。判"不存在=红"会把所有旁挂任务
    // 挡死在 CI。仓外文件本仓无从核实，降为提示；仓内文件照旧硬判。
    const repoRoot = resolve(repo);
    const outside = declared.filter((f) => !resolve(repoRoot, f).startsWith(repoRoot + sep));
    const inside = declared.filter((f) => resolve(repoRoot, f).startsWith(repoRoot + sep));
    const missing = inside.filter((f) => !existsSync(resolve(repo, f)));
    if (missing.length) {
      return { ok: false, reason: `声明的源码文件不存在：${missing.slice(0, 3).join(', ')}` };
    }
    if (outside.length) {
      console.log(`[verify] 提示（不判失败）：${outside.length} 个声明文件在仓外（旁挂目标仓）——CI checkout 无从核实，按本地证据链口径` );
    }
    const tracked = gitTracked(repo, located.rel);
    if (tracked === false) {
      return { ok: false, reason: `${located.rel} 未入库（证据必须随代码提交，git 里查不到就等于没跑）` };
    }
    return { ok: true, reason: 'ok（CI 口径：存在 + exit_code=0 + 已入库）' };
  }

  // 以下仅本地：mtime 是这里唯一可观测的事实，但它比看上去弱得多。
  //
  // 候选集 = TODO 自报的 files ∪ 栈内被改动的源码（srcGlob 命中）。
  // 只取自报的 files 会被"少报一个文件"绕过：日志只要晚于那一个文件就算新鲜，
  // 而另一个真正改了源码的文件比日志还新。取并集，任一新于日志就重跑。
  //
  // 关键修正（新克隆的仓库实测）：文件的 mtime 不是"上次编辑时间"，是"上次写到
  // 磁盘的时间"。clone / checkout / switch 会把整棵树的 mtime 按检出顺序重排一遍，
  // 于是"日志比源码旧"变成排序的副产品——上一版在全新 clone 的仓库里把 14 个历史
  // 任务全判成"日志早于最后一次源码修改"，而 git status 是空的，文件一个字节没变。
  //
  // 判据的分界不是"谁比谁新"，而是"这个时间差能不能用检出解释掉"：
  //   · 工作树里有差异（M/A/R/??）= 真改过，mtime 就是编辑时间，**零容忍**；
  //   · 与 HEAD 一致的文件 = mtime 可能是检出产物，落在检出窗口内的差不作数，
  //     只有超出窗口（默认 120s，gates.verifyFreshnessGraceSec）才算"之后被写过"。
  // 这样 clone 的毫秒级乱序不再误报，而"改完提交了却没重跑"（分钟级以上）照样拦得住。
  const dirty = gitStatusEntries(repo);
  const dirtyRel = new Set(dirty.map((e) => e.path));

  // 证据作用域（R6）：日志头声明了 `# scope:` 时，"新鲜"由**改动是否落在同一片地**决定，
  // 不再由全局 mtime / 72h 时效决定。
  //
  // 旧口径的误伤是实测过的：改一个前端注释，昨天跑绿的后端证据立刻"早于最后一次源码修改"；
  // 而跨栈任务里两边都改过时，任何一份单栈证据都必然被判过期，于是人开始不重跑就标完成。
  // 作用域让"没碰过的那一侧"继续有效，只把真正相关的那份判过期——这不放宽标准，
  // 是把标准从"时间"换成"范围"。
  //
  // 只对**新日志**生效（头里有 scope 行）；老日志行为一分不变。
  const declaredScope = parseLogScope(head);
  if (declaredScope && dirty.length) {
    const touched = dirty.map((e) => e.path).filter((f) => declaredScope.some((g) => globToRe(g).test(f)));
    if (!touched.length) {
      return { ok: true, reason: `ok（本次改动不在证据 scope 内：${declaredScope.join(', ')}）` };
    }
  }
  const globs = stackSourceGlobs(config);
  const graceMs = Math.max(0, Number(gates.verifyFreshnessGraceSec ?? 120)) * 1000;

  const candidates = [
    ...new Set([
      ...declared,
      ...dirty.map((e) => e.path).filter((f) => globs.some((g) => globToRe(g).test(f))),
    ]),
  ]
    .map((f) => resolve(repo, f))
    .filter((p) => existsSync(p));

  // 统一验证类 TODO（files: []）没有自报文件，此时任何未提交改动都算嫌疑对象；
  // 但只在"它确实什么都没声明"时才这样兜——否则一个无关的 README 改动
  // 会让所有历史任务一起变红，等于换个姿势制造同一类误报。
  const pool = candidates.length
    ? candidates
    : declared.length === 0
      ? dirty.map((e) => resolve(repo, e.path)).filter((p) => existsSync(p))
      : [];

  const logStat = statSync(abs);
  if (pool.length > 0) {
    const newest = pool.reduce((acc, p) => {
      const mtime = statSync(p).mtimeMs;
      const rel = relative(repo, p);
      // 干净文件：扣掉检出窗口，只有"窗口之外还被写过"才算数
      return Math.max(acc, dirtyRel.has(rel) ? mtime : mtime - graceMs);
    }, 0);
    if (logStat.mtimeMs <= newest) {
      return {
        ok: false,
        reason: 'verify 日志早于最后一次源码修改，疑似复述历史输出（请真的重跑一次）',
      };
    }
  }

  const hours = Number(gates.verifyFreshnessHours || 0);
  if (hours > 0) {
    const ageH = ((opts.now ?? Date.now()) - logStat.mtimeMs) / 3600e3;
    if (ageH > hours) {
      return {
        ok: false,
        reason: `verify 日志已是 ${Math.round(ageH)} 小时前（上限 ${hours}h），重跑一次再标完成`,
      };
    }
  }

  if (pool.length === 0) {
    // 工作树里没有与本任务相关的未提交改动：没有可比较的事实，不是"不新鲜"。
    // 判 ok 但把依据说清楚——否则下一个人会以为这里漏判了。
    return { ok: true, reason: 'ok（工作树无相关未提交改动，mtime 无信息量，只校验时效）' };
  }

  return { ok: true, reason: 'ok' };
}

/** 审计四项齐备性。只查"有没有填"，不查"填得对不对"。 */
export function checkAudit(todo) {
  const audit = todo.audit || todo.audit_result || {};
  const missing = AUDIT_KEYS.filter((k) => !(k in audit));
  if (missing.length) {
    return { ok: false, reason: `缺审计项：${missing.join(', ')}` };
  }
  return { ok: true, reason: 'ok' };
}

/** OODA 不得跳阶段：新建 TODO 不能直接以 act/done 收尾。 */
export function checkOoda(todo) {
  const stage = todo.ooda_stage;
  if (!stage) return { ok: false, reason: '缺少 ooda_stage，无法证明从 observe 起' };
  if (!OODA_STAGES.includes(stage)) {
    return { ok: false, reason: `ooda_stage 非法：${stage}` };
  }
  if (stage === 'act' || stage === 'done') {
    return { ok: false, reason: `ooda_stage=${stage}，疑似跳过 observe/orient/decide` };
  }
  return { ok: true, reason: 'ok' };
}

/**
 * 对一份 todos 做完整校验，返回所有失败项。
 * pending / doing 不做证据校验——会话还没走到那一步，校了会把会话卡死。
 * 但 status 必须先过枚举：非法值直接判失败，不给"拼错状态 = 免检"留口子。
 */
export function validateTodos(todos, repo, opts = {}) {
  const failures = [];
  for (const todo of todos || []) {
    const id = todo.id || '(无 id)';

    if (!TODO_STATUSES.includes(todo.status)) {
      failures.push({
        id,
        rule: 'status',
        reason: `status 非法：${JSON.stringify(todo.status)}（合法值：${TODO_STATUSES.join(' / ')}）。非法状态不触发证据校验，等于把 TODO 藏出门禁`,
      });
      continue;
    }

    if (todo.status !== 'completed' && todo.status !== 'done') continue;

    // 决策型工作包（#12，两次实测暴露）：T0 这类"人裁决决策包"没有可跑的命令，
    // verify 日志形态根本不存在——它的证据就是 blockers 数组本身（是否全 resolved，
    // 在 checkTaskTraceability 里按 state 级校验）。这里只保留 ooda 检查，
    // 免审计四项与 verify 日志，否则决策包永远无法合法完成。
    if (todo.kind === 'decision') {
      const oodaD = checkOoda(todo);
      if (!oodaD.ok) failures.push({ id, rule: 'ooda', reason: oodaD.reason });
      continue;
    }

    // #15（license-center-sms 实测）：verify 字段被塞了字符串路径而非 {log_path} 对象。
    // 写作会话的直觉是把 verify 当"链接栏"用——提前拦下并给出正确形态的示例，
    // 比在 checkVerify 里报"缺少 log_path"（信息不指向修复方式）教育性好得多。
    if (typeof todo.verify === 'string') {
      failures.push({
        id,
        rule: 'verify',
        reason: `verify 是字符串（${todo.verify.slice(0, 40)}…），必须是对象：{ "log_path": "<路径>" }——直接改 state 里的形态即可`,
      });
      continue;
    }

    const audit = checkAudit(todo);
    if (!audit.ok) failures.push({ id, rule: 'audit', reason: audit.reason });

    const ooda = checkOoda(todo);
    if (!ooda.ok) failures.push({ id, rule: 'ooda', reason: ooda.reason });

    const verify = checkVerify(todo, repo, opts);
    if (!verify.ok) failures.push({ id, rule: 'verify', reason: verify.reason });

    // #17：verify 过了才对账 audit 数字（verify 没过的场景它自己的报错更重要）
    const tm = checkAuditTestsMatch(todo, repo);
    if (!tm.ok) failures.push({ id, rule: 'audit', reason: tm.reason });
  }
  return failures;
}

/**
 * 阶段链只有一份。
 *
 * 此前 STAGE_NEXT 长在 scripts/harness-cli.mjs 里，而 init-harness.sh 自己造了个
 * `stage:"intake"`——一个不在任何链上的阶段名。于是新建的任务从第一天起就站在
 * 状态机之外：resume 认不出"下一阶段是谁"，ci-verify 只判 todos 不判 stage，
 * 拼错的 `fs-review`（连字符）照样绿。阶段名是判据，不是标签，必须单源 + 闭合。
 *
 * 次序依据（`wbs` 曾排在 `fs_review` 之前，已调整）：
 *   RS 定稿 → ADR 选型（架构决策先于详细设计）→ FS 评审 → WBS 拆解 → 实现。
 *
 * 为什么 wbs 必须在 fs_review 之后：WBS 要求每个叶子有可验收标准，而验收标准只能来自
 * FS 的行为定义。FS 没评审就拆任务，拆的是想象；等 FS 补齐后 WBS 又不回头，于是要么
 * 出现悬空任务（做出来没人要），要么漏做（FS 小节没有对应任务）。**次序错了，
 * 后面的门禁再严也补不回来**——门禁只能判"这一阶段做完了没有"，判不了"在错误的输入上做完"。
 */
export const STAGE_CHAIN = ['rs', 'adr', 'fs_review', 'wbs', 'impl', 'review', 'ci', 'retro', 'done'];
export const STAGE_NEXT = Object.fromEntries(STAGE_CHAIN.slice(0, -1).map((s, i) => [s, STAGE_CHAIN[i + 1]]));
/** 阶段序号：用来判"是否已越过某阶段"，而不是拼字符串比大小。 */
export const STAGE_INDEX = Object.fromEntries(STAGE_CHAIN.map((s, i) => [s, i]));

/**
 * 未决 blocker 在给定阶段是否构成阻断。
 *
 * 语义：`blocks_phase` = 这条问题**最晚必须在哪个阶段前定下来**，从该阶段起往后每阶段都挡。
 * 于是"收尾前必须定、但不挡评审"写成 `blocks_phase: "done"`——评审照跑，人和流程状态一致。
 *
 * **没写 `blocks_phase` = 任何阶段都挡**（旧行为）。这里踩过一次：最初把缺省当 `impl`，
 * 看起来"和旧行为一样"，其实只对 impl 之后成立——rs/adr/fs_review/wbs 都排在 impl 前面，
 * 那些阶段上登记的老 blocker 会突然不再阻断，等于给存量任务集体免检。
 * test:harness-cli 的「回填一条决策后仍待决 → exit 3」当场把它抓了出来（实际 exit 0）。
 * 结论：缺省的语义必须是"无条件"，不能借用链上某个阶段。
 *
 * 非法值按"挡"处理（fail-closed）而不是放行：拼错阶段名（`dnone`）在比较里会静默为 false，
 * 等于给 blocker 发了一张永久免检——这正是 TODO_STATUSES 那条注释警告的
 * "拼错的枚举被当成未完成/不存在"。挡错了人会来改，放行了没人会回来查。
 */
export function blocksAt(blocker, stage) {
  if (!blocker || blocker.resolved) return false;
  const ph = blocker.blocks_phase;
  if (ph === undefined || ph === null || ph === '') return true;
  const anchor = STAGE_INDEX[ph];
  const cur = STAGE_INDEX[stage];
  if (anchor === undefined || cur === undefined) return true;
  return cur >= anchor;
}

/**
 * 已退休的阶段链序 —— 判"是否相邻"时一并认。
 *
 * 为什么要它：2026-11-02 把 `wbs` 从 `fs_review` 之前挪到了之后。存量 state 的
 * `stage_history` 是按当时**确实是正式链**的次序记的（见 TDC 真实数据
 * `rs → wbs → adr → fs_review → impl`），拿新链去判相邻，必然把合规的历史记成
 * "跳阶且没记名"。一次判据变更把过去判红，人只有两条路：改历史，或把跳阶检查关掉——
 * 两条都比保留旧链更糟（改历史=伪造，关检查=永久失明）。
 *
 * 边界（它不是"什么顺序都放行"的开关）：
 *   · 只登记**曾经当过正式链**的次序，一条一行，带退休日期与原因；
 *   · 只认前进方向（与现行链同律），旧链里 `fs_review → wbs` 这种逆序照样判跳阶；
 *   · 任何一条链上都不相邻的，仍然要求 `waived_by` 记名。
 * 所以这里补的是"这一对当时不是跳阶"这个事实，不是给跳阶开后门。
 */
export const RETIRED_STAGE_CHAINS = [
  {
    id: 'v1',
    chain: ['rs', 'wbs', 'adr', 'fs_review', 'impl', 'review', 'ci', 'retro', 'done'],
    retired_on: '2026-11-02',
    why: 'wbs 早于 adr/fs_review：拆任务时 FS 还没评审，叶子验收标准只能凭想象，且拆完不回头',
  },
];

/** 某一对相邻阶段是否属于某条链的前进方向。 */
function isForwardStep(chain, from, to) {
  const i = chain.indexOf(from);
  return i >= 0 && chain[i + 1] === to;
}

/**
 * from → to 之间被越过的每一站，是否都在 history 里具名 defer 过。
 *
 * 这是"跳阶"与"链序不同"的分界线：S 档任务把 wbs/adr/fs_review 逐个 defer（每站写了理由），
 * 再 fs_review → impl —— 每一站都有签字，只是现行链把 wbs 排在 impl 前一位。
 * 只看落点 waived_by 会把这种正当裁剪误判成跳阶；而不看中间站，又会让"整段悄悄跳过"蒙混过去。
 * 逆序（to 在 from 之前）不认：退回去不是跳过，是走错。
 */
function everySkippedNamed(hist, from, to) {
  const i = STAGE_CHAIN.indexOf(from);
  const j = STAGE_CHAIN.indexOf(to);
  if (i < 0 || j <= i) return false;
  return STAGE_CHAIN.slice(i + 1, j).every((s) => {
    const e = hist.find((h) => h && h.stage === s);
    return !!e && typeof e.waived_by === 'string' && !!e.waived_by.trim();
  });
}

/** 档位枚举（S/M/L/XL）。档位本身不改变判据强度，只记录"这套流程被裁剪过"。 */
export const FLOW_TIERS = ['S', 'M', 'L', 'XL'];
export const RISK_TIERS = ['LOW', 'MEDIUM', 'HIGH'];

/**
 * 阶段名/档位/跳阶的机器可判子集。**只判"是不是链上的合法位置"，不判"该不该到这"**——
 * "这个任务值不值得走 L 档"是人的判断，机器判不了。
 *
 * 跳阶（如 wbs → impl）不禁止，但必须记名：`waived_by` 为空按 fail 计。
 * 这条是 P2-5 的落点——此前流程裁剪只写在文档里，state 里跳过三个阶段
 * 和一个阶段都没跳长得一模一样。
 */
export function checkStage(state) {
  if (!state || typeof state !== 'object') return [];
  const failures = [];
  const meta = state.meta || {};

  if (!STAGE_CHAIN.includes(state.stage)) {
    failures.push({
      id: '(task)',
      rule: 'stage',
      reason: `stage 非法：${JSON.stringify(state.stage)} —— 合法值只有 ${STAGE_CHAIN.join(' → ')}（阶段名拼错=站在状态机之外，所有按阶段的门禁都会静默跳过）`,
    });
  }
  if (meta.flow_tier !== undefined && meta.flow_tier !== null && !FLOW_TIERS.includes(meta.flow_tier)) {
    failures.push({
      id: '(task)',
      rule: 'stage',
      reason: `meta.flow_tier 非法：${JSON.stringify(meta.flow_tier)}（合法值：${FLOW_TIERS.join(' / ')}）`,
    });
  }
  // blocker 的阶段锚点必须闭合：拼错会让 blocksAt 退回 fail-closed 一律挡，
  // 但人看到的将是"明明标了 done 怎么还挡"——真正的原因（拼错）被症状盖住了。
  for (const b of Array.isArray(state.blockers) ? state.blockers : []) {
    if (!b || typeof b !== 'object') continue;
    const ph = b.blocks_phase;
    if (ph === undefined || ph === null) continue; // 缺省按 impl，不报错（存量迁移也走这条）
    if (!STAGE_CHAIN.includes(ph)) {
      failures.push({
        id: b.id || '(blocker)',
        rule: 'stage',
        reason: `blockers[].blocks_phase 非法：${JSON.stringify(ph)} —— 合法值只有 ${STAGE_CHAIN.join(' → ')}；拼错会被当成"现在就挡"`,
      });
    }
  }
  // 中途改档（复审抓回）：flow_tier 是建任务时定的档，后续改它 = 重写门禁条件。
  // 最典型的洗白：M 档任务做到 review 后改成 S，用折叠直达 done。init 落 init_flow_tier
  // 存底，之后任何时刻两者不一致即拦；存量 state 没有存底字段的不追溯。
  if (meta.init_flow_tier && meta.flow_tier && meta.init_flow_tier !== meta.flow_tier) {
    failures.push({
      id: '(task)',
      rule: 'stage',
      reason: `meta.flow_tier=${meta.flow_tier} 与建任务时的 init_flow_tier=${meta.init_flow_tier} 不一致 —— 档位是门禁条件，中途改档等于重写考卷；确需调档：重建任务或在 deviations 记录并让人审`,
    });
  }
  if (meta.risk_tier !== undefined && meta.risk_tier !== null && !RISK_TIERS.includes(meta.risk_tier)) {
    failures.push({
      id: '(task)',
      rule: 'stage',
      reason: `meta.risk_tier 非法：${JSON.stringify(meta.risk_tier)}（合法值：${RISK_TIERS.join(' / ')}）`,
    });
  }
  // status 拼错（abandond / closed / 已废弃）会被当作 active——于是"封存了"与"还在推进"
  // 长得一样，僵尸判据继续报它、人继续忽略那条报错。枚举必须显式判，不能拿缺省兜。
  if (meta.status !== undefined && meta.status !== null && !TASK_STATUSES.includes(meta.status)) {
    failures.push({
      id: '(task)',
      rule: 'stage',
      reason: `meta.status 非法：${JSON.stringify(meta.status)}（合法值：${TASK_STATUSES.join(' / ')}，缺省即 active）`,
    });
  }
  if (isAbandoned(state)) {
    const ab = meta.abandoned;
    const why = ab && typeof ab.reason === 'string' ? ab.reason.trim() : '';
    if (!why) {
      failures.push({
        id: '(task)',
        rule: 'stage',
        reason: 'meta.status=abandoned 但 meta.abandoned.reason 为空 —— 没有理由的封存等于静默删除，事后没人知道这任务为什么停',
      });
    }
  }

  const hist = Array.isArray(state.stage_history) ? state.stage_history : [];
  const retired = RETIRED_STAGE_CHAINS.map((c) => c.id).join('/');
  const createdAt = Date.parse(meta.created_at || '');
  // 退休链只对"退休之前就已存在的任务"成立。没有这道时间闸，旧链序就是永久第二条合法路径：
  // 新任务照抄一份旧 state 就永远"合法跳阶"，retired_on 沦为一个没人读的注释字段
  //（实测：2026-11-06 新建的任务走的正是 2026-11-02 退休的 rs → wbs → adr → fs_review）。
  const legacyChains = RETIRED_STAGE_CHAINS.filter((c) => {
    const retiredAt = Date.parse(c.retired_on);
    if (!Number.isFinite(createdAt) || !Number.isFinite(retiredAt)) return false; // 判不了就不给豁免
    return createdAt <= retiredAt + 86_400_000 - 1; // retired_on 当天建的任务仍算旧账
  });
  for (let i = 1; i < hist.length; i++) {
    const from = hist[i - 1] && hist[i - 1].stage;
    const to = hist[i] && hist[i].stage;
    if (!STAGE_CHAIN.includes(to) || from === to) continue;
    if (isForwardStep(STAGE_CHAIN, from, to)) continue;
    // 旧链上相邻 = 当时不是跳阶，是事实（链序改过一次，见 RETIRED_STAGE_CHAINS）
    if (legacyChains.some((c) => isForwardStep(c.chain, from, to))) continue;
    // S 档收尾折叠（P2-①）：review → done 是 S 档的合法直达——ci/retro 两站的判据
    // 折进了 done 出口（gate 全量日志 + retro 落盘），不是"跳过没判"。仅对 S_FOLD_FROM
    // 之后创建的任务成立，存量走满 9 阶段的不重判。
    if (
      (meta.flow_tier === 'S') &&
      from === 'review' &&
      to === 'done' &&
      createdOnOrAfter(meta, S_FOLD_FROM)
    ) {
      continue;
    }
    // 越过的每一站都具名 defer 过 = 不是"悄悄跳过"，只是链序把新阶段插在了中间
    if (everySkippedNamed(hist, from, to)) continue;
    const who = hist[i] && hist[i].waived_by;
    if (typeof who !== 'string' || !who.trim()) {
      failures.push({
        id: '(task)',
        rule: 'skip',
        reason: `stage_history 里 ${JSON.stringify(from)} → ${JSON.stringify(to)} 不是相邻阶段，且未记名豁免（waived_by 为空）—— 现行链与适用退休链 ${retired} 都比对过仍不相邻，跳阶可以，但要有人签字`,
      });
    }
  }
  return failures;
}

/**
 * 门禁结论的作用域三件套（方案 R2）。
 *
 * 旧形态只有 `{name, pass}`，于是"这个 fail 挡不挡本次合入"根本没法表达：
 * 一条已登记的旧偏差会把清零变成永远不可能，人只好学会忽略整条门禁。
 * 现在每条结论声明三件事：
 *
 *   scope    ：这条判断覆盖多大范围。diff（本次改动）/ task（本任务全部）/ repo（仓库现状）
 *   baseline ：拿什么当基线。none / known_issues（已登记问题，命中即不阻断但计数）
 *   verdict  ：pass / fail / known / advisory
 *
 * **清零口径（唯一判定，close 与 doctor 共用）**：
 *   阻断 = 存在 scope==="diff" && blocking!==false && verdict==="fail" 的项。
 *
 * 关键在 scope 不是 diff 的 fail **不阻断本次合入**——它照样记账、照样进复盘，
 * 但不拦人。这不是放宽：仓库里本来就有的问题不该由下一个提交者承担，
 * 否则"清零"这个词只能靠撒谎达成。
 *
 * 缺省（旧记录只有 pass）按最严解释：scope=diff、blocking=true、verdict 由 pass 推。
 * 收紧缺省是安全的——旧记录当初写的时候就是"这条不过就不过"。
 */
export const GATE_SCOPES = ['diff', 'task', 'repo'];
export const GATE_VERDICTS = ['pass', 'fail', 'known', 'advisory'];
export const GATE_BASELINES = ['none', 'known_issues'];

/** 这一条门禁结论是否阻断本次。旧形态 `{name, pass}` 也走同一条判定，不另开口子。 */
export function gateCheckBlocks(check) {
  if (!check || typeof check !== 'object') return true; // 读不懂的条目按阻断处理
  const verdict = GATE_VERDICTS.includes(check.verdict)
    ? check.verdict
    : (check.pass === true ? 'pass' : 'fail');
  if (verdict !== 'fail') return false;               // pass / known / advisory 都不阻断
  const scope = GATE_SCOPES.includes(check.scope) ? check.scope : 'diff';
  if (scope !== 'diff') return false;
  return check.blocking !== false;                   // 缺省 blocking=true
}

/** 当前 state 里所有阻断项。close / doctor / resume 都读这一份，不各写各的过滤。 */
export function blockingGateChecks(state) {
  const checks = (state && state.gate_result && Array.isArray(state.gate_result.checks))
    ? state.gate_result.checks
    : [];
  return checks.filter(gateCheckBlocks);
}

/**
 * 当前阶段的门禁是否**已评估且全 pass**。
 *
 * 起因（P1-1，已实测复现）：resume 曾把 gate `pass:false` + 2 个未完成 TODO 的 impl
 * 直接推进 review，history 还记成 `impl/pass`——门禁的结论被推进动作改写了。
 * 推进的前提是"这一阶段的门禁真的跑过且都过了"，而不是"没有 blocker 了"。
 */
export function stageGate(state) {
  const g = (state && state.gate_result) || {};
  const checks = Array.isArray(g.checks) ? g.checks : [];
  if (!checks.length) {
    return { evaluated: false, failed: [], reason: '本阶段门禁尚未评估（gate_result.checks 为空）—— 先按阶段清单跑一遍并写回结果' };
  }
  // done 收尾时 gate_result 记的是 retro 的结论：推进阶段本身不改写上一阶段的记录
  // （改了就等于伪造一次没跑过的检查），所以 done 认 retro 的那份。
  const allowed = state.stage === 'done' ? ['done', 'retro'] : [state.stage];
  if (g.stage && state.stage && !allowed.includes(g.stage)) {
    return {
      evaluated: false,
      failed: [],
      reason: `gate_result 记的是 ${g.stage} 阶段，当前在 ${state.stage} —— 换阶段后门禁必须重新评估，旧结论不能顺延`,
    };
  }
  // 旧写法是 `c.pass !== true`，等于"只要不是 pass 就挡"。R2 之后 pass 的含义变窄成
  // "这条阻断不阻断"，判定统一走 gateCheckBlocks（这里经 blockingGateChecks 走同一份实现）：
  // diff 之外的问题照样记账，但不拦推进。
  const failed = blockingGateChecks(state);
  // 不阻断的 fail / known 单独列出。把它们混进"失败"会让门禁永远红，混进"通过"又
  // 让人以为查干净了——两个都不对，所以显式并列一行"记账不阻断"。
  const noted = checks.filter((c) => c && c.pass !== true && !gateCheckBlocks(c));
  return {
    evaluated: true,
    failed,
    noted,
    reason: failed.length
      ? `${failed.map((c) => (c && c.name) || '?').join('、')} 未通过`
      : null,
    last: g.last_check || null,
  };
}

/**
 * impl 阶段的退出条件：TODO 必须收尾。
 *
 * 只对 impl 生效，不外推到 review/ci：那两阶段的门禁是"CR 阻断项清零""流水线绿"，
 * 机器判不了，硬套 TODO 收尾会给出一种"看起来在把关"的假象。
 * 空 todos 不报错（S 档琐碎任务可以不留 TODO），但"实现完了却留着 doing"必须拦。
 */
export function checkStageTodoClosure(state) {
  if (!state || state.stage !== 'impl') return [];
  // 已封存的任务不再要求收尾：否则"封存"这个动作本身会让仓库永久红着，
  // 而永久红等于没有红——人只会学会忽略它。封存要求的是理由（checkStage 判），不是完工。
  if (isAbandoned(state)) return [];
  const failures = [];
  for (const todo of state.todos || []) {
    if (todo.status !== 'completed' && todo.status !== 'done') {
      failures.push({
        id: todo.id || '(无 id)',
        rule: 'stage',
        reason: `stage=impl 但该 TODO 状态是 ${JSON.stringify(todo.status)} —— 实现阶段收尾前所有 TODO 必须完成（未做的移出本任务并写明去向，不要留着声明"做完了"）`,
      });
    }
  }
  return failures;
}

/**
 * stage=done 的退出条件（orchestrator 的收尾定义）：所有 TODO 必须收尾。
 * 空 todos 允许——S 档琐碎任务可以不留 TODO，但不允许留半个未完成的。
 * 但"空 todos + done"必须留下一句为什么：否则删光 todos 就能把任何任务判成完工，
 * 这是最便宜的一条全绿捷径。
 * hook 与 CI 共用这条判据，两边口径一致（失效点 7）。
 */
/**
 * retro 落盘机器判（P1-②，2026-11-11）：stage=done 的任务必须有机器可查的 retro 文档。
 *
 * 为什么原来只是“约定”：stage 链里有 retro 阶段、门禁写着“retro 文档存在”，但没有任何
 * 代码查它——8 个 done 任务 retro/ 只有 3 份能对上号，经验沉淀链断在“没人看的那一格”。
 *
 * 判据（按优先级）：
 *   1. state.artifacts.retro 声明了路径 → 必须在 retro/ 目录下且文件存在；
 *   2. 未声明 → 按 slug 约定兜底找 retro/<slug>*.md；
 *   3. 都没有 → 拦，理由里写清命名约定。
 * 豁免：abandoned 任务（封存≠需要复盘）；created_at 早于 retroCheckFromDate 的存量任务
 * （不追溯——旧文件是日期-主题命名，无法机器对号，强行判只会把历史全红）。
 */
export function checkRetroLanding(state, repo, fromDate = '2026-11-11') {
  if (!state || state.stage !== 'done') return [];
  if (isAbandoned(state)) return [];
  const meta = state.meta || {};
  const created = String(meta.created_at || '').slice(0, 10);
  // 缺 created_at 的老格式 state 与存量同政策：不追溯（init-harness 落地后必写此字段）。
  if (!created || created < String(fromDate || '').slice(0, 10)) return [];

  const declared = state.artifacts && state.artifacts.retro;
  if (declared) {
    const rel = String(declared).replace(/^\.?\//, '');
    // 穿越与符号链接（复审抓回）：`retro/../docs/x` 能骗过 startsWith；
    // symlink 能把 /etc/hosts 变成"retro 文档"。路径里不许有 .. 段，真实路径必须还在 retro/ 里。
    if (rel.split('/').includes('..')) {
      return [{ id: '(task)', rule: 'retro', reason: `artifacts.retro 不许含 .. 段：${rel}` }];
    }
    if (!rel.startsWith('retro/')) {
      return [{
        id: '(task)',
        rule: 'retro',
        reason: `artifacts.retro 必须指向 retro/ 下的文件，当前：${rel}（retro 是唯一被认可的落盘位）`,
      }];
    }
    const abs = resolve(repo, rel);
    if (!existsSync(abs)) {
      return [{ id: '(task)', rule: 'retro', reason: `retro 文档不存在：${rel}` }];
    }
    try {
      // 两侧都 realpath：macOS 的 $TMP 是 /var/... → /private/var/... 的符号链接，
      // 只解析一侧会把合法文件判成"递出 retro/"（复审自测踩到）。
      const real = realpathSync(abs);
      const retroReal = realpathSync(resolve(repo, 'retro'));
      if (!real.startsWith(retroReal + sep)) {
        return [{ id: '(task)', rule: 'retro', reason: `retro 路径经符号链接递出 retro/（解析到 ${real}）——这不是落盘，是挂羊头` }];
      }
    } catch {
      return []; // realpath 解析不了 → 判不了就不硬判（与账本同口径）
    }
    // 归属（复审抓回）：新任务（≥ S_FOLD_FROM）声明的文件名必须以自己的 slug 开头——
    // 否则可以随手拖一份别人的无主复盘来交差。存量（11-11 日期-主题命名）不追溯。
    if (createdOnOrAfter(meta, S_FOLD_FROM)) {
      const base = rel.split('/').pop();
      const slug2 = String(meta.task || '');
      if (!slug2 || !base.startsWith(slug2)) {
        return [{
          id: '(task)',
          rule: 'retro',
          reason: `新任务的 retro 文件名必须以任务 slug 开头（期望 ${slug2 || '<slug>'}*，实际 ${base}）——名字就是归属，防拖用别人的复盘`,
        }];
      }
    }
    return [];
  }

  const slug = String(meta.task || '');
  if (slug) {
    try {
      const dir = resolve(repo, 'retro');
      const hit = existsSync(dir)
        ? readdirSync(dir).some((f) => f.startsWith(slug))
        : false;
      if (hit) return [];
    } catch {
      return []; // retro/ 读不了 → 判不了就不硬判（fail-open，与账本同口径）
    }
  }
  // retro 豁免（2026-11-19 p1-consistency，架构体检 A1 三连咬的根治）：
  // checkStageExit 对 adr/fs_review/wbs 的 deferred+waived_by 已认（:647），retro 补齐同口径——
  // stage_history 里有 retro 条目且 gate=deferred + waived_by 非空 = 有人签字的正当裁剪，不放行等于
  // 逼人补文件再也不走豁免（本会话三个任务三连补，第四个开始 close 即落文件，但存量豁免仍需认）。
  const retroHist = (state.stage_history || []).find((e) => e && e.stage === 'retro');
  if (retroHist && retroHist.gate === 'deferred' && typeof retroHist.waived_by === 'string' && retroHist.waived_by.trim()) {
    return [];
  }
  return [{
    id: '(task)',
    rule: 'retro',
    reason: `stage=done 但找不到 retro 落盘（artifacts.retro 未声明，retro/ 下也没有 ${slug || '<slug>'}* 命名的文件）。命名约定：retro/<slug>*.md，或把实际路径写进 artifacts.retro，或在 stage_history.retro 写 deferred+waived_by 豁免`,
  }];
}

export function checkStageExit(state, repo = null) {
  if (!state || state.stage !== 'done') return [];
  const failures = [];
  const todos = state.todos || [];
  const meta = state.meta || {};

  // 未决 blocker 在 done 必须清零。done 的含义是"这条线结束了"，带着一条未决问题标 done，
  // 等于把自己的记忆当成别人的结论。blocks_phase 不是逃逸通道：它只决定"从哪一阶段开始挡"，
  // done 是链尾，任何没被 resolve 的项在这里都追上来。
  // 存量核对过（2026-11-30）：51 个任务里未决 blocker 为 0，这条不会碰红任何历史任务。
  for (const b of Array.isArray(state.blockers) ? state.blockers : []) {
    if (!blocksAt(b, state.stage)) continue;
    failures.push({
      id: b.id || '(blocker)',
      rule: 'stage',
      reason: `收尾时仍有未决 blocker ${b.id || ''}：${String(b.question || '(未写问题)').slice(0, 60)} —— 先 resolve 再收尾；它若属于后继任务，就从这条 state 里移出去`,
    });
  }

  // S 档收尾折叠的另一半（P2-①）：跳过了 ci 阶段停留，"流水线绿"必须有仓内等价物——
  // 任一 verify 日志的 cmd 含 npm run gate。我们判不了"CI 真绿"，但能判
  // "gate 全量在本仓跑过一次且绿"（exit_code=0 由 validateTodos 另行校验）。
  // 只对折叠生效日之后创建的 S 档任务成立；拿不到 repo 的调用方（无盘上下文）跳过。
  if (meta.flow_tier === 'S' && repo && createdOnOrAfter(meta, S_FOLD_FROM)) {
    const slug = String(meta.task || '');
    const hasGateRun = todos.some((t) => {
      const lp = t && t.verify && t.verify.log_path;
      if (!lp) return false;
      try {
        const headText = readHead(resolve(repo, lp));
        if (!/^#\s*cmd:.*npm run gate/m.test(headText)) return false;
        // 归属绑定（复审加固）：折叠加查的 gate 日志**必须**带 # task: 头且是本任务——
        // 头是 opt-in 的话，借一份无头的旧绿日志（如别的任务的 DFG）就能色免检。
        // 新任务（≥折叠生效日）的日志都由新 verify-run 产生，--task 是常态。
        const owner = parseLogTask(headText);
        return owner === slug;
      } catch {
        return false;
      }
    });
    if (!hasGateRun) {
      failures.push({
        id: '(task)',
        rule: 'exit',
        reason:
          'S 档折叠了 ci 阶段，但找不到任何 cmd 含 npm run gate 的 verify 日志 —— 收尾前必须有一次 gate 全量绿（把它的 todo id 也记进 todos），否则"折叠"就变成了"免检"',
      });
    }
  }

  for (const todo of todos) {
    if (todo.status !== 'completed' && todo.status !== 'done') {
      failures.push({
        id: todo.id || '(无 id)',
        rule: 'exit',
        reason: `stage=done 但该 TODO 状态是 ${JSON.stringify(todo.status)} —— 收尾前所有 TODO 必须完成`,
      });
    }
  }
  const noTodoReason = typeof meta.no_todo_reason === 'string' ? meta.no_todo_reason.trim() : '';
  if (todos.length === 0 && !noTodoReason) {
    failures.push({
      id: '(task)',
      rule: 'exit',
      reason: 'stage=done 但 todos 为空且 meta.no_todo_reason 没写理由 —— 零 TODO 可以是合法的（S 档琐碎任务），但必须说清为什么，否则"删光 todos"就是最便宜的全绿捷径',
    });
  }

  // #19（实测：@InternalApi 计划要求被静默省略）：deviations 从声明升为判据——
  // 收口时每条偏离必须有处置结论（fixed / acknowledged+记名），"记了但没人看"不算闭环。
  for (const d of state.deviations || []) {
    if (!d || !d.disposition) {
      failures.push({
        id: '(task)',
        rule: 'exit',
        reason: `偏离未处置：${String((d && d.what) || JSON.stringify(d)).slice(0, 60)} —— done 前逐条给结论（disposition: fixed | acknowledged + by 记名）`,
      });
    }
  }

  // #21（实测：console 3 例红灯只活在 audit.tests 文本里，不可查询）：
  // known_issues 必须逐条闭环——id/现象/根因/归属 TODO/结论，收口时 resolution 不能为空。
  for (const k of state.known_issues || []) {
    if (!k || !k.resolution) {
      failures.push({
        id: (k && k.id) || '(task)',
        rule: 'exit',
        reason: `known_issues 未闭环：${String((k && k.symptom) || '').slice(0, 50)} —— 收口前逐条写结论（resolution + owner_todo 收口）`,
      });
    }
  }
  // 提交身份（2026-11-19 p1-consistency，架构体检 A2：规则 9 散文 vs 实际 zwork 提交继续新增）：
  // agent 代提交一律显式 GIT_AUTHOR_*/GIT_COMMITTER_* 为本人——机器可判，不靠加载 AGENTS.md 的散文。
  // 只对本批（P1_CONSISTENCY_FROM）之后创建的任务生效，存量不追溯。
  if (repo && createdOnOrAfter(meta, '2026-11-19')) {
    try {
      const log = execFileSync('git', ['-C', repo, 'log', '--format=%ae', '-1', '--', '.ai/tasks/' + String(meta.task || '')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      if (log && log !== 'yyuan@taosdata.com') {
        failures.push({
          id: '(task)',
          rule: 'exit',
          reason: `任务最后提交作者 ${log} ≠ 本人 yyuan@taosdata.com——agent 代提交必须显式 GIT_AUTHOR_*/GIT_COMMITTER_*（AGENTS.md 规则 9，本规则机器可判）`,
        });
      }
    } catch { /* 无 git 或读取失败不硬判（判不了就不判） */ }
  }

  return failures;
}

/**
 * 产物索引 —— **提示性，不是门禁**。
 *
 * 设计取舍（P3-10 的结论）：`artifacts` 只负责"产物在哪"，不负责"产物够不够"。
 *   · 做成门禁（路径必须存在且是 string）会把"声明"当"事实"：agent 写个空文件也能过，
 *     而且真实存量里它已经长成了注释桶（TDC 那份 state 里混着 null 和一段说明文字），
 *     严格校验会当场把合规任务判红；
 *   · 直接删字段则会毁掉唯一能把产物串起来的索引，下次续跑只能 glob 猜（失效点 §18）。
 * 所以：读出来、显示出来、缺了只提示，不参与 exit code。
 * 产物合格与否归 stage gate（checkStageTodoClosure / checkStageExit / 人工 review）。
 */
export function artifactIndex(state, repo = REPO_ROOT) {
  const raw = state && typeof state.artifacts === 'object' && state.artifacts !== null ? state.artifacts : {};
  const entries = [];
  const odd = [];
  // 只想把"显然不是路径的东西"分出来展示（含空格的句子、中文说明），**不据此判任何东西**：
  // 这是展示分类，不是判据。真实存量里 artifacts 已经混进过整段说明（TDC 的 promotion_note），
  // 把它算成"产物缺失"会制造假告警，把人训练成无视这一节。
  //
  // 解析规则与完备性检查共用 declaredFile（单源）：两套"怎么算路径"必然分叉，
  // 然后出现"索引说文件在、完备性说读不出路径"。中文/空格文件名在两边都算路径。
  for (const [key, val] of Object.entries(raw)) {
    if (val === null) {
      entries.push({ key, path: null, exists: null });
      continue;
    }
    if (typeof val !== 'string') {
      odd.push({ key, type: Array.isArray(val) ? 'array' : typeof val });
      continue;
    }
    const p = val.trim();
    if (!p) {
      odd.push({ key, type: 'empty' });
      continue;
    }
    const file = declaredFile(p);
    if (!file) {
      odd.push({ key, type: 'text' });
      continue;
    }
    entries.push({ key, path: file, exists: existsSync(resolve(repo, file)) });
  }
  return { entries, odd };
}

/**
 * 文档完备性（RS / FS / WBS）—— 判据实现在 doc_completeness.mjs，
 * 这里只做"把阶段链传进去"的转接：链是单源，判据库不自己存一份。
 *
 * 与 artifactIndex 的分工：索引回答"产物在哪"（提示性），完备性回答"写全了没有"
 * （按阶段判死）。两者都不回答"内容对不对"——那是 SR 报告与人审。
 */
export function checkCompleteness(state, repo = REPO_ROOT) {
  return checkDocCompleteness(state, repo, { stageChain: STAGE_CHAIN });
}

/**
 * 已越过产出阶段、但 artifacts 里没登记的文档。**提示用，不判死**——
 * 检查范围由声明决定，不声明就检不到；这个边界必须说出来，否则"完备性通过"
 * 会被读成"文档没问题"。
 */
export function missingDeclarations(state) {
  return missingDocDeclarations(state, STAGE_CHAIN);
}

/** RS/FS/WBS 的登记口径（key / label / 产出阶段），供 CLI 展示用。 */
export { docKinds, declaredPathOf };

/**
 * change/bugfix 任务的追溯链校验（机器可判子集，hook 与 CI 共用）。
 *
 * 设计原则（对应 checklist §15 的教训——别把声明当门禁）：
 *   - 只校验"字段存在且非空"这类可判定事实；
 *   - 变更档位选 1/2/3 是否合理、affected_ids 是否列全，归 CR 人审；
 *   - 归属类校验（related_task 必填、change 必须有 baseline）建任务时就该满足，
 *     任何时候缺了都拦；完成态才校验追溯产出（affected_ids / 回归 TODO），
 *     因为做到一半时它们天然还是空的。
 *
 * repo：工作树根。存在性与 git 事实（commit 在不在历史里、日志入没入库）相对它判定；
 * 不是 git 仓库时跳过 git 类检查——判不了的不假装判，由 CI（必有 git）兜底。
 */
export function checkTaskTraceability(state, repo = REPO_ROOT) {
  if (!state || typeof state !== 'object') return [];
  const meta = state.meta || {};
  const type = meta.task_type === undefined || meta.task_type === null ? 'feature' : meta.task_type;
  const failures = [];

  if (!TASK_TYPES.includes(type)) {
    failures.push({
      id: '(task)',
      rule: 'task_type',
      reason: `task_type 非法：${JSON.stringify(type)}（合法值：${TASK_TYPES.join(' / ')}）`,
    });
    return failures;
  }

  // #9（实测：单栈收编项目里 frontend TODO 无栈可依却静默通过）：
  // todo.stack 必须是已注册栈（stacks ∪ skills.extraStacks ∪ harness），枚举闭合。
  // 只在配置存在时生效——校验的目标是"TODO 与已收编配置的漂移"，没有配置就没有
  // 漂移可言；且 ci-verify --file 要能独立校验任意 state（夹具/临时态没有配置）。
  const cfg = loadConfig(repo);
  if (cfg) {
    const projectIds = Array.isArray(cfg.projects)
      ? cfg.projects.map((p) => p.id)
      : Object.keys(cfg.stacks || {});
    const legalStacks = new Set([
      ...projectIds,
      ...(((cfg.skills || {}).extraStacks) || []),
      'harness',
    ]);
    for (const t of state.todos || []) {
      if (t.stack && !legalStacks.has(t.stack)) {
        failures.push({
          id: t.id || '(task)',
          rule: 'trace',
          reason: `todo.stack=${JSON.stringify(t.stack)} 不是已注册栈（合法值：${[...legalStacks].join(' / ')}）——要么在 harness.config.json 注册该栈，要么改 TODO 的 stack`,
        });
      }
    }
  }

  // #12：决策型工作包的完成证据 = 全部 blocker 已 resolved（state 内自洽，机器可查）。
  for (const t of state.todos || []) {
    if (t.kind !== 'decision' || (t.status !== 'completed' && t.status !== 'done')) continue;
    const unresolved = (state.blockers || []).filter((b) => !b.resolved);
    if (unresolved.length) {
      failures.push({
        id: t.id || '(task)',
        rule: 'trace',
        reason: `决策工作包已标完成，但仍有 ${unresolved.length} 条 blocker 未决——决策没落全，完成态不成立`,
      });
    }
  }

  // TODO 验收标准（todo.acceptance）：进入 doing 前必须写清"这次改动怎么算对"。
  //
  // 为什么判在 state 上而不判在 WBS 上：WBS 早就有这一列，checkCompleteness 也早就在判它
  // 非空——但那是文档层。AGENTS.md 要求"进度只认 state.json"，于是 coder 照 text 写码、
  // 门禁判不了、CR 没有对照物。文档层严格、状态层空着，是这套 harness 最容易出的脱钩。
  //
  // 为什么拦 doing 而不是拦 pending：把 todo 写成 pending 是合法的（那正是写 acceptance
  // 的位置），而"每写一次进度就被拦"是 guard_state 已知的失效模式。拦进入 doing 这一刻，
  // 一个 TODO 只会被拦一次，补上就再也不会。
  //
  // 为什么放这里而不是 validateTodos：那个函数只收 todos 数组，看不到 meta 上的开关，
  // 要判就得改签名 + 改三个调用点。这里本来就有 full state、本来就在 hook 与 CI 两侧跑。
  if (meta.acceptance_required === true) {
    for (const t of state.todos || []) {
      if (!t || t.kind === 'decision') continue;
      if (t.status !== 'doing' && t.status !== 'completed' && t.status !== 'done') continue;
      const acc = typeof t.acceptance === 'string' ? t.acceptance.trim() : '';
      if (acc && !ACCEPTANCE_PLACEHOLDER_RE.test(acc)) continue;
      const waived = typeof t.acceptance_waived === 'string' ? t.acceptance_waived.trim() : '';
      if (waived) continue;
      failures.push({
        id: t.id || '(无 id)',
        rule: 'acceptance',
        reason:
          '缺 acceptance（这次改动怎么算对的预期）——它逐字取自 WBS 的「验收标准」列，' +
          '不要按实现重写一遍，那等于把实现当期望。确实还定不出来（探索性改动）就写 ' +
          'acceptance_waived 说明理由，那句话本身会被 CR 读到',
      });
    }
  }

  if (type === 'feature') return failures;

  const related = meta.related_task;
  if (!related || typeof related !== 'string') {
    failures.push({ id: '(task)', rule: 'trace', reason: 'change/bugfix 任务缺 related_task（未关联原任务或发现来源，追溯链无从建立）' });
  } else if (/^[a-z][a-z0-9-]*:[A-Za-z0-9._/-]{1,64}$/.test(related)) {
    // 外部来源（feishu:<单号>，task-loop 剖面 B）：锚在 meta.remote_id 而非 .ai/tasks/。
    // 校验降为"remote_id 与 related_task 前后一致"——两个地方各写各的等于没有锚。
    const r = meta.remote_id;
    const expect = /^([a-z][a-z0-9-]*):([A-Za-z0-9._/-]{1,64})$/.exec(related);
    if (!r || typeof r !== 'object' || r.source !== expect[1] || r.id !== expect[2]) {
      failures.push({ id: '(task)', rule: 'trace', reason: `外部来源锚不一致：related_task=${related} 与 meta.remote_id（${JSON.stringify(r)}）对不上——回写找不到平台实例` });
    }
  } else if (!existsSync(join(repo, '.ai/tasks', related, 'state.json'))) {
    // init 建档时验证过一次，但 meta 之后可以被改写——每次落盘都复核，防关联被改断。
    failures.push({ id: '(task)', rule: 'trace', reason: `关联任务不存在：${related}（related_task 被改错或原任务已删，追溯链断裂）` });
  }

  if (state.stage !== 'done') return failures;

  const ids = meta.affected_ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.some((x) => typeof x !== 'string' || !x.trim())) {
    failures.push({
      id: '(task)',
      rule: 'trace',
      reason: '完成态的 change/bugfix 必须在 meta.affected_ids 列出受影响需求/模块 ID（空数组 = 影响分析没做）',
    });
  }

  if (type === 'change') {
    const baseline = meta.baseline;
    if (!baseline || typeof baseline !== 'string') {
      failures.push({ id: '(task)', rule: 'trace', reason: 'change 任务缺 baseline（需求基线必须是 commit hash，不锚定的关联会两头漂移）' });
    } else if (!COMMIT_HASH_RE.test(baseline)) {
      failures.push({ id: '(task)', rule: 'trace', reason: `baseline 必须是 7-40 位 commit hash（RS 是活文档，${JSON.stringify(baseline)} 这种形态机器验证不了，等于没锚）` });
    } else if (isGitRepo(repo) && git(repo, ['cat-file', '-e', `${baseline}^{commit}`]) === null) {
      failures.push({ id: '(task)', rule: 'trace', reason: `baseline ${baseline} 在仓库历史里不存在（commit 拼错或来自别的仓库）` });
    }
    if (!CHANGE_TIERS.includes(meta.change_tier)) {
      failures.push({
        id: '(task)',
        rule: 'trace',
        reason: `完成态的 change 必须在 meta.change_tier 标注影响档位（1=文案/展示 2=局部行为 3=契约/跨栈，合法值：${CHANGE_TIERS.join(' / ')}）`,
      });
    }
  }

  if (type === 'bugfix') {
    const regressions = (state.todos || []).filter(
      (t) => t && t.kind === 'regression' && (t.status === 'completed' || t.status === 'done')
    );
    if (regressions.length === 0) {
      failures.push({
        id: '(task)',
        rule: 'trace',
        reason: '完成态的 bugfix 必须有 kind="regression" 且已完成的复现测试 TODO（先复现再修复，缺它等于口头声称修好了）',
      });
    }
    for (const t of regressions) {
      const fail = checkRedLog(t, repo);
      if (fail) failures.push({ id: t.id || '(无 id)', rule: 'trace', reason: fail });
    }
  }

  return failures;
}

/** 红灯日志：修复前的失败运行记录。机器判存在性与形态，"是不是真跑出来的"归 CR。 */
function checkRedLog(todo, repo) {
  const p = todo.red_log_path;
  if (!p || typeof p !== 'string') {
    return '回归测试 TODO 缺 red_log_path（修复前必须留一次失败运行的红灯日志，格式同 verify-run.sh）';
  }
  const abs = resolve(repo, p);
  if (!existsSync(abs)) return `红灯日志不存在：${p}`;
  const code = parseExitCode(readHead(abs));
  if (code === null) return `红灯日志缺少 exit_code 头：${p}（格式见 scripts/verify-run.sh）`;
  if (code === 0) return `红灯日志 exit_code=0 —— 修复前的复现运行必须是失败（红灯），exit 0 说明这不是复现记录`;
  if (gitTracked(repo, p) === false) return `红灯日志未入库：${p}（证据必须随代码提交）`;
  return null;
}

export function formatFailures(failures) {
  return failures.map((f) => `  [${f.rule}] ${f.id} — ${f.reason}`).join('\n');
}

/** 读 hook 的 stdin JSON；解析失败返回 null（由调用方决定 fail-open 还是 closed）。 */
export function readStdinJson() {
  try {
    const raw = readFileSync(0, 'utf8');
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** 找 repo 根：以 cwd 为准，CI 从仓库根执行。hook 请用 REPO_ROOT。 */
export function repoRoot() {
  return process.cwd();
}

/**
 * 列出证据日志：`.ai/verify/*.log` 与 `.ai/verify/<task>/*.log`，**只这两层**。
 *
 * 为什么单独抽一个函数：R6 把日志按任务分目录之后，三个读取方（doctor 的性能预算、
 * architect-check 的 F5 耗时趋势、verify-rotate 的轮转）各自 `readdir` 一遍就会
 * 各漏各的——实测里漏读的表现是"分母变小、结论照旧"，没有任何判据会红。
 *
 * 为什么只扫两层：证据目录的形态是 `verify/<task>/<id>.log`，再深一层就不是这套
 * 约定写的了；无限递归会把别人误放到 .ai/verify 里的临时目录一并算成证据。
 */
export function listEvidenceLogs(repo) {
  const root = join(repo, '.ai/verify');
  const out = [];
  if (!existsSync(root)) return out;
  const pushLogs = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) if (e.isFile() && e.name.endsWith('.log')) out.push(join(dir, e.name));
  };
  pushLogs(root);
  let dirs = [];
  try {
    dirs = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(root, e.name));
  } catch {
    dirs = [];
  }
  for (const d of dirs) pushLogs(d);
  return out;
}
