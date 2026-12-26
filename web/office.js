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
    lanIps: [],
    bindHost: '',
    bindPort: 0,
    deviceBindHost: '',
    devicePort: null,
    brokerHttpEnabled: null,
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
  const btnStopMacro = $('#btnStopMacro');
  const btnCancelEdit = $('#btnCancelEdit');
  const macroBuilderTitle = $('#macroBuilderTitle');
  const macroFieldset = $('#macroFieldset');
  const macroTargetHint = $('#macroTargetHint');
  const macroDraftMeta = $('#macroDraftMeta');
  const macroFormStatus = $('#macroFormStatus');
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
      return true;
    } catch {
      const previousFocus = document.activeElement;
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.readOnly = true;
      ta.setAttribute('aria-hidden', 'true');
      ta.style.cssText = 'position:fixed;left:0;top:0;opacity:0;font-size:16px;pointer-events:none';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, ta.value.length);
      let copied = false;
      try { copied = document.execCommand('copy') === true; } catch { copied = false; }
      ta.remove();
      if (previousFocus && typeof previousFocus.focus === 'function') {
        try { previousFocus.focus({ preventScroll: true }); } catch { /* ignore */ }
      }
      PF.toast(copied ? okMsg : '复制失败，请长按文本手动复制');
      return copied;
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

  // 一键分享卡片闭包状态：含一次性 secret 的链接与文案只存内存，绝不写入 DOM innerHTML/属性/title/localStorage
  let shareSelectionManual = false;
  let lastShareOptionsKey = '';
  let lastShareSummarySig = '';
  const shareState = { guideUrl: '', deepLink: '', aiText: '', server: '', ready: false, copyMode: 'link', previewUrl: '' };

  function clearBrokerSecret() {
    brokerPair.secret = '';
    brokerPair.uri = '';
    brokerPair.qrDataUrl = '';
    shareState.guideUrl = '';
    shareState.deepLink = '';
    shareState.aiText = '';
    shareState.ready = false;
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
      renderAddrHints(origin);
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
    if (qrModeHint) {
      qrModeHint.textContent = QR_MODE_HINT_LEGACY + (S.brokerHttpEnabled === false
        ? '（当前服务未开启 V2 安全配对：启动时未设置 PAIR_BROKER_HTTP=1，用 6 位码即可。）'
        : '');
    }
    setBrokerStatusText('', false);
    const legacyOrigin = pairingOrigin();
    renderAddrHints(legacyOrigin);
    if (expired || !S.pairCode || S.pairCode === '------') {
      imgs.forEach((im) => { im.style.visibility = 'hidden'; });
      qrLastCode = '';
      return;
    }
    const qrCacheKey = 'legacy|' + S.pairCode + '|' + legacyOrigin;
    if (qrCacheKey === qrLastCode) { imgs.forEach((im) => { im.style.visibility = 'visible'; }); return; }
    try {
      const payload = 'phonefloat://pair?server=' + encodeURIComponent(legacyOrigin) + '&code=' + encodeURIComponent(S.pairCode);
      const qr = window.qrcode(0, 'M');
      qr.addData(payload);
      qr.make();
      const url = qr.createDataURL(4, 2);
      const local = isLoopbackOrigin(legacyOrigin);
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
      if (v === 'broker' && S.brokerHttpEnabled === false) {
        // 服务端未开启 PAIR_BROKER_HTTP：直接保持可用的 6 位码，避免新手看到一串接口报错
        qrModeSelect.value = 'legacy';
        qrLastCode = '';
        renderPairQr(false);
        PF.toast('当前服务未开启 V2 安全配对（需 PAIR_BROKER_HTTP=1），已保持传统 6 位码');
        return;
      }
      qrMode = v;
      qrLastCode = '';
      renderShareCard();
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

  /* ---------------- 一键分享卡片（丢链接 / 丢给豆包、WorkBuddy 即可配） ---------------- */

  const shareCard = $('#shareConfigCard');
  const shareServerSelect = $('#shareServerSelect');
  const shareApkUrlInput = $('#shareApkUrlInput');
  const shareSummaryText = $('#shareSummaryText');
  const shareHelpMsg = $('#shareHelpMsg');

  function isLoopbackUrl(u) {
    return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(u || '').replace(/\/+$/, ''));
  }

  function isPrivateHttpUrl(u) {
    try {
      const url = new URL(u);
      if (url.protocol !== 'http:') return false;
      const h = url.hostname;
      if (isLoopbackUrl(u)) return false;
      const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
      if (!m) return false;
      if (m.slice(1).some((seg) => seg.length > 1 && seg[0] === '0')) return false;
      const parts = m.slice(1).map(Number);
      if (parts.some((n) => n < 0 || n > 255)) return false;
      return parts[0] === 10 || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) || (parts[0] === 192 && parts[1] === 168);
    } catch { return false; }
  }

  function isLoopbackHostName(h) {
    const s = String(h || '').toLowerCase().replace(/^\[|\]$/g, '');
    return s === 'localhost' || s === '::1' || s === '127.0.0.1' || s.startsWith('127.');
  }

  function hostForUrl(h) {
    const s = String(h || '');
    return s.includes(':') && !s.startsWith('[') ? '[' + s + ']' : s;
  }

  // 6 位码配对二维码使用的「手机可达地址」：公网地址 > 设备面独立端口 > 当前页面地址。
  // 默认（无 publicUrl / DEVICE_HOST）时与原公式逐字节一致：location.origin。
  function pairingOrigin() {
    const pub = String(S.publicUrl || '').trim().replace(/\/+$/, '');
    if (pub) return pub;
    if (S.deviceBindHost && S.devicePort && !isLoopbackHostName(S.deviceBindHost)) {
      return 'http://' + hostForUrl(S.deviceBindHost) + ':' + S.devicePort;
    }
    return location.origin.replace(/\/+$/, '');
  }

  function isLoopbackOrigin(u) {
    return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(u || '').replace(/\/+$/, ''));
  }

  function renderAddrHints(targetUrl) {
    const target = String(targetUrl || pairingOrigin());
    const loopback = isLoopbackOrigin(target);
    const text = loopback
      ? '当前地址是 ' + target.replace(/^https?:\/\//i, '') + '（本机回环），手机扫了连不上；按下方「一键分享」选设备面/局域网地址，或按接入说明用 DEVICE_HOST 重启后会自动换成手机可达地址。'
      : '手机访问地址：' + target;
    [$('#simpleAddrHint'), $('#pairAddrHint')].forEach((el) => {
      if (!el) return;
      el.hidden = false;
      el.textContent = text;
      el.classList.toggle('warn', loopback);
      el.classList.toggle('ok', !loopback);
    });
  }

  function safeApkUrlForHash(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    try {
      const u = new URL(s);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      if (u.username || u.password) return '';
      return s;
    } catch { return ''; }
  }

  // 候选地址严格按服务端真实绑定面生成（publicState 的 bindHost/bindPort/deviceBindHost/devicePort）：
  // 绝不为未监听的网卡 IP 或回环监听下的非回环 IP 伪造 http://<lanIp>:<管理端口> 死链接。
  function buildShareCandidates() {
    const out = [];
    const add = (url, label, kind = 'management') => {
      const u = String(url || '').replace(/\/+$/, '');
      if (u && !out.some((x) => x.url === u)) out.push({ url: u, label, kind });
    };
    const locOrigin = String(location.origin || '').replace(/\/+$/, '');
    const bind = String(S.bindHost || '').trim() || String(location.hostname || '127.0.0.1');
    const port = Number(S.bindPort) > 0 ? Number(S.bindPort) : (Number(location.port) || (location.protocol === 'https:' ? 443 : 80));
    const proto = location.protocol === 'https:' ? 'https:' : 'http:';
    const bindIsLoopback = isLoopbackHostName(bind);
    const bindIsAny = bind === '0.0.0.0' || bind === '::' || bind === '[::]';

    if (S.publicUrl) add(S.publicUrl, '自定义/公网入口（publicUrl，需反代已放行对应设备路径）：' + S.publicUrl.replace(/\/+$/, ''), 'management');

    if (bindIsLoopback) {
      // 管理面只绑回环：管理网页只对回环可达；不把任何 http://<非回环IP>:<管理端口> 放进候选
      if (locOrigin) add(locOrigin, (isLoopbackUrl(locOrigin) ? '当前管理页地址（回环，手机跨机连不上）：' : '当前管理页地址：') + locOrigin, 'management');
      if (!out.some((x) => x.kind === 'management')) {
        add(proto + '//' + hostForUrl(bind) + ':' + port, '本机回环管理页：' + proto + '//' + hostForUrl(bind) + ':' + port, 'management');
      }
    } else if (bindIsAny) {
      // HOST=0.0.0.0 / ::：管理面监听所有网卡，各非 127 网卡 IPv4 + 管理端口均真实可达
      if (locOrigin && !isLoopbackUrl(locOrigin)) add(locOrigin, '当前网页访问地址：' + locOrigin, 'management');
      if (Array.isArray(S.lanIps)) {
        for (const ip of S.lanIps) {
          if (/^\d{1,3}(\.\d{1,3}){3}$/.test(String(ip)) && !String(ip).startsWith('127.')) {
            add(proto + '//' + ip + ':' + port, '电脑局域网地址（已监听所有网卡）：' + proto + '//' + ip + ':' + port, 'management');
          }
        }
      }
      add(proto + '//127.0.0.1:' + port, '本机回环地址（仅本机预览/同机调试）：' + proto + '//127.0.0.1:' + port, 'management');
    } else {
      // 管理面只绑特定单个地址（如 HOST=192.168.10.6）：只把该绑定地址放进管理候选，不伪造其它网卡的同端口地址
      const boundUrl = proto + '//' + hostForUrl(bind) + ':' + port;
      add(boundUrl, '当前服务绑定地址（推荐）：' + boundUrl, 'management');
      if (locOrigin && !isLoopbackUrl(locOrigin) && locOrigin !== boundUrl) add(locOrigin, '当前网页访问地址：' + locOrigin, 'management');
      add(proto + '//127.0.0.1:' + port, '本机回环地址（单 IP 绑定下通常未监听，仅供核对）：' + proto + '//127.0.0.1:' + port, 'management');
    }

    // 独立设备面监听（D-07）：设备面真实地址带自己的 devicePort，与设备面 /connect.html 403 事实区分标注
    const dHost = String(S.deviceBindHost || '').trim();
    const dPort = Number(S.devicePort);
    if (dHost && Number.isFinite(dPort) && dPort > 0) {
      const dUrl = 'http://' + hostForUrl(dHost) + ':' + dPort;
      add(dUrl, '设备面直连端口（手机配对可达，不托管网页）：' + dUrl, 'device');
    }
    return out;
  }

  function shareCandidateRank(c) {
    if (c.kind === 'management' && c.url.startsWith('http://192.168.')) return 0;
    if (c.kind === 'management' && isPrivateHttpUrl(c.url)) return 1;
    if (c.kind === 'device' && isPrivateHttpUrl(c.url)) return 2;
    if (c.kind === 'management' && String(c.url).startsWith('https:') && !isLoopbackUrl(c.url)) return 3;
    if (c.kind === 'device' && !isLoopbackUrl(c.url)) return 4;
    if (!isLoopbackUrl(c.url)) return 5;
    return 6;
  }

  function renderShareCard() {
    if (!shareCard || !shareServerSelect || !shareSummaryText) return;
    const candidates = buildShareCandidates();
    const key = candidates.map((c) => c.url + ':' + c.kind).join('|');
    if (key !== lastShareOptionsKey) {
      lastShareOptionsKey = key;
      const prev = shareServerSelect.value;
      shareServerSelect.textContent = '';
      for (const c of candidates) {
        const opt = document.createElement('option');
        opt.value = c.url;
        opt.textContent = c.label;
        shareServerSelect.appendChild(opt);
      }
      if (shareSelectionManual && candidates.some((c) => c.url === prev)) {
        shareServerSelect.value = prev;
      } else if (candidates.length) {
        let best = candidates[0];
        let bestRank = shareCandidateRank(best);
        for (const c of candidates) {
          const r = shareCandidateRank(c);
          if (r < bestRank) { best = c; bestRank = r; }
        }
        shareServerSelect.value = best.url;
      }
    }
    const server = String(shareServerSelect.value || '').replace(/\/+$/, '');
    const selectedCand = candidates.find((c) => c.url === server);
    const isDevicePlane = Boolean(selectedCand && selectedCand.kind === 'device');
    const locMgmtOrigin = String(location.origin || '').replace(/\/+$/, '');
    shareState.server = server;
    shareState.ready = false;
    shareState.guideUrl = '';
    shareState.previewUrl = '';
    shareState.copyMode = isDevicePlane ? 'text' : 'link';
    shareState.deepLink = '';
    shareState.aiText = '';

    const apkUrl = safeApkUrlForHash(shareApkUrlInput ? shareApkUrlInput.value : '');
    let safetyLine = isLoopbackUrl(server)
      ? '⚠️ 警告：当前选中的是回环地址（127.0.0.1/localhost），普通手机点链接会连手机自己！想让同 Wi-Fi 手机连接，请在下拉框选择电脑的局域网地址或「设备面直连」地址；若下拉框里暂时没有，请设 DEVICE_HOST=<电脑局域网IP>（推荐）或 HOST=<电脑局域网IP> 重启服务。'
      : isPrivateHttpUrl(server)
        ? '提示：这是局域网 Wi-Fi 明文 HTTP 连接，仅限自家或可信办公网络（公网请配置 HTTPS）。'
        : (String(server).startsWith('https:') ? '连接方式：HTTPS 加密链路，可公网分享。' : '提示：该地址是非私网 HTTP 明文（如 169.254 链路本地地址），手机端安全策略可能拒绝连接，建议切换下拉框里的 192.168.x.x 地址。');
    if (isDevicePlane) {
      safetyLine += ' 当前选中独立设备面端口：手机配对/连接可用，但该端口按 D-07 白名单不开放 /connect.html 网页；请点「复制给豆包 / WorkBuddy 的配置文案」（或直接点「复制手机一键配对链接」）把配对文字发到手机，复制进 APP「从剪贴板粘贴并一键配对」。';
    }

    let summary = '';
    let modeText = '';
    let paramsObj = null;
    let hashQuery = '';
    let deepLink = '';

    if (qrMode === 'broker') {
      if (brokerPair.status === 'waiting' && brokerPair.secret && brokerPair.pairingId && brokerPair.expiresAt > Date.now()) {
        deepLink = 'phonefloat://pair?v=2&server=' + encodeURIComponent(server)
          + '&pairingId=' + brokerPair.pairingId + '&secret=' + brokerPair.secret + '&exp=' + brokerPair.expiresAt;
        const encServer = encodeURIComponent(server);
        const bytes = new TextEncoder().encode(deepLink).length;
        if (encServer.length <= 200 && bytes === 133 + encServer.length && bytes <= 333) {
          const leftSec = Math.max(0, Math.ceil((brokerPair.expiresAt - Date.now()) / 1000));
          modeText = 'V2 安全加密配对（一次性密钥）';
          paramsObj = { v: '2', server: server, pairingId: brokerPair.pairingId, secret: brokerPair.secret, exp: brokerPair.expiresAt };
          hashQuery = 'v=2&server=' + encServer + '&pairingId=' + brokerPair.pairingId + '&secret=' + brokerPair.secret + '&exp=' + brokerPair.expiresAt;
          summary = `分享模式：V2 安全加密配对 ｜ 服务器：${server} ｜ 一次性密钥剩余 ${leftSec} 秒有效（密钥只存在本页内存，不写网页 HTML）。`;
        } else {
          summary = '当前服务器地址编码后过长（超过 V2 二维码 333 字节限制），请换一个较短的局域网 IP 或 HTTPS 地址再分享。';
        }
      } else {
        summary = brokerPair.status === 'creating'
          ? '正在向服务器申请一次性安全配对凭据，请稍候 1 秒…'
          : '安全配对凭据尚未就绪或已失效（状态：' + brokerPair.status + '）。请点上方「刷新安全配对码」生成新的安全码后再分享（若服务端未开 PAIR_BROKER_HTTP=1，V2 不可用，可切回传统 6 位码）。';
      }
    } else {
      const expired = S.pairExpiresAt > 0 && Date.now() > S.pairExpiresAt;
      if (/^\d{6}$/.test(S.pairCode) && !expired) {
        deepLink = 'phonefloat://pair?server=' + encodeURIComponent(server) + '&code=' + S.pairCode;
        modeText = '传统 6 位临时配对码';
        paramsObj = { server: server, code: S.pairCode };
        hashQuery = 'v=1&server=' + encodeURIComponent(server) + '&code=' + S.pairCode;
        const expClock = S.pairExpiresAt ? new Date(S.pairExpiresAt).toLocaleTimeString() : '';
        summary = `分享模式：传统 6 位码配对 ｜ 服务器：${server} ｜ 配对码：${S.pairCode}${expClock ? '（' + expClock + ' 前有效）' : ''}`;
      } else {
        summary = '当前 6 位配对码已过期或尚未就绪，请先点上方「换一个配对码」生成新配对码后再分享。';
      }
    }

    if (deepLink && paramsObj) {
      shareState.deepLink = deepLink;
      if (apkUrl) hashQuery += '&apk=' + encodeURIComponent(apkUrl);
      // 预览页一律由管理员当前正在访问的管理页 origin 提供 HTML（管理员本机必可达），hash 里携带手机目标 server
      shareState.previewUrl = locMgmtOrigin + '/connect.html#' + hashQuery;
      shareState.guideUrl = isDevicePlane ? '' : (server + '/connect.html#' + hashQuery);
      shareState.ready = true;
      const serverDisplay = isLoopbackUrl(server) ? server + '（回环地址，仅 USB adb reverse/同机调试可用）' : server;
      const codeLine = paramsObj.code ? ('配对码：' + paramsObj.code + '\n') : '';
      const guideLine = (!isDevicePlane && shareState.guideUrl) ? ('一键配对引导页（手机浏览器点开）：' + shareState.guideUrl + '\n') : '';
      const apkLine = apkUrl ? ('APP 下载地址：' + apkUrl + '\n') : ('APP 下载页：https://github.com/kaixinzhang349-rgb/phonefloat/releases\n');
      const step2Lines = isDevicePlane
        ? [
          '2. 把本整段文字发到手机微信/QQ/文件传输助手，在手机上长按复制全文，再打开手机上的 PhoneFloat APP，点最上面的「从剪贴板粘贴并一键配对」：',
          '   （当前为设备面直连端口，不托管网页引导页，直接粘贴配对文字最快）',
          '3. APP 会识别出服务器地址与配对参数并弹出确认框，核对服务器是 ' + server + ' 后点「确认配对」，最后在系统设置里开启「PhoneFloat 手机端」无障碍服务。',
        ]
        : [
          '2. 用手机浏览器打开下面这个「一键配对引导页」，按页面大字提示点「打开 APP 自动配对」：',
          '   ' + shareState.guideUrl,
          '3. 若链接在聊天软件里点不开：先复制本整段文字，再打开手机上的 PhoneFloat APP，点最上面的「从剪贴板粘贴并一键配对」，核对弹窗地址后点确认。',
        ];
      shareState.aiText = [
        '【PhoneFloat 手机一键配置 · 直接转发给同事本人，或整段丢给豆包 / WorkBuddy 即可】',
        '',
        '一、给新手同事（按 1→2→3 操作即可）',
        '1. 若手机还没装 APP，先点这里下载安装：' + (apkUrl || 'https://github.com/kaixinzhang349-rgb/phonefloat/releases'),
        ...step2Lines,
        '',
        '二、给 AI 助手（豆包 / WorkBuddy 等）的说明（请严格按参数执行，勿自行改写）',
        '- 任务：协助用户把手机通过 PhoneFloat 连接到上述服务器（' + modeText + '）。',
        '- 服务器地址：' + serverDisplay,
        codeLine ? '- ' + codeLine.trimEnd('\n') : '- 模式：V2 一次性加密配对（无需手输 6 位码）',
        '- 参数 JSON（完整凭据参数，仅在用户主动确认配对时使用）：' + JSON.stringify(paramsObj),
        guideLine.trimEnd('\n') ? '- ' + guideLine.trimEnd('\n') : '',
        apkLine.trimEnd('\n') ? '- ' + apkLine.trimEnd('\n') : '',
        '- 直达 APP 协议：' + deepLink,
        '- 本段不含长期管理密码或长期设备令牌，只包含限时配对凭据（人工核对参数 JSON 即可）。',
        '- 如果你是有执行能力的助手（如 WorkBuddy）：可先请求 ' + server + '/health 验证服务在线（不带任何 token）；然后指导用户在手机 APP 上确认配对，或把上面「参数 JSON」+「直达 APP 协议」发给用户。不得替用户把地址改为公网明文 http。',
        '- 配对成功后必须提醒用户：在 Android 系统无障碍设置中开启「PhoneFloat 手机端」，否则无法执行滑屏/点击指令。',
        '',
        '三、' + safetyLine,
      ].filter((line) => line !== '').join('\n');
    }

    const sig = summary + '|' + safetyLine + '|' + String(shareState.ready) + '|' + shareState.copyMode;
    if (sig !== lastShareSummarySig) {
      lastShareSummarySig = sig;
      shareSummaryText.textContent = summary;
      if (shareHelpMsg) {
        shareHelpMsg.textContent = safetyLine;
        shareHelpMsg.style.color = isLoopbackUrl(server) ? '#b91c1c' : (isPrivateHttpUrl(server) ? '#b45309' : '#0f766e');
      }
    }
  }

  if (shareServerSelect) {
    shareServerSelect.addEventListener('change', () => {
      shareSelectionManual = true;
      renderShareCard();
    });
  }
  if (shareApkUrlInput) {
    shareApkUrlInput.addEventListener('input', () => renderShareCard());
  }
  const btnShareCopyLink = $('#btnShareCopyLink');
  const btnShareCopyAi = $('#btnShareCopyAi');
  const btnSharePreview = $('#btnSharePreview');
  if (btnShareCopyLink) {
    btnShareCopyLink.addEventListener('click', () => {
      renderShareCard();
      btnShareCopyLink.blur();
      if (!shareState.ready) { PF.toast('配对信息未就绪，请先按上方提示刷新配对码'); return; }
      if (shareState.copyMode === 'text') {
        if (!shareState.aiText) { PF.toast('配对文案未就绪，请稍后重试'); return; }
        void copyText(shareState.aiText, '设备面端口无引导网页，已复制配对文字；发到手机粘贴进 APP 即可');
        return;
      }
      if (!shareState.guideUrl) { PF.toast('配对信息未就绪，请先按上方提示刷新配对码'); return; }
      void copyText(shareState.guideUrl, '配对链接已复制，发给同事手机点开即可');
    });
  }
  if (btnShareCopyAi) {
    btnShareCopyAi.addEventListener('click', () => {
      renderShareCard();
      btnShareCopyAi.blur();
      if (!shareState.ready || !shareState.aiText) { PF.toast('配对信息未就绪，请先按上方提示刷新配对码'); return; }
      void copyText(shareState.aiText, '已复制配置文案，直接粘贴给同事或豆包/WorkBuddy');
    });
  }
  if (btnSharePreview) {
    btnSharePreview.addEventListener('click', () => {
      renderShareCard();
      btnSharePreview.blur();
      const previewTarget = shareState.previewUrl || shareState.guideUrl;
      if (!shareState.ready || !previewTarget) { PF.toast('配对信息未就绪，无法预览'); return; }
      window.open(previewTarget, '_blank', 'noopener');
    });
  }

  window.addEventListener('pagehide', () => {
    resetBrokerPair('idle', '');
    shareState.guideUrl = '';
    shareState.deepLink = '';
    shareState.aiText = '';
    shareState.ready = false;
  });
  renderShareCard();
  setInterval(renderShareCard, 1000);

  btnNewPair.addEventListener('click', () => { btnNewPair.blur(); PF.send({ type: 'newPairCode' }); });
  btnCopyPair.addEventListener('click', () => {
    btnCopyPair.blur();
    const url = pairingOrigin();
    const expireNote = S.pairExpiresAt ? '（10 分钟内有效，过期点「换一个」刷新）' : '（固定配对码）';
    const text = [
      'PhoneFloat 手机连接信息',
      '1) 在安卓手机上安装并打开 PhoneFloat App',
      '2) 点「扫码配对」扫二维码；或手动填写：',
      '   服务器地址：' + url,
      '   配对码：' + S.pairCode + expireNote,
      '3) 在手机弹窗点「确认配对并连接」，再在 App 里开启无障碍服务',
      '（用 iPhone 遥控：直接用 Safari 打开本控制台即可，无需安装 App）',
      '开发者模拟：node tools/sim-phone.mjs --server ' + url + ' --code ' + S.pairCode,
    ].join('\n');
    copyText(text, '配对信息已复制，发给手机后按 3 步操作');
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
  let editingMacroId = null;
  let pendingMacroSave = null;
  let macroSaveTimer = null;
  let macroSaveSeq = 0;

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
    macroList.innerHTML = S.macros.map((m, macroIndex) => {
      const running = mrun.running && mrun.id === m.id;
      const steps = Array.isArray(m.steps) ? m.steps : [];
      const preview = steps.slice(0, 3).map(describeStep).join(' → ') + (steps.length > 3 ? ' …' : '');
      const runLabel = running ? (mrun.cancelling ? ' · 停止中' : ` · ${mrun.index + 1}/${mrun.total}`) : '';
      return `<li class="macro-item ${running ? 'running' : ''}" data-id="${esc(m.id)}">
        <div class="macro-main"><b>${esc(m.name)}${runLabel}</b><small title="${esc(preview)}">${m.builtin ? '内置 · ' : ''}${steps.length} 步：${esc(preview)}</small></div>
        <div class="li-actions">
          <button class="macro-run" type="button" data-mact="run" aria-label="运行宏：${esc(m.name)}" ${mrun.running ? 'disabled' : ''}>运行</button>
          ${m.builtin || mrun.running ? '' : `<button type="button" data-mact="edit" aria-label="编辑宏：${esc(m.name)}" title="编辑名称与步骤">编辑</button>`}
          <details class="macro-more">
            <summary aria-label="更多操作：${esc(m.name)}">更多</summary>
            <div class="macro-more-menu">
              <button type="button" data-mact="up" aria-label="上移宏：${esc(m.name)}" ${macroIndex === 0 ? 'disabled' : ''}>↑ 上移</button>
              <button type="button" data-mact="down" aria-label="下移宏：${esc(m.name)}" ${macroIndex === S.macros.length - 1 ? 'disabled' : ''}>↓ 下移</button>
              <button type="button" data-mact="dup" aria-label="复制宏：${esc(m.name)}">复制</button>
              ${m.builtin ? '' : `<button class="danger" type="button" data-mact="del" aria-label="删除宏：${esc(m.name)}">删除</button>`}
            </div>
          </details>
        </div>
      </li>`;
    }).join('');
  }

  function renderRoutine() {
    renderAuto();
    const m = (S.routine && S.routine.macro) || { running: false };
    macroStatus.textContent = m.running
      ? `${m.cancelling ? '停止中' : '运行中'}：${m.name}（${m.index + 1}/${m.total}）`
      : '空闲';
    macroStatus.className = 'pill' + (m.running ? ' warn' : '');
    btnStopMacro.hidden = !m.running;
    btnStopMacro.disabled = Boolean(m.cancelling);
    btnStopMacro.textContent = m.cancelling ? '停止中…' : '停止宏';

    const active = S.devices.find((d) => d.id === S.activeDeviceId);
    let targetText = '当前目标：演示设备（Mock） · 仅模拟，不控制真机';
    let targetWarn = false;
    if (S.mode === 'adb') targetText = '当前目标：ADB 真机 · 运行前请确认';
    else if (S.mode === 'device' && m.running) {
      const bound = S.devices.find((d) => d.id === m.targetDeviceId);
      targetText = `运行目标：${bound ? bound.name : '原设备'} · 已锁定，剩余步骤不会换机`;
      targetWarn = !bound;
    } else if (S.mode === 'device') {
      targetText = active ? `当前目标：${active.name} · 运行前请确认` : '当前目标：未选择手机 · 请先到“设备”页选择';
      targetWarn = !active;
    }
    macroTargetHint.textContent = targetText;
    macroTargetHint.classList.toggle('warn', targetWarn);
    renderMacros();
  }

  function setMacroFormStatus(text, kind = '') {
    macroFormStatus.textContent = text || '';
    macroFormStatus.className = 'macro-form-status' + (kind ? ` ${kind}` : '');
  }

  function setMacroSavePending(pending, run = false) {
    macroFieldset.disabled = Boolean(pending);
    btnSaveMacro.textContent = pending && !run ? '保存中…' : (editingMacroId ? '保存修改' : '保存宏');
    btnRunDraft.textContent = pending && run ? '保存中…' : '保存并运行';
  }

  function clearPendingMacroSave() {
    if (macroSaveTimer) clearTimeout(macroSaveTimer);
    macroSaveTimer = null;
    pendingMacroSave = null;
  }

  function resetMacroDraft() {
    clearPendingMacroSave();
    editingMacroId = null;
    draftSteps = [];
    macroName.value = '';
    macroBuilderTitle.textContent = '新建宏（按顺序执行，每步可带等待）';
    btnCancelEdit.hidden = true;
    setMacroSavePending(false);
    setMacroFormStatus('');
    renderDraftSteps();
  }

  function beginMacroEdit(m) {
    if (!m || m.builtin || S.routine.macro.running || pendingMacroSave) return;
    editingMacroId = m.id;
    draftSteps = (m.steps || []).map((st) => ({ ...st }));
    macroName.value = m.name;
    macroBuilderTitle.textContent = `编辑宏：${m.name}`;
    btnCancelEdit.hidden = false;
    setMacroSavePending(false);
    setMacroFormStatus('');
    renderDraftSteps();
    macroName.focus();
    macroName.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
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
    const more = btn.closest('details');
    if (more) more.open = false;
    if (btn.dataset.mact === 'run') PF.send({ type: 'runMacro', id });
    else if (btn.dataset.mact === 'edit') beginMacroEdit(m);
    else if (btn.dataset.mact === 'dup') PF.send({ type: 'duplicateMacro', id });
    else if (btn.dataset.mact === 'up') PF.send({ type: 'moveMacro', id, dir: 'up' });
    else if (btn.dataset.mact === 'down') PF.send({ type: 'moveMacro', id, dir: 'down' });
    else if (btn.dataset.mact === 'del') {
      if (window.confirm(`删除宏「${m.name}」？`)) PF.send({ type: 'deleteMacro', id });
    }
  });

  macroList.addEventListener('toggle', (e) => {
    if (!e.target.open) return;
    $$('.macro-more[open]', macroList).forEach((d) => { if (d !== e.target) d.open = false; });
    requestAnimationFrame(() => {
      const menu = e.target.querySelector('.macro-more-menu');
      if (menu) menu.scrollIntoView({ block: 'nearest' });
    });
  }, true);
  document.addEventListener('click', (e) => {
    if (e.target.closest('.macro-more')) return;
    $$('.macro-more[open]', macroList).forEach((d) => { d.open = false; });
  });

  btnStopMacro.addEventListener('click', () => {
    btnStopMacro.blur();
    PF.send({ type: 'stopMacro' });
  });
  btnCancelEdit.addEventListener('click', () => { btnCancelEdit.blur(); resetMacroDraft(); });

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
    stepList.innerHTML = draftSteps.map((st, i) => `<li>
      <span>${i + 1}. ${esc(describeStep(st))}</span>
      <span class="li-actions">
        <button type="button" data-step="up" data-index="${i}" aria-label="上移第 ${i + 1} 步" ${i === 0 ? 'disabled' : ''}>↑</button>
        <button type="button" data-step="down" data-index="${i}" aria-label="下移第 ${i + 1} 步" ${i === draftSteps.length - 1 ? 'disabled' : ''}>↓</button>
        <button type="button" data-step="rm" data-index="${i}" aria-label="删除第 ${i + 1} 步">删除</button>
      </span>
    </li>`).join('');
    const waitMs = draftSteps.reduce((sum, st) => sum + (Number(st.waitMs) || 0), 0);
    const waitText = waitMs >= 1000 ? `${Number((waitMs / 1000).toFixed(1))} 秒` : `${waitMs} 毫秒`;
    macroDraftMeta.textContent = draftSteps.length ? `${draftSteps.length} 步 · 等待共 ${waitText}` : '0 步';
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
    const b = e.target.closest('button[data-step]');
    if (!b) return;
    const idx = Number(b.dataset.index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= draftSteps.length) return;
    const op = b.dataset.step;
    if (op === 'rm') draftSteps.splice(idx, 1);
    else if (op === 'up' && idx > 0) [draftSteps[idx - 1], draftSteps[idx]] = [draftSteps[idx], draftSteps[idx - 1]];
    else if (op === 'down' && idx < draftSteps.length - 1) [draftSteps[idx + 1], draftSteps[idx]] = [draftSteps[idx], draftSteps[idx + 1]];
    else return;
    renderDraftSteps();
  });

  function failPendingMacroSave(requestId, detail, toastText = '宏未保存，草稿已保留') {
    if (!pendingMacroSave || pendingMacroSave.requestId !== requestId) return;
    clearPendingMacroSave();
    setMacroSavePending(false);
    setMacroFormStatus(detail, 'error');
    PF.toast(toastText);
  }

  function submitMacro(run) {
    if (pendingMacroSave) return;
    const name = macroName.value.trim().slice(0, 30);
    if (!name) {
      setMacroFormStatus('先给宏起个名字；已添加的步骤仍在编辑器中', 'error');
      PF.toast('先给宏起个名字');
      macroName.focus();
      return;
    }
    if (!draftSteps.length) {
      setMacroFormStatus('至少添加一个步骤后再保存', 'error');
      PF.toast('至少添加一个步骤');
      return;
    }
    const requestId = `macro-${Date.now()}-${++macroSaveSeq}`;
    const macro = { name, steps: draftSteps.map((st) => ({ ...st })) };
    if (editingMacroId) macro.id = editingMacroId;
    pendingMacroSave = { requestId, run: Boolean(run), wasEditing: Boolean(editingMacroId) };
    setMacroSavePending(true, Boolean(run));
    setMacroFormStatus('正在保存…服务端确认前不会清空当前草稿', 'pending');
    if (!PF.isSocketOpen()) {
      failPendingMacroSave(requestId, '连接已断开，宏尚未提交；请重连后再试，当前草稿已保留');
      return;
    }
    try {
      PF.send({ type: 'saveMacro', macro, run: Boolean(run), clientCommandId: requestId });
    } catch {
      failPendingMacroSave(requestId, '提交失败，宏尚未发送；请重试，当前草稿已保留');
      return;
    }
    macroSaveTimer = setTimeout(() => {
      failPendingMacroSave(
        requestId,
        '保存确认超时：请先看宏列表是否已出现，再决定是否重试；当前草稿已保留',
        '保存状态未确认，草稿已保留',
      );
    }, 8000);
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
    if (typeof msg.brokerHttpEnabled === 'boolean') S.brokerHttpEnabled = msg.brokerHttpEnabled;
    if (Array.isArray(msg.lanIps)) S.lanIps = msg.lanIps;
    if (typeof msg.bindHost === 'string') S.bindHost = msg.bindHost;
    if (Number.isFinite(Number(msg.bindPort)) && Number(msg.bindPort) > 0) S.bindPort = Number(msg.bindPort);
    if (typeof msg.deviceBindHost === 'string') S.deviceBindHost = msg.deviceBindHost;
    if ('devicePort' in msg) S.devicePort = Number(msg.devicePort) > 0 ? Number(msg.devicePort) : null;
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
    renderShareCard();
  }

  PF.onServer = (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'hello' || msg.type === 'state') { applyState(msg); return; }
    if (msg.type === 'macroSaveAck') {
      if (!pendingMacroSave || msg.clientCommandId !== pendingMacroSave.requestId) return;
      const done = { ...pendingMacroSave };
      if (!msg.ok) {
        failPendingMacroSave(done.requestId, msg.detail || '保存失败；当前草稿已保留，请调整后重试');
        return;
      }
      const text = done.run
        ? (msg.runAccepted ? `${done.wasEditing ? '修改已保存' : '宏已保存'}，开始运行` : '宏已保存；已有宏运行中，本次未自动运行')
        : (done.wasEditing ? '修改已保存' : '宏已保存');
      resetMacroDraft();
      setMacroFormStatus(text, 'success');
      PF.toast(text);
      return;
    }
    if (msg.type === 'pair') {
      S.pairCode = msg.code || S.pairCode;
      S.pairExpiresAt = Number(msg.expiresAt) || 0;
      renderPair();
      renderShareCard();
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
      : '还没连上手机：用手机 App 扫右侧二维码（或输入 6 位配对码），在手机弹窗点「确认配对并连接」；未连接时按钮只做演示。';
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
