/**
 * state 子命令（方案 R4）：**state.json 只由程序写**。
 *
 * 起因（复盘可查两次）：state.json 靠 agent 用 Write/Edit 全量手改，改过 60+ 次，
 * 锚点失效重试 5–6 次；模板只有 4 个固定小节，仍因标题和分隔符被打回。
 * 手改的问题不是"人写错了"，而是每一次写入都要重新声明整份文档——任何一次
 * 局部替换失败（锚点没命中、缩进被吃掉）都可能是静默的。
 *
 * 所以这里只有一条路：**读全量 → 在内存里改 → 校验 → 原子写**。锚点从根上消失。
 *
 * 三条设计要点（缺一条这件事就白做）：
 *
 * 1. **写前校验与 hook 同源**。直接调 hooks/lib/verify.mjs 的 checkStage /
 *    validateTodos / blockingGateChecks，不另写一套判据。否则会出现"CLI 能写、
 *    hook 不认"（或反过来）的第二套口径，那比手改更难查。
 *    只比较**新增**失败：存量 state 里的历史红不该拦住今天的写入（那是另一件事，
 *    归 doctor），但这次写入引入的每一条新失败都必须拦下来。
 *
 * 2. **`fmt` 固定键序**。meta → stage → stage_history → artifacts → todos →
 *    blockers → gate_result → deviations → known_issues。JSON 的键序是文件的一等
 *    内容：不固定的话，一次"只加了一个 TODO"的改动会在 diff 里重排整份文件，
 *    评审看不出真正变了什么。
 *    **stage_history 不排序**——它按时间追加，排序会把"先后"这条信息改掉。
 *    **blockers 不排序**——`blocker resolve <n>` 用序号指认，排序会让序号指向别人。
 *
 * 3. **原子写**。tmp + rename：进程中途被杀不会留下半份 state。并发的两个写入
 *    用文件锁串行化（`--` 与 CI 会同时跑同一任务的两条命令）。
 *
 * 动词清单（8 个）：todo add / todo done / gate / blocker add / blocker resolve /
 * issue add / wbs gen / fmt。用法见 `state --help`。
 */
import {
  readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync, statSync,
  openSync, closeSync, unlinkSync, renameSync,
} from 'node:fs';
import { join, resolve, dirname, relative, isAbsolute } from 'node:path';
import {
  migrate, checkStage, validateTodos, checkStageExit, checkRetroLanding, checkTaskTraceability,
  STAGE_CHAIN, GATE_SCOPES, GATE_VERDICTS, GATE_BASELINES,
  gateCheckBlocks, readHead, parseExitCode,
} from '../../../hooks/lib/verify.mjs';

const KEY_ORDER = [
  'meta', 'stage', 'stage_history', 'artifacts', 'todos',
  'blockers', 'gate_result', 'deviations', 'known_issues',
];

/* ------------------------------- 输出与用法 ------------------------------- */

const say = (m) => console.log(`[state] ${m}`);
const warn = (m) => console.error(`[state] ${m}`);

export function stateUsage(code = 64) {
  console.log(`用法（state.json 只由程序写，不要用编辑器改它）:
  node scripts/harness-cli.mjs state todo add <id> --text <做什么> [--stack <栈>] [--acceptance <可证伪的一句话>]
                                     [--files a,b] [--spec-ref fs#§4.1@<blob7>] [--depends-on T1,T2]
                                     [--risk HIGH|MEDIUM|LOW] [--skills backend,harness]
                                     [--expected-ms <预期耗时毫秒>] [--task <slug>]
  node scripts/harness-cli.mjs state todo done <id> --verify-log .ai/verify/T1.log
                                     --tests <pass|deferred|fail> --ooda <observe|orient|decide|act|audit>
                                     (--compile|--no-compile) (--feature-complete|--no-feature-complete)
                                     (--quality-clean|--no-quality-clean) [--task <slug>]
  node scripts/harness-cli.mjs state gate <名字> --scope diff|task|repo --verdict pass|fail|known|advisory
                                     [--baseline none|known_issues] [--blocking|--no-blocking]
                                     [--item <指纹>]... [--task <slug>]
  node scripts/harness-cli.mjs state blocker add --question <问题> [--options A,B] [--phase <阶段>]
                                     [--type decision|work] [--task <slug>]
  node scripts/harness-cli.mjs state blocker resolve <序号或B1> --decision <结论> --by <决策人> [--task <slug>]
  node scripts/harness-cli.mjs state issue add --fingerprint <rule|file|片段> --symptom <现象>
                                     [--owner-todo T1] [--resolution <结论>] [--task <slug>]
  node scripts/harness-cli.mjs state wbs gen --out docs/02-features/<x>.wbs.md [--task <slug>]
  node scripts/harness-cli.mjs state fmt [--task <slug>]

共同约定：
  --task 缺省读 HARNESS_TASK；只有一个任务目录时自动选它（多任务必须显式指定）。
  --expected-ms 声明这条 TODO 的预期耗时，由 verify-run 用来提醒"跑得比预期慢"。
  它**不是**超时上限、不中断命令、不改变证据的 exit_code——超了只是一条提示。
  写入前跑与 hook 同源的校验；**这次写入新引入的**失败会被拒（存量历史红不拦）。
  退出码：0 成功 / 1 被拒（校验不过、文件缺失、重复 id） / 3 无变化或已完成 / 64 用法错。`);
  process.exit(code);
}

/**
 * 拒绝写入用异常而不是 process.exit：**退出码会绕过 finally**，
 * 于是"被拒的那次写入"会留下一把永不释放的锁，下一个人看到的是"另一个进程正在写"。
 * 这类症状（拒绝 → 锁死）比被拒本身贵得多。
 */
class Refusal extends Error {
  constructor(msg, code = 1) {
    super(msg);
    this.code = code;
  }
}

const die = (m, code = 1) => { throw new Refusal(m, code); };

/* -------------------------------- 参数解析 -------------------------------- */

const VALUE = 'value';
const MULTI = 'multi';
const BOOL = 'bool';

/**
 * 严格解析：未知 flag 一律 usage。
 * harness-cli 的总解析器不接 `state`（它的动词是两段式，且 flag 按动词不同），
 * 但"拼错的 flag 必须报错、不能被静默吞掉"这条规矩在这里要重新成立一次——
 * `--test pass` 拼错成 `--tests` 之外的东西，如果被忽略，写进 state 的 audit 就是假的。
 */
function parseTokens(tokens, spec) {
  const flags = new Map();
  const positional = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--help' || t === '-h') stateUsage(0);
    if (!t.startsWith('--')) { positional.push(t); continue; }
    const key = t.slice(2);
    const kind = spec[key];
    if (!kind) die(`未知 flag：${t}（state ${spec.__verb || ''} 不接受它）`, 64);
    if (kind === BOOL) { flags.set(key, true); continue; }
    const v = tokens[++i];
    if (v === undefined || v.startsWith('--')) die(`${t} 需要一个值`, 64);
    if (kind === MULTI) {
      if (!flags.has(key)) flags.set(key, []);
      flags.get(key).push(v);
    } else {
      flags.set(key, v);
    }
  }
  return {
    positional,
    has: (k) => flags.has(k),
    get: (k, d = undefined) => (flags.has(k) ? flags.get(k) : d),
    all: (k) => flags.get(k) || [],
  };
}

/* --------------------------------- 读与写 --------------------------------- */

function taskSlug(root, explicit) {
  const dir = join(root, '.ai/tasks');
  if (explicit) return explicit;
  const env = (process.env.HARNESS_TASK || '').trim();
  if (env) return env;
  const names = existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
    : [];
  if (names.length === 1) return names[0];
  if (!names.length) die(`找不到任何任务目录（${relative(process.cwd(), dir) || dir}）—— 先建任务（init），或用 --task 指定`, 1);
  die(`有 ${names.length} 个任务，必须用 --task <slug> 指定（不用"最近修改的那个"当默认：写错任务的代价比多打一个参数高得多）`, 64);
}

const statePathOf = (root, slug) => join(root, '.ai/tasks', slug, 'state.json');

function loadState(root, slug) {
  const p = statePathOf(root, slug);
  if (!existsSync(p)) die(`${relative(root, p)} 不存在 —— 先建任务，或用 --task 指定别的任务`, 1);
  const raw = readFileSync(p, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    die(`${relative(root, p)} 不是合法 JSON（${e.message}）—— 这份状态已经坏了，先手工修好再用 CLI 写`, 1);
  }
  // 迁移只用于校验视图与写入：磁盘上的老 state 会因为这次写入升级到当前版本，
  // 这是有意的——写入口就是升级点，否则每份老 state 永远停在 v1 靠内存补默认值。
  const { state } = migrate(parsed);
  return { path: p, state, raw };
}

const cmpId = (a, b) => String(a || '').localeCompare(String(b || ''), 'en', { numeric: true, sensitivity: 'base' });

/**
 * 规范化：固定键序 + 稳定排序。**只动顺序，不动内容**——所以它对"写入"和
 * "fmt" 是同一条路径，不存在"fmt 之后判据变了"这种事。
 */
export function canonicalize(state) {
  const out = {};
  for (const k of KEY_ORDER) if (state[k] !== undefined) out[k] = state[k];
  // 未知字段保留在末尾：静默丢弃 = 把别人写的东西吃掉，比不排序危险得多。
  for (const k of Object.keys(state)) if (!(k in out)) out[k] = state[k];
  if (Array.isArray(out.todos)) out.todos = out.todos.slice().sort((a, b) => cmpId(a && a.id, b && b.id));
  if (Array.isArray(out.known_issues)) {
    out.known_issues = out.known_issues.slice().sort((a, b) => cmpId(a && a.id, b && b.id));
  }
  return out;
}

const serialize = (state) => `${JSON.stringify(canonicalize(state), null, 2)}\n`;

/**
 * 原子写。**锁的粒度是"整段读-改-写"，不是"写"**——这点踩过一次：
 * 只在 rename 前后加锁，两个并发 `todo add` 各读到同一份旧 state，后写的把先写的
 * 那条 TODO 静默吞掉（实测 T2 消失，文件仍是合法 JSON，没有任何判据会红）。
 * 原子性解决"半份文件"，不解决"丢失更新"；后者只能靠锁住读。
 */
function saveState(p, state) {
  const body = serialize(state);
  const tmp = `${p}.harness-tmp-${process.pid}`;
  writeFileSync(tmp, body);
  renameSync(tmp, p);
}

function lockPathOf(root, slug) {
  return join(root, '.ai/locks', `state-${slug}.lock`);
}

function withLock(lock, fn) {
  acquire(lock);
  try {
    return fn();
  } finally {
    release(lock);
  }
}

/** 同步 sleep：这里不能 await（整条调用链是同步的），也不能 sleep 子进程（多一个依赖）。 */
function pauseMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch { /* 环境不支持就空转，靠重试次数兜底 */ }
}

function acquire(lock, waitMs = 3000) {
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(lock, 'wx');
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // 陈旧锁：持锁进程被杀时锁文件会留着。10s 是"任何一次写入都远用不到"的量级；
      // 接管时必须说出来——悄悄接管和悄悄死锁一样难查。
      let age = 0;
      try { age = Date.now() - statSync(lock).mtimeMs; } catch { continue; }
      if (age > 10_000) {
        warn(`接管陈旧锁（${relative(process.cwd(), lock)} 已 ${Math.round(age / 1000)}s 未释放，多半是上次进程被杀）`);
        try { unlinkSync(lock); } catch { /* 别人先删了 */ }
        continue;
      }
      if (Date.now() > until) die(`另一个进程正在写 state.json（锁：${relative(process.cwd(), lock)}）—— 稍后重试`, 3);
      pauseMs(40);
    }
  }
}

function release(lock) {
  try { unlinkSync(lock); } catch { /* 已经不在了 */ }
}

/* ------------------------------- 写前校验 ------------------------------- */

const failureKey = (f) => `${f.id || ''}|${f.rule || ''}|${f.reason || ''}`;

/**
 * 只拦"这次写入新引入的"失败。
 *
 * 为什么不整体判红：存量 state 里有历史遗留的判据不满足（那正是 doctor 要报的东西）。
 * 一次 `todo add` 顺带把它们全部翻出来挡住，人就学会绕过 CLI —— 于是回到手改。
 * 但新引入的每一条都必须拦：那是这次写入造成的，不是别人的历史债。
 */
function guardWrite(root, before, after, extra = () => []) {
  const old = new Set(allFailures(before, root).map(failureKey));
  const fresh = allFailures(after, root).concat(extra(after)).filter((f) => !old.has(failureKey(f)));
  if (fresh.length) {
    console.error('[state] 拒绝写入 —— 这次改动会引入新的判据失败：');
    for (const f of fresh.slice(0, 8)) console.error(`  · [${f.id}] ${f.reason}`);
    if (fresh.length > 8) console.error(`  … 另有 ${fresh.length - 8} 条`);
    process.exit(1);
  }
}

function allFailures(state, root) {
  const todos = state.todos || [];
  const out = [...checkStage(state), ...validateTodos(todos, root, { mode: 'local' })];
  if (state.stage === 'done') {
    out.push(...checkStageExit(state, root));
    out.push(...checkRetroLanding(state, root));
  }
  out.push(...checkTaskTraceability(state, root));
  // 重复 id 是 guard_state 的写入条件（证据日志按 id 命名，重复即互相覆盖）。
  // 这里补一条是为了让"CLI 写进去的东西 hook 一定接受"，否则两条入口的判据又分叉了。
  const ids = todos.map((t) => t && t.id).filter(Boolean);
  const dup = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
  if (dup.length) out.push({ id: '(task)', rule: 'id', reason: `TODO id 重复：${dup.join('、')}（证据会互相覆盖）` });
  return out;
}

/* --------------------------------- 动词 --------------------------------- */

const V = {
  'todo add': {
    spec: {
      __verb: 'todo add', task: VALUE, text: VALUE, stack: VALUE, acceptance: VALUE, files: VALUE,
      'spec-ref': VALUE, 'depends-on': VALUE, risk: VALUE, skills: VALUE, 'expected-ms': VALUE,
      'no-acceptance': BOOL,
    },
    run(ctx, t) {
      const { state } = ctx;
      const [id] = t.positional;
      if (!id) die('todo add 需要 <id>（如 T1 / V1）', 64);
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) die(`id 只能用字母/数字/._-，收到：${id}（它会变成证据日志的文件名）`, 64);
      const text = t.get('text');
      if (!text) die('todo add 需要 --text <做什么>', 64);
      if ((state.todos || []).some((x) => x && x.id === id)) die(`TODO ${id} 已存在 —— 改它用 todo done，不要重复添加（重复 id 会让证据日志互相覆盖）`, 1);

      const files = (t.get('files') || '').split(',').map((s) => s.trim()).filter(Boolean);
      const skills = (t.get('skills') || '').split(',').map((s) => s.trim()).filter(Boolean);
      const deps = (t.get('depends-on') || '').split(',').map((s) => s.trim()).filter(Boolean);
      for (const d of deps) {
        if (!(state.todos || []).some((x) => x && x.id === d)) die(`--depends-on 指向不存在的 TODO：${d}`, 1);
      }
      // 预期耗时是"声明"而不是"上限"：verify-run 拿它判"跑得比预期慢"，
      // 超了只提示、不中断、不改 exit_code。所以这里只要求是个正整数，
      // 不强制必填——没声明的任务保持旧行为（只和 .ai/perf/baseline.json 比）。
      let expectedMs = null;
      if (t.has('expected-ms')) {
        const rawMs = String(t.get('expected-ms')).trim();
        if (!/^[1-9]\d{0,8}$/.test(rawMs)) {
          die(`--expected-ms 需要正整数毫秒（1..999999999），收到：${rawMs || '(空)'}——不要带单位，120s 写 120000`, 64);
        }
        expectedMs = Number(rawMs);
      }
      const todo = {
        id,
        stack: t.get('stack') || null,
        status: 'pending',
        text,
        acceptance: t.has('no-acceptance') ? null : (t.get('acceptance') || null),
        ooda_stage: 'observe',
        files,
        required_skills: skills,
        audit: {},
        verify: null,
      };
      if (t.get('spec-ref')) todo.spec_ref = t.get('spec-ref');
      if (deps.length) todo.depends_on = deps;
      if (t.get('risk')) todo.risk = t.get('risk');
      if (expectedMs !== null) todo.expected_ms = expectedMs;
      state.todos = (state.todos || []).concat([todo]);
      return `新增 TODO ${id}（${state.todos.length} 条）`;
    },
  },

  'todo done': {
    spec: {
      __verb: 'todo done', task: VALUE, 'verify-log': VALUE, tests: VALUE, ooda: VALUE,
      compile: BOOL, 'no-compile': BOOL, 'feature-complete': BOOL, 'no-feature-complete': BOOL,
      'quality-clean': BOOL, 'no-quality-clean': BOOL,
    },
    run(ctx, t) {
      const { state, root } = ctx;
      const [id] = t.positional;
      if (!id) die('todo done 需要 <id>', 64);
      const todo = (state.todos || []).find((x) => x && x.id === id);
      if (!todo) die(`没有 TODO ${id}（先用 state todo add 建它）`, 1);
      if (todo.status === 'completed' || todo.status === 'done') die(`TODO ${id} 已是完成态 —— 重跑证据请先 state todo add 一条新的，或直接改 verify 字段的需求走评审`, 3);

      const logPath = t.get('verify-log');
      if (!logPath) die('todo done 必须给 --verify-log：没有证据的完成态就是自我声明', 64);
      const rel = String(logPath).replace(/^\.\//, '');
      if (isAbsolute(rel) || rel.split('/').includes('..')) die(`--verify-log 必须是仓库内相对路径，收到：${logPath}`, 64);
      if (!rel.startsWith('.ai/verify/')) die(`--verify-log 必须落在 .ai/verify/ 下（证据只有一处可查），收到：${rel}`, 64);
      const abs = resolve(root, rel);
      if (!existsSync(abs)) die(`证据日志不存在：${rel}（先用 scripts/verify-run.sh 真跑一次）`, 1);
      const head = readHead(abs);
      const code = parseExitCode(head);
      if (code === null) die(`${rel} 缺少 exit_code 头 —— 这份文件不是 verify-run 产出的证据`, 1);
      if (code !== 0) die(`${rel} 的 exit_code = ${code}，不是 0 —— 红的日志不能当完成证据`, 1);

      const tests = t.get('tests');
      if (!tests) die('todo done 需要 --tests <pass|deferred|fail>（audit 四项一项都不能省）', 64);
      const ooda = t.get('ooda');
      if (!ooda) die('todo done 需要 --ooda <observe|orient|decide|act|audit>', 64);
      const tri = (name) => {
        if (t.has(name)) return true;
        if (t.has(`no-${name}`)) return false;
        die(`todo done 需要显式给 --${name} 或 --no-${name}（缺省值会让"没检查"和"检查过但没写"长得一样）`, 64);
        return false;
      };

      todo.status = 'completed';
      todo.ooda_stage = ooda;
      todo.audit = {
        ...(todo.audit || {}),
        compile: tri('compile'),
        tests,
        feature_complete: tri('feature-complete'),
        quality_clean: tri('quality-clean'),
      };
      todo.verify = { log_path: rel, exit_code: code, ts: nowIso() };
      // 完成一项 = 天然的阶段小结点。上下文将满时最贵的信息不是"还剩几项"，
      // 而是"已经确认了什么、下一步从哪接"——那属于 handoff，不属于 state。
      // 这里只说一句，不生成、不代写：记忆是模型的活，harness 只负责在正确的时候提。
      const left = (state.todos || []).filter(
        (x) => x && x.id !== id && x.status !== 'completed' && x.status !== 'done'
      ).length;
      const hint = left
        ? `\n[state] 还剩 ${left} 项；若本段上下文已过大半，先更新 .ai/tasks/${ctx.slug}/handoff.md（已确认事实 / 未决问题 / 下一步 / 关键文件行号），再继续。`
        : '';
      return `${id} → completed（证据 ${rel}）${hint}`;
    },
  },

  gate: {
    spec: {
      __verb: 'gate', task: VALUE, scope: VALUE, verdict: VALUE, baseline: VALUE,
      blocking: BOOL, 'no-blocking': BOOL, item: MULTI,
    },
    run(ctx, t) {
      const { state, root } = ctx;
      const [name] = t.positional;
      if (!name) die('gate 需要 <名字>（如 code_review_blockers）', 64);
      const scope = t.get('scope');
      if (scope && !GATE_SCOPES.includes(scope)) die(`--scope 只能是 ${GATE_SCOPES.join('|')}，收到：${scope}`, 64);
      const baseline = t.get('baseline') || 'none';
      if (!GATE_BASELINES.includes(baseline)) die(`--baseline 只能是 ${GATE_BASELINES.join('|')}，收到：${baseline}`, 64);

      // 指纹匹配：命中 known_issues 的条目算 known（不阻断，但仍计数），
      // 没命中的一律 fail。这条把 "已登记的旧问题" 与 "本次新问题" 分开——
      // 旧口径下前者让清零永远不可能，于是整条门禁被人忽略。
      const known = new Set((state.known_issues || []).map((k) => k && k.fingerprint).filter(Boolean));
      const items = t.all('item').map((fp) => ({ fingerprint: fp, verdict: known.has(fp) ? 'known' : 'fail' }));
      const unmatched = items.filter((i) => i.verdict === 'fail');

      let verdict = t.get('verdict') || null;
      if (!verdict) {
        if (items.length) verdict = unmatched.length ? 'fail' : 'known';
        else die('gate 需要 --verdict（或给 --item 让命中情况推导结论）', 64);
      }
      if (!GATE_VERDICTS.includes(verdict)) die(`--verdict 只能是 ${GATE_VERDICTS.join('|')}，收到：${verdict}`, 64);
      // 声明了 fail 却只列命中项 = 结论与证据打架；这种矛盾不能静默落盘。
      if (verdict === 'fail' && items.length && !unmatched.length) {
        die('--verdict fail 但所有 --item 都命中已知问题 —— 要么改 verdict，要么把新问题也列出来（结论与证据不能互相打脸）', 1);
      }
      const blocking = t.has('no-blocking') ? false : true;

      const entry = { name, scope: scope || null, baseline, verdict, blocking, at: nowIso() };
      if (items.length) entry.items = items;
      const prev = (state.gate_result && Array.isArray(state.gate_result.checks)) ? state.gate_result.checks : [];
      // 同名门禁重跑 = 覆盖上一次结论，不追加：追加会让"最后一次到底怎么判的"看不出来。
      const checks = prev.filter((c) => !(c && c.name === name)).concat([entry]).map((c) => {
        // pass 保留为"是否阻断本题"的布尔：老的读法（stageGate / 人眼）仍然成立。
        return { ...c, pass: !gateCheckBlocks(c) };
      });
      state.gate_result = { stage: state.stage, last_check: nowIso(), checks };

      const blocked = gateCheckBlocks(entry);
      return `${name}: ${verdict}（scope=${entry.scope || 'diff'}，${blocked ? '阻断' : '不阻断'}）`
        + (items.length ? `，列入 ${items.length} 项（命中已知 ${items.length - unmatched.length}）` : '');
    },
  },

  'blocker add': {
    spec: {
      __verb: 'blocker add', task: VALUE, question: VALUE, options: VALUE, phase: VALUE,
      type: VALUE, id: VALUE,
    },
    run(ctx, t) {
      const { state } = ctx;
      const question = t.get('question');
      if (!question) die('blocker add 需要 --question <问题>', 64);
      const list = state.blockers || [];
      if (list.some((b) => b && String(b.question || '').trim() === question.trim() && !b.resolved)) {
        die('同一个问题已经登记且未决 —— 重复登记会让"到底几个待决"答不出来', 1);
      }
      const phase = t.get('phase') || 'impl';
      if (!STAGE_CHAIN.includes(phase)) die(`--phase 只能是 ${STAGE_CHAIN.join('|')}，收到：${phase}`, 64);
      const type = t.get('type') || 'decision';
      if (!['decision', 'work'].includes(type)) die(`--type 只能是 decision|work，收到：${type}`, 64);
      const id = t.get('id') || `B${list.length + 1}`;
      if (list.some((b) => b && b.id === id)) die(`blocker ${id} 已存在`, 1);
      const options = (t.get('options') || '').split(',').map((s) => s.trim()).filter(Boolean);
      state.blockers = list.concat([{
        id,
        type,
        blocks_phase: phase,
        question,
        options,
        raised_at: nowIso(),
        resolved: false,
        resolved_at: null,
        resolved_by: null,
        decision: null,
      }]);
      return `登记 ${id}（最晚在 ${phase} 前定）`;
    },
  },

  'blocker resolve': {
    spec: { __verb: 'blocker resolve', task: VALUE, decision: VALUE, by: VALUE },
    run(ctx, t) {
      const { state } = ctx;
      const [which] = t.positional;
      if (!which) die('blocker resolve 需要 <序号或 B1>', 64);
      const list = state.blockers || [];
      const idx = /^\d+$/.test(which)
        ? Number(which) - 1
        : list.findIndex((b) => b && b.id === which);
      const b = list[idx];
      if (!b) die(`没有这条 blocker：${which}（共 ${list.length} 条）`, 1);
      if (b.resolved) die(`${b.id || which} 已是 resolved —— 改结论要留痕，不要覆盖（重开一条并说明原委）`, 3);
      const decision = t.get('decision');
      const by = (t.get('by') || '').trim();
      if (!decision) die('blocker resolve 需要 --decision <结论>', 64);
      if (!by) die('blocker resolve 需要 --by <决策人>：无记名结论等于没有结论', 64);
      b.resolved = true;
      b.resolved_at = nowIso();
      b.resolved_by = by;
      b.decision = decision;
      return `${b.id || which} 已决：${decision}（${by}）`;
    },
  },

  'issue add': {
    spec: {
      __verb: 'issue add', task: VALUE, fingerprint: VALUE, symptom: VALUE, 'owner-todo': VALUE,
      resolution: VALUE, id: VALUE,
    },
    run(ctx, t) {
      const { state } = ctx;
      const fp = t.get('fingerprint');
      const symptom = t.get('symptom');
      if (!fp) die('issue add 需要 --fingerprint（rule|file|规范化片段，命中它才算"已知"）', 64);
      if (!symptom) die('issue add 需要 --symptom <现象>', 64);
      const list = state.known_issues || [];
      if (list.some((k) => k && k.fingerprint === fp)) die(`指纹已登记：${fp} —— 同一问题登记两次会让统计翻倍`, 1);
      const id = t.get('id') || `KI${list.length + 1}`;
      const entry = {
        id, fingerprint: fp, symptom,
        owner_todo: t.get('owner-todo') || null,
        resolution: t.get('resolution') || null,
        raised_at: nowIso(),
      };
      state.known_issues = list.concat([entry]);
      return `登记 ${id}（${fp}）`;
    },
  },

  'wbs gen': {
    spec: { __verb: 'wbs gen', task: VALUE, out: VALUE },
    run(ctx, t) {
      const { state, root } = ctx;
      const out = t.get('out');
      if (!out) die('wbs gen 需要 --out docs/02-features/<x>.wbs.md', 64);
      const rel = String(out).replace(/^\.\//, '');
      if (isAbsolute(rel) || rel.split('/').includes('..')) die(`--out 必须是仓库内相对路径，收到：${out}`, 64);
      if (!/^docs\//.test(rel)) die(`--out 必须在 docs/ 下（WBS 是交付文档，不是散落文件），收到：${rel}`, 64);
      if (!rel.endsWith('.wbs.md')) die(`--out 必须以 .wbs.md 结尾（doc_completeness 按后缀找它），收到：${rel}`, 64);

      const text = renderWbs(state, root);
      const abs = resolve(root, rel);
      const prev = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
      if (prev === text) return { msg: `${rel} 已是最新（无改动）`, code: 3 };
      mkdirSync(dirname(abs), { recursive: true });
      const tmp = `${abs}.harness-tmp-${process.pid}`;
      writeFileSync(tmp, text);
      renameSync(tmp, abs);
      const gaps = wbsGaps(state);
      if (gaps.length) warn(`注意：${gaps.length} 行缺 spec_ref / 验收标准（${gaps.slice(0, 4).join('、')}${gaps.length > 4 ? '…' : ''}）—— 生成器只投影 state，不会编造设计出处；doc_completeness 会因此判不过`);
      return `已生成 ${rel}（${(state.todos || []).length} 行）`;
    },
  },

  fmt: {
    spec: { __verb: 'fmt', task: VALUE },
    run(ctx) {
      const { state } = ctx;
      return `${state.todos ? state.todos.length : 0} 条 TODO，键序已固定`;
    },
  },
};

/* --------------------------------- WBS 渲染 --------------------------------- */

const cell = (s) => String(s === null || s === undefined || s === '' ? '—' : s).replace(/\|/g, '\\|').replace(/\n/g, ' ');

function wbsGaps(state) {
  const gaps = [];
  for (const todo of state.todos || []) {
    if (!todo || !todo.id) continue;
    if (!todo.acceptance) gaps.push(`${todo.id} 无验收标准`);
    else if (!todo.spec_ref) gaps.push(`${todo.id} 无 spec_ref`);
  }
  return gaps;
}

/**
 * WBS 是 state.todos 的**视图**，不是第二份事实源。
 *
 * 这一条是 R4 里最容易被忽略、但收益最大的一处：复盘里"章节标题和分隔符被打回"
 * 出现过多次，根因是同一份任务清单被写了两遍（state 与 WBS），而两遍总有先后。
 * 现在只有 state 是事实，WBS 由它渲染，模板的 4 个章节固定下来不再由人生成。
 *
 * spec_ref 只从 state 取，**不猜**：没有就写 —，并告警。
 * 生成器编一个 `fs#§1` 出来，等于亲手制造"悬空任务"——那正是这一列要防的东西。
 */
function renderWbs(state, root) {
  const slug = (state.meta && state.meta.task) || 'task';
  const todos = (state.todos || []).filter((t) => t && t.id);
  const rows = todos.map((t) => `| ${cell(t.id)} | ${cell(t.stack)} | ${cell(t.text || t.title)} | ${cell(t.acceptance)} | ${cell(t.spec_ref)} | ${cell((t.depends_on || []).join(', '))} | ${cell(t.risk)} | ${cell((t.required_skills || []).join(', '))} |`);

  const edges = [];
  for (const t of todos) for (const d of t.depends_on || []) edges.push(`${d} ──→ ${t.id}`);
  const topology = edges.length
    ? ['```text', ...edges, '```'].join('\n')
    : '_无跨任务依赖（全部叶子互相独立）_';

  const verifies = todos.filter((t) => /^V\d/i.test(t.id) || t.kind === 'verify' || /^统一验证/.test(String(t.text || '')));
  const verifyRows = verifies.length
    ? verifies.map((t) => `| ${cell(t.stack)} | ${cell(t.id)} | 本需求全部 ${cell(t.stack)} TODO | ${cell(t.command || t.cmd || '<见该 TODO 的 verify 日志>')} |`)
    : ['| — | — | — | 未登记统一验证 TODO：没有它，"全绿"这句话没有落点 |'];

  const template = join(root, 'templates/WBS-任务拆分.md');
  let caveats = '_（模板未找到：templates/WBS-任务拆分.md）_';
  if (existsSync(template)) {
    const m = readFileSync(template, 'utf8').match(/^##\s*4[^\n]*\n([\s\S]*?)$/m);
    if (m) caveats = m[1].trim();
  }

  return `# WBS-${slug}

> 由 \`harness-cli state wbs gen\` 从 \`state.todos\` 渲染 —— **这是视图，不是事实源**。
> 要改任务清单，改 state（\`state todo add\` / \`state fmt\`），再重新渲染；手改本文件会在下次渲染时丢失。
> 本文件不带生成时间：带了就不再幂等（每次渲染都产生一个 diff），而"这次渲染过没有"用 mtime 或 git 就能答。

## 1 拆分树

| id | 栈 | 任务 | 验收标准 | spec_ref | depends_on | 风险级 | required_skills |
|---|---|---|---|---|---|---|---|
${rows.length ? rows.join('\n') : '| — | — | — | — | — | — | — | — |'}

## 2 依赖拓扑

${topology}

## 3 统一验证收口

| 栈 | 验证 TODO | 覆盖范围 | 命令 |
|---|---|---|---|
${verifyRows.join('\n')}

## 4 不作数的情况

${caveats}
`;
}

/* -------------------------------- 入口 -------------------------------- */

function nowIso() {
  return new Date().toISOString().replace(/\.\d+Z$/, 'Z');
}

export function cmdState(root, argv) {
  try {
    return runState(root, argv);
  } catch (e) {
    if (e instanceof Refusal) {
      console.error(`[state] ${e.message}`);
      return e.code;
    }
    throw e;
  }
}

function runState(root, argv) {
  if (!argv.length) stateUsage(64);
  // `state --help` 是第一个 token 就是 flag 的形态，走不到 parseTokens（那里才认 --help）。
  // 不单独判的话，帮助命令会报"不认识的动词：--help"——一个连怎么用都要猜的命令。
  if (argv[0] === '--help' || argv[0] === '-h') stateUsage(0);
  const verb = argv[0];
  const sub = argv[1] && !argv[1].startsWith('--') ? argv[1] : null;
  const key = sub && V[`${verb} ${sub}`] ? `${verb} ${sub}` : (V[verb] ? verb : null);
  if (!key) {
    die(`不认识的动词：${argv.slice(0, 2).join(' ')}`, 64);
  }
  const tokens = sub && V[`${verb} ${sub}`] ? argv.slice(2) : argv.slice(1);
  const t = parseTokens(tokens, V[key].spec);
  const slug = taskSlug(root, t.get('task'));
  const lock = lockPathOf(root, slug);
  mkdirSync(dirname(lock), { recursive: true });

  return withLock(lock, () => {
    const { path, state, raw } = loadState(root, slug);
    // 深拷贝当基线：run() 就地改 state，比较必须拿"改之前"的那一份。
    const before = JSON.parse(JSON.stringify(state));

    const out = V[key].run({ state, root, slug }, t);
    const msg = typeof out === 'string' ? out : out.msg;
    const code = typeof out === 'string' ? 0 : (out.code || 0);

    // fmt 是唯一允许"内容不变、只改顺序"的动词，但校验仍然照跑：
    // 规范化不应该让任何判据从过变不过（它只动顺序），所以这里用同一把尺量一次。
    guardWrite(root, before, state);
    saveState(path, state);
    if (key === 'fmt') {
      // 判"有没有变"要比**磁盘原文**与规范化后的文本。拿 canonical(before) 去比
      // 会把"顺序换了但内容一样"判成无改动，于是 fmt 永远不写盘——一个原地打转的命令。
      const changed = raw !== serialize(state);
      say(changed ? `已规范化 ${relative(process.cwd(), path) || path}` : `${relative(process.cwd(), path) || path} 已是规范形态（无改动）`);
      return changed ? 0 : 3;
    }
    say(msg);
    return code;
  });
}
