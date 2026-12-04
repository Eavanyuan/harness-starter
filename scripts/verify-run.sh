#!/usr/bin/env bash
# 定向验证包装器 —— 让 verify 证据链只可能由「真跑过一次」产生。
#
# 用法：
#   bash scripts/verify-run.sh T1 -- mvn -q test -Dtest=FooTest
#   bash scripts/verify-run.sh V1 -- pnpm run test:unit
#   bash scripts/verify-run.sh --select backend T1 -- mvn -q test        # 记录选测结论
#   bash scripts/verify-run.sh --task tda-config --select backend T1 -- …  # 也可两者并用
#   bash scripts/verify-run.sh --task tda --expected-ms 90000 T1 -- …      # 声明预期耗时
#
# --expected-ms 是**声明**，不是短路器：超了只在 stderr 提示并把结论写进日志头，
# 不中断命令、不改 exit_code、不影响任何判据。放在这里的原因是"多慢算慢"只有
# 写命令的人知道——全局的 testSuiteMaxMs 会把一个本该跑 8 分钟的冒烟判成退化，
# 也会把一个本该 20 秒的单元测试放过到 4 分钟。没给 --expected-ms 时，
# 若声明了 --task，读 .ai/tasks/<task>/state.json 里该 TODO 的 expected_ms。
#
# 日志写到 .ai/verify/<id>.log，头部固定 5 行（另有可选的 # task / # tests /
# # test-selection / # scope），供 hooks/lib/verify.mjs 机器校验（exit_code 只认前 5 行，
# 别把这行挤出去）。可选项一律排在 5 行之后——`# tests` 现在是第 6 行也没关系，
# 因为 parseExitCode 只扫前 5 行、而 tests/scope 的解析窗口各自放宽。
#
# 头部之后分三段（顺序固定，别调）：
#   1) suite summary —— 永不截断。只留结论行（"结果：N 通过，M 失败"）与套件名，
#      不占体积，却能在日志被截断时证明"每个套件真跑过、真有断言计数"。
#   2) output —— 成功时头 30 + 尾 200；失败时写全量（上限 20000 行）。
#      失败才是需要完整原因的场景：断言输出 2000 行堆栈时，尾部 200 只剩噪音。
#   3) 两种情况下 summary 都在，所以"证据完整"不取决于这次跑成功还是失败。
set -uo pipefail
# 把 pipefail 传给被跑的命令（P2-2）。
#
# 本脚本自己的 `set -o pipefail` 只管自己：命令是子进程，默认不带这个选项。
# 于是证据链上最常见的写法 `npm test 2>&1 | tail -1` 会让退出码变成 tail 的 0——
# 套件红了链条照走，日志照样写 exit_code: 0。实测 RV2.log 就是这么绿过来的。
#
# 传导方式选 BASH_ENV 而不是 export SHELLOPTS：
# SHELLOPTS 会把**全部** shell 选项一起传下去，包括本脚本开的 `nounset`——
# 实测这样子跑 gate，harness-cli 那套立刻多出 1~8 条红（子 bash 里一个空变量
# 从"展开成空串"变成"unbound variable"，连带 `node -e <空路径>` 报 MODULE_NOT_FOUND），
# 而这跟证据真假毫无关系。BASH_ENV 指到的文件只做一件事：打开 pipefail。
PIPEFAIL_ENV="$(mktemp)"
printf 'set -o pipefail\n' > "$PIPEFAIL_ENV"
export BASH_ENV="$PIPEFAIL_ENV"
# sh/zsh 不读 BASH_ENV，那两个 shell 里这条传导无效——所以判据只看日志头的退出码，
# 不猜命令是怎么写的。

# 可选 `--task <名字>`（或环境变量 HARNESS_TASK）：声明"这条证据属于哪个任务"。
#
# 为什么需要它：`.ai/verify/<id>.log` 是**全局**命名空间，两个任务都用 `T1` 就会
# 互相覆盖，而覆盖是静默的——门禁只看"有日志且 exit_code=0"，串台看不出来。
# 实测踩过一次：给新任务生成第一条证据时，把另一个任务的 T1.log 冲掉了，事后才
# 发现那份证据已经不是我原来跑的东西。判据不报错，才是这类事故最贵的地方。
TASK="${HARNESS_TASK:-}"
SELECT_PROJECT=""
EXPECTED_MS=""

if [ "${1:-}" = "--task" ] || [ "${1:-}" = "--select" ] || [ "${1:-}" = "--expected-ms" ]; then
  while [ $# -gt 0 ]; do
    case "${1:-}" in
      --task)
        TASK="${2:-}"
        if [ -z "$TASK" ]; then
          echo "用法: bash scripts/verify-run.sh [--task <任务名>] [--select <project>] [--expected-ms <毫秒>] <todo-id> -- <command...>" >&2
          exit 64
        fi
        shift 2
        ;;
      --select)
        SELECT_PROJECT="${2:-}"
        if [ -z "$SELECT_PROJECT" ]; then
          echo "用法: bash scripts/verify-run.sh [--task <任务名>] [--select <project>] [--expected-ms <毫秒>] <todo-id> -- <command...>" >&2
          exit 64
        fi
        shift 2
        ;;
      --expected-ms)
        EXPECTED_MS="${2:-}"
        if ! printf '%s' "$EXPECTED_MS" | grep -Eq '^[1-9][0-9]{0,8}$'; then
          echo "[verify] --expected-ms 需要正整数毫秒（1..999999999），收到：${EXPECTED_MS:-（空）}——120s 写 120000" >&2
          exit 64
        fi
        shift 2
        ;;
      *) break ;;
    esac
  done
fi

if [ $# -lt 3 ] || [ "$2" != "--" ]; then
  echo "用法: bash scripts/verify-run.sh [--task <任务名>] [--select <project>] [--expected-ms <毫秒>] <todo-id> -- <command...>" >&2
  exit 64
fi

ID="$1"
shift 2

# id 同时是文件名。`../x` 会把日志写到 .ai/verify 之外（.ai/verify/../../scripts/x.log），
# 而"证据"落在别处不会被任何判据看见——这正是最贵的一类失败：静默。
# 字符集白名单一次关掉路径穿越、空白与隐藏文件名，比逐个拦 `..` 可靠。
if ! printf '%s' "$ID" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'; then
  echo "[verify] todo-id 只能用字母 / 数字 / . _ -（字母或数字开头，≤64 位），收到：${ID}" >&2
  exit 64
fi

# 命令必须先存进数组再跑。
# 反面教材（实测）：下面统计计数时用 `set -- $parsed` 拆字段，会覆盖位置参数 $@，
# 于是后面 `echo "# cmd: $*"` 打出来的是 "7 0 0 0"——命令字段变成了测试计数。
# 越是**有** surefire 报告的 Maven 运行越必然踩中，正好是它被设计要解决的场景。
CMD=("$@")
printf -v CMDLINE '%q ' "${CMD[@]}"
CMDLINE="${CMDLINE% }"

# 产证时的 HEAD（P1-③后半）：证据绑提交，CI 侧只认当前历史线上的运行。
# 拿不到 hash（空仓 / 非仓库）写 unknown —— 校验侧正则不认它，等价于旧日志的不追溯。
# 脏树同样写 unknown（复审 M1 抓回）：工作树有未提交改动时，日志内容来自"HEAD+改动"，
# 在 HEAD 的 checkout 上不可复现——盖一个真 hash 等于伪造可复现性。要拿到绑定的证据，
# 提交后重跑一次（DFG 的刷新就是这个用法）。
# 脏的口径要窄：只看**跟踪文件的源码改动**（staged+unstaged，排除整个 .ai/——
# verify 日志是本次流程的产物，tasks/retro 是流程数据非源码；上一版只排除 .ai/verify，
# agent 工作流里 state.json 几乎总有未提交改动，commit 戳因此恒 unknown，绑定形同虚设）；
# 未跟踪文件不参与（?? 在 porcelain 里也会出现，但一个无关的临时文件不该让全部证据失去提交绑定）。
if ! git diff --quiet HEAD -- . ':(exclude).ai' 2>/dev/null; then
  HEAD_COMMIT="unknown"
else
  HEAD_COMMIT="$(git rev-parse HEAD 2>/dev/null || echo unknown)"
fi

# 证据作用域（R6，2026-11-30）：这条证据覆盖哪些目录，从"跑之前的 diff"推出来。
#
# 为什么要有它：旧口径用 72h 时效 + mtime 判新鲜，而 mtime 是全局的——改一个前端
# 注释，昨天跑绿的后端证据立刻"过期"；反过来，只改了后端时前端证据也不该被拖下水。
# scope 把"新鲜"从"时间"改成"有没有碰过同一片地"：改的地方与 scope 不相交 = 证据仍新鲜。
#
# 存成逗号分隔的 glob（`<目录>/**`），由 hooks/lib/verify.mjs 用与写入屏障同一个
# globToRe 解析——两边各写一份 glob 语义，`a/**/b` 就会在一边成立另一边不成立。
# 只取目录不取具体文件：文件级 scope 会让"同目录新增一个文件"判成不相交，那正是该重跑的情形。
SCOPE=""
if git rev-parse --git-dir >/dev/null 2>&1; then
  # 未跟踪文件也要算：只取 `git diff HEAD` 会让"整条 TODO 全是新增文件"的任务拿到空 scope，
  # 于是又退回全局口径——一个只在特定任务形态下静默失效的判据，比没有更糟。
  SCOPE="$({ git diff --name-only HEAD -- . ':(exclude).ai' 2>/dev/null; git ls-files --others --exclude-standard -- . ':(exclude).ai' 2>/dev/null; } | node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; }).on("end", () => {
      const counts = new Map();
      for (const line of s.split("\n")) {
        const p = line.trim();
        if (!p) continue;
        const i = p.lastIndexOf("/");
        const dir = i < 0 ? p : p.slice(0, i);
        counts.set(dir, (counts.get(dir) || 0) + 1);
      }
      const globs = [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 6)
        .map(([dir]) => (dir.includes("/") || !dir.includes(".") ? dir + "/**" : dir));
      process.stdout.write(globs.join(","));
    });
  ' 2>/dev/null || true)"
fi

# 任务名会变成目录名，用与 todo-id 同一套字符集：允许 `../` 等于允许把日志写到
# .ai/verify 之外，而"证据落在别处"不会被任何判据看见——这正是最贵的一类失败。
if [ -n "$TASK" ] && ! printf '%s' "$TASK" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'; then
  echo "[verify] --task 只能用字母 / 数字 / . _ -（字母或数字开头，≤64 位），收到：${TASK}" >&2
  exit 64
fi

mkdir -p .ai/verify
# 按任务分目录（方案 R6，2026-12-01）：扁平命名空间里两个任务都用 `T1` 就会互相覆盖，
# 而上一版只能靠"被引用就拒绝覆盖"事后拦住——它拦得住误覆盖，拦不住"两个任务都
# 想叫 T1"这件事本身。声明了 --task 就写进 .ai/verify/<task>/，id 与任务各归各位。
# 不带 --task 仍写扁平：老日志、老脚本、CI 都还在这条路径上，一分不变。
if [ -n "$TASK" ]; then
  mkdir -p ".ai/verify/${TASK}"
  LOG=".ai/verify/${TASK}/${ID}.log"
else
  LOG=".ai/verify/${ID}.log"
fi

# 归属检查：不悄悄覆盖别人已经当作证据引用的日志。
# 只有 $LOG 被某个 state.json 的 verify.log_path 指到时才算"别人的"；没被引用的
# 同名文件（比如你自己上一次的临时产物）照旧直接覆盖。
claimers=()
for f in .ai/tasks/*/state.json; do
  [ -f "$f" ] || continue
  if grep -qF "$LOG" "$f" 2>/dev/null; then
    claimers+=("$(basename "$(dirname "$f")")")
  fi
done

if [ -f "$LOG" ] && [ ${#claimers[@]} -gt 0 ]; then
  owned=0
  for c in "${claimers[@]}"; do
    [ "$c" = "$TASK" ] && owned=1
  done
  if [ "$owned" -eq 0 ]; then
    if [ -n "$TASK" ] || [ ${#claimers[@]} -gt 1 ]; then
      echo "[verify] 拒绝覆盖：$LOG 已被任务 ${claimers[*]} 引用，不是 ${TASK:-（未声明 --task）} 的。" >&2
      echo "[verify] 换个 id（例如在你的任务名下加前缀），或确认确实要改写别人的证据时加 --task ${claimers[0]}" >&2
      exit 2
    fi
    # 只被一个任务引用、又没声明任务名：最可能是自己重跑，提醒一句即可。
    echo "[verify] 注意：$LOG 已属于任务 ${claimers[0]}；若是同一任务重跑，加 --task ${claimers[0]} 显式确认" >&2
  fi
fi
OUT="$(mktemp)"
BENCH="$(mktemp)"   # 运行起点（毫秒时间戳）：本次运行写过的报告才计入
BENCH_END="${BENCH}.end"  # 运行终点（毫秒时间戳）：耗时 = 终点 - 起点，见 DURATION_MS
trap 'rm -f "$OUT" "$BENCH" "$BENCH_END" "$PIPEFAIL_ENV"' EXIT

START="$(date -u +%Y-%m-%dT%H:%M:%SZ)"   # 只给人读；耗时不走它（秒级精度，见下方 DURATION_MS）
# 判据是"本次运行写过这份报告"，实现方式是运行起点的毫秒时间戳 vs 文件 mtime。
#
# 为什么不用 `find -newer`：busybox（alpine CI 镜像）的 -newer 只比较到**秒**，
# 同一秒内生成的 surefire 报告会被判成"不新"，计数静默变成 0、`# tests` 行整条消失，
# audit.tests 随即对不上账（实测：7+5 聚合在 alpine 上得到空值，macOS 正常）。
#
# 为什么也不用"运行前后文件清单差集"：mvn 重跑会把 target/surefire-reports/TEST-Foo.txt
# **原地重写**，路径不变，差集就当它没动过 —— 那是更常见的主场景，计数同样会丢。
# 文件身份回答不了"这份报告这次写过没有"，只有时间能回答；要换掉的是不可靠的
# 时间来源（find -newer 的秒级比较），不是时间语义本身。
node -e 'process.stdout.write(String(Date.now()))' >"$BENCH"

"${CMD[@]}" >"$OUT" 2>&1
CODE=$?
node -e 'process.stdout.write(String(Date.now()))' >"$BENCH_END"
END="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# 从 surefire-reports 聚合测试计数写进头部（#17）：mvn -q 会把 Tests run 从 stdout 吞掉，
# 成功日志里若没有数字，audit.tests 的 N/M 就永远无法对账（实测同一事实出过 27/6/16 三个版本）。
# 只统计本次运行写过的报告（mtime >= 运行起点毫秒），跨次运行不重复计数。
TESTS_TOTAL=0; TESTS_FAIL=0; TESTS_ERR=0; TESTS_SKIP=0
while IFS= read -r txt; do
  line="$(grep -m1 '^Tests run:' "$txt" 2>/dev/null || true)"
  [ -z "$line" ] && continue
  parsed="$(printf '%s' "$line" | sed -n 's/^Tests run: \([0-9]*\), Failures: \([0-9]*\), Errors: \([0-9]*\), Skipped: \([0-9]*\).*/\1 \2 \3 \4/p')"
  [ -z "$parsed" ] && continue
  # 用 read 拆到具名变量，不动位置参数（见上面 CMD 的注释）
  read -r t f e s <<<"$parsed"
  TESTS_TOTAL=$((TESTS_TOTAL + t)); TESTS_FAIL=$((TESTS_FAIL + f))
  TESTS_ERR=$((TESTS_ERR + e)); TESTS_SKIP=$((TESTS_SKIP + s))
done < <(
  # 用 node 取 mtime：fs 侧给的是浮点毫秒，精度取决于文件系统，不取决于 find 的实现。
  # 只找 */target/surefire-reports/*.txt，跳过 .git / node_modules 免得在仓库根上白走。
  node -e '
    const fs = require("fs"), path = require("path");
    const start = Number(fs.readFileSync(process.argv[1], "utf8"));
    const hits = [];
    (function walk(dir) {
      let ents;
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name === ".git" || e.name === "node_modules") continue;
          walk(p);
        } else if (e.name.endsWith(".txt") &&
                   p.split(path.sep).join("/").includes("/target/surefire-reports/")) {
          try { if (fs.statSync(p).mtimeMs >= start) hits.push(p); } catch { /* 跑完被删掉的报告不计数 */ }
        }
      }
    })(".");
    for (const h of hits) console.log(h);
  ' "$BENCH" | sort
)

# ---- 兜底：非 Maven 套件从 stdout 的结论行取数（2026-12-04）----
#
# 上面的聚合只认 */target/surefire-reports/*.txt，于是 JS/bash 套件永远是 0：
# `# tests` 行整条不写，账本 tests_total 记 null。后果实测过——retro 里 5 个任务
# 各跑两遍、10 份产证全是 null，ledger-report --compare 的「用例数不降」守卫
# 在这类项目上一次都没生效过；表里那列 0 还会被读成"真的没跑用例"。
#
# 兜底只认测试脚本自己的统一收尾行 `结果：N 通过，M 失败`（test/*.sh 通用形态，
# 允许 ANSI 颜色码，也允许省略「，M 失败」）。与 surefire **二选一不相加**：
# mvn 场景下 stdout 里可能同时出现同样的行，相加就是双计。
#
# 为什么可以直接求和：串联命令（a && b && c）与 gate 都是每个子套件各打一条，
# 父进程不另打聚合行——已核对 gate-parallel.mjs / ci-verify.mjs / package.json
# 均不产出该行。脚本里"看起来有多条"的那几个（gate-regressions 等）是把结论行
# 写进 fixture 文件、或 `>/dev/null` 的嵌套跑，不进本进程 stdout。
#
# 已知边界：completeness / handoff / perf-checks 等套件收尾文案不是这个形态
# （打「通过 N，失败 M」或「全部通过：N 项」），这一版取不到，仍记 null。
# 宁可留空也不猜——编一个数字会让"用例数没降"这句守卫变成假绿。
TESTS_SOURCE="surefire-reports，非 stdout"
if [ "$TESTS_TOTAL" -eq 0 ]; then
  stdout_counts="$(node -e '
    const fs = require("fs");
    const txt = fs.readFileSync(process.argv[1], "utf8").replace(/\x1b\[[0-9;]*m/g, "");
    const re = /结果：\s*([0-9]+)\s*通过(?:[，,]\s*([0-9]+)\s*失败)?/g;
    let t = 0, f = 0, rows = 0, m;
    while ((m = re.exec(txt)) !== null) { t += Number(m[1]); f += Number(m[2] || 0); rows++; }
    if (rows) process.stdout.write(t + " " + f + " " + rows);
  ' "$OUT" 2>/dev/null || true)"
  if [ -n "$stdout_counts" ]; then
    read -r TESTS_TOTAL TESTS_FAIL stdout_rows <<<"$stdout_counts"
    TESTS_SOURCE="stdout 结论行 ${stdout_rows} 条，非 surefire"
  fi
fi

OUT_LINES="$(wc -l <"$OUT" | tr -d ' ')"

# ---- 套件结论摘要（永不截断）----
# 实测：npm run gate 全量上千行、十几个套件带结论行，tail -n 200 里只剩 4 个。
# 那份入库证据于是只能证明 4 个套件真跑过，其余只剩零散 ✓，
# 正是 .ai/rules/verification.md 第 1 条禁止的"只有 OK 没有断言计数，属于自我声明"。
#
# 配对规则只有三条，覆盖现有三种结论文案：
#   `> pkg@ver <script>`       → 新套件（npm 每个 script 都会打这一行）
#   `> <别的东西>`             → 命令回显，跳过（含 gate 自己那条 && 链）
#   `^\s*结果：...$`          → 归给最近一个还没结论的套件
# 一个套件都认不出来（例如直接跑 mvn）就整段不写，不在证据里塞噪音。
SUITE_SUMMARY="$(node -e '
  const fs = require("fs");
  const lines = fs.readFileSync(process.argv[1], "utf8").split("\n");
  const suites = [];
  let cur = null;
  for (const l of lines) {
    const m = l.match(/^> [^@\s]+@\S+ (\S+)$/);
    if (m) { cur = { name: m[1], verdicts: [] }; suites.push(cur); continue; }
    if (/^> /.test(l)) continue;
    const r = l.match(/^\s*结果：(.+?)\s*$/);
    if (!r) continue;
    if (!cur) { cur = { name: "(未命名)" }; cur.verdicts = []; suites.push(cur); }
    // 一个脚本打多条结论行是合法的（test:ledger 先 13 后 42）：只留最后一条等于凭空少一个数。
    cur.verdicts.push(r[1]);
  }
  if (!suites.length) process.exit(0);
  // 直接跑 `bash test/xxx.sh` 时没有 npm 的 `> pkg@ver <script>` 标记，只有一条结论行。
  // 这时不编一个"(未命名)套件"——名字是假的，指认就无从谈起。只给结论本身。
  const named = suites.some((s) => s.name !== "(未命名)");
  const FAIL = /(^|[^0-9])[1-9][0-9]*\s*失败/;
  const isFail = (v) => FAIL.test(v) || v.indexOf("✗") >= 0;
  const allV = suites.reduce((a, s) => a.concat(s.verdicts), []);
  const failedCount = allV.filter(isFail).length;
  const out = [];
  if (!named) {
    out.push("# 结论：" + allV.join(" / ") + (failedCount ? "（判失败 " + failedCount + " 条）" : ""));
  } else {
    const counted = suites.filter((s) => s.verdicts.length);
    const total = allV.length;
    const failed = counted.filter((s) => s.verdicts.some(isFail));
    out.push("# " + suites.length + " 个套件行，" + counted.length + " 个有结论行（共 " + total + " 条），判失败 " + failed.length);
    const MAX = 26;
    for (const s of suites.slice(0, MAX)) {
      out.push("#   " + s.name.padEnd(20) + " " + (s.verdicts.length ? s.verdicts.join(" / ") : "—"));
    }
    if (suites.length > MAX) out.push("#   …（还有 " + (suites.length - MAX) + " 个未列出）");
    const noV = suites.filter((s) => !s.verdicts.length).map((s) => s.name);
    if (noV.length) out.push("# 未出结论行：" + noV.join(", "));
  }
  // 摘要与整体退出码打架时必须自己说出来：否则读的人看到"判失败 0 + exit_code: 2"，
  // 只会以为摘要算错了。真实原因通常是失败发生在套件之外（安装、语法、前置命令），
  // 而这种失败恰恰没有任何"结果："行可以承载——不说就是漏证。
  const code = Number(process.argv[2]);
  if (code !== 0 && failedCount === 0) {
    out.push("# 注意：整体退出码 " + code + "，但没有任何结论行显示失败 —— 失败发生在套件之外（安装/语法/前置命令），见下方 output");
  }
  process.stdout.write(out.join("\n"));
' "$OUT" "$CODE" 2>/dev/null || true)"

# ---- 选测结论（R3 接线，2026-11-30）----
# 选择器此前只有自测、没有生产调用点，算出的「该跑哪些类」从没进过任何证据。
# 这里把它拉进证据头：跑没跑、按哪一级跑、有没有被上限截断，评审一眼可读。
# 只写头、不改命令——各栈 test 命令形态不同，在这里替调用方拼 -Dtest= 只会拼出
# 一个大多数人用不上的约定。清单怎么消费由调用方决定。
SELECTION=""
if [ -n "$SELECT_PROJECT" ]; then
  SELECTION="$(node scripts/test-select.mjs --project "$SELECT_PROJECT" --diff --json 2>/dev/null | node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; }).on("end", () => {
      try {
        const j = JSON.parse(s);
        const n = (j.selected || []).length;
        const total = Math.max(n, (j.candidates || []).length);
        let v = String(j.level || "?");
        if (j.capped) v += ` capped ${n}/${total}`;
        else if (n) v += ` ${n} 类`;
        process.stdout.write(v);
      } catch { /* 选择器不在（旧仓）或输出异常：不写这一行，不阻塞证据 */ }
    });
  ' 2>/dev/null || true)"
  if [ -z "$SELECTION" ]; then
    echo "[verify] 选测未产出结论（--select ${SELECT_PROJECT}）——日志头不写 test-selection，证据本身不受影响" >&2
  fi
fi

# ---- 耗时与预期预算（P1，2026-12-04）----
# 耗时必须用**毫秒**差，不能用 started/finished 两个 ISO 秒级时间戳相减。
#
# 上一版就是拿 START/END 相减的：精度只有 1000ms，于是 1s 量级的用例测出来是 0 或 1000，
# 抖动 ±1000ms。后果不是"数字难看"，而是 test/perf-checks 不敢在小用例上断言档位——
# 四个用例各自把 sleep 撑到 4.0s 才够信噪比，白等 12s（接进 CI 就是 12s × 每次推送）。
#
# 起点 $BENCH 本来就是毫秒（上面判 surefire 报告新鲜度也用它），只是终点没记。
# 现在并行记一个 $BENCH_END（都是 Date.now() 口径，同一时钟，不受秒截断影响），
# 耗时降级为一次 shell 减法——顺带省掉原来那次 node 进程。日志头仍写秒级 ISO 时间戳：
# 那是给人读的，"什么时候跑的"，1s 精度足够。
DURATION_MS=""
if [ -s "$BENCH" ] && [ -s "$BENCH_END" ]; then
  DURATION_MS=$(( $(cat "$BENCH_END") - $(cat "$BENCH") ))
fi
case "$DURATION_MS" in ''|*[!0-9]*) DURATION_MS=0 ;; esac
[ "$DURATION_MS" -lt 0 ] && DURATION_MS=0

# 没显式给 --expected-ms 时，读任务里为该 TODO 声明的预期耗时。
# 读不到就当作没声明——不猜、不套全局默认值：一个"猜出来的预算"比没有预算
# 更容易让人相信它，而它跟这条命令的真实成本可能差一个数量级。
if [ -z "$EXPECTED_MS" ] && [ -n "$TASK" ] && [ -f ".ai/tasks/${TASK}/state.json" ]; then
  EXPECTED_MS="$(node -e '
    try {
      const fs = require("fs");
      const st = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const hit = (st.todos || []).find((t) => t && t.id === process.argv[2]);
      const ms = hit && Number(hit.expected_ms);
      if (Number.isFinite(ms) && ms > 0) process.stdout.write(String(Math.floor(ms)));
    } catch { /* state 坏了由 doctor/verify 报，这里不抢着喊 */ }
  ' ".ai/tasks/${TASK}/state.json" "$ID" 2>/dev/null || true)"
  case "$EXPECTED_MS" in ''|*[!0-9]*) EXPECTED_MS="" ;; esac
fi

# 预算结论进日志头（第 5 行窗口之外），供 doctor / architect F5 与事后复盘读；
# 超线只提示，**exit_code 不因此改变**——判据只认命令自己的退出码。
BUDGET_LINE=""
if [ -n "$EXPECTED_MS" ] && [ "$EXPECTED_MS" -gt 0 ]; then
  BUDGET_RATIO=$(( DURATION_MS * 100 / EXPECTED_MS ))
  BUDGET_VERDICT="within"
  if [ "$BUDGET_RATIO" -ge 150 ]; then
    BUDGET_VERDICT="over"
    echo "[budget] 🟡 ${ID} 实际 ${DURATION_MS}ms，是声明 ${EXPECTED_MS}ms 的 ${BUDGET_RATIO}%——" >&2
    echo "[budget]    先分清「任务真的变重」和「命令写宽了」（如漏加 -Dtest、整目录跑）；" >&2
    echo "[budget]    确认变重后用 state todo add --expected-ms 调整声明，别把提示当噪音关掉。" >&2
  fi
  BUDGET_LINE="# budget: declared=${EXPECTED_MS}ms actual=${DURATION_MS}ms ratio=${BUDGET_RATIO}% verdict=${BUDGET_VERDICT}"
fi

{
  echo "# cmd: ${CMDLINE}"
  echo "# started: ${START}"
  echo "# finished: ${END}"
  echo "# exit_code: ${CODE}"
  echo "# commit: ${HEAD_COMMIT}"
  # 归属绑定（复审补）：日志与任务绑定，S 档折叠的 gate 日志校验据此拒"借别的任务的绿日志"。
  # 不传 --task 则不写（历史用法兼容）；校验侧只在头存在时才判归属。
  [ -n "$TASK" ] && echo "# task: ${TASK}"
  # 没有报告就不写这一行：写个 total=0 等于伪造一条「跑了 0 个用例」的结论，
  # 而 checkAuditTestsMatch 会拿它去对账，把「没统计到」变成「对不上」。
  if [ "$TESTS_TOTAL" -gt 0 ]; then
    echo "# tests: total=${TESTS_TOTAL} failures=${TESTS_FAIL} errors=${TESTS_ERR} skipped=${TESTS_SKIP}（来源 ${TESTS_SOURCE}）"
  fi
  # 选测在 # tests 之后：parseExitCode 只扫前 5 行，插到前面会把 exit_code 挤出窗口。
  [ -n "$SELECTION" ] && echo "# test-selection: ${SELECTION}"
  # 作用域同理放在 5 行窗口之外（exit_code 仍是第 4 行）。verify.mjs 只在"声明了 scope"
  # 时才改判新鲜度；旧日志没有这一行，行为一分不变。
  [ -n "$SCOPE" ] && echo "# scope: ${SCOPE}"
  # 预算结论同样在 5 行窗口之外：exit_code 仍是第 4 行，旧读者一分不变。
  [ -n "$BUDGET_LINE" ] && echo "$BUDGET_LINE"
  # 摘要段的位置是硬约束：# tests 之后、output 之前。
  # parseExitCode 只扫前 5 行、checkAuditTestsMatch 只在前 4000 字节里找 `# tests`，
  # 插在这里两个口径都不动；插到头部前面就会把 exit_code 挤出窗口。
  if [ -n "$SUITE_SUMMARY" ]; then
    echo "# ---- suite summary (never truncated) ----"
    printf '%s\n' "$SUITE_SUMMARY"
  fi
  if [ "$CODE" -eq 0 ]; then
    if [ "$OUT_LINES" -le 230 ]; then
      echo "# ---- output (full, ${OUT_LINES} lines) ----"
      cat "$OUT"
    else
      echo "# ---- output (head 30 + tail 200 of ${OUT_LINES} lines; 失败时写全量) ----"
      head -n 30 "$OUT"
      tail -n 200 "$OUT"
    fi
  elif [ "$OUT_LINES" -le 20000 ]; then
    echo "# ---- output (full, ${OUT_LINES} lines; exit≠0) ----"
    cat "$OUT"
  else
    echo "# ---- output (truncated: ${OUT_LINES} lines; kept head 6000 + tail 14000) ----"
    head -n 6000 "$OUT"
    echo "# ...（中间 $((OUT_LINES - 20000)) 行省略）..."
    tail -n 14000 "$OUT"
  fi
} >"$LOG"

# ---- 性能基线比对（P0 卡点 2，2026-11-19）----
# 耗时取自毫秒时间戳（$BENCH / $BENCH_END），与 .ai/perf/baseline.json 比对。
# 超基线 50% → 🟡 警告；超 100% → 🔴 提醒 architect；低于基线 50% → 提示更新基线（性能改善）。
PERF_DIR=".ai/perf"
PERF_BASELINE="${PERF_DIR}/baseline.json"
# 耗时（DURATION_MS）在写日志头之前就算好了——预算行要用它，别再算第二遍：
# 两次 Date.now() 差值不一致会让日志头与性能告警报出两个数。

if [ "$DURATION_MS" -gt 0 ] && [ -f "$PERF_BASELINE" ]; then
  BASELINE_MS=$(node -e "
    const b = JSON.parse(require('fs').readFileSync('$PERF_BASELINE','utf8'));
    const key = '$ID';
    console.log(b[key] ?? b['*'] ?? 0);
  " 2>/dev/null || echo 0)
  if [ "$BASELINE_MS" -gt 0 ]; then
    RATIO=$(( DURATION_MS * 100 / BASELINE_MS ))
    if [ "$RATIO" -ge 200 ]; then
      echo "[perf] 🔴 ${ID} 耗时 ${DURATION_MS}ms = 基线 ${BASELINE_MS}ms 的 ${RATIO}%（超一倍）—— architect 应关注" >&2
    elif [ "$RATIO" -ge 150 ]; then
      echo "[perf] 🟡 ${ID} 耗时 ${DURATION_MS}ms = 基线 ${BASELINE_MS}ms 的 ${RATIO}%（超五成）" >&2
    elif [ "$RATIO" -le 50 ]; then
      echo "[perf] ✅ ${ID} 耗时 ${DURATION_MS}ms（基线 ${BASELINE_MS}ms 的 ${RATIO}%——显著改善，考虑更新基线）" >&2
    fi
  fi
fi
# 自动记录基线（首次运行写入；已存在则不覆盖——避免慢机器逐次抬高基线）
mkdir -p "$PERF_DIR"
if [ "$DURATION_MS" -gt 0 ] && [ ! -f "$PERF_BASELINE" ]; then
  printf '{ "%s": %s }%s' "$ID" "$DURATION_MS" '' > "$PERF_BASELINE" 2>/dev/null
  echo "[perf] 基线已记录：${ID} = ${DURATION_MS}ms（后续运行将与此比对）" >&2
fi

# ---- usage 账本（P0 最小版，2026-12-04）----
# 只记本次运行**亲眼看到**的事实：耗时、退出码、用例计数、绑定的提交。
# token / 成本留空槽位——那需要宿主在每轮结束时提供，harness 现在拿不到；
# 编一个数比留空更糟，因为它会让"省了 49% 成本"这类结论失去分母。
#
# HARNESS_PROFILE 是消融实验的分组标签（A 组/B 组各跑一遍同一工单），
# 不设则记 default。它的唯一用途是让 ledger-report --compare 能把两组分开算。
LEDGER_DIR="${HARNESS_LEDGER_DIR:-.ai/ledger}"
node -e '
  const fs = require("fs"), path = require("path");
  if (process.env.HARNESS_LEDGER === "off") process.exit(0);
  const [dir, task, id, dur, exp, code, tests, commit, profile, model] = process.argv.slice(1);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "usage.jsonl"), JSON.stringify({
      ts: new Date().toISOString(),
      kind: "verify",
      task: task || null,
      id,
      duration_ms: Number(dur) || 0,
      expected_ms: exp ? Number(exp) : null,
      exit_code: Number(code),
      tests_total: Number(tests) > 0 ? Number(tests) : null,
      profile: profile || "default",
      commit: commit && commit !== "unknown" ? commit : null,
      model: model || null,
    }) + "\n");
  } catch (e) {
    // 观测 fail-open：账本写不进去，不能反过来把一次真跑的证据判坏。
    console.error("[usage] 记录失败（不影响证据）：" + e.message);
  }
' "$LEDGER_DIR" "$TASK" "$ID" "$DURATION_MS" "$EXPECTED_MS" "$CODE" "$TESTS_TOTAL" "$HEAD_COMMIT" "${HARNESS_PROFILE:-}" "${HARNESS_MODEL:-}"

if [ "$CODE" -eq 0 ]; then
  echo "[verify] PASS  ${LOG}"
else
  echo "[verify] FAIL(exit=${CODE})  ${LOG}" >&2
  echo "[verify] 提示：若本命令接了管道（| tail 等），外层请 set -o pipefail，否则这个红会被管道尾吃掉" >&2
fi
exit "$CODE"
