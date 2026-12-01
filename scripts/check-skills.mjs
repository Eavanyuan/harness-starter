#!/usr/bin/env node
// 校验 .skills/ 的结构与引用完整性。
//
// 为什么需要它：skill 是运行时加载物，膨胀和断链不会报错，只会静默退化——
// 模型读不到清单就跳过 Stage 0，引用路径写错就当没有那份参考。
// 这里把「能不能被正确加载」变成 CI 里的红灯。
//
// 校验项：
//   1. 每个栈目录必须有 SKILL.md，frontmatter 必填项齐全
//   2. name 必须等于目录名
//   3. stack 必须是 harness.config.json 里 stacks 的键
//   4. 必备章节存在（Stage 0 / 硬规则 / 交付）
//   5. references 列出的文件真实存在
//   6. 单文件行数不超过上限（默认 200；references 另有 maxReferenceLines / 逐文件预算）
//   7. 不得引用其他 skill 的 SKILL.md（禁止级联）
//   8. .ai/ 下出现的 required_skills 必须能解析到真实 skill
//   9. 声明了外部素材来源的，必须写 commit 锚（owner/repo@<sha7+>）
//
// 用法：node scripts/check-skills.mjs [--json]

import { readFileSync, readdirSync, existsSync, statSync, readdirSync as rd } from 'node:fs';
import { join, resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKILLS_DIR = join(ROOT, '.skills');
const JSON_OUT = process.argv.includes('--json');

const errors = [];
const warns = [];
/** 所有参考文档的行集合，供最后的"重复双份"判据用（R7）。 */
const refLineSets = [];
const err = (m) => errors.push(m);
const warn = (m) => warns.push(m);

const config = JSON.parse(readFileSync(join(ROOT, 'harness.config.json'), 'utf8'));
const cfg = config.skills || {};
const MAX_LINES = cfg.maxLines || 200;
const REF_MAX = Number(cfg.maxReferenceLines || 150);
// owner/repo@<7–40 位 hex>。只认十六进制，避免把邮箱、@test-anti-patterns 这类当锚。
const SHA_ANCHOR = /@[0-9a-f]{7,40}\b/i;
const REQUIRED_SECTIONS = cfg.requiredSections || ['## Stage 0', '## 硬规则', '## 交付'];
// v2 projects 数组 + v1 stacks 对象统一提取 id 集合
const stackKeys = Array.isArray(config.projects)
  ? [...new Set(config.projects.map((p) => p.id))]
  : Object.keys(config.stacks || {});
// 技术栈之外的受管区域（如 harness 自身）。它们有自己的文件域，但不是 stacks。
const extraStacks = cfg.extraStacks || [];

function strip(v) {
  let s = String(v).trim();
  s = s.replace(/\s+#\s.*$/, '');
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1);
  }
  return s.trim();
}

// YAML 子集：只支持 key: value、key: 后跟 - item 列表。够用即可，不引依赖。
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
      fm[cur].push(strip(item[1]));
      continue;
    }
    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!kv) continue;
    const [, k, v] = kv;
    if (v.trim() === '') {
      fm[k] = [];
      cur = k;
    } else {
      fm[k] = strip(v);
      cur = null;
    }
  }
  return { fm, body: text.slice(m[0].length) };
}

const skillNames = new Set();
const skillStacks = new Map();
const report = [];

if (!existsSync(SKILLS_DIR)) {
  err('.skills/ 目录不存在');
} else {
  const entries = readdirSync(SKILLS_DIR).filter((n) => {
    const p = join(SKILLS_DIR, n);
    return statSync(p).isDirectory() && !n.startsWith('.');
  });

  if (entries.length === 0) err('.skills/ 下没有任何栈目录');

  for (const dir of entries.sort()) {
    const entry = join(SKILLS_DIR, dir, 'SKILL.md');
    if (!existsSync(entry)) {
      err(`${dir}/ 缺少 SKILL.md`);
      continue;
    }
    const text = readFileSync(entry, 'utf8');
    const lines = text.split(/\r?\n/).length - 1;
    const parsed = parseFrontmatter(text);
    if (!parsed) {
      err(`${dir}/SKILL.md 缺少 frontmatter（首行必须是 ---）`);
      continue;
    }
    const { fm, body } = parsed;

    for (const k of cfg.requiredKeys || ['name', 'stack', 'version', 'stage0']) {
      if (fm[k] === undefined || fm[k] === '') err(`${dir}/SKILL.md frontmatter 缺 ${k}`);
    }

    if (fm.name && fm.name !== dir) {
      err(`${dir}/SKILL.md 的 name=${fm.name}，与目录名不一致`);
    }
    skillNames.add(fm.name || dir);

    if (fm.stack) {
      const st = String(fm.stack);
      skillStacks.set(dir, st);
      const known = st === 'any' || stackKeys.includes(st) || extraStacks.includes(st);
      if (!known) {
        err(
          `${dir}/SKILL.md 的 stack=${st} 既不在 stacks（${stackKeys.join(' / ')}）也不在 skills.extraStacks（${extraStacks.join(' / ') || '空'}）`
        );
      }
    }

    const applies = Array.isArray(fm.applies_to) ? fm.applies_to : fm.applies_to ? [fm.applies_to] : [];
    if (applies.length === 0) {
      err(`${dir}/SKILL.md 缺 applies_to —— 没有它就无法按文件路径选 skill`);
    }
    for (const g of applies) {
      if (!g || typeof g !== 'string') {
        err(`${dir}/SKILL.md 的 applies_to 含空值或非字符串`);
        continue;
      }
      if (g.startsWith('/') || g.includes('..')) {
        err(`${dir}/SKILL.md 的 applies_to「${g}」必须是仓库相对路径，且不含 ..`);
      }
      if (!/[*?]/.test(g) && !g.includes('.')) {
        warn(`${dir}/SKILL.md 的 applies_to「${g}」既无通配也无扩展名，几乎匹配不到任何文件`);
      }
    }

    // references：可选的单个值或列表
    const refs = Array.isArray(fm.references) ? fm.references : fm.references ? [fm.references] : [];
    for (const r of refs) {
      const p = join(SKILLS_DIR, dir, r);
      if (!existsSync(p)) err(`${dir}/SKILL.md 引用的 ${r} 不存在`);
    }
    if (refs.length > 3) {
      warn(`${dir}/SKILL.md 的 references 有 ${refs.length} 个，Stage 0 超过 3 个文件就会开始被跳过`);
    }

    // 外部素材的版本锚：声明了来源却没写 commit，半年后无法回答「这段是哪一版」
    // 与 spec_ref 用 blob 锚是同一个思路——来源要能被机器查，不靠记忆。
    // 只认「素材来源」这个声明（意为复制或改写原文）；只借鉴思路的写「参考」，不强制。
    if (fm.upstream && !SHA_ANCHOR.test(String(fm.upstream))) {
      err(`${dir}/SKILL.md 的 upstream「${fm.upstream}」缺 commit 锚（应形如 owner/repo@<sha7+>）`);
    }
    const refDir = join(SKILLS_DIR, dir, 'references');
    if (existsSync(refDir)) {
      for (const n of rd(refDir)) {
        if (!n.endsWith('.md')) continue;
        const p = join(refDir, n);
        if (!statSync(p).isFile()) continue;
        // 参考文档的行数预算（R7）：SKILL.md 有 200 行上限，references 以前完全不受限，
        // 于是一份 checklist 长到 570 行、命中即整份进上下文。上限的意义不是"文件短好看"，
        // 是"命中一次的成本有天花板"。
        //
        // 存量那份 573 行按 §1–§39 编号成篇，拆开要逐节判断归属，先钉在现状：只许减不许增。
        // 但"钉住"本身必须到期——否则它就是一个永久例外，正是本仓 checklist §5
        //（「例外没有到期日」）点名的失效点：写的时候是权宜，半年后就变成制度。
        // 所以条目可以写成 { max, until, reason }，过了 until 直接判红，逼出一次决定：
        // 拆、还是认下这个体量并把到期日往后推（推一次就是一次显式决定，要留痕）。
        const rel = `${dir}/references/${n}`;
        const text = readFileSync(p, 'utf8').replace(/\n$/, '');
        const rows = text.split(/\r?\n/);
        const spec = (cfg.referenceLineBudget || {})[rel];
        const budget = Number(typeof spec === 'object' && spec !== null ? spec.max : (spec ?? REF_MAX));
        let why = '';
        if (typeof spec === 'object' && spec !== null) {
          why = `（例外：${spec.reason || '未写理由'}）`;
          if (spec.until) {
            const until = new Date(`${spec.until}T23:59:59`);
            if (Number.isFinite(until.getTime()) && Date.now() > until.getTime()) {
              err(
                `${rel} 的行数例外已于 ${spec.until} 到期（现 ${rows.length} 行，上限 ${budget}）。` +
                  '要么按章节拆开、要么重定到期日并在 reason 里写清这次的判断依据——到期不处理等于把权宜变成了制度'
              );
            }
          } else {
            err(`${rel} 的行数例外没有写 until 到期日（本仓 checklist §5：例外必须有到期日）`);
          }
        }
        if (Number.isFinite(budget) && rows.length > budget) {
          err(`${rel} ${rows.length} 行，超过预算 ${budget}${spec ? `${why} 只许减不许增，拆完再降` : '（按章节拆成多份 references）'}`);
        }
        refLineSets.push({ rel, set: new Set(rows.map((l) => l.trim()).filter(Boolean)) });
        // 只看头部：正文里提到某个仓库不算声明来源
        const head = readFileSync(p, 'utf8').split(/\r?\n/).slice(0, 15).join('\n');
        if (!/素材来源\s*[:：]/.test(head)) continue;
        if (!SHA_ANCHOR.test(head)) {
          err(`${dir}/references/${n} 声明了「素材来源」但没写 commit 锚（应形如 owner/repo@<sha7+>）`);
        }
      }
    }

    for (const sec of REQUIRED_SECTIONS) {
      if (!body.includes(sec)) err(`${dir}/SKILL.md 缺章节「${sec}」`);
    }

    if (lines > MAX_LINES) {
      err(`${dir}/SKILL.md ${lines} 行，超过上限 ${MAX_LINES}（该拆 references 或删规则）`);
    }

    // 禁止级联：skill 不得引用别的 skill 的入口
    for (const mm of body.matchAll(/\.skills\/([A-Za-z0-9_-]+)\/SKILL\.md/g)) {
      if (mm[1] !== dir) {
        err(`${dir}/SKILL.md 引用了另一个 skill 的入口 .skills/${mm[1]}/SKILL.md（禁止级联，深度固定 2 层）`);
      }
    }

    // 硬规则编号连续性：R1..Rn / F1..Fn / E1..En 必须从 1 连续
    const ids = [...body.matchAll(/^\|\s*([A-Z])(\d+)\s*\|/gm)];
    if (ids.length > 0) {
      const byPrefix = {};
      for (const [, p, n] of ids) (byPrefix[p] ||= []).push(Number(n));
      for (const [p, nums] of Object.entries(byPrefix)) {
        const sorted = [...new Set(nums)].sort((a, b) => a - b);
        const expect = Array.from({ length: sorted.length }, (_, i) => i + 1);
        if (sorted.join(',') !== expect.join(',')) {
          warn(`${dir}/SKILL.md 的 ${p}# 编号不连续：${sorted.join(',')}`);
        }
      }
    }

    report.push({ skill: dir, stack: fm.stack, lines, refs: refs.length, version: fm.version });
  }
}

// 同名主题不得存在两份高度重复的参考文档（R7）。
//
// 拆分 reference 时最常见的走法：复制一份、改几行、两份各自继续长。它们不会报错，
// 只会在一份改了另一份没改时让人按旧的做事。阈值 80% 用"较短那份的覆盖率"：
// 一份 200 行里 170 行来自另一份，就已经是复制而不是巧合。
for (let i = 0; i < refLineSets.length; i++) {
  for (let j = i + 1; j < refLineSets.length; j++) {
    const a = refLineSets[i];
    const b = refLineSets[j];
    const small = a.set.size <= b.set.size ? a : b;
    const big = small === a ? b : a;
    if (small.set.size < 20) continue; // 太短的清单天然高度重合（都是表头），不作判据
    let hit = 0;
    for (const line of small.set) if (big.set.has(line)) hit++;
    const ratio = hit / small.set.size;
    if (ratio > 0.8) {
      err(`${small.rel} 与 ${big.rel} 有 ${Math.round(ratio * 100)}% 的行重复 —— 同主题只留一份（拆片只写差异，共同流程留在共用片）`);
    }
  }
}

// required_skills 可解析性：扫描 .ai/ 下的 json
function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const n of rd(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (n.endsWith('.json')) out.push(p);
  }
  return out;
}

const declared = new Set();
for (const f of walk(join(ROOT, '.ai'))) {
  const text = readFileSync(f, 'utf8');
  for (const m of text.matchAll(/"required_skills"\s*:\s*\[([^\]]*)\]/g)) {
    for (const q of m[1].matchAll(/"([^"]+)"/g)) {
      declared.add(q[1]);
      if (!skillNames.has(q[1])) {
        err(`${relative(ROOT, f)} 的 required_skills 含 "${q[1]}"，但 .skills/ 下没有这个 skill`);
      }
    }
  }
}

// 每个 stack 至少有一个 skill 覆盖，否则 coder 对着空目录执行 Stage 0
for (const st of stackKeys) {
  const covered = [...skillStacks.values()].includes(st);
  if (!covered) warn(`stack "${st}" 没有对应 skill —— 该栈的 coder 会无 skill 可用`);
}

if (JSON_OUT) {
  console.log(JSON.stringify({ ok: errors.length === 0, errors, warns, skills: report }, null, 2));
} else {
  console.log('.skills 校验');
  for (const r of report) {
    console.log(`  ✓ ${r.skill.padEnd(10)} ${String(r.lines).padStart(3)} 行  stack=${r.stack}  refs=${r.refs}  v${r.version}`);
  }
  if (declared.size) console.log(`  required_skills 已声明：${[...declared].join(', ')}`);
  for (const w of warns) console.log(`  ! ${w}`);
  for (const e of errors) console.log(`  ✗ ${e}`);
  console.log(errors.length === 0 ? `  结果：${report.length} 个 skill 通过` : `  结果：${errors.length} 个错误，${warns.length} 个警告`);
}

process.exit(errors.length === 0 ? 0 : 1);
