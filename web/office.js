/* PhoneFloat 2.0 工作台扩展：设备配对/切换、自动浏览、快捷宏、HTTP API、场景标签页 */
(() => {
  'use strict';
  if (!window.PF) return;
  const PF = window.PF;
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const S = {
    devices: [],
    activeDeviceId: null,
    pairCode: '------',
    pairExpiresAt: 0,
    publicUrl: '',
    apiToken: '',
    macros: [],
    routine: { auto: { running: false, count: 0, intervalMs: 8000, jitterPct: 20 }, macro: { running: false } },
    mode: 'mock',
  };

  /* ---------------- 元素引用 ---------------- */

  const deviceCount = $('#deviceCount');
  const deviceList = $('#deviceList');
  const pairCode = $('#pairCode');
  const pairExpire = $('#pairExpire');
  const btnNewPair = $('#btnNewPair');
  const btnCopyPair = $('#btnCopyPair');
  const autoStatus = $('#autoStatus');
  const autoInterval = $('#autoInterval');
  const autoJitter = $('#autoJitter');
  const autoLike = $('#autoLike');
  const btnAuto = $('#btnAuto');
  const autoCount = $('#autoCount');
  const macroStatus = $('#macroStatus');
  const macroList = $('#macroList');
  const macroName = $('#macroName');
  const stepAction = $('#stepAction');
  const tapXWrap = $('#tapXWrap');
  const tapYWrap = $('#tapYWrap');
  const stepVolWrap = $('#stepVolWrap');
  const stepX = $('#stepX');
  const stepY = $('#stepY');
  const stepVol = $('#stepVol');
  const stepWait = $('#stepWait');
  const btnAddStep = $('#btnAddStep');
  const stepList = $('#stepList');
  const btnSaveMacro = $('#btnSaveMacro');
  const btnRunDraft = $('#btnRunDraft');
  const publicUrlInput = $('#publicUrlInput');
  const btnSavePublicUrl = $('#btnSavePublicUrl');
  const publicUrlHint = $('#publicUrlHint');
  const apiTokenEl = $('#apiToken');
  const btnCopyToken = $('#btnCopyToken');
  const btnRotateToken = $('#btnRotateToken');
  const apiExample = $('#apiExample');
  const transportPill = $('#transportPill');
  const quickGrid = $('.quick-grid');

  /* ---------------- 标签页 ---------------- */

  const tabs = $$('.tab');
  const panels = $$('.tab-panel');
  function activateTab(name) {
    if (!panels.some((p) => p.dataset.panel === name)) name = 'devices';
    tabs.forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
    panels.forEach((p) => p.classList.toggle('active', p.dataset.panel === name));
  }
  tabs.forEach((t) => t.addEventListener('click', () => {
    const name = t.dataset.tab;
    activateTab(name);
    try { history.replaceState(null, '', '#tab-' + name); } catch { /* ignore */ }
  }));
  const queryTab = new URLSearchParams(location.search).get('tab');
  activateTab(queryTab || (location.hash.startsWith('#tab-') ? location.hash.slice(5) : 'devices'));

  /* ---------------- 通用 ---------------- */

  function timeAgo(ts) {
    if (!ts) return '';
    const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (sec < 60) return '刚刚';
    if (sec < 3600) return Math.floor(sec / 60) + ' 分钟前';
    if (sec < 86400) return Math.floor(sec / 3600) + ' 小时前';
    return Math.floor(sec / 86400) + ' 天前';
  }

  async function copyText(text, okMsg = '已复制') {
    try {
      await navigator.clipboard.writeText(text);
      PF.toast(okMsg);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); PF.toast(okMsg); } catch { PF.toast('复制失败，请手动选择'); }
      ta.remove();
    }
  }

  /* ---------------- 设备 ---------------- */

  function renderDevices() {
    if (!S.devices.length) {
      deviceList.innerHTML = '<li class="device-empty">还没有配对设备。在手机 App 里填服务器地址与配对码，或先用 <code>node tools/sim-phone.mjs</code> 模拟。</li>';
    } else {
      deviceList.innerHTML = S.devices.map((d) => {
        const online = Boolean(d.online);
        const active = online && d.id === S.activeDeviceId;
        return `<li class="device-item" data-id="${esc(d.id)}">
          <div class="device-main">
            <div class="device-name"><span>${esc(d.name)}</span>${online ? '<span class="tag-online">在线</span>' : '<span class="tag-offline">离线</span>'}${active ? '<span class="tag-active">当前</span>' : ''}</div>
            <div class="device-sub">${esc(d.model || 'Android')} · ${esc(d.id)}${d.lastSeen ? ' · 上次活动 ' + timeAgo(d.lastSeen) : ''}</div>
          </div>
          <div class="device-actions">
            <button type="button" data-act="select" ${online && !active ? '' : 'disabled'}>${active ? '当前' : '选用'}</button>
            <button type="button" data-act="rename">改名</button>
            <button type="button" data-act="forget">移除</button>
          </div>
        </li>`;
      }).join('');
    }
    const onlineCount = S.devices.filter((d) => d.online).length;
    deviceCount.textContent = `${onlineCount} 在线`;
    deviceCount.className = 'pill' + (onlineCount ? ' ok' : '');
  }

  deviceList.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    btn.blur();
    const li = btn.closest('.device-item');
    if (!li) return;
    const id = li.dataset.id;
    const dev = S.devices.find((d) => d.id === id);
    if (!dev) return;
    const act = btn.dataset.act;
    if (act === 'select') PF.send({ type: 'selectDevice', id });
    else if (act === 'rename') {
      const name = window.prompt('设备名称（最多 24 字）', dev.name);
      if (name && name.trim()) PF.send({ type: 'renameDevice', id, name: name.trim().slice(0, 24) });
    } else if (act === 'forget') {
      if (window.confirm(`移除设备「${dev.name}」？之后需要重新配对。`)) PF.send({ type: 'forgetDevice', id });
    }
  });

  /* ---------------- 配对码 ---------------- */

  function renderPair() {
    pairCode.textContent = S.pairCode || '------';
    updatePairExpire();
  }

  function updatePairExpire() {
    let text = '';
    let expired = false;
    if (!S.pairExpiresAt) {
      text = '固定配对码';
    } else {
      const left = Math.max(0, S.pairExpiresAt - Date.now());
      if (!left) { text = '已过期，点「换一个配对码」'; expired = true; }
      else {
        const mm = String(Math.floor(left / 60000)).padStart(2, '0');
        const ss = String(Math.floor((left % 60000) / 1000)).padStart(2, '0');
        text = `剩余 ${mm}:${ss}`;
      }
    }
    pairExpire.textContent = text;
    pairCode.classList.toggle('expired', expired);
    const spc = $('#simplePairCode');
    if (spc) { spc.textContent = S.pairCode || '------'; spc.classList.toggle('expired', expired); }
    const spe = $('#simplePairExpire');
    if (spe) spe.textContent = text;
    renderPairQr(expired);
  }
  setInterval(updatePairExpire, 1000);

  /* 配对二维码（F08）：默认 legacy 6 位码；broker 模式走 B1/B2 HTTP，secret 只放本 IIFE 闭包内存 */
  const qrModeSelect = $('#pairQrModeSelect');
  const qrModeHint = $('#pairQrModeHint');
  const brokerStatusEl = $('#pairBrokerStatus');
  const btnBrokerRefresh = $('#btnBrokerPairRefresh');
  const degradedBanner = $('#pairSecurityDegraded');
  const QR_MODE_HINT_LEGACY = '默认传统 6 位码配对，兼容所有版本 App；V2 安全配对需 App 支持加密信封，配对密钥只保留在页面内存。';
  const QR_MODE_HINT_BROKER = 'V2 安全配对：二维码含一次性短时 secret 与配对 ID（不含长期 token）；手机确认后仅下发加密信封，30 秒窗口内最多重取 2 次。';

  let qrMode = 'legacy';
  let qrLastCode = '';
  let securityDegradedFlag = false;
  const brokerPair = {
    epoch: 0,
    pairingId: '',
    secret: '',
    expiresAt: 0,
    origin: '',
    uri: '',
    qrDataUrl: '',
    status: 'idle', // idle|creating|waiting|done|expired|rejected|failed
    detail: '',
    pollTimer: null,
  };

  function clearBrokerSecret() {
    brokerPair.secret = '';
    brokerPair.uri = '';
    brokerPair.qrDataUrl = '';
  }

  function stopBrokerPoll() {
    if (brokerPair.pollTimer) { clearTimeout(brokerPair.pollTimer); brokerPair.pollTimer = null; }
  }

  function resetBrokerPair(status = 'idle', detail = '') {
    stopBrokerPoll();
    brokerPair.epoch += 1;
    brokerPair.pairingId = '';
    brokerPair.expiresAt = 0;
    brokerPair.origin = '';
    brokerPair.status = status;
    brokerPair.detail = detail;
    clearBrokerSecret();
  }

  function setBrokerStatusText(text, visible = true) {
    if (!brokerStatusEl) return;
    brokerStatusEl.hidden = !visible;
    brokerStatusEl.textContent = visible ? text : '';
  }

  function renderSecurityDegradedBanner() {
    if (!degradedBanner) return;
    degradedBanner.hidden = !securityDegradedFlag;
    degradedBanner.textContent = securityDegradedFlag
      ? '存储保护降级中（securityDegraded）：已暂停新的配对，修复存储并恢复持久化后自动解除；既有正常设备控制不受影响。'
      : '';
  }

  async function pollBrokerStatus(myEpoch) {
    if (myEpoch !== brokerPair.epoch || qrMode !== 'broker') return;
    if (!brokerPair.pairingId || brokerPair.status !== 'waiting') return;
    if (Date.now() >= brokerPair.expiresAt) {
      brokerPair.status = 'expired';
      brokerPair.detail = '安全配对码已过期，密钥已从页面内存清除，请点击「刷新安全配对码」。';
      clearBrokerSecret();
      qrLastCode = '';
      renderPairQr(false);
      return;
    }
    try {
      const resp = await fetch('/api/pair/broker/inspect', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-token': S.apiToken || '' },
        body: JSON.stringify({ pairingId: brokerPair.pairingId }),
      });
      const data = await resp.json().catch(() => null);
      if (myEpoch !== brokerPair.epoch || qrMode !== 'broker') return;
      if (resp.status === 503 && data && data.errorCode === 'DEGRADED_MODE') {
        brokerPair.status = 'failed';
        brokerPair.detail = '存储保护降级中，暂停新配对，请稍后刷新。';
        clearBrokerSecret();
        renderPairQr(false);
        return;
      }
      const info = data && data.ok && data.pairing ? data.pairing : null;
      const st = info && typeof info.state === 'string' ? info.state : '';
      if (st === 'CONSUMED') {
        brokerPair.status = 'done';
        brokerPair.detail = '配对成功：手机已确认并领取加密令牌信封，密钥已从页面内存清除。';
        clearBrokerSecret();
        qrLastCode = '';
        renderPairQr(false);
        return;
      }
      if (st === 'REJECTED') {
        brokerPair.status = 'rejected';
        brokerPair.detail = '手机端取消了本次配对授权（USER_REJECTED）。可点击「刷新安全配对码」重新发起。';
        clearBrokerSecret();
        qrLastCode = '';
        renderPairQr(false);
        return;
      }
      if (st === 'EXPIRED') {
        brokerPair.status = 'expired';
        brokerPair.detail = '安全配对码已过期（PAIRING_EXPIRED），请点击「刷新安全配对码」。';
        clearBrokerSecret();
        qrLastCode = '';
        renderPairQr(false);
        return;
      }
      if (st === 'LOCKED') {
        brokerPair.status = 'failed';
        brokerPair.detail = '本次配对因凭证连续错误已被锁定作废（PAIRING_LOCKED），请刷新重新配对。';
        clearBrokerSecret();
        qrLastCode = '';
        renderPairQr(false);
        return;
      }
      if (!info) {
        brokerPair.status = 'failed';
        brokerPair.detail = '未查到该安全配对会话（可能已被清理或接口未开启），请刷新重试。';
        clearBrokerSecret();
        qrLastCode = '';
        renderPairQr(false);
        return;
      }
      brokerPair.detail = st === 'AWAITING_DEVICE_CONFIRM'
        ? '手机已扫码并绑定（AWAITING_DEVICE_CONFIRM），请在手机上确认授权…'
        : '等待手机扫码（CREATED）… 剩余 ' + Math.max(1, Math.ceil((brokerPair.expiresAt - Date.now()) / 1000)) + ' 秒';
      renderPairQr(false);
    } catch {
      if (myEpoch === brokerPair.epoch && qrMode === 'broker' && brokerPair.status === 'waiting') {
        brokerPair.detail = '查询配对状态网络异常，正在重试…';
      }
    }
    if (myEpoch === brokerPair.epoch && qrMode === 'broker' && brokerPair.status === 'waiting') {
      brokerPair.pollTimer = setTimeout(() => { void pollBrokerStatus(myEpoch); }, 800);
    }
  }

  async function startBrokerPairSession() {
    resetBrokerPair('creating', '正在创建安全配对会话…');
    const myEpoch = brokerPair.epoch;
    qrLastCode = '';
    renderPairQr(false);
    if (securityDegradedFlag) {
      brokerPair.status = 'failed';
      brokerPair.detail = '存储保护降级中（DEGRADED_MODE），暂停新配对，请修复存储后再试。';
      renderPairQr(false);
      return;
    }
    try {
      const origin = (S.publicUrl || location.origin).replace(/\/+$/, '');
      const resp = await fetch('/api/pair/broker/create', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-token': S.apiToken || '' },
        body: JSON.stringify({ deviceNameHint: '网页扫码设备' }),
      });
      const data = await resp.json().catch(() => null);
      if (myEpoch !== brokerPair.epoch || qrMode !== 'broker') {
        // 已切换走：若 B1 已建立会话，secret 仅在此局部短暂存在并立即随函数返回丢弃
        return;
      }
      if (!resp.ok || !data || data.ok !== true || typeof data.pairingId !== 'string' || typeof data.secret !== 'string') {
        const code = data && data.errorCode ? String(data.errorCode) : ('HTTP_' + resp.status);
        brokerPair.status = 'failed';
        brokerPair.detail = (code === 'DEGRADED_MODE')
          ? '存储保护降级中（DEGRADED_MODE），暂停新配对。'
          : ('安全配对接口未就绪或创建失败（' + code + '）。请确认服务端已开启 PAIR_BROKER_HTTP，或切回传统 6 位码。');
        renderPairQr(false);
        return;
      }
      if (!/^pp_[0-9a-f]{32}$/.test(data.pairingId) || !/^[A-Za-z0-9_-]{32}$/.test(data.secret)) {
        brokerPair.status = 'failed';
        brokerPair.detail = '服务端返回的配对参数格式不合法，已丢弃，请重试。';
        renderPairQr(false);
        return;
      }
      const exp = Number(data.expiresAt);
      if (!Number.isFinite(exp) || exp <= Date.now()) {
        brokerPair.status = 'failed';
        brokerPair.detail = '服务端返回的配对有效期无效，已丢弃。';
        renderPairQr(false);
        return;
      }
      const encServer = encodeURIComponent(origin);
      const uri = 'phonefloat://pair?v=2&server=' + encServer
        + '&pairingId=' + data.pairingId + '&secret=' + data.secret + '&exp=' + exp;
      const uriBytes = new TextEncoder().encode(uri).length;
      if (encServer.length > 200 || uriBytes !== 133 + encServer.length || uriBytes > 333) {
        brokerPair.status = 'failed';
        brokerPair.detail = '服务器地址编码后过长（encServer ' + encServer.length + ' 字符，URI ' + uriBytes + ' 字节；要求 ≤200 且 ≤333），无法生成 V2 码。请改用较短地址。';
        renderPairQr(false);
        return;
      }
      brokerPair.pairingId = data.pairingId;
      brokerPair.secret = data.secret;
      brokerPair.expiresAt = exp;
      brokerPair.origin = origin;
      brokerPair.uri = uri;
      brokerPair.status = 'waiting';
      brokerPair.detail = '等待手机扫码（CREATED）…';
      renderPairQr(false);
      brokerPair.pollTimer = setTimeout(() => { void pollBrokerStatus(myEpoch); }, 800);
    } catch {
      if (myEpoch !== brokerPair.epoch || qrMode !== 'broker') return;
      brokerPair.status = 'failed';
      brokerPair.detail = '创建安全配对请求失败（网络异常），请检查连接后点击「刷新安全配对码」。';
      renderPairQr(false);
    }
  }

  function renderPairQr(expired) {
    const imgs = [$('#simpleQr'), $('#pairQr')].filter(Boolean);
    if (!imgs.length || typeof window.qrcode !== 'function') return;
    const origin = (S.publicUrl || location.origin).replace(/\/+$/, '');

    if (qrMode === 'broker') {
      if (btnBrokerRefresh) btnBrokerRefresh.hidden = false;
      if (qrModeHint) qrModeHint.textContent = QR_MODE_HINT_BROKER;
      const bpActive = brokerPair.status === 'waiting' && brokerPair.pairingId && brokerPair.uri
        && Date.now() < brokerPair.expiresAt && brokerPair.origin === origin;
      if (!bpActive) {
        if (brokerPair.status === 'waiting' && Date.now() >= brokerPair.expiresAt) {
          brokerPair.status = 'expired';
          brokerPair.detail = '安全配对码已过期，请点击「刷新安全配对码」。';
          clearBrokerSecret();
        }
        imgs.forEach((im) => { im.style.visibility = 'hidden'; });
        qrLastCode = '';
        setBrokerStatusText(brokerPair.detail || '请选择「刷新安全配对码」生成 V2 二维码', true);
        return;
      }
      // 缓存键同时纳入 mode、pairingId、expiresAt、publicUrl（origin）
      const qrCacheKey = 'broker|' + qrMode + '|' + brokerPair.pairingId + '|' + brokerPair.expiresAt + '|' + (S.publicUrl || origin);
      if (qrCacheKey !== qrLastCode || brokerPair.qrDataUrl === '') {
        try {
          const qr = window.qrcode(0, 'M');
          qr.addData(brokerPair.uri);
          qr.make();
          brokerPair.qrDataUrl = qr.createDataURL(4, 2);
          qrLastCode = qrCacheKey;
        } catch {
          brokerPair.status = 'failed';
          brokerPair.detail = '二维码编码失败（内容超限），请更换更短的服务器地址。';
          clearBrokerSecret();
          imgs.forEach((im) => { im.style.visibility = 'hidden'; });
          setBrokerStatusText(brokerPair.detail, true);
          return;
        }
      }
      const local = /^https?:\/\/(127\.0\.0\.1|localhost)\b/i.test(origin);
      imgs.forEach((im) => {
        im.src = brokerPair.qrDataUrl;
        im.style.visibility = 'visible';
        im.title = local ? '本机回环地址仅供同机调试；手机跨机扫码请在「接入」配置手机可达地址' : '手机 App「扫码配对」扫此 V2 安全码';
      });
      setBrokerStatusText(brokerPair.detail, true);
      return;
    }

    // legacy（默认）：与原 6 位码二维码负载与缓存行为完全兼容（缓存键显式带 mode）
    if (btnBrokerRefresh) btnBrokerRefresh.hidden = true;
    if (qrModeHint) qrModeHint.textContent = QR_MODE_HINT_LEGACY;
    setBrokerStatusText('', false);
    if (expired || !S.pairCode || S.pairCode === '------') {
      imgs.forEach((im) => { im.style.visibility = 'hidden'; });
      qrLastCode = '';
      return;
    }
    const qrCacheKey = 'legacy|' + S.pairCode + '|' + (S.publicUrl || '');
    if (qrCacheKey === qrLastCode) { imgs.forEach((im) => { im.style.visibility = 'visible'; }); return; }
    try {
      const payload = 'phonefloat://pair?server=' + encodeURIComponent(origin) + '&code=' + encodeURIComponent(S.pairCode);
      const qr = window.qrcode(0, 'M');
      qr.addData(payload);
      qr.make();
      const url = qr.createDataURL(4, 2);
      const local = /^https?:\/\/(127\.0\.0\.1|localhost)\b/i.test(origin);
      imgs.forEach((im) => {
        im.src = url;
        im.style.visibility = 'visible';
        im.title = local ? '这是 127.0.0.1 地址，手机扫了连不上；请用电脑局域网 IP 打开本页（或在「接入」填公网地址）' : '手机 App「扫码配对」直接扫';
      });
      qrLastCode = qrCacheKey;
    } catch (e) { /* ignore */ }
  }

  if (qrModeSelect) {
    qrModeSelect.value = 'legacy';
    qrModeSelect.addEventListener('change', () => {
      const v = qrModeSelect.value === 'broker' ? 'broker' : 'legacy';
      if (v === qrMode) return;
      qrMode = v;
      qrLastCode = '';
      if (qrMode !== 'broker') {
        resetBrokerPair('idle', '');
      } else {
        void startBrokerPairSession();
        return;
      }
      renderPairQr(false);
    });
  }
  if (btnBrokerRefresh) {
    btnBrokerRefresh.addEventListener('click', () => {
      btnBrokerRefresh.blur();
      if (qrMode === 'broker') void startBrokerPairSession();
    });
  }
  window.addEventListener('pagehide', () => { resetBrokerPair('idle', ''); });

  btnNewPair.addEventListener('click', () => { btnNewPair.blur(); PF.send({ type: 'newPairCode' }); });
  btnCopyPair.addEventListener('click', () => {
    btnCopyPair.blur();
    const url = S.publicUrl || ('http://' + (location.host || '127.0.0.1:5173'));
    const text = `PhoneFloat 接入信息\n服务器地址：${url}\n配对码：${S.pairCode}${S.pairExpiresAt ? '（10 分钟内有效）' : ''}\n使用：手机端 App 填地址与配对码；或 node tools/sim-phone.mjs --server ${url} --code ${S.pairCode}`;
    copyText(text, '配对信息已复制');
  });

  /* ---------------- 自动浏览 ---------------- */

  function renderAuto() {
    const a = (S.routine && S.routine.auto) || { running: false, count: 0, intervalMs: 8000, jitterPct: 20, likeEvery: 0, likes: 0 };
    const likeEvery = Number(a.likeEvery) || 0;
    autoStatus.textContent = a.running
      ? `运行中 · 每 ${(a.intervalMs / 1000).toFixed(1)}s ±${a.jitterPct}%` + (likeEvery ? ` · 每 ${likeEvery} 次赞` : '')
      : '未运行';
    autoStatus.className = 'pill' + (a.running ? ' warn' : '');
    btnAuto.textContent = a.running ? '停止自动浏览' : '开始自动浏览';
    btnAuto.classList.toggle('btn-primary', !a.running);
    btnAuto.classList.toggle('btn-ghost', Boolean(a.running));
    autoCount.textContent = `已发 ${a.count || 0} 次` + (a.likes ? ` · 赞 ${a.likes} 次` : '');
    autoInterval.disabled = Boolean(a.running);
    autoJitter.disabled = Boolean(a.running);
    if (autoLike) autoLike.disabled = Boolean(a.running);
  }

  btnAuto.addEventListener('click', () => {
    btnAuto.blur();
    const running = Boolean(S.routine && S.routine.auto && S.routine.auto.running);
    if (running) { PF.send({ type: 'stopAuto' }); return; }
    const sec = Number(autoInterval.value);
    const jit = Number(autoJitter.value);
    if (!Number.isFinite(sec) || sec < 1 || sec > 300) { PF.toast('间隔需在 1–300 秒'); return; }
    if (!Number.isFinite(jit) || jit < 0 || jit > 50) { PF.toast('抖动需在 0–50%'); return; }
    const like = Number(autoLike ? autoLike.value : 0);
    if (!Number.isFinite(like) || like < 0 || like > 50) { PF.toast('点赞策略需在 0–50 次'); return; }
    PF.send({ type: 'runAuto', intervalSec: sec, jitterPct: jit, likeEvery: like });
  });

  /* ---------------- 快捷指令 ---------------- */

  quickGrid.addEventListener('click', (e) => {
    const b = e.target.closest('[data-quick]');
    if (!b) return;
    b.blur();
    switch (b.dataset.quick) {
      case 'swipe-up': if (PF.stepTo(1)) PF.sendSwipe('up'); break;
      case 'swipe-down': if (PF.stepTo(-1)) PF.sendSwipe('down'); break;
      case 'toggle-pause':
        PF.togglePause();
        PF.cmd('tap', { x: 0.5, y: 0.45 });
        PF.log('轻点画面 (50%, 45%)');
        break;
      case 'back': PF.goBack(); break;
      case 'home': PF.goHome(); break;
      case 'mute': PF.setVolume(0); break;
      case 'vol-up': PF.setVolume(PF.state.volume + 1); break;
      case 'vol-down': PF.setVolume(PF.state.volume - 1); break;
      default: break;
    }
  });

  /* ---------------- 快捷宏 ---------------- */

  let draftSteps = [];

  function describeStep(st) {
    const wait = st.waitMs ? ` · 等 ${st.waitMs}ms` : '';
    switch (st.action) {
      case 'swipe': return (st.dir === 'down' ? '下滑（上一条）' : '上滑（下一条）') + wait;
      case 'tap': return `点击 (${Math.round((st.x == null ? 0.5 : st.x) * 100)}%, ${Math.round((st.y == null ? 0.45 : st.y) * 100)}%)` + wait;
      case 'back': return '返回' + wait;
      case 'home': return '主页' + wait;
      case 'volume': return (Number(st.delta) >= 0 ? '音量 +1' : '音量 −1') + wait;
      case 'setVolume': return `音量设为 ${st.value}` + wait;
      default: return String(st.action || '?');
    }
  }

  function renderMacros() {
    const mrun = (S.routine && S.routine.macro) || { running: false };
    if (!S.macros.length) { macroList.innerHTML = '<li class="device-empty">暂无宏</li>'; return; }
    macroList.innerHTML = S.macros.map((m) => {
      const running = mrun.running && mrun.id === m.id;
      const steps = Array.isArray(m.steps) ? m.steps : [];
      const preview = steps.slice(0, 3).map(describeStep).join(' → ') + (steps.length > 3 ? ' …' : '');
      return `<li class="macro-item ${running ? 'running' : ''}" data-id="${esc(m.id)}">
        <div class="macro-main"><b>${esc(m.name)}${running ? ` · ${mrun.index + 1}/${mrun.total}` : ''}</b><small>${m.builtin ? '内置 · ' : ''}${steps.length} 步：${esc(preview)}</small></div>
        <div class="li-actions">
          <button type="button" data-mact="run" ${mrun.running ? 'disabled' : ''}>运行</button>
          <button type="button" data-mact="up" title="上移" aria-label="上移">↑</button>
          <button type="button" data-mact="down" title="下移" aria-label="下移">↓</button>
          <button type="button" data-mact="dup" title="复制">复制</button>
          ${m.builtin ? '' : '<button type="button" data-mact="del">删除</button>'}
        </div>
      </li>`;
    }).join('');
  }

  function renderRoutine() {
    renderAuto();
    const m = (S.routine && S.routine.macro) || { running: false };
    macroStatus.textContent = m.running ? `运行中：${m.name}（${m.index + 1}/${m.total}）` : '空闲';
    macroStatus.className = 'pill' + (m.running ? ' warn' : '');
    renderMacros();
  }

  macroList.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mact]');
    if (!btn) return;
    btn.blur();
    const li = btn.closest('.macro-item');
    if (!li) return;
    const id = li.dataset.id;
    const m = S.macros.find((x) => x.id === id);
    if (!m) return;
    if (btn.dataset.mact === 'run') PF.send({ type: 'runMacro', id });
    else if (btn.dataset.mact === 'dup') PF.send({ type: 'duplicateMacro', id });
    else if (btn.dataset.mact === 'up') PF.send({ type: 'moveMacro', id, dir: 'up' });
    else if (btn.dataset.mact === 'down') PF.send({ type: 'moveMacro', id, dir: 'down' });
    else if (btn.dataset.mact === 'del') {
      if (window.confirm(`删除宏「${m.name}」？`)) PF.send({ type: 'deleteMacro', id });
    }
  });

  function refreshStepParams() {
    const a = stepAction.value;
    tapXWrap.hidden = a !== 'tap';
    tapYWrap.hidden = a !== 'tap';
    stepVolWrap.hidden = a !== 'set-volume';
    stepVol.max = String(PF.state.maxVolume || 15);
  }
  stepAction.addEventListener('change', refreshStepParams);

  function readStepDraft() {
    const act = stepAction.value;
    const waitMs = clamp(Math.round(Number(stepWait.value) || 0), 0, 10000);
    switch (act) {
      case 'swipe-up': return { action: 'swipe', dir: 'up', waitMs };
      case 'swipe-down': return { action: 'swipe', dir: 'down', waitMs };
      case 'tap': return { action: 'tap', x: clamp((Number(stepX.value) || 50) / 100, 0, 1), y: clamp((Number(stepY.value) || 45) / 100, 0, 1), waitMs };
      case 'back': return { action: 'back', waitMs };
      case 'home': return { action: 'home', waitMs };
      case 'volume-up': return { action: 'volume', delta: 1, waitMs };
      case 'volume-down': return { action: 'volume', delta: -1, waitMs };
      case 'set-volume': return { action: 'setVolume', value: clamp(Math.round(Number(stepVol.value) || 0), 0, PF.state.maxVolume || 15), waitMs };
      default: return null;
    }
  }

  function renderDraftSteps() {
    stepList.innerHTML = draftSteps.map((st, i) => `<li><span>${i + 1}. ${esc(describeStep(st))}</span><button type="button" data-rm="${i}" aria-label="删除步骤">删除</button></li>`).join('');
  }

  btnAddStep.addEventListener('click', () => {
    btnAddStep.blur();
    if (draftSteps.length >= 20) { PF.toast('最多 20 步'); return; }
    const st = readStepDraft();
    if (!st) return;
    draftSteps.push(st);
    renderDraftSteps();
  });

  stepList.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-rm]');
    if (!b) return;
    const idx = Number(b.dataset.rm);
    if (Number.isInteger(idx)) { draftSteps.splice(idx, 1); renderDraftSteps(); }
  });

  function submitMacro(run) {
    const name = macroName.value.trim().slice(0, 30);
    if (!name) { PF.toast('先给宏起个名字'); macroName.focus(); return; }
    if (!draftSteps.length) { PF.toast('至少添加一个步骤'); return; }
    PF.send({ type: 'saveMacro', macro: { name, steps: draftSteps }, run: Boolean(run) });
    draftSteps = [];
    macroName.value = '';
    renderDraftSteps();
    PF.toast(run ? '已保存并开始运行' : '已保存');
  }
  btnSaveMacro.addEventListener('click', () => { btnSaveMacro.blur(); submitMacro(false); });
  btnRunDraft.addEventListener('click', () => { btnRunDraft.blur(); submitMacro(true); });

  /* ---------------- 接入 ---------------- */

  function renderAccess() {
    apiTokenEl.textContent = S.apiToken || '—';
    const port = location.port || '5173';
    const token = S.apiToken || '<API_TOKEN>';
    apiExample.textContent = `curl -s -X POST http://127.0.0.1:${port}/api/command \\\n  -H "content-type: application/json" \\\n  -H "x-api-token: ${token}" \\\n  -d '{"action":"swipe","dir":"up"}'`;
    if (document.activeElement !== publicUrlInput) publicUrlInput.value = S.publicUrl || '';
    publicUrlHint.textContent = S.publicUrl
      ? '手机 App 的服务器地址填这个；安全清单：公网入口只放行 POST /api/pair 和 /device（手机新连接优先 WSS），严禁把 / 或 /ws 或 /api/* 管理面反代到公网。'
      : '留空表示仅本机演示；手机跨网访问需在电脑侧起一条出站隧道（frp / rathole / Cloudflare Tunnel / Tailscale 等）指向本服务。';
  }

  btnSavePublicUrl.addEventListener('click', () => {
    btnSavePublicUrl.blur();
    PF.send({ type: 'setPublicUrl', url: publicUrlInput.value.trim() });
  });
  publicUrlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); PF.send({ type: 'setPublicUrl', url: publicUrlInput.value.trim() }); }
  });
  btnCopyToken.addEventListener('click', () => {
    btnCopyToken.blur();
    if (S.apiToken) copyText(S.apiToken, 'API token 已复制');
  });
  if (btnRotateToken) btnRotateToken.addEventListener('click', () => {
    btnRotateToken.blur();
    if (window.confirm('轮换 API token？旧 token 会立即失效，用到它的脚本需要同步更新。')) PF.send({ type: 'rotateApiToken' });
  });

  /* ---------------- 传输标识 ---------------- */

  function renderTransport() {
    const active = S.devices.find((d) => d.id === S.activeDeviceId);
    const label = S.mode === 'device' ? (active ? active.name : '联网设备') : S.mode === 'adb' ? 'ADB 真机' : '演示';
    transportPill.textContent = label;
    transportPill.className = 'pill' + (S.mode === 'mock' ? '' : ' ok');
    const modeText = S.mode === 'device' ? '联网设备' : S.mode === 'adb' ? 'ADB 真机' : '演示模式';
    const badge = $('#modeBadge');
    if (badge) badge.textContent = modeText;
  }

  /* ---------------- 服务端消息 ---------------- */

  function applyState(msg) {
    if (Array.isArray(msg.devices)) S.devices = msg.devices;
    if ('activeDeviceId' in msg) S.activeDeviceId = msg.activeDeviceId || null;
    if (typeof msg.pairCode === 'string') S.pairCode = msg.pairCode;
    if ('pairExpiresAt' in msg) S.pairExpiresAt = Number(msg.pairExpiresAt) || 0;
    if (typeof msg.publicUrl === 'string') S.publicUrl = msg.publicUrl;
    if (typeof msg.apiToken === 'string' && msg.apiToken) S.apiToken = msg.apiToken;
    if (Array.isArray(msg.macros)) S.macros = msg.macros;
    if (msg.routine) S.routine = msg.routine;
    if (typeof msg.mode === 'string') S.mode = msg.mode;
    if (typeof msg.maxVolume === 'number') PF.state.maxVolume = msg.maxVolume;
    if (typeof msg.securityDegraded === 'boolean') {
      securityDegradedFlag = msg.securityDegraded;
      renderSecurityDegradedBanner();
      if (securityDegradedFlag && qrMode === 'broker' && brokerPair.status === 'waiting') {
        const degradedMsg = '存储保护降级中（securityDegraded），已停止当前安全配对，密钥已清除。';
        resetBrokerPair('failed', degradedMsg);
        qrLastCode = '';
      }
    }
    renderDevices();
    renderPair();
    renderRoutine();
    renderAccess();
    renderTransport();
    renderSimple();
    refreshStepParams();
  }

  PF.onServer = (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'hello' || msg.type === 'state') { applyState(msg); return; }
    if (msg.type === 'pair') {
      S.pairCode = msg.code || S.pairCode;
      S.pairExpiresAt = Number(msg.expiresAt) || 0;
      renderPair();
      return;
    }
    if (msg.type === 'macros') {
      S.macros = Array.isArray(msg.macros) ? msg.macros : [];
      renderRoutine();
      return;
    }
    if (msg.type === 'routine') {
      S.routine = {
        auto: msg.auto || (S.routine && S.routine.auto) || { running: false, count: 0 },
        macro: msg.macro || (S.routine && S.routine.macro) || { running: false },
      };
      renderRoutine();
      return;
    }
    if (msg.type === 'event') {
      PF.log((msg.level === 'error' ? '! ' : '') + (msg.text || ''), msg.level === 'error');
    }
  };

  /* ---------------- 简洁 / 高级模式 ---------------- */

  const btnAdv = $('#btnAdv');
  function setAdvanced(on, persist) {
    document.body.classList.toggle('adv-on', Boolean(on));
    if (btnAdv) btnAdv.textContent = on ? '收起高级' : '高级';
    if (persist) { try { localStorage.setItem('phonefloat.ui.advanced', on ? '1' : '0'); } catch (e) { /* ignore */ } }
  }
  (function initAdvanced() {
    const qs = new URLSearchParams(location.search);
    let saved = false;
    try { saved = localStorage.getItem('phonefloat.ui.advanced') === '1'; } catch (e) { saved = false; }
    const forceAdv = Boolean(qs.get('tab')) || qs.get('advanced') === '1' || location.hash.indexOf('#tab-') === 0;
    setAdvanced(forceAdv || saved, false);
    if (btnAdv) btnAdv.addEventListener('click', () => {
      if (window.PFScene && typeof window.PFScene.isSceneViewActive === 'function' && window.PFScene.isSceneViewActive()) {
        window.PFScene.showClassic(true);
        return;
      }
      btnAdv.blur();
      setAdvanced(!document.body.classList.contains('adv-on'), true);
    });
  })();

  function renderSimple() {
    const st = $('#simpleStatus');
    if (!st) return;
    const dot = $('#simpleDot');
    const pill = $('#simpleModePill');
    const hint = $('#simpleHint');
    const active = S.devices.find((d) => d.id === S.activeDeviceId);
    const online = S.devices.filter((d) => d.online);
    let text = '未连接手机';
    let on = false;
    if (S.mode === 'device' && active) { text = '已连接：' + active.name; on = true; }
    else if (S.mode === 'adb') { text = '已连接：ADB 真机'; on = true; }
    else if (online.length) { text = online.length + ' 台设备在线'; on = true; }
    st.textContent = text;
    if (dot) dot.classList.toggle('on', on);
    if (pill) {
      pill.textContent = S.mode === 'device' ? '联网设备' : S.mode === 'adb' ? 'ADB 真机' : '演示';
      pill.className = 'pill' + (on ? ' ok' : '');
    }
    if (hint) hint.textContent = on
      ? '手机已连上：直接按下面的大按钮；点「浮窗」把它放到屏幕角落（鼠标移上去才显现）。'
      : '还没连上手机：在手机 App 里填入服务器地址和下方配对码；未连接时按钮只做演示。';
  }

  (function initSimpleControls() {
    const bind = (id, fn) => { const el = $('#' + id); if (el) el.addEventListener('click', () => { el.blur(); fn(); }); };
    bind('simpleUp', () => PF.swipeStep('up'));
    bind('simpleDown', () => PF.swipeStep('down'));
    bind('simplePause', () => PF.togglePause());
    bind('simpleBack', () => PF.goBack());
    bind('simpleHome', () => PF.goHome());
    bind('simpleMute', () => PF.setVolume(0));
    bind('simpleFloat', () => PF.toggleFloat());
    bind('simpleNewPair', () => PF.send({ type: 'newPairCode' }));
    bind('simpleCopyPair', () => { const b = $('#btnCopyPair'); if (b) b.click(); });
    bind('simpleVolUp', () => PF.setVolume(PF.state.volume + 1));
    bind('simpleVolDown', () => PF.setVolume(PF.state.volume - 1));
    const sv = $('#simpleVol');
    if (sv) sv.addEventListener('input', () => PF.setVolume(Number(sv.value)));
  })();

  /* ---------------- 启动 ---------------- */

  refreshStepParams();
  renderDraftSteps();
  renderDevices();
  renderPair();
  renderRoutine();
  renderAccess();
  renderTransport();
  renderSimple();
})();
