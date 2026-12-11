"use client";

/**
 * 서버 연결 감독관 — fetch 실패를 전역 감지해 오버레이 표시,
 * 서버 복귀 시 자동 리로드. 서버가 죽어도 이 컴포넌트는 정적 페이지 위에서 계속 동작한다.
 */
import React, { useCallback, useEffect, useRef, useState } from "react";

export default function ReconnectGuard() {
  const [down, setDown] = useState(false);
  const [secs, setSecs] = useState(0);
  const [updateNote, setUpdateNote] = useState("");
  const failCount = useRef(0);
  const wasDown = useRef(false);

  const ping = useCallback(async (): Promise<boolean> => {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 4000);
      const r = await fetch("/update/status", { cache: "no-store", signal: ctrl.signal });
      clearTimeout(t);
      return r.ok;
    } catch {
      return false;
    }
  }, []);

  useEffect(() => {
    let stopped = false;

    const loop = async () => {
      while (!stopped) {
        const ok = await ping();
        if (stopped) return;
        if (ok) {
          failCount.current = 0;
          if (wasDown.current) {
            // 복귀 — 잠깐 보여주고 새로고침 (새 코드/청크 로드용)
            setUpdateNote("복구됐습니다! 새로고침합니다…");
            setTimeout(() => window.location.reload(), 1200);
            return;
          }
          setDown(false);
          await new Promise((r) => setTimeout(r, 10000));
        } else {
          failCount.current += 1;
          if (failCount.current >= 2) {
            wasDown.current = true;
            setDown(true);
            setSecs((s) => s + 5);
            await new Promise((r) => setTimeout(r, 5000));
            setSecs((s) => s);
          } else {
            await new Promise((r) => setTimeout(r, 2000));
          }
        }
      }
    };
    loop();
    return () => {
      stopped = true;
    };
  }, [ping]);

  if (!down) return null;

  return (
    <div
      className="fixed inset-0 z-[9999] flex flex-col items-center justify-center gap-4 bg-zinc-950/95 backdrop-blur"
      role="alertdialog"
      aria-label="서버 재접속 대기"
    >
      <div className="flex h-12 w-12 items-center justify-center">
        <span className="h-10 w-10 animate-spin rounded-full border-4 border-zinc-700 border-t-amber-500" />
      </div>
      <div className="text-lg font-semibold text-zinc-100">서버에 연결할 수 없습니다</div>
      <p className="max-w-md text-center text-sm text-zinc-400 leading-relaxed">
        재접속 시도 중… ({secs}초 경과)
        <br />
        업데이트 적용 중이라면 잠시 후 자동으로 돌아옵니다.
        <br />
        <span className="text-zinc-500">1분 이상 지속되면 트레이 아이콘에서 서버를 시작해 주세요.</span>
      </p>
      {updateNote && (
        <div className="rounded-lg border border-emerald-800 bg-emerald-950/50 px-4 py-2 text-sm text-emerald-300">
          {updateNote}
        </div>
      )}
    </div>
  );
}
