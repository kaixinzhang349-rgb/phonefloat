(() => {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* 演示数据：模拟一屏短视频信息流（页面上的手机画面就是它）             */
  /* ------------------------------------------------------------------ */

  const ITEM_MS = 14000;

  const FEED = [
    {
      author: '夜航船',
      badge: '深夜 23:40 · 南山',
      desc: '加班到写字楼只剩一半灯，抬头看了一眼，今晚的云被城市染成了紫色。',
      music: '原声 · 夜航船',
      likes: 1283,
      comments: '3821',
      g1: '#0a1238', g2: '#3b1b74', g3: '#f0668a', accent: '#ffd166',
    },
    {
      author: '一颗拿铁',
      badge: '上午 09:15 · 街角咖啡馆',
      desc: '周三的续命水。拉花不算完美，但第一口下去，今天可以开始了。',
      music: '原声 · 一颗拿铁',
      likes: 342,
      comments: '906',
      g1: '#2a1608', g2: '#8a4b1f', g3: '#f2b56b', accent: '#7be0c0',
    },
    {
      author: '山海之间',
      badge: '傍晚 18:52 · 梅里雪山',
      desc: '等了一个小时，云就散开了三十秒。日照金山，确实值得。',
      music: '原声 · 山海之间',
      likes: 2860,
      comments: '1.2万',
      g1: '#1c0f3a', g2: '#8c355f', g3: '#ff9a5a', accent: '#ffe28a',
    },
    {
      author: '桌搭研究所',
      badge: '下午 14:20 · 工位',
      desc: '桌面只留三样东西：一杯水、一台电脑、一部手机。浮窗放在角落，消息和短视频都不再打断工作。',
      music: '原声 · 桌搭研究所',
      likes: 674,
      comments: '1524',
      g1: '#06222e', g2: '#0e4d5c', g3: '#4fd8c4', accent: '#ffd166',
    },
  ];

  const ICONS = {
    heart: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 21.2 10.7 20C5.6 15.5 2.6 12.9 2.6 9.6 2.6 7 4.7 5 7.3 5c1.6 0 3.1.7 4.2 2 1.1-1.3 2.6-2 4.2-2 2.6 0 4.7 2 4.7 4.6 0 3.3-3 5.9-8.1 10.4L12 21.2z"/></svg>',
    comment: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M21 11.5c0 4.1-4 7.5-9 7.5-1 0-2-.1-2.9-.4L4 21l1.3-4.1C3.9 15.5 3 13.6 3 11.5 3 7.4 7 4 12 4s9 3.4 9 7.5z"/></svg>',
    share: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 3 10.5 13.5"/><path d="M21 3l-6.4 18-4.1-7.5L3 9.4 21 3z"/></svg>',
  };

  const $ = (sel, root = document) => root.querySelector(sel);
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n));

  function formatCount(n) {
    if (n >= 10000) {
      const w = n / 10000;
      return (w >= 10 ? w.toFixed(0) : w.toFixed(1).replace(/\.0$/, '')) + '万';
    }
    return String(n);
  }

  /* ------------------------------------------------------------------ */
  /* DOM 引用                                                            */
  /* ------------------------------------------------------------------ */

  const stage = $('#stage');
  const phoneEl = $('#phone');
  const feed = $('#feed');
  const feedTrack = $('#feedTrack');
  const toastEl = $('#toast');
  const volumeHud = $('#volumeHud');
  const hudFill = $('#hudFill');
  const hudNum = $('#hudNum');
  const volRange = $('#volRange');
  const volFill = $('#volFill');
  const volNum = $('#volNum');
  const volUp = $('#volUp');
  const volDown = $('#volDown');
  const logList = $('#logList');
  const connDot = $('#connDot');
  const connLabel = $('#connLabel');
  const modeBadge = $('#modeBadge');
  const deviceShell = $('#deviceShell');
  const floatHost = $('#floatHost');
  const btnFloat = $('#btnFloat');
  const btnFloatLabel = $('#btnFloatLabel');
  const btnFloatSide = $('#btnFloatSide');
  const btnFocus = $('#btnFocus');
  const btnBack = $('#btnBack');
  const btnHome = $('#btnHome');
  const embedInput = $('#embedInput');
  const embedLayer = $('#embedLayer');
  const embedFrame = $('#embedFrame');
  const embedApply = $('#embedApply');
  const embedClear = $('#embedClear');

  /* ------------------------------------------------------------------ */
  /* 状态                                                                */
  /* ------------------------------------------------------------------ */

  const state = {
    index: 0,
    volume: 8,
    maxVolume: 15,
    paused: false,
    dragging: false,
    progress: 0,
    embedUrl: '',
    stealth: false,
  };

  const liked = new Set();
  let socket = null;
  let wsRetry = null;

  /* ------------------------------------------------------------------ */
  /* 渲染信息流                                                          */
  /* ------------------------------------------------------------------ */

  feedTrack.innerHTML = FEED.map((it, i) => `
    <article class="feed-item" data-i="${i}" style="--g1:${it.g1};--g2:${it.g2};--g3:${it.g3};--accent:${it.accent}">
      <div class="scene">
        <span class="orb orb-a"></span>
        <span class="orb orb-b"></span>
        <span class="orb orb-c"></span>
      </div>
      <span class="scene-badge">${it.badge}</span>
      <div class="video-side">
        <div class="avatar"><span class="avatar-plus">+</span></div>
        <button class="side-act like" type="button" data-act="like" data-i="${i}" aria-label="点赞">
          ${ICONS.heart}<em>${formatCount(it.likes)}</em>
        </button>
        <button class="side-act" type="button" data-act="comment" data-i="${i}" aria-label="评论">
          ${ICONS.comment}<em>${it.comments}</em>
        </button>
        <button class="side-act" type="button" data-act="share" data-i="${i}" aria-label="分享">
          ${ICONS.share}<em>分享</em>
        </button>
        <div class="disc"></div>
      </div>
      <div class="video-meta">
        <div class="author">@${it.author}</div>
        <p class="caption">${it.desc}</p>
        <div class="music">♫ ${it.music}</div>
      </div>
      <div class="progress"><i></i></div>
    </article>
  `).join('');

  const itemEls = Array.from(feed.querySelectorAll('.feed-item'));

  /* ------------------------------------------------------------------ */
  /* 提示、日志                                                          */
  /* ------------------------------------------------------------------ */

  let toastTimer = 0;
  let globalToastTimer = 0;
  function toast(text) {
    toastEl.textContent = text;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 1300);
    // 场景首页 / 未展开高级面板时，经典手机区域不可见：同步在页面底部弹出全局提示，
    // 保证「复制配对信息」「换配对码」等操作有真实可见反馈。
    if (!toastEl.offsetParent) {
      let g = document.getElementById('pfGlobalToast');
      if (!g) {
        g = document.createElement('div');
        g.id = 'pfGlobalToast';
        g.className = 'pf-global-toast';
        g.setAttribute('role', 'status');
        g.setAttribute('aria-live', 'polite');
        document.body.appendChild(g);
      }
      g.textContent = text;
      g.classList.add('show');
      clearTimeout(globalToastTimer);
      globalToastTimer = setTimeout(() => g.classList.remove('show'), 2200);
    }
  }

  function log(text, isError = false) {
    const li = document.createElement('li');
    if (isError) li.className = 'err';
    const span = document.createElement('span');
    span.textContent = text;
    const time = document.createElement('time');
    const d = new Date();
    time.textContent = [d.getHours(), d.getMinutes(), d.getSeconds()]
      .map((n) => String(n).padStart(2, '0'))
      .join(':');
    li.append(span, time);
    logList.prepend(li);
    while (logList.children.length > 10) logList.lastElementChild.remove();
  }

  /* ------------------------------------------------------------------ */
  /* 本地服务连接（/ws）                                                 */
  /* ------------------------------------------------------------------ */

  function setConn(status, text) {
    connDot.dataset.state = status;
    connLabel.textContent = text;
  }

  function sendCmd(action, payload = {}) {
    if (socket && socket.readyState === 1) {
      socket.send(JSON.stringify({ type: 'cmd', action, ...payload }));
    }
  }

  function handleServer(msg) {
    if (!msg || typeof msg !== 'object') return;
    try {
      if (window.PF && typeof window.PF.onServer === 'function') window.PF.onServer(msg);
    } catch (e) { /* 扩展钩子不影响主流程 */ }
    try {
      window.dispatchEvent(new CustomEvent('pf:message', { detail: msg }));
    } catch (e) { /* 多订阅者事件分发不影响主流程 */ }

    if (msg.type === 'hello') {
      if (typeof msg.volume === 'number') {
        state.volume = msg.volume;
        if (typeof msg.maxVolume === 'number') state.maxVolume = msg.maxVolume;
        renderVolume();
      }
      modeBadge.textContent = msg.mode === 'adb' ? 'ADB 真机' : msg.mode === 'device' ? '联网设备' : '演示模式';
      log(`已连接：${msg.device || '本地服务'}（${msg.mode === 'adb' ? 'ADB' : msg.mode === 'device' ? '联网设备' : 'Mock'}）`);
      return;
    }

    if (msg.type === 'state') {
      if (typeof msg.volume === 'number') {
        const changed = msg.volume !== state.volume;
        state.volume = msg.volume;
        if (typeof msg.maxVolume === 'number') state.maxVolume = msg.maxVolume;
        renderVolume();
        if (changed) showVolumeHud();
      }
      return;
    }

    if (msg.type === 'ack' && !msg.ok) {
      log(`失败：${msg.action}${msg.detail ? ' · ' + msg.detail : ''}`, true);
      if (msg.executionStatus === 'UNKNOWN') {
        toast('结果未知：手机可能已执行，请确认手机状态后再决定是否重试（未自动重发）');
      } else {
        toast(msg.detail || '指令执行失败');
      }
    }
  }

  let connectSeq = 0;
  // 仅非回环绑定（如 HOST=192.168.x.x）时浏览器拿不到免 token ticket，由管理员显式输入 apiToken 换取一次性 ticket；
  // token 只保存在当前标签页 sessionStorage 与内存，绝不写入 DOM innerHTML/属性或 localStorage。
  let bootstrapApiToken = '';
  try { bootstrapApiToken = sessionStorage.getItem('pf_admin_bootstrap_token') || ''; } catch { bootstrapApiToken = ''; }

  function hideAdminAuthGate() {
    const el = document.getElementById('pfAdminAuthGate');
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }

  function resetAdminAuthGate() {
    const errEl = document.getElementById('pfAdminAuthErr');
    if (errEl && !errEl.dataset.kind) errEl.textContent = '';
    const btn = document.getElementById('pfAdminAuthSubmit');
    if (btn) { btn.disabled = false; btn.textContent = '验证并连接'; }
    const input = document.getElementById('pfAdminAuthTokenInput');
    if (input) input.disabled = false;
  }

  function setAdminGateError(text, kind = 'error') {
    const errEl = document.getElementById('pfAdminAuthErr');
    if (!errEl) return;
    errEl.textContent = text || '';
    errEl.dataset.kind = text ? kind : '';
  }

  function showAdminAuthGate(errMsg) {
    let gate = document.getElementById('pfAdminAuthGate');
    if (gate) {
      resetAdminAuthGate();
      if (errMsg) setAdminGateError(errMsg, 'error');
      const input = document.getElementById('pfAdminAuthTokenInput');
      if (input) input.focus();
      return;
    }
    gate = document.createElement('div');
    gate.id = 'pfAdminAuthGate';
    gate.className = 'pf-gate';
    gate.setAttribute('role', 'dialog');
    gate.setAttribute('aria-modal', 'true');
    gate.setAttribute('aria-labelledby', 'pfAdminAuthTitle');
    gate.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') ev.stopPropagation(); });

    const card = document.createElement('div');
    card.className = 'pf-gate-card';

    const badge = document.createElement('span');
    badge.className = 'pf-gate-badge';
    badge.textContent = '仅首次需要 · 本机访问免输';

    const h = document.createElement('h3');
    h.id = 'pfAdminAuthTitle';
    h.className = 'pf-gate-title';
    h.textContent = '连接管理控制台';

    const lead = document.createElement('p');
    lead.className = 'pf-gate-lead';
    lead.textContent = '你正在通过局域网地址打开控制台。为保护手机控制权，需要先验证管理令牌（apiToken）；验证通过后本标签页免重输。';

    const ol = document.createElement('ol');
    ol.className = 'pf-gate-steps';
    const steps = [
      [['打开令牌文件：在运行服务的电脑上，找到项目目录里的 ', 0], ['data/config.json', 1]],
      [['复制令牌：找到 ', 0], ['"apiToken"', 1], [' 字段，复制 ', 0], ['pf_ 开头', 1], [' 的整串字符', 0]],
      [['粘贴并连接：粘到下方输入框，点「验证并连接」即可进入控制台', 0]],
    ];
    steps.forEach((parts, i) => {
      const li = document.createElement('li');
      const num = document.createElement('span');
      num.className = 'pf-gate-stepnum';
      num.textContent = String(i + 1);
      const txt = document.createElement('span');
      txt.className = 'pf-gate-steptext';
      parts.forEach(([t, isCode]) => {
        if (isCode) {
          const c = document.createElement('code');
          c.textContent = t;
          txt.appendChild(c);
        } else {
          txt.appendChild(document.createTextNode(t));
        }
      });
      li.append(num, txt);
      ol.appendChild(li);
    });

    const field = document.createElement('div');
    field.className = 'pf-gate-field';
    const label = document.createElement('label');
    label.className = 'pf-gate-label';
    label.setAttribute('for', 'pfAdminAuthTokenInput');
    label.textContent = '管理令牌 apiToken';
    const row = document.createElement('div');
    row.className = 'pf-gate-input-row';
    const input = document.createElement('input');
    input.id = 'pfAdminAuthTokenInput';
    input.type = 'password';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = '粘贴 pf_ 开头的令牌';
    input.setAttribute('aria-describedby', 'pfAdminAuthErr');
    const eye = document.createElement('button');
    eye.id = 'pfAdminAuthToggle';
    eye.type = 'button';
    eye.className = 'pf-gate-eye';
    eye.textContent = '显示';
    eye.setAttribute('aria-label', '显示或隐藏令牌');
    eye.setAttribute('aria-pressed', 'false');
    eye.addEventListener('click', () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      eye.textContent = show ? '隐藏' : '显示';
      eye.setAttribute('aria-pressed', show ? 'true' : 'false');
      input.focus();
    });
    row.append(input, eye);
    field.append(label, row);

    const errEl = document.createElement('div');
    errEl.id = 'pfAdminAuthErr';
    errEl.className = 'pf-gate-err';
    errEl.setAttribute('role', 'alert');
    errEl.textContent = errMsg || '';

    const btn = document.createElement('button');
    btn.id = 'pfAdminAuthSubmit';
    btn.type = 'button';
    btn.className = 'pf-gate-submit';
    btn.textContent = '验证并连接';

    const submit = () => {
      if (btn.disabled) return;
      const tok = String(input.value || '').replace(/[\s\u200b-\u200d\ufeff]/g, '');
      if (!tok) {
        setAdminGateError('请先粘贴 apiToken（在 data/config.json 里，pf_ 开头）', 'error');
        input.focus();
        return;
      }
      errEl.textContent = '';
      errEl.dataset.kind = '';
      input.value = '';
      bootstrapApiToken = tok;
      try { sessionStorage.setItem('pf_admin_bootstrap_token', tok); } catch { /* ignore */ }
      btn.disabled = true;
      btn.textContent = '正在验证…';
      input.disabled = true;
      setConn('connecting', '正在验证管理令牌…');
      connect();
    };
    btn.addEventListener('click', submit);
    input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') submit(); });
    input.addEventListener('input', () => {
      const raw = String(input.value || '').trim();
      if (raw && !raw.startsWith('pf_')) {
        setAdminGateError('格式提醒：apiToken 以 pf_ 开头，请检查是否复制完整。', 'warn');
      } else if (errEl.dataset.kind !== 'error') {
        setAdminGateError('', '');
      }
    });

    const tip = document.createElement('details');
    tip.className = 'pf-gate-tip';
    const sum = document.createElement('summary');
    sum.textContent = '同 Wi-Fi 手机配对更推荐的做法';
    const tipP = document.createElement('p');
    tipP.textContent = '保持默认 HOST=127.0.0.1 不变，另设 DEVICE_HOST=<电脑局域网IP>（可加固定 DEVICE_PORT）后重启服务。管理页仍只限本机访问，手机走独立设备面端口配对，局域网里其他人打不开控制台。';
    tip.append(sum, tipP);

    const foot = document.createElement('p');
    foot.className = 'pf-gate-foot';
    foot.textContent = '令牌只保存在当前标签页，关闭即清除；不会写入浏览器本地存储或上传。';

    card.append(badge, h, lead, ol, field, errEl, btn, tip, foot);
    gate.appendChild(card);
    document.body.appendChild(gate);
    setTimeout(() => { try { input.focus(); } catch { /* ignore */ } }, 60);
  }

  function scheduleReconnect(delayMs = 2500) {
    clearTimeout(wsRetry);
    if (document.visibilityState === 'hidden') return;
    wsRetry = setTimeout(connect, delayMs);
  }

  function suspendConnection(text) {
    ++connectSeq; // 使尚未完成的 ticket 请求与旧 socket 回调失效
    clearTimeout(wsRetry);
    const previous = socket;
    socket = null;
    if (previous && (previous.readyState === 0 || previous.readyState === 1)) {
      try { previous.close(); } catch { /* ignore */ }
    }
    if (text) setConn('offline', text);
  }

  function resumeConnection() {
    if (document.visibilityState === 'hidden' || location.protocol === 'file:' || !location.host) return;
    connect();
  }

  function connect() {
    const previous = socket;
    socket = null;
    const seq = ++connectSeq;
    clearTimeout(wsRetry);
    if (previous && (previous.readyState === 0 || previous.readyState === 1)) {
      try { previous.close(); } catch { /* ignore */ }
    }
    if (location.protocol === 'file:' || !location.host) {
      setConn('offline', '本地演示（无后端）');
      modeBadge.textContent = '离线';
      return;
    }

    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    setConn('connecting', '正在连接本地服务…');

    // D-03：/ws 需鉴权。同源页面先申请一次性短时 ticket，再携带 ticket 建立 WS。
    const ticketHeaders = bootstrapApiToken ? { 'x-api-token': bootstrapApiToken } : {};
    fetch('/api/ws-ticket', { method: 'POST', cache: 'no-store', headers: ticketHeaders })
      .then((r) => {
        if (r.ok) return r.json();
        const e = new Error('ticket http ' + r.status);
        if (r.status === 401 || r.status === 403) e.authRequired = true;
        throw e;
      })
      .then((d) => {
        if (seq !== connectSeq || !d || !d.ticket) return;
        let ws;
        try {
          ws = new WebSocket(`${proto}://${location.host}/ws?ticket=${encodeURIComponent(d.ticket)}`);
        } catch {
          setConn('offline', '本地演示（无后端）');
          clearTimeout(wsRetry);
          scheduleReconnect();
          return;
        }

        ws.onopen = () => {
          if (seq !== connectSeq) { try { ws.close(); } catch { /* ignore */ } return; }
          socket = ws;
          hideAdminAuthGate();
          setConn('online', '已连接本地服务');
          ws.send(JSON.stringify({ type: 'hello' }));
        };

        ws.onmessage = (ev) => {
          let msg;
          try { msg = JSON.parse(ev.data); } catch { return; }
          handleServer(msg);
        };

        ws.onclose = () => {
          if (seq !== connectSeq) return;
          if (socket === ws) socket = null;
          setConn('offline', '后端已断开 · 本地演示中');
          clearTimeout(wsRetry);
          scheduleReconnect();
        };

        ws.onerror = () => { /* 随后触发 onclose */ };
      })
      .catch((err) => {
        if (seq !== connectSeq) return;
        if (err && err.authRequired) {
          // 非回环来源未通过 D-03：停止每 2.5s 空转重试，改为等待管理员输入 apiToken（不放宽任何服务端校验）
          const hadToken = Boolean(bootstrapApiToken);
          if (hadToken) {
            bootstrapApiToken = '';
            try { sessionStorage.removeItem('pf_admin_bootstrap_token'); } catch { /* ignore */ }
          }
          setConn('offline', '需要管理令牌（apiToken）验证');
          showAdminAuthGate(hadToken ? '刚才的令牌无效或已轮换，请重新粘贴正确的 apiToken。' : '');
          return;
        }
        resetAdminAuthGate();
        setConn('offline', '后端未连接 · 本地演示中');
        clearTimeout(wsRetry);
        scheduleReconnect();
      });
  }

  // Safari 在后台会冻结计时器并可能保留一个看似 OPEN、实际已失效的 WebSocket。
  // 回到前台时主动建立新连接；只重新握手与同步状态，绝不自动重发控制指令。
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') suspendConnection('页面已切到后台 · 返回后自动重连');
    else resumeConnection();
  });
  window.addEventListener('pagehide', () => suspendConnection('页面已暂停 · 返回后自动重连'));
  window.addEventListener('pageshow', (event) => { if (event.persisted) resumeConnection(); });
  window.addEventListener('offline', () => suspendConnection('网络已断开 · 恢复后自动重连'));
  window.addEventListener('online', resumeConnection);

  /* ------------------------------------------------------------------ */
  /* 信息流：索引、拖拽、滑动                                            */
  /* ------------------------------------------------------------------ */

  function endDragClass() {
    // 先移除 dragging（恢复 transition），强制一次布局，后续 transform 才会产生过渡动画
    feed.classList.remove('dragging');
    void feed.offsetWidth;
  }

  function layoutItems(offsetPx = 0) {
    itemEls.forEach((el, i) => {
      el.style.transform = `translateY(calc(${(i - state.index) * 100}% + ${offsetPx}px))`;
    });
  }

  function commitIndex(n) {
    const next = clamp(n, 0, FEED.length - 1);
    state.index = next;
    state.progress = 0;
    endDragClass();
    itemEls.forEach((el, i) => {
      el.classList.toggle('active', i === next);
      el.style.transform = `translateY(${(i - next) * 100}%)`;
      const bar = el.querySelector('.progress i');
      if (bar) bar.style.width = '0%';
    });
  }

  function snapBack() {
    endDragClass();
    layoutItems(0);
  }

  /** 切换到上一条 / 下一条；越界时回弹并提示 */
  function stepTo(delta) {
    const target = state.index + delta;
    if (target < 0) {
      toast('已经是第一条');
      snapBack();
      return false;
    }
    if (target > FEED.length - 1) {
      toast('已经是最后一条');
      snapBack();
      return false;
    }
    commitIndex(target);
    return true;
  }

  function sendSwipe(dir) {
    sendCmd('swipe', { dir });
    log(dir === 'up' ? '上滑 → 下一条' : '下滑 → 上一条');
  }

  function togglePause() {
    state.paused = !state.paused;
    phoneEl.classList.toggle('paused', state.paused);
    feed.classList.toggle('paused', state.paused);
    toast(state.paused ? '已暂停 · 单击继续' : '继续播放');
  }

  /**
   * 老板键：一键把手机画面盖成「周报汇总.xlsx」，冻结播放并停掉手势。
   * 再按一次恢复。桌面端同时隐藏侧栏与控制台外框，看起来只是一张表格预览。
   */
  function setStealth(on) {
    state.stealth = Boolean(on);
    phoneEl.classList.toggle('stealth', state.stealth);
    deviceShell.classList.toggle('is-stealth', state.stealth);
    document.body.classList.toggle('stealth-mode', state.stealth);
    if (state.stealth) {
      volumeHud.classList.remove('show');
      toastEl.classList.remove('show');
      if (drag) {
        drag = null;
        state.dragging = false;
        snapBack();
      }
    }
  }

  function toggleStealth() {
    setStealth(!state.stealth);
  }

  function handleStageTap(e) {
    const rect = phoneEl.getBoundingClientRect();
    const x = clamp((e.clientX - rect.left) / rect.width, 0, 1);
    const y = clamp((e.clientY - rect.top) / rect.height, 0, 1);
    togglePause();
    sendCmd('tap', { x: Number(x.toFixed(3)), y: Number(y.toFixed(3)) });
    log(`轻点画面 (${Math.round(x * 100)}%, ${Math.round(y * 100)}%)`);
  }

  function goBack() {
    toast('← 返回上一级');
    sendCmd('back');
    log('返回');
  }

  function goHome() {
    toast('主页');
    sendCmd('home');
    log('主页');
    if (state.index !== 0) commitIndex(0);
    if (state.paused) togglePause();
  }

  /* ------ 指针手势 ------ */

  let drag = null;

  stage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return; // 右键交给 contextmenu
    if (state.stealth) return; // 伪装模式下不响应
    if (state.embedUrl) return; // 嵌入真实投屏时由 iframe 自己接管
    if (e.target.closest('button, input, iframe, .embed-layer')) return;

    drag = {
      id: e.pointerId,
      x0: e.clientX,
      y0: e.clientY,
      t0: performance.now(),
      dy: 0,
      lastY: e.clientY,
      lastT: performance.now(),
      vy: 0,
      moved: false,
    };
    state.dragging = true;
    feed.classList.add('dragging');
    try { stage.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });

  stage.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const now = performance.now();
    const dy = e.clientY - drag.y0;
    const dt = Math.max(1, now - drag.lastT);
    drag.vy = (e.clientY - drag.lastY) / dt; // px / ms，正值为向下
    drag.lastY = e.clientY;
    drag.lastT = now;
    drag.dy = dy;
    if (Math.abs(dy) > 6) drag.moved = true;
    if (!drag.moved) return;

    let offset = dy;
    const atTop = state.index === 0 && dy > 0;
    const atBottom = state.index === FEED.length - 1 && dy < 0;
    if (atTop || atBottom) offset = dy * 0.32; // 越界阻尼
    layoutItems(offset);
  });

  function finishPointer(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    state.dragging = false;

    if (!d.moved) {
      endDragClass();
      layoutItems(0);
      handleStageTap(e);
      return;
    }

    const h = stage.clientHeight || 1;
    const dist = Math.abs(d.dy);
    const far = dist > h * 0.14;
    const fast = Math.abs(d.vy) > 0.55 && dist > 24;

    if (far || fast) {
      if (d.dy < 0) {
        // 指针向上拖 → 信息流向上走 → 下一条
        if (stepTo(1)) sendSwipe('up');
      } else {
        if (stepTo(-1)) sendSwipe('down');
      }
    } else {
      snapBack();
    }
  }

  stage.addEventListener('pointerup', finishPointer);
  stage.addEventListener('pointercancel', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag = null;
    state.dragging = false;
    snapBack();
  });

  /* ------ 滚轮翻页 ------ */

  let wheelAccum = 0;
  let wheelLockUntil = 0;

  stage.addEventListener('wheel', (e) => {
    if (state.stealth || state.embedUrl) return;
    e.preventDefault();
    const now = performance.now();
    if (now < wheelLockUntil) return;
    wheelAccum += e.deltaY;
    if (Math.abs(wheelAccum) < 36) return;
    const dir = wheelAccum > 0 ? 1 : -1; // 向下滚 → 下一条
    wheelAccum = 0;
    wheelLockUntil = now + 420;
    if (stepTo(dir)) {
      if (dir === 1) sendSwipe('up');
      else sendSwipe('down');
    }
  }, { passive: false });

  /* ------ 右键返回 ------ */

  stage.addEventListener('contextmenu', (e) => {
    if (state.stealth || state.embedUrl) return;
    e.preventDefault();
    goBack();
  });

  /* ------ 信息流里的点赞 / 评论 / 分享 ------ */

  feedTrack.addEventListener('click', (e) => {
    const btn = e.target.closest('.side-act');
    if (!btn) return;
    e.stopPropagation();
    const act = btn.dataset.act;
    const i = Number(btn.dataset.i);
    if (!Number.isInteger(i) || !FEED[i]) return;

    if (act === 'like') {
      const on = !liked.has(i);
      if (on) liked.add(i); else liked.delete(i);
      btn.classList.toggle('liked', on);
      const em = btn.querySelector('em');
      if (em) em.textContent = formatCount(FEED[i].likes + (on ? 1 : 0));
      log(on ? `点赞第 ${i + 1} 条` : `取消点赞第 ${i + 1} 条`);
    } else if (act === 'comment') {
      toast('评论面板（演示）');
      log('打开评论（演示）');
    } else if (act === 'share') {
      toast('已复制链接（演示）');
      log('分享（演示）');
    }
  });

  /* ------ 自动播放进度 ------ */

  let lastTick = performance.now();

  setInterval(() => {
    const now = performance.now();
    const dt = Math.min(2000, now - lastTick);
    lastTick = now;
    if (state.paused || state.dragging || state.embedUrl || state.stealth) return;

    state.progress += dt;
    const ratio = Math.min(1, state.progress / ITEM_MS);
    const bar = itemEls[state.index] && itemEls[state.index].querySelector('.progress i');
    if (bar) bar.style.width = (ratio * 100).toFixed(1) + '%';

    if (ratio >= 1) {
      // 演示用的无限信息流：播完自动切下一条，末尾回到第一条
      commitIndex(state.index >= FEED.length - 1 ? 0 : state.index + 1);
    }
  }, 100);

  /* ------------------------------------------------------------------ */
  /* 音量                                                                */
  /* ------------------------------------------------------------------ */

  let hudTimer = 0;

  function showVolumeHud() {
    volumeHud.classList.add('show');
    clearTimeout(hudTimer);
    hudTimer = setTimeout(() => volumeHud.classList.remove('show'), 1100);
  }

  function renderVolume() {
    const pct = state.maxVolume > 0 ? (state.volume / state.maxVolume) * 100 : 0;
    volRange.max = String(state.maxVolume);
    volRange.value = String(state.volume);
    volFill.style.width = pct.toFixed(2) + '%';
    volNum.textContent = String(state.volume);
    hudFill.style.width = pct.toFixed(2) + '%';
    hudNum.textContent = String(state.volume);
    const sVol = document.getElementById('simpleVol');
    if (sVol) { sVol.max = String(state.maxVolume); sVol.value = String(state.volume); }
    const sNum = document.getElementById('simpleVolNum');
    if (sNum) sNum.textContent = String(state.volume);
  }

  function setVolume(v, { fromRemote = false } = {}) {
    v = clamp(Math.round(v), 0, state.maxVolume);
    const changed = v !== state.volume;
    state.volume = v;
    renderVolume();

    if (fromRemote) {
      if (changed) showVolumeHud();
      return;
    }
    showVolumeHud();
    sendCmd('setVolume', { value: v });
    log(`音量 → ${v}`);
  }

  volUp.addEventListener('click', () => setVolume(state.volume + 1));
  volDown.addEventListener('click', () => setVolume(state.volume - 1));

  volRange.addEventListener('input', () => {
    state.volume = Number(volRange.value);
    renderVolume();
    showVolumeHud();
  });
  volRange.addEventListener('change', () => {
    setVolume(Number(volRange.value));
  });

  /* ------------------------------------------------------------------ */
  /* 返回 / 主页                                                         */
  /* ------------------------------------------------------------------ */

  btnBack.addEventListener('click', goBack);
  btnHome.addEventListener('click', goHome);

  /* ------------------------------------------------------------------ */
  /* 嵌入真实投屏（ws-scrcpy 等）                                        */
  /* ------------------------------------------------------------------ */

  function applyEmbed(rawUrl) {
    const url = String(rawUrl || '').trim();
    if (!url) { clearEmbed(); return; }
    if (!/^https?:\/\//i.test(url)) {
      toast('请输入 http(s) 地址');
      return;
    }
    state.embedUrl = url;
    embedFrame.src = url;
    embedLayer.hidden = false;
    embedInput.value = url;
    toast('已嵌入投屏页面');
    log(`嵌入投屏：${url}`);
  }

  function clearEmbed() {
    const had = Boolean(state.embedUrl);
    state.embedUrl = '';
    embedFrame.src = 'about:blank';
    embedLayer.hidden = true;
    embedInput.value = '';
    if (had) log('已移除嵌入投屏');
  }

  embedApply.addEventListener('click', () => applyEmbed(embedInput.value));
  embedClear.addEventListener('click', clearEmbed);
  embedInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyEmbed(embedInput.value);
  });

  /* ------------------------------------------------------------------ */
  /* 置顶浮窗（Document Picture-in-Picture）                             */
  /* ------------------------------------------------------------------ */

  let pipWindow = null;
  let pipPad = null;

  /** 当前模式下浮窗按钮面板应显示哪些按钮 */
  function pipPadButtons() {
    if (settings.floatMode === 'custom') {
      const list = (settings.floatButtons || []).filter((k) => PAD_META[k]);
      return list.length ? list : ['up', 'pause', 'down'];
    }
    return PAD_PRESETS[settings.floatMode] || PAD_PRESETS.simple;
  }

  function renderPipPad() {
    if (!pipPad) return;
    pipPad.dataset.mode = settings.floatMode;
    pipPad.innerHTML = pipPadButtons().map((k) => {
      const m = PAD_META[k];
      return '<button type="button" class="pip-btn' + (m.cls ? ' ' + m.cls : '') + '" data-pip="' + k + '">'
        + escHtml(m.text) + '<small>' + escHtml(m.sub) + '</small></button>';
    }).join('');
  }

  function buildPipPad(doc) {
    const pad = doc.createElement('div');
    pad.className = 'pip-pad';
    pad.addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-pip]');
      if (!b) return;
      const a = b.dataset.pip;
      if (a === 'up') swipeStep('up');
      else if (a === 'down') swipeStep('down');
      else if (a === 'pause') togglePause();
      else if (a === 'back') goBack();
      else if (a === 'home') goHome();
      else if (a === 'like') { sendCmd('tap', { x: 0.93, y: 0.63 }); toast('点赞位点击'); log('点击点赞位 (93%, 63%)'); }
      else if (a === 'mute') setVolume(0);
      else if (a === 'volup') setVolume(state.volume + 1);
      else if (a === 'voldown') setVolume(state.volume - 1);
    });
    return pad;
  }

  /** 把浮窗设置（透明度/模式）应用到已打开的 PiP 文档 */
  function applyPipPrefs() {
    if (!pipWindow) return;
    try {
      const doc = pipWindow.document;
      doc.documentElement.style.setProperty('--pip-idle-opacity', String(settings.floatIdleOpacity));
      const mode = settings.floatMode;
      doc.body.classList.toggle('pip-fade', settings.floatFade !== false);
      doc.body.classList.toggle('pip-compact', mode !== 'full');
      doc.body.classList.toggle('pip-bar', mode === 'bar');
      renderPipPad();
      if (mode === 'mini') pipWindow.resizeTo(230, 240);
      else if (mode === 'simple') pipWindow.resizeTo(260, 470);
      else if (mode === 'bar') pipWindow.resizeTo(320, 72);
      else if (mode === 'custom') pipWindow.resizeTo(260, 360);
    } catch (err) { /* 浮窗可能已关闭 */ }
  }

  function updateFloatUI() {
    const inPip = Boolean(pipWindow);
    btnFloatLabel.textContent = inPip ? '收回' : '浮窗';
    btnFloat.title = inPip ? '收回手机面板' : '开启置顶浮窗';
    btnFloatSide.textContent = inPip ? '收回到面板' : '开启置顶浮窗';
  }

  function openFallbackPopup() {
    const popup = window.open(`${location.pathname}?float=1`, 'phonefloat', 'width=360,height=760');
    if (!popup) {
      toast('弹窗被拦截，请允许弹窗');
      log('浮窗弹窗被浏览器拦截', true);
    } else {
      const appleMobile = /iPad|iPhone|iPod/.test(navigator.userAgent)
        || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
      log(appleMobile
        ? '已打开独立控制页（iPhone / iPad 不支持电脑式置顶浮窗）'
        : '已打开独立小窗（可用 PowerToys 置顶）');
    }
  }

  async function openFloat() {
    if (pipWindow) { pipWindow.focus(); return; }

    if (!('documentPictureInPicture' in window)) {
      openFallbackPopup();
      return;
    }

    try {
      pipWindow = await window.documentPictureInPicture.requestWindow({ width: 336, height: 712 });
    } catch (err) {
      log(`浮窗打开失败：${err && err.message ? err.message : err}`, true);
      toast('浏览器没有允许打开浮窗');
      return;
    }

    const doc = pipWindow.document;
    const link = doc.createElement('link');
    link.rel = 'stylesheet';
    link.href = new URL('style.css', location.href).href;
    doc.head.appendChild(link);
    doc.title = '工作台';

    doc.body.classList.add('pip-body');
    deviceShell.classList.add('in-pip');
    doc.body.appendChild(deviceShell);
    pipPad = buildPipPad(doc);
    doc.body.appendChild(pipPad);
    applyPipPrefs();

    pipWindow.addEventListener('keydown', onKeydown);
    updateFloatUI();
    log('浮窗已置顶 · 模式：' + settings.floatMode);

    pipWindow.addEventListener('pagehide', () => {
      deviceShell.classList.remove('in-pip');
      floatHost.appendChild(deviceShell);
      pipPad = null;
      pipWindow = null;
      updateFloatUI();
      log('浮窗已收回');
    });
  }

  function toggleFloat() {
    if (pipWindow) pipWindow.close();
    else openFloat();
  }

  btnFloat.addEventListener('click', toggleFloat);
  btnFloatSide.addEventListener('click', toggleFloat);
  btnFocus.addEventListener('click', () => {
    if (pipWindow) pipWindow.focus();
    else stage.focus();
  });

  /* ------------------------------------------------------------------ */
  /* 设置：浮窗样式（模式/透明度）+ 自定义快捷键                          */
  /* ------------------------------------------------------------------ */

  const SETTINGS_KEY = 'phonefloat.settings.v1';
  const HOTKEY_ACTIONS = [
    { id: 'swipeUp', label: '上滑（下一条）', def: ['ArrowDown', 'PageDown'] },
    { id: 'swipeDown', label: '下滑（上一条）', def: ['ArrowUp', 'PageUp'] },
    { id: 'pause', label: '暂停 / 继续', def: ['Space'] },
    { id: 'back', label: '返回', def: ['Backspace'] },
    { id: 'home', label: '主页', def: [] },
    { id: 'volUp', label: '音量 +', def: ['Plus', '='] },
    { id: 'volDown', label: '音量 −', def: ['-', '_'] },
    { id: 'mute', label: '静音', def: [] },
    { id: 'stealth', label: '老板键（伪装表格）', def: ['`', '~', 'Escape'] },
  ];
  const KEY_LABELS = { Space: '空格', Plus: '+', Backspace: '退格', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', PageUp: 'PgUp', PageDown: 'PgDn', Escape: 'Esc', Enter: '回车', Tab: 'Tab', Delete: 'Del' };

  /* 浮窗按钮面板：可选按钮与各模式预设 */
  const PAD_META = {
    up: { text: '↑', sub: '上滑', cls: 'big' },
    pause: { text: '⏸', sub: '暂停' },
    down: { text: '↓', sub: '下滑', cls: 'big' },
    back: { text: '←', sub: '返回' },
    home: { text: '⌂', sub: '主页' },
    like: { text: '♡', sub: '点赞' },
    mute: { text: '🔇', sub: '静音' },
    voldown: { text: '−', sub: '音量−' },
    volup: { text: '＋', sub: '音量+' },
  };
  const PAD_ALL = ['up', 'pause', 'down', 'back', 'home', 'like', 'mute', 'voldown', 'volup'];
  const PAD_PRESETS = {
    simple: ['up', 'pause', 'down', 'back', 'home'],
    mini: ['up', 'down'],
    bar: ['up', 'pause', 'down'],
  };
  const FLOAT_MODES = ['full', 'simple', 'mini', 'bar', 'custom'];

  function loadSettings() {
    let s = {};
    try { s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {}; } catch (err) { s = {}; }
    const mode = FLOAT_MODES.indexOf(s.floatMode) >= 0 ? s.floatMode : 'full';
    let op = Number(s.floatIdleOpacity);
    if (!Number.isFinite(op)) op = 0.25;
    let fb = Array.isArray(s.floatButtons) ? s.floatButtons.filter((k) => PAD_META[k]) : [];
    if (!fb.length) fb = ['up', 'pause', 'down', 'back', 'home'];
    return {
      hotkeys: s.hotkeys && typeof s.hotkeys === 'object' ? s.hotkeys : {},
      floatMode: mode,
      floatIdleOpacity: clamp(op, 0.05, 1),
      floatFade: s.floatFade !== false,
      floatButtons: fb,
    };
  }

  const settings = loadSettings();

  function saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (err) { /* ignore */ }
  }

  function hotkeysFor(id) {
    const custom = settings.hotkeys[id];
    if (Array.isArray(custom)) return custom;
    const act = HOTKEY_ACTIONS.find((a) => a.id === id);
    return act ? act.def.slice() : [];
  }

  function keyToken(key) { return key === ' ' ? 'Space' : key === '+' ? 'Plus' : key; }

  function comboFromEvent(e) {
    const mods = [];
    if (e.ctrlKey) mods.push('Ctrl');
    if (e.altKey) mods.push('Alt');
    if (e.metaKey) mods.push('Meta');
    mods.push(keyToken(e.key));
    return mods.join('+');
  }

  function comboLabel(combo) {
    return String(combo).split('+').map((p) => KEY_LABELS[p] || p).join(' + ');
  }

  function escHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  let captureHk = null;

  function renderHotkeyList() {
    const host = $('#hkList');
    if (!host) return;
    host.innerHTML = HOTKEY_ACTIONS.map((a) => {
      const keys = hotkeysFor(a.id);
      const shown = keys.length ? keys.map(comboLabel).join(' / ') : '（未设置）';
      const capturing = captureHk === a.id;
      return '<div class="hk-row' + (capturing ? ' capturing' : '') + '" data-hk="' + a.id + '">'
        + '<span class="hk-name">' + escHtml(a.label) + '</span>'
        + '<span class="hk-keys">' + (capturing ? '请按键…（Esc 取消）' : escHtml(shown)) + '</span>'
        + '<button type="button" class="btn-ghost hk-btn" data-hk-set="' + a.id + '">改键</button>'
        + '</div>';
    }).join('');
  }

  (function initSettingsUI() {
    const hkList = $('#hkList');
    if (hkList) {
      hkList.addEventListener('click', (e) => {
        const b = e.target.closest('[data-hk-set]');
        if (!b) return;
        b.blur();
        captureHk = b.dataset.hkSet;
        renderHotkeyList();
      });
    }
    const btnReset = $('#btnResetHotkeys');
    if (btnReset) btnReset.addEventListener('click', () => {
      btnReset.blur();
      settings.hotkeys = {};
      saveSettings();
      captureHk = null;
      renderHotkeyList();
      toast('快捷键已恢复默认');
    });
    renderHotkeyList();

    const modeSel = $('#floatMode');
    const opRange = $('#floatOpacity');
    const opVal = $('#floatFadeVal');
    const fbBox = $('#floatBtns');
    function renderFloatBtns() {
      if (!fbBox) return;
      const show = settings.floatMode === 'custom';
      fbBox.hidden = !show;
      if (!show) return;
      fbBox.innerHTML = PAD_ALL.map((k) => {
        const on = (settings.floatButtons || []).indexOf(k) >= 0;
        return '<label class="fb-item"><input type="checkbox" data-fb="' + k + '"' + (on ? ' checked' : '') + '> ' + escHtml(PAD_META[k].sub) + '</label>';
      }).join('');
    }
    if (fbBox) fbBox.addEventListener('change', (e) => {
      const cb = e.target.closest('input[data-fb]');
      if (!cb) return;
      const k = cb.dataset.fb;
      let list = (settings.floatButtons || []).slice();
      if (cb.checked) { if (list.indexOf(k) < 0) list.push(k); }
      else list = list.filter((x) => x !== k);
      if (!list.length) { cb.checked = true; toast('至少保留一个按钮'); return; }
      settings.floatButtons = list;
      saveSettings();
      applyPipPrefs();
    });
    function syncFloatUI() {
      if (modeSel) modeSel.value = settings.floatMode;
      if (opRange) opRange.value = String(Math.round(settings.floatIdleOpacity * 100));
      if (opVal) opVal.textContent = Math.round(settings.floatIdleOpacity * 100) + '%';
      renderFloatBtns();
    }
    if (modeSel) modeSel.addEventListener('change', () => {
      settings.floatMode = modeSel.value;
      saveSettings();
      renderFloatBtns();
      applyPipPrefs();
    });
    if (opRange) {
      opRange.addEventListener('input', () => {
        settings.floatIdleOpacity = clamp(Number(opRange.value) / 100, 0.05, 1);
        if (opVal) opVal.textContent = opRange.value + '%';
        applyPipPrefs();
      });
      opRange.addEventListener('change', saveSettings);
    }
    syncFloatUI();
  })();

  function swipeStep(dir) {
    const delta = dir === 'up' ? 1 : -1;
    const target = state.index + delta;
    if (target >= 0 && target <= FEED.length - 1) commitIndex(target);
    sendSwipe(dir);
  }

  /* ------------------------------------------------------------------ */
  /* 键盘快捷键（可选）                                                  */
  /* ------------------------------------------------------------------ */

  function onKeydown(e) {
    // 正在录制自定义快捷键
    if (captureHk) {
      e.preventDefault();
      if (e.key === 'Escape') { captureHk = null; renderHotkeyList(); return; }
      const id = captureHk;
      captureHk = null;
      const combo = comboFromEvent(e);
      settings.hotkeys[id] = [combo];
      saveSettings();
      renderHotkeyList();
      const act = HOTKEY_ACTIONS.find((a) => a.id === id);
      toast('已设置：' + (act ? act.label : id) + ' → ' + comboLabel(combo));
      return;
    }

    // 场景首页激活时禁用经典工作台的裸键快捷键（Space/方向键/Backspace/` 等），场景快捷键由 scene.js 独立处理
    if (window.PFScene && typeof window.PFScene.isSceneViewActive === 'function' && window.PFScene.isSceneViewActive()) return;

    const target = e.target;
    const tag = target && target.tagName ? target.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'button' || (target && (target.isContentEditable || tag === 'a'))) return;

    const combo = comboFromEvent(e);
    let hit = null;
    for (let i = 0; i < HOTKEY_ACTIONS.length; i++) {
      if (hotkeysFor(HOTKEY_ACTIONS[i].id).indexOf(combo) >= 0) { hit = HOTKEY_ACTIONS[i].id; break; }
    }
    if (!hit) return;
    e.preventDefault();
    if (hit === 'stealth') { toggleStealth(); return; }
    if (state.stealth) return;
    if (hit === 'swipeUp') swipeStep('up');
    else if (hit === 'swipeDown') swipeStep('down');
    else if (hit === 'pause') togglePause();
    else if (hit === 'back') goBack();
    else if (hit === 'home') goHome();
    else if (hit === 'volUp') setVolume(state.volume + 1);
    else if (hit === 'volDown') setVolume(state.volume - 1);
    else if (hit === 'mute') setVolume(0);
  }

  document.addEventListener('keydown', onKeydown);

  /* ------------------------------------------------------------------ */
  /* 启动                                                                */
  /* ------------------------------------------------------------------ */

  const params = new URLSearchParams(location.search);
  if (params.has('float')) document.body.classList.add('solo');

  commitIndex(0);
  renderVolume();
  updateFloatUI();

  if (params.has('stealth')) setStealth(true);

  if (params.get('embed')) {
    applyEmbed(params.get('embed'));
  }

  /* 供同页扩展脚本 office.js 使用 */
  window.PF = {
    state,
    send(obj) {
      if (socket && socket.readyState === 1) socket.send(JSON.stringify(obj));
    },
    cmd(action, payload = {}) { sendCmd(action, payload); },
    log,
    toast,
    setVolume,
    togglePause,
    goBack,
    goHome,
    stepTo,
    sendSwipe,
    swipeStep,
    toggleFloat,
    getSocket() { return socket; },
    isSocketOpen() { return Boolean(socket && socket.readyState === 1); },
    onServer: null,
  };

  connect();
  log('控制台就绪 · 拖拽画面即可滑动');
})();
