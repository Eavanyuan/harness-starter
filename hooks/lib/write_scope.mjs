/**
 * 放行条（write-allowlist.txt）的语义：解析、过期判定、覆盖关系。
 *
 * 为什么单独成模块：`hooks/guard_write.mjs`（PreToolUse 拦一次写入）与
 * `scripts/check-allowlist.mjs`（判一条分支改过哪些受保护路径）是同一件事的两侧。
 * 两边各写一份"放行条什么算有效"，后果不是重复而是漂移：hook 放行而 CI 判红，
 * 且两边各自看都说得通——这是最难查的一类问题。
 *
 * glob 不在这里：本仓已有唯一 glob 引擎 `hooks/lib/glob.mjs`（曾有四份实现互相漂移），
 * 这里只 import，不再复制第二份。要判"路径命中哪条规则"，用 glob.mjs 的 `firstHit`。
 */
import { globToRe } from './glob.mjs';

/** `YYYY-MM-DD` 形状。只是第一道，见 isIsoDate。 */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 日期既要是 `YYYY-MM-DD` 的形状，也要是真实存在的一天。
 *
 * 只判形状不够：`2026-02-31` 能过正则，而放行条是用字符串比较判过期的——
 * 它比任何真实日期都"大"，于是成了一张永久通行证。`2026/12/11` 那种手滑
 * （`/` 是 0x2F，大于 `-` 的 0x2D）是同一个洞的另一种形状。
 */
export function isIsoDate(s) {
  if (typeof s !== 'string' || !ISO_DATE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * 只解析，不判过期。
 *
 * 格式：`<路径 glob> | <为什么必须改> | <到期日 YYYY-MM-DD> [| <授权日>]`
 * 空行与 `#` 开头的行跳过。
 *
 * 返回 `[{glob, why, until, authorized, line, raw, valid, reason}]`
 * `valid=false` 的条目**不参与**覆盖判定（fail-closed，与过期同向），
 * 但 `reason` 要说清哪里错——这个文件有两个读者，报错文案只该有一份。
 */
export function parseAllowlist(text) {
  return String(text || '')
    .split('\n')
    .map((raw, i) => ({ raw: raw.trim(), line: i + 1 }))
    .filter((x) => x.raw && !x.raw.startsWith('#'))
    .map((x) => {
      const parts = x.raw.split('|').map((s) => s.trim());
      const [glob = '', why = '', until = '', authorized = ''] = parts;
      let reason = null;
      if (parts.length < 3 || !glob || !until) {
        reason = '字段不足（需 <glob> | <为什么必须改> | <YYYY-MM-DD>）';
      } else if (!isIsoDate(until)) {
        reason = `到期日不是合法的 YYYY-MM-DD：${until || '(空)'}`;
      }
      return { glob, why, until, authorized, line: x.line, raw: x.raw, valid: reason === null, reason };
    });
}

/**
 * 哪一条有效放行条覆盖 `rel`？没有则 null。
 *
 * `today` 由调用方传（`new Date().toISOString().slice(0, 10)`，UTC），
 * 不在这里读时钟——否则测不了过期边界。
 */
export function coveringEntry(rel, entries, today) {
  for (const e of entries || []) {
    if (!e.valid || e.until < today) continue;
    let re;
    try {
      re = globToRe(e.glob);
    } catch {
      continue; // 畸形 glob 按"不命中"处理：一条坏条目不该让整道门禁崩掉
    }
    if (re.test(rel)) return e;
  }
  return null;
}
