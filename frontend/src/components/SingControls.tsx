"use client";
import { Pause, Play } from "lucide-react";
import { setSingMode, SING_VOCAL_STEPS } from "../lib/singmode";

export function SingControls({
  togglePlay, canPlay, isPlaying, audioReady, jumpSeconds,
  singKey, setSingKeySemi, keyKnown, keyTonic, shiftTonic,
  singVocalIdxS, setSingVocalIdx, setSingLibOpen, fsActive, nowTitle, videoId,
  transposing, transposePct, onSaveSingSettings,
}: {
  togglePlay: () => void;
  canPlay: boolean;
  isPlaying: boolean;
  audioReady: boolean;
  jumpSeconds: (n: number) => void;
  singKey: number;
  setSingKeySemi: (n: number) => void;
  keyKnown: boolean;
  keyTonic: string;
  shiftTonic: (tonic: string, delta: number) => string;
  singVocalIdxS: number;
  setSingVocalIdx: (n: number) => void;
  setSingLibOpen: (v: boolean) => void;
  fsActive: boolean;
  nowTitle: string | null;
  videoId: string;
  transposing: boolean;
  transposePct: number;
  onSaveSingSettings: (remember: boolean) => Promise<void>;
}) {
  return (
    <>
        {/* 좌하단 재생 컨트롤 — 재생/일시정지 + ±5s */}
        <div className="absolute bottom-8 left-8 flex items-center gap-3 pointer-events-auto">
          <button
            onClick={togglePlay}
            disabled={!canPlay}
            className="w-24 h-24 rounded-2xl border border-zinc-600 bg-black/60 backdrop-blur text-white flex items-center justify-center disabled:opacity-30 active:scale-95 transition"
            aria-label={isPlaying ? "일시정지" : "재생"}
          >
            {isPlaying ? <Pause size={36} /> : <Play size={36} />}
          </button>
          <button
            onClick={() => jumpSeconds(-5)}
            disabled={!audioReady}
            className="w-24 h-24 rounded-2xl border border-zinc-600 bg-black/60 backdrop-blur text-white text-xl font-bold flex items-center justify-center disabled:opacity-30 active:scale-95 transition"
          >
            ⟪ 5s
          </button>
          <button
            onClick={() => jumpSeconds(5)}
            disabled={!audioReady}
            className="w-24 h-24 rounded-2xl border border-zinc-600 bg-black/60 backdrop-blur text-white text-xl font-bold flex items-center justify-center disabled:opacity-30 active:scale-95 transition"
          >
            5s ⟫
          </button>
        </div>
        {/* 우하단 보컬+키 컨트롤 — 터치 친화 대형 버튼 */}
        <div className="absolute bottom-8 right-8 flex items-center gap-4 pointer-events-auto">
          <div className="flex items-center gap-2 mr-4">
            <button
              onClick={async () => { await onSaveSingSettings(true); }}
              className="w-12 h-24 rounded-2xl border border-amber-700 bg-amber-950/60 backdrop-blur text-amber-200 text-lg active:scale-95 transition"
              title="이 곡의 싱 설정 저장 (키+보컬) — 다음 로드부터 적용"
            >
              💾
            </button>
            <button
              onClick={async () => { await onSaveSingSettings(false); }}
              className="w-12 h-24 rounded-2xl border border-zinc-700 bg-black/60 backdrop-blur text-zinc-400 text-lg active:scale-95 transition"
              title="곡별 설정 기억 해제 — 기본값(보컬 0%·원키)로 시작"
            >
              🧹
            </button>
            <button
              onClick={() => setSingKeySemi(singKey - 1)}
              disabled={singKey <= -6}
              className="w-20 h-24 rounded-2xl border border-zinc-600 bg-black/60 backdrop-blur text-white text-base font-semibold disabled:opacity-30 active:scale-95 transition"
            >
              Key−
            </button>
            <div className="w-24 h-24 rounded-2xl border border-zinc-700 bg-black/60 backdrop-blur text-white text-center flex flex-col justify-center">
              <div className="text-[11px] text-zinc-400">Key</div>
              <div className="text-lg font-bold leading-tight">
                {singKey === 0 ? "원키" : singKey > 0 ? `+${singKey}` : String(singKey)}
              </div>
              <div className="text-xs text-amber-300 font-semibold">{keyKnown ? shiftTonic(keyTonic, singKey) : ""}</div>
              {transposing ? (
                <div className="text-[10px] text-amber-300">rubberband {transposePct}%</div>
              ) : null}
            </div>
            <button
              onClick={() => setSingKeySemi(singKey + 1)}
              disabled={singKey >= 6}
              className="w-20 h-24 rounded-2xl border border-zinc-600 bg-black/60 backdrop-blur text-white text-base font-semibold disabled:opacity-30 active:scale-95 transition"
            >
              Key+
            </button>
          </div>
          <button
            onClick={() => { const n = singVocalIdxS - 1; setSingVocalIdx(n); }}
            disabled={singVocalIdxS === 0}
            className="w-24 h-24 rounded-2xl border border-zinc-600 bg-black/60 backdrop-blur text-white text-base font-semibold disabled:opacity-30 active:scale-95 transition"
          >
            Vocal−
          </button>
          <button
            onClick={() => setSingVocalIdx(0)}
            className="w-24 h-24 rounded-2xl border border-zinc-600 bg-black/60 backdrop-blur text-white text-base font-semibold active:scale-95 transition"
          >
            Vocal
            <br />
            Mute
          </button>
          <button
            onClick={() => { const n = singVocalIdxS + 1; setSingVocalIdx(n); }}
            disabled={singVocalIdxS === SING_VOCAL_STEPS.length - 1}
            className="w-24 h-24 rounded-2xl border border-zinc-600 bg-black/60 backdrop-blur text-white text-base font-semibold disabled:opacity-30 active:scale-95 transition"
          >
            Vocal+
          </button>
          <div className="w-24 text-center text-lg font-semibold text-amber-300">
            {singVocalIdxS === 0 ? "MUTE" : `${SING_VOCAL_STEPS[singVocalIdxS]}%`}
          </div>
        </div>
        {/* 우상단: 전체화면 + 라이브러리 + Sing Mode 종료 */}
        <div className="absolute top-6 right-8 flex items-center gap-3 pointer-events-auto">
          <button
            onClick={() => {
              if (document.fullscreenElement) {
                document.exitFullscreen().catch(() => {});
              } else {
                document.documentElement.requestFullscreen?.().catch(() => {});
              }
            }}
            className="px-5 py-3 rounded-2xl border border-zinc-500 bg-black/60 backdrop-blur text-zinc-200 text-base active:scale-95 transition"
            title="전체화면 켜기/끄기"
          >
            ⛶
          </button>
          <button
            onClick={async () => {
              setSingLibOpen(true);
            }}
            className="px-5 py-3 rounded-2xl border border-zinc-500 bg-black/60 backdrop-blur text-white text-base font-semibold active:scale-95 transition"
          >
            📚 Library
          </button>
          <button
            onClick={() => {
              if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
              setSingMode(false);
            }}
            className="px-5 py-3 rounded-2xl border border-zinc-500 bg-black/60 backdrop-blur text-zinc-200 text-base active:scale-95 transition"
          >
            Sing Mode 종료
          </button>
        </div>
        {/* 좌상단 곡 제목 */}
        <div className="absolute top-6 left-8 max-w-[40%] pointer-events-none">
          <div className="text-2xl font-bold text-white drop-shadow-[0_2px_10px_rgba(0,0,0,0.9)] truncate">
            {nowTitle || videoId}
          </div>
          {/* 브라우저 모드: 페이지 이동으로 전체화면이 풀렸을 때 원탭 복원 */}
          {!fsActive ? (
            <button
              onClick={() => document.documentElement.requestFullscreen?.().catch(() => {})}
              className="mt-3 px-4 py-2 rounded-xl border border-amber-600 bg-amber-950/60 backdrop-blur text-amber-200 text-sm font-semibold animate-pulse pointer-events-auto"
            >
              ⛶ 전체화면 복원
            </button>
          ) : null}
        </div>
    </>
  );
}
