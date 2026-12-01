/**
 * close —— 任务一键收尾（2026-11-14，U4/U5/U7 修复）。
 *
 * 为什么需要它：S 档从 init 到 done 的"最小合法路径"此前只存在于读过源码的人脑子里
 * ——gate 日志要在特定状态组合下产生（自指：gate 校验的状态还没引用它自己的证据），
 * 收尾要手填 todos 的 verify/audit 四项、retro 命名、多轮状态翻转。走查定性为 S1。
 * close 把这条路固化成一个命令：
 *
 *   1. 前置检查：todos 全完成（收尾 gate TODO 除外，缺则自动补 pending）
 *   2. retro：artifacts.retro 已指文件则用之；缺则按新规生成 retro/<slug>-*.md 模板
 *   3. bootstrap：stage 落到 impl、gate TODO pending → 跑 gate（verify-run --task 包装，
 *      日志带归属头）→ 绿则翻 done（gate TODO completed + ci/retro 记 pass）；
 *      红则状态还原、指路日志路径，exit 1
 *   4. 幂等：已 done 直接说已收尾
 *
 * gate 命令固定为 npm run gate（在目标仓跑）——测试桩化见 test/harness-cli.test.sh §52 注释。
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { die, writeAtomic, assertWritableUnder, nowIso, gitDirty, dirtyOutsideDeclared } from './shared.mjs';
import { migrate, checkStageExit } from '../../../hooks/lib/verify.mjs';

export function cmdClose(target, slug, opts = {}) {
  if (!slug) die('用法: harness close <项目> <slug> [--by <名字>]', 64);
  const statePath = join(target, `.ai/tasks/${slug}/state.json`);
  if (!existsSync(statePath)) die(`任务不存在：${statePath}`, 64);
  let state;
  try {
    state = migrate(JSON.parse(readFileSync(statePath, 'utf8'))).state;
  } catch (e) {
    die(`state 无法解析：${e.message}`, 1);
  }
  if (state.stage === 'done') {
    console.log(`已收尾过：${slug}（stage=done）——无事可做`);
    return 0;
  }

  const meta = state.meta || {};
  const tier = meta.flow_tier || 'S';

  // ---- 1. gate TODO：缺则补 pending；其余 TODO 必须已完成 ----
  let todos = Array.isArray(state.todos) ? state.todos : [];
  // 日志/TODO id 按 slug 派生：固定 id 会在第二个任务上撞归属保护
  // （verify-run 拒绝覆盖被他人引用的证据——实测 usability-fixes 后 ack-hotfix 即撞）。
  const gateId = `CLOSE-GATE-${String(slug).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 60)}`;
  // 这条 TODO 是 close 自己造的，验收标准也只能由它给：新任务（schema v2，
  // acceptance_required=true）在完成态会逐条判 acceptance，漏了就等于
  // "工具生成的叶子不受自己定的规矩约束"——收尾处最不该出现这种例外。
  const GATE_ACCEPTANCE =
    '`npm run gate` 退出码 0，且 .ai/verify/<slug>/CLOSE-GATE-<slug>.log 存在、头里有 # exit_code: 0 与 # task 归属';
  let gateTodo = todos.find((t) => t.id === gateId);
  if (!gateTodo) {
    gateTodo = {
      id: gateId,
      title: '收尾 gate 全量（close 自动）',
      status: 'pending',
      files: [],
      verify: null,
      ooda_stage: 'act',
      audit: null,
      acceptance: GATE_ACCEPTANCE,
    };
    todos.push(gateTodo);
  } else if (!gateTodo.acceptance) {
    // 重跑兼容：v2 之前建的 CLOSE-GATE 叶子没有这个字段，补上而不是判它红。
    gateTodo.acceptance = GATE_ACCEPTANCE;
  }
  const open = todos.filter((t) => t.id !== gateId && t.status !== 'completed' && t.status !== 'done');
  if (open.length) {
    die(`还有 ${open.length} 个 TODO 未完成（${open.map((t) => t.id).join('、')}）——先做完或移出本任务，close 只管收尾`, 1);
  }
  // 路径必须与 verify-run 的写入位置一致（R6）：声明了 --task 就写进 .ai/verify/<task>/。
  // 这里写成扁平的话，close 会去一个不存在的文件上判"gate 没产出证据"。
  const logRel = (gateTodo.verify && gateTodo.verify.log_path) || `.ai/verify/${slug}/${gateId}.log`;

  // ---- 2. retro：新规要求文件名以 slug 开头（checkRetroLanding）----
  let artifacts = state.artifacts && typeof state.artifacts === 'object' ? state.artifacts : {};
  if (Array.isArray(artifacts)) artifacts = {};
  if (!artifacts.retro) {
    const retroRel = `retro/${slug}-收尾.md`;
    const retroAbs = join(target, retroRel);
    if (!existsSync(retroAbs)) {
      mkdirSync(join(target, 'retro'), { recursive: true });
      writeFileSync(retroAbs, `# ${slug} 收尾（close 生成模板）\n\n> 由 harness close 于 ${nowIso().slice(0, 10)} 生成——把做了什么、留下什么经验填进来，\n> 三五行就够；空模板交差会被 CR 打回。\n\n## 做了什么\n\n（TODO）\n\n## 放宽口径\n\n（跑 \`node scripts/ledger-report.mjs --known\` 贴计数；没有 known 项就写「无」。\n这条栏位存在的理由：R2 之后 known 是唯一的放宽通道，没人数的放宽等于没有门禁）\n\n## 留下的经验\n\n（TODO）\n`);
    }
    artifacts.retro = retroRel;
  }
  const retroAbs = join(target, artifacts.retro);
  if (!existsSync(retroAbs)) die(`artifacts.retro 指向的文件不存在：${artifacts.retro}`, 1);

  // ---- 2.5 越界改动（R1 接线的落点）----
  // 为什么在 close 处拦：共用工作区是复盘里最贵的四笔账的共同根因（166 个脏文件让
  // diff 解析零命中、commit 记成 unknown、跨栈证据误过期、stash 事故）。worktree
  // 只解决了"建树"，没有一条命令会因为"别人的改动还在树里"而停下来——直到这里。
  // 判据与 `worktree status` 同源（shared.mjs），否则两处会给出互相打脸的结论。
  const dirty = gitDirty(target);
  if (dirty === null) {
    console.log('[close] 目标不是 git 仓库（或 git 不可用）——跳过越界检查。这次收尾没有"改动归属"这层证据。');
  } else {
    // retro 由 artifacts 声明、不进 todos，所以单独放行；.ai/ 整体放行（状态与证据随时可写）。
    const { violations } = dirtyOutsideDeclared(dirty, state, [artifacts.retro]);
    if (violations.length) {
      if (opts.allowOutside) {
        meta.outside_ack = {
          at: nowIso(),
          reason: opts.allowOutside,
          count: violations.length,
          files: violations.slice(0, 50),
          truncated: violations.length > 50,
        };
        console.log(`[close] 有 ${violations.length} 个不属于本任务的改动，按 --allow-outside 放行（理由已记入 state.meta.outside_ack）：`);
        for (const v of violations.slice(0, 10)) console.log(`  · ${v}`);
        if (violations.length > 10) console.log(`  … 其余 ${violations.length - 10} 个见 state.meta.outside_ack.files`);
      } else {
        die(
          `工作区有 ${violations.length} 个不属于本任务的改动，先处置再收尾：\n` +
            violations.slice(0, 15).map((v) => `  · ${v}`).join('\n') +
            `${violations.length > 15 ? `\n  … 其余 ${violations.length - 15} 个同类` : ''}\n` +
            '\n处置三选一：\n' +
            '  1. 属于本任务 → 补进 state 的 todos[].files（它本来就该在改动清单里）\n' +
            '  2. 不属于 → 还回去。多半是另一个会话/另一个任务正在改的东西，\n' +
            '     在这上面收尾，等于把别人的半成品算成自己的交付\n' +
            '  3. 确实是仓里既有的旧账 → close ... --allow-outside "<为什么可以先不管>"\n' +
            '     放行会记进 state.meta.outside_ack（谁、何时、哪些文件、理由），不静默放过',
          1
        );
      }
    }
  }

  // ---- 3. 状态整形：S 档补缺的 skipped 站（逐站记名），review 记 pass ----
  let hist = Array.isArray(state.stage_history) ? state.stage_history : [];
  const had = new Set(hist.map((h) => h && h.stage).filter(Boolean));
  if (tier === 'S') {
    for (const st of ['rs', 'adr', 'fs_review', 'wbs']) {
      if (!had.has(st)) hist.push({ stage: st, gate: 'deferred', waived_by: 'S 档裁剪（close 补记）：无该阶段产出要求' });
    }
  }
  if (!had.has('impl')) hist.push({ stage: 'impl', gate: 'pass' });
  if (!had.has('review')) hist.push({ stage: 'review', gate: 'pass', note: 'close 收尾（套件见 CLOSE-GATE 日志）' });

  // 进入前完整快照（复审 A#1：旧版只快照 stage/todos，失败回滚不落盘还谎报"已还原"，
  // 磁盘残留 bootstrap 态——0374794 即实证）。失败时按快照 writeAtomic 回写。
  const prevState = JSON.parse(JSON.stringify(state));
  const finish = () => {
    gateTodo.status = 'completed';
    gateTodo.verify = { log_path: logRel, command: 'npm run gate（harness close）' };
    gateTodo.ooda_stage = 'audit';
    gateTodo.audit = {
      compile: 'PASS（gate 全量）',
      tests: 'gate 全量绿（见日志）',
      feature_complete: 'close 一键收尾',
      quality_clean: '日志带归属头（verify-run --task）',
    };
    hist.push({ stage: 'ci', gate: 'pass', note: `close：gate 全量绿（${logRel}）` });
    hist.push({ stage: 'retro', gate: 'pass', note: artifacts.retro });
    state.stage = 'done';
    // 零业务 TODO 的收尾（只有 CLOSE-GATE）：done-exit 判据要求说明为什么没有 todos
    if (!todos.some((t) => t.id !== gateId)) {
      state.meta = { ...meta, no_todo_reason: 'close 收尾：无业务 TODO（证据型/演练型任务），验证见 CLOSE-GATE 日志' };
    }
    state.stage_history = hist;
    state.artifacts = artifacts;
    state.todos = todos;
    state.gate_result = { stage: 'done', last_check: nowIso(), checks: [{ name: 'close: gate+retro+证据', pass: true }] };
    const exit = checkStageExit(state, target);
    if (exit.length) {
      rollback();
      die(`收尾判据未过（状态已按进入前快照回写）：\n${exit.map((f) => `  ✗ ${f.reason}`).join('\n')}`, 1);
    }
    writeAtomic(assertWritableUnder(target, `.ai/tasks/${slug}/state.json`), JSON.stringify(state, null, 2) + '\n');
  };
  const rollback = () => {
    writeAtomic(assertWritableUnder(target, `.ai/tasks/${slug}/state.json`), JSON.stringify(prevState, null, 2) + '\n');
  };

  // bootstrap 写盘：stage=impl + gate TODO pending —— 让 gate 的 verify:state 不校验
  // "done 需要一份它自己即将产出的证据"（自指困境，U5）。
  state.stage = 'impl';
  gateTodo.status = 'pending';
  state.todos = todos;
  state.stage_history = hist;
  state.artifacts = artifacts;
  writeAtomic(assertWritableUnder(target, `.ai/tasks/${slug}/state.json`), JSON.stringify(state, null, 2) + '\n');

  // ---- 4. 跑 gate（verify-run 包装：归属头 + 标准日志）----
  // 只跑真 gate：S 档折叠判据只认 cmd 含 npm run gate 的日志——留命令注入口等于
  // 教人造过不了判据的假证据（测试要提速就在目标仓把 gate 脚本桩化，命令行不变）。
  const gateCmd = 'npm run gate';
  console.log(`[close] ${slug}：bootstrap(impl) → 跑 gate：${gateCmd}`);
  const r = spawnSync('bash', [join(target, 'scripts/verify-run.sh'), '--task', slug, gateId, '--', ...gateCmd.split(' ')], {
    cwd: target,
    stdio: 'inherit',
    env: process.env,
  });
  const code = r.status;
  const logAbs = resolve(target, logRel);
  if (code !== 0 || !existsSync(logAbs)) {
    rollback();
    die(`gate 未过（exit=${code}）。日志：${logRel}\n状态已按进入前快照回写（${prevState.stage}）——修完重跑 close；不要手工改 state 绕`, 1);
  }
  finish();
  console.log(`[close] ${slug} 收尾完成：stage=done，gate 证据 ${logRel}，retro ${artifacts.retro}。`);
  console.log(`[close] 记得把证据日志与 retro 随代码提交入库（CI 口径只认 git 里的事实）。`);
  console.log('[close] 放宽口径计数（写进 retro 的「放宽口径」栏）：node scripts/ledger-report.mjs --known');
  return 0;
}

// ---- 使用建议（2026-11-19 p3-verify-rotation，体检"流程税 47:1"的效率面） ----
// 推荐工作流（替代手工两批提交）：
//   1. bash scripts/init-harness.sh <slug> S --type <type> ...
//   2. 写代码 + 测试 + 文档
//   3. 对每个 todo 跑 verify-run 取证
//   4. git add <文件清单> && git commit  （第一批：代码+测试+文档+state(impl)+日志）
//   5. node scripts/harness-cli.mjs close <项目> <slug>  （自动：gate→翻 done→retro）
//   6. git add .ai/tasks/<slug>/ .ai/verify/<slug>/ retro/ && git commit  （第二批：close 产物）
//
// close 省掉的手工步骤：gate TODO 自举（先跑日志再写 state 的鸡蛋问题）、
// stage 翻转链（ci→retro→done）、retro 文件命名与生成、gate_result 填写。
// 剩余手工：git add/commit（git 身份与文件清单是策略决策，不自动化）。
