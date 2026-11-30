#!/usr/bin/env bash
#
# quarkus-h2-smoke.sh —— 跑 Quarkus 测试前把 H2 备好，跑完只关自己起的那个。
#
# 由来（方案 R3 的 L0 冒烟落地）：
#   TDasset 的 @QuarkusTest 在启动阶段走 flyway，连的是 localhost:6039 的 H2 **服务端**
#   （不是内存库）。环境没起时失败长这样：
#       FlywaySqlUnableToConnectToDbException: Connection refused: localhost:6039
#   这跟代码无关，但红灯看起来完全一样。于是每个任务要么先人工起库，要么把这条红
#   当成"自己改坏了"去查——两种都贵。本脚本把这件事变成命令的一部分。
#
# 四条设计约束：
#   1. 只关自己起的。端口上本来有服务就复用，退出时不动它——否则会杀掉同事/CI 的库。
#   2. 零用例按失败处理。pom 里 skip.tests 默认为 true 时，mvn 会 BUILD SUCCESS 但
#      一个用例都不跑；@Tag 被 surefire 排除也是同样的假绿。这里显式把它变成红灯。
#   3. H2 的 jar 从构建产物里找，找不到才退到 ~/.m2——产物才是应用实际依赖的那份。
#   4. 只有选中 @QuarkusTest 才起库。本脚本同时被 testOne 用，L1 常挑到纯 Mockito 单测，
#      为它们拉一个数据库既慢又让人困惑。判断不出时按"需要"处理，宁可多起不可假绿。
#
# 用法（在 harness-starter 目录下执行）：
#   bash scripts/quarkus-h2-smoke.sh --repo ../TDasset --module tda-server --test FooConfigTest
#   bash scripts/quarkus-h2-smoke.sh --repo ../TDasset --module tda-server --test A,B,C
#   bash scripts/quarkus-h2-smoke.sh --repo ../TDasset --module tda-server     # 不给 --test 即跑全量
#
# 退出码：0 通过 / 1 测试失败或零用例 / 64 用法错 / 69 环境依赖缺失（H2 起不来）
set -uo pipefail

usage() {
  sed -n '3,29p' "$0" | sed 's/^# \{0,1\}//'
}

REPO="."
MODULE=""
TESTS=""
H2_PORT="6039"
H2_JAR=""
MVN="mvn"
WAIT_TICKS=60 # × 0.5s = 30s

while [ $# -gt 0 ]; do
  case "$1" in
    --repo)    REPO="${2:-}"; shift 2 ;;
    --module)  MODULE="${2:-}"; shift 2 ;;
    --test)    TESTS="${2:-}"; shift 2 ;;
    --h2-port) H2_PORT="${2:-}"; shift 2 ;;
    --h2-jar)  H2_JAR="${2:-}"; shift 2 ;;
    --mvn)     MVN="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[smoke] 未知参数：$1（看 --help）" >&2; exit 64 ;;
  esac
done

if [ -z "$MODULE" ]; then
  echo "[smoke] 缺 --module" >&2; usage >&2; exit 64
fi
if [ ! -d "$REPO" ]; then
  echo "[smoke] --repo 指向的目录不存在：$REPO" >&2; exit 64
fi
if ! command -v "$MVN" >/dev/null 2>&1; then
  echo "[smoke] 找不到 ${MVN}，请确认 maven 在 PATH 上（或用 --mvn 指定）" >&2; exit 69
fi

port_busy() { lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }

H2_PID=""
cleanup() {
  if [ -n "$H2_PID" ]; then
    kill "$H2_PID" 2>/dev/null || true
    # 最多等 5 秒收尸，不等太久——H2 收到 TERM 会自己刷盘退出
    for _ in $(seq 1 10); do
      kill -0 "$H2_PID" 2>/dev/null || break
      sleep 0.5
    done
    kill -9 "$H2_PID" 2>/dev/null || true
    echo "[smoke] 已关闭本脚本启动的 H2（PID ${H2_PID}）"
  fi
}
trap cleanup EXIT INT TERM

# ---------- 1. 备 H2 ----------
# 只有真要跑 @QuarkusTest 才起库：这个脚本同时被 testOne 用，而 L1 常选中纯 Mockito 单测
# （tda-server 里这类不算少），为它们拉一个数据库既慢又让人困惑。
# 判断用的类文件找不到时一律按"需要"处理——宁可多起一次，也不要因为找不到文件就假绿。
needs_h2() {
  local found=0
  local n f
  local IFS=','
  for n in $TESTS; do
    f=$(find "$REPO/$MODULE/src/test/java" -name "${n}.java" -print -quit 2>/dev/null)
    [ -z "$f" ] && continue
    found=1
    if grep -qE '@QuarkusTest\b|@QuarkusIntegrationTest\b' "$f"; then
      return 0
    fi
  done
  [ "$found" -eq 0 ] && return 0
  return 1
}

if port_busy "$H2_PORT"; then
  echo "[smoke] $H2_PORT 已有服务在跑，复用（退出时不会关它）"
elif ! needs_h2; then
  echo "[smoke] 选中的类都不是 @QuarkusTest，跳过 H2"
else
  if [ -z "$H2_JAR" ]; then
    H2_JAR=$(ls -1 "$REPO/$MODULE/target/quarkus-app/lib/main/"com.h2database.h2-[0-9]*.jar 2>/dev/null | head -1)
  fi
  if [ -z "$H2_JAR" ]; then
    H2_JAR=$(ls -1 "$HOME/.m2/repository/com/h2database/h2/"*/h2-[0-9]*.jar 2>/dev/null | sort -V | tail -1)
  fi
  if [ -z "$H2_JAR" ]; then
    echo "[smoke] 找不到 H2 的 jar。" >&2
    echo "        构建产物里没有：$REPO/$MODULE/target/quarkus-app/lib/main/com.h2database.h2-*.jar" >&2
    echo "        先跑一次 backend-build（或 mvn package），或用 --h2-jar 指定。" >&2
    exit 69
  fi

  mkdir -p "$REPO/logs"
  H2_LOG="$REPO/logs/h2-smoke.log"
  echo "[smoke] 启动 H2（tcp:${H2_PORT}，jar: $(basename "$H2_JAR")，日志: ${H2_LOG}）"
  java -cp "$H2_JAR" org.h2.tools.Server \
    -tcp -tcpAllowOthers -tcpPort "$H2_PORT" -ifNotExists \
    >"$H2_LOG" 2>&1 &
  H2_PID=$!

  ready=0
  for _ in $(seq 1 "$WAIT_TICKS"); do
    if port_busy "$H2_PORT"; then ready=1; break; fi
    kill -0 "$H2_PID" 2>/dev/null || break # 进程自己退了，别再等
    sleep 0.5
  done
  if [ "$ready" -ne 1 ]; then
    echo "[smoke] H2 没能在 $((WAIT_TICKS / 2))s 内监听 ${H2_PORT}，日志末尾：" >&2
    tail -5 "$H2_LOG" >&2 2>/dev/null
    exit 69
  fi
fi

# ---------- 2. 跑测试 ----------
cd "$REPO" || exit 69
MVN_ARGS=(-pl "$MODULE" -am test -DskipTests=false -Dskip.tests=false)
if [ -n "$TESTS" ]; then
  MVN_ARGS+=(-Dtest="$TESTS" -Dsurefire.failIfNoSpecifiedTests=false)
fi
echo "[smoke] $MVN ${MVN_ARGS[*]}"

# 只统计 per-class 行（含 "-- in "）：surefire 每个类打一条，模块末尾还有一条汇总，
# 两条都算会把 1 个用例数成 2。
count_ran() {
  grep -- "-- in " "$1" 2>/dev/null | grep -oE "Tests run: [0-9]+" | grep -oE "[0-9]+$" | awk '{s+=$1} END {print s+0}'
}

# 并发构建的假红：另一个进程在同一个 target/ 上写 jar 时，编译会以
#   Failed to close ... PathTreeClassPathElement[...jar]  /  Fatal error compiling 崩掉，
# 与代码无关，重跑即绿。只对这一种签名重试一次，且只在一个用例都没跑到时——
# 真有编译错误时重试只会浪费时间，不该吞掉。
CONCURRENT_SIG='Failed to close .*PathTreeClassPathElement|Fatal error compiling'
attempt=1
while :; do
  LOG=$(mktemp -t quarkus-smoke.XXXXXX)
  "$MVN" "${MVN_ARGS[@]}" 2>&1 | tee "$LOG"
  rc=${PIPESTATUS[0]}
  ran=$(count_ran "$LOG")
  if [ "$rc" -ne 0 ] && [ "$ran" -eq 0 ] && [ "$attempt" -eq 1 ] && grep -qE "$CONCURRENT_SIG" "$LOG"; then
    rm -f "$LOG"
    echo "[smoke] 构建产物被并发写入（另一个进程在同一个 target/ 上构建），重试一次" >&2
    attempt=2
    sleep 2
    continue
  fi
  break
done

# ---------- 3. 零用例 = 假绿，按失败处理 ----------
if [ "${ran:-0}" -eq 0 ]; then
  echo "[smoke] 没有任何用例被执行 —— 这不是通过。" >&2
  echo "        常见原因：pom 里 skip.tests 为 true（需 -Dskip.tests=false，本脚本已带）；" >&2
  echo "        类被 @Tag(integration|bench) 排除；-Dtest 拼错。" >&2
  if [ "$rc" -eq 0 ]; then rc=1; fi
else
  echo "[smoke] 实际执行用例数：$ran"
fi

rm -f "$LOG"
exit "$rc"
