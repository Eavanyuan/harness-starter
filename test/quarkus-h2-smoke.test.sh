#!/usr/bin/env bash
#
# quarkus-h2-smoke.sh 的自测。
#
# 用假 mvn 喂受控输出，把四条判定单独钉住，不碰真实仓库：
#   1. 非 @QuarkusTest 不起库（为纯单测拉数据库既慢又让人困惑）
#   2. 端口已被占用时复用，且退出时不去关别人的库
#   3. 零用例 = 失败（skip.tests 默认 true 与 @Tag 排除都会造成这种假绿）
#   4. 并发构建的假红只重试一次，且只在零用例时重试
#
# 真跑一次 Quarkus 测试要 15–20 秒并依赖 H2 产物，不适合放在门禁里；
# 那部分由 projects[].smoke 在真实仓上按需执行。
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
HERE="$(pwd)"
SCRIPT="$HERE/scripts/quarkus-h2-smoke.sh"

pass=0
fail=0
check() {
  if [ "$2" = "$3" ]; then
    printf "  \033[32m✓\033[0m %s\n" "$1"; pass=$((pass + 1))
  else
    printf "  \033[31m✗\033[0m %s  (期望 %s，实际 %s)\n" "$1" "$2" "$3"; fail=$((fail + 1))
  fi
}
has() { if echo "$2" | grep -q "$3"; then echo yes; else echo no; fi; }

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"; [ -n "${LISTEN_PID:-}" ] && kill "$LISTEN_PID" 2>/dev/null' EXIT

REPO="$TMP/repo"
mkdir -p "$REPO/mod/src/test/java/demo" "$TMP/bin" "$TMP/scn"
printf 'class PlainTest { @Test void a(){} }\n' >"$REPO/mod/src/test/java/demo/PlainTest.java"
printf '@QuarkusTest\nclass QuarkusTestDemo { @Test void b(){} }\n' >"$REPO/mod/src/test/java/demo/QuarkusTestDemo.java"

# 假 mvn：行为由 $TMP/scn/mode 决定，调用次数记在 $TMP/scn/count
cat >"$TMP/bin/mvn" <<'FAKE'
#!/usr/bin/env bash
n=$(cat "$SCN/count" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" >"$SCN/count"
case "$(cat "$SCN/mode")" in
  ok)  echo "[INFO] Tests run: 2, Failures: 0, Errors: 0, Skipped: 0, Time elapsed: 0.1 s -- in demo.FooTest"
       echo "[INFO] Tests run: 2, Failures: 0, Errors: 0, Skipped: 0"; echo "BUILD SUCCESS"; exit 0 ;;
  zero) echo "[INFO] BUILD SUCCESS"; exit 0 ;;
  fail) echo "[INFO] Tests run: 1, Failures: 1, Errors: 0, Skipped: 0, Time elapsed: 0.1 s -- in demo.FooTest"
        echo "BUILD FAILURE"; exit 1 ;;
  concurrent) if [ "$n" -eq 1 ]; then
         echo "[ERROR] Failed to close io.quarkus.bootstrap.classloading.PathTreeClassPathElement[foo.jar]"
         echo "[ERROR] Fatal error compiling"; exit 1
       else
         echo "[INFO] Tests run: 1, Failures: 0, Errors: 0, Skipped: 0, Time elapsed: 0.1 s -- in demo.FooTest"
         echo "BUILD SUCCESS"; exit 0
       fi ;;
esac
FAKE
chmod +x "$TMP/bin/mvn"
export SCN="$TMP/scn"

run() { # $1=mode  其余传给脚本
  local mode="$1"; shift
  echo "$mode" >"$TMP/scn/mode"
  echo 0 >"$TMP/scn/count"
  bash "$SCRIPT" "$@" 2>&1
}

PORT=$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()')

echo "== 1. 非 @QuarkusTest：不起库 =="
OUT="$(run ok --repo "$REPO" --module mod --test PlainTest --mvn "$TMP/bin/mvn" --h2-port 65001)"
rc=$?
check "跳过 H2" "yes" "$(has x "$OUT" '跳过 H2')"
check "rc = 0" "0" "$rc"
check "用例数被正确统计（不重复计汇总行）" "yes" "$(has x "$OUT" '实际执行用例数：2')"

echo "== 2. 端口已被占用：复用且不关别人的 =="
python3 -c "import socket,time
s=socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(('127.0.0.1', $PORT)); s.listen(1); time.sleep(30)" &
LISTEN_PID=$!
for _ in $(seq 1 20); do lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1 && break; sleep 0.1; done
OUT="$(run ok --repo "$REPO" --module mod --test QuarkusTestDemo --mvn "$TMP/bin/mvn" --h2-port "$PORT")"
rc=$?
check "复用在跑的服务" "yes" "$(has x "$OUT" '复用')"
check "退出时不关别人的" "no" "$(has x "$OUT" '已关闭本脚本启动的 H2')"
check "复用路径 rc = 0" "0" "$rc"

echo "== 3. 零用例 = 失败（不是通过）=="
OUT="$(run zero --repo "$REPO" --module mod --test PlainTest --mvn "$TMP/bin/mvn" --h2-port 65001)"
rc=$?
check "明写这不是通过" "yes" "$(has x "$OUT" '这不是通过')"
check "退出码 1" "1" "$rc"

echo "== 4. 并发构建假红：重试一次后通过 =="
OUT="$(run concurrent --repo "$REPO" --module mod --test PlainTest --mvn "$TMP/bin/mvn" --h2-port 65001)"
rc=$?
check "识别为并发写入并重试" "yes" "$(has x "$OUT" '重试一次')"
check "重试后 BUILD SUCCESS" "yes" "$(has x "$OUT" 'BUILD SUCCESS')"
check "重试次数确实是 2" "2" "$(cat "$TMP/scn/count")"
check "最终 rc = 0" "0" "$rc"

echo "== 5. 真实失败：不重试，原样失败 =="
echo fail >"$TMP/scn/mode"; echo 0 >"$TMP/scn/count"
OUT="$(bash "$SCRIPT" --repo "$REPO" --module mod --test PlainTest --mvn "$TMP/bin/mvn" --h2-port 65001 2>&1)"
rc=$?
check "退出码 1" "1" "$rc"
check "不触发重试" "no" "$(has x "$OUT" '重试一次')"
check "mvn 只被调用 1 次" "1" "$(cat "$TMP/scn/count")"

echo "== 6. 参数校验 =="
bash "$SCRIPT" --repo "$REPO" --module mod --bogus >/dev/null 2>&1
check "未知参数退 64" "64" "$?"
bash "$SCRIPT" --repo "$TMP/does-not-exist" --module mod >/dev/null 2>&1
check "仓库不存在退 64" "64" "$?"
bash "$SCRIPT" --repo "$REPO" >/dev/null 2>&1
check "缺 --module 退 64" "64" "$?"

echo
if [ "$fail" -eq 0 ]; then
  printf "\033[32m结果：%d 通过，0 失败\033[0m\n" "$pass"
  exit 0
else
  printf "\033[31m结果：%d 通过，%d 失败\033[0m\n" "$pass" "$fail"
  exit 1
fi
