/**
 * 已知环境问题：归一化、匹配、从证据里取指纹。
 *
 * 这里只有一个实现，两处消费：
 *   - scripts/known-issues.mjs —— 人用的登记/查询 CLI
 *   - hooks/lib/verify.mjs     —— 判定时把"已知"与"新失败"分开
 *
 * 为什么必须先抽出来：两处各写一份归一化，迟早会出现"CLI 说命中、门禁说不命中"，
 * 而两边各自看都说得通——那正是最难查的一类分歧。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 登记处的相对位置（挂在 harness 仓，不进产品仓）。 */
export const KNOWN_ENV_PATH = '.ai/known-env-issues.json';

/**
 * 测试名统一成"不带包名、不带扩展名"的形态：TDAConfigTest / a.b.TDAConfigTest.java 归一。
 * 顺序不能反：先按 `\.\w+$` 剥扩展名会把 `com.taosdata.TransactionTest` 剥成 `com.taosdata`。
 */
export function normTest(s) {
  return String(s || '')
    .trim()
    .replace(/\.(java|class|ts|tsx|js|jsx|vue)$/i, '')
    .split(/[./]/)
    .pop()
    .toLowerCase();
}

/** 错误签名：去掉行号与时间戳这类每次都变的部分，否则同一种失败永远匹配不上。 */
export function normSig(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}[t\s][\d:.]+/g, ' ')
    .replace(/:\d+(:\d+)?/g, ':N')
    .replace(/\b0x[0-9a-f]+\b/g, '0xADDR')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

/**
 * 从证据日志正文取一行"最像失败原因"的内容。
 *
 * 2026-12-01 修的两个错（实测于 TDasset 的 V1b.log，11774 个用例的全量日志）：
 *   1. **会取到 [INFO] 行**。Maven 把用例显示名打进 `[INFO] Running X bug-vts-01 抛
 *      CommentException 而非 NPE`，名字里带 "Exception" 就被当成失败签名——抽出来的
 *      是"用例标题"，每次改名就换一个签名，登记处永远匹配不上。
 *   2. **优先级里 CompileError 与 AssertionError 同级**，于是"第一个含 Error 的行"胜过
 *      "真正失败的那一行"。现在把断言形状（`expected: X but was: Y`）排在 `[ERROR]` 之前：
 *      它是失败的最小充分描述，且跨语言（JUnit/AssertJ/pytest）都长这样。
 * 签名只用于"同一条已知问题"的比对，取错不等于红变绿——但会让每次红都判成新问题，
 * 于是登记处形同虚设。所以这里宁可返回 null（不匹配，保持红），也不返回一行标题。
 */
export function sigFromText(text) {
  const lines = String(text || '').split('\n');
  // 噪声行：日志级别信息、以 # 开头的证据头。用例标题与进度都在这里。
  const noise = /^\s*\[(INFO|DEBUG|TRACE)\]/i;
  const summary = /^\s*\[ERROR\]\s*(Failures|Errors|Tests run|BUILD)\b/i;
  const body = lines.filter((l) => l.trim() && !l.startsWith('#') && !noise.test(l) && !summary.test(l));
  const prio = [
    /Caused by:/i,                        // 根因，最稳定
    /expected: .+ but was: |AssertionError/i, // 断言失败：最小充分描述
    /^\s*\[ERROR\]/i,                     // Maven/Gradle 的失败清单行
    /\b\w*(Exception|Error)\b/,           // 兜底：异常行
    /FAILED|✗/i,
  ];
  for (const re of prio) {
    const hit = body.find((l) => re.test(l));
    if (hit) return normSig(hit);
  }
  return null;
}

/**
 * 从证据日志头里的 `# cmd:` 提测试名。
 *
 * 只认显式声明（`-Dtest=X` / `--test X`）——这是"这次到底在验哪个类"的唯一硬事实。
 * 从失败行里猜测试名（`FooTest > bar FAILED`）也能做，但猜错的代价是把真失败降级成
 * 已知问题，而那种降级不会有人回头复核。**取不到就不匹配**，保持红。
 */
export function testNameFromCmd(head) {
  const m = String(head || '').match(/^#\s*cmd:(.*)$/m);
  if (!m) return null;
  const cmd = m[1];
  const pats = [/-Dtest[= ]\s*'?"?([A-Za-z0-9_.$*+-]+)/, /--test[= ]\s*'?"?([A-Za-z0-9_.$*+-]+)/];
  for (const re of pats) {
    const hit = cmd.match(re);
    if (hit) {
      const first = hit[1].split(/[,+]/)[0].replace(/[#$].*$/, '').trim();
      if (first) return first;
    }
  }
  return null;
}

/**
 * 读登记处。文件不存在 → null（没登记过，就是没有已知问题，不是错误）。
 * 文件存在但坏了 → 抛错，由调用方决定怎么报：静默当空表会让人以为"没有已知问题"。
 */
export function loadKnownEnv(root) {
  const p = join(root, KNOWN_ENV_PATH);
  if (!existsSync(p)) return null;
  const data = JSON.parse(readFileSync(p, 'utf8'));
  if (!Array.isArray(data.issues)) throw new Error(`${KNOWN_ENV_PATH} 缺少 issues 数组`);
  return data;
}

/**
 * 命中条件：测试名相同 **且**（条目没有签名，或签名与本次失败签名互相包含）。
 * 只看测试名会把"同一个用例的新失败"当成已知——那是把登记处变成免责声明。
 */
export function findKnownMatch(issues, test, sig) {
  const t = normTest(test);
  if (!t) return { kind: 'none' };
  const same = (issues || []).filter((i) => normTest(i.test) === t && i.status !== 'fixed');
  if (!same.length) return { kind: 'none' };
  const withSig = same.filter((i) => i.error_sig);
  if (!withSig.length) return { kind: 'needs_fingerprint', candidates: same };
  if (!sig) return { kind: 'ambiguous', candidates: withSig };
  const s = normSig(sig);
  const hit = withSig.find((i) => s.includes(normSig(i.error_sig)) || normSig(i.error_sig).includes(s));
  if (hit) return { kind: 'known', issue: hit };
  return { kind: 'sig_mismatch', candidates: withSig };
}
