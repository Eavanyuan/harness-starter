# 门禁可用性补丁：v3 state 的降级读取 + 证据日志的三段式

> **移植说明（2026-11-29）**：本方案最初在 `harness-drill` 上实施，那里 CLI 是单文件，
> 文中 `scripts/harness-cli.mjs` 的行号与 `cmdResume` / `cmdReviewPacket` 函数位置按那份代码写。
> 移植到本仓时 CLI 已模块化，实际改动落在 `scripts/lib/cli/resume.mjs` 与
> `scripts/lib/cli/review-packet.mjs`；判据、文案与测试断言同源，行号不适用。

> 任务：`gate-usability`（change，M 档，baseline `d1ede2b`，关联 `harness-gate-fix`）
> 触发：`d1ede2b` 把 `schema_version` 升到 2 之后，逐条核对读取路径时发现两处「门禁自己不可用」。
> 与 A 批（`docs/plans/2026-11-27-allowlist-gate.md`）无依赖关系，可并行。

## 0. 两个症状，一个共同点

| 症状 | 现象 | 共同点 |
|---|---|---|
| 老工具读新 state | `resume <slug>` 直接抛栈；`review-packet` 列表**静默少一个任务**还退 0 | 都是「读不懂」被当成了「没问题」或「崩掉」 |
| 证据日志截断 | gate 1114 行，`tail -n 200` 只留下 16 个结论行里的 4 个 | 「没证明」被当成了「不需要证明」 |

共同点是同一件事：**门禁把「不知道」处理成了「通过」或「崩溃」，而没有处理成「明确地不知道」。**
这两处都不是新判据，是让已有判据在异常输入下仍然说真话。

## 1. 目标与非目标

**目标**

1. state 的 `schema_version` 高于本工具已知版本时：能查看进度摘要，但**不能作为推进依据**，且不吐栈。
2. `review-packet` 列表遇到读不懂的任务：**显式标红并计入非零退出码**，不许静默跳过。
3. `verify-run.sh` 产的证据日志：套件结论行**永不因截断而丢失**；失败时保留完整原因。

**非目标**

- 不做 v3 → v2 的字段前向兼容（读不懂就是读不懂，见 §2.5）。
- 不改 `migrate()` 的 fail-closed 行为，不动 `test/harness-cli.test.sh:175` 那条断言。
- 不动任何 Stage 门禁判定逻辑（`guard_state` / `ci-verify` 的判定部分一行不改）。

## 2. T1：v3 state 的降级读取

### 2.1 现状：六条读取路径，四种处理

| 路径 | 位置 | 现状 | 判定 |
|---|---|---|---|
| `guard_state` | `hooks/guard_state.mjs:86` | catch → `block()` exit 2 | ✅ 不给通过结论 |
| `ci-verify` | `scripts/ci-verify.mjs:106` | catch → `[schema]` problem exit 1 | ✅ 正确 |
| `review-packet` 单任务 | `scripts/harness-cli.mjs:1655` | catch → `die(64)` | ✅ 拒绝服务，且说了原因 |
| **`resume <slug>`** | `scripts/harness-cli.mjs:1187` | `migrate(state).state` **无 try** | ❌ 抛栈 |
| **`review-packet` 列表** | `scripts/harness-cli.mjs:1635` | catch → 打一行 → `continue` | ❌ 静默跳过，退 0 |
| **`review-packet` 列表（坏 JSON）** | `:1629` | `!t.state` → 打一行 → `continue` | ❌ 同一形态，一起修 |
| `resume` 列表 | `:1170` | `listOpenTasks()` 只 `JSON.parse`，不 `migrate` | ✅ 不受影响 |

**关键判断**：`fail-closed` 那条防线是对的，`migrate()` 一行都不用改。
真正要补的是——**「拒绝判通过」和「拒绝查看」是两件事**，现在被同一个 `throw` 一起做了。

### 2.2 `resume <slug>`：降级为只读摘要

`migrate` 抛出时不再冒泡，改为打印：

```
[harness] resume <slug>
  ! 这份 state 是 schema v3，本工具只认到 v2 —— 只列已记录内容，不能作为推进依据
  stage  <记录值>（记录值，可能不完整）  ·  3 个 TODO（未完成 2）
  未完成：T2, T3
  未决 blocker 1（仅计数，不展开：字段口径可能已变）
  → 升级 harness 后重跑 resume；在此之前不要按这份进度推进
```

三条硬约束：

1. **不打印 `STAGE_NEXT`**（即「下一阶段 …」）。那是推进建议，正是此刻不能给的。
2. **不进入 `--decide` / `--resolve` 分支**。带了这两个参数就直接 `die(64)`：
   `state 是 v3，本工具写回会丢字段；不要在这份 state 上记结论（先升级）`。
   静默丢弃人拍的板，比拒绝更坏。
3. **退出码 `3`**，不是 `0`。`cmdResume` 已有语义是 `pending ? 3 : 0`（`resume` 列表路径同款），
   `3` 在这里就是「有东西要人处理」——升级工具。退 `0` 会让脚本化调用以为一切正常。

### 2.3 `review-packet` 列表：两处 `continue` 改成「计入 pending」

```js
if (!t.state) {                                  // 坏 JSON
  console.log(`  ✗ ${t.slug}  state.json 无法解析 —— 评审包不完整`);
  pending += 1;
  continue;
}
try { state = migrate(t.state).state; }
catch (e) {                                      // 版本读不懂
  console.log(`  ✗ ${t.slug}  ${e.message} —— 评审包不完整`);
  pending += 1;
  continue;
}
```

`pending` 决定 `return pending ? 1 : 0`，所以这两个任务从此**会让命令失败**。
这不是加严判定，是让「输出里少了一个任务」这件事有个非零退出码——否则人看到的是一份
看起来完整、实际缺项的评审包，而 `$?` 说 0。

同时把 `!` 改 `✗`：`!` 在同一份输出里既表示「提示」也表示「错误」（`resume` 用它标缺产物），
两种语义共用一个符号，读的人分不出哪条要不要处理。

### 2.4 为什么是 `3` 而不是别的

- `0`：等于说「读到了，可以继续」——正是要禁止的。
- `1`：`review-packet` 用它表示「有任务待补」，`resume` 用 `3` 表示「有待处理」。
  两个命令各有既有约定，不新造。
- `64`：`die()` 的用法错误码。这不是用法错误，是版本不匹配——不该混。

### 2.5 为什么不把 `schema_version` 停在 1 靠「未知字段忽略」

那等于旧工具**少判一条判据还报绿**——`acceptance_required` 读不到就当 `false`，
`todo.acceptance` 永远不校验。这正是这几个月一直在修的 fail-open 形态。

**版本号的职责是让读不懂的人闭嘴，不是让它崩溃，更不是让它假装读懂了。**
所以：判定侧 `throw`（闭嘴）保持不变，读取侧降级（能看不能推）。

## 3. T2：证据日志三段式

### 3.1 实测：截断丢的不是细节，是结论

`npm run gate` 全量跑的实测数据（`/tmp/gate-full.log`）：

| 指标 | 值 |
|---|---|
| 全量输出 | **1114 行 / 60KB** |
| 带 `结果：N 通过，M 失败` 的套件 | **16 个** |
| `tail -n 200` 里还剩的结果行 | **4 个** |

即：那份入库的证据只能证明 16 个套件里的 4 个真跑过、真有断言计数，其余 12 个只剩零散 `✓`。
`verification.md` 第 1 条自己写着：

> 日志里只有 `OK` 没有断言计数，属于自我声明，不算证据。

**更坏的不是少证明，是证明错**：当早期套件失败而后续输出很长时，`tail 200` 可能是失败点之后
的内容，头部 `exit_code≠0` 与尾部的「全绿」并置——读起来像「跑绿了却标红」，真正的原因被截掉。

### 3.2 结构：摘要段永不截断

新日志形态（**前 5 行的机器契约不变**）：

```
# cmd: npm run gate
# started: ...
# finished: ...
# exit_code: 1
# tests: total=...                       ← 仅 maven 有，位置不动
# ---- suite summary (never truncated) ----     ← 新增
# 21 个套件行，16 个有结论行，判失败 1
#   doctor            通过（6 个提醒）
#   check:skills      4 个 skill 通过
#   test:hooks        66 通过，0 失败
#   ...
#   test:evidence     12 通过，1 失败          ← 失败的那行永远在这儿
# 未出结论行：gate, verify:state, ...
# ---- output (full, 1114 lines; exit≠0) ----    ← 成功时是 head 30 + tail 200
```

**为什么插在 `# tests` 之后、`# ---- output` 之前**：
`parseExitCode()` 只扫**前 5 行**（`LOG_HEADER_LINES`），`# exit_code` 在第 4 行不动；
`checkAuditTestsMatch()` 用 `/^#\s*tests:.*total=(\d+)/m` 在**前 4000 字节**里找，
`# tests` 仍在摘要之前。两者都不受影响。

**摘要必须 ≤ 1.5KB**：16 行 × 约 50 字符 ≈ 800B，加汇总约 1KB。
超过 40 个套件行时截断列表并写 `（还有 N 个未列出）`——摘要本身也要有上限，否则它会变成新的 60KB。

### 3.3 配对逻辑（`node` 一次性解析 `$OUT`）

```
扫行：
  /^> [^@\s]+@\S+ (\S+)$/   → 新的套件名（npm 打的 `> pkg@ver <script>`）
  /^> /                     → 命令回显，忽略（含 gate 自己的 && 链那一行）
  /^\s*结果：(.+)$/         → 归给最近一个还没结论的套件名
```

三种既有格式都要认（同一份 gate 输出里就有三种）：
`结果：通过（6 个提醒）` / `  结果：4 个 skill 通过`（有前导空格）/ `结果：66 通过，0 失败`。

判失败：结论行匹配 `/([1-9]\d*)\s*失败/` 或含 `✗`。
`gate` 这种只做编排、自己不出结论的套件不排除——列出来标「—」，正好说明它没结论行。

### 3.4 失败时全量，成功时头尾

| 情况 | 写入内容 | 理由 |
|---|---|---|
| `exit=0` | 头 30 行 + 尾 200 行 | 成功时只需要「跑了哪些」+「最后说了什么」 |
| `exit≠0` | **全量**，上限 20000 行；超限则头 6000 + 中间标记 + 尾 14000 | 失败才是需要完整原因的场景；上限防病态输出 |
| 任何情况 | 摘要段 | 三种情况都写，因为它是唯一「永远完整」的部分 |

体积账：成功约 15KB（现 12KB），失败约 60KB 且只在真失败时出现。
**用 3KB 换 16 个套件全部可对账**。

### 3.5 一个副作用要说清

`# ---- output tail (last 200 lines) ----` 这行标记会变成动态文案。
全局 grep 确认没有消费方依赖它（`verify.mjs` 只读前 4000 字节且只匹配 `# exit_code` / `# tests`），
但**下游如果有自己的 grep 脚本就可能踩**——进发版说明。

## 4. 落点清单

| 文件 | 改动 | 受保护 |
|---|---|---|
| `scripts/harness-cli.mjs` | `cmdResume` 降级（约 25 行）+ `cmdReviewPacket` 两处 `pending += 1`（4 行） | ✅ 需放行条 |
| `scripts/verify-run.sh` | 摘要段 + 失败全量 + 成功头尾（约 45 行，含一段 node 解析） | ✅ 需放行条 |
| `test/harness-cli.test.sh` | 新增 3 个断言（v3 resume / v3 review-packet 列表 / 坏 JSON 列表） | — |
| `test/verify-run.test.sh` | 新增 2 个断言（摘要段存在且含所有结论行 / 失败时全量） | — |
| `docs/06-reference/state-fields.md` | 补一段「版本高于工具时各命令的行为表」 | — |
| `harness-cli.mjs` 顶部用法注释 | 一句：v3 state 下降级只读 | ✅ 同上放行条 |

## 5. 测试

`test/harness-cli.test.sh`（接在第 11 组「schema：未知版本两侧都显式报错」后面）：

| # | 构造 | 断言 |
|---|---|---|
| a | `schema_version: 99` + `resume <slug>` | 退出 `3`；输出含「本工具只认到」；**不含**「下一阶段」；**不含** `at ` 栈帧 |
| b | 同上，加 `--decide B1=x` | 退出 `64`；输出含「不要在这份 state 上记结论」 |
| c | 一好一坏两个任务 + `review-packet`（无 slug） | 退出 `1`；坏的那个含 `✗` |
| d | 坏 JSON + `review-packet`（无 slug） | 退出 `1`（现状是 0） |

`test/verify-run.test.sh`：

| # | 构造 | 断言 |
|---|---|---|
| e | 跑一个输出 300 行、中间夹 `结果：5 通过，0 失败` 的假 npm 脚本 | 日志含 `suite summary`；含那行结论；日志总行数 < 300 |
| f | 同上但退出 1 | 日志行数 ≥ 300（全量）；`# exit_code: 1` 仍在前 5 行 |

## 6. 风险

| 风险 | 缓解 |
|---|---|
| 摘要解析依赖 `结果：` 中文文案，文案一改就静默失效 | 摘要里显式写「16/21 个套件有结论行」——**分母不对时会自己露出来**，不需要额外探针 |
| 失败全量把仓库撑大 | 20000 行上限；`.ai/verify/` 已有归属检查，不会互相覆盖 |
| `resume` 退 `3` 被脚本当失败 | 本来就是这个语义（`pending` 时也退 3）；CHANGELOG 写明 |
| 降级输出被人当进度依据 | 摘要首行就是 `! … 不能作为推进依据`；且**不打印下一阶段** |

## 7. 明确不做

1. **不给 v3 补前向字段兼容**：读不懂的字段猜默认值 = fail-open。
2. **不改 `migrate()`**：判定侧闭嘴是对的，问题在读取侧。
3. **不给 `verify-run.sh` 加 `--full` 开关**：开关等于「默认仍然不全」，还得靠人记得加。
4. **不引入 JSON 格式的日志**：`# ` 前缀行是人眼和 grep 的公约数，改成 JSON 会让现有 14 条
   读日志的判据全部改写——那是另一个任务，且收益远小于风险。

## 8. 执行方式

**放行条先行**（`hooks/write-allowlist.txt`，由人写入，本批不由 agent 代写）：

```
scripts/harness-cli.mjs | v3 state 降级：resume 只读摘要 + review-packet 显式标红（gate-usability T1） | 2026-12-11
scripts/verify-run.sh | 证据日志三段式：摘要不截断 + 失败全量 + 成功头尾（gate-usability T2） | 2026-12-11
```

顺序不能反：`scripts/**` 已进 protected，先有行再动文件；反过来就等于「先改再补票」，
正是 A 批要禁的形态。

**测试先行**：先写 a–f 六个断言（此时红），再改实现（转绿）。
这批的两个改动都属于「出错的后果是判在错误数据上」，不是「少一条提示」——所以断言要断到
**退出码与输出行**，不是断「脚本没崩」。

**收口**：`bash scripts/verify-run.sh --task gate-usability V1 -- npm run gate`，
日志入 `.ai/verify/V1.log`，随提交一起入库。
