---
name: tdc-backend
stack: tdc-backend
version: 1.0.0
stage0: true
applies_to:
  - "tdc-*/src/**"
  - "commons*/src/**"
---

# TDC 后端（Java 11 / Maven 多模块）

管 `../TDC` 下任何 Java 改动：改逻辑、补测试、修缺陷。
**不管**前端、部署流水线、跨仓契约（走 ADR / CI 配置）。

## Stage 0（写码前强制）

| # | 读什么 | 为什么非读不可 |
|---|---|---|
| 0.1 | 要改的类 + 它的直接调用方（`rg -n '类名' --type java`） | 39 个模块互相依赖，不看调用方就改是造回归 |
| 0.2 | `ARCHITECTURE.md` 的模块边界与依赖方向 | 反向依赖在本仓是硬伤，不是风格问题 |
| 0.3 | `harness.config.json` → `projects[tdc-backend]` 的验证命令 | 命令以配置为准，不凭"Java 项目一般怎么跑" |

前置自检（全 ✅ 才允许改文件）：

- [ ] 找出直接调用方，能说出改完谁会受影响
- [ ] 知道该模块的验证命令，并确认它不是「跳过测试」的形态（见硬规则 1）
- [ ] 知道对应测试类在哪、要补哪些用例

## 硬规则

**1. `mvn test` 在本仓是假绿。** 根 pom 的 surefire 配了 `<skipTests>true</skipTests>`，
直接跑会执行 0 个用例却打出 `BUILD SUCCESS`。**必须显式 `-DskipTests=false`。**
见到"跑通了"先看日志里有没有 `Tests run:`，没有就当没跑。

**2. `-pl <module>` 必须带 `-am`。** 模块依赖同仓其它模块，单独 `-pl` 解析不到
未安装的快照依赖，报"找不到 artifact"——那不是代码问题，是命令不完整。

**3. 只验一个类时加 `-Dsurefire.failIfNoSpecifiedTests=false`。** 否则 `-Dtest`
匹配不到任何类就整轮红，且红的原因与代码无关。

**4. 不要把"Java 项目通常怎样"当成本仓规则。** 这个栈还没有从真实 CR 提炼出的
checklist（`.skills/backend` 那份是给 TDasset 的，判据不同）。要加规则，先有一次
真实 CR 的证据，再提炼进 `references/` 并在此登记——凭空写的规则会被 CR 打回。

## 交付

- 说明改了哪个模块、为什么改这个模块（依赖方向）
- 贴验证命令与 `Tests run:` 那一行；零用例要说明原因，不能只说 BUILD SUCCESS
- 未覆盖的风险单列（没有测试的路径、依赖外部服务的用例）
- 涉及跨模块契约时，列出受影响的模块并说明是否同步改了调用方
