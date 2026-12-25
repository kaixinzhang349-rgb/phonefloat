/**
 * broker-rate-guard.mjs — Broker/Relay HTTP 固定窗口限速与失败计数（AP-6a F06，零依赖纯模块）
 *
 * 契约：
 *   createRateGuard({ windowMs, maxRequests, maxFails, maxKeys, now }) ->
 *     { check(key, isFailure = false) -> { allowed, retryAfterSec, remaining } }
 * 语义（明确固定，写入单测）：
 *  - 每个 key 一个固定窗口桶 { windowStart, requests, fails }，窗口过期懒重置；
 *  - 每次 check 调用 requests += 1，若 isFailure=true 则 fails += 1；
 *  - allowed 当且仅当 requests <= maxRequests 且 fails <= maxFails（被拒调用同样计数，攻击者重试不会重置或稀释窗口）；
 *  - retryAfterSec 为非负整数秒（未限速为 0，限速时为窗口剩余秒数向上取整）；
 *  - remaining 为距较近上限的剩余次数（非负整数）；
 *  - maxKeys 上限：满时先清理已过期桶，若仍满则对新 key 保守拒绝（allowed:false，不新建桶，防伪造 IP 撑爆内存）。
 *  - peek(key)：只读预检「是否还有余量接纳下 1 次请求」，条件为 b.requests < maxRequests 且 b.fails < maxFails，
 *    返回与 check 同形状的 { allowed, retryAfterSec, remaining }，绝不修改桶计数。
 *    配合用法：进入业务前 peek 预检（已满时直接 429，不执行业务）；业务结果出来后用 check(key, isFailure)
 *    单次记账（此时第 maxRequests 次请求 / 第 maxFails 次失败仍放行，记完后余量为 0，下一次请求被 peek 预检拦截）。
 */

export function createRateGuard({
  windowMs = 60_000,
  maxRequests = 20,
  maxFails = 10,
  maxKeys = 10_000,
  now = () => Date.now(),
} = {}) {
  const win = Math.max(100, Math.round(Number(windowMs) || 60_000));
  const maxR = Math.max(1, Math.round(Number(maxRequests) || 20));
  const maxF = Math.max(1, Math.round(Number(maxFails) || 10));
  const maxK = Math.max(1, Math.round(Number(maxKeys) || 10_000));
  const buckets = new Map(); // key -> { windowStart, requests, fails }

  function pruneExpired(nowMs) {
    for (const [k, b] of buckets.entries()) {
      if (nowMs - b.windowStart >= win) buckets.delete(k);
    }
  }

  function check(key, isFailure = false) {
    const nowMs = now();
    const k = String(key == null ? '' : key);

    let b = buckets.get(k);
    if (b && nowMs - b.windowStart >= win) {
      buckets.delete(k);
      b = null;
    }

    if (!b) {
      if (buckets.size >= maxK) pruneExpired(nowMs);
      if (buckets.size >= maxK) {
        // 满桶保守拒绝新 key：取现有桶中最近的窗口重置时间作为 Retry-After（至少 1 秒）
        let minResetDelta = win;
        for (const item of buckets.values()) {
          const d = (item.windowStart + win) - nowMs;
          if (d < minResetDelta) minResetDelta = d;
        }
        const retryAfterSec = Math.max(1, Math.ceil(Math.max(0, minResetDelta) / 1000));
        return { allowed: false, retryAfterSec, remaining: 0 };
      }
      b = { windowStart: nowMs, requests: 0, fails: 0 };
      buckets.set(k, b);
    }

    b.requests += 1;
    if (isFailure) b.fails += 1;

    const allowed = b.requests <= maxR && b.fails <= maxF;
    const rawSec = allowed ? 0 : Math.ceil(Math.max(0, (b.windowStart + win) - nowMs) / 1000);
    const retryAfterSec = Number.isInteger(rawSec) ? Math.max(0, rawSec) : 0;
    const remaining = Math.max(0, Math.min(maxR - b.requests, maxF - b.fails));
    return { allowed, retryAfterSec, remaining };
  }

  function peek(key) {
    const nowMs = now();
    const k = String(key == null ? '' : key);
    const b = buckets.get(k);
    if (b && nowMs - b.windowStart >= win) {
      // 只读语义：不在 peek 内做删除副作用，直接按未命中处理
      return { allowed: true, retryAfterSec: 0, remaining: Math.max(0, Math.min(maxR, maxF)) };
    }
    if (b) {
      const allowed = b.requests < maxR && b.fails < maxF;
      const rawSec = allowed ? 0 : Math.ceil(Math.max(0, (b.windowStart + win) - nowMs) / 1000);
      return {
        allowed,
        retryAfterSec: Number.isInteger(rawSec) ? Math.max(0, rawSec) : 0,
        remaining: Math.max(0, Math.min(maxR - b.requests, maxF - b.fails)),
      };
    }
    if (buckets.size >= maxK) {
      let minResetDelta = win;
      for (const item of buckets.values()) {
        const d = (item.windowStart + win) - nowMs;
        if (d < minResetDelta) minResetDelta = d;
      }
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil(Math.max(0, minResetDelta) / 1000)), remaining: 0 };
    }
    return { allowed: true, retryAfterSec: 0, remaining: Math.max(0, Math.min(maxR, maxF)) };
  }

  return { check, peek };
}
