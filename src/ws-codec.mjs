/**
 * ws-codec.mjs — 零依赖 RFC6455 帧编码与服务端入向加固解析器
 * 安全约束（D-03 / S-10）：
 *  - 单帧与重组消息默认 64KB 上限，读完帧头发现超限立即 close 1009（不等 payload 到达）；
 *  - 客户端帧必须 mask，RSV 必须为 0，控制帧必须 FIN=1 且长度 <= 125，关闭帧长度不可为 1；
 *  - 支持分片重组，分片间允许控制帧；偏移游标消费缓冲区避免每帧全量 concat；
 *  - Node net.Socket 慢消费者按 socket.writableLength（排队字节）> 1MB 断开；
 *  - 任何合法帧（含 ping/pong）更新 lastSeen；关闭回调幂等只触发一次。
 */

export const MAX_MESSAGE_BYTES_DEFAULT = 64 * 1024;
const MAX_WRITE_QUEUE_BYTES = 1024 * 1024;
const VALID_OPCODES = new Set([0x0, 0x1, 0x8, 0x9, 0xa]);

export function encodeFrame(opcode, payload = '', fin = true) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload || ''), 'utf8');
  const first = (fin ? 0x80 : 0) | (opcode & 0x0f);
  let header;
  if (body.length < 126) {
    header = Buffer.from([first, body.length]);
  } else if (body.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = first;
    header[1] = 126;
    header.writeUInt16BE(body.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = first;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(body.length), 2);
  }
  return Buffer.concat([header, body]);
}

export function makeClient(socket, kind, options = {}) {
  const maxMessageBytes = Math.max(1024, Number(options.maxMessageBytes) || MAX_MESSAGE_BYTES_DEFAULT);
  const maxFrameBytes = maxMessageBytes;

  const client = {
    kind,
    socket,
    closed: false,
    lastSeen: Date.now(),
    deviceId: '',
    sessionId: '',
    protocolVersion: 1,
    sendJson(obj) {
      return client.send(JSON.stringify(obj));
    },
    send(text) {
      if (client.closed || socket.destroyed) return false;
      if (Number(socket.writableLength || 0) > MAX_WRITE_QUEUE_BYTES) {
        fail(1009, 'slow consumer');
        return false;
      }
      try {
        socket.write(encodeFrame(0x1, String(text)));
        return true;
      } catch {
        finish();
        return false;
      }
    },
    ping() {
      if (client.closed || socket.destroyed) return false;
      try {
        socket.write(encodeFrame(0x9, Buffer.alloc(0)));
        return true;
      } catch {
        finish();
        return false;
      }
    },
    close(code = 1000, reason = '') {
      if (client.closed) return;
      const reasonBuf = Buffer.from(String(reason || ''), 'utf8').subarray(0, 120);
      const body = Buffer.alloc(2 + reasonBuf.length);
      body.writeUInt16BE(code, 0);
      reasonBuf.copy(body, 2);
      try { socket.write(encodeFrame(0x8, body)); } catch { /* ignore */ }
      finish(true);
    },
    feed(chunk) {
      if (client.closed || !chunk || !chunk.length) return;
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
      processBuffer();
    },
  };

  let buffer = Buffer.alloc(0);
  let cleaned = false;
  let fragActive = false;
  let fragOpcode = 0;
  let fragParts = [];
  let fragLen = 0;

  function safeDestroy() {
    try { socket.destroy(); } catch { /* ignore */ }
  }

  function finish(writeCloseFlush = false) {
    if (client.closed) return;
    client.closed = true;
    if (writeCloseFlush) {
      // 给 close 帧极短发送窗口后立即断开
      try { socket.end(); } catch { /* ignore */ }
      const t = setTimeout(safeDestroy, 150);
      t.unref?.();
    } else {
      safeDestroy();
    }
    if (!cleaned) {
      cleaned = true;
      try { options.onClose?.(client); } catch { /* ignore */ }
    }
  }

  function fail(code, reason) {
    if (client.closed) return;
    try {
      const rb = Buffer.from(String(reason || ''), 'utf8').subarray(0, 120);
      const body = Buffer.alloc(2 + rb.length);
      body.writeUInt16BE(code, 0);
      rb.copy(body, 2);
      socket.write(encodeFrame(0x8, body));
    } catch { /* ignore */ }
    finish(true);
  }

  function deliverText(payload) {
    const text = payload.toString('utf8');
    try {
      options.onText?.(client, text);
    } catch (e) {
      console.warn('[ws] 处理消息出错：' + (e && e.message ? e.message : e));
    }
  }

  function handleDataFrame(opcode, fin, payload) {
    if (opcode === 0x1) {
      if (fragActive) { fail(1002, 'unexpected new data frame'); return; }
      if (fin) { deliverText(payload); return; }
      fragActive = true;
      fragOpcode = 0x1;
      fragParts = [payload];
      fragLen = payload.length;
      return;
    }
    if (opcode === 0x0) {
      if (!fragActive) { fail(1002, 'unexpected continuation'); return; }
      fragParts.push(payload);
      fragLen += payload.length;
      if (fin) {
        const full = Buffer.concat(fragParts, fragLen);
        fragActive = false;
        fragParts = [];
        fragLen = 0;
        if (fragOpcode === 0x1) deliverText(full);
      }
    }
  }

  function processBuffer() {
    let offset = 0;
    const total = buffer.length;

    while (!client.closed && total - offset >= 2) {
      const b0 = buffer[offset];
      const b1 = buffer[offset + 1];

      if ((b0 & 0x70) !== 0) { fail(1002, 'RSV bits not zero'); return; }
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;

      if (!VALID_OPCODES.has(opcode)) {
        if (opcode === 0x2 || opcode >= 0x3 && opcode <= 0x7) { fail(1003, 'unsupported binary/data opcode'); return; }
        fail(1002, 'invalid opcode');
        return;
      }
      if (!masked) { fail(1002, 'client frame not masked'); return; }

      const len0 = b1 & 0x7f;
      let len = len0;
      let headerLen = 2;

      if (len0 === 126) {
        if (total - offset < 4) break;
        len = buffer.readUInt16BE(offset + 2);
        headerLen = 4;
        if (len < 126) { fail(1002, 'non-minimal length'); return; }
      } else if (len0 === 127) {
        if (total - offset < 10) break;
        const big = buffer.readBigUInt64BE(offset + 2);
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) { fail(1009, 'frame too large'); return; }
        len = Number(big);
        headerLen = 10;
        if (len < 65536) { fail(1002, 'non-minimal length'); return; }
      }

      const isControl = opcode >= 0x8;
      if (isControl) {
        if (!fin || len > 125) { fail(1002, 'invalid control frame'); return; }
        if (opcode === 0x8 && len === 1) { fail(1002, 'invalid close frame'); return; }
      }

      // 关键：读完 header 立即判长度上限，不等 payload 到达就拒绝
      if (len > maxFrameBytes) { fail(1009, 'frame exceeds limit'); return; }
      if (!isControl && fragActive && opcode === 0x0 && fragLen + len > maxMessageBytes) {
        fail(1009, 'message exceeds limit');
        return;
      }

      const frameEnd = offset + headerLen + 4 + len;
      if (total < frameEnd) break; // 数据尚未到齐，等待下一 chunk（因 len 已受限，buffer 绝不会无界增长）

      const maskStart = offset + headerLen;
      const dataStart = maskStart + 4;
      const payload = Buffer.alloc(len);
      for (let i = 0; i < len; i++) payload[i] = buffer[dataStart + i] ^ buffer[maskStart + (i & 3)];

      offset = frameEnd;
      client.lastSeen = Date.now();

      if (opcode === 0x8) {
        try { socket.write(encodeFrame(0x8, payload.subarray(0, Math.min(2, payload.length)))); } catch { /* ignore */ }
        finish(true);
        return;
      }
      if (opcode === 0x9) {
        try { socket.write(encodeFrame(0xa, payload)); } catch { /* ignore */ }
        options.onPing?.(client);
        continue;
      }
      if (opcode === 0x0a) {
        options.onPong?.(client);
        continue;
      }
      handleDataFrame(opcode, fin, payload);
      if (client.closed) return;
    }

    if (client.closed) return;
    if (offset > 0) {
      // 拷贝剩余未消费字节，避免 subarray 长期持有大块底层 ArrayBuffer
      buffer = offset >= total ? Buffer.alloc(0) : Buffer.from(buffer.subarray(offset));
    }
  }

  socket.on('data', (c) => client.feed(c));
  socket.on('close', () => finish(false));
  socket.on('end', () => finish(false));
  socket.on('error', () => finish(false));

  return client;
}
