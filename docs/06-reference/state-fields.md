# state.json 字段契约

`.ai/tasks/<slug>/state.json` 是进度的唯一事实源。但"字段存在"和"字段生效"是两件事：
一个键如果没有任何代码读它，它在文档里就是一句承诺，在机器眼里什么都不是。

所以每个字段在这里被标成一个等级，**等级决定它能不能被判据引用**：

| 等级 | 含义 | 能不能拦人 |
|---|---|---|
| **判据** | 有代码读，读出的结论会改变放行/拦截 | 能 |
| **索引** | 有代码读，只用于定位与展示（`resume` 会打印），不改变判定 | 不能 |
| **声明** | 只给人看（分档依据、范围说明），没有任何机器语义 | 不能，且不要假装能 |

新增字段时先问一句：它属于哪一级？定不成判据就老实标"声明"——把声明当门禁，
是这个仓库栽过最多跟头的地方（见 `.skills/harness/references/checklist.md` §15）。

**这张表是双向契约，`npm run doctor` 两头都查**：

- 标成「判据」的字段必须在 `hooks/lib/verify.mjs` 里有读者（文档→代码）；
- `verify.mjs` 里读了的 `state.<字段>` / `meta.<字段>` 必须在这张表里（代码→文档）。

只查一个方向会长出反向的坑：上一版 `checkStageExit()` 已经拿 `deviations` / `known_issues`
拦人了，而这张表还写着"deviations 不是门禁输入"、`known_issues` 干脆没登记。
两个没人知道要写的字段，等于两处默认空转的门禁——体检却全绿。

---

## 谁写它：只有 `harness-cli state`（2026-11-30，R4）

**不要用编辑器改 state.json。** 写入入口只有一条：

```bash
node scripts/harness-cli.mjs state todo add T1 --text "解析参数" --acceptance "空参返回全量"
node scripts/harness-cli.mjs state todo done T1 --verify-log .ai/verify/T1.log \
     --tests pass --ooda audit --compile --feature-complete --quality-clean
node scripts/harness-cli.mjs state gate cr_blockers --scope diff --verdict fail
node scripts/harness-cli.mjs state fmt
```

为什么改成这条路：手改时每次写入都要重新声明整份文档，局部替换失败（锚点没命中、
缩进被吃掉）可以是静默的——JSON 仍能解析，判据照样绿。复盘里 state 被改过 60+ 次，
锚点失效重试 5–6 次，都是这一件事的代价。

程序写带来三条硬保证：

| 保证 | 实现 | 不这么做会怎样 |
|---|---|---|
| **写前校验与 hook 同源** | 直接调 `verify.mjs` 的 `checkStage / validateTodos / checkStageExit / checkRetroLanding / checkTaskTraceability` | 出现"CLI 能写、hook 不认"的第二套口径，比手改更难查 |
| **原子写** | tmp + rename，且**锁住整段读-改-写** | 只锁 rename 的话，两个并发 `todo add` 各读到同一份旧 state，后写的静默吞掉先写的（实测过） |
| **键序固定** | `meta → stage → stage_history → artifacts → todos → blockers → gate_result → deviations → known_issues`，todos/known_issues 按 id 自然序 | 一次只加一个 TODO 的改动会在 diff 里重排整份文件，评审看不出真正变了什么 |

两处**故意不排序**：`stage_history` 按时间追加，排序会改掉"先后"这条信息；
`blockers` 保持登记顺序，因为 `state blocker resolve <序号>` 用序号指认，排序会让序号指向别人。

`state fmt` 的退出码：0 = 改了，3 = 本来就已经规范（可以放心进 CI 判"有没有跑过 fmt"）。

`wbs gen` 是这条链的延伸：WBS 不再是第二份任务清单，而是 `state.todos` 的**视图**。
`spec_ref` 只从 `todo.spec_ref` 投影，没有就写 `—` 并告警——生成器编一个设计出处，
等于亲手制造"悬空任务"，而那一列存在的意义就是防这个。

---

## 顶层

| 字段 | 等级 | 判据出处 |
|---|---|---|
| `stage` | 判据 | `verify.mjs: checkStage()` — 必须是 `rs → adr → fs_review → wbs → impl → review → ci → retro → done` 之一 |
| `stage_history` | 判据 | `checkStage()`（跳阶须记 `waived_by`）、`ci-verify`（`waived` 须记名） |
| `todos` | 判据 | `validateTodos()` / `checkStageTodoClosure()`（impl 收尾）/ `checkStageExit()`（done 收尾） |
| `blockers` | 判据 | `resume`（三档分诊、决策齐全性：`decision` + `resolved_by` + `resolved_at`、`blocks_phase` 按阶段阻断）、`checkStageExit()`（done 收尾时未决必挡）、`checkStage()`（`blocks_phase` 枚举闭合） |
| `gate_result` | 判据 | `stageGate()` / `blockingGateChecks()` — **阻断 = `scope: "diff"` + `blocking !== false` + `verdict: "fail"`**（R2 唯一口径）。`resume --advance` 要求本阶段且无阻断项；`scope` 为 repo/task 的 fail 只记账不拦（记进 `stageGate().noted`）；`verdict: "known"` 需 `known_issues[].fingerprint` 命中。CI 只判记下来的失败项 |
| `artifacts` | **索引** | `artifactIndex()` — `resume` 打印存在性，**不参与 exit code**。唯一例外：`artifacts.retro`（2026-11-11 起）——`checkRetroLanding()` 拿它当 retro 落盘证据，必须在 `retro/` 下且存在；未声明时按 `retro/<slug>*.md` 兜底找。生效范围由 `gates.retroCheckFromDate` 控制（存量不追溯） |

## blockers[]

一条未决问题（决策、缺能力、环境问题）。`resolved: true` 之后不再参与任何判定。

| 字段 | 等级 | 说明 |
|---|---|---|
| `resolved` | 判据 | 唯一的"已解决"开关。只认布尔真值 |
| `type` | 判据 | `human_decision` 才走三档分诊（`triage`）；其余类型一律视为必须处理 |
| `blocks_phase` | 判据 | **这条问题最晚必须在哪个阶段前定下来**（schema v3）。从该阶段起往后每阶段都挡；**不写 = 任何阶段都挡**（旧行为）。写 `"done"` 表示"收尾前必须定、但不挡评审"。非法值一律按"挡"处理（fail-closed），并由 `checkStage()` 报错 |
| `question` / `options` / `recommendation` | 判据 | `resume` 的决策单渲染与 `parseDecision` 校验（选项必须能被编号或全文命中） |
| `defer_until` / `blocking:false` / `default_ok` | 判据 | `triage()` 的第二轴：可以先干再定 / 按建议默认。与 `blocks_phase` 是**与**关系——任一成立就不挡当下 |

两个轴的差别值得说清，它们回答的不是同一个问题：

- `blocks_phase` 是**阶段**问题：「到哪一步之前必须定」
- `triage` 是**授权**问题：「这件事现在需要人拍板吗」

所以 `blocks_phase: "done"` + `triage: block` 是合法组合：必须由人定，但可以等收尾时定。
到 `done` 时它必然追上来——`blocks_phase` 不是免检通道，链尾之后没有下一阶段。

有一处缺省值踩过坑，记在这里：最初把"没写 `blocks_phase`"当作 `"impl"`，理由是"和旧行为
一样"。其实只对 impl 之后成立——`rs / adr / fs_review / wbs` 都排在 impl 前面，那些阶段
登记的老 blocker 会突然不再阻断，等于给存量任务集体免检。所以缺省的语义必须是**无条件**，
不能借用链上任何一个阶段。

## meta

| 字段 | 等级 | 说明 |
|---|---|---|
| `schema_version` | 判据 | `migrate()`；未知版本显式报错，不静默跳过 |
| `created_at` | **判据** | `checkStage()` — 决定这个任务适用哪条阶段链：`created_at` 早于某条退休链的 `retired_on`（含当天）才允许走旧链序。缺这个字段 = 不给豁免（判不了就不放宽），所以它不是装饰性时间戳 |
| `task` | 索引 | 任务名，`session_start` / `resume` 展示用 |
| `task_type` | 判据 | `checkTaskTraceability()`；`feature` / `change` / `bugfix` |
| `related_task` / `baseline` / `affected_ids` / `change_tier` | 判据 | change/bugfix 追溯链（完成态复核）。`related_task` 支持外部来源形态 `feishu:<单号>`（task-loop 剖面 B） |
| `remote_id` | 判据 | 外部来源双向锚 `{source, id}`。related_task 为外部形态时必填且两者一致（checkTaskTraceability 复核：两处各写各的等于没有锚，回写找不到平台实例）；仓库内关联时为 null |
| `flow_tier` | 判据（弱） | `checkStage()` 只判枚举 `S/M/L/XL`。**档位不改变判据强度**——它记录"这套流程被裁剪过"，裁剪本身靠 `stage_history.waived_by` 记名 |

| `init_flow_tier` | 判据 | 建档时由 init-harness 写入的档位存底（2026-11-11 复审起）；`checkStage()` 比对它与 `flow_tier`，中途改档即拦——档位是门禁条件，改档=重写考卷。存量 state 无此字段不追溯 |
| `status` | **判据** | `isAbandoned()` — `active`（缺省）/ `abandoned`。与 `stage` **正交的第二条轴**：stage 答"走到哪了"，status 答"还打算走吗"。缺省即 active，老 state 零影响；拼错的状态词（`abandond` / `closed`）会被 `checkStage()` 判红——否则"封存了"与"还在推进"长得一样，停滞判据会继续报它而人继续忽略 |
| `abandoned` | **判据** | `checkStage()` — `status=abandoned` 时必须有 `reason`。没有理由的封存等于静默删除：事后没人知道这任务为什么停。形状 `{at, by, reason, at_stage, open_todos, todos_total}`，由 `abandon` 命令写入，不手改 |
| `risk_tier` | 判据（弱） | `checkStage()` 判枚举 `LOW/MEDIUM/HIGH`。风险等级如何影响流程由人按 `guides/` 决定，机器不据此加减门禁 |
| `no_todo_reason` | 判据 | `checkStageExit()` — `stage=done` 且 `todos` 为空时必须写清理由 |
| `acceptance_required` | **判据** | `checkTaskTraceability()` — 为 `true` 时，非 `pending` 且非 `decision` 的 TODO 必须带 `acceptance`（或 `acceptance_waived`）。新任务由 `init-harness.sh` 写 `true`；存量任务由 `MIGRATIONS[1]` 补 `false`，不追溯。**它是开关不是档案**：想收紧某个老任务，重开时手动翻成 `true` |
| `ui_scope` | 声明 | 目前无机器语义。写它是给人看的范围说明；**不要据此认为 UI 相关门禁存在** |
| `trust_level` | 声明 | 同上。信任级别影响的是 hook 接线（`targets.*.hooksFile`），不是 state 里这个字符串 |
| `deviations` | **判据** | `checkStageExit()` — `stage=done` 前每条偏离必须有 `disposition`（`fixed` 或 `acknowledged` + `by` 记名）。只写不处置等于没写：实测里 `@InternalApi` 按 FS 该加却被静默省略，记一句"时间不够"就收工了 |
| `known_issues` | **判据** | `checkStageExit()` — `stage=done` 前每条必须有 `resolution`。已知红灯不许只活在 `audit.tests` 的一段文字里：实测 console 3 例集成测试因 MySQL 不可达长期红着，结论只写在一句"转 T7"里，机器查不到、下个会话看不见 |
| `notes` | 声明 | 自由说明。`artifacts` 里混进来的整段文字（路径字段装不下的那种）挪到这里 |

## 封闭：stage 与 status 是两条轴，不是一格

`stage` 回答"走到哪了"，`status` 回答"还打算走吗"。合成一格（把 stage 覆盖成 `abandoned`）
会丢掉"任务一般死在哪一阶段"——而那恰恰是流程该不该减重的证据（我们自己的两条僵尸
都死在 `impl`，这就是"流程太重"最硬的一个数字）。

所以封存**不改 stage**，只写 `status` + `abandoned`。语义边界一句话：
**abandoned = 不再续跑，不是工作没做。** 对账补登记类任务（产物早已交付、只是补一张
记录）也用它，理由里写清产物在哪。

```bash
node scripts/harness-cli.mjs abandon . <slug> --reason "为什么停、产物在哪" [--by <人>]
```

它豁免"必须做完"的判据（TODO 收尾、产物登记），**不豁免**"做过就得有证据"
（已完成 TODO 的日志照样要能对上）——封存允许你停下，不允许你把没做的事记成做了。

### 停滞判据（`gates.staleTaskDays`，默认 3 天）

`npm run doctor` 会对超过阈值没有任何提交的未封闭任务**判红**，并直接印出把红变绿的命令。
四个设计选择，每个都对应一次踩坑：

| 选择 | 为什么 |
|---|---|
| 时钟用 **git 提交时间**，不用 mtime | mtime 是"上次写盘"，不是"上次编辑"：clone / checkout 会按检出顺序重排整棵树（实测新克隆里 14 个历史任务全被判成"刚改过源码"），`touch` 还能把它推到未来。提交时间回答的才是真问题——**这份进度有没有落到仓库里** |
| 有未提交改动 → 按"正在动"算 | 否则"今天正在改"会被判成"停滞"，人就会去给判据加白名单 |
| 已封存 / 已完成 / **有未决 blocker** 不判 | 最后一条是正当暂停。判它停滞等于逼人别把"等决策"记下来——那时真正丢失的是决策记录 |
| 判红，但必须印出关闭命令 | 判据不能只有"你错了"。没有出口的红灯训练出来的只会是"忽略红灯"，那比没有判据更糟 |

判红之后只有两条路，都是明文动作：`resume`（接着做）或 `abandon`（不做了，写理由）。

## artifacts 为什么是索引不是门禁

三个理由，都是踩出来的：

1. **路径存在 ≠ 产物合格。** 把"文件在不在"做成门禁，agent 写个空文件就能过——
   这是把声明当事实（§15），只会给出假的安全感。产物够不够由阶段门禁判。
2. **它已经长成了注释桶。** 真实项目里 `artifacts` 混进过 `null`、空数组、甚至整段说明文字
   （"决策冻结后把定稿移到 docs/plans/"）。严格校验会当场把合规任务判红。
3. **但删掉它更糟。** 它是唯一能把散落在 `docs/0x-*/`、`.ai/tasks/<slug>/artifacts/`、
   `promotionDir` 的产物串起来的索引；删了下次续跑只能靠 glob 猜（§18）。

所以：`resume` 会打印索引、点名缺失、提示形状异常，**但不改 exit code**，
也**不改写你的 state**。值只收 `string | null`；说明性内容放 `meta.notes`。

```bash
# 看索引（顺带看门禁结论与待决项）
node scripts/harness-cli.mjs resume . <slug>
```

## 判据只在两处执行，且共用同一份实现

`hooks/lib/verify.mjs` 是唯一判据源：

- 本地：`hooks/guard_state.mjs`（落盘前，fail-closed）、`hooks/session_start.mjs`（提示）
- CI：`scripts/ci-verify.mjs`（最终裁决）、`harness-cli resume`（推进前）

两边口径必须一致（§7）。改判据只改 `verify.mjs`，不要在 hook 或 CI 里各写一份。

## todos[]

| 字段 | 等级 | 判据出处 |
|---|---|---|
| `id` / `status` | 判据 | 完成态必须有 id（否则证据日志无法命名）；`status` 必须是 `pending/doing/completed/done` 之一——拼错的枚举会被当成"未完成"静默跳过 |
| `verify` | 判据 | `checkVerify()` — 必须是 `{log_path}` 对象；日志存在、`exit_code=0`、本地口径还判新鲜度 |
| `audit` | 判据 | `validateTodos()` — 四项齐填，`tests` 允许 `deferred`（由该栈统一验证 TODO 收口） |
| `ooda_stage` | 判据 | `checkOoda()` — 完成态必须走到 `audit` |
| `kind` | 判据 | `decision` 走 blocker 齐全性、免审计四项；`regression` 走红灯日志（`checkRedLog()`） |
| `acceptance` | **判据** | `checkTaskTraceability()` — 仅在 `meta.acceptance_required` 为 `true` 时生效。**逐字取自 WBS「验收标准」列**，不按实现重写；占位符（`<待填>`/`TODO`/`—`）按缺写处理。机器只判"有没有写"，判不了"写得对不对"——后者归 CR §0 的 A1 行 |
| `acceptance_waived` | **判据** | 同上。写一句为什么定不出验收（探索性改动），即放行；这句话会被 CR 读到，所以它是一句可评审的声明，不是免死金牌 |
| `files` / `required_skills` | 索引 | 新鲜度比对与 skill 加载核对用；`resume` 会打印 |

## 版本高于本工具时，各命令怎么办

`schema_version` 高于工具已知版本时，工具**读不懂**这份 state。读不懂有两种处理方式，
一种对一种错——错的不是崩溃，是**把崩溃和假装没事混为一谈**：

| 路径 | 行为 | 为什么 |
|---|---|---|
| `guard_state` | 拦，`exit 2` | 判定侧不能给出"通过"结论 |
| `ci-verify` | `[schema]` problem，`exit 1` | 同上，CI 口径只认 git 事实 |
| `review-packet <slug>` | `die(64)`，说清原因 | 出一份缺项的评审包比拒绝更危险 |
| `review-packet`（无 slug） | 该任务标 `✗` 并计入 `pending`，`exit 1` | 静默跳过一个任务，人看到的是"看起来完整"的清单 |
| `resume <slug>` | **降级为只读摘要**：列已记录的 stage 与未完成 TODO，明说"不能作为推进依据"，`exit 3` | 拒绝查看会让人失去定位能力；但降级输出不能带"下一阶段"这类推进建议 |
| `resume <slug> --decide/--resolve` | `die(64)`，拒绝写回 | 读不懂字段就写回会丢数据；静默丢弃人拍的板比拒绝更坏 |
| `session_start` | 只松散读 `meta.task`，不受影响 | 它不做判定 |

一句话：**版本号的职责是让读不懂的人闭嘴，不是让它崩溃，更不是让它假装读懂了。**
判定侧保持 fail-closed，读取侧降级为"能看不能推"，两者不是同一个开关。
