# 方案：把门禁从「记录正确」改成「决策吞吐」

- 日期：2026-11-29
- 状态：**10 条全部落地（2026-11-30）：批 1（R10/R1）、批 2（R3/R9）、批 3（R5/R4/R6）、批 4（R2/R7/R8）；R6 的日志分目录一项明确未做（见第 7 节）**
- 进度以第 7 节「实施记录」为准。这一行曾被写成"待评审（未动工）"，而同一文件里
  批 1/批 2 的实施记录已经写到 11-30——状态行与正文打架，下一个人只会重读一遍方案。
- 10 条的真实完成度：完整 4（R1、R4、R5、R6 的判据部分）、带已修 bug 1（R10）、
  接线补齐 2（R3/R9）、按计划收窄 2（R2 未改 close/doctor；R7 未拆 573 行那份）、
  R8 落在 agent 定义上（没有运行时可验证的"预算墙"）——逐条的偏离写在 §7
- 依据：TDasset `tda.*` 配置键修复任务收官复盘（总时长约 5.5h，其中真正写代码 1h）
- 范围：harness-starter 自身（旁挂仓），不含产品仓代码

## 0 判据

复盘里 9 条问题，归到 4 个根因。这份方案只打根因，不逐条做"优化"：

| 根因 | 复盘现象 | 对应改动 |
|---|---|---|
| 关口没有作用域与基线 | 已登记旧偏差挡住"清零"；后端点注释让前端证据过期；166 个脏文件让 diff 解析零命中 | R1 R2 R6 |
| 文档当 agent 间通信媒介 | state.json 手改 60+ 次；验收标准三处各一份 | R4 R5 |
| 反馈环过长 | 等评审 1h10m；9 分钟套件跑 3 轮；压缩后重读 15m | R3 R7 R8 |
| 测试选择按引用图 | TDAConfig 337 引用 → 368 类 / 1.17 万用例 | R3 R9 |

三条硬约束，方案必须满足：

1. **零第三方依赖**（`package.json` 无 deps，node >= 18）——不能引 yaml/jsoup 之类
2. **这 10 条里有 7 条落在 `writeGuards.protected`**（`hooks/**`、`agents/**`、`harness.config.json`）——按本仓规则必须人工放行，所以"先出方案"是制度要求，不是拖延
3. **`npm run gate` 跑 35 个套件**——任何改动必须自带 `test/*.test.sh` 用例，否则自己就过不了自己的门

## 1 改动总表

| ID | 改动 | 主要落点 | 依赖 | 预期回收 |
|---|---|---|---|---|
| R1 | 一任务一 worktree | `scripts/lib/cli/worktree.mjs`(新)、`harness.config.json` projects[]、`verify-run.sh` | — | 50m（脏工作区/证据误伤/stash） |
| R2 | 关口声明「作用域+基线」 | `hooks/lib/verify.mjs`、`agents/code-reviewer.agent.md`、`close.mjs` | R5 | 35m（评审阻断误判） |
| R3 | 测试选择按失败模式 + 上限 | `scripts/test-select.mjs`(新)、`harness.config.json` gates | — | 50m（368 类→≤40 类） |
| R4 | state 只由程序写 | `scripts/lib/cli/state.mjs`(新)、`harness-cli.mjs` | — | 50m（60+ 次手改 + WBS 打回） |
| R5 | 阻塞项挂里程碑 | `hooks/lib/verify.mjs` migrate v1→v2、`state.example.json` | — | 20m（impl 卡死） |
| R6 | 证据按 scope 计新鲜度 | `verify-run.sh`、`hooks/lib/verify.mjs`、`.gitignore` | R1 | 25m（前端白跑 2–3 次） |
| R7 | 技能按任务类型给最小集 | `scripts/resolve-skills.mjs`、`.skills/harness/references/`、`check-skills.mjs` | — | 15m（压缩税） |
| R8 | 评审降为抽样器 + 预算墙 | `agents/code-reviewer.agent.md`、`scripts/lib/cli/review-packet.mjs` | R2 | 35m（2280 万 token） |
| R9 | 跨任务已知环境问题登记处 | `.ai/known-env-issues.json`(新)、`verify.mjs`、`ledger-report.mjs` | — | 25m（每任务重新定性） |
| R10 | 结构化文件写入护栏 | `hooks/guard_write.mjs`、`hooks/hooks.manifest.json` | — | 15m（yml 缩进事故） |

合计目标：5.5h → 2.5–3h。不可压缩部分：约 1h 编码 + 1h 真新失败定性。

---

## 2 逐条设计

### R1 一任务一 worktree

**现状锚点**：`harness.config.json` 的 `projects[]` 用 `dir: "../TDasset"` 旁挂，靠 `cd` 过去跑；`.ai/verify/` 是全局命名空间，`verify-run.sh` 里 `HARNESS_TASK` 只是"可选补丁"，注释里已承认踩过 T1 互覆盖。

**改法**：任务开始时给每个 `projects[]` 建独立工作树，任务内所有验证都在树内跑。

```jsonc
// harness.config.json → projects[]
"worktree": { "enabled": true, "root": "../.worktrees", "branchPrefix": "task/" }
```

```bash
node scripts/harness-cli.mjs worktree ensure --task <name> [--project backend]
node scripts/harness-cli.mjs worktree status --task <name>     # 脏文件是否越界
node scripts/harness-cli.mjs worktree drop   --task <name>     # 收尾时，先 --dry-run
```

- `ensure`：`git -C <dir> worktree add <root>/<task>-<project> -b task/<task>`；幂等（已存在则只做校验）
- `status`：`git status --porcelain` 里出现的路径必须命中 `state.todos[].files` 或 `.ai/**`，越界即报「越界改动清单」，`close` 时阻断
- `drop`：只删 `root` 下、名字与 task 严格匹配的树；先 `git worktree remove --dry-run` 同级检查，**不碰 stash、不碰主树**

**为什么这样能一次解决四个问题**：脏工作区不再影响证据（每条证据都产于干净树）；`commit` 永远可解析（R6）；前端证据不会被后端改动带脏；stash 这个动作从流程里消失——复盘里 50 分钟自伤有一半在这里。

**代价**：每树独立 `target/`，首轮编译变慢（`~/.m2` 天然共享，影响有限）；磁盘占用需在 `doctor.mjs` 里加一条提示。

**验收**：`test/worktree.test.sh` —— 建树幂等、越界清单、drop 不误删主树、`HARNESS_ROOT` 指向树内时 hook 仍生效。

---

### R2 关口声明「作用域 + 基线」

**现状锚点**：`state.example.json` 已有 `deviations[]` 和 `known_issues[]` 字段，但没有任何判据消费它们——这是"字段存在、语义缺失"的典型。`gates.verifyFreshnessHours: 72` 也是全局一把尺。

**改法**：每条门禁结论必须带三元组 `{scope, baseline, verdict}`。

```jsonc
"gates": [{
  "name": "code_review_blockers",
  "scope": "diff",              // diff | task | repo
  "baseline": "known_issues",   // none | known_issues
  "verdict": "pass",            // pass | fail | known | advisory
  "blocking": true,
  "items": [{ "rule": "unused-import", "file": "...", "fingerprint": "..." }]
}]
```

清零口径（`close.mjs` 与 `doctor.mjs` 共用）：

> 阻断清零 = 不存在 `scope === "diff" && blocking === true && verdict === "fail"` 的项。

`known_issues[]` 加指纹：`rule_id + file + 规范化片段`。评审报出的问题先做指纹匹配，命中即 `verdict: "known"`，**不再挡通过，但仍计数**——统计进 retro，反向驱动"该修了"。

**效果对照**：复盘里那条"已登记的旧偏差让清零不可能"，在旧口径下是硬阻断；新口径下它是 `scope: repo, known`，不挡本次合入。

**验收**：`test/gate-scope.test.sh` —— diff 外问题不阻断、known 项计入统计但不阻断、无基线的 fail 仍阻断（防止一放宽就全绿）。

---

### R3 测试选择按失败模式，不按引用图

**现状锚点**：`harness.config.json` 已有 `performance.testSuiteMaxMs: 300000`（5 分钟预算），但只被 doctor 当提醒看，没有接到"选择器"上。选择本身由 agent 自己推导，于是 `TDAConfig` 337 引用 → 368 类。

**改法**：新增独立选择器，把"影响面"从引用闭包换成失败模式映射。

```bash
node scripts/test-select.mjs --project backend --diff --json
# → { level: "L1", classes: [...], capped: true, reason: "config-map change → startup smoke", skipped: 328 }
```

三级策略（按 diff 特征分类，不做 AST）：

| 触发特征 | 级别 | 动作 |
|---|---|---|
| `src/main/resources/**`、`*Config*`、`*Constant*`、`dto/**`、枚举 | **L0** | 起服务 + health/actuator 探针，**不跑引用闭包** |
| `service/**`、`controller/**`、`repository/**` | **L1** | 只跑调用方里断言该行为的类 |
| `public`/`protected` 签名出现在 diff 的 `+`/`-` 行 | **L2** | 才允许全量 |

硬上限写进配置，超限自动降级并在证据头留痕：

```jsonc
"gates": { "testSelection": { "maxClasses": 40, "maxCases": 1500, "onCap": "sample", "sampleSeed": "diff-hash" } }
```

降级不是静默：证据头写 `# test-selection: L1 capped 40/368`，评审看得到"这是抽样通过"，人可以选择加跑。

**验收**：`test/test-select.test.sh` —— 配置类改动判 L0、service 改动判 L1、签名变更判 L2、超限降级带 seed 且可复现。

---

### R4 state.json 只由程序写

**现状锚点**：`guard_state.mjs` 拦"无证据完成态"，写入方式是 orchestrator 用 `Write/Edit`，全量 JSON 手工维护。复盘里改了 60+ 次、锚点失效重试 5–6 次。`templates/WBS-任务拆分.md` 只有 4 个固定章节（1 拆分树 / 2 依赖拓扑 / 3 统一验证收口 / 4 不作数的情况），却仍因标题和分隔符被打回。

**改法**：新增 `scripts/lib/cli/state.mjs`，8 个动词，全部**生成全量 JSON 后原子写**（tmp + rename），不再走 Edit——锚点失效从根上消失。

```bash
node scripts/harness-cli.mjs state todo add    <id> --text .. --stack backend --files a.java
node scripts/harness-cli.mjs state todo done   <id> --verify-log .ai/verify/<task>/<id>.log \
                                               --compile --tests pass --quality-clean --ooda audit
node scripts/harness-cli.mjs state gate        <name> --scope diff --verdict fail --blocking
node scripts/harness-cli.mjs state blocker add --question .. --options A,B --phase done --type decision
node scripts/harness-cli.mjs state blocker resolve <n> --decision .. --by <人>
node scripts/harness-cli.mjs state issue add   --fingerprint .. --verdict env
node scripts/harness-cli.mjs state wbs gen     --out docs/02-features/<x>.wbs.md
node scripts/harness-cli.mjs state fmt         # 键序白名单 + 2 空格 + todos 按 id 排序
```

三条设计要点：

1. **写前校验与 hook 同源**：直接调 `hooks/lib/verify.mjs` 的 `validateTodos / checkStage / checkStageExit`，程序写和手写一个标准。不能出现"CLI 能过、手写不能过"的第二套判据。
2. **`state fmt` 固定键序**：`meta → stage → stage_history → artifacts → todos → blockers → gate_result → deviations → known_issues`，数组按 id 排序。这样 `git diff` 只显示真变化，不会被重排淹没。
3. **`wbs gen` 从 state 渲染**：标题与 4 个章节直接取自模板，TODO 表由 `todos[]` 生成。WBS 变成视图，不是第二份事实源——"章节标题被打回"这类问题不再有发生面。

**验收**：`test/state-cli.test.sh` —— 无证据 `todo done` 被拒、写后键序稳定（两次 fmt 幂等）、wbs gen 产物过 `doc_completeness` 校验、并发写有 lock。

---

### R5 阻塞项挂里程碑，不挂"下一个 TODO"

**现状**：`blockers[]` 只有 `resolved` 布尔。复盘中许可证问题"收尾前必须定、不挡评审"，但当时 TODO 全完，没有可推迟的锚点，流程卡在 impl。

**改法**：schema v2，阻塞项增加 `blocks_phase` 与 `type`：

```jsonc
{ "id": "B1", "type": "decision",        // decision | work
  "blocks_phase": "done",                 // impl | ci | done
  "question": "TDengine 许可证是否更换", "options": ["换", "续"], "resolved": false }
```

- `migrate()` v1→v2：老条目补 `blocks_phase: "impl"`，语义不变，零破坏
- 判据：`resume` 推进到某阶段、`close` 收尾时，只检查 `blocks_phase <= 目标阶段` 的未决项
- 于是"收尾前必须定"登记成 `phase: done`，评审照跑，人和流程状态一致

**验收**：`test/blocker-phase.test.sh` —— v1 迁移后行为等价、`phase: done` 不挡 impl、`phase: impl` 照挡、close 时 `done` 未决必阻断。

---

### R6 证据按 scope 计新鲜度

**现状锚点**：`verify-run.sh` 日志头固定 4–5 行（`verify.mjs` 只认前 5 行）；尾部保留 200 行；`.ai/verify/<id>.log` 全局命名；`commit` 在脏工作区下永远是 unknown；并行跑时后端测试计数会串进前端日志。

**改法**：

```
.ai/verify/<task>/<id>.log     # 目录按 task 分，HARNESS_TASK 从"可选补丁"变"必填"
# 头 6 行（verify.mjs 同步放宽到 6）
# todo: T1
# task: tda-config-key
# commit: 47a8e96            <- git -C <worktree> rev-parse --short HEAD
# exit_code: 0
# ts: 2026-11-26T09:12:00Z
# test-selection: L1 capped 40/368
# scope: tda-server/src/main/java/**.java, tda-server/src/main/resources/**
```

- **新鲜度**：`scope` 与当前 diff 求交，空集即新鲜。改后端注释不再让前端证据过期。
- **长套件可查**：尾部 200 行不变，但正文追加一段从 surefire/vitest 报告解析的「类清单 + 每类结果」；解析失败则退化为只留尾部，不阻断。
- **串台**：日志文件名带 `<task>`，前端/后端各自目录，计数不再互相污染。

**一处必须人拍板的矛盾**：`.ai/` 被本地排除，但完成态要求"红灯日志已入库"，每个任务都要人裁决一次。

> **已定（2026-11-29）：方案 A。** 查证结果：`.ai/verify/**` 与 `.ai/review/**` **本来就已经入库**（`.gitignore` 只排除 `.ai/verify/*.tmp`、`.ai/locks/`、`.ai/ledger/` 等），所以这条矛盾的实际来源不是"没入库"，而是**没人确认过它入了库**——于是每个任务都重新裁决一遍。批 3 要做的是把这条写进 `.ai/rules/verification.md` 与 `AGENTS.md` 的显式条文，而不是改 ignore 规则。
> 另有一处真实冲突待处理：`.gitignore` 第 38 行 `.ai/review/tdasset-*.md` 把产品仓评审记录排除在外。那批文件属于 TDasset 旁挂纪律，不是 harness 证据，暂维持排除；但它与"评审记录入库"的表述互相打脸，批 3 要么改名归类，要么在注释里写清适用边界。

- 方案 A（已选）：`.ai/verify/**`、`.ai/review/**` 入库，其余 `.ai/` 忽略 —— 理由：这两处是评审唯一依据，不入库等于证据不存在
- 方案 B：全部不入库，改由 CI artifact + `commit` 指针寻址

这条本身登记成 `blocks_phase: done, type: decision`（正好用 R5 的机制），不再每任务临时裁决。

**验收**：`test/evidence-scope.test.sh` —— 跨栈改动不误伤、commit 可解析、任务隔离、长日志可定位类清单。

---

### R7 技能按任务类型给最小集

**现状锚点**：`.skills/harness/references/checklist.md` **573 行**（复盘说的 536 行 CI 技能），`config.skills.maxLines: 200` 只约束 `SKILL.md`，`references/` 不受限；`resolve-skills.mjs` 命中即整份加载。

**改法**：三段。

1. **按章节寻址**：`resolve-skills --json` 输出从 `["backend"]` 变为
   ```jsonc
   [{ "file": ".skills/harness/references/checklist.md",
      "sections": [{ "heading": "## CI 验证", "start": 120, "end": 260, "trigger": "改 hooks/scripts" }] }]
   ```
   agent 只读命中章节，不再整份进上下文。
2. **拆文件、去重**：`checklist.md` 拆成 `ci-bash.md` / `ci-windows.md` / `ci-common.md`；Windows 与 Bash 的共同流程留在 `ci-common.md`，分片只写差异。`check-skills.mjs` 加两条规则：单文件 ≤150 行；同名主题不得存在 >80% 行重复的双份。
3. **任务类型档位**：`config.skills.profiles` 给 `bugfix / feature / testonly / docs` 四档最小集。`bugfix` 只带 backend|frontend + harness(review) 三片，**不带**边界值流程——复盘里那两份 400–600 行对本次修复无用。

**验收**：`test/skills.test.sh` 增例 —— 超 150 行 fail、重复双份 fail、`--json` 输出含行号区间、profile 命中数符合预期。

---

### R8 评审降为抽样器 + 预算墙

**现状锚点**：`review-packet.mjs` 已有 `--first`（首轮聚焦的雏形）；`agents/code-reviewer.agent.md` 没有预算约束、没有"不许重跑验证"的条款、也没要求自己落盘。复盘：42 分钟 / 2280 万 token，14 条建议 0 条真阻断；而 5M token 的规格评审抓到了范围错误。

**改法**：三段协议，价值密度排序。

| 段 | 成本目标 | 输入 | 权限 |
|---|---|---|---|
| ① 规格评审（先行） | ≤8 分钟 | BUG.md + diff 摘要 + 调用方清单 | 可阻断（范围/目标/验收） |
| ② 聚焦 CR | ≤15 分钟 | 只 diff + 直接调用方 | 只对 diff 内问题可阻断 |
| ③ 修复后复核 | ≤6 分钟 | 增量 diff | 只复核① ②的处置 |

三条硬规则写进 agent 定义：

- **不重跑已跑过的验证**（信任 + 抽查，抽查写进报告）
- **必须自己写 `.ai/review/CR-<date>-<slug>.md`**，只把 ≤20 行摘要回主上下文——2280 万 token 灌进 orchestrator 就是压缩的源头，压缩又导致 15 分钟重读，这两笔账是一笔
- **预算墙**：超时/超 token 时输出「未覆盖清单」，不硬跑完

**验收**：`test/review-router.test.sh` 增例 —— 超预算产出未覆盖清单、报告文件必存在、调用方范围外问题标记为 `advisory`。

---

### R9 已知环境问题登记处

**现状**：无。每个任务重新定性 TDengine 许可证过期、`TransactionTest` 不幂等、顺序相关用例、JaCoCo 在 JDK 23 刷屏——复盘中这项约 30 分钟/任务，反复付。

**改法**：仓库级 `.ai/known-env-issues.json`（harness 仓，**不进产品仓**）：

```jsonc
[{ "id": "ENV-001", "project": "backend", "test": "TransactionTest",
   "error_sig": "org.springframework...TransactionSystemException|nested transaction",
   "verdict": "order_dependent", "first_seen": "2026-11-26", "evidence": ".ai/verify/..." }]
```

- 指纹 = `test + 规范化错误签名`（异常类 + 首个非栈帧消息）
- `verify.mjs` 判失败时先匹配：命中 → `verdict: "known"`，不计入本轮阻断（与 R2 的 `known` 同义）
- `ledger-report.mjs` 出「已知问题 Top N」——反复命中的说明该在仓库层修了，而不是继续登记

**边界**：只对**已确认基线**的问题生效。新失败一定先按真失败处理——零容忍只对"新"，不对"旧"。

**验收**：`test/known-env.test.sh` —— 指纹命中不阻断、签名不完全一致不误判、新失败仍阻断。

---

### R10 结构化文件写入护栏

**现状锚点**：`guard_write.mjs` 只管路径白名单（generated / protected / sensitive）。复盘里 Edit 的宽松匹配把 yml 两行缩进改坏，没有任何机关发现。

**改法**：`guard_write` 之后加一段"结构哨兵"，只在扩展名命中 `.yml/.yaml/.json/.toml/.xml` 时触发：

| 检查 | 能拦 | 拦不住 |
|---|---|---|
| JSON：严格 `JSON.parse` | 语法坏 | — |
| YAML：tab 缩进、行尾空白、键重复启发式 | 缩进被改坏、混 tab | 深层语义错误 |
| 位移检查：Edit 命中行与 `old_string` 首行偏移 > ±3 行 | 宽松匹配改到别处 | 同段落内的错误替换 |

**必须说清楚**：零依赖下做不了完整 YAML 解析，这是**位移哨兵**不是解析器。它拦的是"改到不该改的行"，这条正好覆盖本次事故；剩下靠编码清单。

同时把仓库约定写进 `.skills/*/references/checklist.md`：`tda.*` 配置键必须在 `TDAConfig` 声明、测试扩展报错会掩盖真实启动异常（先看 `target/surefire-reports` 原文）。

**验收**：`test/writes.test.sh` 增 3 例 —— JSON 坏阻断、YAML tab 阻断、位移越界告警但不阻断（避免噪声致死）。

---

## 3 分批实施

每批独立可合、可回滚，都带 `test/*.test.sh` 与一条 retro。

| 批 | 内容 | 为什么这批 | 预估 |
|---|---|---|---|
| 1 | R10 + R1 | 纯新增，不动 schema；先把脏工作区与误改堵住，后面全部改动都受益 | 3–4h |
| 2 | R3 + R9 | 独立脚本 + 数据文件，收益最快（50m + 25m） | 3–4h |
| 3 | R4 + R5 + R6 | 都动 state schema 与 verify，必须一起上；R6 依赖 R1 的 worktree | 5–6h |
| 4 | R2 + R7 + R8 | 协议与加载器，最后接线到评审 | 3–4h |

批 3 是唯一的破坏性批次，出问题回滚点选在 migrate 的 `schema_version` 判断上（保留读 v1 能力至少一个个版本周期）。

## 4 风险

| 风险 | 处置 |
|---|---|
| 放宽口径后门禁形同虚设 | R2 的 `baseline: none` 项仍然硬阻断；`known` 项必须在 retro 里出计数，被看到才不会被滥用 |
| worktree 磁盘与编译成本 | `doctor` 加体积提示；`drop --dry-run` 必走 |
| state CLI 与手写双轨 | CLI 复用 `verify.mjs` 同源判据；`guard_state` 保留兜底，不删 |
| YAML 哨兵噪声 | 位移只告警不阻断；先跑一周看 ledger 误拦率再决定是否升级为阻断 |
| 10 条改动 7 条在 protected 区 | 走人工放行；本方案评审通过后再动 `hooks/**` |

## 5 不做

- 不改产品仓代码（旁挂纪律）
- 不引任何第三方依赖
- 不动 CI 侧判定（`ci-verify.mjs` 只做适配，不重写）
- 不为"减少 token"牺牲规格评审——它是唯一能发现范围错误的关口（5M token 换一次范围纠错，是全流程最高性价比的一笔）

## 6 验收方式

不是"跑通了"，而是下一轮同类任务复用这十条后：

1. 工程时间占比从 17% 回升到 ≥45%
2. 评审 token 从 27M 降到 ≤8M
3. 单任务 `state.json` 手工编辑次数 = 0
4. 同一条证据不再因跨栈改动被判过期
5. 已知环境问题零重新定性

---

## 7 实施记录

### 批 1（R10 + R1）— 2026-11-29 已落地

| 文件 | 动作 |
|---|---|
| `hooks/guard_syntax.mjs` | 新建，结构化写入哨兵（json-parse / yaml-tab 阻断，indent-shift 告警） |
| `hooks/hooks.manifest.json` | PreToolUse(Write\|Edit\|MultiEdit\|NotebookEdit) 追加 guard_syntax |
| `harness.config.json` | 新增 `gates.syntaxGuard`、顶层 `worktrees` |
| `scripts/lib/cli/worktree.mjs` | 新建，ensure / status / drop / list |
| `scripts/harness-cli.mjs` | 挂 `worktree` 子命令分发（target 固定取当前目录） |
| `scripts/lib/cli/shared.mjs` | usage 补 worktree 段 |
| `test/guard-syntax.test.sh` | 新建，19 例 |
| `test/worktree.test.sh` | 新建，28 例 |
| `package.json` | `test:guard-syntax` / `test:worktree` 注册，并接进 `gate:serial` |
| `hooks/write-allowlist.txt` | 4 条，到期 2026-12-29 |

**三处对原方案的修正**（都是实施时撞到的，不是口味问题）：

1. **`worktrees` 放顶层，不挂 `projects[]`**。TDasset 的 backend / frontend 是两个 id、同一个 dir；按 id 建树等于把同一分支签出两次，git 直接拒绝。改为按 resolve 后的 dir 去重，树名取目录 basename：`<root>/<task>-<basename>`。测试 §1 钉住"树的数量 = 2 而不是 3"。
2. **indent-shift 只对结构化文件生效**。原写法对任何 Edit 都判，但"把代码整体包进 if"这类重排是合法操作——对它告警就是教人忽略告警。现在只判 `.yml/.yaml/.json/.toml`，且判据是"trimmed 序列等价"，可证不含猜测。
3. **R10 明确砍掉 TOML/XML 语义**。零依赖下写不出可信解析器，半吊子实现的误拦率高于收益。TOML 只保留 indent-shift，XML 完全不判。这条写进了 `harness.config.json` 的 `syntaxGuard.note`，避免下一个人以为它比实际更聪明。

**已知残留**（不在批 1 范围，登记待办）：

- ~~`hooks/lib/write_tools.mjs` 的 `String.replace(oldStr, newStr)` 把 `$&`/`$'` 当替换模式解释~~
  → **2026-11-30 已修**：两处改成 `() => newStr`，`test:writes` 新增 4 例（18→22）钉住
  `$&` / `$1` / `` $` `` 与 MultiEdit 四个形态。原计划挂在批 3，但它是两行的 bug，
  挂在未开工的批次上等于不修。
- ~~`.github/workflows/quality-gate.yml` 未加两个新套件~~ → **已解决**：CI 现在跑 44 段，
  与本仓 `npm run gate` 同段数；`test:guard-syntax` / `test:worktree` 都在其中。

### 批 2（R3 + R9）— 2026-11-29 已落地

| 文件 | 动作 |
|---|---|
| `scripts/test-select.mjs` | 新建，L0/L1/L2 三级选择 + 确定性抽样 |
| `scripts/known-issues.mjs` | 新建，list / match / add / hit / stats |
| `.ai/known-env-issues.json` | 新建，登记处（1 条待补指纹 + 3 条 backlog） |
| `harness.config.json` | 新增 `gates.testSelection`（maxClasses 40 / maxCases 1500） |
| `test/test-select.test.sh` | 新建，34 例 |
| `test/known-issues.test.sh` | 新建，32 例 |
| `package.json` | 两套自测注册并接进 `gate:serial` |

**三处对原方案的修正**：

1. **签名变更不自动升 L2**。原方案写"签名变更 → L2 全量"，但 Java 与 TS 的调用断裂在编译期就红（`lint` / `test-compile` 比跑全量便宜两个数量级）。自动升 L2 等于把复盘的 9 分钟换个名义请回来。改为：检测到签名变更只给提示，`--full` 才全量。
2. **项目边界按"模块根"而非 srcGlob 前缀**。第一版用 srcGlob 的字面前缀当边界，把 `src/main/resources` 一并裁掉——而 `application.yml` 恰恰是最容易把应用改崩的文件，"改配置 → L0"这条主路径直接走不到（被单测抓出来的）。
3. **R9 不接 `verify.mjs`（改到批 3）**。本轮只交付登记处与判定命令；把 `known` 结论接进门禁判定会动 verify 链路，与批 3 的 state/证据同批做更安全。为防止登记处变成许愿池，加了两条约束：`error_sig` 为空的条目不参与匹配（`list` 单列催补）；凑不出可判定症状的进 `backlog`，每次 `list` 都被看见。

**实测（真实仓，复盘原场景）**：

| 改动 | 改造前 | 现在 |
|---|---|---|
| `TDAConfig.java`（配置类） | 368 个类 / 约 1.17 万用例 / 9 分钟 | **L0**，编译一次 |
| `application.yml` | 同上 | **L0** |
| `FooService.java`（service 层） | 引用闭包 | L1，只挑直接引用的测试类，上限 40 |
| 脏工作区 167 个无关改动 | 全部混进"改动清单" | 全部丢弃并报数 |

**原先记的"新发现"是错的，已更正**：先前写"TDasset 全仓 0 个 `@SpringBootTest` → L0 冒烟无代理"，据此把缺口归给产品仓。实际情况是 **TDasset 是 Quarkus 项目**：`@QuarkusTest` 271 个、`@SpringBootTest` 0 个。冒烟代理一直存在，是工具只认 Spring 注解，把"有代理"误判成"没有代理"。

### 批 2 修正（Quarkus 冒烟代理 + 测试根推导）— 2026-11-30

| 问题 | 根因 | 修法 |
|---|---|---|
| L0 在 Quarkus 仓恒退成编译 | `smokeProxy` 只认 `@SpringBootTest` / `SpringApplication.run` | 按注解识别框架：`@QuarkusTest`（quarkus）/ `@SpringBootTest`（spring） |
| 改 `application.yml` 时连测试树都找不到 | `javaTestRoots` 只从 `/src/main/java/` 推根 | 同时认 `/src/main/resources/`、`/src/main/kotlin/`；全推不出时退回模块根下的 `src/test/java` |
| 会把 CDI bean 当冒烟类 | 测试目录里有 `@QuarkusTestResource` 的 bean（如 `TestLicenseSkipper`，0 个 `@Test`） | 候选必须含 `@Test` |
| 会选中被 surefire 静默跳过的类 | `tda-server` 的 `excludedGroups=integration,bench`，43 个 `@QuarkusTest` 在其中 | 跳过 `@Tag("integration"|"bench")`，宁可退成编译也不给假绿 |
| 同类相争时选中依赖外部件的重类 | 无 | 优先类名像 Config/Startup/Context、且行数少的 |

真实仓验证（`tda-server/src/main/resources/application.yml`）：

```
命令：cd ../TDasset && mvn -pl tda-server test ... -Dtest=DataSourceBorrowValidationConfigTest
```

选中 `DataSourceBorrowValidationConfigTest`（`@QuarkusTest @Tag("unit")`，56 行，注入三个 H2 数据源断言 `validateOnBorrow`）——它启动上下文且真的在断言配置被识别，比"随便挑一个 `@QuarkusTest`"更贴 L0 的语义。

**实测成本（修正此前"编译一次"的说法）**：`Tests run: 1, 0 失败, 22.4s`。L0 的真实代价是**一次 Quarkus 上下文启动**，约 20 秒，不是编译。仍比 368 类 / 1.17 万用例 / 9 分钟低两个数量级，但写进预期时要按 20 秒算。

**前提：H2 要在 6039 上跑着**。`@QuarkusTest` 的 flyway 迁移连 `localhost:6039`，没起会红成 `FlywaySqlUnableToConnectToDbException`（与代码无关）。启动方式（仓库自带）：`cargo make h2-start`，它要求先 `backend-build` 产出 `tda-server/target/quarkus-app/lib/main/com.h2database.h2-*.jar`。已把这条登记进 `.ai/known-env-issues.json`（`ENV-002`，指纹 `Connection refused: localhost:6039`），下次红灯能被自动判成"既有环境问题"而不是"我改坏了"。

**同时暴露一个既有缺陷（不在本次改动范围，已登记）**：`projects[]` 里 backend 的 `testOne` 是 `mvn -pl tda-server test ...`，**缺 `-am`**。tda-server 依赖的 `asset` 父 pom 用 `${revision}` 占位，单独 `-pl` 会报 `Could not find artifact com.taosdata.asset:asset:pom:${revision}`，命令根本跑不起来。这不只影响 L0——L1 选择出的类同样跑不动。修法：加 `-am` 与 `-Dsurefire.failIfNoSpecifiedTests=false`。

另有一条**假绿陷阱**：不加 `-Dskip.tests=false` 时，构建会 `BUILD SUCCESS` 但一个用例都不跑（pom 里 `skip.tests` 默认 true）。我第一遍就是这么被它骗过的——这也是 R3 里"静默通过比失败更坏"的一个实例。

**边界（写清，避免过度信任）**：Quarkus 只在 `@ConfigMapping` / `@ConfigProperty` 声明的键**缺失或类型不符**时启动失败；拼错但未声明的键只发 WARN。所以这条冒烟能覆盖"配置结构坏了"，覆盖不了"键名写错了没人用"——后者仍需对照 `TDAConfig` 这类映射类。工具已把这句话打进 `notes`。

### 批 2 补：L0 冒烟落地为一条命令（`scripts/quarkus-h2-smoke.sh`）— 2026-11-30

前一节说"L0 的真实代价是一次上下文启动"，但那条命令本身跑不起来（缺 `-am`、缺 H2）。这一节把它补成可直接执行的形态。

**脚本做四件事，每条对应一个已经踩过的坑：**

| 约束 | 坑 |
|---|---|
| 只关自己起的 H2 | 端口上已有服务就复用，退出时不动它——否则会杀掉别人/CI 的库 |
| 零用例按失败处理 | `skip.tests` 默认 true 时 `BUILD SUCCESS` 但零用例；`@Tag` 被排除也一样。日志里没有 `-- in ` 行就当红 |
| 只在选中 `@QuarkusTest` 时起库 | 同一脚本也给 `testOne` 用，L1 常挑到纯 Mockito 单测，为它们拉数据库既慢又让人困惑。判断不出类文件时按"需要"处理 |
| 并发构建假红只重试一次 | 另一个进程在写同一个 `target/` 时，编译会以 `Failed to close ... PathTreeClassPathElement` / `Fatal error compiling` 崩掉。只对这一种签名、且只在一个用例都没跑到时重试 |

**配置改动**（`projects[]` 中 TDasset backend 一条）：

```
test    : bash scripts/quarkus-h2-smoke.sh --repo ../TDasset --module tda-server
testOne : bash scripts/quarkus-h2-smoke.sh --repo ../TDasset --module tda-server --test <name>
smoke   : 同上（带 <name>）
```

`smoke` 的语义就此分为两种：**不带 `<name>`** 是一条固定命令（仓库里若有专门的启动测试就写它）；**带 `<name>`** 只提供环境包装，跑哪个类仍由 `test-select` 按仓库事实挑。后者才是这里的实际需求——环境该复用，选类不该写死在配置里。`test-select` 已按此实现，并有 5 条自测（`test/test-select.test.sh` §5）。

**实测**（`tda-server/src/main/resources/application.yml`）：

| 场景 | 结果 |
|---|---|
| L0 冒烟（`DataSourceBorrowValidationConfigTest`） | `Tests run: 1`，14.4s / 22.4s（两次），H2 起落后自动关闭 |
| L1 选中纯单测（`MigrationTaskTest`） | 跳过 H2，`Tests run: 9`，0.7s |
| 零用例（类名不存在） | 判失败（rc=1），不再当作通过 |
| 并发构建撞车 | 识别签名后重试一次，第二次绿；真实失败不重试 |

**自测**：`test/quarkus-h2-smoke.test.sh` 18 例，用假 `mvn` 喂受控输出，不依赖真实仓库与 maven——真跑一次 Quarkus 测试要 15–20 秒，不适合放进每次门禁。已注册进 `gate:serial`。

**顺带发现（2026-11-30 已修）**：`harness.config.json` 的 `projects[]` 里曾有**两个 `id: "backend"`**——TDasset 与 TDC 各一个。`--project backend` 只会命中第一个（`projects.find` 取首条），TDC 那条实际上不可达，而 `doctor` 也不报：它不是坏配置，是**静默失效**的配置。现改为 TDC = `tdc-backend`，并给 `doctor` 加了 id 唯一性校验（重名直接判阻塞，不是提醒）。改名前查过引用面：只有测试与注释里的示例用 `--project backend`，无生产代码依赖。

---

### 批 3 之一：R5 阻塞项挂里程碑 — 2026-11-30 已落地

**做了什么**：`blockers[]` 增加 `blocks_phase`（schema v2 → v3），一条问题可以声明"最晚在哪个
阶段前定下来"；`blocksAt(blocker, stage)` 是唯一判定，`resume` 的 `blockingNow` 与
`checkStageExit()`（done 收尾）都读它。写 `"done"` 即"收尾前必须定、但不挡评审"，于是许可证
那类问题终于有表达方式，不用再拿流程卡死当代价。

**与方案的偏离（重要，且是方案错了）**：

方案写"v1 → v2 迁移：老条目补 `blocks_phase: "impl"`，语义不变，零破坏"。**这个说法不成立。**
`impl` 排在 `rs / adr / fs_review / wbs` 之后，把缺省锚在 impl 等于宣布"这四阶段上登记的老
blocker 不必再挡"——存量任务集体免检，而表面看是"补了个和旧行为一样的默认值"。

抓到它的是 `test:harness-cli`：「回填一条决策后仍待决 → exit 3」变成 exit 0。不是新写的测试，
是既有测试——这正是既有套件该起的作用。

所以最终形态不是"补默认值"，而是**缺省 = 无条件挡**（`blocks_phase` 缺失时 `blocksAt` 直接返回
true，不借用链上任何阶段），`MIGRATIONS[2]` 因此**故意什么都不写**：版本号只用来声明"可能读到
一个新字段"，不用来改写判定。迁移函数里那段注释保留了这次错误的完整来由。

**另一处方案没提、但实现时才发现的**：非法 `blocks_phase`（拼错成 `dnone`）在数值比较里会静默
为 false，等于给 blocker 发永久免检。按"拼错的枚举不能静默"的既有教训，`blocksAt` 对非法值
fail-closed（挡），并让 `checkStage()` 显式报错——否则人看到的现象是"明明标了 done 怎么还挡"，
真正的原因（拼错）被症状盖住。

**存量数据核过**：51 个任务的未决 blocker 数为 0，所以 done 收尾那条新判据不会碰红任何历史任务。

**验收**：新增 `test/blocker-phase.test.sh`（24 例，纯函数，不建 git 仓库）：迁移不改判定、
缺省无条件挡、done 不是免检通道、非法值 fail-closed 且被 `checkStage` 报出、`init` 与
`SCHEMA_VERSION` 一致。已注册进 `gate:serial`（45 → 46 段）。

**存量不落盘（明确决定，非遗漏）**：51 个 state 仍留在 v1，靠 `migrate()` 在内存里补默认值。
理由：这些是历史任务的记录，把 v3 写回它们等于声称"它们在 v3 下运行过"，而实际判据从未作用于
它们；兼容层的成本是读代码时多想一层，改写 provenance 的成本是不可逆的。新任务一律由 `init`
写成 v3。老任务若重开，按 1 → 2 迁移注释里的做法手动把 `acceptance_required` 翻成 true。

---

### 批 3 之二：R4 state 只由程序写 — 2026-11-30 已落地

`scripts/lib/cli/state.mjs`，8 个动词（todo add / todo done / gate / blocker add /
blocker resolve / issue add / wbs gen / fmt）。三条保证都在测试里各有用例守着：

- **同一把尺**：直接调 `verify.mjs` 的 `checkStage / validateTodos / checkStageExit /
  checkRetroLanding / checkTaskTraceability`。但只拦**这次写入新引入的**失败——
  存量 state 里的历史红归 doctor；在这里一律拦死，人就学会绕过 CLI，等于回到手改。
- **原子写 + 锁住读-改-写**：一开始只锁了 rename，并发用例当场抓出问题——两个
  `todo add` 各读同一份旧 state，后写的把先写的静默吞掉（T2 消失，文件仍是合法
  JSON，没有任何判据会红）。原子性解决"半份文件"，不解决"丢失更新"。
- **键序固定**：`meta → stage → stage_history → artifacts → todos → blockers →
  gate_result → deviations → known_issues`。两处故意不排序：`stage_history`（时间信息）、
  `blockers`（被 `resolve <序号>` 指认）。方案的"数组按 id 排序"在这里对了一半。

`wbs gen` 是这条链的延伸：WBS 变成 `state.todos` 的**视图**。`spec_ref` 只投影不编造——
生成器编一个 `fs#§1` 出来，等于亲手制造"悬空任务"，而那正是这一列要防的东西；
缺了写 `—` 并告警。

自测 `test/state-cli.test.sh` 49 例。**没做的**：把 51 个存量 state 批量迁到 v3 并改用
CLI 重写——不改写历史记录的来源，与 R5 的判断一致。

### 批 3 之三：R6 证据按 scope 计新鲜度 — 2026-11-30 已落地（判据部分）

`verify-run.sh` 在日志头写 `# scope:`（从跑之前的 diff 推，含未跟踪文件，按目录聚成
glob）；`verify.mjs` 的 `parseLogScope()` 读到它就把"新鲜"从"时间"换成"改动是否落在这片地"。
没有这一行的老日志一分不变。

配套 `locateEvidence()`：声明路径不存在时按扁/嵌互推找同名日志；多份同名且不知道任务
归属时判**歧义**，不猜——猜错等于借用别人的证据。这一条是给"日志按任务分目录"预留的
兼容层，而分目录这件事**本次没做**，理由是它牵着三个按扁平目录 glob 的消费方
（`doctor`、`architect-check`、`verify-rotate`），其中两个不在本次授权范围内；只改
`verify-run.sh` 会让那三处静默漏读。要么同时改三处，要么不做——选后者，留给单独一步。

自测 `test/evidence-scope.test.sh` 12 例。

### 批 4：R2 门禁作用域 / R7 技能最小集 / R8 评审抽样器 — 2026-11-30 已落地

**R2** 的核心是把"挡不挡"从 `pass` 解耦出来：`gateCheckBlocks()` 是唯一判定
（`scope diff` + `blocking` + `verdict fail`），`blockingGateChecks()` 是唯一过滤，
`stageGate()` 与 `state gate` 都读它。缺省按最严解释，所以既有 `{name, pass}` 记录行为不变。
`stageGate()` 多返回一个 `noted`：**不阻断但没通过**的项单独列出来——混进失败会让门禁
永远红，混进通过又让人以为查干净了。`known` 靠 `known_issues[].fingerprint` 命中。
**偏离**：方案说"close 与 doctor 共用清零口径"，实际两处都没消费 `gate_result.checks`
（close 是直接跑全量 gate，doctor 不判门禁），所以只接到 `resume --advance` 与 CI 已有的
`stageGate` 路径上。没有为了"共用"去造两个假消费点。

**R7** 做了两件、没做一件。做了：`resolve-skills --sections` 给每份参考文档的章节行号
（570 行的 checklist 从此可以只读相关那几节，正文不动）；`--profile bugfix|feature|testonly|docs`
按任务类型给最小集，**未知档位直接报错而不退回全量**（退回全量等于档位没生效）。
`check-skills` 加两条判据：参考文档行数预算（默认 150；`harness/references/checklist.md`
钉在 573，**只许减不许增**）、同主题两份文档行重复 >80% 判错。没做：把那份 573 行按
`ci-bash / ci-windows / ci-common` 拆开——那是内容工作，需要逐节判断哪一行属于哪一份，
拆错会丢知识；预算墙先堵住"继续长"，拆分单独排期。

**R8** 落在 `agents/code-reviewer.agent.md`：三段协议（规格 ≤8min / 聚焦 CR ≤15min /
修复复核 ≤6min）、预算墙（到点出「未覆盖清单」）、不重跑已跑过的验证（改为抽查证据并写进
报告）、必须自己落盘 `.ai/review/CR-*.md` 且只回 ≤20 行摘要、结论带 scope 并用 `state gate` 落状态。
**边界说清楚**：这些是 agent 定义里的约束，仓库里没有运行时能验证"它真的 8 分钟就停"，
所以没有 `test/*.test.sh` 能证明它生效——能验的只有"定义里有这几条"。`test:agents` 验的是
生成产物与源一致，不是条款被执行。

### 顺带：gate-parallel 的注释不再写段数

原注释写"34 段"，实际早就是 46 段（现在 47）。一个没人维护的数字比没有数字更坏：
它让读的人以为自己知道规模。改成"段数以 `npm run gate` 启动那一行打印的为准"。

---

## 8 收口（批 5）— 2026-12-01

十条落地之后又过了一轮实际使用，欠账清单分两类：方案自己认下的（§7 里写明"本次没做"），
和查仓库才发现的（方案没写，因为当时没看到）。

### 8.1 方案自己认下的四笔，这次补齐三笔

| 项 | 处置 |
|---|---|
| **R6 日志按任务分目录** | 补上了。`verify-run.sh` 声明 `--task` 时写 `.ai/verify/<task>/<id>.log`；任务名与 todo-id 走同一套字符集校验（它也会变成目录名）。三个读取方（`doctor` 性能预算、`architect-check` F5、`verify-rotate` 轮转）改读同一个 `listEvidenceLogs()`——R6 当初不敢做，是因为"改一处会让三处静默漏读"，而漏读的表现是分母变小、结论照旧，不会红。现在三处同源，测试钉住"只扫两层"（更深的不算证据）。上一版靠"被引用就拒绝覆盖"事后兜底，现在两个任务用同一个 id 也不再撞。 |
| **R2 未接 close/doctor** | 接了 close 的另一半，但不是消费 `checks`：close 现在拦的是**越界改动**（见 8.2），比读 `gate_result` 更靠前。`doctor` 仍不判门禁——它体检的是配置与接线，判门禁是 verify 的职责，为了"共用口径"去造一个假消费点没有意义。 |
| **R7 拆 573 行 checklist** | 仍然不拆，但把"钉住"变成**有到期日的例外**：`referenceLineBudget` 支持 `{max, until, reason}`，过期直接判红。理由：那 573 行是 39 个编号失效点，不是重复内容；拆开要逐节判断归属，拆错会丢知识，而 `--sections` 已经解决了"只读相关几节"。真正的问题是那个 pin 没有到期日——本仓 checklist §5 点名的失效点，它自己犯了。 |
| **R8 预算墙** | 仍是定义层约束，仓库里没有运行时可验证的东西。这条不再假装能修：`test:agents` 验的是生成物一致，不是条款被执行。 |

### 8.2 close 校验越界改动（R1 从"可用"变成"默认"）

R1 落地后只有 `task-loop` 和手敲的 `harness worktree` 在用，交互路径没人被强制。于是
同一个工作树里两个会话各改各的，一天撞了两次，其中一次把我的门禁撞出瞬时红。

现在 `close` 在跑 gate 之前先判：`git status` 里的每个脏文件，必须命中 `todos[].files`、
`.ai/`、或本次 retro；否则拒绝收尾。判据与 `worktree status` **同源**（抽到 `shared.mjs`），
两处各写一份就会出现"status 说干净、close 说越界"这种两边都对的分歧。

拒绝时给三条路：补进 `todos[].files`（它本来就该在改动清单里）／还回去（多半是别人的半成品）／
`--allow-outside "<理由>"` 认下仓内旧账。放行不是静默的：`state.meta.outside_ack` 记下时间、
理由、文件清单（>50 个截断并标 `truncated`）。

非 git 仓库（演练夹具、纯文档目录）跳过检查并明写"这次收尾没有改动归属这层证据"——
问不出来时沉默才是最坏的。

### 8.3 查仓库才发现的五笔

| 发现 | 处置 |
|---|---|
| **`sigFromText` 取到的是用例标题** | 实测 TDasset `V1b.log`（11774 用例全量）：抽出的是 `[INFO] Running … 抛 CommentException 而非 NPE`——Maven 把显示名打进 INFO 行，名字里带 "Exception" 就被当成失败签名。每次改用例名就换一个签名，登记处永远匹配不上，而且**不会红**（红变新问题，只是白诊断一轮）。现在排除 INFO/DEBUG 与汇总行，断言形状（`expected: X but was: Y`）优先。 |
| **ENV-001 没有指纹** | 补上 `TransactionTest$IndexTransactionTest`。证据是现成的两份日志：全量跑 `expected: <1> but was: <2>` 两条失败，单跑该测试 4 个用例全绿——顺序相关这件事就这么被钉死了。 |
| **`tdc-backend` 没有技能** | 新增 `.skills/tdc-backend/SKILL.md`，写进去的都是本仓实测事实：根 pom 的 surefire 配了 `skipTests=true`（`mvn test` 零用例却 BUILD SUCCESS）、`-pl` 必须带 `-am`、单类验证要加 `-Dsurefire.failIfNoSpecifiedTests=false`。没有编"Java 项目通常怎样"——那类规则会被 CR 打回。 |
| **R2 的 known 计数没有出口** | 风险表写"known 项必须在 retro 里出计数"，但没有任何程序在数它——登记处只写不读，正是 `ledger-report` 开头自我批评过的错。新增 `--known`：从 `state.json` 的 `gate_result.checks[]` 聚合，报任务/阶段/检查名/命中指纹。close 生成的 retro 模板加了一栏，收尾时直接提示命令。 |
| **放行条 2026-12-07 到期** | 不是续期，是判存废：那条授权的是已经落库的 ask-cross-tenant 改动，任务已 close → 删行。doctor 的判据本来就写着"续期只是在推迟判定"。 |
| **新技能让「开箱 check:skills 绿」变红** | 加了 `tdc-backend` 之后，全新项目里这条断言红了：`.skills` 是整套随包携带的，装到没有这个栈的项目里就成了"栈不存在、技能还在"。改成 **init 按 `projects[].id ∪ extraStacks` 裁剪技能目录**——装什么栈带什么技能。这不是为过测试而改：带过去跑不动的技能，红的原因与用户的项目毫无关系。 |

### 8.4 一条我报错了、查证后撤回的

上一轮说"52 份 state 没有 `schema_version`"——**错的**。版本号在 `state.meta.schema_version`，
且 `loadState` 每次都 `migrate`，写入口即升级点（实测：v1 文件跑一次 `state todo add` 变成 v3）。
51 份停在 v1 是因为它们自 R4 之后没被写过，属预期。没有改动。

### 8.5 现在的状态

`npm run gate` 全绿；`doctor` 通过，提醒从 4 条降到 3 条（少的是 `tdc-backend` 没技能），
剩下三条是既有外部依赖（deepseek 无 hook、飞书词表未配、GitLab 未接入），与本仓判据无关。

仍未做的只有 §6 那五条验收指标——它们要下一轮同类任务才可能被测量，现在没有数据。
