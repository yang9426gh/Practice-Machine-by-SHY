"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { watchTaskProgress } from "./progressStream";

type StemsMap = Record<string, string>;

export function useTranspose(opts: {
  taskId: string;
  status: string;
  singKey: number;
  singMode: boolean;
  videoUrl: string | null;
  audioReady: boolean;
  semitones: number;
  videoId: string;
  BACKEND: string;
  currentPosition: () => number;
  isPlayingRef: { current: boolean };
  resetPlayer: () => void;
  toast: (msg: string, ms?: number) => void;
  onStemsSwapped: (full: StemsMap, order: string[]) => void;
  setSemitones: (n: number) => void;
  setKeyAdj: (n: number) => void;
  setSemitonesPending: (n: number) => void;
}) {
  const { taskId, status, singKey, singMode, videoUrl, audioReady, semitones, videoId, BACKEND,
    currentPosition, isPlayingRef, resetPlayer, toast, onStemsSwapped, setSemitones, setKeyAdj, setSemitonesPending } = opts;
  const [transposing, setTransposing] = useState(false);
  const [transposePct, setTransposePct] = useState<number>(0);
  const appliedKeyRef = useRef<number | null>(null);
  const transposeResumeRef = useRef<{ pos: number; wasPlaying: boolean } | null>(null);
  const transposingRef = useRef(false);

  const cacheKey = useMemo(() => {
    if (!videoId) return "";
    return `${videoId}|${semitones}`;
  }, [videoId, semitones]);

  // full rubberband: 키 변경(debounce 0.8s) → 서버 rubberband 트랜스폼 실행 (캐시 시 즉시)
  useEffect(() => {
    if (!singMode || !videoUrl || !audioReady) return;
    if (transposing) return;
    if (!taskId) return;
    if (appliedKeyRef.current === singKey) return;
    if (singKey === 0 && appliedKeyRef.current === null) {
      appliedKeyRef.current = 0; // 원키 — 트랜스폼 불필요
      return;
    }
    const t = setTimeout(() => {
      void applyTranspose(singKey); // appliedKeyRef는 성공 시 applyTranspose 내부에서 확정
    }, 800);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [singKey, videoUrl, audioReady, transposing, singMode, taskId]);

  const applyTranspose = async (next: number) => {
    if (!taskId) return;
    if (status !== "completed") return;
    if (transposingRef.current) return; // 재진입 가드 — 모드 전환과 debounce 동시 실행 방지
    transposingRef.current = true;

    // 트랜스포즈 후 현재 위치에서 이어듣기 — 위치/재생 상태를 먼저 저장
    const resumePos = currentPosition();
    const resumeWasPlaying = isPlayingRef.current;
    transposeResumeRef.current = { pos: resumePos, wasPlaying: resumeWasPlaying };

    setTransposing(true);
    setTransposePct(0);

    // SSE 진행률 구독 (transpose 진행률 표시) — POST 완료 시 abort
    const ac = new AbortController();
    void watchTaskProgress(
      taskId,
      (sj) => {
        if (sj.stage === "transposing" && typeof sj.progress === "number") {
          setTransposePct(Math.max(0, Math.min(99, Math.round(sj.progress))));
        }
      },
      BACKEND,
      ac.signal,
    );

    try {
      const tr = await fetch(`${BACKEND}/transpose/${taskId}?semitones=${next}`, { method: "POST" });
      const tj = await tr.json();
      if (!tr.ok) throw new Error(tj?.detail || "transpose failed");

      if (tj?.stems) {
        const stemsRel = tj.stems as Record<string, string>;
        const full: StemsMap = {};
        for (const [k, v] of Object.entries(stemsRel)) full[k] = `${BACKEND}${v}`;

        const names = Object.keys(full);
        names.sort((a, b) => {
          if (a === "vocals") return -1;
          if (b === "vocals") return 1;
          return a.localeCompare(b);
        });

        onStemsSwapped(full, names);
      }

      setSemitones(next);
      setKeyAdj(0); // transpose 우선권 — 표시 키 조절은 0/Capo 0으로 리셋 (표시 코드 = transpose만 적용된 상태)
      setTransposePct(100);
      appliedKeyRef.current = next; // 성공 시에만 확정 — 실패 시 다음 이펙트 실행에서 재시도
    } catch (e: any) {
      toast(`Transpose failed: ${String(e?.message || e)}`);
      setSemitonesPending(semitones);
      // 실패 롤백 — 이전 곡의 재생 위치 오염 방지 + 표시 키와 실제 음원 불일치 방지
      transposeResumeRef.current = null;
      appliedKeyRef.current = null;
    } finally {
      ac.abort();
      setTransposing(false);
      transposingRef.current = false;
    }
  };

  return { transposing, transposePct, appliedKeyRef, transposeResumeRef, transposingRef, cacheKey, applyTranspose };
}
