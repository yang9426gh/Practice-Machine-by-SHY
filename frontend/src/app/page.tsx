"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Play, Pause, ChevronUp, ChevronDown, Maximize, Minimize, Settings as SettingsIcon } from "lucide-react";
import { BrandHeader, SupportButton } from "../components/Brand";
import { isSingMode, setSingMode, singVocalIdx, setSingVocalIdx, syncSingMode, singKeySemi, setSingKeySemi, SING_VOCAL_STEPS } from "../lib/singmode";
import { busForStem, type BusName } from "../lib/mixRouting";
import { loadSettings, MIX_MODE_VALUES } from "../lib/settings";
import { prefFromChordText, spellPc, keyAccidentalPref } from "../lib/chordDetect";
import { applyChordsToSlots, findSlotsInSelection } from "../lib/chordClipboard";

const BACKEND = process.env.NEXT_PUBLIC_BACKEND_URL || (typeof window !== "undefined" ? window.location.origin : "http://localhost:8011");

type Status = "idle" | "processing" | "completed";

type StemsMap = Record<string, string>; // stemName -> absolute URL
type LyricLine = { time: number; text: string };
type LyricsState = {
  lines: LyricLine[];
  offsetMs: number;
  lrc: string;
  source?: string;
} | null;

type ChordEv = { time: number; text: string };
type ChordLine = { time: number; chords: ChordEv[] };
type ChordsState = {
  lines: ChordLine[];      // 줄 단위 그룹핑 — 같은 줄의 코드들은 한 줄로 표시
  offsetMs: number;
  lrc: string;
  source?: string;
} | null;

// Jobs UI removed

// ---- 코드 트랜스포즈 표시 ----
// 알파벳 루트(A~G, 선택적 #/b)만 세미톤 이동. m/M/dim/aug/7/9 등 품질 표기는 그대로 유지.
const CHROMATIC_SHARP = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const CHROMATIC_FLAT = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];
const transposeChordText = (text: string, delta: number): string => {
  if (!delta) return text;
  // 슬래시 코드: "Am7/C" → 루트 "Am7" + 베이스 "C" 각각 처리
  return text
    .split("/")
    .map((part) => {
      const m = part.match(/^([A-G])([#b♯♭]?)(.*)$/s);
      if (!m) return part;
      const [, root, acc, rest] = m;
      let idx = CHROMATIC_SHARP.indexOf(root.toUpperCase());
      if (acc === "#" || acc === "♯") idx += 1;
      else if (acc === "b" || acc === "♭") idx -= 1;
      if (idx < 0) return part;
      const shifted = (((idx + delta) % 12) + 12) % 12;
      // 원래 플랫 선호(예: Eb, Bb, Db)면 플랫 표기 유지, 아니면 샤프 표기
      const preferFlat = acc === "b" || acc === "♭";
      const name = preferFlat ? CHROMATIC_FLAT[shifted] : CHROMATIC_SHARP[shifted];
      return `${name}${rest}`;
    })
    .join("/");
};

// 스탬프([mm:ss.xx])와 코드가 섞인 편집기 텍스트 전체를 이동.
// 코드 토큰만 이동하고 타임스탬프 / "-" / "?" 같은 표기는 그대로 둔다 (transposeChordText는 단일 토큰용).
const transposeLrcText = (text: string, delta: number): string => {
  if (!delta) return text;
  const chordTok = /^[A-G][#b♯♭]?((maj|min|dim|aug|sus|add|m|M)([0-9]*(b5|#5|b9|#9|#11|b13)?)?|[0-9]+)?(\/[A-G][#b♯♭]?)?$/;
  return text
    .split("\n")
    .map((line) =>
      line
        .split(" ")
        .map((tok) => (!tok || tok.startsWith("[") || !chordTok.test(tok) ? tok : transposeChordText(tok, delta)))
        .join(" "),
    )
    .join("\n");
};

type Preset = {
  id: string;
  name: string;
  source_url: string;
  video_id: string;
  title?: string | null;
  thumbnail_url?: string | null;
  bpm?: number | null;
  key_tonic?: string | null;
  key_mode?: string | null;
  task_id?: string | null;
  video_ready?: boolean;
};

type StemLoadState =
  | { status: "idle" }
  | { status: "loading"; loaded: number; total?: number }
  | { status: "decoding" }
  | { status: "ready"; duration: number }
  | { status: "error"; error: string };

// 디코드된 스템 캐시 — LRU 상한 3곡 (곡당 수십~수백 MB라 무제한이면 메모리 누수)
const DECODED_CACHE_MAX = 3;
const decodedStemCache = new Map<string, Record<string, AudioBuffer>>();
function cacheDecodedStems(key: string, buffers: Record<string, AudioBuffer>) {
  // 기존 키면 삭제 후 재삽입 → Map 삽입 순서 = 최근 사용 순서
  decodedStemCache.delete(key);
  decodedStemCache.set(key, buffers);
  while (decodedStemCache.size > DECODED_CACHE_MAX) {
    const oldest = decodedStemCache.keys().next().value as string;
    decodedStemCache.delete(oldest);
  }
}

function stemIcon(stem: string) {
  const s = (stem || "").toLowerCase();
  if (s === "vocals" || s === "vocal") return "🎤";
  if (s === "drums" || s === "drum") return "🥁";
  if (s === "bass") return "🎸";
  if (s === "guitar") return "🎸";
  if (s === "piano") return "🎹";
  if (s === "other" || s === "instruments" || s === "instrumental") return "🎶";
  if (s === "master") return "🎛️";
  if (s === "click" || s === "metronome") return "🔔";
  return "🎵";
}

function VerticalFader({
  value,
  onChange,
  disabled,
  height = 220,
}: {
  value: number;
  onChange: (v: number) => void;
  disabled?: boolean;
  height?: number;
}) {
  const trackRef = React.useRef<HTMLDivElement | null>(null);

  const clamp = (v: number) => Math.max(0, Math.min(100, v));

  const setFromClientY = (clientY: number) => {
    const el = trackRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const y = Math.max(r.top, Math.min(r.bottom, clientY));
    const t = (y - r.top) / Math.max(1, r.height); // 0..1 top->bottom
    const v = clamp((1 - t) * 100);
    onChange(v);
  };

  const pct = clamp(Number(value || 0));
  const knobY = (1 - pct / 100) * height;

  return (
    <div className="flex flex-col items-center select-none">
      <div
        ref={trackRef}
        className={`relative w-8 rounded-full border ${disabled ? "border-zinc-900 bg-zinc-950" : "border-zinc-700 bg-zinc-900"}`}
        style={{ height }}
        onPointerDown={(e) => {
          if (disabled) return;
          (e.currentTarget as any).setPointerCapture?.(e.pointerId);
          setFromClientY(e.clientY);
        }}
        onPointerMove={(e) => {
          if (disabled) return;
          if ((e.buttons & 1) === 0) return;
          setFromClientY(e.clientY);
        }}
      >
        <div className="absolute inset-x-0 bottom-0 rounded-full bg-blue-600/30" style={{ height: `${pct}%` }} />
        <div
          className={`absolute left-1/2 -translate-x-1/2 w-10 h-6 rounded-full border shadow ${disabled ? "border-zinc-800 bg-zinc-900" : "border-zinc-600 bg-zinc-200"}`}
          style={{ top: Math.max(0, Math.min(height - 24, knobY - 12)) }}
        />
      </div>
      <div className="mt-2 text-xs font-mono text-zinc-300">{Math.round(pct)}%</div>
    </div>
  );
}

function extractYouTubeId(input: string): string {
  try {
    const u = new URL(input);
    if (u.hostname.includes("youtu.be")) return u.pathname.replace("/", "");
    return u.searchParams.get("v") || "";
  } catch {
    const m = input.match(/v=([^&]+)/);
    if (m?.[1]) return m[1];
    const parts = input.split("/");
    return (parts[parts.length - 1] || "").split("?")[0];
  }
}

function clampTime(t: number, duration?: number) {
  const d = Number(duration);
  if (!isFinite(d) || d <= 0) return Math.max(0, t);
  return Math.max(0, Math.min(t, d - 0.01));
}

// BTC(Harte 표기) 코드 세그먼트 문자열 → 앱 코드 토큰. N/X/파싱 불가/미지 품질은 null.
// ✦ BTC 초안과 ✦ 스탬프 채우기가 공유 — BTC는 min7/maj7/hdim7 등 Harte 계열 명칭을 쓴다.
function harteSegToAppChord(chord: string, pref: "flat" | "sharp"): string | null {
  const ch = (chord || "").trim();
  if (!ch || ch === "N" || ch === "X") return null;
  const m = ch.match(/^([A-G])([#b]?)(?::(.*))?$/);
  if (!m) return null;
  const PC_BASE: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  const QUAL: Record<string, string | null> = {
    maj: "", min: "m", dim: "dim", aug: "aug",
    maj7: "maj7", min7: "m7", 7: "7", sus4: "sus4", sus2: "sus2",
    hdim7: "m7b5", dim7: "dim",
    maj6: "", min6: "m", minmaj7: "m", aug7: "aug", 5: "5",
    9: "", min9: "m", maj9: "", 11: "", min11: "m", 13: "",
  };
  const pc = (PC_BASE[m[1]] + (m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0) + 12) % 12;
  const qraw = (m[3] || "maj").replace(/\(.*\)/, "");
  const q = Object.prototype.hasOwnProperty.call(QUAL, qraw) ? QUAL[qraw] : null;
  if (q === null) return null;
  return spellPc(pc, pref) + q;
}

async function fetchArrayBufferWithProgress(
  url: string,
  onProgress: (loaded: number, total?: number) => void,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  const resp = await fetch(url, { signal });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);

  const total = Number(resp.headers.get("content-length") || "");
  if (!resp.body) {
    const ab = await resp.arrayBuffer();
    onProgress(ab.byteLength, isFinite(total) ? total : undefined);
    return ab;
  }

  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      loaded += value.byteLength;
      onProgress(loaded, isFinite(total) ? total : undefined);
    }
  }

  const out = new Uint8Array(loaded);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out.buffer;
}

export default function KaraokePage() {
  const router = useRouter();
  const handledQueryRef = useRef(false);

  const [url, setUrl] = useState("");
  const [videoId, setVideoId] = useState("");

  const [status, setStatus] = useState<Status>("idle");
  const [stage, setStage] = useState<string>("idle");
  const [progress, setProgress] = useState<number>(0);

  const [nowTitle, setNowTitle] = useState<string>("");
  const [nowThumb, setNowThumb] = useState<string>("");

  const [taskId, setTaskId] = useState<string>("");
  const [videoUrl, setVideoUrl] = useState<string>("");

  const [bpm, setBpm] = useState<string>("");
  const [bpmDetecting, setBpmDetecting] = useState(false);
  const [bpmDetectedAt, setBpmDetectedAt] = useState<number | null>(null);
  const [bpmStartOffset, setBpmStartOffset] = useState<number>(0);

  const NOTE_OPTIONS = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const;
  const [keyTonic, setKeyTonic] = useState<string>("C");
  const [keyMode, setKeyMode] = useState<"major" | "minor">("major");
  const [keyDetecting, setKeyDetecting] = useState(false);

  const [stems, setStems] = useState<StemsMap>({});
  const [stemOrder, setStemOrder] = useState<string[]>([]);

  const [stemVolumes, setStemVolumes] = useState<Record<string, number>>({});
  const [masterVolume, setMasterVolume] = useState(100);
  // instrumental master slider removed

  type MixMode =
    | { kind: "master" }
    | { kind: "vocal" }
    | { kind: "instrument"; instrument: string };

  const [mixMode, setMixMode] = useState<MixMode>({ kind: "master" });

  // 재생창 진입 시(마운트마다) 설정의 Default Instrument 모드를 항상 먼저 적용
  useEffect(() => {
    const v = loadSettings().defaultMixMode;
    if (!(MIX_MODE_VALUES as readonly string[]).includes(v)) return;
    setMixMode(
      v === "vocal" ? { kind: "vocal" } : v === "master" ? { kind: "master" } : { kind: "instrument", instrument: v },
    );
  }, []);

  // Simple mode sliders (used in vocal/instrument modes)
  const [focusVol, setFocusVol] = useState(100);
  const [otherInstVol, setOtherInstVol] = useState(100);
  const [vocalsVol, setVocalsVol] = useState(100);
  const [instrumentsVol, setInstrumentsVol] = useState(100);

  const [isPlaying, setIsPlaying] = useState(false);
  const isPlayingRef = useRef(false);

  const [uiPos, setUiPos] = useState(0);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubPos, setScrubPos] = useState(0);

  // Jobs UI removed


  const [toastMsg, setToastMsg] = useState<string>("");
  const toastTimerRef = useRef<any>(null);

  const [stemLoad, setStemLoad] = useState<Record<string, StemLoadState>>({});
  const [audioReady, setAudioReady] = useState(false);
  const [audioDuration, setAudioDuration] = useState<number>(0);

  // ---- Lyrics (LRC) ----
  const [lyrics, setLyrics] = useState<LyricsState>(null);
  const [lyricsOpen, setLyricsOpen] = useState(false);        // 모달: 가져오기/편집
  const [lyricsMode, setLyricsMode] = useState<"menu" | "lrclib" | "paste" | "edit">("menu");
  const [lyricsSearchTitle, setLyricsSearchTitle] = useState("");
  const [lyricsSearchArtist, setLyricsSearchArtist] = useState("");
  const [lyricsCandidates, setLyricsCandidates] = useState<any[]>([]);
  const [lyricsSearchBusy, setLyricsSearchBusy] = useState(false);
  const [lyricsPasteText, setLyricsPasteText] = useState("");
  const [lyricsEditText, setLyricsEditText] = useState("");
  const [lyricsShow, setLyricsShow] = useState(true);          // 오버레이 on/off
  // ---- Sing Mode ----
  const [singMode, setSingModeState] = useState(false);
  const [singVocalIdxS, setSingVocalIdxState] = useState(0);
  const [fsActive, setFsActive] = useState(false);
  // ---- Sing Library 모달 (같은 문서 안에서 열어 전체화면 유지) ----
  const [singLibOpen, setSingLibOpen] = useState(false);
  // ---- Sing Mode 실시간 키 (AudioWorklet 피치시프트 — 마스터 단) ----
  const [singKey, setSingKeyState] = useState(0);
  const [keyKnown, setKeyKnown] = useState(false);
  // full rubberband 방식: 실시간 시프터 미사용 — 키는 서버 rubberband 트랜스폼만으로 적용
  const appliedKeyRef = useRef<number | null>(null);
  const pitchNodeRef = useRef<AudioWorkletNode | null>(null);
  const workletLoadingRef = useRef(false);
  const singModeRef = useRef(false);
  const singKeyRef = useRef(0);
  // AudioWorklet 비가용(비보안 컨텍스트 등) 환경용 폴백 — ScriptProcessor 동일 DSP
  const scriptPitchRef = useRef<ScriptProcessorNode | null>(null);
  const pitchRatioRef = useRef(1);
  const pitchStateRef = useRef<{ bufs: Float32Array[]; writeIdx: number; v: number; initialized: boolean; fadePos: number; fadeOldOffset: number } | null>(null);
  useEffect(() => {
    singModeRef.current = singMode;
  }, [singMode]);
  useEffect(() => {
    const onFs = () => setFsActive(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onFs);
    onFs();
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);
  // ---- Lyrics 스트립 높이 (가사 3줄 분량으로 타이트 고정, px) ----
  const [lyricsBandH, setLyricsBandH] = useState(112);

  // ---- Sing Mode 효과: 상태 동기화 · 전체화면 · 스크롤 잠금 · 보컬 레벨 적용 ----
  useEffect(() => {
    setSingModeState(isSingMode());
    setSingVocalIdxState(singVocalIdx());
    syncSingMode(); // 셸과 상태 동기화 — 앱 재시작 후 전체화면 복원
    const onMode = () => setSingModeState(isSingMode());
    const onVocal = () => setSingVocalIdxState(singVocalIdx());
    window.addEventListener("pm-sing-mode", onMode);
    window.addEventListener("pm-sing-vocal", onVocal);
    return () => {
      window.removeEventListener("pm-sing-mode", onMode);
      window.removeEventListener("pm-sing-vocal", onVocal);
    };
  }, []);

  type ModeSnapshot = {
    videoId: string;
    mixMode: MixMode;
    vocalsVol: number;
    instrumentsVol: number;
    focusVol: number;
    otherInstVol: number;
    stemVolumes: Record<string, number>;
    masterVolume: number;
    semitones: number;
    keyAdj: number;
  };
  function saveModeSnapshot(key: string, s: ModeSnapshot) {
    try { localStorage.setItem(key, JSON.stringify(s)); } catch {}
  }
  function loadModeSnapshot(key: string): ModeSnapshot | null {
    try {
      const v = localStorage.getItem(key);
      return v ? (JSON.parse(v) as ModeSnapshot) : null;
    } catch {
      return null;
    }
  }

  useEffect(() => {
    if (singMode) {
      // ---- 진입: original 모드 파라미터 스냅샷 저장 → sing 슬롯 복원 ----
      const snapO: ModeSnapshot = {
        videoId,
        mixMode, vocalsVol, instrumentsVol, focusVol, otherInstVol,
        stemVolumes, masterVolume, semitones, keyAdj,
      };
      saveModeSnapshot("pm_snap_original", snapO);
      document.body.style.overflow = "hidden";
      setLyricsShow(true);
      const snapS = loadModeSnapshot("pm_snap_sing");
      if (snapS) {
        setMixMode(snapS.mixMode);
        setVocalsVol(snapS.vocalsVol);
        setInstrumentsVol(snapS.instrumentsVol);
        setStemVolumes(snapS.stemVolumes);
        setMasterVolume(snapS.masterVolume);
      } else {
        setMixMode({ kind: "vocal" });
        setInstrumentsVol(100);
      }
      // 오디오를 원본 스텝으로 복원 (normal transpose가 켜져 있으면 해제 — 싱 키는 서버 트랜스폼 기준)
      if (taskId && semitones !== 0) {
        void (async () => { try { await applyTranspose(0); } catch {} })();
        appliedKeyRef.current = 0;
      } else {
        appliedKeyRef.current = null;
      }
    } else {
      // ---- 복귀: sing 파라미터 스냅샷 저장 → original 슬롯 복원 ----
      document.body.style.overflow = "";
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      const snapS: ModeSnapshot = {
        videoId,
        mixMode, vocalsVol, instrumentsVol, focusVol, otherInstVol,
        stemVolumes, masterVolume, semitones: singKey, keyAdj: 0,
      };
      saveModeSnapshot("pm_snap_sing", snapS);
      const snapO = loadModeSnapshot("pm_snap_original");
      const sameSong = !!snapO && snapO.videoId === videoId;
      if (snapO && sameSong) {
        setMixMode(snapO.mixMode);
        setVocalsVol(snapO.vocalsVol);
        setInstrumentsVol(snapO.instrumentsVol);
        setFocusVol(snapO.focusVol);
        setOtherInstVol(snapO.otherInstVol);
        setStemVolumes(snapO.stemVolumes);
        setMasterVolume(snapO.masterVolume);
        setKeyAdj(snapO.keyAdj);
        // 오디오도 original 모드의 키로 복원 (캐시 히트 시 즉시)
        if (taskId && snapO.semitones !== semitones) {
          const target = snapO.semitones;
          void (async () => { try { await applyTranspose(target); } catch {} })();
        }
        setSemitones(snapO.semitones);
      } else {
        // ---- 싱 모드에서 새로 로드된 곡: original 모드 "처음 로드" 기본 상태로 복원 ----
        const dv = loadSettings().defaultMixMode;
        setMixMode(
          dv === "vocal" ? { kind: "vocal" } : dv === "master" ? { kind: "master" } : { kind: "instrument", instrument: dv },
        );
        setVocalsVol(100);
        setInstrumentsVol(100);
        setFocusVol(100);
        setOtherInstVol(100);
        setStemVolumes({});
        setMasterVolume(100);
        setKeyAdj(0);
        // 싱에서 키를 변경했으면 원본 스텝으로 복원
        if (taskId && appliedKeyRef.current !== null && appliedKeyRef.current !== 0) {
          void (async () => { try { await applyTranspose(0); } catch {} })();
        }
        setSemitones(0);
      }
      setSemitonesPending(0);
      appliedKeyRef.current = null;
    }
    // 페이지 이동 시 잠금 해제 — 라이브러리 스크롤 누수 방지
    return () => {
      document.body.style.overflow = "";
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [singMode]);

  // Sing Mode에서 보컬 레벨 적용 — 곡 로드 시에도 같은 레벨 유지
  // master 믹스 모드에서는 stemVolumes.vocals가 실제 게인 경로이므로 양쪽 모두 설정
  useEffect(() => {
    if (!singMode) return;
    const lvl = SING_VOCAL_STEPS[singVocalIdxS];
    setVocalsVol(lvl);
    setStemVolumes((v) => ({ ...v, vocals: lvl }));
  }, [singMode, singVocalIdxS, videoUrl]);

  // 키(Transpose)는 곡을 불러올 때마다 original key로 초기화 — videoId 기준 (영상 유무 무관)
  useEffect(() => {
    if (singMode && videoId && singKeySemi() !== 0) setSingKeySemi(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoId, singMode]);

  // ---- Sing 키: 상태 동기화 + 워크렛 ratio 적용 + 마스터 배선 ----
  // 믹스 모드 전환·파라미터 보존은 모드 스냅샷 시스템(singMode 진입/복귀 이펙트)이 담당
  useEffect(() => {
    setSingKeyState(singKeySemi());
    const h = () => setSingKeyState(singKeySemi());
    window.addEventListener("pm-sing-key", h);
    return () => window.removeEventListener("pm-sing-key", h);
  }, []);

  // full rubberband: 키는 서버 rubberband 트랜스폼만으로 적용 — 실시간 시프터는 항상 bypass(ratio 1)
  useEffect(() => {
    pitchRatioRef.current = 1;
    const node = pitchNodeRef.current;
    if (node) {
      const p = node.parameters.get("ratio");
      if (p) p.value = 1;
    }
    (window as any).__pmDebug = { ...(window as any).__pmDebug, ratio: 1, key: singKey };
  }, [singKey, audioReady, singMode]);

  // 하이브리드: 키 변경 후 1.5초 정지하면 서버 rubberband 트랜스폼을 백그라운드로 실행,
  // ★ transposing 선언(1788행) 이후에 배치해야 함 — 이 위에 두면 TS 에러로 빌드 실패했었음


  function wireMasterOutput() {
    const ctx = audioCtxRef.current;
    const m = masterGainRef.current;
    if (!ctx || !m) return;
    // 닫힌/다른 컨텍스트 소속 노드 폐기 — connect 시 "different audio context" 방지
    if (pitchNodeRef.current && pitchNodeRef.current.context !== ctx) pitchNodeRef.current = null;
    if (scriptPitchRef.current && scriptPitchRef.current.context !== ctx) scriptPitchRef.current = null;
    try {
      m.disconnect();
    } catch {}
    if (singModeRef.current && pitchNodeRef.current) {
      // Sing Mode: 마스터 단에 피치시프트 워크렛 직렬 장착
      m.connect(pitchNodeRef.current);
      try {
        pitchNodeRef.current.disconnect();
      } catch {}
      pitchNodeRef.current.connect(ctx.destination);
      (window as any).__pmDebug = { ...(window as any).__pmDebug, wired: "pitch", worklet: true };
    } else if (singModeRef.current && scriptPitchRef.current) {
      // 폴백: AudioWorklet 비가용(비보안 컨텍스트) — ScriptProcessor 동일 DSP
      m.connect(scriptPitchRef.current);
      try {
        scriptPitchRef.current.disconnect();
      } catch {}
      scriptPitchRef.current.connect(ctx.destination);
      (window as any).__pmDebug = { ...(window as any).__pmDebug, wired: "pitch-sp", worklet: false };
    } else {
      m.connect(ctx.destination);
      (window as any).__pmDebug = {
        ...(window as any).__pmDebug,
        wired: "direct",
        worklet: !!pitchNodeRef.current,
        singMode: singModeRef.current,
      };
    }
  }

  // 피치시프트 DSP (WSOLA — ScriptProcessor 폴백용, pitch-wsola.js와 동일 알고리즘)
  function cubicInterp(buf: Float32Array, vPos: number, B: number): number {
    const fp = vPos - 1;
    const i0 = Math.floor(fp);
    const f = fp - i0;
    const ii = ((i0 % B) + B) % B;
    const xm1 = buf[(ii + B - 1) % B];
    const x0 = buf[ii];
    const x1 = buf[(ii + 1) % B];
    const x2 = buf[(ii + 2) % B];
    const a = -0.5 * xm1 + 1.5 * x0 - 1.5 * x1 + 0.5 * x2;
    const b = xm1 - 2.5 * x0 + 2 * x1 - 0.5 * x2;
    const c = -0.5 * xm1 + 0.5 * x1;
    return ((a * f + b) * f + c) * f + x0;
  }

  function processPitchBlock(inCh: Float32Array[], outCh: Float32Array[], ratio: number) {
    const B = 32768;
    const MIN_DELAY = 4096, MAX_DELAY = 12288, SEEK = 1024, CORR_LEN = 512, FADE = 256;
    if (!pitchStateRef.current)
      pitchStateRef.current = { bufs: [], writeIdx: 0, v: 0, initialized: false, fadePos: -1, fadeOldOffset: 0 };
    const st = pitchStateRef.current;
    while (st.bufs.length < inCh.length) st.bufs.push(new Float32Array(B));
    const n = outCh[0].length;

    for (let i = 0; i < n; i++) {
      const wi = st.writeIdx;
      for (let ch = 0; ch < inCh.length; ch++) st.bufs[ch][wi % B] = inCh[ch][i] || 0;

      if (ratio === 1) {
        for (let ch = 0; ch < outCh.length; ch++) outCh[ch][i] = inCh[ch][i] || 0;
        st.v = wi;
        st.initialized = wi > MAX_DELAY;
        st.fadePos = -1;
      } else if (!st.initialized) {
        for (let ch = 0; ch < outCh.length; ch++) outCh[ch][i] = inCh[ch][i] || 0;
        st.v = wi;
        if (wi > MAX_DELAY) st.initialized = true;
      } else {
        const delay = wi - st.v;
        if (st.fadePos < 0 && (delay > MAX_DELAY || delay < MIN_DELAY)) {
          const target = (MIN_DELAY + MAX_DELAY) / 2;
          const jump = delay - target;
          let bestDelta = 0, bestErr = Infinity;
          // 스플라이스 정렬은 ch0 기준 — 양채널 동일 점프로 스테레오 이미지 보존
          for (let delta = -SEEK; delta <= SEEK; delta += 2) {
            let err = 0;
            const a0 = st.v, b0 = st.v + jump + delta;
            for (let k = 0; k < CORR_LEN; k += 2) {
              const df = st.bufs[0][(a0 + k) % B] - st.bufs[0][(b0 + k) % B];
              err += df * df;
              if (err >= bestErr) break;
            }
            if (err < bestErr) { bestErr = err; bestDelta = delta; }
          }
          const oldRead = st.v;
          st.v = oldRead + jump + bestDelta;
          st.fadeOldOffset = oldRead - st.v;
          st.fadePos = Math.abs(st.fadeOldOffset) > 8192 ? -1 : 0;
        }

        const t = st.fadePos >= 0 ? st.fadePos / FADE : 1;
        for (let ch = 0; ch < outCh.length; ch++) {
          const buf = st.bufs[ch];
          const sNew = cubicInterp(buf, st.v, B);
          let val = sNew;
          if (st.fadePos >= 0) {
            const sOld = cubicInterp(buf, st.v + st.fadeOldOffset, B);
            val = sNew * t + sOld * (1 - t);
          }
          outCh[ch][i] = val;
        }
        if (st.fadePos >= 0) {
          st.fadePos++;
          if (st.fadePos >= FADE) st.fadePos = -1;
        }
        st.v += ratio;
      }

      st.writeIdx++;
    }
  }

  useEffect(() => {
    wireMasterOutput();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [singMode, audioReady]);

  // 피치 엔진 상태 배지 (진단용 — 1초마다 갱신)
  useEffect(() => {
    if (!singMode) return;
    const t = setInterval(() => {
      const el = document.getElementById("pm-pitch-badge");
      if (!el) return;
      const d = (window as any).__pmDebug || {};
      el.textContent = d.workletError
        ? `pitch ERR: ${String(d.workletError).slice(0, 200)}`
        : d.wired === "pitch"
          ? `pitch engine: OK (wsola, ratio ${(d.ratio ?? 1).toFixed(3)})`
          : d.wired === "pitch-sp"
            ? `pitch engine: OK (fallback, ratio ${(d.ratio ?? 1).toFixed(3)})`
            : d.worklet
              ? `pitch engine: idle`
              : `pitch engine: not loaded`;
      el.style.color = d.wired === "pitch" ? "#4ade80" : "#f87171";
    }, 1000);
    return () => clearInterval(t);
  }, [singMode]);

  // 오디오 스레드 지터 계측 — 재생 중 15초간 RAF 갭을 수집해 서버로 전송 (1회)
  useEffect(() => {
    if (!singMode || !isPlaying || !audioReady) return;
    if ((window as any).__pmJitterDone) return;
    (window as any).__pmJitterDone = true;
    const gaps: number[] = [];
    let last = performance.now();
    let on = true;
    const tick = (t: number) => {
      if (!on) return;
      const gap = t - last;
      if (gap > 4) gaps.push(Math.round(gap));
      last = t;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    const t = setTimeout(() => {
      on = false;
      const sorted = [...gaps].sort((a, b) => a - b);
      const p50 = sorted.length ? sorted[Math.floor(sorted.length * 0.5)] : 0;
      const p95 = sorted.length ? sorted[Math.floor(sorted.length * 0.95)] : 0;
      const payload = {
        kind: "audio-jitter",
        msg: JSON.stringify({
          samples: gaps.length,
          p50,
          p95,
          max: sorted.length ? sorted[sorted.length - 1] : 0,
          over50: gaps.filter((x) => x > 50).length,
          over100: gaps.filter((x) => x > 100).length,
          wired: (window as any).__pmDebug?.wired,
          ua: navigator.userAgent.slice(0, 80),
        }),
      };
      try {
        fetch("/client-log", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }).catch(() => {});
      } catch {}
    }, 15000);
    return () => {
      on = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [singMode, isPlaying, audioReady]);

  // Sing Library 모달(iframe)에서 곡 선택 메시지 수신 → 페이지 이동 없이 곡 로드
  useEffect(() => {
    const onMsg = async (e: MessageEvent) => {
      const d = e.data as { type?: string; videoId?: string; url?: string } | null;
      if (!d || d.type !== "pm-sing-load") return;
      setSingLibOpen(false);
      const url = d.url || `https://www.youtube.com/watch?v=${d.videoId}`;
      try {
        await unloadAudio();
      } catch {}
      await loadFromUrl(url);
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem("karaoke_ui_settings_v1");
      const s = raw ? JSON.parse(raw) : {};
      if (typeof s.lyricsBandH === "number" && s.lyricsBandH >= 64 && s.lyricsBandH <= 320)
        setLyricsBandH(s.lyricsBandH);
    } catch {}
  }, []);

  const setLyricsBand = (h: number) => {
    const v = Math.min(320, Math.max(64, Math.round(h)));
    setLyricsBandH(v);
    try {
      const raw = window.localStorage.getItem("karaoke_ui_settings_v1");
      const s = raw ? JSON.parse(raw) : {};
      s.lyricsBandH = v;
      window.localStorage.setItem("karaoke_ui_settings_v1", JSON.stringify(s));
    } catch {}
  };


  // ---- Chords (코드악보) — 직접 입력 전용, 가사와 동일한 LRC식 타임스탬프 ----
  const [chords, setChords] = useState<ChordsState>(null);
  const [chordsShow, setChordsShow] = useState(true);          // 코드 스트립 on/off
  const [chordsOpen, setChordsOpen] = useState(false);         // 모달: 만들기/편집
  // 편집창은 현재 표시 키(semitones+keyAdj 이동된 코드명)로 열리고, 저장/닫을 때 원래 키로 되돌림.
  // base = 편집 시작 시점의 표시 이동량, raw = 서버 원문(원래 키). → transpose 상태에서 코드를 집어 넣어도
  // transpose를 빼면 ±0이 되도록(들린 코드명이 그대로 유지됨).
  const editTransBaseRef = useRef(0);
  const editRawRef = useRef("");
  const [chordsMode, setChordsMode] = useState<"create" | "edit">("create");
  const [chordsText, setChordsText] = useState("");
  const [chordsSaving, setChordsSaving] = useState(false);

  // ---- Chords 스트립 높이 (영상 위 밴드, px) ----
  const [chordsBandH, setChordsBandH] = useState(88);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem("karaoke_ui_settings_v1");
      const s = raw ? JSON.parse(raw) : {};
      if (typeof s.chordsBandH === "number" && s.chordsBandH >= 56 && s.chordsBandH <= 240)
        setChordsBandH(s.chordsBandH);
    } catch {}
  }, []);

  const setChordsBand = (h: number) => {
    const v = Math.min(240, Math.max(56, Math.round(h)));
    setChordsBandH(v);
    try {
      const raw = window.localStorage.getItem("karaoke_ui_settings_v1");
      const s = raw ? JSON.parse(raw) : {};
      s.chordsBandH = v;
      window.localStorage.setItem("karaoke_ui_settings_v1", JSON.stringify(s));
    } catch {}
  };

  // 현재 줄 (가사와 동일 로직 — offset 적용)
  const chordActiveIdx = React.useMemo(() => {
    if (!chordsShow || !chords || chords.lines.length === 0) return -1;
    const t = (isScrubbing ? scrubPos : uiPos) - (chords.offsetMs || 0) / 1000;
    let idx = -1;
    for (let i = 0; i < chords.lines.length; i++) {
      if (chords.lines[i].time <= t + 0.02) idx = i;
      else break;
    }
    return idx;
  }, [chords, chordsShow, uiPos, isScrubbing, scrubPos]);

  // 현재 줄 안에서 하이라이트할 코드 인덱스
  const chordInLineIdx = React.useMemo(() => {
    if (chordActiveIdx < 0 || !chords) return -1;
    const t = (isScrubbing ? scrubPos : uiPos) - (chords.offsetMs || 0) / 1000;
    const arr = chords.lines[chordActiveIdx].chords;
    let idx = -1;
    for (let i = 0; i < arr.length; i++) {
      if (arr[i].time <= t + 0.02) idx = i;
      else break;
    }
    return idx;
  }, [chords, chordActiveIdx, uiPos, isScrubbing, scrubPos]);

  const openChordsEditor = async (mode: "create" | "edit") => {
    let raw = "";
    if (mode === "edit" && videoId) {
      // 최신 원문을 서버에서 다시 읽어 편집기에 반영
      try {
        const r = await fetch(`${BACKEND}/chords/${videoId}`);
        raw = r.ok ? (await r.json()).lrc || "" : (chords?.lrc || "");
      } catch {
        raw = chords?.lrc || "";
      }
    }
    // 표시 키(transpose + 키조절)가 적용된 코드명으로 편집창을 엶 — 재생 중 표시되는 코드와 동일하게
    const base = semitones + keyAdj;
    editTransBaseRef.current = base;
    editRawRef.current = raw;
    setChordsText(base ? transposeLrcText(raw, base) : raw);
    setChordsMode(mode);
    // 편집창 세션 시작 — 곡이 바뀌면 undo 히스토리도 무의미하므로 리셋
    chordsUndoRef.current = [];
    setChordsUndoDepth(0);
    setChordsOpen(true);
  };

  const chordsSave = async () => {
    // 편집창 내용은 표시 키로 이동된 상태 — 저장 시 원래 키로 역변환 (transpose를 빼면 ±0)
    const base = editTransBaseRef.current;
    const text = (base ? transposeLrcText(chordsText.trim(), -base) : chordsText.trim());
    if (!text) return;
    if (!/\[\d{1,3}:\d{1,2}/.test(text)) {
      toast("타임스탬프가 없습니다 — [mm:ss.xx] 코드 형식 필요");
      return;
    }
    setChordsSaving(true);
    try {
      const r = await fetch(`${BACKEND}/chords/${videoId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lrc: text }),
      });
      const j = await r.json();
      if (r.ok && j.lines?.length) {
        setChords({ lines: j.lines, offsetMs: j.offset_ms || 0, lrc: text, source: chords?.source || "직접 입력" });
        setChordsShow(true);
        setChordsText(text); // 편집창 상태를 원래 키 기준으로 정리
        setChordsOpen(false);
        toast(`코드 저장 완료 (${j.lines.length}줄)`);
      } else {
        toast(`저장 실패: ${j.detail || "?"}`);
      }
    } catch (e: any) {
      toast(`저장 실패: ${String(e?.message || e)}`);
    } finally {
      setChordsSaving(false);
    }
  };

  // 코드용 스탬프: 커서 위치에 [시각] 삽입 — 줄바꿈 없이 인라인.
  // 빈 스탬프 연타 허용: 바로 앞이 "빈 스탬프+공백"이어도 교체하지 않고 새 스탬프를 추가한다
  // (시간 먼저 여러 개 찍어두고 나중에 코드 채우기 워크플로).
  // 스탬프 오프셋(초) — 설정 페이지에서 0.05 단위 조정 (기본 -0.25 = 0.25초 더 일찍 기록)
  // 음수=더 일찍, 양수=더 늦게. 클릭 시점에 localStorage를 직접 읽어 변경이 즉시 반영됨
  const stampOffset = (kind: "chord" | "lyric") => {
    const s = loadSettings();
    const v = kind === "chord" ? s.chordStampOffsetSec : s.lyricStampOffsetSec;
    return Number.isFinite(v) ? v : -0.25;
  };
  const stampChordAtCursor = (chord?: string | null) => {
    const el = document.getElementById("chords-edit-area") as HTMLTextAreaElement | null;
    const t = Math.max(0, Math.round((currentPositionLive() + stampOffset("chord")) * 100) / 100);
    const mm = Math.floor(t / 60);
    const ss = t - mm * 60;
    const stamp = `[${String(mm).padStart(2, "0")}:${ss.toFixed(2).padStart(5, "0")}]`;
    const ins = stamp + (chord ? ` ${chord}` : "");
    if (!el) {
      setChordsText((prev) => (prev ? `${prev.replace(/\s*$/, "")} ${ins} ` : `${ins} `));
      return;
    }
    const start = el.selectionStart ?? chordsText.length;
    const end = el.selectionEnd ?? start;
    const text = chordsText;
    const before = text.slice(0, start);
    const after = text.slice(end);
    // 코드 모드: 바로 앞이 "빈 스탬프"(미리 찍어둔 것)면 새 스탬프를 추가하지 않고 거기에 코드를 붙임
    const mEmpty = chord ? before.match(/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\][ \t]*$/) : null;
    if (mEmpty) {
      const s0 = start - mEmpty[0].length;
      const insStr = mEmpty[0].replace(/[ \t]+$/, "") + " " + chord + " ";
      const newText = text.slice(0, s0) + insStr + after;
      const caret = s0 + insStr.length;
      pushChordsUndo(text);
      setChordsText(newText);
      requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(caret, caret);
      });
      return;
    }
    // 바로 앞이 "코드가 붙은 스탬프"면 재찍기(교체) — 잘못 찍은 스탬프 정리용.
    // 빈 스탬프(뒤에 코드 없이 공백/줄끝)면 그대로 두고 새 스탬프 추가.
    const m = before.match(/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\][^\s\[]*$/);
    let newText: string;
    let caret: number;
    if (m) {
      const s0 = start - m[0].length;
      newText = text.slice(0, s0) + ins + " " + after;
      caret = s0 + ins.length + 1;
    } else {
      const prevCh = start > 0 ? text[start - 1] : "\n";
      const pad = start === 0 || /\s/.test(prevCh) ? "" : " ";
      newText = before + pad + ins + " " + after;
      caret = start + pad.length + ins.length + 1;
    }
    pushChordsUndo(text);
    setChordsText(newText);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(caret, caret);
    });
  };

  // 코드 편집창 줄바꿈 버튼 — 커서 위치에서 엔터와 동일
  const newlineInChordsEditor = () => {
    const el = document.getElementById("chords-edit-area") as HTMLTextAreaElement | null;
    if (!el) return;
    const start = el.selectionStart ?? chordsText.length;
    const end = el.selectionEnd ?? start;
    const before = chordsText.slice(0, start);
    const after = chordsText.slice(end);
    const newText = `${before}\n${after}`;
    const caret = start + 1;
    pushChordsUndo(chordsText);
    setChordsText(newText);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(caret, caret);
    });
  };

  // 스탬프 비우기: 드래그(선택)한 영역이 걸친 줄들에서 코드 정보를 지우고 빈 스탬프만 남김.
  // 타이밍(스탬프)은 보존 — 비운 뒤 ✦ 스탬프 채우기로 다시 채우거나 수동으로 입력하는 워크플로.
  const clearStampsInSelection = () => {
    const el = document.getElementById("chords-edit-area") as HTMLTextAreaElement | null;
    if (!el) return;
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    if (start === end) {
      toast("비울 코드를 드래그로 선택해주세요");
      return;
    }
    // 선택 영역을 줄 단위로 확장 — 걸친 줄까지 통째로 처리(부분 선택 줄도 의도대로 비워짐)
    const lineStart = chordsText.lastIndexOf("\n", start - 1) + 1;
    let lineEnd = chordsText.indexOf("\n", end);
    if (lineEnd < 0) lineEnd = chordsText.length;
    const region = chordsText.slice(lineStart, lineEnd);
    let count = 0;
    const cleared = region
      .split("\n")
      .map((line) => {
        const stamps = line.match(/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/g);
        if (!stamps) return line; // 스탬프 없는 줄은 건드리지 않음
        count += stamps.length;
        return stamps.join(" "); // 코드/? 등 나머지 정보 제거, 스탬프만 공백으로 이어붙임
      })
      .join("\n");
    if (!count) {
      toast("선택 영역에 스탬프가 없어요");
      return;
    }
    const newText = chordsText.slice(0, lineStart) + cleared + chordsText.slice(lineEnd);
    pushChordsUndo(chordsText);
    setChordsText(newText);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(lineStart, lineStart);
    });
    toast(`코드 비움 — 빈 스탬프 ${count}개 (✦ 스탬프 채우기로 다시 채울 수 있어요)`);
  };

  // ✦ 스탬프 채우기: 편집창의 "빈" 스탬프([mm:ss])만 골라 BTC 타임라인에서 그 시각의 코드를 찾아 붙임.
  // 워크플로: 사람이 ⏱으로 타이밍을 찍고(가장 정확) → 이 버튼으로 코드 이름만 BTC 데이터에서 채움(초안).
  // 이미 코드가 붙은 스탬프는 건드리지 않음 — 수동 수정이 파괴되지 않고, 재실행 시 새 빈 스탬프만 채워짐.
  const [btcStampFillBusy, setBtcStampFillBusy] = useState(false);
  const videoExportAliveRef = useRef(true);
  useEffect(() => {
    videoExportAliveRef.current = true;
    return () => { videoExportAliveRef.current = false; }; // 페이지 이탈 시 폴링 중단 신호
  }, []);
  const btcFillStamps = async () => {
    if (btcStampFillBusy) return;
    if (!/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/.test(chordsText)) {
      toast("스탬프가 없어요 — ⏱ 스탬프로 먼저 찍어주세요");
      return;
    }
    setBtcStampFillBusy(true);
    try {
      const res = await fetch(`${BACKEND}/presets/${videoId}/chords_btc`);
      if (!res.ok) {
        toast("BTC 분석 결과가 없어요 — 스템이 있는 곡만 오프라인 분석 가능");
        return;
      }
      const data = await res.json();
      const segs: Array<{ start: number; end: number; chord: string }> = data.segments || [];
      if (!segs.length) {
        toast("BTC 타임라인이 비어 있어요");
        return;
      }
      segs.sort((a, b) => a.start - b.start);
      const pref = prefFromChordText(chordsText) || (keyTonic ? keyAccidentalPref(keyTonic, keyMode) : "sharp");
      // 매칭 오프셋: 설정(Settings)의 BTC 스탬프 채우기 타이밍. 클릭 시점에 localStorage에서 직접 읽어 변경이 즉시 반영됨.
      // 스탬프 [02:23.25] + (-0.05) → [02:23.20] 기준으로 BTC 타임라인 조회.
      const fillOffset = loadSettings().btcStampFillOffsetSec;
      // 이분 탐색: t가 속한 세그먼트 (start <= t < end). N/X 구간은 null → 그 스탬프는 - 표시.
      const chordAt = (t: number): string | null => {
        const tt = t + fillOffset;
        let lo = 0, hi = segs.length - 1, idx = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (segs[mid].start <= tt) { idx = mid; lo = mid + 1; } else hi = mid - 1;
        }
        if (idx < 0) return null;
        const s = segs[idx];
        if (tt >= s.end) return null;
        return harteSegToAppChord(s.chord, pref);
      };
      let filled = 0, missed = 0;
      // await 동안 편집창을 고친 경우 최신값 사용 (stale closure 방지)
      const elNow = document.getElementById("chords-edit-area") as HTMLTextAreaElement | null;
      const text = elNow ? elNow.value : chordsText;
      const newText = text.replace(
        /\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g,
        (full: string, mm: string, ss: string, offset: number) => {
          // 빈 스탬프 판정: 뒤의 공백을 건너뛰면 다른 스탬프([)이거나 문자열 끝이어야 함
          const after = text.slice(offset + full.length);
          if (!/^\s*(\[|$)/.test(after)) return full; // 이미 코드가 붙은 스탬프 — 유지
          const t = parseInt(mm, 10) * 60 + parseFloat(ss.replace(":", "."));
          if (!isFinite(t)) return full;
          const token = chordAt(t);
          if (!token) { missed++; return `${full} -`; } // 매칭 실패는 빈칸 대신 - 표시 — 나중에 수동 확인용
          filled++;
          // 편집창이 표시 키(transpose+키조절) 상태면 삽입할 코드도 같은 이동량 적용
          return `${full} ${editTransBaseRef.current ? transposeChordText(token, editTransBaseRef.current) : token}`;
        }
      );
      if (!filled && !missed) {
        toast("채울 빈 스탬프가 없어요 — 이미 코드가 붙은 스탬프만 있어요");
        return;
      }
      pushChordsUndo(text);
      setChordsText(newText);
      toast(filled
        ? `빈 스탬프 ${filled}개 채움${missed ? ` — 매칭 못한 ${missed}개는 - 표시` : ""}`
        : `매칭 못한 ${missed}개 스탬프는 - 표시로 남김`);
    } catch (e: any) {
      toast(`스탬프 채우기 실패: ${String(e?.message || e)}`);
    } finally {
      setBtcStampFillBusy(false);
    }
  };

  // ── 코드 복사 / 붙여넣기 (스탬프 슬롯 단위 — lib/chordClipboard.ts) ──
  // 복사: 선택 영역에 걸친 슬롯의 코드값만 저장(타임스탬프 미포함). 붙여넣기: 선택 영역 슬롯에 순서대로 덮어씀(타이밍 보존).
  // 실수 방지 3중장치: ①복사 개수 토스트 ②버퍼 내용 상시 칩 표시 ③개수 불일치 시 confirm 확인 + ↺ 되돌리기
  const chordClipRef = useRef<string[]>([]);
  const [chordClip, setChordClip] = useState<string[]>([]);
  const chordsUndoRef = useRef<string[]>([]);
  const [chordsUndoDepth, setChordsUndoDepth] = useState(0);
  const pushChordsUndo = (snapshot: string) => {
    chordsUndoRef.current.push(snapshot);
    if (chordsUndoRef.current.length > 30) chordsUndoRef.current.shift();
    setChordsUndoDepth(chordsUndoRef.current.length);
  };
  const chordsEditorSel = () => {
    const el = document.getElementById("chords-edit-area") as HTMLTextAreaElement | null;
    if (!el) return null;
    return { el, start: el.selectionStart ?? 0, end: el.selectionEnd ?? 0 };
  };
  const copyChordsFromSelection = () => {
    const sel = chordsEditorSel();
    if (!sel) return;
    if (sel.start === sel.end) {
      toast("복사할 코드를 드래그로 선택해주세요");
      return;
    }
    const slots = findSlotsInSelection(chordsText, sel.start, sel.end);
    if (!slots.length) {
      toast("드래그한 영역에 타임스탬프가 없어요 — [mm:ss] 스탬프가 포함되게 드래그해주세요");
      return;
    }
    const chords = slots.map((s) => s.chord);
    chordClipRef.current = chords;
    setChordClip(chords);
    toast(`코드 ${chords.length}개 복사됨: ${chords.slice(0, 8).join(" ")}${chords.length > 8 ? " …" : ""}`);
  };
  const pasteChordsIntoSelection = () => {
    const sel = chordsEditorSel();
    if (!sel) return;
    const clip = chordClipRef.current;
    if (!clip.length) {
      toast("복사한 코드가 없어요 — 먼저 복사할 영역을 드래그하고 코드 복사를 눌러주세요");
      return;
    }
    if (sel.start === sel.end) {
      toast("붙여넣을 영역을 드래그로 선택해주세요");
      return;
    }
    const slots = findSlotsInSelection(chordsText, sel.start, sel.end);
    if (!slots.length) {
      toast("드래그한 영역에 타임스탬프가 없어요 — [mm:ss] 스탬프가 포함되게 드래그해주세요");
      return;
    }
    const m = slots.length;
    const n = clip.length;
    if (m !== n) {
      // 길이 불일치 = 선택 실수 가능성 — 개수를 보여주고 확인받고 진행 (기본 정책: 앞에서부터 min개만 채움, 대상 잉여는 기존 유지)
      const ok = window.confirm(
        m > n
          ? `선택 영역의 스탬프가 ${m}개인데 복사한 코드는 ${n}개예요.\n앞의 ${n}개만 채우고 나머지 ${m - n}개는 기존 코드를 유지할까요?`
          : `복사한 코드가 ${n}개인데 선택 영역의 스탬프는 ${m}개예요.\n앞의 ${m}개만 채우고 복사본 나머지 ${n - m}개는 버려질까요?`,
      );
      if (!ok) return;
    }
    pushChordsUndo(chordsText);
    const { newText, applied, kept } = applyChordsToSlots(chordsText, slots, clip);
    setChordsText(newText);
    requestAnimationFrame(() => {
      sel.el.focus();
      sel.el.setSelectionRange(slots[0].slotStart, slots[0].slotStart);
    });
    toast(`코드 ${applied}개 붙여넣음${kept ? ` — 기존 유지 ${kept}개` : ""}`);
  };
  const undoChordsEdit = () => {
    const prev = chordsUndoRef.current.pop();
    if (!prev) {
      toast("되돌릴 항목이 없어요");
      return;
    }
    setChordsText(prev);
    setChordsUndoDepth(chordsUndoRef.current.length);
    toast("되돌림");
  };

  const videoWrapRef = useRef<HTMLDivElement | null>(null);
  const [videoH, setVideoH] = useState<number | null>(null);
  const [videoResizing, setVideoResizing] = useState(false);
  const videoResizeRef = useRef<{ startY: number; startH: number; dir: "top" | "bottom" } | null>(null);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem("karaoke_ui_settings_v1");
      const s = raw ? JSON.parse(raw) : {};
      if (typeof s.videoH === "number" && s.videoH >= 120) setVideoH(s.videoH);
    } catch {}
  }, []);

  useEffect(() => {
    const onWinResize = () => {
      if (isSingMode()) return; // Sing Mode: 콘텐츠가 레이아웃 높이를 조정하지 않음 (창 고정)
      setVideoH((h) => (h == null ? null : Math.min(h, Math.max(140, window.innerHeight - 220))));
    };
    window.addEventListener("resize", onWinResize);
    return () => window.removeEventListener("resize", onWinResize);
  }, []);

  const persistVideoH = (h: number | null) => {
    try {
      const raw = window.localStorage.getItem("karaoke_ui_settings_v1");
      const s = raw ? JSON.parse(raw) : {};
      if (h == null) delete s.videoH;
      else s.videoH = h;
      window.localStorage.setItem("karaoke_ui_settings_v1", JSON.stringify(s));
    } catch {}
  };

  const onVideoResizeDown = (dir: "top" | "bottom") => (e: React.PointerEvent<HTMLDivElement>) => {
    const el = videoWrapRef.current;
    if (!el) return;
    videoResizeRef.current = { startY: e.clientY, startH: el.getBoundingClientRect().height, dir };
    e.currentTarget.setPointerCapture(e.pointerId);
    setVideoResizing(true);
  };

  const onVideoResizeMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = videoResizeRef.current;
    if (!d) return;
    const delta = e.clientY - d.startY;
    const max = Math.max(140, window.innerHeight - 220);
    const next = d.dir === "top" ? d.startH - delta : d.startH + delta;
    setVideoH(Math.min(max, Math.max(120, next)));
  };

  const onVideoResizeUp = () => {
    if (!videoResizeRef.current) return;
    videoResizeRef.current = null;
    setVideoResizing(false);
    setVideoH((h) => {
      if (h != null) persistVideoH(h);
      return h;
    });
  };

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const videoProgrammaticSeekAtRef = useRef<number>(0);

  // 현재 시각에 맞는 가사 줄 인덱스 (offset_ms: +면 가사를 늦게 표시)
  // 빈 스탬프(텍스트 없는 줄)는 표시 대상에서 제외 — 시간 정보만 있음
  const lyricLines = React.useMemo(
    () => (lyrics ? lyrics.lines.filter((l) => (l.text || "").trim()) : []),
    [lyrics]
  );
  const lyricActiveIdx = React.useMemo(() => {
    if (!lyricsShow || lyricLines.length === 0) return -1;
    const t = (isScrubbing ? scrubPos : uiPos) - (lyrics?.offsetMs || 0) / 1000;
    let idx = -1;
    for (let i = 0; i < lyricLines.length; i++) {
      if (lyricLines[i].time <= t + 0.02) idx = i;
      else break;
    }
    return idx;
  }, [lyricLines, lyrics?.offsetMs, uiPos, isScrubbing, scrubPos, lyricsShow]);

  // WebAudio engine refs
  const audioCtxRef = useRef<AudioContext | null>(null);
  const masterGainRef = useRef<GainNode | null>(null);
  const instGainRef = useRef<GainNode | null>(null);
  const vocalsBusGainRef = useRef<GainNode | null>(null);
  const focusBusGainRef = useRef<GainNode | null>(null);
  const otherBusGainRef = useRef<GainNode | null>(null);
  const stemGainsRef = useRef<Record<string, GainNode>>({});
  const sourcesRef = useRef<Record<string, AudioBufferSourceNode>>({});
  const buffersRef = useRef<Record<string, AudioBuffer>>({});

  const startedAtRef = useRef<number>(0); // audioCtx.currentTime when last started
  const offsetRef = useRef<number>(0); // seconds into track when last started

  const loadAbortRef = useRef<AbortController | null>(null);
  const jobPollRef = useRef<ReturnType<typeof setInterval> | null>(null); // 처리 상태 폴링 (언마운트 시 정리용)

  // ---- Lyrics handlers ----
  const lyricsFetchSaved = React.useCallback(async (vid: string) => {
    if (!vid) return;
    try {
      const r = await fetch(`${BACKEND}/lyrics/${vid}`);
      if (r.ok) {
        const j = await r.json();
        if (j.lines?.length) {
          setLyrics({ lines: j.lines, offsetMs: j.offset_ms || 0, lrc: j.lrc, source: "saved" });
          return;
        }
      }
      setLyrics(null);
    } catch {
      /* ignore */
    }
  }, []);

  const openLyricsMenu = () => {
    setLyricsOpen(true);
    setLyricsMode("menu");
    setLyricsCandidates([]);
    setLyricsPasteText("");
    // 검색 기본값: 현재 곡 제목에서 paren/feat 제거 후 사용
    const t = (nowTitle || "").replace(/\(.*?\)|\[.*?\]|feat\..*$/gi, "").trim();
    setLyricsSearchTitle(t);
    setLyricsSearchArtist("");
  };

  const lrclibSearch = async () => {
    setLyricsSearchBusy(true);
    setLyricsCandidates([]);
    try {
      const body: any = {};
      if (lyricsSearchTitle) body.title = lyricsSearchTitle;
      if (lyricsSearchArtist) body.artist = lyricsSearchArtist;
      if (!body.title && !body.artist) {
        const t = (nowTitle || "").trim();
        if (t) body.q = t;
      }
      const r = await fetch(`${BACKEND}/lyrics/${videoId}/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, duration: audioDuration || undefined }),
      });
      const j = await r.json();
      if (j.saved) {
        setLyrics({ lines: j.lines, offsetMs: j.offset_ms || 0, lrc: "", source: j.source ? `${j.source.artist} - ${j.source.title} (LRCLIB)` : "LRCLIB" });
        setLyricsOpen(false);
        toast(`가사 가져옴: ${j.source?.title || "LRCLIB"}`);
      } else if (j.candidates?.length) {
        setLyricsCandidates(j.candidates);
        toast(`${j.candidates.length}개 후보 — 선택하세요`);
      } else {
        toast("LRCLIB에서 찾지 못했습니다 — 직접 업로드를 이용하세요");
      }
    } catch (e: any) {
      toast(`LRCLIB 검색 실패: ${String(e?.message || e)}`);
    } finally {
      setLyricsSearchBusy(false);
    }
  };

  const lrclibPick = async (c: any) => {
    setLyricsSearchBusy(true);
    try {
      const body: any = { candidate_id: String(c.id) };
      if (lyricsSearchTitle) body.title = lyricsSearchTitle;
      if (lyricsSearchArtist) body.artist = lyricsSearchArtist;
      const r = await fetch(`${BACKEND}/lyrics/${videoId}/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const j = await r.json();
      if (j.saved) {
        setLyrics({ lines: j.lines, offsetMs: j.offset_ms || 0, lrc: "", source: `${c.artist} - ${c.title} (LRCLIB)` });
        setLyricsOpen(false);
        toast(`가사 가져옴: ${c.title}`);
      } else {
        toast("저장 실패 — 동기화 가사가 없는 후보일 수 있음");
      }
    } catch (e: any) {
      toast(`가져오기 실패: ${String(e?.message || e)}`);
    } finally {
      setLyricsSearchBusy(false);
    }
  };

  const lyricsSavePaste = async () => {
    const text = lyricsPasteText.trim();
    if (!text) return;
    if (!/\[\d{1,3}:\d{1,2}/.test(text)) {
      toast("타임스탬프가 없는 LRC입니다 — [mm:ss.xx] 형식 필요");
      return;
    }
    try {
      const r = await fetch(`${BACKEND}/lyrics/${videoId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lrc: text }),
      });
      const j = await r.json();
      if (r.ok && j.lines?.length) {
        setLyrics({ lines: j.lines, offsetMs: j.offset_ms || 0, lrc: text, source: "직접 업로드" });
        setLyricsOpen(false);
        toast(`가사 저장 완료 (${j.lines.length}줄)`);
      } else {
        toast(`저장 실패: ${j.detail || "?"}`);
      }
    } catch (e: any) {
      toast(`저장 실패: ${String(e?.message || e)}`);
    }
  };

  const lyricsSaveEdit = async () => {
    try {
      const r = await fetch(`${BACKEND}/lyrics/${videoId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lrc: lyricsEditText }),
      });
      const j = await r.json();
      if (r.ok && j.lines?.length) {
        setLyrics({ lines: j.lines, offsetMs: j.offset_ms || 0, lrc: lyricsEditText, source: lyrics?.source || "편집됨" });
        setLyricsOpen(false);
        toast("가사 편집 저장 완료");
      } else {
        toast(`저장 실패: ${j.detail || "?"}`);
      }
    } catch (e: any) {
      toast(`저장 실패: ${String(e?.message || e)}`);
    }
  };

  const lyricsSaveOffset = async (ms: number) => {
    setLyrics((prev) => (prev ? { ...prev, offsetMs: ms } : prev));
    // LRC 헤더의 [offset:ms] 태그로 영구 저장
    try {
      const r = await fetch(`${BACKEND}/lyrics/${videoId}`);
      if (r.ok) {
        const j = await r.json();
        let lrc: string = j.lrc || "";
        lrc = lrc.replace(/^\[offset:[^\]]*\]\n?/mi, "").replace(/\n\[offset:[^\]]*\]/mi, "");
        const tag = ms === 0 ? "" : `[offset:${ms > 0 ? "+" : ""}${ms}]`;
        const linesArr = lrc.split("\n");
        const insertAt = linesArr.findIndex((l) => !/^\[(ti|ar|al|length):/i.test(l));
        if (tag) linesArr.splice(insertAt < 0 ? 0 : insertAt, 0, tag);
        await fetch(`${BACKEND}/lyrics/${videoId}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ lrc: linesArr.join("\n") }),
        });
      }
    } catch {}
  };

  // 실시간 재생 위치 (uiPos 틱과 무관하게 즉시값 — 버튼 표시/스탬프용)
  const currentPositionLive = () => {
    const ctx = audioCtxRef.current;
    if (!ctx || !isPlayingRef.current) return offsetRef.current;
    return offsetRef.current + Math.max(0, ctx.currentTime - startedAtRef.current);
  };

  // 편집기 텍스트커서 위치에 현재 재생 시간 스탬프 삽입 후 커서를 다음 줄 맨 앞으로 (연타 워크플로)
  const stampAtCursor = () => {
    const el = document.getElementById("lyrics-edit-area") as HTMLTextAreaElement | null;
    const t = Math.max(0, Math.round((currentPositionLive() + stampOffset("lyric")) * 100) / 100);
    const mm = Math.floor(t / 60);
    const ss = t - mm * 60;
    const stamp = `[${String(mm).padStart(2, "0")}:${ss.toFixed(2).padStart(5, "0")}]`;
    if (!el) {
      // 폴백: 커서 정보 없으면 텍스트 끝에 추가
      setLyricsEditText((prev) => (prev ? `${prev.replace(/\s*$/, "")}\n${stamp} ` : `${stamp} `));
      return;
    }
    // 삽입 전 textarea/모달 스크롤 위치 저장 (focus가 스크롤을 강제 이동시키는 것 방지)
    const prevScrollTop = el.scrollTop;
    const scroller = el.closest("[data-lyrics-scroll]") as HTMLElement | null;
    const prevScrollerTop = scroller ? scroller.scrollTop : null;
    const start = el.selectionStart ?? lyricsEditText.length;
    const end = el.selectionEnd ?? start;
    const text = lyricsEditText;
    const before = text.slice(0, start);
    const after = text.slice(end);
    // 커서가 있는 줄이 스탬프만 있는 줄이면 기존 스탬프 교체(덮어쓰기)
    const lineStart = before.lastIndexOf("\n") + 1;
    const nlAfter = after.indexOf("\n");
    const curLine = before.slice(lineStart) + (nlAfter < 0 ? after : after.slice(0, nlAfter));
    const existing = curLine.match(/^\s*\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]\s*$/);
    const insertText = `${stamp} `;
    let newText: string;
    let insertPos: number;
    if (existing && start > lineStart) {
      newText = text.slice(0, lineStart) + insertText + text.slice(lineStart + curLine.length);
      insertPos = lineStart;
    } else {
      // 줄 중간에 삽입 시 앞 글자가 비공백이면 공백 하나 두고 붙임
      const prevCh = start > 0 ? text[start - 1] : "\n";
      const pad = start === 0 || /\s/.test(prevCh) ? "" : " ";
      newText = before + pad + insertText + after;
      insertPos = start + pad.length;
    }
    // 커서 → 다음 줄 맨 앞 (마지막 줄이면 새 줄 추가)
    let caret: number;
    const nlIdx = newText.indexOf("\n", insertPos);
    if (nlIdx < 0) {
      newText += "\n";
      caret = newText.length;
    } else {
      caret = nlIdx + 1;
    }
    setLyricsEditText(newText);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(caret, caret);
      // 기본 스크롤 점프 억제: 원래 위치 복원, 단 커서 줄이 완전히 안 보이면 최소한만 이동
      const lh = parseFloat(getComputedStyle(el).lineHeight) || 20;
      const lineIdx = newText.slice(0, caret).split("\n").length - 1;
      const caretTop = lineIdx * lh;
      let st = prevScrollTop;
      if (caretTop < st) st = caretTop;
      else if (caretTop + lh > st + el.clientHeight) st = caretTop + lh - el.clientHeight;
      el.scrollTop = st;
      if (scroller && prevScrollerTop != null) scroller.scrollTop = prevScrollerTop;
    });
  };

  // 편집창에서 기록된 스탬프 클릭 → 해당 시각으로 시크 (가사/코드 편집창 공용)
  const handleStampClickIn = (elId: string, text: string) => {
    const el = document.getElementById(elId) as HTMLTextAreaElement | null;
    if (!el) return;
    const pos = el.selectionStart;
    if (el.selectionStart !== el.selectionEnd) return; // 드래그 선택은 무시
    const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
    let lineEnd = text.indexOf("\n", pos);
    if (lineEnd < 0) lineEnd = text.length;
    const line = text.slice(lineStart, lineEnd);
    const off = pos - lineStart;
    const re = /\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      // 히트 존 = 스탬프 토큰 전체([ 포함, ] 포함) + 바로 앞 공백 1자(왼쪽에서 살짝 못 찍은 클릭 흡수).
      // BTC 초안처럼 코드가 스탬프에 바로 붙는 형식(G[00:10.00])에서 앞 괄호를 노리면
      // 캐럿이 [ 위에 놓이는데, 첫 [ 를 제외하면 시크가 안 돼 "타임스탬프 눌러도 안 내려가는" 버그가 됐다.
      const lead = m.index > 0 && /[ \t]/.test(line[m.index - 1]) ? 1 : 0;
      if (off >= m.index - lead && off <= m.index + m[0].length) {
        const t = parseInt(m[1], 10) * 60 + parseFloat(m[2].replace(":", "."));
        if (isFinite(t)) void seekTo(Math.max(0, t));
        break;
      }
    }
  };

  const handleEditClick = () => handleStampClickIn("lyrics-edit-area", lyricsEditText);
  const handleChordsEditClick = () => handleStampClickIn("chords-edit-area", chordsText);

  // 가사 생성 — 빈 편집창 바로 시작 (수동 싱크 워크플로)
  const lyricsCreateNew = () => {
    setLyricsEditText("");
    setLyricsOpen(true);
    setLyricsMode("edit");
  };

  const toast = (msg: string, ms: number = 2200) => {
    setToastMsg(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToastMsg(""), ms);
  };

  const getAudioCtx = () => {
    if (!audioCtxRef.current) audioCtxRef.current = new AudioContext();
    const ctx = audioCtxRef.current;

    if (!masterGainRef.current) {
      masterGainRef.current = ctx.createGain();
      // 출력 배선은 wireMasterOutput로 — Sing Mode에선 피치시프트 경유
      wireMasterOutput();

      // 폴백 피치시프트 노드 (ScriptProcessor — 정책 게이트 없음, 모든 환경 동작)
      // 버퍼 4096: 메인 스레드 지터 내성 / 입출력 2채널: 스테레오 보존 (모노 다운믹스 = 위상 간섭 원인)
      if (!scriptPitchRef.current) {
        try {
          const sp = ctx.createScriptProcessor(4096, 2, 2);
          sp.onaudioprocess = (ev) => {
            const i0 = ev.inputBuffer.getChannelData(0);
            const i1 = ev.inputBuffer.numberOfChannels > 1 ? ev.inputBuffer.getChannelData(1) : i0;
            const o0 = ev.outputBuffer.getChannelData(0);
            const o1 = ev.outputBuffer.numberOfChannels > 1 ? ev.outputBuffer.getChannelData(1) : o0;
            processPitchBlock([i0, i1], [o0, o1], pitchRatioRef.current);
          };
          scriptPitchRef.current = sp;
        } catch (e) {
          console.warn("script pitch node create failed", e);
        }
      }

      // 워크렛(내장 피치시프트 플러그인) 1회 로드 — Sing Mode에서만 체인에 장착됨
      // v2: WSOLA(상관분석 스플라이스) — doubling 없음
      if (!workletLoadingRef.current) {
        workletLoadingRef.current = true;
        try {
          ctx.audioWorklet
            .addModule("/pitch-wsola.js?v=2")
            .then(() => {
              if (audioCtxRef.current && !pitchNodeRef.current) {
                pitchNodeRef.current = new AudioWorkletNode(audioCtxRef.current, "pm-wsola-shift", {
                  numberOfInputs: 1,
                  numberOfOutputs: 1,
                  outputChannelCount: [2],
                });
                const p = pitchNodeRef.current.parameters.get("ratio");
                if (p) p.value = Math.pow(2, singKeyRef.current / 12);
                wireMasterOutput();
              }
            })
            .catch((e) => {
              workletLoadingRef.current = false;
              const msg =
                String(e) +
                " | aw=" + (typeof ctx.audioWorklet) +
                " | " + navigator.userAgent;
              (window as any).__pmDebug = { ...(window as any).__pmDebug, workletError: msg };
              try {
                fetch("/client-log", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "worklet", msg, url: location.href, ts: new Date().toISOString() }) }).catch(() => {});
              } catch {}
              console.warn("pitch worklet load failed", e);
            });
        } catch (e) {
          workletLoadingRef.current = false;
          const msg =
            "addModule throw: " + String(e) +
            " | ctor=" + (ctx && ctx.constructor ? ctx.constructor.name : "?") +
            " | aw=" + (typeof ctx.audioWorklet) +
            " | " + navigator.userAgent;
          (window as any).__pmDebug = { ...(window as any).__pmDebug, workletError: msg };
          try {
            fetch("/client-log", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "worklet", msg, url: location.href, ts: new Date().toISOString() }) }).catch(() => {});
          } catch {}
        }
      }
    }

    // Master-mode buses
    if (!instGainRef.current) {
      instGainRef.current = ctx.createGain();
      instGainRef.current.connect(masterGainRef.current);
    }

    // Focus-mode buses
    if (!vocalsBusGainRef.current) {
      vocalsBusGainRef.current = ctx.createGain();
      vocalsBusGainRef.current.connect(masterGainRef.current);
    }
    if (!focusBusGainRef.current) {
      focusBusGainRef.current = ctx.createGain();
      focusBusGainRef.current.connect(masterGainRef.current);
    }
    if (!otherBusGainRef.current) {
      otherBusGainRef.current = ctx.createGain();
      otherBusGainRef.current.connect(masterGainRef.current);
    }

    return ctx;
  };

  const currentPosition = () => {
    const ctx = audioCtxRef.current;
    if (!ctx) return offsetRef.current;
    if (!isPlaying) return offsetRef.current;
    return offsetRef.current + Math.max(0, ctx.currentTime - startedAtRef.current);
  };

  const stopSources = () => {
    try {
      for (const s of Object.values(sourcesRef.current)) {
        try {
          s.stop();
        } catch {}
        try {
          s.disconnect();
        } catch {}
      }
    } catch {}
    sourcesRef.current = {};
  };

  const pauseAudio = () => {
    const pos = currentPosition();
    stopSources();
    offsetRef.current = clampTime(pos, audioDuration);
    isPlayingRef.current = false;
    setIsPlaying(false);

    try {
      videoRef.current?.pause();
    } catch {}
  };

  const unloadAudio = async () => {
    try {
      pauseAudio();
    } catch {}

    try {
      loadAbortRef.current?.abort();
    } catch {}
    loadAbortRef.current = null;

    try {
      stopSources();
    } catch {}

    // Fully close AudioContext so audio cannot continue after navigation.
    try {
      const ctx = audioCtxRef.current;
      audioCtxRef.current = null;
      if (ctx) await ctx.close();
    } catch {}

    try {
      // best-effort disconnect buses
      masterGainRef.current?.disconnect();
    } catch {}
    masterGainRef.current = null;
    instGainRef.current = null;
    vocalsBusGainRef.current = null;
    focusBusGainRef.current = null;
    otherBusGainRef.current = null;

    sourcesRef.current = {};
    buffersRef.current = {};
    stemGainsRef.current = {};

    // 피치시프트 노드들도 닫힌 ctx 소속 — 반드시 폐기해야 다음 로드에서
    // "different audio context" connect 실패가 발생하지 않음
    scriptPitchRef.current = null;
    pitchNodeRef.current = null;
    pitchStateRef.current = null;
    workletLoadingRef.current = false;

    offsetRef.current = 0;
    startedAtRef.current = 0;
    setAudioReady(false);
    setAudioDuration(0);
    setStemLoad({});
  };

  const playAudio = async () => {
    if (!audioReady) return;

    const ctx = getAudioCtx();
    try {
      if (ctx.state !== "running") await ctx.resume();
    } catch {
      // will fail until user gesture
    }

    const startOffset = clampTime(offsetRef.current, audioDuration);
    stopSources();

    // Ensure gain nodes exist / connected for current stem set.
    for (const stem of stemOrder) {
      if (!stemGainsRef.current[stem]) {
        const g = ctx.createGain();
        stemGainsRef.current[stem] = g;
      }
      // Reconnect each time based on current mode (safe: disconnect best-effort)
      try {
        stemGainsRef.current[stem].disconnect();
      } catch {}

      // click track removed

      const busName = busForStem(stem, mixMode);
      const bus =
        busName === "master" ? masterGainRef.current
        : busName === "inst" ? instGainRef.current
        : busName === "vocalsBus" ? vocalsBusGainRef.current
        : busName === "focusBus" ? focusBusGainRef.current
        : otherBusGainRef.current;
      stemGainsRef.current[stem].connect(bus!);
    }

    // Create fresh sources per stem (BufferSource is one-shot)
    const sources: Record<string, AudioBufferSourceNode> = {};
    for (const stem of stemOrder) {
      const buf = buffersRef.current[stem];
      if (!buf) continue;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(stemGainsRef.current[stem]);
      sources[stem] = src;
    }

    sourcesRef.current = sources;
    startedAtRef.current = ctx.currentTime;
    offsetRef.current = startOffset;

    try {
      for (const src of Object.values(sources)) {
        // start immediately with an offset
        src.start(0, startOffset);
      }
    } catch (e: any) {
      toast(`Audio start failed: ${String(e?.message || e)}`);
      stopSources();
      return;
    }

    isPlayingRef.current = true;
    setIsPlaying(true);

    // Best-effort video follow
    try {
      if (videoRef.current) {
        videoRef.current.muted = true;
        videoRef.current.volume = 0;
        videoProgrammaticSeekAtRef.current = Date.now();
        videoRef.current.currentTime = startOffset;
        await videoRef.current.play();
      }
    } catch {
      // ignore
    }
  };

  const togglePlay = async () => {
    if (!audioReady) return;
    if (isPlaying) pauseAudio();
    else await playAudio();
  };

  // Switching mix modes while playing can feel jarring (routing changes / bus gains),
  // so we auto-pause on mode change.
  const modeKey = mixMode.kind === "instrument" ? `${mixMode.kind}:${mixMode.instrument}` : mixMode.kind;
  const lastModeKeyRef = useRef<string>(modeKey);
  useEffect(() => {
    const prev = lastModeKeyRef.current;
    if (prev !== modeKey) {
      lastModeKeyRef.current = modeKey;
      if (isPlayingRef.current) pauseAudio();
    }
  }, [modeKey]);

  const seekTo = async (t: number) => {
    const tt = clampTime(t, audioDuration);
    offsetRef.current = tt;

    try {
      if (videoRef.current) {
        videoProgrammaticSeekAtRef.current = Date.now();
        videoRef.current.currentTime = tt;
      }
    } catch {}

    if (isPlaying) {
      await playAudio();
    }
  };

  const jumpSeconds = async (delta: number) => {
    await seekTo(currentPosition() + delta);
  };

  const fmtTime = (t: number) => {
    if (!isFinite(t) || t < 0) t = 0;
    const m = Math.floor(t / 60);
    const s = Math.floor(t % 60);
    return `${m}:${String(s).padStart(2, "0")}`;
  };

  const [semitones, setSemitones] = useState(0); // applied

  // 표시 전용 코드 키 조절 (오디오 무관 — 화면의 코드만 이동). -11..+11, 저장 안 함.
  // 리셋 조건: 곡 로드(loadFromUrl) / transpose 적용(우선권) / 앱 종료(자연 소멸)
  const [keyAdj, setKeyAdj] = useState(0);
  const keyAdjLabel =
    keyAdj === 0 ? "0" : keyAdj > 0 ? `+${keyAdj}/-${12 - keyAdj}` : `${keyAdj}/+${12 + keyAdj}`;
  const capoValue = ((-keyAdj % 12) + 12) % 12; // keyAdj -1→Capo 1, +1→Capo 11, 0→Capo 0
  const [semitonesPending, setSemitonesPending] = useState(0);
  const [transposing, setTransposing] = useState(false);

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
      appliedKeyRef.current = singKey;
      void applyTranspose(singKey);
    }, 800);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [singKey, videoUrl, audioReady, transposing, singMode, taskId]);
  const [transposePct, setTransposePct] = useState<number>(0);
  // 트랜스포즈 후 이어듣기용 — 마지막 위치/재생 상태 (로드 완료 시 소비 후 초기화)
  const transposeResumeRef = useRef<{ pos: number; wasPlaying: boolean } | null>(null);

  const cacheKey = useMemo(() => {
    if (!videoId) return "";
    return `${videoId}|${semitones}`;
  }, [videoId, semitones]);

  const NOTE_OPTIONS_ORDER = useMemo(() => {
    const m: Record<string, number> = {};
    NOTE_OPTIONS.forEach((n, i) => (m[n] = i));
    return m;
  }, []);

  const shiftTonic = (tonic: string, delta: number) => {
    const i = NOTE_OPTIONS_ORDER[tonic];
    if (i == null) return tonic;
    const j = (i + delta + 1200) % 12;
    return NOTE_OPTIONS[j];
  };

  const displayedKeyTonic = useMemo(() => {
    return shiftTonic(keyTonic, semitones);
  }, [keyTonic, semitones]);

  const displayedKeyTonicPending = useMemo(() => {
    return shiftTonic(keyTonic, semitonesPending);
  }, [keyTonic, semitonesPending]);

  const applyTranspose = async (next: number) => {
    if (!taskId) return;
    if (status !== "completed") return;

    // 트랜스포즈 후 현재 위치에서 이어듣기 — 위치/재생 상태를 먼저 저장
    const resumePos = currentPosition();
    const resumeWasPlaying = isPlayingRef.current;
    transposeResumeRef.current = { pos: resumePos, wasPlaying: resumeWasPlaying };

    setTransposing(true);
    setTransposePct(0);

    // Poll backend progress while transpose is running
    const poll = setInterval(async () => {
      try {
        const sr = await fetch(`${BACKEND}/status/${taskId}`);
        const sj = await sr.json();
        if (sj.stage === "transposing" && typeof sj.progress === "number") {
          setTransposePct(Math.max(0, Math.min(99, Math.round(sj.progress))));
        }
      } catch {}
    }, 400);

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

        setStems(full);
        setStemOrder(names);
        resetPlayer();
      }

      setSemitones(next);
      setKeyAdj(0); // transpose 우선권 — 표시 키 조절은 0/Capo 0으로 리셋 (표시 코드 = transpose만 적용된 상태)
      setTransposePct(100);
    } catch (e: any) {
      toast(`Transpose failed: ${String(e?.message || e)}`);
      setSemitonesPending(semitones);
    } finally {
      clearInterval(poll);
      setTransposing(false);
    }
  };

  const canPlay = useMemo(() => {
    return audioReady && stemOrder.length > 0;
  }, [audioReady, stemOrder.length]);

  // UI clock for timeline
  useEffect(() => {
    if (!audioReady) {
      setUiPos(0);
      setScrubPos(0);
      setIsScrubbing(false);
      return;
    }

    const tick = () => {
      if (isScrubbing) return;
      setUiPos(currentPosition());
      setScrubPos(currentPosition());
    };

    tick();
    const t = setInterval(tick, 250);
    return () => clearInterval(t);
  }, [audioReady, isScrubbing, isPlaying, videoUrl, audioDuration]);

  // Overall load/decode percent for the Play button while stems are being fetched/decoded.
  const audioLoadPercent = useMemo(() => {
    if (!stemOrder.length) return null;
    let totalWeight = 0;
    let done = 0;

    for (const stem of stemOrder) {
      const st = stemLoad[stem];
      // Weight each stem equally.
      totalWeight += 1;

      if (!st || st.status === "idle") {
        done += 0;
      } else if (st.status === "ready") {
        done += 1;
      } else if (st.status === "error") {
        done += 0;
      } else if (st.status === "decoding") {
        // no % available; count as mostly done
        done += 0.9;
      } else if (st.status === "loading") {
        if (st.total && st.total > 0) {
          done += Math.max(0, Math.min(0.9, st.loaded / st.total * 0.9));
        } else {
          done += 0.1;
        }
      }
    }

    if (totalWeight <= 0) return null;
    const pct = Math.round((done / totalWeight) * 100);
    return Math.max(0, Math.min(99, pct));
  }, [stemOrder.join("|"), stemLoad]);

  // Re-wire stems when mode changes mid-playback — without this, faders for
  // buses the stems are NOT connected to do nothing until restart (real bug:
  // "악기 모드에서 보컬 페이더를 내려도 응답 없음"). Web Audio allows hot
  // disconnect/connect; playback is unaffected.
  const applyBusWiring = React.useCallback(() => {
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    for (const stem of stemOrder) {
      const g = stemGainsRef.current[stem];
      if (!g) continue;
      try {
        g.disconnect();
      } catch {}
      const busName: BusName = busForStem(stem, mixMode);
      const bus =
        busName === "master" ? masterGainRef.current
        : busName === "inst" ? instGainRef.current
        : busName === "vocalsBus" ? vocalsBusGainRef.current
        : busName === "focusBus" ? focusBusGainRef.current
        : otherBusGainRef.current;
      if (bus) g.connect(bus);
    }
  }, [mixMode, stemOrder]);

  useEffect(() => {
    applyBusWiring();
  }, [applyBusWiring]);

  // Apply gains
  useEffect(() => {
    const master = Math.max(0, Math.min(1, masterVolume / 100));
    if (masterGainRef.current) masterGainRef.current.gain.value = master;

    // reset buses to unity
    if (instGainRef.current) instGainRef.current.gain.value = 1;
    if (vocalsBusGainRef.current) vocalsBusGainRef.current.gain.value = 1;
    if (focusBusGainRef.current) focusBusGainRef.current.gain.value = 1;
    if (otherBusGainRef.current) otherBusGainRef.current.gain.value = 1;

    if (mixMode.kind === "master") {
      // Instrumental bus gain is fixed at unity (instrumental slider removed).
      if (instGainRef.current) instGainRef.current.gain.value = 1.0;

      for (const stem of stemOrder) {
        const g = stemGainsRef.current[stem];
        if (!g) continue;
        const sv = Math.max(0, Math.min(1, Number(stemVolumes[stem] ?? 100) / 100));
        g.gain.value = sv;
      }
      return;
    }

    // non-master modes: use simple buses; keep per-stem at unity
    for (const stem of stemOrder) {
      const g = stemGainsRef.current[stem];
      if (g) g.gain.value = 1.0;
    }

    if (mixMode.kind === "vocal") {
      if (focusBusGainRef.current) focusBusGainRef.current.gain.value = Math.max(0, Math.min(1, vocalsVol / 100));
      if (otherBusGainRef.current) otherBusGainRef.current.gain.value = Math.max(0, Math.min(1, instrumentsVol / 100));
      return;
    }

    if (mixMode.kind === "instrument") {
      if (focusBusGainRef.current) focusBusGainRef.current.gain.value = Math.max(0, Math.min(1, focusVol / 100));
      if (otherBusGainRef.current) otherBusGainRef.current.gain.value = Math.max(0, Math.min(1, otherInstVol / 100));
      if (vocalsBusGainRef.current) vocalsBusGainRef.current.gain.value = Math.max(0, Math.min(1, vocalsVol / 100));
      return;
    }
  }, [masterVolume, stemVolumes, stemOrder, mixMode, focusVol, otherInstVol, vocalsVol, instrumentsVol, audioReady, videoUrl]);

  // Keep video muted always
  useEffect(() => {
    try {
      if (videoRef.current) {
        videoRef.current.muted = true;
        videoRef.current.volume = 0;
      }
    } catch {}
  }, [videoUrl, status, isPlaying]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = (target?.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || (target as any)?.isContentEditable) return;

      if (e.code === "Space") {
        e.preventDefault();
        togglePlay();
      } else if (e.code === "ArrowLeft") {
        e.preventDefault();
        jumpSeconds(-5);
      } else if (e.code === "ArrowRight") {
        e.preventDefault();
        jumpSeconds(5);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaying, canPlay, videoUrl, audioDuration]);

  // Video -> Audio seeking / pausing (if user uses video controls)
  useEffect(() => {
    const p = videoRef.current;
    if (!p) return;

    const onSeeked = () => {
      // Ignore seeked events caused by our own programmatic nudges.
      if (Date.now() - videoProgrammaticSeekAtRef.current < 500) return;
      // If the user scrubs the video, treat that as the seek source-of-truth.
      seekTo(Number(p.currentTime || 0));
    };

    const onPause = () => {
      if (isPlayingRef.current) pauseAudio();
    };

    const onPlay = () => {
      if (!isPlayingRef.current && audioReady) playAudio();
    };

    p.addEventListener("seeked", onSeeked);
    p.addEventListener("pause", onPause);
    p.addEventListener("play", onPlay);

    return () => {
      p.removeEventListener("seeked", onSeeked);
      p.removeEventListener("pause", onPause);
      p.removeEventListener("play", onPlay);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoUrl, isPlaying, audioReady, audioDuration]);

  // Audio -> Video follow (audio is master clock)
  // We avoid constant hard seeking, but we *do*:
  // - nudge playbackRate slightly to correct drift
  // - occasionally snap if drift grows too large
  useEffect(() => {
    const p = videoRef.current;
    if (!p) return;

    // Reset rate when not playing
    if (!isPlaying) {
      try {
        p.playbackRate = 1.0;
      } catch {}
      return;
    }

    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

    const t = setInterval(() => {
      try {
        if (!isPlayingRef.current) return;
        if ((p.readyState || 0) < 2) return;

        // Keep video playing (muted)
        if (p.paused) {
          p.play().catch(() => {});
        }

        const a = currentPosition();
        const v = Number(p.currentTime || 0);
        const drift = v - a; // + => video ahead, - => video behind

        // If drift is large, do a rare snap
        if (Math.abs(drift) > 0.35) {
          try {
            videoProgrammaticSeekAtRef.current = Date.now();
            p.currentTime = a;
            p.playbackRate = 1.0;
          } catch {}
          return;
        }

        // Small drift: correct via playbackRate
        // If video is behind (drift negative), speed up a bit.
        // If video is ahead, slow down a bit.
        const rate = clamp(1.0 - drift * 0.75, 0.94, 1.06);
        try {
          p.playbackRate = rate;
        } catch {}
      } catch {}
    }, 250);

    return () => {
      clearInterval(t);
      try {
        p.playbackRate = 1.0;
      } catch {}
    };
  }, [isPlaying, videoUrl, audioDuration]);

  const resetPlayer = () => {
    pauseAudio();
    offsetRef.current = 0;
    setAudioReady(false);
    setAudioDuration(0);
    buffersRef.current = {};
    setStemLoad({});

    // Cancel in-flight fetches
    try {
      loadAbortRef.current?.abort();
    } catch {}
    loadAbortRef.current = null;
  };

  // Cleanup: stop audio if user navigates away from this page.
  useEffect(() => {
    return () => {
      // best-effort (can't await in cleanup)
      unloadAudio();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load & decode stems when job completes (or preset loads)
  useEffect(() => {
    if (!cacheKey) return;
    if (!stemOrder.length) return;

    const load = async () => {
      resetPlayer();

      // 트랜스포즈 재적용에 의한 리로드면 이전 위치 복원 (새 곡 로드와 구분)
      const resume = transposeResumeRef.current;
      if (resume && isFinite(resume.pos) && resume.pos > 0) offsetRef.current = resume.pos;

      const cached = decodedStemCache.get(cacheKey);
      if (cached) {
        buffersRef.current = cached;
        let dur = 0;
        for (const b of Object.values(cached)) dur = Math.max(dur, b.duration || 0);
        setAudioDuration(dur);
        setAudioReady(true);
        setStemLoad(() => {
          const m: Record<string, StemLoadState> = {};
          for (const stem of stemOrder) {
            const b = cached[stem];
            if (b) m[stem] = { status: "ready", duration: b.duration || 0 };
            else m[stem] = { status: "error", error: "missing buffer" };
          }
          return m;
        });
        if (resume?.wasPlaying) {
          transposeResumeRef.current = null;
          void playAudio();
        }
        return;
      }

      let ac: AudioContext;
      try {
        ac = getAudioCtx();
      } catch (e: any) {
        setStemLoad((prev) => ({ ...prev }));
        toast("오디오 초기화 실패: " + String(e?.message || e), 4000);
        (window as any).__pmDebug = { ...(window as any).__pmDebug, audioInitError: String(e?.message || e) };
        return;
      }
      const abort = new AbortController();
      loadAbortRef.current = abort;

      const out: Record<string, AudioBuffer> = {};
      let dur = 0;
      let expected = 0; // 실제 로드 시도 대상 스템 수

      for (const stem of stemOrder) {
        const stemUrl = stems[stem];
        if (!stemUrl) continue;
        expected++;

        // 이탈(abort) 감지 시 즉시 중단 — 부분 결과의 캐시 저장 방지
        if (abort.signal.aborted) return;

        setStemLoad((prev) => ({ ...prev, [stem]: { status: "loading", loaded: 0 } }));

        try {
          const ab = await fetchArrayBufferWithProgress(
            stemUrl,
            (loaded, total) => {
              if (abort.signal.aborted) return;
              setStemLoad((prev) => ({
                ...prev,
                [stem]: { status: "loading", loaded, total },
              }));
            },
            abort.signal
          );

          if (abort.signal.aborted) return;

          setStemLoad((prev) => ({ ...prev, [stem]: { status: "decoding" } }));

          // decodeAudioData가 손상 파일에서 영원히 멈추는 케이스 방지 — 타임아웃 처리
          const decodeP = ac.decodeAudioData(ab.slice(0));
          decodeP.catch(() => {}); // 늦은 rejection 삼킴 (race 타임아웃 시 unhandled 방지)
          let timedOut = false;
          const buf = await Promise.race([
            decodeP,
            new Promise<never>((_, rej) =>
              setTimeout(() => {
                timedOut = true;
                rej(new Error("decode timeout — 파일 손상 의심 (재추가 권장)"));
              }, 25000)
            ),
          ]);
          out[stem] = buf;
          dur = Math.max(dur, buf.duration || 0);
          setStemLoad((prev) => ({ ...prev, [stem]: { status: "ready", duration: buf.duration || 0 } }));
        } catch (e: any) {
          if (abort.signal.aborted) return; // 이탈로 인한 실패 — 조용히 중단
          const msg = String(e?.message || e);
          setStemLoad((prev) => ({ ...prev, [stem]: { status: "error", error: msg } }));
          if (msg.includes("decode timeout")) {
            toast("이 곡 파일 손상 의심 — 라이브러리에서 삭제 후 재추가 권장", 4000);
          }
        }
      }

      // 이탈 후에는 캐시/버퍼에 절대 기록하지 않음 (부분 결과 = 캐시 오염)
      if (abort.signal.aborted) return;

      buffersRef.current = out;
      // 전부 성공한 완전한 결과만 캐시에 저장 (LRU 상한 적용)
      if (Object.keys(out).length === expected && expected > 0) {
        cacheDecodedStems(cacheKey, out);
      }
      setAudioDuration(dur);

      const loadedCount = Object.keys(out).length;
      setAudioReady(loadedCount > 0);

      // 트랜스포즈에 의한 리로드였으면 저장 위치에서 재개
      if (resume) {
        transposeResumeRef.current = null;
        if (resume.wasPlaying && loadedCount > 0) void playAudio();
      } else if (loadedCount === stemOrder.length) {
        toast("Audio decoded — ready");
      } else if (loadedCount > 0) {
        toast("Some stems failed to load (playing what we have)");
      } else {
        toast("No stems could be decoded");
      }
    };

    load();

    return () => {
      try {
        loadAbortRef.current?.abort();
      } catch {}
      // 처리 상태 폴링 정리 — 안 지우면 페이지 이탈 후에도 무한 폴링
      if (jobPollRef.current) {
        clearInterval(jobPollRef.current);
        jobPollRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheKey, stemOrder.join("|"), JSON.stringify(stems)]);

  // refreshJobs removed


  // Jobs polling removed

  // If navigated from /library, auto-load url from query string.
  useEffect(() => {
    if (handledQueryRef.current) return;
    if (typeof window === "undefined") return;
    const sp = new URLSearchParams(window.location.search);
    const qUrl = sp.get("url") || "";
    if (!qUrl) return;
    handledQueryRef.current = true;
    const qBpm = sp.get("bpm") || "";
    if (qBpm) setBpm(qBpm);
    loadFromUrl(qUrl);
  }, []);

  const loadFromUrl = async (inputUrl: string) => {
    const id = extractYouTubeId(inputUrl);
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) {
      toast("Invalid YouTube URL");
      return;
    }

    // Reset transpose per requirement (library stores defaults)
    setSemitones(0);
    setSemitonesPending(0);
    setKeyAdj(0); // 표시 키 조절도 리셋 — 같은 영상을 다시 불러와도 오리지널 키

    // Load saved meta (bpm/key) from Library if present — 새 곡 로드 시 이전 곡 값은 먼저 리셋
    setBpm("");
    setBpmDetectedAt(null);
    setBpmStartOffset(0);
    setKeyTonic("C");
    setKeyMode("major");
    setKeyKnown(false);
    try {
      const rr = await fetch(`${BACKEND}/presets/${encodeURIComponent(id)}`);
      const jj = await rr.json();
      if (rr.ok && jj?.item) {
        if (jj.item.bpm != null) setBpm(String(jj.item.bpm));
        if (jj.item.key_tonic) {
          setKeyTonic(String(jj.item.key_tonic));
          setKeyMode(String(jj.item.key_mode) === "minor" ? "minor" : "major");
          setKeyKnown(true);
        }
      }
    } catch {}

    setUrl(inputUrl);
    setVideoId(id);
    // Sing Mode: 곡 로드 시 키를 원키로 리셋 (누적되어 ±6 고정되는 것 방지) — 동기 실행으로 확정
    if (singModeRef.current && singKeySemi() !== 0) setSingKeySemi(0);
    appliedKeyRef.current = null;
    // Sing Mode: 곡 로드 시 보컬도 항상 0%(음소거)로 시작
    if (singModeRef.current && singVocalIdx() !== 0) setSingVocalIdx(0);
    setStems({});
    setStemOrder([]);
    setStemVolumes({});
    setVideoUrl("");
    setNowTitle("");
    setNowThumb("");
    setTaskId("");
    // bpm/key는 위에서 프리셋 메타 복원 전에 리셋됨 (이전 곡 값 잔존 방지)

    // 이전 곡의 처리 폴링이 돌고 있으면 정리 (연속 로드 시 중복 폴링 방지)
    if (jobPollRef.current) {
      clearInterval(jobPollRef.current);
      jobPollRef.current = null;
    }

    resetPlayer();

    setProgress(0);
    setStage("queued");
    setStatus("processing");

    const canonical = `https://www.youtube.com/watch?v=${id}`;

    // oEmbed early — 제목/썸네일은 지역변수로 보관 (state 클로저는 갱신 안 됨)
    let oeTitle = "";
    let oeThumb = "";
    try {
      const oe = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(canonical)}&format=json`);
      if (oe.ok) {
        const j = await oe.json();
        oeTitle = j.title || "";
        oeThumb = j.thumbnail_url || "";
        setNowTitle(oeTitle);
        setNowThumb(oeThumb);
      }
    } catch {}

    let jj: any = null;
    let tid = "";
    try {
      const resp = await fetch(`${BACKEND}/process?url=${encodeURIComponent(canonical)}&queued=true`, { method: "POST" });
      jj = await resp.json();
      tid = String(jj?.task_id || "");
      if (!resp.ok || !tid) {
        setStatus("idle");
        setStage("idle");
        toast(jj?.detail || "처리 시작 실패 — 서버 확인");
        return;
      }
    } catch {
      setStatus("idle");
      setStage("idle");
      toast("처리 시작 실패 — 서버 확인");
      return;
    }
    setTaskId(tid);

    const applyCompletedStatus = async (sj: any) => {
      setStatus("completed");
      setStage("completed");
      setProgress(100);

      const stemsRel = (sj.stems || {}) as Record<string, string>;
      const full: StemsMap = {};
      for (const [k, v] of Object.entries(stemsRel)) {
        full[k] = `${BACKEND}${v}`;
      }

      // If transposed, swap stems to transposed variants.
      if (semitones !== 0 && tid) {
        try {
          const tr = await fetch(`${BACKEND}/transpose/${tid}?semitones=${semitones}`, { method: "POST" });
          const tj = await tr.json();
          if (tr.ok && tj?.stems) {
            for (const [k, v] of Object.entries(tj.stems as Record<string, string>)) {
              full[k] = `${BACKEND}${v}`;
            }
          }
        } catch {}
      }

      const names = Object.keys(full);
      names.sort((a, b) => {
        if (a === "vocals") return -1;
        if (b === "vocals") return 1;
        return a.localeCompare(b);
      });

      setStems(full);
      setStemOrder(names);

      setStemVolumes((prev) => {
        const out = { ...prev };
        for (const nm of names) if (out[nm] == null) out[nm] = 100;
        return out;
      });

      setVideoUrl(sj.video ? `${BACKEND}${sj.video}` : "");

      // Auto-save to Library (preset) using title/thumbnail when available.
      try {
        await fetch(`${BACKEND}/presets`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id,
            name: oeTitle || nowTitle || id,
            source_url: canonical,
            video_id: id,
            title: oeTitle || nowTitle || null,
            thumbnail_url: oeThumb || nowThumb || null,
            // Do NOT overwrite saved BPM/Key on autosave; those are set via Detect/manual edits.
            bpm: null,
            key_tonic: null,
            key_mode: null,
            semitones: 0,
            master_volume: masterVolume / 100,
            vocal_volume: 1.0,
          }),
        });
      } catch {}

      toast("Stems ready — decoding audio…");

      // 저장된 가사 있으면 자동 로드 (자동 가져오기는 하지 않음 — 버튼으로)
      fetch(`${BACKEND}/lyrics/${id}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => {
          if (j && j.lines?.length) {
            setLyrics({ lines: j.lines, offsetMs: j.offset_ms || 0, lrc: j.lrc, source: "saved" });
          } else {
            setLyrics(null);
          }
        })
        .catch(() => {});

      // 저장된 코드 있으면 자동 로드
      fetch(`${BACKEND}/chords/${id}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => {
          if (j && j.lines?.length) {
            setChords({ lines: j.lines, offsetMs: j.offset_ms || 0, lrc: j.lrc, source: "saved" });
          } else {
            setChords(null);
          }
        })
        .catch(() => {});
    };

    // If backend already has cached output, it may return completed immediately.
    if (jj.status === "completed") {
      try {
        const sr = await fetch(`${BACKEND}/status/${tid}`);
        const sj = await sr.json();
        if (sj.status === "completed") {
          await applyCompletedStatus(sj);
          return;
        }
      } catch {}
    }

    let failCount = 0;
    const poll = setInterval(async () => {
      try {
        const sr = await fetch(`${BACKEND}/status/${tid}`);
        const sj = await sr.json();
        failCount = 0; // 성공 시 카운터 리셋
        if (sj.stage) setStage(String(sj.stage));
        if (typeof sj.progress === "number") setProgress(sj.progress);

        if (sj.status === "completed") {
          clearInterval(poll);
          jobPollRef.current = null;
          await applyCompletedStatus(sj);
        }

        if (sj.status === "error") {
          clearInterval(poll);
          jobPollRef.current = null;
          setStatus("idle");
          toast("Job failed");
        }
      } catch {
        // 백엔드 응답 없음 — 15회(약 15초) 연속 실패 시 포기
        failCount++;
        if (failCount >= 15) {
          clearInterval(poll);
          jobPollRef.current = null;
          setStatus("idle");
          setStage("idle");
          setProgress(0);
          toast("Lost contact with server");
        }
      }
    }, 1000);
    jobPollRef.current = poll;
  };

  const saveMetaToLibrary = async (patch: any) => {
    if (!videoId) return;
    try {
      await fetch(`${BACKEND}/presets/${encodeURIComponent(videoId)}/meta`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: nowTitle || null,
          thumbnail_url: nowThumb || null,
          // IMPORTANT: store default/original key regardless of transpose.
          ...patch,
        }),
      });
    } catch {
      // ignore
    }
  };

  const detectBpm = async () => {
    if (!taskId) return;
    setBpmDetecting(true);
    try {
      const resp = await fetch(`${BACKEND}/bpm/${taskId}/detect`, { method: "POST" });
      const j = await resp.json();
      if (!resp.ok) throw new Error(j?.detail || "detect failed");
      setBpm(String(j.bpm ?? ""));
      setBpmDetectedAt(Date.now());
      setBpmStartOffset(Number(j.start_offset ?? 0) || 0);
      await saveMetaToLibrary({ bpm: j.bpm ?? null });
      toast(`BPM detected (${j.source || "?"}): ${j.bpm}${j.start_offset ? ` (start ${Number(j.start_offset).toFixed(2)}s)` : ""}`);
    } catch (e: any) {
      toast(`BPM detect failed: ${String(e?.message || e)}`);
    } finally {
      setBpmDetecting(false);
    }
  };

  const detectKey = async () => {
    if (!taskId) return;
    setKeyDetecting(true);
    try {
      const resp = await fetch(`${BACKEND}/key/${taskId}/detect`, { method: "POST" });
      const j = await resp.json();
      if (!resp.ok) throw new Error(j?.detail || "detect failed");
      const t = j.tonic ? String(j.tonic) : "";
      const m = j.mode === "minor" ? "minor" : "major";
      if (t) setKeyTonic(t);
      setKeyMode(m);
      await saveMetaToLibrary({ key_tonic: t || null, key_mode: m });
      toast(`Key detected (${j.source || "?"}): ${t}${m === "minor" ? "m" : "M"}`);
    } catch (e: any) {
      toast(`Key detect failed: ${String(e?.message || e)}`);
    } finally {
      setKeyDetecting(false);
    }
  };

  // Export 저장: 네이티브 "다른 이름으로 저장" 대화상자 (이름+위치 사용자 지정)
  // File System Access API(Chrome/Edge) → 폴백: 기존 <a download> 방식(Downloads)
  const saveExportBlob = async (url: string, suggestedName: string) => {
    const picker = (globalThis as any).showSaveFilePicker as
      | ((opts: any) => Promise<any>)
      | undefined;
    if (picker) {
      try {
        const resp = await fetch(url);
        if (!resp.ok) throw new Error(`fetch failed: ${resp.status}`);
        const blob = await resp.blob();
        const handle = await picker({
          suggestedName,
          types: [
            {
              description: suggestedName.endsWith(".mp4") ? "MP4 video" : "MP3 audio",
              accept: suggestedName.endsWith(".mp4")
                ? { "video/mp4": [".mp4"] }
                : { "audio/mpeg": [".mp3"] },
            },
          ],
        });
        const w = await handle.createWritable();
        await w.write(blob);
        await w.close();
        return true;
      } catch (e: any) {
        if (e?.name === "AbortError") throw e; // 사용자가 취소 → 상위에서 조용히 마무리
        // 그 외 오류(권한 등)는 폴백으로
      }
    }
    const a = document.createElement("a");
    a.href = url;
    a.download = suggestedName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    return false;
  };

  // 파일명용 곡 제목 (금칙문자 정리, 없으면 taskId)
  const exportBaseName = () =>
    (nowTitle || "").replace(/[\\/:*?"<>|]+/g, "").trim().replace(/\s+/g, " ") ||
    videoId ||
    taskId ||
    "export";

  const exportMp3 = async () => {
    if (!taskId) return;
    try {
      const resp = await fetch(`${BACKEND}/export/${taskId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: mixMode,
          masterVolume,
          // instrumentalMaster removed
          stemVolumes,
          focusVol,
          otherInstVol,
          vocalsVol,
          instrumentsVol,
          semitones, // 화면과 동일한 키로 export (없으면 항상 원본 키로 나감)
        }),
      });
      const j = await resp.json();
      if (!resp.ok) throw new Error(j?.detail || "export failed");

      const url = `${BACKEND}${j.mp3}`;
      const keyTag = semitones !== 0 ? ` (${semitones > 0 ? "+" : ""}${semitones})` : "";
      const fname = `${exportBaseName()}${keyTag}.mp3`;

      // If running inside Electron (mac app), use native Save As dialog.
      // @ts-ignore
      const holy = (globalThis as any).holy;
      if (holy?.saveFile) {
        await holy.saveFile(url, fname);
        toast("Exported MP3");
      } else {
        try {
          const picked = await saveExportBlob(url, fname);
          toast(picked ? "Exported MP3" : "Exported MP3 (check Downloads)");
        } catch (e: any) {
          if (e?.name === "AbortError") {
            toast("Export 취소됨");
            return;
          }
          throw e;
        }
      }
    } catch (e: any) {
      toast(`Export failed: ${String(e?.message || e)}`);
    }
  };

  // ---------- Export Video (영상 + 믹스 오디오 + 코드/가사 자막 번인) ----------
  const [videoExportPct, setVideoExportPct] = useState<number | null>(null); // null = idle

  const exportVideo = async () => {
    if (!taskId || videoExportPct != null) return;
    try {
      const resp = await fetch(`${BACKEND}/export/video/${taskId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: mixMode,
          masterVolume,
          stemVolumes,
          focusVol,
          otherInstVol,
          vocalsVol,
          instrumentsVol,
          semitones,
          key_adj: keyAdj,
        }),
      });
      const j = await resp.json();
      if (!resp.ok) throw new Error(j?.detail || "export failed");

      setVideoExportPct(0);
      for (;;) {
        await new Promise((r) => setTimeout(r, 700));
        if (!videoExportAliveRef.current) return; // 페이지 이탈 — 폴링 중단
        const sr = await fetch(`${BACKEND}/export/video/${taskId}/status`);
        const sj = await sr.json();
        if (!sr.ok) throw new Error(sj?.detail || "status failed");
        if (sj.stage === "error") throw new Error(sj.error || "export failed");
        if (sj.stage === "cancelled") {
          toast("Export video 취소됨");
          return;
        }
        setVideoExportPct(Math.max(1, Number(sj.pct) || 0));
        if (sj.stage === "done") {
          const url = `${BACKEND}${sj.out}`;
          const keyTag = semitones !== 0 ? ` (${semitones > 0 ? "+" : ""}${semitones})` : "";
          const fname = `${exportBaseName()}${keyTag}.mp4`;
          // @ts-ignore
          const holy = (globalThis as any).holy;
          if (holy?.saveFile) {
            await holy.saveFile(url, fname);
          } else {
            try {
              await saveExportBlob(url, fname);
            } catch (e: any) {
              if (e?.name === "AbortError") {
                toast("Export 취소됨 (파일은 백엔드 exports 폴더에 보관됨)");
                return;
              }
              throw e;
            }
          }
          toast("Exported video");
          return;
        }
      }
    } catch (e: any) {
      toast(`Export video failed: ${String(e?.message || e)}`);
    } finally {
      setVideoExportPct(null);
    }
  };

  // 인코딩 중 취소 — ffmpeg 종료 + 부분 파일 삭제
  const cancelVideoExport = async () => {
    if (!taskId || videoExportPct == null) return;
    try {
      await fetch(`${BACKEND}/export/video/${taskId}/cancel`, { method: "POST" });
    } catch {}
  };

  // ---------- Fullscreen mode (영상 영역 전체화면 + 코드/가사 오버레이) ----------
  const [fsMode, setFsMode] = useState(false);

  const enterFs = async () => {
    const el = videoWrapRef.current;
    if (!el) return;
    try {
      if (el.requestFullscreen) {
        await el.requestFullscreen();
      } else if ((el as any).webkitRequestFullscreen) {
        await (el as any).webkitRequestFullscreen();
      }
    } catch {}
    setFsMode(true);
  };

  const exitFs = async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if ((document as any).webkitFullscreenElement && (document as any).webkitExitFullscreen) {
        await (document as any).webkitExitFullscreen();
      }
    } catch {}
    setFsMode(false);
  };

  // Esc/전체화면 해제 감지 (사용자가 Esc로 나가면 상태 동기화)
  useEffect(() => {
    const onChange = () => {
      const active = !!document.fullscreenElement || !!(document as any).webkitFullscreenElement;
      setFsMode(active);
    };
    document.addEventListener("fullscreenchange", onChange);
    document.addEventListener("webkitfullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      document.removeEventListener("webkitfullscreenchange", onChange);
    };
  }, []);

  // ---------- Queue 인디케이터 (메인 화면용 — 백그라운드 폴링, 재생과 독립) ----------
  // 전체 큐 진행률: (완료곡수 + 실행중곡 진행%) / 전체 대상곡수
  const [queueActive, setQueueActive] = useState<{ count: number; label: string; pct: number }>({ count: 0, label: "", pct: 0 });
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const r = await fetch(`${BACKEND}/queue`);
        if (!r.ok || !alive) return;
        const j = await r.json();
        const items = (j.items || []) as Array<{ status: string; name: string | null; video_id: string; progress: number }>;
        const active = items.filter((q) => !["completed", "error"].includes(q.status));
        const running = active.find((q) => q.status !== "queued");
        // 전체 진행률 = (완료된 곡 수 + 현재 곡 진행률) / (전체 활성 곡 수)
        const total = active.length;
        const allItems = items as Array<{ status: string; progress: number }>;
        const doneTotal = allItems.filter((q) => q.status === "completed").length;
        const currentProg = running ? (running.progress || 0) / 100 : 0;
        const denom = total + doneTotal;
        const pct = denom > 0 ? Math.round(((doneTotal + currentProg) / denom) * 100) : 0;
        setQueueActive({
          count: total,
          pct,
          label: running
            ? `${running.name || running.video_id} ${running.status === "separating" ? "분리" : "다운로드"} ${running.progress}%${total > 1 ? ` +${total - 1}` : ""}`
            : total > 0
            ? `대기 ${total}곡`
            : "",
        });
      } catch {}
    };
    tick();
    const iv = setInterval(tick, 3000);
    return () => {
      alive = false;
      clearInterval(iv);
    };
  }, []);

  return (
    <>
    <main className={`relative flex flex-col h-screen bg-black text-white overflow-hidden ${singMode ? "sing-hide" : ""}`}>
      <div className="p-4 border-b border-zinc-800 bg-zinc-950">
        <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
          {/* 좌측: 큐 인디케이터 + Library + Support (Support는 중앙 로고 바로 왼쪽에 붙음) */}
          <div className="flex items-center gap-2 min-w-0 flex-wrap">
            {/* 큐 인디케이터 — 백그라운드 작업 중일 때만 표시, 하단 프로그레스 바가 전체 진행률을 채움 */}
            {queueActive.count > 0 ? (
              <button
                onClick={async () => {
                  await unloadAudio();
                  router.push("/library");
                }}
                className="relative flex items-center gap-2 px-3 py-2 rounded-lg border border-blue-800/60 bg-blue-950/30 text-blue-200 text-xs overflow-hidden"
                title={`전체 진행률 ${queueActive.pct}% — 클릭해서 라이브러리 열기`}
              >
                {/* 배경 프로그레스 채움 */}
                <span
                  className="absolute inset-y-0 left-0 bg-blue-600/25 transition-all duration-700 ease-out"
                  style={{ width: `${queueActive.pct}%` }}
                />
                <span className="relative flex h-2 w-2 shrink-0">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-blue-400 opacity-75"></span>
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-blue-500"></span>
                </span>
                <span className="relative truncate max-w-[220px]">{queueActive.label}</span>
                <span className="relative tabular-nums text-blue-300/80">{queueActive.pct}%</span>
              </button>
            ) : null}

            <button
              onClick={async () => {
                await unloadAudio();
                router.push("/library");
              }}
              className="px-3 py-2 rounded-lg border border-zinc-700 text-sm"
            >
              Library
            </button>

            <button
              onClick={() => {
                setSingMode(true);
              }}
              className="px-3 py-2 rounded-lg border border-amber-700 bg-amber-950/40 text-amber-200 text-sm font-semibold"
              title="노래방 모드 — 전체화면, 심플 컨트롤"
            >
              🎤 Sing Mode
            </button>

            <button
              onClick={() => router.push("/settings")}
              className="px-2.5 py-2 rounded-lg border border-zinc-700 text-sm flex items-center gap-1.5"
              title="설정 — 업데이트 · GPU 가속 · 저장 위치 · 텔레메트리"
            >
              <SettingsIcon className="w-4 h-4" />
              <span className="hidden sm:inline">설정</span>
            </button>

            <div className="ml-auto">
              <SupportButton />
            </div>
          </div>

          {/* 중앙: 브랜드 헤더 — 그리드 중앙 열이라 좌우 버튼과 절대 겹치지 않음 */}
          <div className="shrink-0">
            <BrandHeader />
          </div>

          {/* 우측: 내보내기 버튼들 */}
          <div className="flex items-center gap-2 justify-end min-w-0 flex-wrap">
            <button
              onClick={exportMp3}
              disabled={status !== "completed"}
              className={`px-3 py-2 rounded-lg border text-sm ${status === "completed" ? "border-zinc-700 hover:bg-zinc-900" : "border-zinc-800 text-zinc-600 cursor-not-allowed"}`}
            >
              Export MP3
            </button>
            <button
              onClick={exportVideo}
              disabled={status !== "completed" || !videoUrl || videoExportPct != null}
              className={`px-3 py-2 rounded-lg border text-sm ${status === "completed" && videoUrl && videoExportPct == null ? "border-zinc-700 hover:bg-zinc-900" : "border-zinc-800 text-zinc-600 cursor-not-allowed"}`}
              title="영상 + 믹스 오디오 + 코드/가사 자막 번인 mp4"
            >
              {videoExportPct != null ? `Encoding ${videoExportPct}%` : "Export Video"}
            </button>
            {videoExportPct != null ? (
              <button
                onClick={cancelVideoExport}
                className="px-2.5 py-2 rounded-lg border border-red-900/60 text-red-300 hover:bg-red-950/30 text-sm"
                title="Export Video 취소"
              >
                ✕
              </button>
            ) : null}
          </div>
        </div>
      </div>

      {/* Chords strip — 영상 위 별도 영역 (코드 3줄: 이전/현재/다음, 현재줄은 시간에 맞춰 개별 코드 하이라이트) */}
      {chords && chordsShow ? (
        <div
          className="flex-none relative flex items-center justify-center px-6 bg-black border-b border-zinc-900 overflow-hidden"
          style={{ height: chordsBandH }}
        >
          {/* 표시 코드 키 조절 — 영역 상단 우측 (▼ -1 / 숫자+Capo / ▲ +1, -11..+11) */}
          <div className="absolute top-1.5 right-2 z-10 flex items-stretch gap-1 select-none">
            <button
              onClick={() => setKeyAdj((v) => Math.max(-11, v - 1))}
              disabled={keyAdj <= -11}
              className={`w-7 flex items-center justify-center rounded-md border ${keyAdj > -11 ? "border-zinc-700 text-zinc-300 hover:bg-zinc-900" : "border-zinc-800 text-zinc-600 cursor-not-allowed"}`}
              title="표시 코드 -1 key"
            >
              <ChevronDown size={15} />
            </button>
            <button
              onClick={() => setKeyAdj(0)}
              className="min-w-[56px] px-1.5 py-0.5 rounded-md border border-zinc-800 hover:bg-zinc-900 flex flex-col items-center justify-center leading-none"
              title="클릭하면 표시 키 리셋 (0 / Capo 0)"
            >
              <span className="text-[11px] font-mono text-zinc-200">{keyAdjLabel}</span>
              <span className="text-[9px] text-zinc-500 mt-0.5">Capo {capoValue}</span>
            </button>
            <button
              onClick={() => setKeyAdj((v) => Math.min(11, v + 1))}
              disabled={keyAdj >= 11}
              className={`w-7 flex items-center justify-center rounded-md border ${keyAdj < 11 ? "border-zinc-700 text-zinc-300 hover:bg-zinc-900" : "border-zinc-800 text-zinc-600 cursor-not-allowed"}`}
              title="표시 코드 +1 key"
            >
              <ChevronUp size={15} />
            </button>
          </div>
          {chordActiveIdx >= 0 ? (
            <div className="max-w-[95%] space-y-1 text-center">
              {chordActiveIdx > 0 ? (
                <div className="text-sm sm:text-base text-zinc-500 truncate">
                  {chords.lines[chordActiveIdx - 1].chords.map((c, ci) => (
                    <span key={ci}>{transposeChordText(c.text, semitones + keyAdj)}{"  "}</span>
                  ))}
                </div>
              ) : null}
              <div className="flex flex-wrap justify-center items-baseline gap-x-6 gap-y-0.5 text-xl sm:text-3xl font-bold break-keep">
                {chords.lines[chordActiveIdx].chords.map((c, ci) => (
                  <span
                    key={`${ci}-${c.time}`}
                    className={
                      ci === chordInLineIdx
                        ? "text-white border-b-2 border-emerald-400"
                        : ci < chordInLineIdx
                          ? "text-zinc-200/90"
                          : "text-zinc-500/80"
                    }
                  >
                    {transposeChordText(c.text, semitones + keyAdj)}
                  </span>
                ))}
              </div>
              {chordActiveIdx + 1 < chords.lines.length ? (
                <div className="text-sm sm:text-base text-zinc-500 truncate">
                  {chords.lines[chordActiveIdx + 1].chords.map((c, ci) => (
                    <span key={ci}>{transposeChordText(c.text, semitones + keyAdj)}{"  "}</span>
                  ))}
                </div>
              ) : null}
            </div>
          ) : (
            <div className="text-zinc-700 text-lg">♪</div>
          )}
        </div>
      ) : null}

      {/* Video / status area (높이: 위/아래 핸들 드래그로 조절 가능) */}
      <div
        ref={videoWrapRef}
        className={`relative ${videoH == null ? "flex-1" : ""} ${fsMode ? "bg-black" : ""} ${singMode ? "sing-keep !fixed inset-0 z-[90] bg-black rounded-none" : ""}`}
        style={videoH != null && !singMode ? { height: videoH, flex: "0 0 auto" } : undefined}
      >
        {videoUrl ? (
          <div className="absolute inset-0 bg-black">
            <video
              ref={videoRef}
              src={videoUrl}
              className="absolute inset-0 w-full h-full object-contain bg-black"
              style={{ transform: "translateZ(0)", willChange: "transform" }}
              playsInline
              muted
              onLoadedData={(e) => {
                try { fetch("/client-log", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "video", msg: `loadedData readyState=${e.currentTarget.readyState} t=${e.currentTarget.currentTime}`, url: location.href, ts: new Date().toISOString() }) }).catch(() => {}); } catch {}
              }}
              onCanPlay={(e) => {
                try { fetch("/client-log", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "video", msg: `canPlay readyState=${e.currentTarget.readyState}`, url: location.href, ts: new Date().toISOString() }) }).catch(() => {}); } catch {}
              }}
              onPlaying={(e) => {
                try { fetch("/client-log", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "video", msg: `PLAYING t=${e.currentTarget.currentTime} paused=${e.currentTarget.paused} w=${e.currentTarget.videoWidth}`, url: location.href, ts: new Date().toISOString() }) }).catch(() => {}); } catch {}
              }}
              onError={(e) => {
                try { const el = e.currentTarget; fetch("/client-log", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "video", msg: `ERROR code=${el.error?.code} ${el.error?.message} src=${el.currentSrc}`, url: location.href, ts: new Date().toISOString() }) }).catch(() => {}); } catch {}
              }}
              onStalled={() => {
                try { fetch("/client-log", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "video", msg: "stalled", url: location.href, ts: new Date().toISOString() }) }).catch(() => {}); } catch {}
              }}
              onLoadedMetadata={() => {
                // WebView2: 첫 메타데이터 후 리페인트 강제 — 리사이즈 전까지 영상이 안 그려지는 케이스 (실측)
                setTimeout(() => window.dispatchEvent(new Event("resize")), 60);
                setTimeout(() => window.dispatchEvent(new Event("resize")), 400);
              }}
            />
            {!fsMode ? (
              <div className="absolute top-3 left-3 max-w-[75%] rounded-xl border border-zinc-800 bg-black/60 backdrop-blur px-3 py-2 text-white text-sm sm:text-base font-semibold shadow">
                {nowTitle || videoId}
              </div>
            ) : null}
          </div>
        ) : videoId ? (
          <div className="h-full w-full flex items-center justify-center bg-black">
            <div className="text-center space-y-3 max-w-md px-6">
              {nowThumb ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={nowThumb} alt="thumb" className="mx-auto w-64 rounded-xl border border-zinc-800" />
              ) : null}
              <div className="text-sm text-zinc-200">{nowTitle || "Preparing…"}</div>
              {/* Saved name moved below transport */}
              <div className="text-[12px] text-zinc-500">{status === "completed" ? "Video not available (audio ready)." : "Working…"}</div>
              {status === "processing" ? (
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/40 px-4 py-3">
                  <div className="text-[11px] text-zinc-400">
                    {stage} • {progress}%
                  </div>
                  <div className="h-2 bg-zinc-800/70 rounded-full overflow-hidden mt-2">
                    <div className="h-full bg-blue-500/70" style={{ width: `${Math.max(0, Math.min(100, progress))}%` }} />
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="h-full w-full flex items-center justify-center px-6 overflow-y-auto">
            <div className="max-w-md w-full rounded-2xl border border-zinc-800 bg-zinc-950/70 p-6 text-center space-y-4 shadow-lg my-auto">
              <div className="text-2xl">🎤</div>
              <div className="text-zinc-100 font-semibold">곡을 선택해 연습을 시작하세요</div>
              <p className="text-xs text-zinc-400 leading-relaxed">
                Library에서 곡을 고르면 코드 · 가사 · 스템 분리가 준비된
                <br />
                연습 화면이 자동으로 열립니다.
              </p>
              <button
                onClick={async () => {
                  await unloadAudio();
                  router.push("/library");
                }}
                className="px-4 py-2 rounded-lg border border-zinc-700 hover:bg-zinc-900 text-sm"
              >
                Library 열기
              </button>
              <div className="text-[11px] text-zinc-500 border-t border-zinc-800 pt-3">
                💡 노래 추가는 Library 화면 상단에서 YouTube URL을 붙여넣거나
                <br />
                오디오 파일을 직접 추가할 수 있어요
              </div>
            </div>
          </div>
        )}

        {toastMsg ? (
          <div className="absolute left-1/2 -translate-x-1/2 top-4 rounded-full border border-zinc-800 bg-zinc-950/70 backdrop-blur px-4 py-2 shadow text-xs text-zinc-200">
            {toastMsg}
          </div>
        ) : null}

        {/* Fullscreen 오버레이 — 상단 1/3에 코드(위)+가사(아래) 나란히 표시 */}
        {fsMode ? (
          <div className="absolute inset-x-0 top-0 z-20 pointer-events-none">
            <div className="h-[33vh] flex flex-col items-center justify-center gap-2 bg-gradient-to-b from-black/70 via-black/40 to-transparent px-8 pt-4">
              {/* 코드 (위) — 현재줄 + 다음줄 미리보기 (일반 스트립과 동일 구조) */}
              {chords && chordsShow && chordActiveIdx >= 0 && !singMode ? (
                <div className="text-center space-y-1">
                  {chordActiveIdx > 0 ? (
                    <div className="text-[20px] lg:text-[22px] text-zinc-500 truncate">
                      {chords.lines[chordActiveIdx - 1].chords.map((c, ci) => (
                        <span key={ci}>{transposeChordText(c.text, semitones + keyAdj)}{"  "}</span>
                      ))}
                    </div>
                  ) : null}
                  <div className="flex flex-wrap justify-center items-baseline gap-x-8 text-[38px] lg:text-[50px] font-bold break-keep drop-shadow-lg">
                    {chords.lines[chordActiveIdx].chords.map((c, ci) => (
                      <span
                        key={`${ci}-${c.time}`}
                        className={
                          ci === chordInLineIdx
                            ? "text-white border-b-4 border-emerald-400"
                            : ci < chordInLineIdx
                              ? "text-zinc-300/80"
                              : "text-zinc-500/70"
                        }
                      >
                        {transposeChordText(c.text, semitones + keyAdj)}
                      </span>
                    ))}
                  </div>
                  {chordActiveIdx + 1 < chords.lines.length ? (
                    <div className="text-[22px] lg:text-[26px] text-zinc-400 mt-1 truncate">
                      {chords.lines[chordActiveIdx + 1].chords.map((c, ci) => (
                        <span key={ci}>{transposeChordText(c.text, semitones + keyAdj)}{"  "}</span>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
              {/* 가사 (아래) — 이전/현재/다음 3줄 (일반 스트립과 동일 구조) */}
              {lyrics && lyricsShow && lyricActiveIdx >= 0 && !singMode ? (
                <div className="text-center space-y-1">
                  {lyricActiveIdx > 0 ? (
                    <div className="text-[20px] lg:text-[22px] text-zinc-500 truncate">
                      {lyricLines[lyricActiveIdx - 1].text}
                    </div>
                  ) : null}
                  <div className="text-[26px] lg:text-[32px] font-bold text-white break-keep drop-shadow-lg">
                    {lyricLines[lyricActiveIdx].text}
                  </div>
                  {lyricActiveIdx + 1 < lyricLines.length ? (
                    <div className="text-[20px] lg:text-[22px] text-zinc-400 mt-1 truncate">
                      {lyricLines[lyricActiveIdx + 1].text}
                    </div>
                  ) : null}
                </div>
              ) : (!chords || !chordsShow) && (!lyrics || !lyricsShow) ? (
                <div className="text-zinc-600 text-lg">♪</div>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Fullscreen 토글 버튼 — 영상 영역 우측 하단 */}
        {videoUrl || videoId ? (
          <button
            onClick={() => (fsMode ? exitFs() : enterFs())}
            className="absolute bottom-3 right-3 z-30 p-2 rounded-lg border border-zinc-700 bg-black/60 backdrop-blur text-zinc-300 hover:text-white hover:bg-black/80 transition-colors"
            title={fsMode ? "전체화면 종료 (Esc)" : "전체화면 — 코드·가사 오버레이"}
          >
            {fsMode ? <Minimize size={18} /> : <Maximize size={18} />}
          </button>
        ) : null}

        {/* 위/아래 리사이즈 핸들 — 영상 영역 높이 조절 (더블클릭: 자동 높이 복귀) */}
        <div
          className="absolute top-0 left-0 right-0 h-2 -translate-y-1/2 z-30 cursor-row-resize touch-none group"
          onPointerDown={onVideoResizeDown("top")}
          onPointerMove={onVideoResizeMove}
          onPointerUp={onVideoResizeUp}
          onPointerCancel={onVideoResizeUp}
          onDoubleClick={() => { setVideoH(null); persistVideoH(null); }}
        >
          <div className={`h-0.5 w-full transition-colors ${videoResizing ? "bg-blue-500" : "bg-transparent group-hover:bg-blue-500/60"}`} />
        </div>
        <div
          className="absolute bottom-0 left-0 right-0 h-2 translate-y-1/2 z-30 cursor-row-resize touch-none group"
          onPointerDown={onVideoResizeDown("bottom")}
          onPointerMove={onVideoResizeMove}
          onPointerUp={onVideoResizeUp}
          onPointerCancel={onVideoResizeUp}
          onDoubleClick={() => { setVideoH(null); persistVideoH(null); }}
        >
          <div className={`h-0.5 w-full transition-colors ${videoResizing ? "bg-blue-500" : "bg-transparent group-hover:bg-blue-500/60"}`} />
        </div>
      </div>

      {/* Lyrics strip — 영상과 겹치지 않는 별도 영역 (가사 3줄 분량, 타이트) */}
      {lyrics && lyricsShow ? (
        <div
          className="flex-none flex items-center justify-center px-6 bg-black border-t border-zinc-900 overflow-hidden"
          style={{ height: lyricsBandH }}
        >
          {lyricActiveIdx >= 0 ? (
            <div className="max-w-[85%] space-y-1 text-center">
              {lyricActiveIdx > 0 ? (
                <div className="text-sm sm:text-base text-zinc-500 truncate">{lyricLines[lyricActiveIdx - 1].text}</div>
              ) : null}
              <div className="text-xl sm:text-3xl font-bold text-white break-keep">
                {lyricLines[lyricActiveIdx].text}
              </div>
              {lyricActiveIdx + 1 < lyricLines.length ? (
                <div className="text-sm sm:text-base text-zinc-400 truncate">{lyricLines[lyricActiveIdx + 1].text}</div>
              ) : null}
            </div>
          ) : (
            <div className="text-zinc-700 text-lg">♪</div>
          )}
        </div>
      ) : null}

      {/* Controls — 영상을 크게 키우면 남는 공간이 줄어드므로 내부 스크롤 허용 */}
      <div className="p-6 bg-zinc-900/80 border-t border-zinc-800 min-h-0 overflow-y-auto overscroll-contain">
        <div className="max-w-3xl mx-auto space-y-4">
          <div className="flex items-center justify-center gap-4">
            <button
              onClick={() => jumpSeconds(-5)}
              disabled={!audioReady}
              className={`px-3 py-2 rounded-lg font-bold border ${audioReady ? "border-zinc-700 hover:bg-zinc-800" : "border-zinc-800 text-zinc-600 cursor-not-allowed"}`}
            >
              −5s
            </button>

            <button
              onClick={togglePlay}
              disabled={!canPlay}
              className={`relative overflow-hidden px-4 py-2 rounded-lg font-bold flex items-center gap-2 border ${canPlay ? "border-zinc-700 hover:bg-zinc-800" : "border-zinc-800 text-zinc-600 cursor-not-allowed"}`}
            >
              {isPlaying ? <Pause size={18} /> : <Play size={18} />}
              <span className="relative z-10">
                {isPlaying ? "Pause" : audioReady ? "Play" : audioLoadPercent != null ? `Loading ${audioLoadPercent}%` : "Loading"}
              </span>
              {!audioReady && audioLoadPercent != null ? (
                <span
                  className="absolute inset-y-0 left-0 bg-blue-600/25"
                  style={{ width: `${Math.max(0, Math.min(100, audioLoadPercent))}%` }}
                />
              ) : null}
              {!audioReady && audioLoadPercent == null ? <span className="absolute inset-0 bg-blue-600/10 animate-pulse" /> : null}
            </button>

            <button
              onClick={() => jumpSeconds(5)}
              disabled={!audioReady}
              className={`px-3 py-2 rounded-lg font-bold border ${audioReady ? "border-zinc-700 hover:bg-zinc-800" : "border-zinc-800 text-zinc-600 cursor-not-allowed"}`}
            >
              +5s
            </button>
          </div>

          {/* Timeline (seek) */}
          <div className="flex items-center gap-3">
            <div className="text-xs font-mono text-zinc-400 w-12 text-right">{fmtTime(isScrubbing ? scrubPos : uiPos)}</div>
            <input
              type="range"
              min={0}
              max={Math.max(0, audioDuration || 0)}
              step={0.01}
              value={Math.max(0, Math.min(audioDuration || 0, isScrubbing ? scrubPos : uiPos))}
              onChange={(e) => {
                const v = Number(e.target.value);
                setIsScrubbing(true);
                setScrubPos(v);
              }}
              onPointerDown={(e) => {
                // 포인터 캡처: 바 밖에서 놓아도 pointerup이 이 인풋으로 전달됨 — 놓는 위치가 바를 벗어나도 시크 보장
                try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
              }}
              onPointerUp={(e) => {
                setIsScrubbing(false);
                // state 클로저(scrubPos) 대신 DOM 값 직접 읽기 — 빠른 드래그에서 마지막 change 커밋 전에 놓아도 최신 값으로 시크
                void seekTo(Number(e.currentTarget.value));
              }}
              onPointerCancel={() => {
                // 드래그 취소(포인터 무효화): 시크하지 않고 현재 재생 위치로 복귀
                setIsScrubbing(false);
                setScrubPos(uiPos);
              }}
              onBlur={() => {
                // 안전망: 포커스 이탈로 스크럽이 멈춰있는 상태 방지
                setIsScrubbing(false);
              }}
              onKeyUp={(e) => {
                // 키보드 조작(화살표 등)도 즉시 시크 — mouseup 없이 isScrubbing 고정되는 것 방지
                if (["ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"].includes(e.key)) {
                  setIsScrubbing(false);
                  void seekTo(Number(e.currentTarget.value));
                }
              }}
              disabled={!audioReady}
              className={`flex-1 ${audioReady ? "" : "opacity-50"}`}
            />
            <div className="text-xs font-mono text-zinc-400 w-12">{fmtTime(audioDuration || 0)}</div>
          </div>

          <div className="flex items-center justify-center gap-3 flex-wrap">
            {/* Lyrics button + stamp + offset */}
            <div className="flex items-center gap-2">
              <button
                onClick={() => (lyrics ? setLyricsShow((v) => !v) : openLyricsMenu())}
                disabled={status !== "completed"}
                title={lyrics ? "가사 표시 on/off" : "가사 가져오기"}
                className={`px-3 py-2 rounded-lg border text-sm ${status === "completed" ? "border-zinc-700 hover:bg-zinc-900" : "border-zinc-800 text-zinc-600 cursor-not-allowed"} ${lyrics && lyricsShow ? "border-blue-700 text-blue-200" : ""}`}
              >
                {lyrics ? (lyricsShow ? "가사 숨기기" : "가사 보기") : "가사 가져오기"}
              </button>
              {lyrics ? (
                <>
                  <button
                    onClick={async () => {
                      // 최신 lrc를 서버에서 다시 읽어 편집기에 반영 (빈 스탬프 등 최신 상태)
                      try {
                        const r = await fetch(`${BACKEND}/lyrics/${videoId}`);
                        if (r.ok) {
                          const j = await r.json();
                          setLyricsEditText(j.lrc || "");
                        } else {
                          setLyricsEditText(lyrics.lrc || "");
                        }
                      } catch {
                        setLyricsEditText(lyrics.lrc || "");
                      }
                      setLyricsOpen(true);
                      setLyricsMode("edit");
                    }}
                    className="px-2 py-2 rounded-lg border border-zinc-700 text-sm hover:bg-zinc-900"
                    title="LRC 편집"
                  >
                    편집
                  </button>
                  <div className="flex items-center gap-1" title="가사 오프셋 (초)">
                    <button
                      onClick={() => lyricsSaveOffset(lyrics.offsetMs - 250)}
                      className="px-2 py-1 rounded-md border border-zinc-700 text-xs hover:bg-zinc-900"
                    >
                      −0.25s
                    </button>
                    <div className="text-[11px] font-mono text-zinc-400 w-14 text-center">
                      {(lyrics.offsetMs / 1000).toFixed(2)}s
                    </div>
                    <button
                      onClick={() => lyricsSaveOffset(lyrics.offsetMs + 250)}
                      className="px-2 py-1 rounded-md border border-zinc-700 text-xs hover:bg-zinc-900"
                    >
                      +0.25s
                    </button>
                  </div>
                </>
              ) : null}
            </div>

            {/* Chords button + edit */}
            <div className="flex items-center gap-2">
              <button
                onClick={() => (chords ? setChordsShow((v) => !v) : openChordsEditor("create"))}
                disabled={status !== "completed"}
                title={chords ? "코드 표시 on/off" : "코드 만들기"}
                className={`px-3 py-2 rounded-lg border text-sm ${status === "completed" ? "border-zinc-700 hover:bg-zinc-900" : "border-zinc-800 text-zinc-600 cursor-not-allowed"} ${chords && chordsShow ? "border-emerald-700 text-emerald-200" : ""}`}
              >
                {chords ? (chordsShow ? "코드 숨기기" : "코드 보기") : "코드 만들기"}
              </button>
              {chords ? (
                <button
                  onClick={() => openChordsEditor("edit")}
                  className="px-2 py-2 rounded-lg border border-zinc-700 text-sm hover:bg-zinc-900"
                  title="코드 편집"
                >
                  편집
                </button>
              ) : null}
            </div>

            <div className="w-px h-6 bg-zinc-800" />

            <div className="flex items-center gap-2">
              <div className="text-xs text-zinc-400">BPM</div>
              <input
                value={bpm}
                onChange={(e) => setBpm(e.target.value.replace(/[^0-9.]/g, ""))}
                onBlur={() => saveMetaToLibrary({ bpm: bpm ? Number(bpm) : null })}
                placeholder=""
                className="w-20 bg-zinc-900 border border-zinc-700 rounded-lg px-2 py-2 text-sm"
              />
              <button
                onClick={detectBpm}
                disabled={status !== "completed" || bpmDetecting}
                className={`relative overflow-hidden px-3 py-2 rounded-lg border text-sm ${status === "completed" && !bpmDetecting ? "border-zinc-700 hover:bg-zinc-900" : "border-zinc-800 text-zinc-600 cursor-not-allowed"}`}
              >
                <span className="relative z-10">{bpmDetecting ? "Detecting…" : "Detect"}</span>
                {bpmDetecting ? <span className="absolute inset-0 bg-blue-600/10 animate-pulse" /> : null}
              </button>
            </div>

            <div className="flex items-center gap-2">
              <div className="text-xs text-zinc-400">Key</div>
              <select
                value={displayedKeyTonicPending}
                onChange={(e) => {
                  const disp = e.target.value;
                  const base = shiftTonic(disp, -semitonesPending);
                  setKeyTonic(base);
                  saveMetaToLibrary({ key_tonic: base, key_mode: keyMode });
                }}
                className="bg-zinc-900 border border-zinc-700 rounded-lg px-2 py-2 text-sm"
              >
                {NOTE_OPTIONS.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
              <button
                onClick={() => {
                  setKeyMode("major");
                  saveMetaToLibrary({ key_tonic: keyTonic, key_mode: "major" });
                }}
                className={`px-2 py-2 rounded-lg border text-sm ${keyMode === "major" ? "border-blue-700 text-blue-200" : "border-zinc-700 text-zinc-300"}`}
                title="Major"
              >
                M
              </button>
              <button
                onClick={() => {
                  setKeyMode("minor");
                  saveMetaToLibrary({ key_tonic: keyTonic, key_mode: "minor" });
                }}
                className={`px-2 py-2 rounded-lg border text-sm ${keyMode === "minor" ? "border-blue-700 text-blue-200" : "border-zinc-700 text-zinc-300"}`}
                title="Minor"
              >
                m
              </button>
              <button
                onClick={detectKey}
                disabled={status !== "completed" || keyDetecting}
                className={`relative overflow-hidden px-3 py-2 rounded-lg border text-sm ${status === "completed" && !keyDetecting ? "border-zinc-700 hover:bg-zinc-900" : "border-zinc-800 text-zinc-600 cursor-not-allowed"}`}
              >
                <span className="relative z-10">{keyDetecting ? "Detecting…" : "Detect"}</span>
                {keyDetecting ? <span className="absolute inset-0 bg-blue-600/10 animate-pulse" /> : null}
              </button>

              <div className="w-px h-6 bg-zinc-800 mx-1" />

              <button
                onClick={() => setSemitonesPending((v) => Math.max(-6, v - 1))}
                disabled={semitonesPending <= -6 || transposing}
                className={`px-2 py-2 rounded-lg border text-sm ${semitonesPending > -6 && !transposing ? "border-zinc-700 hover:bg-zinc-900" : "border-zinc-800 text-zinc-600 cursor-not-allowed"}`}
                title="Transpose down"
              >
                −
              </button>
              <div className="text-xs font-mono text-zinc-300 w-12 text-center">
                {semitonesPending >= 0 ? `+${semitonesPending}` : String(semitonesPending)}
              </div>
              <button
                onClick={() => setSemitonesPending((v) => Math.min(6, v + 1))}
                disabled={semitonesPending >= 6 || transposing}
                className={`px-2 py-2 rounded-lg border text-sm ${semitonesPending < 6 && !transposing ? "border-zinc-700 hover:bg-zinc-900" : "border-zinc-800 text-zinc-600 cursor-not-allowed"}`}
                title="Transpose up"
              >
                +
              </button>
              <button
                onClick={() => setSemitonesPending(0)}
                disabled={semitonesPending === 0 || transposing}
                className={`px-2 py-2 rounded-lg border text-[11px] ${semitonesPending !== 0 && !transposing ? "border-zinc-700 hover:bg-zinc-900 text-zinc-200" : "border-zinc-800 text-zinc-600 cursor-not-allowed"}`}
                title="Reset transpose (pending)"
              >
                0
              </button>
              <button
                onClick={() => applyTranspose(semitonesPending)}
                disabled={transposing || semitonesPending === semitones || status !== "completed"}
                className={`relative overflow-hidden px-3 py-2 rounded-lg border text-sm ${!transposing && semitonesPending !== semitones && status === "completed" ? "border-blue-700 text-blue-200 hover:bg-blue-950/30" : "border-zinc-800 text-zinc-600 cursor-not-allowed"}`}
                title="Apply transpose"
              >
                {transposing ? (
                  <span className="relative z-10">Transposing {transposePct}%</span>
                ) : (
                  <span className="relative z-10">Apply</span>
                )}
                {transposing ? (
                  <span
                    className="absolute inset-y-0 left-0 bg-blue-600/30"
                    style={{ width: `${Math.max(0, Math.min(100, transposePct))}%` }}
                  />
                ) : null}
              </button>
            </div>
          </div>

          {/* Saved name removed (title is shown as overlay on video) */}

          <div className="flex items-center gap-4">
            <div className="text-xs text-zinc-400 w-32">Master</div>
            <input type="range" min={0} max={100} value={masterVolume} onChange={(e) => setMasterVolume(Number(e.target.value))} className="flex-1" />
            <div className="text-xs font-mono text-zinc-300 w-12 text-right">{masterVolume}%</div>
          </div>

          {/* Instrumental slider removed */}

          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="text-[11px] text-zinc-500 hidden sm:block truncate min-w-0">
              Stems: {stemOrder.length ? stemOrder.join(", ") : "(none yet)"}
            </div>
            {/* 모드 선택 — 악기별 직접 선택 (클릭 즉시 해당 모드로 전환) */}
            <div className="flex flex-wrap gap-1.5 justify-end ml-auto">
              {([
                { label: "Vocal", icon: "🎤", mode: { kind: "vocal" } },
                { label: "Drum", icon: "🥁", mode: { kind: "instrument", instrument: "drums" } },
                { label: "Bass", icon: "🎸", mode: { kind: "instrument", instrument: "bass" } },
                { label: "Guitar", icon: "🎸", mode: { kind: "instrument", instrument: "guitar" } },
                { label: "Piano", icon: "🎹", mode: { kind: "instrument", instrument: "piano" } },
                { label: "Master", icon: "🎛️", mode: { kind: "master" } },
              ] as { label: string; icon: string; mode: MixMode }[]).map(({ label, icon, mode }) => {
                const active =
                  mode.kind === "instrument"
                    ? mixMode.kind === "instrument" && mixMode.instrument === mode.instrument
                    : mixMode.kind === mode.kind;
                return (
                  <button
                    key={label}
                    onClick={() => setMixMode(mode)}
                    className={`text-[11px] px-2 py-1 rounded-md border ${active ? "border-blue-700 text-blue-200 bg-blue-950/30" : "border-zinc-800 text-zinc-300 hover:bg-zinc-900"}`}
                    title={`${label} 모드로 전환`}
                  >
                    {icon} {label}
                  </button>
                );
              })}
            </div>
          </div>

          {mixMode.kind === "vocal" ? (
            <>
              <div className="flex flex-nowrap gap-3 overflow-x-auto pb-2">
                <div className="rounded-2xl border border-zinc-800 bg-zinc-950/40 p-2 flex flex-col items-center gap-2 min-w-[120px]">
                  <div className="text-xs text-zinc-300">{stemIcon("vocals")} Vocals</div>
                  <VerticalFader value={vocalsVol} disabled={!audioReady} height={180} onChange={(v) => setVocalsVol(v)} />
                </div>
                <div className="rounded-2xl border border-zinc-800 bg-zinc-950/40 p-2 flex flex-col items-center gap-2 min-w-[120px]">
                  <div className="text-xs text-zinc-300">{stemIcon("instruments")} Instruments</div>
                  <VerticalFader value={instrumentsVol} disabled={!audioReady} height={180} onChange={(v) => setInstrumentsVol(v)} />
                </div>
              </div>
            </>
          ) : null}

          {mixMode.kind === "instrument" ? (
            <>
              <div className="flex flex-nowrap gap-3 overflow-x-auto pb-2">
                <div className="rounded-2xl border border-zinc-800 bg-zinc-950/40 p-2 flex flex-col items-center gap-2 min-w-[120px]">
                  <div className="text-xs text-zinc-300">{stemIcon(mixMode.instrument)} My {mixMode.instrument}</div>
                  <VerticalFader value={focusVol} disabled={!audioReady} height={180} onChange={(v) => setFocusVol(v)} />
                </div>
                <div className="rounded-2xl border border-zinc-800 bg-zinc-950/40 p-2 flex flex-col items-center gap-2 min-w-[120px]">
                  <div className="text-xs text-zinc-300">{stemIcon("other")} Other</div>
                  <VerticalFader value={otherInstVol} disabled={!audioReady} height={180} onChange={(v) => setOtherInstVol(v)} />
                </div>
                <div className="rounded-2xl border border-zinc-800 bg-zinc-950/40 p-2 flex flex-col items-center gap-2 min-w-[120px]">
                  <div className="text-xs text-zinc-300">{stemIcon("vocals")} Vocals</div>
                  <VerticalFader value={vocalsVol} disabled={!audioReady} height={180} onChange={(v) => setVocalsVol(v)} />
                </div>
              </div>
            </>
          ) : null}

          {mixMode.kind === "master" ? (
            <>
              <div className="flex flex-nowrap gap-3 overflow-x-auto pb-2">
                {stemOrder.map((stem) => {
                  const st = stemLoad[stem] || { status: "idle" as const };
                  let sub = "";
                  if (st.status === "loading") {
                    const pct = st.total ? Math.round((st.loaded / Math.max(1, st.total)) * 100) : null;
                    sub = pct != null ? `loading ${pct}%` : `loading ${Math.round(st.loaded / 1024)}KB`;
                  } else if (st.status === "decoding") {
                    sub = "decoding…";
                  } else if (st.status === "ready") {
                    sub = "ready";
                  } else if (st.status === "error") {
                    sub = `error: ${st.error}`;
                  }

                  return (
                    <div key={stem} className="rounded-2xl border border-zinc-800 bg-zinc-950/40 p-2 flex flex-col items-center gap-2 min-w-[120px]">
                      <div className="text-xs text-zinc-300 capitalize">{stemIcon(stem)} {stem}</div>
                      <VerticalFader
                        value={Number(stemVolumes[stem] ?? 100)}
                        disabled={!audioReady}
                        height={180}
                        onChange={(v) => setStemVolumes((prev) => ({ ...prev, [stem]: v }))}
                      />
                      {sub ? <div className="text-[11px] text-zinc-600 text-center">{sub}</div> : <div className="text-[11px] text-zinc-800">&nbsp;</div>}
                    </div>
                  );
                })}
              </div>
            </>
          ) : null}

        </div>
      </div>

      {/* Jobs modal removed */}

      {/* Lyrics modal: menu / lrclib / paste / edit */}
      {lyricsOpen ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) setLyricsOpen(false); }}>
          <div
            className="w-full max-w-lg rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-4 max-h-[85vh] overflow-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div className="text-lg font-bold text-zinc-100">가사 {lyricsMode === "edit" ? "편집" : "가져오기"}</div>
              <button onClick={() => setLyricsOpen(false)} className="text-zinc-500 hover:text-zinc-200 text-sm px-2">✕</button>
            </div>

            {lyricsMode === "menu" ? (
              <div className="grid grid-cols-1 gap-3">
                <button
                  onClick={() => setLyricsMode("lrclib")}
                  className="rounded-xl border border-zinc-700 bg-zinc-900/60 px-4 py-5 text-left hover:bg-zinc-900"
                >
                  <div className="text-base font-semibold text-zinc-100">1. LRCLIB에서 가져오기</div>
                  <div className="text-xs text-zinc-500 mt-1">lrclib.net — 싱크된 가사 DB에서 자동 검색</div>
                </button>
                <button
                  onClick={() => setLyricsMode("paste")}
                  className="rounded-xl border border-zinc-700 bg-zinc-900/60 px-4 py-5 text-left hover:bg-zinc-900"
                >
                  <div className="text-base font-semibold text-zinc-100">2. 가사 직접 업로드 (LRC)</div>
                  <div className="text-xs text-zinc-500 mt-1">LRCLIB 등에서 복사한 LRC 텍스트를 붙여넣기</div>
                </button>
                <button
                  onClick={lyricsCreateNew}
                  className="rounded-xl border border-zinc-700 bg-zinc-900/60 px-4 py-5 text-left hover:bg-zinc-900"
                >
                  <div className="text-base font-semibold text-zinc-100">3. 가사 생성</div>
                  <div className="text-xs text-zinc-500 mt-1">빈 상태에서 직접 만들기 — 트랜스포트로 재생하며 스탬프 찍기</div>
                </button>
              </div>
            ) : null}

            {lyricsMode === "lrclib" ? (
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-2">
                  <input
                    className="bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2 text-sm"
                    placeholder="곡 제목"
                    value={lyricsSearchTitle}
                    onChange={(e) => setLyricsSearchTitle(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && lrclibSearch()}
                  />
                  <input
                    className="bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2 text-sm"
                    placeholder="아티스트"
                    value={lyricsSearchArtist}
                    onChange={(e) => setLyricsSearchArtist(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && lrclibSearch()}
                  />
                </div>
                <button
                  onClick={lrclibSearch}
                  disabled={lyricsSearchBusy}
                  className="w-full px-3 py-2 rounded-lg border border-blue-700 text-blue-200 text-sm hover:bg-blue-950/30 disabled:opacity-50"
                >
                  {lyricsSearchBusy ? "검색 중…" : "LRCLIB 검색"}
                </button>

                {lyricsCandidates.length ? (
                  <div className="space-y-2 max-h-[300px] overflow-auto pr-1">
                    {lyricsCandidates.map((c) => (
                      <button
                        key={c.id}
                        onClick={() => lrclibPick(c)}
                        disabled={!c.synced || lyricsSearchBusy}
                        className={`w-full text-left rounded-lg border p-3 ${c.synced ? "border-zinc-700 hover:bg-zinc-900" : "border-zinc-900 opacity-50 cursor-not-allowed"}`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="text-sm text-zinc-200 truncate">{c.artist} — {c.title}</div>
                          <div className="text-[11px] text-zinc-500 shrink-0">
                            {c.duration ? `${Math.floor(c.duration / 60)}:${String(Math.round(c.duration % 60)).padStart(2, "0")}` : "?"} {c.synced ? "✓싱크" : "싱크없음"}
                          </div>
                        </div>
                        <div className="text-[11px] text-zinc-500 truncate mt-0.5">{c.preview}</div>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="text-xs text-zinc-500">
                    곡 제목이 자동으로 채워집니다. 틀리면 수정 후 검색하세요. (유튜브 제목과 음원 제목이 다를 수 있음)
                  </div>
                )}
              </div>
            ) : null}

            {lyricsMode === "paste" ? (
              <div className="space-y-3">
                <div className="text-xs text-zinc-500">
                  LRC 형식 예: <code className="text-zinc-400">[00:12.50] 가사 한 줄</code> — lrclib.net에서 곡을 찾아 {"{...}"} 버튼으로 복사한 뒤 붙여넣으세요.
                </div>
                <textarea
                  className="w-full h-64 bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2 text-sm font-mono"
                  placeholder={"[ti:곡제목]\n[ar:아티스트]\n[00:12.50] 첫 번째 가사 줄\n[00:16.02] 두 번째 줄"}
                  value={lyricsPasteText}
                  onChange={(e) => setLyricsPasteText(e.target.value)}
                />
                <button
                  onClick={lyricsSavePaste}
                  className="w-full px-3 py-2 rounded-lg border border-blue-700 text-blue-200 text-sm hover:bg-blue-950/30"
                >
                  저장
                </button>
              </div>
            ) : null}

            {lyricsMode === "edit" ? (
              <div className="space-y-3">
                <div className="text-xs text-zinc-500">LRC 원문을 직접 수정합니다. 타임스탬프와 가사를 모두 고칠 수 있어요.</div>
                <textarea
                  id="lyrics-edit-area"
                  className="w-full h-72 bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2 text-sm font-mono"
                  value={lyricsEditText}
                  onChange={(e) => setLyricsEditText(e.target.value)}
                  onClick={handleEditClick}
                />
                {/* Transport: 재생 컨트롤 + 커서 위치 스탬프 */}
                <div className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/60 px-2 py-1.5">
                  <button
                    onClick={togglePlay}
                    className="px-2.5 py-1 rounded-md border border-zinc-700 text-xs hover:bg-zinc-800"
                    title={isPlaying ? "일시정지" : "재생"}
                  >
                    {isPlaying ? "⏸" : "▶"}
                  </button>
                  <button
                    onClick={() => jumpSeconds(-5)}
                    className="px-2 py-1 rounded-md border border-zinc-700 text-xs hover:bg-zinc-800"
                    title="5초 뒤로"
                  >
                    −5s
                  </button>
                  <button
                    onClick={() => jumpSeconds(-1)}
                    className="px-2 py-1 rounded-md border border-zinc-700 text-xs hover:bg-zinc-800"
                    title="1초 뒤로"
                  >
                    −1s
                  </button>
                  <button
                    onClick={() => jumpSeconds(1)}
                    className="px-2 py-1 rounded-md border border-zinc-700 text-xs hover:bg-zinc-800"
                    title="1초 앞으로"
                  >
                    +1s
                  </button>
                  <button
                    onClick={() => jumpSeconds(5)}
                    className="px-2 py-1 rounded-md border border-zinc-700 text-xs hover:bg-zinc-800"
                    title="5초 앞으로"
                  >
                    +5s
                  </button>
                  <div className="text-[11px] font-mono text-zinc-400 w-12 text-center">
                    {fmtTime(currentPositionLive())}
                  </div>
                  <div className="flex-1" />
                  <button
                    onClick={stampAtCursor}
                    className="px-2 py-1 rounded-md border border-blue-700 text-blue-200 text-xs hover:bg-blue-950/30"
                    title="텍스트 커서 위치에 현재 재생 시간의 타임스탬프 삽입"
                  >
                    ⏱ 스탬프
                  </button>
                </div>
                <div className="flex gap-2">
                  <button
                    onClick={lyricsSaveEdit}
                    className="flex-1 px-3 py-2 rounded-lg border border-blue-700 text-blue-200 text-sm hover:bg-blue-950/30"
                  >
                    저장
                  </button>
                  <button
                    onClick={async () => {
                      if (!confirm("저장된 가사를 삭제할까요?")) return;
                      try {
                        const r = await fetch(`${BACKEND}/lyrics/${videoId}`, { method: "DELETE" });
                        if (!r.ok) { toast("삭제 실패 — 서버 확인"); return; }
                        setLyrics(null);
                        setLyricsOpen(false);
                        toast("가사 삭제됨");
                      } catch {
                        toast("삭제 실패 — 서버 확인");
                      }
                    }}
                    className="px-3 py-2 rounded-lg border border-red-900/60 text-red-300 text-sm"
                  >
                    삭제
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {chordsOpen ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) { setChordsOpen(false); setChordsText(editRawRef.current); } }}>
          <div
            className="w-full max-w-2xl rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-4 max-h-[85vh] overflow-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="text-lg font-bold text-zinc-100">{chordsMode === "edit" ? "코드 편집" : "코드 만들기"}</div>
                <span
                  className={`text-xs px-2 py-0.5 rounded-full border ${editTransBaseRef.current === 0 ? "text-zinc-400 border-zinc-700 bg-zinc-800/60" : "text-blue-300 border-blue-700/60 bg-blue-900/30"}`}
                  title="편집창 표시 키 — 저장 시 원래 키로 자동 역변환됩니다"
                >
                  {editTransBaseRef.current === 0 ? "원래 키" : `${editTransBaseRef.current > 0 ? "+" : ""}${editTransBaseRef.current} semitone`}
                </span>
              </div>
              <button onClick={() => { setChordsOpen(false); setChordsText(editRawRef.current); }} className="text-zinc-500 hover:text-zinc-200 text-sm px-2">✕</button>
            </div>

            <div className="text-xs text-zinc-500">
              형식: <code className="text-zinc-400">[00:11.82] Am[00:12.44] Bm[00:13.82] C7</code> — 같은 줄에 코드 여러 개 나열 (표시될 때 한 줄로 묶임). 줄바꿈 = 표시 줄 구분.
            </div>
            <textarea
              id="chords-edit-area"
              className="w-full h-80 bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2 text-sm font-mono"
              placeholder={"[00:07.82] Am[00:08.44] Bm[00:09.82] C7\n[00:14.82] F[00:15.44] G[00:16.82] Am"}
              value={chordsText}
              onChange={(e) => setChordsText(e.target.value)}
              onClick={handleChordsEditClick}
            />
            {/* Transport: 재생 컨트롤 + 커서 위치 코드 스탬프 */}
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/60 px-2 py-1.5">
              <button
                onClick={togglePlay}
                className="px-2.5 py-1 rounded-md border border-zinc-700 text-xs hover:bg-zinc-800"
                title={isPlaying ? "일시정지" : "재생"}
              >
                {isPlaying ? "⏸" : "▶"}
              </button>
              <button onClick={() => jumpSeconds(-5)} className="px-2 py-1 rounded-md border border-zinc-700 text-xs hover:bg-zinc-800" title="5초 뒤로">−5s</button>
              <button onClick={() => jumpSeconds(-1)} className="px-2 py-1 rounded-md border border-zinc-700 text-xs hover:bg-zinc-800" title="1초 뒤로">−1s</button>
              <button onClick={() => jumpSeconds(1)} className="px-2 py-1 rounded-md border border-zinc-700 text-xs hover:bg-zinc-800" title="1초 앞으로">+1s</button>
              <button onClick={() => jumpSeconds(5)} className="px-2 py-1 rounded-md border border-zinc-700 text-xs hover:bg-zinc-800" title="5초 앞으로">+5s</button>
              <div className="text-[11px] font-mono text-zinc-400 w-12 text-center">
                {fmtTime(currentPositionLive())}
              </div>
              <div className="flex-1" />
              <button
                onClick={newlineInChordsEditor}
                className="px-2 py-1 rounded-md border border-zinc-700 text-zinc-200 text-xs hover:bg-zinc-800"
                title="커서 위치에서 줄바꿈 (엔터와 동일)"
              >
                ↵ 줄바꿈
              </button>
              <button
                onClick={() => stampChordAtCursor()}
                className="px-2 py-1 rounded-md border border-emerald-700 text-emerald-200 text-xs hover:bg-emerald-950/30"
                title="텍스트 커서 위치에 현재 재생 시간의 타임스탬프 삽입 (빈 스탬프 연타 가능 — 나중에 코드 채우기)"
              >
                ⏱ 스탬프
              </button>
              <button
                onClick={btcFillStamps}
                disabled={btcStampFillBusy}
                className="px-2 py-1 rounded-md border border-indigo-700 text-indigo-200 text-xs hover:bg-indigo-950/30 disabled:opacity-50"
                title="편집창의 빈 스탬프([mm:ss])에 BTC 전곡 분석 데이터에서 그 시각의 코드를 찾아 붙임 — 이미 코드가 붙은 스탬프는 건드리지 않고, 매칭 실패한 스탬프는 - 표시. 매칭 시점 오프셋은 설정에서 조절 가능. 워크플로: ⏱으로 타이밍 먼저 찍기 → 이 버튼으로 코드 채우기"
              >
                {btcStampFillBusy ? "채우는 중…" : "✦ 스탬프 채우기"}
              </button>
              <button
                onClick={clearStampsInSelection}
                className="px-2 py-1 rounded-md border border-amber-700 text-amber-200 text-xs hover:bg-amber-950/30"
                title="드래그(선택)한 영역이 걸친 줄의 코드 정보를 지우고 빈 스탬프만 남김 — 타이밍은 보존되며 ✦ 스탬프 채우기로 다시 채울 수 있음"
              >
                스탬프 비우기
              </button>
              <button
                onClick={copyChordsFromSelection}
                className="px-2 py-1 rounded-md border border-sky-700 text-sky-200 text-xs hover:bg-sky-950/30"
                title="드래그(선택)한 영역의 코드값만 복사 — 타임스탬프는 복사되지 않음. 붙여넣을 때 선택 영역의 스탬프 순서대로 코드가 덮어써짐"
              >
                📋 코드 복사
              </button>
              <button
                onClick={pasteChordsIntoSelection}
                className="px-2 py-1 rounded-md border border-sky-700 text-sky-200 text-xs hover:bg-sky-950/30"
                title="드래그(선택)한 영역의 코드를 복사해둔 코드로 순서대로 교체 — 타임스탬프(타이밍)는 그대로 유지. 개수가 다르면 확인 후 앞에서부터 채우고 나머지는 기존 유지"
              >
                📥 코드 붙여넣기
              </button>
              <button
                onClick={undoChordsEdit}
                disabled={chordsUndoDepth === 0}
                className="px-2 py-1 rounded-md border border-zinc-700 text-zinc-300 text-xs hover:bg-zinc-800 disabled:opacity-40"
                title="편집창에서 버튼으로 수행한 변경(붙여넣기/스탬프/채우기/비우기 등)을 한 단계씩 되돌림 — 수동 타이핑 되돌리기는 Ctrl+Z"
              >
                ↺ 되돌리기
              </button>
            </div>
            {chordClip.length ? (
              <div
                className="text-[11px] text-zinc-400 font-mono truncate"
                title="복사해둔 코드 — 붙여넣을 영역을 드래그하고 코드 붙여넣기를 누르면 이 순서대로 덮어써짐"
              >
                📋 {chordClip.length}개: {chordClip.slice(0, 12).join(" ")}{chordClip.length > 12 ? " …" : ""}
              </div>
            ) : null}
            <div className="flex gap-2">
              <button
                onClick={chordsSave}
                disabled={chordsSaving}
                className="flex-1 px-3 py-2 rounded-lg border border-emerald-700 text-emerald-200 text-sm hover:bg-emerald-950/30 disabled:opacity-50"
              >
                저장
              </button>
              {chords ? (
                <button
                  onClick={async () => {
                    if (!confirm("저장된 코드를 삭제할까요?")) return;
                    try {
                      const r = await fetch(`${BACKEND}/chords/${videoId}`, { method: "DELETE" });
                      if (!r.ok) { toast("삭제 실패 — 서버 확인"); return; }
                      setChords(null);
                      setChordsOpen(false);
                      setChordsText("");
                      toast("코드 삭제됨");
                    } catch {
                      toast("삭제 실패 — 서버 확인");
                    }
                  }}
                  className="px-3 py-2 rounded-lg border border-red-900/60 text-red-300 text-sm"
                >
                  삭제
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </main>
    {singMode ? (
      <div className="fixed inset-0 z-[100] pointer-events-none">
        {/* 정중앙 — 스텝 로딩/디코딩/키 적용 진행률 (준비 전까지 대형 표시) */}
        {videoUrl && (!audioReady || transposing) ? (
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
        ) : null}
        {/* 오버레이 가사 — 상단 대형 텍스트 (유튜브 자막과 겹치지 않게 위에만 표시) */}
        <div className="absolute top-24 left-8 right-8 text-center pointer-events-none">
          {lyrics && lyricsShow && lyricActiveIdx >= 0 ? (
            <div className="space-y-2">
              {lyricActiveIdx > 0 ? (
                <div
                  className="text-2xl text-zinc-400 truncate"
                  style={{ textShadow: "0 0 4px #000, 0 0 10px rgba(0,0,0,0.9)" }}
                >
                  {lyricLines[lyricActiveIdx - 1].text}
                </div>
              ) : null}
              <div
                className="text-5xl font-bold text-white break-keep"
                style={{
                  textShadow:
                    "-2px -2px 0 #000, 2px -2px 0 #000, -2px 2px 0 #000, 2px 2px 0 #000, -2px 0 0 #000, 2px 0 0 #000, 0 -2px 0 #000, 0 2px 0 #000, 0 4px 16px rgba(0,0,0,0.8)",
                }}
              >
                {lyricLines[lyricActiveIdx].text}
              </div>
              {lyricActiveIdx + 1 < lyricLines.length ? (
                <div
                  className="text-2xl text-zinc-300 truncate"
                  style={{ textShadow: "0 0 4px #000, 0 0 10px rgba(0,0,0,0.9)" }}
                >
                  {lyricLines[lyricActiveIdx + 1].text}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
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
        {/* 좌상단 곡 제목 하단 — 피치 엔진 상태 배지 (진단용) */}
        <div className="absolute top-6 left-8 max-w-[40%] pointer-events-none">
          <div className="text-2xl font-bold text-white drop-shadow-[0_2px_10px_rgba(0,0,0,0.9)] truncate">
            {nowTitle || videoId}
          </div>
          <div id="pm-pitch-badge" className="mt-2 text-xs font-mono text-zinc-400 drop-shadow-[0_1px_4px_rgba(0,0,0,0.9)]" />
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
      </div>
    ) : null}
    {singMode && singLibOpen ? (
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
    ) : null}
    </>
  );
}
