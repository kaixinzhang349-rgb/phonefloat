/* PhoneFloat 新手引导页（/connect.html）：参数优先从 location.hash 读取（# 后内容不发给服务器、不进访问日志）。 */
(() => {
  'use strict';
  const DEFAULT_RELEASES = 'https://github.com/kaixinzhang349-rgb/phonefloat/releases';

  const $ = (id) => document.getElementById(id);
  const alertEl = $('connectAlert');
  const openBtn = $('btnOpenApp');
  const dlBtn = $('btnDownloadApk');
  const manualCodeEl = $('manualCode');
  const legacyCodeBox = $('legacyCodeBox');
  const packEl = $('manualPackText');
  const aiEl = $('aiReadableText');
  const modeIntroEl = $('modeIntro');
  const isAppleMobile = /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  function parsePairs(raw) {
    const out = Object.create(null);
    if (!raw) return { ok: false, reason: '链接里没有参数（请复制完整链接，包含 # 后面的内容）' };
    for (const part of raw.split('&')) {
      if (!part) continue;
      const eq = part.indexOf('=');
      const rk = eq >= 0 ? part.slice(0, eq) : part;
      const rv = eq >= 0 ? part.slice(eq + 1) : '';
      let k, v;
      try {
        k = decodeURIComponent(rk.replace(/\+/g, ' '));
        v = decodeURIComponent(rv.replace(/\+/g, ' '));
      } catch {
        return { ok: false, reason: '链接参数编码损坏，请让分享的人重新复制链接' };
      }
      if (!k || Object.prototype.hasOwnProperty.call(out, k)) {
        return { ok: false, reason: '链接存在重复或非法参数名，请重新复制' };
      }
      out[k] = v;
    }
    return { ok: true, params: out };
  }

  function isPrivateLanIpv4(host) {
    if (!host || host.length > 15) return false;
    const parts = host.split('.');
    if (parts.length !== 4) return false;
    const nums = [];
    for (const p of parts) {
      if (!/^\d{1,3}$/.test(p) || (p.length > 1 && p[0] === '0')) return false;
      const n = Number(p);
      if (n < 0 || n > 255) return false;
      nums.push(n);
    }
    return nums[0] === 10 || (nums[0] === 172 && nums[1] >= 16 && nums[1] <= 31) || (nums[0] === 192 && nums[1] === 168);
  }

  function isLoopbackHost(h) {
    const s = String(h || '').toLowerCase();
    return s === '127.0.0.1' || s === 'localhost' || s === '::1' || s === '[::1]';
  }

  function setDisabled(reason) {
    openBtn.classList.add('disabled');
    openBtn.setAttribute('aria-disabled', 'true');
    openBtn.removeAttribute('href');
    openBtn.textContent = reason || '链接不可用，无法唤起 APP';
    $('qrBox').style.display = 'none';
  }

  function safeHttpUrl(raw, fallback) {
    if (!raw) return fallback;
    try {
      const u = new URL(raw);
      if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return fallback;
      return u.href;
    } catch {
      return fallback;
    }
  }

  function render() {
    if (isAppleMobile) {
      document.body.classList.add('apple-mobile');
      $('appleConsoleNotice').hidden = false;
      $('connectHeroText').textContent = '在 Safari 中控制已连接的 Android 手机；iOS 被控端暂未提供。';
      alertEl.className = 'alert warn';
      alertEl.textContent = '当前是 iPhone / iPad：请使用下方网页控制台入口。Android 安装与配对步骤已为你隐藏。';
      return;
    }

    const rawHash = location.hash && location.hash.length > 1 ? location.hash.slice(1) : '';
    const rawQuery = location.search && location.search.length > 1 ? location.search.slice(1) : '';
    const parsed = parsePairs(rawHash || rawQuery);
    const params = parsed.params || {};

    dlBtn.href = safeHttpUrl(params.apk, DEFAULT_RELEASES);

    if (!parsed.ok) {
      alertEl.className = 'alert err';
      alertEl.textContent = '无法读取配对参数：' + parsed.reason;
      modeIntroEl.textContent = '请向分享者重新索要最新的配对链接。';
      setDisabled('重新获取有效链接后再试');
      aiEl.textContent = '状态：参数无效（' + parsed.reason + '）\n请分享者回到电脑工作台「一键分享给同事 / 新手」重新点击复制链接。';
      return;
    }

    const server = String(params.server || '');
    if (!server || server.length > 200 || server !== server.trim()) {
      alertEl.className = 'alert err';
      alertEl.textContent = '配对链接里缺少有效的服务器地址 server。请让分享者重新复制完整链接。';
      setDisabled('服务器地址无效');
      return;
    }
    let su = null;
    try { su = new URL(server); } catch { su = null; }
    if (!su || (su.protocol !== 'http:' && su.protocol !== 'https:') || su.username || su.password || su.search || su.hash) {
      alertEl.className = 'alert err';
      alertEl.textContent = '服务器地址格式不合规（不能带账号密码、query 或 #）。';
      setDisabled('服务器地址格式不合规');
      return;
    }

    const cleanServer = server.replace(/\/+$/, '');
    const loopback = isLoopbackHost(su.hostname) || isLoopbackHost(su.host.replace(/:\d+$/, ''));
    const privateHttp = su.protocol === 'http:' && isPrivateLanIpv4(su.hostname);
    if (su.protocol === 'http:' && !loopback && !privateHttp) {
      alertEl.className = 'alert err';
      alertEl.textContent = '安全拦截：链接里的服务器是公网/非私网明文 http 地址，会暴露配对令牌，已禁止配对。请让分享者使用 HTTPS 地址，或 192.168.x.x 等局域网私网地址。';
      setDisabled('公网明文 http 已安全拦截');
      aiEl.textContent = '状态：已拦截公网明文 http 配对请求（server=' + cleanServer + '）。请使用 HTTPS 链接。';
      return;
    }

    const v = params.v || '';
    let deepLink = '';
    let modeLabel = '';
    let packText = '';
    let jsonObj = null;

    if (v === '2') {
      const pid = params.pairingId || '';
      const sec = params.secret || '';
      const expStr = params.exp || '';
      if (params.code !== undefined || !/^pp_[0-9a-f]{32}$/.test(pid) || !/^[A-Za-z0-9_-]{32}$/.test(sec) || !/^\d{13}$/.test(expStr)) {
        alertEl.className = 'alert err';
        alertEl.textContent = 'V2 安全配对参数不完整或格式不符，请让分享者点击「刷新安全配对码」后重新分享。';
        setDisabled('配对参数不完整');
        return;
      }
      const exp = Number(expStr);
      if (exp <= Date.now()) {
        alertEl.className = 'alert err';
        alertEl.textContent = '这条安全配对链接已经过期了。请让分享者在电脑上点「刷新安全配对码」后，重新发一条新链接给你（过期链接不能再用，防止旧链接被重放）。';
        modeIntroEl.textContent = '过期时间：' + new Date(exp).toLocaleTimeString();
        setDisabled('链接已过期，请索要新链接');
        aiEl.textContent = '状态：V2 配对链接已过期（exp=' + expStr + '），请勿继续尝试，请用户向分享者索取新链接。';
        return;
      }
      deepLink = 'phonefloat://pair?v=2&server=' + encodeURIComponent(cleanServer) + '&pairingId=' + pid + '&secret=' + sec + '&exp=' + expStr;
      const encServerLen = encodeURIComponent(cleanServer).length;
      const byteLen = new TextEncoder().encode(deepLink).length;
      if (byteLen !== 133 + encServerLen || byteLen > 333) {
        alertEl.className = 'alert err';
        alertEl.textContent = '服务器地址编码后过长，配对链接超出安全长度限制，请更换较短的服务器地址重新分享。';
        setDisabled('链接超长');
        return;
      }
      legacyCodeBox.style.display = 'none';
      const leftSec = Math.max(0, Math.round((exp - Date.now()) / 1000));
      modeLabel = 'V2 安全加密配对（一次性密钥，剩余约 ' + leftSec + ' 秒有效）';
      modeIntroEl.textContent = '本链接使用一次性加密配对，不用手输配对码。有效期剩约 ' + leftSec + ' 秒，请尽快确认。';
      jsonObj = { server: cleanServer, v: '2', pairingId: pid, secret: sec, exp: exp };
      packText = 'PhoneFloat V2 安全配对\n配对链接：' + deepLink + '\n参数 JSON：' + JSON.stringify(jsonObj) + '\n（打开 APP 点「从剪贴板粘贴并一键配对」即可识别）';
    } else if (!v || v === '1') {
      if (params.pairingId !== undefined || params.secret !== undefined || params.exp !== undefined) {
        alertEl.className = 'alert err';
        alertEl.textContent = '配对链接模式参数混杂（V1 中混入 V2 字段），已拒绝。';
        setDisabled('参数混杂已拦截');
        return;
      }
      const code = params.code || '';
      if (!/^\d{6}$/.test(code)) {
        alertEl.className = 'alert err';
        alertEl.textContent = '链接里的 6 位配对码格式不正确，请让分享者重新复制链接。';
        setDisabled('配对码格式错误');
        return;
      }
      deepLink = 'phonefloat://pair?server=' + encodeURIComponent(cleanServer) + '&code=' + code;
      manualCodeEl.textContent = code;
      modeLabel = '6 位临时配对码配对（限时有效）';
      modeIntroEl.textContent = '点下面大按钮唤起 APP，会自动填好服务器地址与配对码，弹窗确认即可连接。';
      jsonObj = { server: cleanServer, code: code };
      packText = 'PhoneFloat 手机配对\n服务器地址：' + cleanServer + '\n配对码：' + code + '\n配对链接：' + deepLink + '\n参数 JSON：' + JSON.stringify(jsonObj) + '\n（也可以复制这段文字后在 APP 点「从剪贴板粘贴并一键配对」）';
    } else {
      alertEl.className = 'alert err';
      alertEl.textContent = '不支持的链接版本 v=' + v + '，请让分享者更新页面后重新分享。';
      setDisabled('版本不支持');
      return;
    }

    openBtn.classList.remove('disabled');
    openBtn.removeAttribute('aria-disabled');
    openBtn.textContent = '打开 APP 自动填入并确认配对';
    openBtn.setAttribute('href', deepLink);
    packEl.value = packText;

    // 二维码渲染（失败不影响主按钮）
    try {
      if (typeof window.qrcode === 'function') {
        const qr = window.qrcode(0, 'M');
        qr.addData(deepLink);
        qr.make();
        $('connectQr').src = qr.createDataURL(4, 2);
      } else {
        $('qrBox').style.display = 'none';
      }
    } catch { $('qrBox').style.display = 'none'; }

    if (loopback) {
      alertEl.className = 'alert warn';
      alertEl.innerHTML = '';
      const p1 = document.createElement('div');
      p1.textContent = '注意：当前链接的服务器地址是 ' + cleanServer + '（本机回环地址）。';
      const p2 = document.createElement('div');
      p2.style.fontSize = '13px';
      p2.style.fontWeight = '400';
      p2.textContent = '127.0.0.1 代表「这台手机自己」。只有在 USB 线连接电脑并配置了 adb reverse，或同机模拟器调试时才点下面按钮；普通 Wi-Fi 手机请让分享者选择电脑的局域网 IP（192.168.x.x）重新生成链接。';
      alertEl.appendChild(p1);
      alertEl.appendChild(p2);
    } else if (privateHttp) {
      alertEl.className = 'alert warn';
      alertEl.textContent = '已就绪（局域网模式）：服务器 ' + cleanServer + '。这是同一 Wi-Fi 内的明文连接，请仅在自家或可信办公网络使用，公共 Wi-Fi 请勿连接。';
    } else {
      alertEl.className = 'alert ok';
      alertEl.textContent = '配对信息已就绪（HTTPS 加密连接）：服务器 ' + cleanServer + '。点下方「打开 APP」即可。';
    }

    aiEl.textContent = [
      '# PhoneFloat 配对参数与操作指引（纯文本，供豆包 / WorkBuddy 等 AI 助手阅读）',
      '- 当前模式：' + modeLabel,
      '- 服务器基地址 server：' + cleanServer,
      '- 地址安全属性：' + (loopback ? '回环地址（仅同机/USB adb reverse 可用）' : privateHttp ? 'RFC1918 私网局域网 HTTP（明文仅限可信 Wi-Fi）' : 'HTTPS 加密链路'),
      '- 直达 APP 协议链接：' + deepLink,
      '- 参数 JSON（可直接解析，勿增删改字段）：' + JSON.stringify(jsonObj),
      '- 本分享不含 apiToken / 长期设备 token（pfd_），仅含限时配对凭据。',
      '给 AI 的建议执行方式：',
      '1) 如果你是豆包等对话助手：请提醒用户在手机浏览器中打开本引导页并点击大按钮唤起 APP，或在 APP 首页粘贴上面的「配对链接」点「从剪贴板粘贴并一键配对」，最后在确认弹窗核对 server 后手动确认。',
      '2) 如果你是 WorkBuddy 等可执行命令的助手：可用 curl 访问 ' + cleanServer + '/health 验证服务可达（无需也不应附带任何 apiToken），然后引导用户在手机 APP 上完成上述确认配对；不要替用户跳过确认弹窗或把地址改成公网明文 http。',
      '3) 配对完成后提醒用户在系统设置里为「PhoneFloat 手机端」开启无障碍服务，否则无法执行点击/滑动手势。',
    ].join('\n');
  }

  $('btnCopyPack').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(packEl.value);
      $('btnCopyPack').textContent = '已复制！现在去 APP 点「从剪贴板粘贴并一键配对」';
    } catch {
      packEl.select();
      packEl.setSelectionRange(0, packEl.value.length);
      let copied = false;
      try { copied = document.execCommand('copy') === true; } catch { copied = false; }
      $('btnCopyPack').textContent = copied ? '已复制！去 APP 粘贴即可' : '请长按上方文本框手动复制';
    }
  });

  window.addEventListener('hashchange', () => { render(); });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', render);
  } else {
    render();
  }
})();
