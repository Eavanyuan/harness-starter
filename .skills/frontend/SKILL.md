---
name: frontend
stack: frontend
version: 1.1.0
stage0: true
applies_to:
  - "frontend/src/**"
references:
  - references/checklist.md
  - references/ui-verification.md
---

# Vue 前端开发

管 `frontend/src/` 下的组件、组合式函数、状态与 API 封装。
**不管** E2E（走 `e2e` skill）、后端契约（走 ADR）、纯设计稿评审。

## Stage 0（写码前强制）

| # | 读什么 | 为什么非读不可 |
|---|---|---|
| 0.1 | `references/checklist.md` | 7 条阻断级规则的反例与正例 |
| 0.2 | 要改的组件 + 它在哪些页面被引用 | 组件是多处复用的，改一处崩一片 |
| 0.3 | 对应的 `*.spec.ts` 现状 | 先知道现在测了什么，才知道该补什么 |
| 0.4 | `references/ui-verification.md`（仅当改到布局 / 列宽 / 固定宽度里的文案） | 这类问题单测抓不到，只能在真实渲染里量 |

前置自检（全 ✅ 才允许 Edit / Write）：

- [ ] 0.1 逐条看过，能说出本次命中哪几条
- [ ] 已搜出引用方：`rg -n '<组件名' frontend/src`
- [ ] 知道本次走单测还是还要加 E2E
- [ ] 知道要动哪些文案 key（有文案改动时）
- [ ] 若改到布局或列宽：已写出这次的不变量与目标视口

## 分流

| 走哪条 | 判据 |
|---|---|
| 全流程 | 新增页面/组件 / 改 props 或 emit 契约 / 影响复用方 / 范围不清 |
| debug 快速路径 | 修渲染或交互 bug / 局部样式 / 补测试 |

debug 路径不得新增或修改对外 props、emit、路由。**一旦要改契约，切回全流程。**

## 硬规则

> L0 验证纪律（.ai/rules/verification.md 五条）对全部栈生效，此处是本栈的查法补充。

| # | 规则 | 怎么查 |
|---|---|---|
| F1 | 改 `.vue` / `.ts` 必须同次补对应单测；只改源码不补测试即违规 | diff 里 `frontend/src` 与 `frontend/tests` 的文件数对照 |
| F2 | 用户可见文案走 i18n key，不硬编码在模板里 | `rg -nP '>\s*[\p{Han}]' --glob '*.vue' frontend/src` |
| F3 | 跨页面/跨组件共享状态进 Pinia，不留组件内单例 | review：`reactive(` 声明的对象是否被多个组件引用 |
| F4 | 禁用 `any` / `@ts-ignore` / `@ts-expect-error` 掩盖类型错误 | `rg -n ':\s*any\b\|\bas any\b\|<any>\|@ts-ignore\|@ts-expect-error' --glob '*.ts' --glob '*.vue' frontend/src`（**不要**用 `\bany\b`，会命中 license 头里的 "by any medium"） |
| F5 | 改 `.vue`/`.scss`/`.css` 必须过 stylelint 且零错误 | `npx stylelint <改动的文件>`（**不要**跑带 `--fix` 的全仓脚本，会顺手改无关文件） |
| F6 | HTTP 调用集中在 `api/` 层，组件内不裸写 `axios`/`fetch` | `rg -n 'axios\|fetch\(' --glob '*.vue' frontend/src` |
| F7 | 列表接口必须有分页或上限，不做无界查询 | 对照新增 API：请求参数里有 `page`/`limit`/`size` |
| F8 | 固定宽度里放文案（列宽、标签、按钮）：宽度按各语言里最长词条的实测宽推出来；会截断的文字必须带完整名称（`title` / tooltip） | `git diff -U0 -- frontend/src \| rg '^\+.*(width=\|min-width=\|ellipsis\|nowrap)'`，逐个对出最长词条与实测宽 |
| F9 | 布局计算（取整行、列宽分配、最小高度）放进纯函数；不变量用单测锁住，DOM 尺寸用假尺寸喂，不读真实布局 | 改动的布局组件对应 spec：`rg -n 'expect\(' <spec>` 里有没有锁数值的不变量断言（纯函数输入/输出、假尺寸） |
| F10 | 改到界面（布局 / 列宽 / 文案 / 共享样式）：验证证据是真实浏览器在「视口 × 数据状态 × 语言」下的实测数字，只有单测通过不算验证完；起不了浏览器时见 `references/ui-verification.md`「起不了浏览器时」 | `.ai/verify/<todo>.log` 或交付实测表里有没有各格子的视口与 px 数字（`rg -n '视口\|px' <log>` 只算候选）；只有套件输出判未完成 |
| F11 | 改共享组件 / 布局 / 样式：先列出全部引用页面，每一页都进 F10 的实测范围 | `rg -n '<组件名' frontend/src` 的命中页面集合 ⊆ 交付里的引用页面清单，且每页有实测格 |

> F1 只要求「补了测试」，不保证「补的测试会不会永远为真」——恒真断言、注释掉的断言、
> 吞异常的 `try/catch` 都能让测试绿着而什么都没测。断言有效性的判据（T1–T7 + 变异检验）见
> `.skills/harness/references/test-quality.md`。**跨栈共用一份，不复制**：两处各写一套必然漂移。

## 交付

1. 验证命令 + 原始输出落 `.ai/verify/<todo>.log`
2. 复查结论：改了哪些组件、复用方是否受影响、文案 key 是否补齐
3. 剩余风险：没覆盖的交互分支、依赖后端数据的用例
4. 一条可直接用的 commit message
5. 界面改动附实测表（视口 × 数据状态 × 语言，改前 / 改后）；没量到的格子明说没量

## 按需加载

- 表格列显隐/列宽/排序持久化 → `references/checklist.md`「按需场景」
- 表单校验规则与后端一致性 → 同上
- 时间/日期展示格式 → 同上，先确认是「显示」「查询文本」还是「直发后端」
