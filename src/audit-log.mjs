/**
 * audit-log.mjs — audit.jsonl 异步追加日志（5MB x 最多 4 个文件轮转、写失败退避、敏感信息脱敏）
 * 不阻塞 Node 主线程（全异步 fs.promises），绝不写入 token / ticket / 密码等凭据。
 */
import fs from 'node:fs';
import path from 'node:path';

export function redactSensitive(text) {
  let s = String(text == null ? '' : text);
  // URL userinfo 账号密码
  s = s.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1<redacted>@');
  // query 中常见凭据参数（含 deviceNonce）
  s = s.replace(/([?&](?:token|apiToken|ticket|secret|password|pairCode|deviceNonce)=)[^&\s]+/gi, '$1<redacted>');
  // 独立出现的 PhoneFloat 凭据前缀串
  s = s.replace(/\bpfd_[0-9a-f]{12,}\b/gi, 'pfd_<redacted>');
  s = s.replace(/\bpf_[0-9a-f]{12,}\b/gi, 'pf_<redacted>');
  s = s.replace(/\brt_[0-9a-f]{12,}\b/gi, 'rt_<redacted>');
  return s.slice(0, 500);
}

export function createAuditLogger({ filePath, maxBytes = 5 * 1024 * 1024, maxFiles = 4, backoffMs = 30000 } = {}) {
  if (!filePath) throw new Error('audit-log 需要 filePath');
  const dataDir = path.dirname(filePath);
  let currentBytes = 0;
  try { currentBytes = fs.existsSync(filePath) ? fs.statSync(filePath).size : 0; } catch { currentBytes = 0; }

  let queue = Promise.resolve();
  let backoffUntil = 0;

  async function rotateIfNeeded(extraBytes) {
    if (currentBytes > 0 && currentBytes + extraBytes > maxBytes) {
      // 最多保留 maxFiles 个文件（含当前 audit.jsonl）
      for (let i = maxFiles - 1; i >= 1; i--) {
        const from = i === 1 ? filePath : `${filePath}.${i - 1}`;
        const to = `${filePath}.${i}`;
        if (i === maxFiles - 1) {
          try { await fs.promises.unlink(to); } catch { /* ignore */ }
        }
        try {
          await fs.promises.access(from);
          await fs.promises.rename(from, to);
        } catch { /* 文件不存在时跳过 */ }
      }
      currentBytes = 0;
    }
  }

  function log(kind, detail = '', extra = {}) {
    const rec = {
      ts: new Date().toISOString(),
      kind: redactSensitive(String(kind || '')).slice(0, 80),
      detail: redactSensitive(detail),
    };
    for (const k of Object.keys(extra || {})) {
      if (!/token|secret|hash|key|ticket|password|paircode|nonce/i.test(k)) {
        rec[k] = typeof extra[k] === 'string' ? redactSensitive(extra[k]) : extra[k];
      }
    }
    const line = JSON.stringify(rec) + '\n';
    const bytes = Buffer.byteLength(line, 'utf8');

    const task = queue.then(async () => {
      if (Date.now() < backoffUntil) return false;
      try {
        await fs.promises.mkdir(dataDir, { recursive: true });
        await rotateIfNeeded(bytes);
        await fs.promises.appendFile(filePath, line, 'utf8');
        currentBytes += bytes;
        return true;
      } catch (e) {
        // 磁盘满/权限异常：退避 30s，避免每条消息反复重试卡事件循环
        backoffUntil = Date.now() + backoffMs;
        return false;
      }
    });

    queue = task.then(() => undefined, () => undefined);
    return task;
  }

  return {
    log,
    flush: () => queue,
    redact: redactSensitive,
    get path() { return filePath; },
  };
}
