"use client";

// Sing Mode 전역 상태 — localStorage 기반 (페이지 이동 간 유지)
export const SING_MODE_KEY = "pm_sing_mode";
export const SING_VOCAL_KEY = "pm_sing_vocal";
export const SING_VOCAL_STEPS = [0, 15, 30, 50, 100]; // 인덱스 0=음소거 … 4=100%

export function isSingMode(): boolean {
  try {
    return localStorage.getItem(SING_MODE_KEY) === "1";
  } catch {
    return false;
  }
}

export function setSingMode(v: boolean): void {
  try {
    localStorage.setItem(SING_MODE_KEY, v ? "1" : "0");
  } catch {}
  window.dispatchEvent(new Event("pm-sing-mode"));
  // standalone 셸이 백엔드 상태를 폴링해 네이티브 전체화면을 제어함
  try {
    fetch("/settings/sing-mode", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ on: v }),
    }).catch(() => {});
  } catch {}
}

// 페이지 로드 시 셸과 상태 동기화 (앱 재시작 후에도 전체화면 복원)
export function syncSingMode(): void {
  const v = isSingMode();
  try {
    fetch("/settings/sing-mode", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ on: v }),
    }).catch(() => {});
  } catch {}
}

export function singVocalIdx(): number {
  try {
    const v = Number(localStorage.getItem(SING_VOCAL_KEY) ?? "0");
    const i = SING_VOCAL_STEPS.indexOf(v);
    return i >= 0 ? i : 0;
  } catch {
    return 0;
  }
}

export function setSingVocalIdx(i: number): void {
  const clamped = Math.max(0, Math.min(SING_VOCAL_STEPS.length - 1, i));
  try {
    localStorage.setItem(SING_VOCAL_KEY, String(SING_VOCAL_STEPS[clamped]));
  } catch {}
  window.dispatchEvent(new Event("pm-sing-vocal"));
}

export function singVocalLabel(idx: number): string {
  const v = SING_VOCAL_STEPS[idx];
  return v === 0 ? "음소거" : `${v}%`;
}

// ---- Sing Mode 키(Transpose, 세미톤) — ±6 범위. 세션 동안 유지되지만 곡을 로드할 때마다 원키(0)로 리셋됨 ----
export const SING_KEY_KEY = "pm_sing_key";
export const SING_KEY_LIMIT = 6;

export function singKeySemi(): number {
  try {
    const n = Number(localStorage.getItem(SING_KEY_KEY) ?? "0");
    if (!Number.isFinite(n)) return 0;
    return Math.max(-SING_KEY_LIMIT, Math.min(SING_KEY_LIMIT, Math.round(n)));
  } catch {
    return 0;
  }
}

export function setSingKeySemi(n: number): void {
  const clamped = Math.max(-SING_KEY_LIMIT, Math.min(SING_KEY_LIMIT, Math.round(n)));
  try {
    localStorage.setItem(SING_KEY_KEY, String(clamped));
  } catch {}
  window.dispatchEvent(new Event("pm-sing-key"));
}
