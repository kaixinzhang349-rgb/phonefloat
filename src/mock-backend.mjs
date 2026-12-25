/**
 * mock-backend.mjs — Mock 演示后端
 * 只模拟状态变更，返回值显式带 simulated:true，不冒充真实手机执行；不与真机音量状态混用。
 */
import { clamp } from './protocol-v1.mjs';

export function createMockBackend() {
  const state = { volume: 8, maxVolume: 15 };

  function execute(cmd) {
    if (cmd.action === 'setVolume') state.volume = clamp(cmd.value, 0, state.maxVolume);
    else if (cmd.action === 'volume') state.volume = clamp(state.volume + cmd.delta, 0, state.maxVolume);
    return { ok: true, detail: 'mock', simulated: true };
  }

  function getState() {
    return { ...state };
  }

  return { execute, getState };
}
