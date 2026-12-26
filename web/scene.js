/* scene.js — U2 场景首页与经典工作台共存入口（所有场景按钮均走统一 Action Engine） */
(() => {
  'use strict';

  const root = document.getElementById('sceneHomeRoot');
  const classicWrap = document.getElementById('classicWorkspaceWrap');
  const switchBtn = document.getElementById('btnSceneSwitchView');
  if (!root || !classicWrap || !window.PF) return;
  const PF = window.PF;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const S = {
    view: 'scene',
    sceneState: null,       // 服务端 sceneState
    catalog: new Map(),     // actionId -> def
    conn: { mode: 'mock', device: '', hasDevice: false, volume: 8, maxVolume: 15, devices: [], pairCode: '', pairExpiresAt: 0, publicUrl: '', lanIps: [], deviceBindHost: '', devicePort: null, macros: [], ready: false },
    lastResult: null,
    lastClientCommandId: null,
    showChooser: false,
    warnDismissedKey: '',
    wheelLockUntil: 0,
    selectedMacroId: '',
    mediaPackageName: '',
    toastTimer: 0,
    onboardCollapsed: false,
  };

  function isSceneViewActive() { return S.view === 'scene'; }

  function shouldStartInClassic() {
    const p = new URLSearchParams(location.search);
    if (p.get('view') === 'classic') return true;
    if (p.get('view') === 'scene') return false;
    return p.has('tab') || p.get('advanced') === '1' || p.has('float') || p.has('embed') || p.has('stealth') || location.hash.startsWith('#tab-');
  }

  function applyView(view, { updateUrl = true, advanced = false } = {}) {
    S.view = view === 'classic' ? 'classic' : 'scene';
    const isScene = S.view === 'scene';
    root.hidden = !isScene;
    classicWrap.hidden = isScene;
    document.body.classList.toggle('scene-view-active', isScene);
    if (switchBtn) switchBtn.textContent = isScene ? '经典工作台' : '场景首页';

    if (isScene && advanced && document.body.classList.contains('adv-on')) {
      // 回到场景页保留经典高级状态即可，不在场景页显示 adv-only 节点
    }

    if (updateUrl) {
      try {
        const u = new URL(location.href);
        u.hash = '';
        u.search = '';
        u.searchParams.set('view', isScene ? 'scene' : 'classic');
        if (!isScene && advanced) u.searchParams.set('advanced', '1');
        history.replaceState(null, '', u.pathname + u.search);
      } catch (e) { /* ignore */ }
    }

    if (isScene) {
      PF.send({ type: 'sceneGet' });
      render();
    } else if (advanced && !document.body.classList.contains('adv-on')) {
      const btnAdv = document.getElementById('btnAdv');
      if (btnAdv) btnAdv.click();
    }
  }

  function showScene() { applyView('scene', { updateUrl: true }); }
  function showClassic(advanced = false) { applyView('classic', { updateUrl: true, advanced }); }

  function toast(text, isErr = false) {
    let el = document.getElementById('sceneToastFloat');
    if (!el) {
      el = document.createElement('div');
      el.id = 'sceneToastFloat';
      el.className = 'scene-toast';
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.classList.toggle('err', Boolean(isErr));
    clearTimeout(S.toastTimer);
    S.toastTimer = setTimeout(() => { el.remove(); }, 3200);
  }

  /* ---------------- 新手配对辅助 ---------------- */

  function hostForUrl(h) {
    const s = String(h || '');
    return s.includes(':') && !s.startsWith('[') ? '[' + s + ']' : s;
  }

  // 二维码里的手机可达地址：公网地址 > 设备面独立端口 > 当前页面地址（默认与旧公式一致）
  function pairingOrigin(st) {
    const pub = String(st.publicUrl || '').trim().replace(/\/+$/, '');
    if (pub) return pub;
    const devHost = String(st.deviceBindHost || '').replace(/^\[|\]$/g, '');
    if (devHost && st.devicePort && !/^(127\.|localhost$|::1$)/i.test(devHost)) {
      return 'http://' + hostForUrl(devHost) + ':' + st.devicePort;
    }
    return location.origin.replace(/\/+$/, '');
  }

  function isLoopbackUrl(u) {
    return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(u || '').replace(/\/+$/, ''));
  }

  function firstLanIp(st) {
    const ips = Array.isArray(st.lanIps) ? st.lanIps : [];
    const hit = ips.find((ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(String(ip)) && !/^127\./.test(ip) && !/^169\.254\./.test(ip));
    return hit || '你的电脑局域网IP';
  }

  function lanStartCommand(st) {
    return "$env:HOST='127.0.0.1'; $env:DEVICE_HOST='" + firstLanIp(st) + "'; $env:DEVICE_PORT='5180'; node server.mjs";
  }

  async function copyPlain(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* fall through：http 非安全上下文走 execCommand 兜底 */ }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.readOnly = true;
    ta.setAttribute('aria-hidden', 'true');
    ta.style.cssText = 'position:fixed;left:0;top:0;opacity:0;font-size:16px;pointer-events:none';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    let ok = false;
    try { ok = document.execCommand('copy') === true; } catch { ok = false; }
    ta.remove();
    return ok;
  }

  function actionDef(id) { return S.catalog.get(id) || null; }

  function currentScene() {
    if (!S.sceneState) return null;
    const id = S.sceneState.activeSceneId;
    if (!id) return null;
    return (S.sceneState.scenes || []).find((s) => s.sceneId === id) || null;
  }

  function switchScene(sceneId) {
    S.showChooser = false;
    PF.send({ type: 'sceneSwitch', sceneId, reqId: 'sw-' + Date.now() });
  }

  function sendSceneAction(actionId, { params = {}, source = 'button' } = {}) {
    const scene = currentScene();
    if (!scene) { toast('请先选择一个场景', true); return null; }
    if (!PF.isSocketOpen()) { toast('本地控制连接未就绪，动作未发送', true); return null; }
    const clientCommandId = 'sc-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
    S.lastClientCommandId = clientCommandId;
    renderLastResult({
      action: actionId,
      executionStatus: 'CREATED',
      detail: '已通过统一 Action Engine 提交，等待真实执行结果…',
      commandId: '',
      clientCommandId,
      pending: true,
    });

    const sendParams = { ...params };
    if (actionId === 'EXECUTE_SHORTCUT') {
      const sel = document.getElementById('sceneMacroSelect');
      const macroId = (sel && sel.value) || S.selectedMacroId || (scene.actionSettings && scene.actionSettings.EXECUTE_SHORTCUT && scene.actionSettings.EXECUTE_SHORTCUT.macroId) || '';
      sendParams.macroId = macroId;
    }
    if (String(actionId).startsWith('MEDIA_')) {
      const pkg = (S.mediaPackageName || '').trim();
      if (pkg) sendParams.packageName = pkg;
      if ((actionId === 'MEDIA_SEEK_FORWARD' || actionId === 'MEDIA_SEEK_BACKWARD') && sendParams.seconds === undefined) {
        const sec = scene.actionSettings && scene.actionSettings[actionId] && scene.actionSettings[actionId].seconds;
        if (sec) sendParams.seconds = sec;
      }
    }
    PF.send({
      type: 'action',
      action: actionId,
      params: sendParams,
      sceneId: scene.sceneId,
      clientCommandId,
      source,
      ...(sendParams.macroId ? { macroId: sendParams.macroId } : {}),
    });
    return clientCommandId;
  }

  /* ---------------- 渲染 ---------------- */

  function renderSkeleton() {
    root.innerHTML = `
      <div id="sceneRecoverySlot"></div>
      <section class="scene-card scene-conn-card" id="sceneConnCard">
        <div class="scene-conn-left">
          <div class="scene-conn-title">
            <span id="sceneConnState">未连接手机</span>
            <span class="scene-mode-pill is-mock" id="sceneModeBadge">演示（模拟）</span>
          </div>
          <div class="scene-conn-sub" id="sceneConnSub">场景切换不影响已连接手机与后台控制；未连接手机时动作走演示后端并明确标注模拟结果。</div>
          <div class="scene-nav-bar" id="sceneNavBar" style="margin-top:4px"></div>
        </div>
        <div class="scene-pair-mini" id="scenePairCard">
          <img class="scene-pair-qr" id="scenePairQr" alt="场景页配对二维码">
          <div class="scene-pair-info">
            <div class="scene-muted">手机扫码配对码</div>
            <div class="scene-pair-code" id="scenePairCode">------</div>
            <div class="scene-pair-expire" id="scenePairExpire"></div>
            <div class="scene-pair-actions">
              <button type="button" class="scene-btn" data-scene-op="new-pair">换配对码</button>
              <button type="button" class="scene-btn primary" data-scene-op="copy-pair">复制配对信息</button>
            </div>
            <div class="scene-pair-note">手机扫码后需在手机弹窗点「确认配对并连接」</div>
          </div>
        </div>
      </section>
      <section class="scene-card scene-onboard" id="sceneOnboard" hidden aria-label="新手连接手机引导"></section>
      <section class="scene-card" id="sceneHero"></section>
      <section class="scene-result-box" id="sceneLastResult" aria-live="polite">
        <div class="scene-result-head">
          <span class="scene-result-title" id="sceneResultTitle">尚未执行场景动作</span>
          <span class="scene-result-status" id="sceneResultStatus">IDLE</span>
          <span class="scene-tag" id="sceneResultCode" hidden></span>
        </div>
        <div class="scene-result-detail" id="sceneResultDetail">点击上方任意动作按钮，结果来自服务端统一 Action Engine 的真实回执；未实现的媒体会话动作会明确返回 UNSUPPORTED 且不下发手机。</div>
        <div class="scene-result-meta" id="sceneResultCommandId"></div>
        <div class="scene-sim-banner" id="sceneResultSimulated" hidden>演示模式（模拟执行结果）：当前未连接真实目标手机，以上结果来自 Mock 后端，未操控任何真实手机。</div>
      </section>
      <details class="scene-advanced" id="sceneAdvDetails">
        <summary>场景与快捷键高级设置（默认关闭快捷键 / 滚轮映射 · 严禁裸键 · 冲突不覆盖）</summary>
        <div class="scene-settings-grid" id="sceneSettingsBody"></div>
      </details>
    `;
  }

  function renderRecovery() {
    const slot = document.getElementById('sceneRecoverySlot');
    if (!slot) return;
    const w = (S.sceneState && S.sceneState.warnings) || [];
    const key = w.join('|');
    if (!w.length || key === S.warnDismissedKey) { slot.innerHTML = ''; return; }
    slot.innerHTML = `<div class="scene-recovery" id="sceneRecoveryNotice">部分损坏的场景配置已自动隔离恢复（设备、Token、宏等其余配置未改动）：<br>${w.slice(0, 4).map((x) => '· ' + esc(x)).join('<br>')} <button type="button" class="scene-btn" data-scene-op="dismiss-warnings" style="margin-left:8px;padding:2px 8px;font-size:11px">知道了</button></div>`;
  }

  function renderPairMeta() {
    const st = S.conn;
    const expired = Boolean(st.pairExpiresAt && st.pairExpiresAt <= Date.now());
    const pc = document.getElementById('scenePairCode');
    if (pc) {
      pc.textContent = st.pairCode || '------';
      pc.classList.toggle('expired', expired);
    }
    const pe = document.getElementById('scenePairExpire');
    if (pe) {
      if (!st.pairExpiresAt) {
        pe.textContent = st.pairCode && st.pairCode !== '------' ? '当前配对码长期有效，可随时更换' : '';
      } else {
        const left = Math.max(0, st.pairExpiresAt - Date.now());
        if (!left) pe.textContent = '已过期，点「换配对码」刷新';
        else {
          const mm = String(Math.floor(left / 60000)).padStart(2, '0');
          const ss = String(Math.floor((left % 60000) / 1000)).padStart(2, '0');
          pe.textContent = '剩余 ' + mm + ':' + ss + ' 后过期';
        }
      }
      pe.classList.toggle('expired', expired);
    }
    const qrImg = document.getElementById('scenePairQr');
    if (!qrImg) return;
    const target = pairingOrigin(st);
    qrImg.classList.toggle('is-expired', expired);
    if (typeof window.qrcode === 'function' && st.pairCode && st.pairCode.length === 6) {
      const key = st.pairCode + '|' + target;
      if (qrImg.dataset.qk !== key) {
        try {
          const qr = window.qrcode(0, 'M');
          qr.addData('phonefloat://pair?server=' + encodeURIComponent(target) + '&code=' + encodeURIComponent(st.pairCode));
          qr.make();
          qrImg.src = qr.createDataURL(4, 2);
          qrImg.dataset.qk = key;
          qrImg.dataset.qrTarget = target;
          qrImg.title = isLoopbackUrl(target)
            ? '这是本机回环地址，手机扫了连不上；按左侧「让手机连上来的做法」处理后，二维码会自动更新为手机可达地址'
            : '手机 App「扫码配对」直接扫这个码';
        } catch (e) { /* ignore */ }
      }
    }
  }

  function renderOnboard() {
    const box = document.getElementById('sceneOnboard');
    if (!box) return;
    const st = S.conn;
    const show = Boolean(st.ready) && st.mode === 'mock';
    box.hidden = !show;
    if (!show) { if (box.innerHTML) box.innerHTML = ''; return; }
    const target = pairingOrigin(st);
    const loopback = isLoopbackUrl(target);
    const cmd = lanStartCommand(st);
    const localPage = 'http://127.0.0.1:' + esc(location.port || '5173');
    const connectedViaDevicePlane = !st.publicUrl && Boolean(st.deviceBindHost && st.devicePort) && !loopback;
    const stepsHtml = S.onboardCollapsed ? '' : `
      <ol class="scene-steps">
        <li class="scene-step">
          <span class="scene-step-num">1</span>
          <div><b>装 App</b><p>在被控的安卓手机上安装并打开 PhoneFloat App。用 iPhone 遥控？直接用 Safari 打开本控制台即可，不用装 App。</p></div>
        </li>
        <li class="scene-step">
          <span class="scene-step-num">2</span>
          <div><b>扫码或输码</b><p>点 App 里的「扫码配对」扫右侧二维码，或手动输入 6 位配对码，再在手机弹窗点「确认配对并连接」。</p></div>
        </li>
        <li class="scene-step">
          <span class="scene-step-num">3</span>
          <div><b>开无障碍</b><p>在 App 里按提示开启无障碍服务，等顶部状态变成「已连接」，本页按钮就能真正操控手机。</p></div>
        </li>
      </ol>
      <div class="scene-addr-tip ${loopback ? 'warn' : 'ok'}" id="sceneAddrTip">
        ${loopback ? `
          <b>先别急着扫码：</b>当前页面地址是 <code>${esc(location.host || target.replace(/^https?:\/\//i, ''))}</code>，二维码里也是这个本机地址，手机扫了会连它自己、连不上。
          <details class="scene-fix" id="sceneFixDetails">
            <summary>让手机连上来的 30 秒做法（点开）</summary>
            <div class="scene-fix-body">
              <p><b>推荐 · 同一 Wi-Fi 直连：</b>先关掉正在运行的服务窗口，在项目文件夹打开 PowerShell 运行下面命令，然后重新打开 <code>${localPage}</code>。本页二维码和配对码会自动换成手机能访问的地址：</p>
              <code class="scene-cmd" id="sceneFixCmd">${esc(cmd)}</code>
              <div class="scene-fix-actions">
                <button type="button" class="scene-btn primary scene-inline-btn" data-scene-op="copy-lan-cmd">复制启动命令</button>
                <span class="scene-muted">手机和电脑连同一个 Wi-Fi；Windows 防火墙弹窗请点「允许」；端口被占用就把 DEVICE_PORT 改成 5181。</span>
              </div>
              <p><b>跨网络：</b>用 Nginx / frp 把本服务暴露到公网后，到「经典工作台 → 接入」填入公网地址。</p>
            </div>
          </details>` : `
          <b>手机访问地址：</b><code>${esc(target)}</code>${connectedViaDevicePlane ? '（设备面独立端口，手机和电脑连同一个 Wi-Fi 即可）' : ''}。用安卓手机扫右侧二维码，或输入 6 位配对码即可。`}
      </div>`;
    box.innerHTML = `
      <div class="scene-onboard-head">
        <div>
          <h2 class="scene-onboard-title">3 步连上手机 <span class="scene-tag ok">新手引导</span></h2>
          <p class="scene-onboard-sub">完成后，本页按钮就会真正操控手机；现在点按钮只是演示，不会动到真机。</p>
        </div>
        <button type="button" class="scene-btn" data-scene-op="toggle-onboard" aria-expanded="${S.onboardCollapsed ? 'false' : 'true'}">${S.onboardCollapsed ? '展开引导' : '收起引导'}</button>
      </div>
      ${stepsHtml}`;
  }

  function renderConnAndNav() {
    const st = S.conn;
    const modeText = st.mode === 'device' ? '联网设备' : st.mode === 'adb' ? 'ADB 真机' : '演示（模拟）';
    const cs = document.getElementById('sceneConnState');
    const mb = document.getElementById('sceneModeBadge');
    if (cs) cs.textContent = st.mode === 'device' ? `已连接：${st.device || '手机'}` : (st.mode === 'adb' ? `已连接 ADB：${st.device || ''}` : '未连接手机（演示模式）');
    if (mb) {
      mb.textContent = modeText;
      mb.className = 'scene-mode-pill ' + (st.mode === 'device' || st.mode === 'adb' ? 'is-device' : 'is-mock');
    }
    const sub = document.getElementById('sceneConnSub');
    if (sub) {
      sub.textContent = st.mode === 'device'
        ? `已连接「${st.device || '手机'}」· 场景按钮会真实下发到这台手机并等待回执；切换场景不会断开连接。`
        : (st.mode === 'adb'
          ? '已通过 ADB 连接真机：场景按钮会真实下发并等待回执；切换场景不会断开连接。'
          : '还没连上手机：按下面 3 步完成配对。未连接时点击动作只在演示模式运行并标注「模拟结果」，不会操控真机。');
    }
    renderPairMeta();

    const nav = document.getElementById('sceneNavBar');
    if (nav && S.sceneState) {
      const activeId = S.sceneState.activeSceneId || '';
      const ordered = ['music', 'short-video', 'podcast', 'custom'];
      const scenes = S.sceneState.scenes || [];
      const topFour = ordered.map((id) => scenes.find((s) => s.sceneId === id)).filter(Boolean);
      const customs = scenes.filter((s) => s.custom && !s.builtin);
      const chips = topFour.concat(customs).map((sc) => {
        const on = sc.sceneId === activeId && !S.showChooser;
        return `<button type="button" class="scene-nav-btn${on ? ' active' : ''}" data-scene-switch="${esc(sc.sceneId)}">${esc(sc.sceneName)}</button>`;
      }).join('');
      nav.innerHTML = chips + `<span class="scene-nav-spacer"></span><button type="button" class="scene-nav-btn" data-scene-op="choose-scenes">场景总览</button>`;
    }
  }

  function renderHero() {
    const hero = document.getElementById('sceneHero');
    if (!hero || !S.sceneState) return;
    const scenes = S.sceneState.scenes || [];
    const active = S.showChooser ? null : currentScene();

    if (!active) {
      const cards = scenes.filter((s) => s.builtin || s.custom).map((sc) => {
        const defs = (sc.enabledActions || []).map(actionDef).filter(Boolean);
        const implCount = defs.filter((d) => d.implemented).length;
        const unimplCount = defs.length - implCount;
        const iconLabel = ({ music: '♫', 'short-video': '▶', podcast: '◉', custom: '✦' })[sc.icon] || '✦';
        return `
          <button type="button" class="scene-preset-card" data-scene-card="${esc(sc.sceneId)}">
            <div class="scene-preset-top">
              <span class="scene-preset-title">${esc(sc.sceneName)}</span>
              <span class="scene-preset-icon">${iconLabel}</span>
            </div>
            <div class="scene-preset-desc">${esc(sc.description)}</div>
            <div class="scene-preset-meta">
              <span class="scene-tag ok">${implCount} 个动作已接入</span>
              ${unimplCount ? `<span class="scene-tag warn">${unimplCount} 个动作实验版（真机效果待验证）</span>` : '<span class="scene-tag ok">全部已接入</span>'}
            </div>
          </button>`;
      }).join('');
      hero.innerHTML = `
        <div class="scene-hero-head">
          <h2>选择今天使用的场景</h2>
          <p>按场景自动加载按钮、快捷键模板与滚轮映射；切场景不会断开手机连接。也可直接进入经典工作台。</p>
        </div>
        <div class="scene-card-grid" id="scenePresetGrid">${cards}</div>
        <div style="margin-top:14px;display:flex;gap:10px;flex-wrap:wrap">
          <button type="button" class="scene-btn" data-scene-op="go-classic">打开经典工作台</button>
          <span class="scene-muted" style="align-self:center">默认已选场景会持久保存在服务端 config.json，下次自动恢复。</span>
        </div>
      `;
      return;
    }

    const enabled = (active.enabledActions || []).map(actionDef).filter(Boolean);
    const unimpl = enabled.filter((d) => !d.implemented).length;
    const mediaCount = enabled.filter((d) => d.category === 'media').length;
    const macros = S.conn.macros || [];
    const mm = active.mouseMappings || {};
    const mmDownDef = actionDef(mm.wheelDown);
    const mmUpDef = actionDef(mm.wheelUp);
    const isShortVideo = active.sceneId === 'short-video';
    const wheelText = isShortVideo
      ? `滚轮向下 = 下一条（SWIPE_UP · 手机手指向上滑）；滚轮向上 = 上一条（SWIPE_DOWN · 手机手指向下滑）。当前滚轮映射${S.sceneState.settings.mouseMappingEnabled ? '已开启（仅本面板内生效）' : '已关闭'}。`
      : `滚轮向下 → ${mmDownDef ? esc(mmDownDef.label) : '未映射'}（${esc(mm.wheelDown || '-')}）；滚轮向上 → ${mmUpDef ? esc(mmUpDef.label) : '未映射'}（${esc(mm.wheelUp || '-')}）。当前滚轮映射${S.sceneState.settings.mouseMappingEnabled ? '已开启（仅本面板内生效）' : '已关闭'}。`;

    const buttons = enabled.map((d) => {
      const hk = active.defaultShortcuts && active.defaultShortcuts[d.id];
      let note = d.implementationNote || '';
      if (d.id === 'EXECUTE_SHORTCUT') {
        note = '执行已保存动作序列（快捷宏）';
      } else if (active.actionSettings && active.actionSettings[d.id] && active.actionSettings[d.id].seconds) {
        note += ` · 步长 ${active.actionSettings[d.id].seconds}s`;
      }
      const badgeHtml = d.category === 'media'
        ? '<span class="scene-tag warn">M1 已编码 · 真机未验证</span>'
        : (d.implemented ? '<span class="scene-tag ok">已接入引擎</span>' : '<span class="scene-tag warn">待开放</span>');
      return `
        <button type="button" class="scene-act-btn" data-scene-action="${esc(d.id)}" data-implemented="${d.implemented ? 'true' : 'false'}" data-device-verified="false" data-category="${esc(d.category || '')}">
          <span class="scene-act-label">${esc(d.shortLabel || d.label)}</span>
          ${badgeHtml}
          <span class="scene-act-note">${esc(note)}</span>
          <span class="scene-act-shortcut">${hk ? esc(hk) : ''}</span>
        </button>`;
    }).join('');

    const macroBar = enabled.some((d) => d.id === 'EXECUTE_SHORTCUT')
      ? `<div class="scene-setting-row" style="margin-top:12px">
           <label for="sceneMacroSelect" class="scene-muted">动作序列（宏）：</label>
           <select id="sceneMacroSelect" class="scene-field">
             ${macros.length ? macros.map((m) => `<option value="${esc(m.id)}"${m.id === S.selectedMacroId ? ' selected' : ''}>${esc(m.name)}（${(m.steps || []).length} 步）</option>`).join('') : '<option value="">（暂无已保存动作序列，可在经典工作台创建）</option>'}
           </select>
         </div>`
      : '';

    hero.innerHTML = `
      <div class="scene-panel-head" id="sceneActiveHeader">
        <div class="scene-panel-title">
          <h2 id="sceneActiveTitle">${esc(active.sceneName)}</h2>
          <p>${esc(active.description)}</p>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          ${unimpl ? `<span class="scene-tag warn">${unimpl} 项待开放</span>` : ''}
          ${mediaCount ? `<span class="scene-tag warn">${mediaCount} 项媒体会话需通知使用权·真机未验证</span>` : ''}
          ${!unimpl && !mediaCount ? '<span class="scene-tag ok">全部动作已接入引擎</span>' : ''}
          <span class="scene-tag">v${esc(active.version)}</span>
          <button type="button" class="scene-btn" data-scene-op="choose-scenes">更换场景</button>
          <button type="button" class="scene-btn" data-scene-op="go-classic">经典工作台</button>
        </div>
      </div>
      <div class="scene-panel-stage" id="scenePanelStage">
        <div class="scene-action-grid" id="sceneActionGrid">${buttons}</div>
        ${macroBar}
        <div class="scene-wheel-hint" id="sceneWheelHint">${wheelText}</div>
      </div>
    `;
  }

  function renderLastResult(r) {
    if (r) S.lastResult = r;
    const cur = S.lastResult;
    if (!cur) return;
    const def = actionDef(cur.action);
    const title = document.getElementById('sceneResultTitle');
    const stEl = document.getElementById('sceneResultStatus');
    const codeEl = document.getElementById('sceneResultCode');
    const detail = document.getElementById('sceneResultDetail');
    const cid = document.getElementById('sceneResultCommandId');
    const sim = document.getElementById('sceneResultSimulated');
    if (!title || !stEl) return;

    title.textContent = (def ? def.label : cur.action || '动作') + (cur.source ? ` · 来源：${({ button: '按钮', hotkey: '快捷键', 'mouse-wheel': '滚轮' })[cur.source] || cur.source}` : '');
    stEl.textContent = cur.executionStatus || 'UNKNOWN';
    stEl.className = 'scene-result-status st-' + String(cur.executionStatus || '').replace(/[^A-Z_]/g, '');

    if (cur.errorCode) {
      codeEl.hidden = false;
      codeEl.textContent = cur.errorCode;
    } else codeEl.hidden = true;

    let text = cur.detail || '';
    if (cur.errorCode === 'UNSUPPORTED') {
      text = `${cur.detail}（执行状态 ${cur.executionStatus}，错误码 UNSUPPORTED）`;
    }
    detail.textContent = text;
    const baseMeta = cur.commandId ? `commandId: ${cur.commandId}` : (cur.clientCommandId ? `clientCommandId: ${cur.clientCommandId}` : '');
    const mediaTag = cur.action && String(cur.action).startsWith('MEDIA_') ? ' · 媒体 M1 代码路径（真机媒体效果未验证）' : '';
    cid.textContent = baseMeta + mediaTag;
    sim.hidden = !(cur.simulated === true);
  }

  function renderSettings() {
    const body = document.getElementById('sceneSettingsBody');
    if (!body || !S.sceneState) return;
    // 输入框聚焦期间不重绘设置区，避免打断打字
    if (body.contains(document.activeElement) && document.activeElement !== body) return;

    const active = currentScene();
    const settings = S.sceneState.settings || { shortcutsEnabled: false, mouseMappingEnabled: false };
    const sceneNamePart = active ? `
      <div class="scene-setting-row">
        <span class="scene-muted">当前场景「${esc(active.sceneName)}」(${esc(active.sceneId)})</span>
        <input class="scene-field" id="sceneNameInput" value="${esc(active.sceneName)}" maxlength="24" aria-label="场景名称">
        <button type="button" class="scene-btn" data-scene-op="save-name">保存名称</button>
        ${active.builtin ? `<button type="button" class="scene-btn" data-scene-op="reset-builtin">恢复该内置场景默认</button>` : `<button type="button" class="scene-btn danger" data-scene-op="delete-current">删除此自定义场景</button>`}
      </div>
      <div>
        <div class="scene-muted" style="margin-bottom:6px">启用显示的动作（只能在该场景可用动作范围内勾选；未接入动作会带明确标签）：</div>
        <div class="scene-check-grid">
          ${(active.availableActions || []).map((id) => {
            const d = actionDef(id);
            const on = (active.enabledActions || []).includes(id);
            return `<label class="scene-check-item"><input type="checkbox" class="scene-enabled-action" value="${esc(id)}"${on ? ' checked' : ''}> ${esc(d ? d.shortLabel : id)}${d && !d.implemented ? '（待接入）' : ''}</label>`;
          }).join('')}
        </div>
        <div style="margin-top:8px"><button type="button" class="scene-btn" data-scene-op="save-actions">保存显示动作</button></div>
      </div>
      <div>
        <div class="scene-muted" style="margin-bottom:6px">快捷键模板（需含 Ctrl/Alt/Meta；留空表示不绑定；保存时冲突会整次拒绝且不覆盖原配置）：</div>
        <div class="scene-hk-list">
          ${(active.availableActions || []).map((id) => {
            const d = actionDef(id);
            const val = (active.defaultShortcuts && active.defaultShortcuts[id]) || '';
            return `<label class="scene-hk-item">${esc(d ? d.label : id)}<input class="scene-field scene-hk-input" data-scene-hk="${esc(id)}" value="${esc(val)}" placeholder="例如 Ctrl+Alt+P（留空关闭）"></label>`;
          }).join('')}
        </div>
        <div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="scene-btn" data-scene-op="save-shortcuts">保存快捷键模板</button>
          ${active.availableActions.includes('MEDIA_SEEK_FORWARD') || active.availableActions.includes('MEDIA_SEEK_BACKWARD')
            ? `<label class="scene-muted">播客跳转秒数（待 U3 生效） <select id="sceneSeekSeconds" class="scene-field" style="min-width:80px">${[10, 15, 30, 45, 60].map((s) => `<option value="${s}"${(active.actionSettings && active.actionSettings.MEDIA_SEEK_FORWARD && active.actionSettings.MEDIA_SEEK_FORWARD.seconds === s) ? ' selected' : ''}>${s}s</option>`).join('')}</select></label>
               <button type="button" class="scene-btn" data-scene-op="save-seek">保存秒数</button>`
            : ''}
        </div>
      </div>
    ` : '<div class="scene-muted">尚未选择具体场景；可先切换任意场景后再编辑其参数。</div>';

    body.innerHTML = `
      <div class="scene-setting-row">
        <label><input type="checkbox" id="sceneShortcutToggle"${settings.shortcutsEnabled ? ' checked' : ''}> 启用场景页面内快捷键（默认关闭）</label>
        <span class="scene-muted">非系统全局快捷键；仅场景首页聚焦且无输入框焦点时生效，严禁裸键。</span>
      </div>
      <div class="scene-setting-row">
        <label><input type="checkbox" id="sceneMouseToggle"${settings.mouseMappingEnabled ? ' checked' : ''}> 启用鼠标滚轮映射（默认关闭）</label>
        <span class="scene-muted">仅在场景面板区域（#scenePanelStage）内生效，不影响经典画面或页面其它位置滚动。</span>
      </div>
      ${sceneNamePart}
      ${active && (active.availableActions || []).some((id) => id.startsWith('MEDIA_')) ? `
      <div class="scene-setting-row">
        <label class="scene-muted">可选目标媒体 App 包名（多会话消歧用，如 com.example.music）：
          <input class="scene-field" id="sceneMediaPackageInput" value="${esc(S.mediaPackageName)}" placeholder="留空则仅在可唯一判定时选择" style="margin-left:6px">
        </label>
      </div>` : ''}
      <div class="scene-setting-row" style="border-top:1px solid var(--line);padding-top:12px">
        <button type="button" class="scene-btn primary" data-scene-op="new-custom">＋ 新建自定义场景</button>
        <span class="scene-muted">可自由组合动作与快捷键；用户新建场景可删除。</span>
      </div>
    `;
  }

  function render() {
    if (root.hidden) return; // 经典视图下不重复重绘隐藏 DOM
    renderRecovery();
    renderConnAndNav();
    renderOnboard();
    renderHero();
    renderLastResult();
    renderSettings();
  }

  /* ---------------- 消息与事件绑定 ---------------- */

  window.addEventListener('pf:message', (ev) => {
    const msg = ev.detail;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'hello' || msg.type === 'state') {
      S.conn.mode = msg.mode || S.conn.mode;
      S.conn.device = msg.device || '';
      S.conn.hasDevice = Boolean(msg.hasDevice);
      if (typeof msg.volume === 'number') S.conn.volume = msg.volume;
      if (Array.isArray(msg.devices)) S.conn.devices = msg.devices;
      if (typeof msg.pairCode === 'string') S.conn.pairCode = msg.pairCode;
      if ('pairExpiresAt' in msg) S.conn.pairExpiresAt = msg.pairExpiresAt || 0;
      if (typeof msg.publicUrl === 'string') S.conn.publicUrl = msg.publicUrl;
      if (Array.isArray(msg.lanIps)) S.conn.lanIps = msg.lanIps;
      if (typeof msg.deviceBindHost === 'string') S.conn.deviceBindHost = msg.deviceBindHost;
      if ('devicePort' in msg) S.conn.devicePort = Number(msg.devicePort) > 0 ? Number(msg.devicePort) : null;
      if (Array.isArray(msg.macros)) S.conn.macros = msg.macros;
      S.conn.ready = true;
      renderConnAndNav();
      renderOnboard();
      return;
    }
    if (msg.type === 'pair') {
      S.conn.pairCode = msg.code || S.conn.pairCode;
      S.conn.pairExpiresAt = msg.pairExpiresAt || 0;
      renderConnAndNav();
      return;
    }
    if (msg.type === 'sceneState') {
      const prevActive = S.sceneState && S.sceneState.activeSceneId;
      S.sceneState = msg;
      S.catalog = new Map((msg.actions || []).map((d) => [d.id, d]));
      if (msg.activeSceneId && msg.activeSceneId !== prevActive) S.showChooser = false;
      render();
      return;
    }
    if (msg.type === 'sceneAck') {
      if (!msg.ok) {
        toast(msg.detail || '场景操作失败', true);
        return;
      }
      if (msg.op === 'save' && msg.sceneId) {
        toast('场景配置已保存');
        // 若刚新建自定义场景则自动切入
        const wasChooser = S.showChooser || !(S.sceneState && S.sceneState.activeSceneId);
        const existsActive = S.sceneState && (S.sceneState.scenes || []).some((s) => s.sceneId === msg.sceneId && s.sceneId === S.sceneState.activeSceneId);
        if (!existsActive && S.pendingSelectSaved) {
          S.pendingSelectSaved = false;
          switchScene(msg.sceneId);
        } else {
          void wasChooser;
          renderSettings();
        }
      } else if (msg.op === 'switch' && msg.sceneId) {
        switchSceneLocalConfirm(msg.sceneId);
      }
      return;
    }
    if (msg.type === 'actionResult' || msg.type === 'actionStatus') {
      if (msg.type === 'actionStatus' && S.lastClientCommandId && msg.clientCommandId && msg.clientCommandId !== S.lastClientCommandId) {
        // 来自其它标签页的进度只更新结果面板中的非当前等待（终态也展示，保证全局状态真实同步）
      }
      renderLastResult(msg);
    }
  });

  function switchSceneLocalConfirm(sceneId) {
    S.showChooser = false;
    // sceneState 广播会随后到达；若本地已有该场景可立即乐观切换面板（切换场景本身不发任何设备指令）
    if (S.sceneState) {
      S.sceneState.activeSceneId = sceneId;
      render();
    }
  }

  root.addEventListener('click', (e) => {
    const sw = e.target.closest('[data-scene-switch]');
    if (sw) { switchScene(sw.dataset.sceneSwitch); return; }

    const card = e.target.closest('[data-scene-card]');
    if (card) { switchScene(card.dataset.sceneCard); return; }

    const act = e.target.closest('[data-scene-action]');
    if (act) { act.blur(); sendSceneAction(act.dataset.sceneAction, { source: 'button' }); return; }

    const opEl = e.target.closest('[data-scene-op]');
    if (!opEl) return;
    const op = opEl.dataset.sceneOp;
    if (op === 'go-classic') { showClassic(false); return; }
    if (op === 'choose-scenes') { S.showChooser = true; renderHero(); return; }
    if (op === 'dismiss-warnings') {
      S.warnDismissedKey = ((S.sceneState && S.sceneState.warnings) || []).join('|');
      renderRecovery();
      return;
    }
    if (op === 'new-pair') { PF.send({ type: 'newPairCode' }); return; }
    if (op === 'toggle-onboard') { S.onboardCollapsed = !S.onboardCollapsed; renderOnboard(); return; }
    if (op === 'copy-pair') {
      const st = S.conn;
      const target = pairingOrigin(st);
      const code = st.pairCode || '------';
      const lines = [
        'PhoneFloat 连接手机（3 步）',
        '1) 在安卓手机上安装并打开 PhoneFloat App（用 iPhone 遥控：直接用 Safari 打开控制台，无需安装）',
        '2) 点「扫码配对」扫二维码，或手动填写：',
        '   服务器地址：' + target,
        '   配对码：' + code + (st.pairExpiresAt ? '（10 分钟内有效，过期在电脑上点「换配对码」）' : ''),
        '3) 在手机弹窗点「确认配对并连接」，再到 App 里开启无障碍服务',
      ];
      if (isLoopbackUrl(target)) {
        lines.push('提示：当前服务器地址是本机回环地址，手机连不上；请先按页面指引设置 DEVICE_HOST=电脑局域网IP 后重启服务，再重新复制。');
      }
      void copyPlain(lines.join('\n')).then((ok) => {
        toast(ok ? '配对信息已复制' : '复制失败，请长按配对码手动复制', !ok);
      });
      return;
    }
    if (op === 'copy-lan-cmd') {
      const cmdEl = document.getElementById('sceneFixCmd');
      const cmd = cmdEl ? cmdEl.textContent : lanStartCommand(S.conn);
      void copyPlain(cmd).then((ok) => {
        toast(ok ? '启动命令已复制，粘贴到 PowerShell 运行' : '复制失败，请长按命令手动复制', !ok);
      });
      return;
    }

    const active = currentScene();
    if (op === 'save-name' && active) {
      const name = (document.getElementById('sceneNameInput') || {}).value || '';
      PF.send({ type: 'sceneSave', profile: { sceneId: active.sceneId, sceneName: name }, reqId: 'n' + Date.now() });
      return;
    }
    if (op === 'save-actions' && active) {
      const list = $$('.scene-enabled-action', root).filter((c) => c.checked).map((c) => c.value);
      PF.send({ type: 'sceneSave', profile: { sceneId: active.sceneId, enabledActions: list }, reqId: 'a' + Date.now() });
      return;
    }
    if (op === 'save-shortcuts' && active) {
      const map = {};
      $$('.scene-hk-input', root).forEach((inp) => {
        const v = String(inp.value || '').trim();
        if (v) map[inp.dataset.sceneHk] = v;
      });
      PF.send({ type: 'sceneSave', profile: { sceneId: active.sceneId, defaultShortcuts: map }, reqId: 'h' + Date.now() });
      return;
    }
    if (op === 'save-seek' && active) {
      const sec = Number((document.getElementById('sceneSeekSeconds') || {}).value || 15);
      PF.send({ type: 'sceneSave', profile: { sceneId: active.sceneId, actionSettings: { MEDIA_SEEK_BACKWARD: { seconds: sec }, MEDIA_SEEK_FORWARD: { seconds: sec } } }, reqId: 's' + Date.now() });
      return;
    }
    if (op === 'reset-builtin' && active) {
      PF.send({ type: 'sceneReset', sceneId: active.sceneId, reqId: 'r' + Date.now() });
      return;
    }
    if (op === 'delete-current' && active) {
      PF.send({ type: 'sceneDelete', sceneId: active.sceneId, reqId: 'd' + Date.now() });
      return;
    }
    if (op === 'new-custom') {
      S.pendingSelectSaved = true;
      PF.send({
        type: 'sceneSave',
        profile: {
          sceneName: '自定义场景 ' + (((S.sceneState && S.sceneState.scenes.filter((s) => s.custom && !s.builtin).length) || 0) + 1),
          description: '用户自建场景（全部动作走统一 Action Engine）',
          availableActions: Array.from(S.catalog.keys()),
          enabledActions: ['SWIPE_UP', 'SWIPE_DOWN', 'SHORT_VIDEO_TOGGLE_PLAY', 'NAV_BACK'],
          defaultShortcuts: { SWIPE_UP: 'Ctrl+Alt+ArrowDown', SWIPE_DOWN: 'Ctrl+Alt+ArrowUp' },
        },
        reqId: 'nc' + Date.now(),
      });
      return;
    }
  });

  root.addEventListener('change', (e) => {
    if (e.target.id === 'sceneShortcutToggle') {
      PF.send({ type: 'sceneSettings', settings: { shortcutsEnabled: Boolean(e.target.checked) }, reqId: 'st' + Date.now() });
      toast(e.target.checked ? '场景页面内快捷键已开启（仅 Ctrl/Alt 组合）' : '场景快捷键已关闭');
    } else if (e.target.id === 'sceneMouseToggle') {
      PF.send({ type: 'sceneSettings', settings: { mouseMappingEnabled: Boolean(e.target.checked) }, reqId: 'sm' + Date.now() });
      toast(e.target.checked ? '滚轮映射已开启（仅在场景面板内生效）' : '滚轮映射已关闭');
    } else if (e.target.id === 'sceneMacroSelect') {
      S.selectedMacroId = e.target.value || '';
    } else if (e.target.id === 'sceneMediaPackageInput') {
      S.mediaPackageName = String(e.target.value || '').trim();
    }
  });

  function comboFromEvent(e) {
    if (!e.ctrlKey && !e.altKey && !e.metaKey) return ''; // 禁裸键 / 仅 Shift
    const mods = [];
    if (e.ctrlKey) mods.push('Ctrl');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    if (e.metaKey) mods.push('Meta');
    let key = e.key || '';
    if (!key || ['Control', 'Alt', 'Shift', 'Meta'].includes(key)) return '';
    if (key === ' ') key = 'Space';
    else if (/^[a-z]$/.test(key)) key = key.toUpperCase();
    return mods.concat(key).join('+');
  }

  document.addEventListener('keydown', (e) => {
    if (!isSceneViewActive()) return;
    if (!S.sceneState || !S.sceneState.settings || !S.sceneState.settings.shortcutsEnabled) return;
    if (e.repeat) return; // 防按住连发非幂等滑动
    const t = e.target;
    const tag = t && t.tagName ? t.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || (t && (t.isContentEditable || tag === 'a'))) return;

    const combo = comboFromEvent(e);
    if (!combo) return;
    const scene = currentScene();
    if (!scene || !scene.defaultShortcuts) return;
    const hit = Object.keys(scene.defaultShortcuts).find((actionId) => scene.defaultShortcuts[actionId] === combo);
    if (!hit) return;
    if (!scene.enabledActions.includes(hit)) return; // 只触发当前启用显示的动作
    e.preventDefault();
    sendSceneAction(hit, { source: 'hotkey' });
  });

  // 滚轮只在场景面板 #scenePanelStage 内、且开关打开时映射（默认关闭）
  root.addEventListener('wheel', (e) => {
    if (!isSceneViewActive()) return;
    if (!S.sceneState || !S.sceneState.settings || !S.sceneState.settings.mouseMappingEnabled) return;
    const stageEl = e.target && e.target.closest ? e.target.closest('#scenePanelStage') : null;
    if (!stageEl || (e.target.closest && e.target.closest('input, select, textarea'))) return;
    const scene = currentScene();
    if (!scene) return;
    const now = performance.now();
    if (now < S.wheelLockUntil || !e.deltaY) return;

    const mapped = e.deltaY > 0 ? scene.mouseMappings.wheelDown : scene.mouseMappings.wheelUp;
    if (!mapped || !(scene.availableActions || []).includes(mapped)) return;
    S.wheelLockUntil = now + 420;
    e.preventDefault();
    sendSceneAction(mapped, { source: 'mouse-wheel' });
  }, { passive: false });

  if (switchBtn) {
    switchBtn.addEventListener('click', () => {
      switchBtn.blur();
      if (isSceneViewActive()) showClassic(false);
      else showScene();
    });
  }

  window.PFScene = {
    isSceneViewActive,
    showScene,
    showClassic,
    switchScene,
    sendAction: (actionId, params = {}, source = 'api') => sendSceneAction(actionId, { params, source }),
    getState: () => ({
      view: S.view,
      activeSceneId: S.sceneState ? S.sceneState.activeSceneId : null,
      lastResult: S.lastResult,
      settings: S.sceneState ? S.sceneState.settings : null,
    }),
  };

  setInterval(() => {
    if (!isSceneViewActive()) return;
    if (S.conn.ready) renderPairMeta();
  }, 1000);

  renderSkeleton();
  applyView(shouldStartInClassic() ? 'classic' : 'scene', { updateUrl: false });
})();
