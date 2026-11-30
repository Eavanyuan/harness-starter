#!/usr/bin/env node
/**
 * test-select —— 按**失败模式**选测试，不按引用闭包。
 *
 * 存在的理由（2026-11-29 复盘，R3）：
 *   改一个配置键，`TDAConfig` 被 337 个测试类引用，于是"相关测试"推导出 368 个类、
 *   约 1.17 万条用例，一轮 9 分钟，前后跑了 3 轮。
 *   问题不在测试跑得慢，在**选择模型错了**：影响面 ≠ 引用面。
 *   配置映射、常量、DTO 这类改动的失败模式是"应用起不来"，不是"某个断言挂了"——
 *   对它跑全部调用方断言，是用 9 分钟去验证一件 10 秒能验证的事。
 *
 * 三级策略（判据是路径与 diff 形状，不做 AST）：
 *   L0  只影响启动的改动（resources / *Config / *Constants / dto / enum）
 *       → 找一个会启动容器上下文的测试类当冒烟（Quarkus @QuarkusTest /
 *         Spring @SpringBootTest，按注解识别，不写死框架）；找不到就退成编译，
 *         并明写"未配置 smoke"——不假装验证过启动。
 *   L1  行为改动（service / controller / repository / 前端组件）
 *       → 只跑**直接引用该符号**的测试类，且受 maxClasses / maxCases 上限约束。
 *   L2  签名变更（diff 里出现 public/protected 方法签名）
 *       → 只有这一档才允许全量，因为调用点可能在任何地方。
 *
 * 超上限不是静默截断：按 changed-files 的 hash 做确定性抽样（同一次改动重跑结果一致），
 * 并在输出与证据头里写 `capped 40/368`——评审看得到"这是抽样通过"，人可以选择加跑。
 * 静默截断与静默失败是同一种病。
 *
 * 用法：
 *   node scripts/test-select.mjs --project backend --diff
 *   node scripts/test-select.mjs --project frontend --diff --json
 *   node scripts/test-select.mjs --project backend src/main/java/demo/Foo.java
 *
 * 退出码：0 出了计划（含 level=none，即无相关改动）/ 64 用法或配置错。
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { walk } from './lib/analyzer.mjs';
import { globToRe } from '../hooks/lib/glob.mjs';

const ROOT = resolve(process.cwd());

function die(msg) {
  console.error(`[test-select] ${msg}`);
  process.exit(64);
}

function git(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status === null ? 1 : r.status, out: String(r.stdout || ''), err: String(r.stderr || '') };
}

/* ------------------------------- 参数 ------------------------------- */

const argv = process.argv.slice(2);
const flags = new Set();
const positional = [];
let projectId = null;
// 带值开关的值不能被当成文件路径吞掉（`--project backend` 里的 backend 是 project id，
// 不是改动文件——第一版就是这么把 "backend" 当成唯一改动的，输出 level=none 时还看着挺正常）。
const VALUE_FLAGS = new Set(['--project', '--base']);
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (VALUE_FLAGS.has(a)) {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) die(`${a} 需要一个值`);
    if (a === '--project') projectId = v;
    i += 1;
    continue;
  }
  if (a.startsWith('--')) { flags.add(a); continue; }
  positional.push(a);
}
const JSON_OUT = flags.has('--json');
if (!projectId) die('缺 --project <id>。可选值见 harness.config.json 的 projects[].id');

const cfgPath = join(ROOT, 'harness.config.json');
if (!existsSync(cfgPath)) die(`找不到 ${cfgPath}——请在装了 harness 的仓库根目录跑`);
let cfg;
try {
  cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
} catch (e) {
  die(`harness.config.json 无法解析：${e.message}`);
}
const projects = Array.isArray(cfg.projects) ? cfg.projects : [];
const proj = projects.find((p) => p.id === projectId);
if (!proj) die(`没有 id 为 ${projectId} 的 project（现有：${projects.map((p) => p.id).join(' / ')}）`);
const projDir = resolve(ROOT, proj.dir || '.');

const sel = (cfg.gates && cfg.gates.testSelection) || {};
const MAX_CLASSES = Number(sel.maxClasses || 40);
const MAX_CASES = Number(sel.maxCases || 1500);

/**
 * 归属过滤：脏工作区里 166 个与本任务无关的改动会把"改动清单"变成噪音
 * （复盘原样：按 diff 工作的技能对任务文件零命中）。所以先按项目边界裁一遍。
 *
 * 边界取"模块根"而不是 srcGlob 的字面前缀：srcGlob 只指 src/main/java，用它当边界
 * 会把 src/main/resources 一并裁掉——而 `application.yml` 恰恰是最容易把应用改崩的文件。
 * 第一版就是这么写的，于是"改配置 → L0"这条主路径在测试里直接走不到。
 */
const srcRe = proj.srcGlob ? globToRe(proj.srcGlob) : null;
const moduleRoot = (() => {
  const g = String(proj.srcGlob || '');
  // 先取"通配符之前的固定前缀"，再把 /src/main/ 之后的部分切掉：
  //   mod/src/main/java/**/*.java       → mod/        （要连 src/main/resources 一起接住）
  //   tda-server/**/src/main/java/**    → tda-server/ （通配符夹在中间时不能按 /src/main/ 直接切，
  //                                                     否则会切出 tda-server/**/ 这种带 ** 的"前缀"）
  //   frontend/src/**/*.{ts,vue}        → frontend/src/
  const fixed = g.split(/[*?{]/)[0] || '';
  const cut = fixed.indexOf('/src/main/');
  return cut >= 0 ? fixed.slice(0, cut + 1) : fixed;
})();
function belongs(f) {
  if (srcRe && srcRe.test(f)) return true;
  if (moduleRoot && f.startsWith(moduleRoot)) return true;
  return false;
}

/* --------------------------- 改动清单 --------------------------- */

function changedFiles() {
  if (positional.length) return positional.map((p) => p.replace(/^\.\//, ''));
  if (!flags.has('--diff')) die('要么给文件路径，要么加 --diff（不做"猜你想跑什么"）');
  const d = git(projDir, ['diff', '--name-only', 'HEAD']);
  if (d.code !== 0) die(`git diff 失败（${projDir}）：${d.err.trim()}`);
  const u = git(projDir, ['ls-files', '--others', '--exclude-standard']);
  return [...d.out.split('\n'), ...u.out.split('\n')].map((s) => s.trim()).filter(Boolean);
}

/* --------------------------- 分类判据 --------------------------- */

// 顺序即优先级：先判"只影响启动"，再判行为，最后才看签名。
const L0_RULES = [
  [/\/src\/main\/resources\//, 'resources 改动（配置/映射）'],
  [/(^|\/)(application|bootstrap)[^/]*\.(ya?ml|properties)$/, '启动配置文件'],
  // 判据是**文件名结尾**，不是包含：TDAConfig.java 命中，ConfiguredHelper.java 不命中。
  // 第一版写成 `\/*{0,2}(Config|...)\.\w+$`（想表达 *Config.java 却把正则写坏了），
  // 于是 TDAConfig 落进 L1、候选 358 个类——正是这个工具要消灭的那个场景，被自己的判据请了回来。
  [/\/\w*(?:Config|Configuration|Properties|Constants?|Settings|Definition|Options)\.\w+$/, 'Config/常量类'],
  [/\/dto\//, 'DTO'],
  [/\/vo\//, 'VO'],
  [/\/enums?\//, '枚举'],
  [/\/\w*Enum\.\w+$/, '枚举'],
];
const L1_RULES = [
  [/\/service\//, 'service 层'],
  [/\/controller\//, 'controller 层'],
  [/\/repository\//, 'repository 层'],
  [/\/mapper\//, 'mapper 层'],
  [/\/handler\//, 'handler 层'],
];
const JS_RE = /\.(ts|tsx|js|jsx|vue)$/;
const JAVA_RE = /\.java$/;

function classify(files) {
  const l0 = [];
  const l1 = [];
  const l2cand = [];
  const ignored = [];
  for (const f of files) {
    const isJava = JAVA_RE.test(f);
    const isJs = JS_RE.test(f);
    const isConf = /\.(ya?ml|properties|json|xml)$/.test(f);
    if (!isJava && !isJs && !isConf) { ignored.push(f); continue; }
    if (L0_RULES.some(([re]) => re.test(f))) { l0.push(f); continue; }
    if (L1_RULES.some(([re]) => re.test(f))) { l1.push(f); continue; }
    if (isJava || isJs) { l2cand.push(f); continue; }
    ignored.push(f);
  }
  return { l0, l1, l2cand, ignored };
}

/** 签名变更：diff 里出现 public/protected 方法签名行。只有它能升到全量。 */
function hasSignatureChange(files) {
  if (!files.length) return false;
  const d = git(projDir, ['diff', '-U0', 'HEAD', '--', ...files]);
  if (d.code !== 0) return false;
  return d.out
    .split('\n')
    .some((l) => /^[+-][^+-]/.test(l) && /^\s*(public|protected)\s+[^=;{]*\(/.test(l.slice(1)));
}

/* --------------------------- 候选测试类 --------------------------- */

function javaTestRoots(files) {
  const roots = new Set();
  for (const f of files) {
    // resources 也算：改 application.yml 一样要找测试树去找上下文测试。
    // 只认 /src/main/java/ 的话，配置类改动路径永远推不出测试根，
    // L0 于是恒退成编译——真实仓里 271 个 @QuarkusTest 一个都用不上。
    const m = f.match(/^(.*?)\/src\/main\/(?:java|kotlin|resources)\//);
    if (m) roots.add(`${m[1]}/src/test/java`);
  }
  if (!roots.size && moduleRoot) {
    const guess = `${moduleRoot.replace(/\/$/, '')}/src/test/java`;
    if (existsSync(join(projDir, guess))) roots.add(guess);
  }
  return [...roots];
}

function simpleName(file) {
  return basename(file).replace(/\.\w+$/, '');
}

/** 直接引用：测试源码里出现了改动类的简单名（词边界）。只读测试目录，不扫全仓。 */
function javaCandidates(files, testRoots) {
  const names = [...new Set(files.map(simpleName))].filter((n) => n.length > 2);
  const hits = [];
  for (const tr of testRoots) {
    const absRoot = join(projDir, tr);
    if (!existsSync(absRoot)) continue;
    for (const rel of walk(absRoot)) {
      if (!JAVA_RE.test(rel) || !/(Test|Tests|IT)\.java$/.test(rel)) continue;
      let text;
      try { text = readFileSync(join(absRoot, rel), 'utf8'); } catch { continue; }
      if (names.some((n) => new RegExp(`\\b${n}\\b`).test(text))) hits.push(`${tr}/${rel}`);
    }
  }
  return [...new Set(hits)];
}

/** 前端的"调用方"按命名与同目录判：Foo.vue → Foo.spec.ts / Foo.test.ts / __tests__ 下同名。 */
function jsCandidates(files) {
  const roots = new Set();
  for (const f of files) {
    const d = dirname(f);
    roots.add(d);
    if (d.includes('/src/')) roots.add(d.slice(0, d.indexOf('/src/') + 4));
  }
  const stems = new Set(files.map((f) => basename(f).replace(/\.\w+$/, '')));
  const hits = [];
  for (const r of roots) {
    const absRoot = join(projDir, r);
    if (!existsSync(absRoot)) continue;
    for (const rel of walk(absRoot)) {
      if (!JS_RE.test(rel) || !/\.(test|spec)\.\w+$/.test(rel)) continue;
      const stem = basename(rel).replace(/\.(test|spec)\.\w+$/, '');
      if (stems.has(stem)) hits.push(`${r}/${rel}`);
    }
  }
  return [...new Set(hits)];
}

/**
 * 启动冒烟的代理：找一个会**启动整个容器上下文**的测试类。
 * 框架按注解识别，不写死某一个——TDasset 是 Quarkus（271 个 @QuarkusTest、0 个
 * @SpringBootTest），第一版只认 Spring，于是把"有代理"误判成"没有代理"。
 *
 * 三条约束都是被真实仓库打出来的，不是防御性编程：
 *  1. 必须含 @Test。测试目录里有 CDI bean（如 TestLicenseSkipper 带
 *     @QuarkusTestResource 却不含任何用例），选中它命令会"跑成功"但零验证。
 *  2. 跳过 @Tag("integration") / @Tag("bench")。tda-server 的 surefire 默认
 *     excludedGroups=integration,bench，选中的类会被**静默跳过**——比不选更坏，
 *     因为证据看起来是绿的。
 *  3. 同类相争时选断言最少、类名最像配置/启动的。启动冒烟一旦依赖 TDengine、
 *     LDAP 这类外部件，红灯就不再代表"配置坏了"。
 */
const SMOKE_MARKERS = [
  { re: /@QuarkusTest\b/, framework: 'quarkus' },
  { re: /@SpringBootTest\b|SpringApplication\s*\.\s*run\s*\(/, framework: 'spring' },
];

function smokeProxy(testRoots) {
  const found = [];
  for (const tr of testRoots) {
    const absRoot = join(projDir, tr);
    if (!existsSync(absRoot)) continue;
    for (const rel of walk(absRoot)) {
      if (!JAVA_RE.test(rel)) continue;
      let text;
      try { text = readFileSync(join(absRoot, rel), 'utf8'); } catch { continue; }
      const marker = SMOKE_MARKERS.find((m) => m.re.test(text));
      if (!marker) continue;
      if (!/@Test\b/.test(text)) continue;
      if (/@Tag\(\s*"(integration|bench)"\s*\)/.test(text)) continue;
      const cls = simpleName(rel);
      const nameHint = /(Config|Startup|Context|Smoke|Application|Bootstrap)/i.test(cls) ? 0 : 1;
      found.push({ file: `${tr}/${rel}`, cls, framework: marker.framework, lines: text.split('\n').length, nameHint });
    }
  }
  if (!found.length) return null;
  found.sort((a, b) => a.nameHint - b.nameHint || a.lines - b.lines || (a.file < b.file ? -1 : 1));
  const best = found[0];
  return { file: best.file, cls: best.cls, framework: best.framework, kind: 'context-load' };
}

function countCases(files) {
  let n = 0;
  for (const f of files) {
    try {
      const text = readFileSync(join(projDir, f), 'utf8');
      n += (text.match(/@Test\b|\bit\(|\btest\(/g) || []).length;
    } catch { /* 读不到的报告不计数——不猜 */ }
  }
  return n;
}

/* --------------------------- 抽样 --------------------------- */

function seedOf(files) {
  return createHash('sha256').update([...files].sort().join('\n')).digest('hex').slice(0, 12);
}

/** 确定性抽样：同一批改动重跑得到同一组类，证据才可复现（随机抽样会把证据变成一次性）。 */
function sample(list, n, seed) {
  const keyed = list.map((x) => ({ x, k: createHash('sha256').update(`${seed}:${x}`).digest('hex') }));
  keyed.sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
  return keyed.slice(0, n).map((o) => o.x);
}

function fillTemplate(tpl, names) {
  if (!tpl) return null;
  if (tpl.includes('<name>')) return tpl.replace('<name>', names.join(','));
  if (tpl.includes('<file>')) return tpl.replace('<file>', names.join(' '));
  return null;
}

/* --------------------------- 组计划 --------------------------- */

const rawChanged = changedFiles();
const changed = rawChanged.filter(belongs);
const droppedCount = rawChanged.length - changed.length;
const { l0, l1, l2cand: rest, ignored } = classify(changed);

// 签名变更**不自动**升全量：Java 与 TS 的调用断裂在编译期就红（lint / test-compile 比跑全量便宜两个数量级），
// 自动升 L2 等于把复盘的 9 分钟换个名义请回来。只在显式 --full 时全量，其余情况给一条提示让人自己判。
const sigChange = hasSignatureChange([...l1, ...rest]);

let level = 'none';
let reason = '没有与本项目相关的改动';
if (flags.has('--full')) {
  level = 'L2';
  reason = '显式 --full：调用点可能在任何地方';
} else if (rest.length) {
  level = 'L1';
  reason = '行为改动 → 定向调用方';
} else if (l1.length) {
  level = 'L1';
  reason = `行为改动（${L1_RULES.find(([re]) => re.test(l1[0]))?.[1] || '业务代码'}）→ 定向调用方`;
} else if (l0.length) {
  level = 'L0';
  reason = `只影响启动（${L0_RULES.find(([re]) => re.test(l0[0]))?.[1] || '配置类改动'}）→ 冒烟，不跑引用闭包`;
}

const plan = {
  project: projectId,
  level,
  reason,
  changed: changed,
  ignored,
  strategy: JAVA_RE.test([...l1, ...rest, ...l0][0] || '') ? 'java' : 'js',
  candidates: [],
  selected: [],
  capped: false,
  estimatedCases: 0,
  signatureChange: sigChange,
  seed: null,
  commands: [],
  notes: [],
};

if (sigChange && level === 'L1') {
  plan.notes.push('检测到 public/protected 签名变更：编译期就会先红，所以默认仍走定向；确认这个签名被跨模块调用过再加 --full');
}

plan.droppedOutsideProject = droppedCount;
if (droppedCount > 0) {
  plan.notes.push(`丢弃 ${droppedCount} 个不属于 ${projectId} 的改动（脏工作区里的无关文件）——它们不该影响本项目的测试选择`);
  if (level === 'none') plan.reason = `${droppedCount} 个改动全部落在本项目之外`;
}

if (level === 'L0') {
  const roots = javaTestRoots(l0);
  const proxy = smokeProxy(roots);
  // smoke 有两种形态，差别在"类由谁定"：
  //   不带 <name> → 一条固定命令（例如仓库里专门的启动测试），原样执行；
  //   带 <name>   → 只提供**环境包装**（起 H2、备容器），跑哪个类仍由仓库事实选出。
  // 后者才是常见需求：环境依赖该复用，类的选择不该被写死在配置里。
  const smoke = (() => {
    if (proj.smoke && !proj.smoke.includes('<name>')) {
      return { command: proj.smoke, kind: 'configured' };
    }
    if (!proxy) return null;
    if (proj.smoke) {
      return { command: proj.smoke.replace('<name>', proxy.cls), kind: 'proxy-wrapped', file: proxy.file, framework: proxy.framework };
    }
    return { command: fillTemplate(proj.testOne, [proxy.cls]), kind: 'proxy', file: proxy.file, framework: proxy.framework };
  })();
  if (smoke) {
    plan.commands.push(smoke.command);
    if (smoke.kind === 'proxy' || smoke.kind === 'proxy-wrapped') {
      plan.notes.push(
        `启动冒烟用的是容器上下文代理（${smoke.file}，${smoke.framework}），不是真起服务；它的作用是"配置能被加载"，不是"服务能对外服务"`
      );
      if (smoke.kind === 'proxy-wrapped') {
        plan.notes.push('命令里带环境包装（projects[].smoke 的 <name> 模板）：测试依赖随命令起落，不需要人先备环境');
      }
      if (smoke.framework === 'quarkus') {
        plan.notes.push('Quarkus 只在 @ConfigMapping / @ConfigProperty 声明的键缺失或类型不符时启动失败；**拼错但未声明的键只发 WARN**，这条冒烟拦不住——键名是否正确仍需对照 TDAConfig 这类映射类确认');
      }
    } else {
      plan.notes.push('启动冒烟用 projects[].smoke 配置的命令');
    }
  } else {
    if (proj.lint) plan.commands.push(proj.lint);
    plan.notes.push('没有可用的 smoke（projects[].smoke 需要 <name> 时同样要有容器上下文测试类），也没找到会启动容器上下文的测试类（Quarkus @QuarkusTest / Spring @SpringBootTest，且未被 @Tag 排除）→ 退成编译。**这不等于验证过启动**，配置键是否被识别仍需人跑一次');
  }
} else if (level === 'L1') {
  const roots = javaTestRoots([...l1, ...rest]);
  const isJava = plan.strategy === 'java';
  const all = isJava ? javaCandidates([...l1, ...rest], roots) : jsCandidates([...l1, ...rest]);
  plan.candidates = all;
  const seed = seedOf(changed);
  plan.seed = seed;
  let picked = all;
  if (all.length > MAX_CLASSES) {
    picked = sample(all, MAX_CLASSES, seed);
    plan.capped = true;
  }
  plan.selected = picked;
  plan.estimatedCases = countCases(picked);
  if (plan.estimatedCases > MAX_CASES) {
    plan.notes.push(`选中 ${picked.length} 个类仍有约 ${plan.estimatedCases} 条用例，超过 maxCases=${MAX_CASES}——建议再降一档或只跑更改所在包`);
  }
  if (!picked.length) {
    plan.notes.push('没找到直接引用该符号的测试——空集不等于安全，写上"无覆盖"比假装跑过更诚实');
  } else {
    const names = isJava ? picked.map((p) => simpleName(p)) : picked;
    const cmd = fillTemplate(proj.testOne, names);
    if (cmd) plan.commands.push(cmd);
    else if (proj.test) {
      plan.commands.push(proj.test);
      plan.notes.push(`testOne 没有 <name>/<file> 占位符，只能给全量命令——上限约束在这条命令上不生效`);
    }
  }
} else if (level === 'L2') {
  if (proj.test) plan.commands.push(proj.test);
  plan.notes.push('签名变更档：允许全量，但先看看 diff 里改的签名真被外部调用了吗——多数"签名变更"只是本类内方法');
}

plan.evidenceHeader = level === 'L1'
  ? `# test-selection: L1${plan.capped ? ' capped' : ''} ${plan.selected.length}/${plan.candidates.length} seed=${plan.seed}`
  : `# test-selection: ${level}`;

/* --------------------------- 输出 --------------------------- */

if (JSON_OUT) {
  console.log(JSON.stringify(plan, null, 2));
} else {
  console.log(`[test-select] ${projectId}  →  ${level}`);
  console.log(`  理由：${reason}`);
  if (plan.changed.length) console.log(`  改动：${plan.changed.slice(0, 6).join(', ')}${plan.changed.length > 6 ? ` …共 ${plan.changed.length} 个` : ''}`);
  if (level === 'L1') {
    console.log(`  候选 ${plan.candidates.length} 个类 → 选中 ${plan.selected.length} 个（约 ${plan.estimatedCases} 条用例）${plan.capped ? '  [已抽样]' : ''}`);
    for (const s of plan.selected.slice(0, 8)) console.log(`    · ${s}`);
    if (plan.selected.length > 8) console.log(`    … 其余 ${plan.selected.length - 8} 个用 --json 看`);
  }
  for (const c of plan.commands) console.log(`  命令：${c}`);
  for (const n of plan.notes) console.log(`  注：${n}`);
  console.log(`  证据头：${plan.evidenceHeader}`);
}
process.exit(0);
