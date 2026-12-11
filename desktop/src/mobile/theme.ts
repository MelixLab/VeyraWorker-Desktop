import type { ThemePalette, ThemePreference } from '../api';
import { applyTheme, isPalette, resolveTheme, systemTheme } from '../theme/theme';

/*
 * 手机壳的主题状态。
 *
 * 桌面端由 ThemeProvider 把结果写到 <html data-theme data-palette>；手机壳没有那层
 * Provider，之前也没写这两个属性，于是永远命中 tokens.css 的 :root 深色默认值 ——
 * 桌面是浅色 + 某个配色时，两边根本不是一个观感。这里把同一套 applyTheme 接上。
 */

const PREF_KEY = 'veyra:mobile-theme';
const PALETTE_KEY = 'veyra:mobile-palette';

export function readPreference(): ThemePreference {
  try {
    const value = localStorage.getItem(PREF_KEY);
    if (value === 'light' || value === 'dark' || value === 'system') return value;
  } catch {
    // localStorage 不可用时忽略
  }
  return 'system';
}

export function readPalette(): ThemePalette {
  try {
    const value = localStorage.getItem(PALETTE_KEY);
    if (isPalette(value)) return value;
  } catch {
    // 忽略
  }
  return 'classic';
}

export function storePreference(next: ThemePreference): void {
  try {
    localStorage.setItem(PREF_KEY, next);
  } catch {
    // 忽略
  }
}

export function storePalette(next: ThemePalette): void {
  try {
    localStorage.setItem(PALETTE_KEY, next);
  } catch {
    // 忽略
  }
}

/** 一次性写两个属性；分两次写会渲染出一帧「新明暗 + 旧配色」的错色。 */
export function apply(preference: ThemePreference, palette: ThemePalette): void {
  applyTheme(resolveTheme(preference), palette);
}

/** 偏好为 system 时跟随系统切换；返回取消订阅函数。 */
export function watchSystem(onChange: () => void): () => void {
  if (typeof matchMedia !== 'function') return () => {};
  const media = matchMedia('(prefers-color-scheme: dark)');
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

export { resolveTheme, systemTheme };
