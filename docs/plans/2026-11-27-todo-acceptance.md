# TODO 验收标准入 state（`acceptance`）落地方案

> 2026-11-27。来源：dev-god 借鉴评审的第二批，经代码级审核后**修正过两处**（见 §0）。
> 定位：不是新增纪律文档，是把 WBS 已有的「验收标准」列投影进 `state.todos`，
> 让门禁从「有没有证据」升级为「证据对不对题」。一个 M 档 change 任务。

---

## 0. 审核结论：原提案有三处需要修正

代码读完了，我上一轮的说法有两处不成立、一处落点错：

| 原提案 | 代码事实 | 处置 |
|---|---|---|
| 新增 `repro:{test_path,fails_before}` 给 bugfix | **已实现**。`verify.mjs:914-931` 已强制「完成态 bugfix 必须有 `kind="regression"` 且已完成的 TODO」，`checkRedLog`（:934-947）已判 `red_log_path` 存在 + `exit_code≠0` + 已入库。`guides/需求变更与Bug修复.md:50-52` 也早已写明 | **撤回**。再提一次就是重复建设，记进 retro 防复发 |
| 新增 `accept_from` 指向 FS 锚点 | **重复且更弱**。WBS 已有 `spec_ref = fs#§<小节>@<blob7>`，带版本锚；`doc_completeness.mjs:485-505` 已判必需列/格式/验收标准非空，`:530-545` 已判悬空与漏做双向覆盖 | **删除 `accept_from`**。只留 `acceptance` 文本，锚点用现成的 `spec_ref` |
| 判据放 `validateTodos` | **看不到 state**。签名是 `validateTodos(todos, repo, opts)`（:437），拿不到 `meta`；要判 task_type / 开关得改签名 + 改 3 个调用点（`guard_state.mjs:116`、`harness-cli.mjs:1382`、`ci-verify.mjs:118`） | **改放 `checkTaskTraceability(state, repo)`**（:822）。它已收 full state、已按 `task_type` 分支（:825）、已同时接在 hook 与 CI 两侧。**零签名变更、零新增调用点** |

修正后真正成立的缺口只有一个，但它足够重要。

## 1. 真缺口：验收标准只活在 markdown 里，落到 state 就丢了

现状四件事同时为真：

- `templates/WBS-任务拆分.md:8` 的任务表**有「验收标准」列**；
- `doc_completeness.mjs:503` 判它非空（`!acc || placeholderLike(acc)` → 「无验收标准」）；
- `agents/feature-decomposer.agent.md` 硬规则写着「不允许出现没有验收标准的叶子」，流程第 5 步是「写入 `state.todos`，同时落盘 WBS」；
- 但 `state.todos` 的字段只有 `{id, stack, status, ooda_stage, text, files, required_skills, audit, verify}`（`.ai/state.example.json`）——**没有验收标准**。

后果是三处失明：

1. **coder 看不到**。`AGENTS.md` 要求「进度只认 state.json，不认会话记忆」，于是实现者照 `text` 写码，验收标准在他不读的那份文档里。
2. **门禁判不了**。`text` 里可以写「实现筛选」，这是任务名不是验收。
3. **CR 没有对照物**。reviewer 只能核「代码像不像对的」，核不了「代码对不对得上当初说的对」。

这是典型的**文档层有、状态层无的脱钩**——`checkCompleteness` 只比 FS↔WBS，不比 WBS↔state.todos。

## 2. 设计

### 字段

```json
{
  "id": "T1",
  "stack": "backend",
  "text": "新增筛选参数解析与校验",
  "acceptance": "参数为空返回全量；多值按 AND 组合；非法枚举返回 400 且 message 含字段名",
  "status": "doing"
}
```

`acceptance` = WBS「验收标准」列的投影，**逐字搬，不重写**（重写就等于又造一份期望）。
锚点不新增：`spec_ref` 在 WBS 里，state 侧靠 `id` 与 WBS 表一一对应。

### 开关：`meta.acceptance_required`

| 谁写 | 值 | 效果 |
|---|---|---|
| `init-harness.sh`（新任务） | `true` | 新任务必须带 acceptance |
| `MIGRATIONS[1]`（存量 v1 → v2） | `false` | 9 个存量任务不追溯，对齐 `verify.mjs:129` 「旧日志没有计数行则跳过（不追溯存量）」的既有做法 |

判据只认这个布尔值，不认 schema 版本——这样团队可以按任务逐个收紧（比如老任务重开时手动翻成 `true`）。

### schema 升到 2 的唯一目的：防降级 fail-open

`meta.acceptance_required` 是个新字段，老 harness 读到只会**忽略**（不认识的键），于是门禁静默消失——正是 `H3 fail-closed` 要防的。而 `migrate`（:61-83）对 `v > SCHEMA_VERSION` 是**直接抛错**的。所以：

- `SCHEMA_VERSION` 1 → 2，`MIGRATIONS[1]` 只补 `acceptance_required=false`；
- 老版本 harness 打开新 state 会报「state schema v2 高于本工具已知版本」而不是装看不见。

**两个机制各干各的活**：布尔值管"这个任务要不要判"，版本号管"老工具不许装作没看见"。

> ⚠️ `harness.rules.json:2` 也有一个 `schema_version: 1`，那是规则文件的版本，由 `review-router` 独立校验（`test/review-router.test.sh:72-74` 测的是它越界 exit 2）。**别改错那个。**

### 判据（加进 `checkTaskTraceability`）

```text
若 meta.acceptance_required 为 true：
  对每个 todo：
    - status === 'pending'            → 不管（还没开始，正是写 acceptance 的位置）
    - kind  === 'decision'            → 免检（决策包无验收标准，:457 已有同类豁免）
    - status ∈ {doing, completed, done}
        且 acceptance 为空/占位        → failure
        且 acceptance_waived 为空      → failure
```

**为什么不在 pending 拦**：`guard_state.mjs:112-114` 有一段明确警告——「impl 进行中当然有 pending/doing，写一次进度就被拦，等于让人不敢记状态」。所以拦的是**进入 doing 这一刻**，一个 todo 只会被拦一次，补上就再也不会。这不是"每次写都拦"，不触发那条失效模式。

**为什么必须有豁免**：H6 要求「新增拦截必须同时给出如何合法绕过，否则第一次误报就会被整体关掉」。探索性改动确实定不出验收（"先看看这块能不能动"）——写 `acceptance_waived: "探索：先确认 A 能否替换，验收在结论出来后补"` 即放行，且这句话本身可评审。

## 3. 改动清单

| # | 文件 | 改动 | 规模 |
|---|---|---|---|
| 1 | `hooks/lib/verify.mjs` | `SCHEMA_VERSION=2`（:49）；`MIGRATIONS[1]` 补 `acceptance_required=false`（:52-59 后）；`checkTaskTraceability` 末尾加 acceptance 分支（:822-932） | ~35 行 |
| 2 | `scripts/init-harness.sh` | :153 写 `schema_version: 2` 与 `acceptance_required: true` | ~3 行 |
| 3 | `scripts/ci-verify.mjs` | 复用 `notices`（:89）加两条提示（见 §3.1），不阻塞 | ~12 行 |
| 4 | `templates/WBS-任务拆分.md` | §4「不作数的情况」加一条：验收标准写成「实现完成」「功能正常」这类不可证伪句；表头注释补一句"本列逐字投影进 `state.todos[].acceptance`" | ~3 行 |
| 5 | `agents/feature-decomposer.agent.md` | 流程第 5 步改「写入 `state.todos`（含 `acceptance`，取自 WBS 验收标准列），同时落盘 WBS」 | 1 行 |
| 6 | `agents/coder.agent.md` | 加一句：动手前读该 TODO 的 `acceptance`；实现完对不上就在交付里点名，不许悄悄改窄 | ~2 行 |
| 7 | `templates/CR-代码审查记录.md` | §0 逐条核表加一行「每条 `acceptance` 有对应 verify 证据」 | 1 行 |
| 8 | `.ai/state.example.json` | 演示 `acceptance` 与 `meta.acceptance_required` | 2 行 |
| 9 | `AGENTS.md` | 硬规则 2 补一句「TODO 的 `acceptance` 取自 WBS，不许事后改窄；改窄走 `deviations`」 | 1 行 |

### 3.1 两条 notice（不阻塞，`task_type` 已在 meta 里）

1. `audit.tests === 'deferred'` 且没有对应 `V*` 统一验证 TODO → 「证据止于编译，功能未验」
2. `task_type === 'change' && change_tier === 3` 且 TODO 未触及 `affected_ids` 之外的文件 → 「契约类改动未见消费者改动，确认是否有遗漏」

notice 而不是 problem，理由同 `ci-verify.mjs:126-130` 那段自述：判死只会让 CI 变噪音，而这两条都是"可能有事"不是"一定有事"。

## 4. 测试清单（H1 要求同批，正负向都要）

`test/hooks.test.sh`（state 门禁，25 处夹具）：
- ✅ v2 + `required` + `doing` 且有 acceptance → 放行
- 🔴 v2 + `required` + `doing` 无 acceptance → 拦，且 stderr 含"取自 WBS 验收标准"
- ✅ `pending` 无 acceptance → 放行（关键：不能变成"写不了进度"）
- ✅ `kind:"decision"` 无 acceptance → 放行
- ✅ 有 `acceptance_waived` → 放行
- 🔴 `acceptance` 是占位（`<待填>`、`TODO`）→ 拦
- ✅ **v1 存量任务无 acceptance → 放行**（最重要的回归：9 个存量任务与全部旧夹具不能红）

`test/evidence.test.sh`：acceptance 与 verify 日志能对上 → 正常；只有日志无 acceptance → 拦。

`test/init.test.sh`：新档 state 含 `schema_version: 2` 与 `acceptance_required: true`。

`test/harness-cli.test.sh`：`verify --json` 在 v2 任务下 problems 为空、notices 有内容。

> 现存夹具基本都是 v1（`harness-cli.test.sh:581/676/780/814/841/872`），靠 `acceptance_required=false` 全部继续通过——这是"不追溯存量"设计的直接验证。

## 5. 风险

| 风险 | 处置 |
|---|---|
| **降级窗口**：老 harness 读 v2 state 直接 throw，会挡住急修 | 发版说明必须写"全员同版本后再建新任务"；这是 fail-closed 的代价，换来的是降级不会静默丢门禁 |
| `acceptance` 被写成不可证伪句（"实现完成"） | 机器判不了语义。两层兜底：WBS 模板 §4 加反例清单 + CR §0 逐条核。**不假装能判** |
| 存量任务文档与 state 已漂移，翻 `required=true` 时会集体红 | 默认 `false`；只在任务重开时由人决定翻不翻 |
| 有人改错 `harness.rules.json` 的 `schema_version` | §2 末尾已标注；`review-router` 越界会 exit 2，不是静默 |
| WBS↔todos 的 id 集合漂移（本次不做） | 见 §6，下一批 |

## 6. 明确不做（这一批）

1. **不做 WBS id 集合 ↔ `state.todos` id 集合比对**。`doc_completeness.mjs:469` 目前只保证「表格读得到」。补一致性是自然的下一步，但它会让存量漂移任务集体红，应该先以 notice 形式试跑一周再决定是否升级为 problem。
2. **不新增 `accept_from`**（`spec_ref` 已覆盖且更强）。
3. **不做 `repro`**（已实现，见 §0）。
4. **不动 `validateTodos` 签名**（落点改到 `checkTaskTraceability`）。
5. **不加任何新文档层级**——本次全部落在既有 9 个文件里。

## 7. 执行方式

属考卷区改动（`hooks/` `scripts/` `templates/` `agents/`），按 `AGENTS.md` 走：

```bash
bash scripts/init-harness.sh todo-acceptance M --type change --related harness-starter --baseline <当前 HEAD>
```

RS 可直接引用本文档；WBS 拆 3 个 TODO：`T1` verify.mjs 判据、`T2` init + ci-verify notice、`V1` 统一验证（`npm run gate`）。

`npm run gate` 全绿是最低门槛；额外必过：`npm run check:agents`、`npm run check:hooks`（改了 `agents/` 与模板）。

---

## 8. 实施记录（2026-11-27 完成）

18 个文件改动（+193/−13），另新增本文档与 retro 各一份。`npm run gate` 全 20 套件通过，
证据 `.ai/verify/acceptance-impl.log`（`# exit_code: 0`，经 `verify-run.sh` 产出，不是手写）。

### 与计划的偏差（两处，都记原因）

1. **第二条 notice 未实现**：原计划「`change_tier=3` 且未触及 `affected_ids` 之外的消费者 → 提示」。
   实现时判定为**判不准**：`affected_ids` 是需求/模块 ID，改动文件是路径，两者之间没有机器可读映射，
   硬判会退化成"改了 utils 就怀疑所有人"的噪音。按「判不了的不假装判得了」放弃，
   这条留给 CR §5「跨模块影响」的人工核查（模板里本来就有"必须实际检索调用方"的要求）。
   只实现了第一条（`deferred` 测试无 `V*` 收口 → 证据止于编译），它是精确可判的。
2. **`docs/06-reference/state-fields.md` 是 `doctor` 抓出来的**，不在原计划的 9 个文件里。
   `doctor` 报「代码读了但契约文档没写 `acceptance_required`」——H8 那条"新增键必须有消费者"的
   双向检查真的起了作用。补了 meta 一行 + 新增 `todos[]` 字段表（原来这张契约只覆盖顶层与 meta，
   todo 级字段一直没有登记，这次一并补上）。

### 测试变化

| 套件 | 前 | 后 | 新增内容 |
|---|---|---|---|
| `test:hooks` | 57 | **66** | 第 34 组：拦 doing / 放 pending / 补上即放 / 占位符拦 / waived 放 / decision 免检 / **v1 存量放行** |
| `test:init` | 25 | **26** | 新档必须 `schema_version=2` 且 `acceptance_required=true` |

其余 18 个套件计数未变——这就是"不追溯存量"设计的直接验证：9 个历史任务与全部旧夹具一个都没红。

### 下一批（本次不做）

WBS id 集合 ↔ `state.todos` id 集合的一致性比对（`doc_completeness.mjs:469` 目前只保证表格读得到）。
先以 notice 试跑一周再决定是否升级为 problem——存量任务里文档与 state 已经漂移过的，一律判红会引发一次批量改数据。
