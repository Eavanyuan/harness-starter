#!/usr/bin/env node
// 按改动文件路径解析该加载哪些 skill。
//
// 存在的理由：`applies_to` 如果只写在文档里、靠模型自己判断"我该读哪份"，
// 它就是个装饰字段——模型会跳过，或者读一份不相关的。这里把选择变成一次命令。
//
// 用法：
//   node scripts/resolve-skills.mjs backend/src/main/java/demo/Foo.java
//   node scripts/resolve-skills.mjs --diff              # 取 git 改动文件
//   node scripts/resolve-skills.mjs --diff --json
//   node scripts/resolve-skills.mjs --diff --profile bugfix   # 按任务类型给最小集
//   node scripts/resolve-skills.mjs --diff --sections         # 打印每份参考的章节行号
//
// 为什么要有 --sections（R7）：references 是"整份加载"的，而 .skills/harness 的一份
// checklist 就有 570+ 行。命中即整份进上下文，等于让一次 bugfix 背上整套设计流程。
// 章节行号让人（和 agent）只读相关那几节：`sed -n '120,260p' 文件`。
//
// 为什么要有 --profile（R7）：按文件选 skill 只回答"碰了哪个栈"，回答不了
// "这是修 bug 还是做特性"。同一份 backend skill 在 bugfix 里该读的是排错纪律，
// 不是边界值设计流程。档位把"最小集"变成可执行的东西——配置在 harness.config.json
// 的 skills.profiles，缺档或拼错一律报错，不退回全量（退回全量等于档位没生效）。
//
// 退出码：0 无论是否命中（无命中是正常情况）；1 仅在参数或配置错误时。

import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { globToRe } from '../hooks/lib/glob.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKILLS_DIR = join(ROOT, '.skills');

const argv = process.argv.slice(2);
const JSON_OUT = argv.includes('--json');
const USE_DIFF = argv.includes('--diff');
const SECTIONS = argv.includes('--sections');
const PROFILE_AT = argv.indexOf('--profile');
const PROFILE = PROFILE_AT >= 0 ? argv[PROFILE_AT + 1] : null;
if (PROFILE_AT >= 0 && (!PROFILE || PROFILE.startsWith('--'))) die('--profile 需要一个档位名（bugfix / feature / testonly / docs）');
const files = argv.filter((a, i) => !a.startsWith('--') && !(PROFILE_AT >= 0 && i === PROFILE_AT + 1));

function die(msg) {
  console.error(`[resolve-skills] ${msg}`);
  process.exit(1);
}

// glob 语义见 hooks/lib/glob.mjs（此前这里有第二份实现，`a/**/b` 与 verify 判定不同）。

function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!m) return null;
  const fm = {};
  let cur = null;
  for (const raw of m[1].split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const item = line.match(/^\s+-\s+(.*)$/);
    if (item && cur) {
      if (!Array.isArray(fm[cur])) fm[cur] = [];
      fm[cur].push(item[1].trim().replace(/^["']|["']$/g, ''));
      continue;
    }
    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!kv) continue;
    const [, k, v] = kv;
    if (v.trim() === '') {
      fm[k] = [];
      cur = k;
    } else {
      fm[k] = v.trim().replace(/^["']|["']$/g, '');
      cur = null;
    }
  }
  return fm;
}

if (!existsSync(SKILLS_DIR)) die('.skills/ 不存在');

const skills = [];
for (const dir of readdirSync(SKILLS_DIR).sort()) {
  const entry = join(SKILLS_DIR, dir, 'SKILL.md');
  const p = join(SKILLS_DIR, dir);
  if (!statSync(p).isDirectory() || !existsSync(entry)) continue;
  const fm = parseFrontmatter(readFileSync(entry, 'utf8')) || {};
  const applies = Array.isArray(fm.applies_to) ? fm.applies_to : fm.applies_to ? [fm.applies_to] : [];
  const refs = Array.isArray(fm.references) ? fm.references : fm.references ? [fm.references] : [];
  skills.push({
    name: fm.name || dir,
    stack: fm.stack || null,
    version: fm.version || null,
    entry: `.skills/${dir}/SKILL.md`,
    stage0: String(fm.stage0) === 'true',
    matchers: applies.map((g) => ({ glob: g, re: globToRe(g) })),
    reads: refs.map((r) => `.skills/${dir}/${r}`),
  });
}

/** 参考文档的章节行号：`## 标题` 到下一个 `##` 之前。行号从 1 计，直接可 sed。 */
function sectionsOf(abs) {
  let lines;
  try { lines = readFileSync(abs, 'utf8').split('\n'); } catch { return []; }
  const out = [];
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^##\s+(.+?)\s*$/);
    if (!m) continue;
    if (cur) cur.end = i;
    cur = { heading: m[1], start: i + 1, end: lines.length };
    out.push(cur);
  }
  return out;
}

/** 档位：缺档/拼错一律报错。退回全量是最坏的选择——它让"档位生效了吗"永远看不出来。 */
function applyProfile(list) {
  if (!PROFILE) return { list, dropped: [] };
  let cfg = {};
  try { cfg = JSON.parse(readFileSync(join(ROOT, 'harness.config.json'), 'utf8')); } catch { /* 缺配置按无档位处理 */ }
  const profiles = (cfg.skills && cfg.skills.profiles) || {};
  const p = profiles[PROFILE];
  if (!p || !Array.isArray(p.skills) || !p.skills.length) {
    const known = Object.keys(profiles);
    die(`未知档位 --profile ${PROFILE}${known.length ? `（已配置：${known.join(' / ')}）` : '（harness.config.json 的 skills.profiles 里一个档位都没配）'}`);
  }
  const allow = new Set(p.skills.flatMap((n) => (n === '*' ? list.map((s) => s.name) : [n])));
  return {
    list: list.filter((s) => allow.has(s.name)),
    dropped: list.filter((s) => !allow.has(s.name)).map((s) => s.name),
  };
}

let targets = files;
if (USE_DIFF) {
  // 用 status 而不是 diff HEAD：新仓库还没有首个提交时，diff HEAD 会 fatal，
  // 而那种失败很容易被当成"没有改动"静默放行——这正是要避免的失效模式。
  let out;
  try {
    out = execSync('git status --porcelain', { cwd: ROOT, encoding: 'utf8' });
  } catch {
    die('无法读取 git 改动（不是 git 仓库）；请显式传文件路径');
  }
  targets = out
    .split('\n')
    .map((s) => s.replace(/\s+$/, ''))
    .filter(Boolean)
    .map((s) => {
      const p = s.slice(3);
      // 重命名形态：R  old -> new，取新路径
      const arrow = p.indexOf(' -> ');
      return arrow === -1 ? p : p.slice(arrow + 4);
    })
    .map((p) => p.replace(/^"|"$/g, ''));
}

if (targets.length === 0) {
  if (JSON_OUT) console.log(JSON.stringify({ files: [], skills: [] }, null, 2));
  else console.log('没有改动文件，无需加载 skill。');
  process.exit(0);
}

const hits = new Map();
for (const f of targets) {
  for (const s of skills) {
    if (s.matchers.some((m) => m.re.test(f))) {
      if (!hits.has(s.name)) hits.set(s.name, { ...s, files: [] });
      hits.get(s.name).files.push(f);
    }
  }
}

const profiled = applyProfile([...hits.values()]);
const result = profiled.list;

if (JSON_OUT) {
  const shaped = result.map(({ matchers, ...r }) => ({
    ...r,
    references: r.reads.map((f) => ({ file: f, sections: sectionsOf(join(ROOT, f)) })),
  }));
  console.log(JSON.stringify({ files: targets, profile: PROFILE, dropped: profiled.dropped, skills: shaped }, null, 2));
} else {
  console.log(`改动文件 ${targets.length} 个，命中 ${result.length} 个 skill${PROFILE ? `（档位 ${PROFILE}）` : ''}：\n`);
  if (profiled.dropped.length) {
    console.log(`  档位 ${PROFILE} 滤掉：${profiled.dropped.join(', ')}（这些栈本次改动不必读，需要时去掉 --profile）\n`);
  }
  for (const s of result) {
    console.log(`  ${s.name}  v${s.version}  (stack=${s.stack})`);
    console.log(`    入口  ${s.entry}${s.stage0 ? '   ← Stage 0 强制，逐项完成后才可改代码' : ''}`);
    for (const r of s.reads) {
      const secs = SECTIONS ? sectionsOf(join(ROOT, r)) : [];
      console.log(`    参考  ${r}${secs.length ? `（${secs.length} 节，只读相关那几节）` : ''}`);
      for (const sec of secs) console.log(`      §${sec.heading}   ${sec.start}–${sec.end}`);
    }
    const shown = s.files.slice(0, 5).join(', ');
    console.log(`    命中  ${shown}${s.files.length > 5 ? ` 等 ${s.files.length} 个` : ''}\n`);
  }
  if (result.length === 0) {
    console.log('  无命中：本次改动不落在任何 skill 的 applies_to 范围内。');
    console.log('  如果这不对，说明有栈缺 skill —— 见 .skills/README.md「30 分钟加一个栈」。');
  }
}
