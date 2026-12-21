"use client";

export function SingLibraryModal({
  singMode,
  singLibOpen,
  setSingLibOpen,
}: {
  singMode: boolean;
  singLibOpen: boolean;
  setSingLibOpen: (v: boolean) => void;
}) {
  return singMode && singLibOpen ? (
singMode && singLibOpen ? (
      <div className="fixed inset-0 z-[110] bg-black">
        <div className="h-full flex flex-col">
          <div className="p-3 border-b border-zinc-800 flex items-center gap-3 bg-zinc-950">
            <button
              onClick={() => setSingLibOpen(false)}
              className="px-4 py-2.5 rounded-xl border border-zinc-600 bg-black/60 text-white text-sm font-semibold active:scale-95 transition"
            >
              ← Sing Mode로 돌아가기
            </button>
            <div className="text-zinc-300 text-sm font-semibold">라이브러리 — 카드를 누르면 바로 노래방으로 시작합니다</div>
          </div>
          <iframe src="/library" className="flex-1 w-full bg-black" title="Sing Library" />
        </div>
      </div>
    ) : null
  ) : null;
}
