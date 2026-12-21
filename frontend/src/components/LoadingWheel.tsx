"use client";

export function LoadingWheel({
  videoUrl, audioReady, transposing, transposePct, audioLoadPercent, stage,
}: {
  videoUrl: string | null;
  audioReady: boolean;
  transposing: boolean;
  transposePct: number;
  audioLoadPercent: number | null;
  stage: string;
}) {
  return videoUrl && (!audioReady || transposing) ? (
videoUrl && (!audioReady || transposing) ? (
          <div className="absolute inset-0 flex items-center justify-center">
            <div className="rounded-3xl border border-zinc-800 bg-black/70 backdrop-blur px-12 py-10 text-center pointer-events-none">
              <div className="relative w-36 h-36 mx-auto mb-5">
                <div className="absolute inset-0 rounded-full border-[6px] border-zinc-800" />
                <div className="absolute inset-0 rounded-full border-[6px] border-transparent border-t-amber-400 animate-spin" style={{ animationDuration: "1.2s" }} />
                <div className="absolute inset-0 flex items-center justify-center text-4xl font-bold text-white">
                  {transposing && transposePct > 0 ? `${transposePct}%` : audioLoadPercent != null ? `${audioLoadPercent}%` : "…"}
                </div>
              </div>
              <div className="text-lg text-zinc-200 font-semibold">
                {transposing
                  ? `키 적용 중 (rubberband)…`
                  : stage === "separating"
                    ? "스텝 분리 중…"
                    : stage === "downloading" || stage === "downloading_video" || stage === "downloading_audio"
                      ? "다운로드 중…"
                      : "디코딩 중…"}
              </div>
              <div className="text-sm text-zinc-500 mt-1">잠시만 기다려 주세요</div>
            </div>
          </div>
        ) : null
  ) : null;
}
