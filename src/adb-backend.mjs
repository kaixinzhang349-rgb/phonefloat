/**
 * adb-backend.mjs — ADB 后端（从原 server.mjs 行为等价抽取）
 * 默认不启用：只有显式 wantAdb（--adb）为 true 时才执行 ADB 探测；手机锁定目标离线时不会被静默调用。
 */
import { spawnSync, execFile } from 'node:child_process';
import { clamp } from './protocol-v1.mjs';

export function createAdbBackend({ adbPath = 'adb', wantAdb = false, onVolumeChange = () => {} } = {}) {
  const state = {
    enabled: Boolean(wantAdb),
    ok: false,
    serial: '',
    device: '等待检测设备',
    w: 1080,
    h: 2400,
    volume: 8,
    maxVolume: 15,
  };

  function adbExec(args, timeout = 5000) {
    return new Promise((resolve) => {
      const finalArgs = (state.serial ? ['-s', state.serial, ...args] : args).map(String);
      execFile(adbPath, finalArgs, { timeout, windowsHide: true }, (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout || ''),
          detail: err ? (String(stderr || '').trim() || err.message).slice(0, 200) : '',
        });
      });
    });
  }

  function refreshAdb() {
    if (!state.enabled) return;
    const ver = spawnSync(adbPath, ['version'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
    if (ver.error || ver.status !== 0) {
      state.ok = false;
      state.device = '未找到 adb（回退演示）';
      console.warn('[adb] 未找到 adb，回退演示模式');
      return;
    }
    const dev = spawnSync(adbPath, ['devices'], { encoding: 'utf8', timeout: 6000, windowsHide: true });
    const rows = String(dev.stdout || '')
      .split(/\r?\n/).map((l) => l.trim())
      .filter((l) => l && !l.startsWith('List of devices'))
      .map((l) => l.split(/\s+/)).filter((p) => p[1] === 'device');
    if (!rows.length) {
      state.ok = false;
      state.serial = '';
      state.device = '未检测到已授权设备';
      console.warn('[adb] 没有 device 状态设备');
      return;
    }
    state.serial = rows[0][0];
    const size = spawnSync(adbPath, ['-s', state.serial, 'shell', 'wm', 'size'], { encoding: 'utf8', timeout: 6000, windowsHide: true });
    const out = String(size.stdout || '');
    const m = out.match(/Override size:\s*(\d+)x(\d+)/) || out.match(/Physical size:\s*(\d+)x(\d+)/);
    if (m) { state.w = Number(m[1]); state.h = Number(m[2]); }
    const model = spawnSync(adbPath, ['-s', state.serial, 'shell', 'getprop', 'ro.product.model'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    const name = String(model.stdout || '').trim();
    state.ok = true;
    state.device = name ? `${name}（${state.serial}）` : state.serial;
    const vol = spawnSync(adbPath, ['-s', state.serial, 'shell', 'cmd', 'media_session', 'volume', '--stream', '3', '--get'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    const vm = String(vol.stdout || '').match(/volume is (\d+) in range \[(\d+)\.\.(\d+)\]/);
    if (vm) {
      state.volume = Number(vm[1]);
      state.maxVolume = Number(vm[3]);
    }
    console.log(`[adb] 已连接 ${state.device}，屏幕 ${state.w}x${state.h}，媒体音量 ${state.volume}/${state.maxVolume}`);
  }

  async function execute(cmd) {
    const { w, h } = state;
    switch (cmd.action) {
      case 'swipe': {
        const up = cmd.dir !== 'down';
        const x = Math.round(w * 0.5);
        const y1 = Math.round(h * (up ? 0.74 : 0.28));
        const y2 = Math.round(h * (up ? 0.28 : 0.74));
        return adbExec(['shell', 'input', 'swipe', x, y1, x, y2, 200]);
      }
      case 'tap': return adbExec(['shell', 'input', 'tap', Math.round(cmd.x * w), Math.round(cmd.y * h)]);
      case 'back': return adbExec(['shell', 'input', 'keyevent', '4']);
      case 'home': return adbExec(['shell', 'input', 'keyevent', '3']);
      case 'volume': {
        const r = await adbExec(['shell', 'input', 'keyevent', cmd.delta > 0 ? '24' : '25']);
        if (r.ok) {
          state.volume = clamp(state.volume + cmd.delta, 0, state.maxVolume);
          onVolumeChange();
        }
        return { ok: r.ok, detail: r.detail || '' };
      }
      case 'setVolume': {
        const target = clamp(cmd.value, 0, state.maxVolume);
        const r = await adbExec(['shell', 'cmd', 'media_session', 'volume', '--stream', '3', '--set', target]);
        if (r.ok) {
          state.volume = target;
          onVolumeChange();
        }
        return { ok: r.ok, detail: r.detail || '' };
      }
      default:
        return { ok: false, detail: '未知动作' };
    }
  }

  return { state, refreshAdb, execute };
}
