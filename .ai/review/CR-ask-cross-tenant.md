# CR 代码审查记录 — ask-cross-tenant：跨租户提交者的 AT 块拒掉追问评论

- 审查范围：本地未提交 diff（基线 e2b1178→47a8e96，任务 `ask-cross-tenant`，S 档 bugfix，来源任务 `task-loop`）
- 关联证据：事件流水 `~/.harness/task-loop/events.jsonl`（info_incomplete / ask_fail_streak / ErrCrossTenant）+ 真实工单 7176122491 活体验证
- **已加载的 skill**：`resolve-skills --diff` 命中 harness（H1–H9）与 deployment（坑清单 #58 同批入库）
- 验证阶梯：真实事件（每轮 ask_fail_streak）→ 回归用例先红后绿 → 变异一击 → ASK1-RED 红灯留档 → ASK1/ASK2 证据日志 → 活体写入验证 → CLOSE-GATE 全量

## 0 硬规则逐条核（harness skill H1–H9 + verify:state trace 规则）

| # | 规则 | 检测命令 / 方式 | 结果 |
|---|---|---|---|
| H1 | 改 scripts/** 必须同批有测试 | scripts 改 1 个，test/feishu-ask.test.sh 同批新增用例 5/6（先红后绿：修复前 9/1，红在钉住用例） | ✅ |
| H2 | 生成物禁止手改 | 未触碰生成物；gate 覆盖 | ✅ |
| H3 | 解析失败必须 fail-closed | 重发再失败仍走统一失败分支（error 上报）；非跨租户错误不重试（用例 6：只试一次、error-surfaced） | ✅ |
| H4–H7 | 名单/拦截/接线 | 本批不涉及 | 不适用 |
| H8 | 配置键 | 无新键 | 不适用 |
| H9 | 断言可证伪 + 变异 | 变异：回补分支 `if (false)` → 套件 9/1，红在"跨租户回补"钉住用例；修复后 10/0 | ✅ |
| trace（verify:state） | regression TODO 必须留修复前红灯 | `ASK1-RED.log`（exit_code 1，verify-run 头）+ `red_log_path` 已入 CT（上一任务 ci-trigger-masked 的 CI 红教训，本轮提前接住） | ✅ |

deployment skill 附注：跨租户协作者 AT 形态入库为坑清单 **#58**，计数六处同步、行序校验过。

## 1 改动摘要

剖面 B（飞书缺陷单自动接单）对信息不全的单子会评论 @ 提交者追问——但 !1847 的提交单 7176122491 提交者是跨租户协作者（arun@tdengine.com，Taos 团队为 taosdata.com 租户），追问评论的 AT 块内嵌其跨租户 `lark_user_id`，飞书对**整条评论**返回 `ErrCrossTenant: cross tenant`。读写两界一切正常、唯独 @ 那一下全灭，症状是每轮 ask_fail_streak、工单永远出不来（"task-loop 不接缺陷修复任务"的直接原因）。修复：`add_comment` 捕获 ErrCrossTenant 后剥掉 mention 块、以纯文字 @ 重发一次（追问内容逐字不变）；重发再失败仍按评论失败上报；非跨租户错误不重试。

## 2 阻断项 🔴

无新增（被修的即缺陷本身）。缺陷定级 🔴：剖面 B 的追问闭环对一切含外部协作者提交的单子失效，且静默（只有 trace 日志可见）。

## 3 建议项 🟡

| # | 问题 | 处置 |
|---|---|---|
| 1 | 纯文字 @ 不产生通知，跨租户提交者可能看不到追问 | 接受：评论落在其单子上（飞书有活动通知）；强通知需要机器人消息，另立需求 |
| 2 | 本轮活体验证已在真实单 7176122491 落下一条追问评论 | 即设计行为（该单确实缺复现步骤/截图/日志）；提交者补齐后下一轮自动重新评估 |

## 4 跨模块影响

| 调用方 | 是否受影响 | 证据 |
|---|---|---|
| 认领流转（transition_state） | 不受影响（未动） | 本批未改 write 通道 |
| 其余 @ 使用点 | 无（`mention:` 仅 feishu-ask.mjs 一处） | `rg mention: scripts/` 仅此文件 |
| sweep/ack 生命周期 | 兼容：asked=true → already_asked 幂等态（既有用例 4 覆盖） | 套件 10/0 |

## 5 安全检查

| 项 | 结果 |
|---|---|
| 注入 | 评论内容含提交者名（来自飞书 API），无拼接执行面 |
| 越权 | 写入仍走同一 OAuth MCP 通道，无新凭据 |
| 敏感信息 | lark_user_id 仅出现在被剥离的 mention 块（重发版不含） |
| 依赖变更 | 无 |

## 6 测试覆盖

- 用例 5（回归核）：首试带 AT → ErrCrossTenant → 退纯文字重发，内容完整（ASK_MARKER + 三要素），asked=true；修复前红、修复后绿
- 用例 6：非跨租户错误只试一次、error 上报（防过 retry）
- 变异：回补分支 `if (false)` → 9/1 红在钉住用例
- 活体：真实 7176122491，评论区确认第 3 条为追问（含标记、无 mention 块）
- 全套件 10/0；红灯留档 ASK1-RED.log（exit_code 1）

## 7 结论与遗留

🟡 0 未表态 → **通过**。交底两点：①追问发出后，7176122491 进入 `already_asked` 幂等等待——提交者补齐复现信息后下一轮自动重新评估接单，这是设计行为，不是"仍不接单"；②另一张 IDMP New 缺陷是 P2（待确认档），按设计等人工确认后才排期，不在自动接单范围。
