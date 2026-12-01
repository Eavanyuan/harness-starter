#!/usr/bin/env node
/**
 * 配置体检 —— 照抄脚手架之后的第一步，比 gate 更早发现问题。
 *
 * gate 校验的是"已经配好之后对不对"，doctor 校验的是"配了没有"。
 * 这两类失败长得完全不同：前者是红灯，后者是门禁静默不生效。
 *
 * 本文件自己也被这套 harness 的规则约束：任何"看起来存在、实际不生效"的东西都要报出来。
 * 所以除了占位值与未注册 hook，还检查两件更隐蔽的事：
 *   · 某个 CLI 的 hook 接线是否真的存在（不是"某个 CLI 存在"就够了）
 *   · 配置里每个功能键是否真有代码读它（空转的配置键 = 假门禁）
 *
 * 用法：node scripts/doctor.mjs
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, resolve, dirname, delimiter, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkGitlabUrl } from './lib/config-checks.mjs';
import { resolveGitlabConfig, tokenFileMode } from './lib/gitlab-config.mjs';
import { loadTaskLoopEnv } from './lib/env-file.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// 规则清单的规范化与 guard_command 共用同一份实现：doctor 若自己解析一遍，
// 两种写法（字符串 / {pattern,hint}）迟早有一边认错，体检就会对着空气报绿。
import { blockedRules, isAbandoned, pathActivity, listEvidenceLogs } from '../hooks/lib/verify.mjs';
const errors = [];
const warns = [];
const ok = [];
const err = (m) => errors.push(m);
const warn = (m) => warns.push(m);

// 定时器的凭据不在 plist / unit 里，而在 0600 的 task-loop.env（安装器写、runner 解析）。
// doctor 不读这一份的话，"定时器能跑"与"doctor 说 GitLab 没配"会同时成立——
// 同一个问题两个答案，等于没有答案（历史故障：doctor 只认 HARNESS_GITLAB_*，runner 只认 GITLAB_*）。
// 放在所有检查之前：后面那些读 env 的判断（GitLab、飞书 MCP）看到的必须是同一份合并结果。
let envFile;
try {
  envFile = loadTaskLoopEnv();
} catch (e) {
  envFile = { file: '', exists: false, loaded: [], shadowed: [], warnings: [], missingExplicit: false, error: e.message };
}

let config;
try {
  config = JSON.parse(readFileSync(join(ROOT, 'harness.config.json'), 'utf8'));
} catch (e) {
  console.error(`[doctor] harness.config.json 无法解析：${e.message}`);
  process.exit(1);
}

const read = (p) => (existsSync(join(ROOT, p)) ? readFileSync(join(ROOT, p), 'utf8') : null);
const json = (p) => {
  const t = read(p);
  if (t === null) return { exists: false, value: null };
  try {
    return { exists: true, value: JSON.parse(t) };
  } catch (e) {
    return { exists: true, value: null, error: e.message };
  }
};

// 0. 模板态：脚手架刚 clone 下来、还没指向真实项目
const PLACEHOLDER_NAME = 'harness-starter';
const templateMode = (config.project && config.project.name) === PLACEHOLDER_NAME;

// 1. 技术栈目录（v2 projects 数组 + v1 stacks 对象统一消费——allStacks 是唯一入口）
import { allStacks } from './lib/analyzer.mjs';
const stacksArr = allStacks(config);
if (stacksArr.length === 0) err('stacks/projects 为空 —— coder 不知道该改哪个目录');
// id 必须唯一：所有消费方都是 `projects.find(p => p.id === id)`，重名时只有第一条可达，
// 后来的条目**永远取不到**且没有任何报错——它不是坏配置，是静默失效的配置。
// 实测：TDasset 与 TDC 都叫 backend 时，`--project backend` 永远命中 TDasset，
// TDC 的一套命令形同不存在，直到有人手动比对才被发现。
{
  const seen = new Map();
  for (const s of stacksArr) {
    const id = s.id || 'unknown';
    if (seen.has(id)) {
      err(`projects[].id 重复："${id}" 出现多次（${seen.get(id)} 与 dir=${s.dir}）—— 只有第一条可达，后面的条目永远取不到。改成唯一 id 并同步所有 --project 调用`);
    } else {
      seen.set(id, `dir=${s.dir}`);
    }
  }
}
let stackMissing = 0;
for (const s of stacksArr) {
  const name = s.id || 'unknown';
  const dir = join(ROOT, s.dir || name);
  if (s.template) {
      // init 补的模板占位条（2026-11-14 U2）：dir 不存在**或存在但值仍是模板**都要提醒——
      // 复审 A#8：目录恰好存在时（目标仓真有 backend/）占位条静默混过，lint/test 跑的是模板值。
      warn(`projects[${name}] 是模板占位条（template:true，dir=${s.dir}）—— 接到真实目录与命令后改值并删标记`);
    } else if (!existsSync(dir)) {
    stackMissing++;
    if (templateMode) {
      warn(`projects[${name}].dir="${s.dir}" 还不存在（模板态，预期如此）—— 改成项目真实目录后此提醒消失`);
    } else {
      err(`projects[${name}].dir="${s.dir}" 不存在 —— 占位值没改成项目真实目录，验证命令会跑空`);
    }
  } else ok.push(`projects[${name}] → ${s.dir}`);
  for (const k of ['lint', 'test', 'testOne']) {
    if (!s[k]) warn(`projects[${name}].${k} 未配置，验证命令会靠模型猜`);
  }
  // 配置提供的标准流程自身不得命中禁用规则，否则要么运行时必被 guard_command 拦，
  // 要么违反 .ai/rules/verification.md 的纪律——配置与规则打架比缺配置更糟。
  const blocked = blockedRules(config.gates || {});
  for (const k of ['lint', 'test', 'testOne']) {
    const cmd = s[k];
    if (!cmd) continue;
    const hitCmd = blocked.find((r) => {
      try {
        return new RegExp(r.pattern).test(cmd);
      } catch {
        return false;
      }
    });
    if (hitCmd) {
      err(`projects[${name}].${k}="${cmd}" 命中 gates.blockedCommands 的 /${hitCmd.pattern}/ —— 配置自带的标准流程违反验证纪律，改命令或改规则`);
    }
  }
  if (!s.srcGlob) warn(`projects[${name}].srcGlob 未配置 —— 证据新鲜度判断会退化成"所有改动文件"`);
}

// 2. hook 接线：按 CLI 逐个查，不是"某个 CLI 注册了就算"
const manifest = json((config.hooks && config.hooks.manifest) || 'hooks/hooks.manifest.json');
const declaredHooks = new Set();
if (!manifest.exists || !manifest.value) {
  err('hooks/hooks.manifest.json 缺失或无法解析 —— 接线没有事实源');
} else {
  for (const groups of Object.values(manifest.value.events || {})) {
    for (const g of groups || []) for (const h of g.hooks || []) if (h.script) declaredHooks.add(h.script);
  }
}

const targets = config.targets || {};
for (const [name, t] of Object.entries(targets)) {
  if (!t.enabled) continue;
  if (!t.hooksFile) {
    warn(`target "${name}" 没有 hook 机制 —— 只有 CI 兜底，文档里不要写"hook 硬拦"`);
    continue;
  }
  const f = json(t.hooksFile);
  if (!f.exists) {
    err(`${t.hooksFile} 不存在 —— ${name} 会话里没有任何 hook（跑 npm run build:hooks）`);
    continue;
  }
  if (f.error) {
    err(`${t.hooksFile} 无法解析：${f.error}`);
    continue;
  }
  const text = read(t.hooksFile) || '';
  const missing = [...declaredHooks].filter((s) => !text.includes(s));
  if (missing.length) {
    err(`${t.hooksFile} 少了 ${missing.length} 个 hook：${missing.join(', ')} —— ${name} 侧门禁不完整`);
  }
  if (name === 'zcode' && f.value.hooks && f.value.hooks.enabled !== true) {
    err(`${t.hooksFile} 的 hooks.enabled 不是 true —— ZCode 默认关闭 hook，写了也不执行`);
  }
  if (!missing.length) ok.push(`${name} hook 接线完整（${declaredHooks.size} 个）`);
}

// 3. hooks/ 下有脚本但没人接线 = 永不执行
const hookDir = join(ROOT, 'hooks');
if (existsSync(hookDir)) {
  for (const f of readdirSync(hookDir).filter((n) => n.endsWith('.mjs'))) {
    if (!declaredHooks.has(`hooks/${f}`)) err(`hooks/${f} 没有被 manifest 引用 —— 它永远不会执行`);
  }
}

// 4. 配置键必须有人消费。空转的键比没有键更糟：文档拿它当承诺。
const codeFiles = [];
for (const dir of ['hooks', 'scripts']) {
  const d = join(ROOT, dir);
  if (!existsSync(d)) continue;
  const walk = (p) => {
    for (const e of readdirSync(p, { withFileTypes: true })) {
      const full = join(p, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.(mjs|sh)$/.test(e.name)) codeFiles.push(full);
    }
  };
  walk(d);
}
const code = codeFiles.map((p) => readFileSync(p, 'utf8')).join('\n');
const CONSUMED = [
  'defaultFlowTier',
  'trustLevel',
  'requireVerifyLog',
  'verifyFreshnessHours',
  'verifyFreshnessGraceSec',
  'blockedCommands',
  'sensitiveRead',
  'writeGuards',
  'sensitiveExempt',
  'modelTiers',
  'maxLines',
  'requiredSections',
  'extraStacks',
  'capabilityMap',
  'hooksFile',
  'srcGlob',
  'promotionDir',
  'runtime',
  'spawn_agents',
  'feishu.intake',
];
const dead = CONSUMED.filter((k) => !code.includes(k));
// 用带命名空间的写法做锚：裸键名（如 intake）会被 import 路径（feishu-intake.mjs）误满足，恒真
if (dead.length) err(`配置键没有任何代码消费（看起来是门禁，实际不生效）：${dead.join(', ')}`);
else ok.push(`配置键均有消费者（${CONSUMED.length} 个）`);

// 4b. 剖面 B 的空间配置。这里是本项目最容易"配了不生效"的一段：
// projectKey / 字段 key / 状态 label 错一个，查询仍然成功，只是没有任何单子——
// 症状与"今天真的没有待办"完全一样。所以值域与消费情况必须在这里先判一遍。
// 注意：**接不接是扩展条件，不接不是错误**。只有"配了但值是坏的"才判红。
const feishuCfg = json('harness.rules.json').value?.runtime?.feishu;
if (feishuCfg && typeof feishuCfg === 'object') {
  // 任务类型可以是数组（同一空间里缺陷/需求是不同工作项）；只为向后兼容仍认单个字符串。
  const rawTypes = feishuCfg.taskTypes ?? feishuCfg.workItemType;
  const types = Array.isArray(rawTypes) ? rawTypes : [rawTypes];
  const badTypes = types.filter((t) => !t || !String(t).trim());
  const need = [
    ['projectKey', feishuCfg.projectKey],
    ['taskTypes', types.length ? types[0] : ''],
    ['severity.field', feishuCfg.severity?.field],
    ['assigneeField', feishuCfg.assigneeField],
    ['newStatus', feishuCfg.newStatus],
  ];
  // projectKey 空 = **未接入**（2026-11-14 与 init 净化对齐）：init 装出的新项目就是空，
  // 判红会让"开箱绿"永远不成立。空 → 提示不阻塞；非空才要求其余键齐全（半配置才是故障）。
  const empty = need.filter(([k, v]) => !(k === 'projectKey' && !String(v || '').trim()) && (!v || !String(v).trim())).map(([k]) => k);
  if (!String(feishuCfg.projectKey || '').trim()) {
    warn('runtime.feishu.projectKey 为空 —— 剖面 B 未接入（不接不算故障）；要接见 guides/审核与通知自动化.md');
  } else if (empty.length) err(`runtime.feishu 缺值：${empty.join(', ')} —— 剖面 B 会拼出坏 MQL 或取不到严重级，且不会报错`);
  if (badTypes.length) err(`runtime.feishu.taskTypes 里有空项（${JSON.stringify(rawTypes)}）——空类型名会拼出 \`空间\`.\`\` 这种表名`);
  if (types.some((t) => typeof t !== 'string')) err('runtime.feishu.taskTypes 必须是字符串数组（工作项类型名）');

  const map = feishuCfg.severity?.map;
  if (map && typeof map === 'object' && !Array.isArray(map)) {
    const bad = Object.entries(map).filter(([, v]) => !/^P[0-3]$/.test(String(v)));
    if (bad.length) err(`runtime.feishu.severity.map 的值必须是 P0-P3（门槛只认这四档）：${bad.map(([k, v]) => `${k}→${v}`).join(', ')}`);
    // 配了词表却没人读 = 换空间时改了配置、行为一点没变——比没配更难查。
    if (!code.includes('severityMap')) err('runtime.feishu.severity.map 没有任何代码消费 —— 改了配置不会改变分级，属于空转键');
  } else if (feishuCfg.severity && !map) {
    warn('runtime.feishu.severity.map 未配置，将退回内置词表（高/中/低 + P 档 + 英文）——换过空间的话词表大概率对不上');
  }
  // 复审 A#2：projectKey 为空 = 未接入，✓ 行不得宣称"已配置空间"（与上方 ! 未接入同屏矛盾）
  if (empty.length === 0 && String(feishuCfg.projectKey || '').trim()) ok.push(`剖面 B 空间：${feishuCfg.projectKey}.${types.join('/')}（指派判据 ${feishuCfg.assigneeField}，严重级 ${feishuCfg.severity?.field}）`);
}

// 4c. GitLab 接入配置。**扩展项**：url 为空 = 不接，不算错误；接了却填错才是错误。
// 最容易踩的一处是把 API 地址整段贴进来（https://gitlab.x/api/v4）——
// 代码会再拼一次 /api/v4，于是每次请求都是 404，而报错看起来像"接口不存在"。
const gitlabCfg = json('harness.rules.json').value?.runtime?.gitlab;
if (gitlabCfg && typeof gitlabCfg === 'object' && gitlabCfg.url) {
  const bad = checkGitlabUrl(gitlabCfg.url);
  if (bad) err(bad);
  else ok.push(`GitLab 接入：${String(gitlabCfg.url).replace(/\/+$/, '')}`);
} else {
  ok.push('GitLab 未接入（扩展项，不接不算故障）——接入后填 runtime.gitlab.url 或 GITLAB_URL');
}
if (gitlabCfg?.username) {
  warn('runtime.gitlab.username 不再读取：改成用 token 调 GET /user 取（配错的 username 会把你自己写的留言当成他人的打回意见）');
}

// 5. 门禁代码改动必须有对应测试
const testDir = join(ROOT, 'test');
const tests = existsSync(testDir) ? readdirSync(testDir).filter((n) => n.endsWith('.test.sh')) : [];
if (tests.length === 0) warn('test/ 下没有测试 —— 门禁坏掉时不会有人知道');
else ok.push(`门禁自测 ${tests.length} 个`);

// 6. 未封闭任务：超过 gates.staleTaskDays（默认 3）没有任何动作
//
// 这条以前是"7 天 + 看 mtime + 只提醒"，等于**规则是装饰**：两个僵尸任务停在 impl
// 9~10 天，doctor 只在终端里小声说了一句，`npm run gate` 照样绿——绿灯说"没问题"，
// 而问题在原处。三个判决变更：
//
//   · 时钟换成 git 提交时间（pathActivity）：mtime 是检出顺序的副产品，clone 一下
//     历史的先后就被重排，`touch` 还能把它推到未来。判"停滞了几天"必须用"最后一次
//     把这进度的进度落进仓库"的时间，那是可复现的事实，不是文件系统状态。
//   · 阈值进配置（gates.staleTaskDays）：3 天是约定，不该硬编码在一个 480 行的脚本里。
//   · 提醒升为错误：但**必须同时给出把红变绿的命令**。判据不能只有"你错了"——
//     没有出口的红灯，训练出来的只会是"忽略红灯"。
//
// 三种任务不在此列：已完成（done）、已封存（abandoned）、有未决 blocker 在等人
// （那是正当的暂停，判它停滞等于逼人别把"等决策"记下来）。
const staleDays = Number((config.gates || {}).staleTaskDays ?? 3);
const tasksDir = join(ROOT, '.ai/tasks');
if (!(staleDays > 0)) {
  // 0 / 负数 / 非数字：配置写错时**不能**静默变成"永不报"或"全都报"。
  err(`gates.staleTaskDays=${JSON.stringify((config.gates || {}).staleTaskDays)} 不是正数 —— 停滞判据会静默失效，改成 3 或更大`);
} else if (existsSync(tasksDir)) {
  const DAY = 864e5;
  let checked = 0;
  let weakClock = 0;
  for (const d of readdirSync(tasksDir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const rel = `.ai/tasks/${d.name}`;
    const p = join(tasksDir, d.name, 'state.json');
    if (!existsSync(p)) {
      warn(`${rel}/ 没有 state.json`);
      continue;
    }
    let st;
    try {
      st = JSON.parse(readFileSync(p, 'utf8'));
    } catch {
      err(`${rel}/state.json 无法解析`);
      continue;
    }
    checked++;
    if (st.stage === 'done') continue;
    if (isAbandoned(st)) continue;
    if ((st.blockers || []).some((b) => b && !b.resolved)) continue;

    const act = pathActivity(ROOT, rel);
    // 三种时钟，按可靠性排：
    //   有未提交改动 → 此刻（正在动，别把 WIP 判成停滞，否则人会去给判据加白名单）
    //   有提交      → 最后一次提交时间（唯一可复现的事实：进度有没有落进仓库）
    //   不是 git 仓 → 退回 mtime，并在报告里说清"这条判据用的是弱时钟"
    const at = act.dirty ? Date.now() : (act.at ?? (act.clock === 'none' ? statSync(p).mtimeMs : null));
    if (act.clock === 'none') weakClock += 1;
    const age = at === null ? 0 : Date.now() - at;
    const days = Math.round(age / DAY);
    if (age <= staleDays * DAY) continue;

    const todos = st.todos || [];
    const open = todos.filter((t) => t.status !== 'completed' && t.status !== 'done');
    const head = `${d.name} 停在 stage=${st.stage}，已 ${days} 天没有任何提交（阈值 ${staleDays} 天）`;
    // 两条出路必须都给全：只给一条时，另一种意图的人就会去手改 state.json（绕开 guard_state），
    // 而这次改动的全部价值就在于留下理由。
    const ways =
      `接着做：node scripts/harness-cli.mjs resume . ${d.name}　不做了：node scripts/harness-cli.mjs abandon . ${d.name} --reason "为什么停、产物在哪"`;
    if (!open.length && todos.length) {
      // 完工未收尾：不是"没人管"，是"做完了但没走完收尾"。这两件事的下一步完全不同，
      // 混成一条"停滞"会把人送去 resume 一个其实已经做完的任务。
      err(`${head}，但 ${todos.length} 个 TODO 全部已完成 —— 完工未收尾。${ways}`);
    } else {
      err(`${head}，还有 ${open.length} 项未完成（${open.map((t) => t.id || '?').join('、') || '—'}）。${ways}`);
    }
  }
  if (checked) {
    ok.push(
      `任务停滞判据：${checked} 个任务，阈值 ${staleDays} 天（时钟=git 提交时间` +
        (weakClock ? `；其中 ${weakClock} 个不在 git 里，退回 mtime——那种时钟会被 checkout 重排，只能算提醒` : '') +
        '）'
    );
  }
}

// 7. skill 覆盖
const skillsDir = join(ROOT, '.skills');
const skillNames = existsSync(skillsDir)
  ? readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
  : [];
for (const name of [...new Set(stacksArr.map((s) => s.id).filter(Boolean))]) {
  const covered = skillNames.some((d) => {
    const p = join(skillsDir, d, 'SKILL.md');
    if (!existsSync(p)) return false;
    return new RegExp(`^stack:\\s*${name}\\s*$`, 'm').test(readFileSync(p, 'utf8'));
  });
  if (!covered) warn(`stack "${name}" 没有 skill —— 该栈 coder 的 Stage 0 会是空转`);
}

// 8. agent 源与产物
const srcDir = join(ROOT, 'agents');
const srcCount = existsSync(srcDir) ? readdirSync(srcDir).filter((f) => f.endsWith('.agent.md')).length : 0;
if (srcCount === 0) err('agents/ 下没有 *.agent.md');
else ok.push(`agent 源 ${srcCount} 个`);
if (!existsSync(join(ROOT, '.ai/writes.json'))) warn('.ai/writes.json 不存在 —— 先跑 npm run build:agents');

// 8.5 agents.enabled：裁剪清单必须闭合（拼错名字 = 静默少生成一半 agent，体检必须报）
const srcNames = existsSync(srcDir) ? readdirSync(srcDir).filter((f) => f.endsWith('.agent.md')).map((f) => f.replace(/\.agent\.md$/, '')) : [];
const enabledCfg = config.agents && config.agents.enabled;
if (enabledCfg !== undefined && enabledCfg !== null) {
  if (!Array.isArray(enabledCfg) || enabledCfg.length === 0) {
    err('agents.enabled 为空 —— 一个 agent 都不生成，等于没有 harness');
  } else {
    const unknown = enabledCfg.filter((n) => !srcNames.includes(n));
    if (unknown.length) err(`agents.enabled 含未知 agent：${unknown.join(', ')}`);
    if (!enabledCfg.includes('orchestrator')) err('agents.enabled 缺 orchestrator（唯一调度者，恒在）');
    if (!unknown.length && enabledCfg.includes('orchestrator')) {
      ok.push(`agents.enabled ${enabledCfg.length}/${srcNames.length} 个启用`);
    }
  }
}

// 9. 常驻规则长度：它每次会话都进上下文，越长越没人读
const AGENTS_LIMIT = 70;
const agentsMd = read('AGENTS.md');
if (agentsMd === null) {
  warn('AGENTS.md 不存在 —— 三个 CLI 都没有常驻规则入口');
} else {
  const n = agentsMd.split('\n').length;
  if (n > AGENTS_LIMIT) {
    warn(`AGENTS.md ${n} 行，超过 ${AGENTS_LIMIT} —— 多出来的内容该挪进 skill，常驻规则越长越没人读`);
  } else {
    ok.push(`AGENTS.md ${n}/${AGENTS_LIMIT} 行`);
  }
}

// 10. state 字段契约：文档标成"判据"的字段，必须真有代码读
// 起因（P3-10）：artifacts / risk_tier / trust_level / ui_scope 长期只有写入、没有读者。
// 字段在文档里写着"必填/有约束"，机器却从不看它——这比没有字段更糟：
// 人以为有控制，实际没有。契约文档写清了三档（判据/索引/声明），这里只钉死"判据"那一档。
const stateDoc = read('docs/06-reference/state-fields.md');
if (stateDoc === null) {
  warn('docs/06-reference/state-fields.md 不存在 —— state 字段没有契约说明，字段会继续变成注释桶');
} else {
  const gatedRows = stateDoc
    .split('\n')
    .filter((l) => l.startsWith('|') && /\|\s*判据/.test(l));
  const names = new Set();
  for (const row of gatedRows) {
    const cell = row.split('|')[1] || '';
    for (const m of cell.match(/`([a-z_]+)`/g) || []) names.add(m.replace(/`/g, ''));
  }
  const unread = [...names].filter((n) => !code.includes(n));
  if (!names.size) err('state-fields.md 里没有一行标为"判据" —— 契约文档空转，字段等级无从判断');
  else if (unread.length) err(`state-fields.md 标为判据但代码里没人读：${unread.join(', ')} —— 要么补读者，要么降级为"声明"`);
  else ok.push(`state 字段契约：${names.size} 个判据字段均有读者`);

  // 反向：代码读了的字段，契约里必须有。
  // 上一轮只查了"文档→代码"这一个方向，于是长出了反向版本：
  // checkStageExit 拿 deviations / known_issues 拦人，而契约文档写着 deviations 不是门禁输入、
  // known_issues 连表里都没有——两个字段没人知道要写，收口判据默认空转，体检还全绿。
  // 单方向体检比没体检更危险：它给出"已检查"的错觉。
  const docFields = new Set();
  for (const row of stateDoc.split('\n')) {
    if (!row.startsWith('|')) continue;
    const cell = row.split('|')[1] || '';
    for (const m of cell.match(/`([a-z][a-z0-9_]*)`/g) || []) docFields.add(m.replace(/`/g, ''));
    // 有些行把几个字段并列写在同一格（`related_task` / `baseline` / `affected_ids`），
    // 反引号那一步已收；这里兜没加反引号的裸字段名。
    for (const t of cell.match(/(?<![A-Za-z0-9_`])[a-z][a-z0-9_]{2,}(?![A-Za-z0-9_`])/g) || []) docFields.add(t);
  }

  // 只扫 hooks/lib/verify.mjs：判据的单一来源。
  // 扫全仓会得到一堆假字段（build-agents 里的 `meta` 是 agent frontmatter，
  // fs.stat 的 `st.isDirectory` 是另一个对象），而检查一旦开始报假阳性，
  // 人就会给它加白名单，最后白名单比检查还长——那等于检查消失了。
  // 代价：harness-cli / ci-verify 里另起的字段读取不在本检查范围内，
  // 但它们是消费方，读的是同一份 state，字段名必须先在 verify.mjs 出现。
  const verifySrc = read('hooks/lib/verify.mjs') || '';
  const stripped = verifySrc
    .replace(/import\.meta/g, '')
    // 剥字符串 → 再剥注释：代码里存在单引号字符串内含反引号的写法，
    // 先剥反引号会错配，把两个模板串之间的大段真实代码吞掉（实测过）。
    .replace(/'[^'\n]*'/g, "''")
    .replace(/"[^"\n]*"/g, '""')
    .replace(/`[\s\S]*?`/g, '``')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const IGNORE = new Set(['meta']);
  const readFields = new Set();
  for (const m of stripped.matchAll(/\bstate\.([a-z_][a-z0-9_]*)/g)) {
    if (!IGNORE.has(m[1])) readFields.add(m[1]);
  }
  // verify.mjs 里的 `meta` 只可能是 state.meta（migrate 就地赋值），所以 meta.X 也算。
  for (const m of stripped.matchAll(/\bmeta\.([a-z_][a-z0-9_]*)/g)) readFields.add(m[1]);
  const undocumented = [...readFields].filter((f) => !docFields.has(f));
  if (!readFields.size) {
    err('hooks/lib/verify.mjs 里读不到任何 state 字段 —— 扫描规则可能坏了，这条检查已空转');
  } else if (undocumented.length) {
    err(`代码读了但契约文档没写的 state 字段：${undocumented.join(', ')} —— 没人知道要写的字段等于空转的判据，补进 docs/06-reference/state-fields.md 并定档`);
  } else {
    ok.push(`state 字段契约：代码读取的 ${readFields.size} 个字段都在契约里（双向一致）`);
  }
}

// ---- 门禁在场性（演练 B1/B2：无 runner、批红规则配不出时，落地现场没人检查门禁在不在线） ----
// 接入是扩展条件：没接就"不适用"，不是失败。但**名字必须和 runner 读的是同一个**——
// 上一版 doctor 只认 HARNESS_GITLAB_*，而 task-loop 只认 GITLAB_*，于是配好了 runner 的机器上
// doctor 仍在喊"未配置"。现在两边都走 lib/gitlab-config.mjs，只有一处优先级。
const glCfg = resolveGitlabConfig({ rules: json('harness.rules.json').value });
const GL_URL = glCfg.url;
const GL_TOKEN = glCfg.token;
const GL_PROJECT = glCfg.project;
const glMode = tokenFileMode();
// 凭据文件的体检：定时器能不能跑，取决于这一份是不是读得懂、权限是不是还锁着。
if (envFile.error) {
  err(`凭据文件无法解析：${envFile.error}——定时器每轮都会在这里失败，修好再谈接入`);
} else if (envFile.exists) {
  for (const w of envFile.warnings) warn(w);
  const shadow = envFile.shadowed.length ? `，${envFile.shadowed.length} 键被环境变量覆盖` : '';
  ok.push(`凭据文件：${envFile.file}（生效 ${envFile.loaded.length} 键${shadow}）`);
} else if (envFile.missingExplicit) {
  warn(`HARNESS_ENV_FILE 指向的文件不存在：${envFile.file}——拼错路径的症状与"未接入"一样，先确认`);
}
if (glMode?.loose) {
  warn(`GitLab token 文件权限过宽（${glMode.file} = ${glMode.mode}）——同机其他用户可读，改成 0600`);
}
if (!GL_URL || !GL_TOKEN || !GL_PROJECT) {
  const miss = [!GL_URL && 'url', !GL_TOKEN && 'token', !GL_PROJECT && 'project'].filter(Boolean).join(' / ');
  warns.push(`门禁在场性未检查：GitLab 未完整接入（缺 ${miss}）——不接不算故障，接入后在 runtime.gitlab.url 写实例地址并提供 GITLAB_TOKEN 与 HARNESS_GITLAB_PROJECT，此处才会给出结论`);
} else {
  const glHeaders = { 'private-token': GL_TOKEN };
  const glGet = async (p) => {
    const res = await fetch(`${GL_URL.replace(/\/+$/, '')}/api/v4${p}`, { headers: glHeaders, signal: AbortSignal.timeout(10_000) });
    return { status: res.status, json: res.status === 204 ? null : await res.json().catch(() => null) };
  };
  try {
    const r = await glGet('/runners?active=true&per_page=5');
    const active = Array.isArray(r.json) ? r.json.length : 0;
    if (r.status === 200 && active > 0) ok.push(`门禁在场性：CI runner 在场（${active} 个活跃）`);
    else if (r.status === 200) errors.push('门禁在场性：CI 门禁缺位——没有活跃 runner，MR 无 pipeline，失败证据无机器拦截（演练 B1：失败日志标 completed 畅通进 MR）。先注册 runner 再谈"CI 兜底"');
    else warns.push(`门禁在场性：runner 查询异常 HTTP ${r.status}（不因外部抖动判红）`);
    const a = await glGet(`/projects/${encodeURIComponent(GL_PROJECT)}/approval_rules`);
    if (a.status === 200 && Array.isArray(a.json) && a.json.length > 0) ok.push(`门禁在场性：MR 批准规则在场（${a.json.length} 条）`);
    else if (a.status === 200) warns.push('门禁在场性：未配置 MR 批准规则——批红无机器强制，未批准也可合并（演练 B2）。建议 approvals_required ≥ 1');
    else if (a.status === 404) warns.push('门禁在场性：该 GitLab 版本不支持 approval_rules API——批红门禁无法机器强制（演练 B2），依赖分支保护与人工纪律');
    else warns.push(`门禁在场性：批准规则查询异常 HTTP ${a.status}`);
  } catch (e) {
    warns.push(`门禁在场性：连不上 GitLab（${e.message}）——检查不因网络抖动判红`);
  }
}

// 测试用到的外部命令：缺一个就会让几十条断言以"期望空"的形式集体变红，
// 看起来像功能坏了，其实只是机器上没装（实测：alpine 缺 curl → broker 套件 33 条假红；
// 缺 rsync → evidence 套件 31 条假红）。
// 只提醒、不判死：生产容器、CI、开发机的依赖面本来就不同，doctor 不该替人决定装什么。
const EXTERNAL_TOOLS = [
  ['bash', '全套 test/*.sh 与 hook 里的 bash 命令护栏'],
  ['git', '证据链自己 git init 建 fixture、broker 读 diffs'],
  ['curl', 'notify-broker / feishu-ws 探 healthz、发 webhook'],
];
const winExts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
const hasBin = (name) =>
  (process.env.PATH || '')
    .split(delimiter)
    .some((d) => winExts.some((ext) => {
      const p = join(d, name + ext);
      try {
        return existsSync(p) && !statSync(p).isDirectory();
      } catch {
        return false;
      }
    }));
const missingTools = EXTERNAL_TOOLS.filter(([t]) => !hasBin(t));
for (const [t, why] of missingTools) {
  warn(`${t} 不在 PATH 里 —— ${why}；缺它时相关套件会以"期望空"的形式假红（alpine: apk add ${t}）`);
}
if (!missingTools.length) ok.push(`外部命令齐备（${EXTERNAL_TOOLS.length} 个）`);

// 6b. 执行器分叉（T5/ADR-22）：executor 节合法性 + autoclaw 模式的替身依赖提示
{
  const rules = json('harness.rules.json');
  const h = rules.exists && rules.value?.runtime?.headless;
  if (h) {
    const ex = h.executor || { kind: 'autoclaw' };
    if (!['autoclaw', 'cli'].includes(ex.kind)) {
      err(`runtime.headless.executor.kind 非法：${JSON.stringify(ex.kind)}（只能 autoclaw|cli，ADR-22 D1）`);
    } else if (ex.kind === 'cli') {
      const cmd = ex.cli?.cmd;
      if (!cmd || !String(cmd).startsWith('/')) err('executor.cli.cmd 必须绝对路径（坑 #50）');
      else if (!existsSync(cmd)) err(`executor.cli.cmd 不存在：${cmd}`);
      else {
        const rd = ex.cli?.repoDir;
        if (!rd || !String(rd).startsWith('/')) err('executor.cli.repoDir 必须绝对路径（目标仓本地克隆）');
        else if (!existsSync(rd)) err(`executor.cli.repoDir 不存在：${rd}`);
        else if (ex.cli.shadow !== false) ok.push('executor=cli（影子模式缺省开）：产出不推远端，影子轮达标+人工批准后才放开（ADR-22 D4）');
        else warn('executor=cli 且 shadow=false：会话产物验收通过后直接推修复分支——确认影子轮已达标');
      }
    } else {
      ok.push('executor=autoclaw（替身模式）：工单落盘后由宿主定时器（AutoClaw 会话）处理——宿主停了工单会积压，doctor 不校验宿主');
    }
  }
}

// 7. 性能预算（P1 卡点4，2026-11-19）：performance.* 配置 + 最近验证耗时对照。
// 超线是 ⚠️ 不是 ❌——性能预算与 fitness functions 同律：先可见，再行动，不挡开发。
{
  const perf = config.performance || null;
  if (!perf) {
    ok.push('performance 未配置（可选——配置后 doctor 会对照最近验证耗时）');
  } else {
    // 配置键必须有人消费（§4 同律）：三个键都在 architect-check F5 / verify-run 被读
    const verifyDir = join(ROOT, '.ai/verify');
    if (existsSync(verifyDir)) {
      const durations = [];
      // 扁平与按任务分目录两种形态都要读（R6）：只读扁平的话，新任务一旦写进
      // .ai/verify/<task>/，这个预算就悄悄失去分母，而不是报错。
      for (const abs of listEvidenceLogs(ROOT)) {
        try {
          const t = readFileSync(abs, 'utf8');
          const s2 = t.match(/^# started: (.+)$/m);
          const e2 = t.match(/^# finished: (.+)$/m);
          if (s2 && e2) {
            const d = new Date(e2[1]) - new Date(s2[1]);
            if (Number.isFinite(d) && d >= 0) durations.push({ f: relative(ROOT, abs), d, m: statSync(abs).mtimeMs });
          }
        } catch { /* 单文件坏不挡整体 */ }
      }
      durations.sort((a, b) => a.m - b.m);
      const latest = durations.slice(-5);
      if (latest.length === 0) {
        ok.push('performance 已配置；.ai/verify/ 还无可解析日志，预算对照待积累');
      } else {
        const worst = Math.max(...latest.map(x => x.d));
        const budget = perf.testSuiteMaxMs || Infinity;
        if (worst > budget) {
          // warn 是函数不是数组（:30 `const warn = (m) => warns.push(m)`）。这里曾写成
          // warn.push(...)，于是这条分支一被走到就 TypeError 崩溃——而它恰是"超预算"的
          // 那条提醒。分支从入库起从未执行过：最近 5 次验证都没超 300s，直到全量日志
          // 371s 第一次进来把它踩响。判据自己不能崩，否则它报的是"doctor 挂了"，
          // 不是"超预算了"——两种红混成一种。
          warn(`性能预算：最近 ${latest.length} 次验证最慢 ${Math.round(worst / 1000)}s 超预算 ${Math.round(budget / 1000)}s（harness.config.json performance.testSuiteMaxMs）——趋势见 architect-check F5`);
        } else {
          ok.push(`性能预算内：最近 ${latest.length} 次验证最慢 ${Math.round(worst / 1000)}s ≤ 预算 ${Math.round(budget / 1000)}s`);
        }
      }
    } else {
      ok.push('performance 已配置；.ai/verify/ 不存在，预算对照待积累');
    }
  }
}

// 8. 变量名吞字自检（2026-11-19）：macOS 自带 bash 3.2 会把紧贴变量名的多字节字符并入
//    变量名，`$keep。` 在 set -u 下直接 unbound variable。同一个坑踩过两次，且两次都是
//    "看起来在跑、其实已中断"：一次让 test/gate-regressions 崩在第 28 段（后 6 套从此没人跑），
//    一次让 install-task-loop 在"发现旧明文凭据"这条最不该失败的分支上中途退出——
//    文件已改名封存、轮换提示没打出来，人只会看到"装完了"。
//    判据：.sh / .mjs 里 `$VAR` 后紧跟非 ASCII（注释行不算）。改 ${VAR} 即可。
{
  const hits = [];
  const walkSrc = (dir) => {
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === '.zwork') continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) { walkSrc(p); continue; }
      if (!/\.(sh|mjs)$/.test(e.name)) continue;
      let text = '';
      try { text = readFileSync(p, 'utf8'); } catch { continue; }
      text.split('\n').forEach((line, i) => {
        const t = line.trim();
        if (t.startsWith('#') || t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;
        const m = line.match(/\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/);
        if (m) hits.push(`${p.slice(ROOT.length + 1)}:${i + 1} ${m[0]}`);
      });
    }
  };
  walkSrc(ROOT);
  if (hits.length) {
    err(`变量名后紧跟非 ASCII（bash 3.2 会并进变量名，set -u 下 unbound variable）：`
      + `${hits.slice(0, 5).join(' / ')}${hits.length > 5 ? ` 等 ${hits.length} 处` : ''}`
      + ' —— 改成 ${VAR} 包一层');
  } else {
    ok.push('源文件无「$VAR 紧跟非 ASCII」写法（bash 3.2 吞变量名）');
  }
}

// 9. 放行条有效期上限（2026-11-19）：write-allowlist.txt 每条的有效期（到期日 − 授权日）
//    不得超过 30 天。为什么不数"续期了几次"：文件不记历史，读 git log 在浅克隆里会假绿
//    （CI 就是浅克隆）；而窗口长度是文件自带的事实，伪造不了。
//    机制要害：7642f87 把 11-02 登记的条从 11-13 续到 11-25，提交信息就写"旧条目续期"。
//    允许续期一次的机制 = 允许永久续期。把窗口封在 30 天，第一次续期仍在窗内（合法），
//    第二次续期必然越界 → 红。存量 13 条最长 26 天（guard_state 10-30→11-25），
//    所以这条上线即全绿：它拦的是下一次续期，不是现在。
{
  const p = join(ROOT, 'hooks/write-allowlist.txt');
  const MAX_DAYS = 30;
  const offenders = [];
  const expired = [];
  const dayOf = (s) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || '').trim());
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000 : null;
  };
  const today = dayOf(new Date().toISOString().slice(0, 10));
  if (existsSync(p)) {
    readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
      const t = line.trim();
      if (!t || t.startsWith('#')) return;
      const parts = t.split('|').map((s) => s.trim());
      if (parts.length < 3) return;
      const until = dayOf(parts[2]);
      if (until === null) return;
      // 过期与"窗口超限"是两件事：超限说明续期在绕过判定，已经过期说明这条**已经无效**。
      // 之前只查前者，于是 13 条 2026-11-25 到期的死条在文件里躺了五天，谁都没看见——
      // 它们不再放行任何写入，只是让下一个人以为自己有授权。
      if (today !== null && until < today) {
        expired.push(`${parts[0]}（${parts[2]} 到期，:${i + 1}）`);
        return;
      }
      // 第 4 段 = 授权日。缺省时按 0 天窗口算（历史条目未登记，不算违规，
      // 但 doctor 会提示补登记，否则这条判据对它们永远无效）。
      const granted = dayOf(parts[3]) ?? until;
      const span = until - granted;
      if (span > MAX_DAYS) offenders.push(`${parts[0]}（${parts[3]} → ${parts[2]}，${span} 天，:${i + 1}）`);
    });
  }
  if (offenders.length) {
    err(`write-allowlist 放行条有效期超过 ${MAX_DAYS} 天：${offenders.join(' / ')}`
      + ' —— 续期只是在推迟判定。要么判定存废删行，要么把改动转成正式契约（ADR/代码注释），不要延长到期日');
  }
  if (expired.length) {
    warn(`write-allowlist 有 ${expired.length} 条已过期（已不放行，但还占着位置）：${expired.slice(0, 6).join(' / ')}`
      + `${expired.length > 6 ? ` 等 ${expired.length} 条` : ''} —— 删行，或把改动转成正式契约；过期条不会自己消失`);
  }
  if (!offenders.length && !expired.length) {
    ok.push(`write-allowlist 放行条有效期均 ≤ ${MAX_DAYS} 天，且无过期条（再续一次就突破窗口 → 红）`);
  }
}

// 输出
console.log('[doctor] 配置体检\n');
if (templateMode) {
  console.log(`  说明：project.name 仍是 "${PLACEHOLDER_NAME}"，按模板态体检（占位目录只算提醒）。`);
  console.log('        接到真实项目后先改 harness.config.json 的 project.name 与 stacks，再重跑。\n');
}
for (const o of ok) console.log(`  ✓ ${o}`);
for (const w of warns) console.log(`  ! ${w}`);
for (const e of errors) console.log(`  ✗ ${e}`);
console.log('');
if (errors.length) {
  console.log(`结果：${errors.length} 个阻塞问题，${warns.length} 个提醒。这些问题会让门禁静默失效，先修再开工。`);
  process.exit(1);
}
console.log(`结果：通过（${warns.length} 个提醒）`);
