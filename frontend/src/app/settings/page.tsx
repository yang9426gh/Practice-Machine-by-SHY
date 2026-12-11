'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { ChevronLeft, ChevronRight, RefreshCw, Download, CheckCircle2, AlertTriangle } from 'lucide-react';
import { useSettings } from '../../lib/useSettings';
import { DEFAULT_SETTINGS, MIX_MODE_VALUES, clampNum } from '../../lib/settings';

const STEP = 0.05;
const LIMIT = 2; // 최대 ±2초

const MIX_MODE_LABELS: Record<string, string> = {
  master: "🎛️ Master",
  vocal: "🎤 Vocal",
  drums: "🥁 Drum",
  bass: "🎸 Bass",
  guitar: "🎸 Guitar",
  piano: "🎹 Piano",
};

// ← [-0.25s] → 스테퍼: 왼쪽 버튼 -0.05, 오른쪽 버튼 +0.05
function OffsetStepper({ label, value, onChange }: {
  label: string;
  value: number;
  onChange: (v: number) => void;
}) {
  const bump = (dir: 1 | -1) => onChange(clampNum(value + dir * STEP, -LIMIT, LIMIT, DEFAULT_SETTINGS.chordStampOffsetSec));
  const atMin = value <= -LIMIT + 1e-9;
  const atMax = value >= LIMIT - 1e-9;
  return (
    <div className="space-y-2">
      <div className="text-sm font-semibold text-zinc-200">{label}</div>
      <div className="flex items-center justify-center gap-6">
        <button
          onClick={() => bump(-1)}
          disabled={atMin}
          aria-label={`${label} 0.05초 일찍`}
          className="w-11 h-11 rounded-lg border border-zinc-700 flex items-center justify-center hover:bg-zinc-800 disabled:opacity-30 disabled:cursor-not-allowed"
        >
          <ChevronLeft size={20} />
        </button>
        <div className="text-3xl font-mono tabular-nums w-28 text-center">{value.toFixed(2)}s</div>
        <button
          onClick={() => bump(1)}
          disabled={atMax}
          aria-label={`${label} 0.05초 늦게`}
          className="w-11 h-11 rounded-lg border border-zinc-700 flex items-center justify-center hover:bg-zinc-800 disabled:opacity-30 disabled:cursor-not-allowed"
        >
          <ChevronRight size={20} />
        </button>
      </div>
    </div>
  );
}

type DataDirResp = {
  data_dir: string;
  configured_via: 'ui' | 'env' | 'default';
  default_dir: string;
};

type AccelResp = {
  supported: boolean;
  device: string | null;
  label: string;
  enabled: boolean;
};

function AccelerationCard() {
  const [info, setInfo] = useState<AccelResp | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  useEffect(() => {
    fetch('/settings/acceleration', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: AccelResp | null) => {
        if (d) setInfo(d);
      })
      .catch(() => {});
  }, []);

  const toggle = async () => {
    if (!info || busy) return;
    setBusy(true);
    setMsg('');
    try {
      const r = await fetch('/settings/acceleration', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !info.enabled }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.detail || '저장 실패');
      setInfo({ ...info, enabled: !info.enabled });
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const unsupported = info !== null && !info.supported;
  const checked = info?.enabled ?? false;

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-5 space-y-2">
      <div className="text-sm font-semibold text-zinc-200">GPU 가속 (Acceleration)</div>
      <p className="text-xs text-zinc-500 leading-relaxed">
        스텝 분리(Demucs)를 GPU로 실행해 속도를 크게 높입니다. NVIDIA CUDA 또는 Apple Silicon(MPS)이 있는 기기에서 사용할 수 있어요.
      </p>
      <label className={`flex items-center gap-3 pt-1 ${unsupported || busy ? 'opacity-50' : ''}`}>
        <input
          type="checkbox"
          checked={checked}
          onChange={toggle}
          disabled={unsupported || busy || info === null}
          className="w-4 h-4 accent-emerald-500"
        />
        <span className="text-sm text-zinc-300">
          GPU 가속 사용{info ? <span className="text-zinc-500"> — {info.label}</span> : null}
        </span>
      </label>
      {unsupported && (
        <p className="text-xs text-zinc-500">이 기기에서 지원하지 않는 기능입니다</p>
      )}
      {msg && <p className="text-xs text-red-400">{msg}</p>}
    </div>
  );
}

function TelemetryCard() {
  const [info, setInfo] = useState<{ enabled: boolean; configured: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  useEffect(() => {
    fetch('/settings/telemetry', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setInfo(d))
      .catch(() => {});
  }, []);

  const toggle = async () => {
    if (!info || busy) return;
    setBusy(true);
    setMsg('');
    try {
      const r = await fetch('/settings/telemetry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !info.enabled }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.detail || '저장 실패');
      setInfo({ enabled: !info.enabled, configured: d.configured ?? info.configured });
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const downloadDiagnostics = async () => {
    setMsg('');
    try {
      const r = await fetch('/settings/diagnostics', { cache: 'no-store' });
      if (!r.ok) throw new Error('생성 실패');
      const text = await r.text();
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'pm-diagnostics.txt';
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-5 space-y-3">
      <div className="text-sm font-semibold text-zinc-200">익명 사용 통계 & 진단 (Telemetry)</div>
      <p className="text-xs text-zinc-500 leading-relaxed">
        개발자가 기기별 문제를 파악할 수 있도록 익명 통계를 보냅니다. 수집 항목: 앱 버전 · OS · CPU/아키텍처 · GPU 종류 · 단계별 소요시간 · 오류 요약.
        곡 URL, 제목, 개인 파일 경로는 수집하지 않습니다. 기본값은 꺼짐이며, 언제든 끌 수 있어요.
      </p>
      <label className={`flex items-center gap-3 ${busy ? 'opacity-50' : ''}`}>
        <input
          type="checkbox"
          checked={info?.enabled ?? false}
          onChange={toggle}
          disabled={busy || info === null}
          className="w-4 h-4 accent-emerald-500"
        />
        <span className="text-sm text-zinc-300">익명 사용 통계 보내기 (옵트인)</span>
      </label>
      {info && !info.configured && info.enabled && (
        <p className="text-xs text-amber-500">전송 주소가 설정되지 않아 아직 전송되지 않습니다.</p>
      )}
      <div>
        <button
          onClick={downloadDiagnostics}
          className="px-3 py-1.5 rounded-lg border border-zinc-600 text-xs hover:bg-zinc-800"
        >
          진단 정보 내보내기 (.txt)
        </button>
        <p className="text-[11px] text-zinc-500 mt-1">문의/버그 제보 시 이 파일을 첨부하면 원인 파악이 빨라집니다. 곡 URL이 포함될 수 있으니 공유 전 확인해 주세요.</p>
      </div>
      {msg && <p className="text-xs text-red-400">{msg}</p>}
    </div>
  );
}

function DataDirCard() {
  const [info, setInfo] = useState<DataDirResp | null>(null);
  const [path, setPath] = useState('');
  const [phase, setPhase] = useState<'idle' | 'saving' | 'restarting' | 'done'>('idle');
  const [errMsg, setErrMsg] = useState('');

  useEffect(() => {
    fetch('/settings/data-dir', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: DataDirResp | null) => {
        if (d) setInfo(d);
      })
      .catch(() => {});
  }, []);

  const save = async () => {
    if (!path.trim()) return;
    setPhase('saving');
    setErrMsg('');
    try {
      const r = await fetch('/settings/data-dir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: path.trim(), move: true }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.detail || '저장 실패');
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
      setPhase('idle');
      return;
    }
    // 서버가 데이터를 옮긴 뒤 재시작됨 — 살아나면 새 경로 확인
    setPhase('restarting');
    for (let i = 0; i < 60; i++) {
      await new Promise((res) => setTimeout(res, 1500));
      try {
        const r = await fetch('/settings/data-dir', { cache: 'no-store' });
        if (r.ok) {
          const d: DataDirResp = await r.json();
          setInfo(d);
          setPhase('done');
          return;
        }
      } catch {
        /* 재시작/이동 중 */
      }
    }
    setErrMsg('재시작 대기 시간이 초과됐어요. 앱을 닫았다 다시 열어주세요.');
    setPhase('idle');
  };

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-5 space-y-4">
      <div>
        <div className="text-sm font-semibold text-zinc-200">저장 위치 (Data Directory)</div>
        <p className="text-xs text-zinc-500 mt-1">
          곡 데이터(스템·영상 캐시·DB)가 저장되는 폴더. 경로를 바꾸면 기존 데이터를 새 위치로
          안전하게 옮긴 뒤(복사 → 검증 → 삭제) 서버가 자동 재시작됩니다. 폴더는 직접 입력하거나
          복사해서 붙여넣어 주세요.
        </p>
      </div>

      {info && (
        <div className="text-xs text-zinc-400 space-y-1">
          <div>
            현재: <span className="font-mono text-zinc-200">{info.data_dir}</span>
          </div>
          <div className="text-zinc-600">
            {info.configured_via === 'ui' && '설정에서 변경됨'}
            {info.configured_via === 'env' && '시작 환경변수(HOLY_DATA_DIR) 사용 중 — 아래에서 바꾸면 설정이 우선합니다'}
            {info.configured_via === 'default' && '기본 경로 사용 중'}
          </div>
        </div>
      )}

      {errMsg && (
        <div className="flex items-center gap-2 text-sm text-amber-400">
          <AlertTriangle size={16} />
          {errMsg}
        </div>
      )}
      {phase === 'done' && (
        <div className="flex items-center gap-2 text-sm text-green-400">
          <CheckCircle2 size={16} />
          저장 위치 변경 완료! 기존 곡 데이터도 모두 옮겼어요.
        </div>
      )}

      {phase === 'saving' && (
        <div className="flex items-center gap-2 text-sm text-blue-400">
          <RefreshCw size={15} className="animate-spin" />
          데이터 이동 중… (용량에 따라 몇 분 걸릴 수 있어요)
        </div>
      )}
      {phase === 'restarting' && (
        <div className="flex items-center gap-2 text-sm text-blue-400">
          <RefreshCw size={15} className="animate-spin" />
          재시작 중… 창이 잠깐 끊겨도 그대로 기다려주세요.
        </div>
      )}

      <div className="flex flex-col sm:flex-row gap-2">
        <button
          onClick={async () => {
            setErrMsg('');
            try {
              const r = await fetch('/settings/pick-folder', { method: 'POST' });
              const d = await r.json().catch(() => ({}));
              if (d.path) setPath(d.path);
            } catch (e) {
              setErrMsg(e instanceof Error ? e.message : String(e));
            }
          }}
          disabled={phase !== 'idle'}
          className="px-3 py-2 rounded-lg border border-zinc-700 text-sm whitespace-nowrap disabled:opacity-40"
          title="폴더 탐색기에서 클릭으로 선택"
        >
          📁 폴더 선택
        </button>
        <input
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder={typeof navigator !== "undefined" && /Win/i.test(navigator.platform) ? "C:\\Users\\<사용자>\\AppData\\Local\\PM\\Practice Machine Data" : "~/Practice Machine Data"}
          disabled={phase !== 'idle'}
          className="flex-1 px-3 py-2 rounded-lg border border-zinc-700 text-sm bg-zinc-950 text-zinc-200 font-mono disabled:opacity-40"
          aria-label="새 저장 경로"
        />
        <button
          onClick={save}
          disabled={phase !== 'idle' || !path.trim()}
          className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-sm font-semibold disabled:opacity-40"
        >
          저장
        </button>
      </div>
    </div>
  );
}

type UpdateStatusResp = {
  version: string;
  configured: boolean;
  last_update: { from?: string; to?: string; finished_at?: string; files?: number } | null;
};

function UpdateCard() {
  const [status, setStatus] = useState<UpdateStatusResp | null>(null);
  const [phase, setPhase] = useState<'idle' | 'checking' | 'available' | 'latest' | 'applying' | 'restarting' | 'done'>('idle');
  const [latest, setLatest] = useState<{ version: string; notes: string } | null>(null);
  const [errMsg, setErrMsg] = useState('');

  useEffect(() => {
    fetch('/update/status')
      .then((r) => (r.ok ? r.json() : null))
      .then(setStatus)
      .catch(() => {});
  }, []);

  const check = async () => {
    setPhase('checking');
    setErrMsg('');
    try {
      const r = await fetch('/update/check');
      const d = await r.json();
      if (!r.ok) throw new Error(d.detail || '확인 실패');
      if (d.update_available) {
        setLatest({ version: d.latest, notes: d.notes || '' });
        setPhase('available');
      } else {
        setPhase('latest');
      }
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
      setPhase('idle');
    }
  };

  const apply = async () => {
    setPhase('applying');
    setErrMsg('');
    try {
      const r = await fetch('/update/apply', { method: 'POST' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.detail || '적용 실패');
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
      setPhase('idle');
      return;
    }
    // 서버가 재시작됨 — 연결 실패는 정상. 살아나면 버전 확인.
    setPhase('restarting');
    const target = latest?.version;
    for (let i = 0; i < 60; i++) {
      await new Promise((res) => setTimeout(res, 1500));
      try {
        const r = await fetch('/update/status', { cache: 'no-store' });
        if (r.ok) {
          const d: UpdateStatusResp = await r.json();
          if (!target || d.version === target) {
            setStatus(d);
            setPhase('done');
            return;
          }
        }
      } catch {
        /* 재시작 중 */
      }
    }
    setErrMsg('재시작 대기 시간이 초과됐어요. 앱을 닫았다 다시 열어주세요.');
    setPhase('idle');
  };

  const cur = status?.version ?? '…';
  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-5 space-y-4">
      <div>
        <div className="text-sm font-semibold text-zinc-200">업데이트 (Update)</div>
        <p className="text-xs text-zinc-500 mt-1">
          현재 버전 v{cur}. 확인 → 설치 한 번에 끝납니다. 곡·설정은 그대로 보존돼요.
        </p>
      </div>

      {phase === 'done' && status?.last_update && (
        <div className="flex items-center gap-2 text-sm text-green-400">
          <CheckCircle2 size={16} />
          v{status.last_update.to ?? status.version} 업데이트 완료! ({status.last_update.files ?? ''} 파일)
        </div>
      )}
      {errMsg && (
        <div className="flex items-center gap-2 text-sm text-amber-400">
          <AlertTriangle size={16} />
          {errMsg}
        </div>
      )}

      {phase === 'available' && latest && (
        <div className="space-y-2">
          <div className="text-sm text-zinc-300">
            새 버전 <span className="font-bold text-blue-400">v{latest.version}</span> 사용 가능
          </div>
          {latest.notes && <p className="text-xs text-zinc-500 whitespace-pre-line">{latest.notes}</p>}
          <button
            onClick={apply}
            className="flex items-center gap-2 px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-sm font-semibold"
          >
            <Download size={15} />
            지금 업데이트
          </button>
        </div>
      )}

      {phase === 'applying' && (
        <div className="flex items-center gap-2 text-sm text-blue-400">
          <RefreshCw size={15} className="animate-spin" />
          다운로드·적용 중… (곡 데이터는 보존됩니다)
        </div>
      )}

      {phase === 'restarting' && (
        <div className="flex items-center gap-2 text-sm text-blue-400">
          <RefreshCw size={15} className="animate-spin" />
          재시작 중… 몇 초 걸려요. 창이 잠깐 끊겨도 그대로 기다려주세요.
        </div>
      )}

      <div className="flex items-center gap-3">
        <button
          onClick={check}
          disabled={phase === 'checking' || phase === 'applying' || phase === 'restarting'}
          className="flex items-center gap-2 text-sm px-3 py-2 rounded-lg border border-zinc-700 hover:bg-zinc-800 disabled:opacity-40"
        >
          <RefreshCw size={14} className={phase === 'checking' ? 'animate-spin' : ''} />
          {phase === 'checking' ? '확인 중…' : '업데이트 확인'}
        </button>
        {phase === 'latest' && (
          <span className="text-sm text-green-400">최신 버전이에요 ✓</span>
        )}
        {status && !status.configured && (
          <span className="text-xs text-zinc-600">업데이트 서버 미설정</span>
        )}
      </div>
    </div>
  );
}

export default function SettingsPage() {
  const { settings, patch, reset } = useSettings();

  return (
    <main className="min-h-screen bg-black text-white">
      <div className="max-w-3xl mx-auto p-8 space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-black">Settings</h1>
          </div>
          <div className="flex gap-2">
            <button
              onClick={reset}
              className="text-sm px-3 py-2 rounded-lg border border-zinc-800 hover:bg-zinc-900"
            >
              Reset
            </button>
            <Link
              href="/"
              className="text-sm px-3 py-2 rounded-lg border border-zinc-800 hover:bg-zinc-900"
            >
              Back
            </Link>
          </div>
        </div>

        <UpdateCard />

        <AccelerationCard />
        <TelemetryCard />
        <DataDirCard />

        <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-5 space-y-4">
          <div>
            <div className="text-sm font-semibold text-zinc-200">Default Instrument (기본 악기 모드)</div>
            <p className="text-xs text-zinc-500 mt-1">
              재생창에 들어올 때 항상 이 악기의 스템 믹서가 먼저 표시됩니다. 라이브러리를 다녀와도 이 모드로 시작합니다.
            </p>
          </div>
          <select
            value={settings.defaultMixMode}
            onChange={(e) => patch({ defaultMixMode: e.target.value as typeof settings.defaultMixMode })}
            className="px-3 py-2 rounded-lg border border-zinc-700 text-sm bg-zinc-950 text-zinc-200"
            aria-label="Default Instrument"
          >
            {MIX_MODE_VALUES.map((v) => (
              <option key={v} value={v}>
                {MIX_MODE_LABELS[v]}
              </option>
            ))}
          </select>
        </div>

        <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-5 space-y-6">
          <div>
            <div className="text-sm font-semibold text-zinc-200">Stamp timing (스탬프 타이밍)</div>
            <p className="text-xs text-zinc-500 mt-1">
              스탬프 버튼을 누를 때 기록되는 시각 조정. 음수 = 그만큼 더 일찍 기록 (기본 -0.25초), 양수 = 더 늦게 기록. 0.05초 단위, 최대 ±2초.
            </p>
          </div>
          <OffsetStepper
            label="Chord stamp (코드)"
            value={settings.chordStampOffsetSec}
            onChange={(v) => patch({ chordStampOffsetSec: clampNum(v, -LIMIT, LIMIT, DEFAULT_SETTINGS.chordStampOffsetSec) })}
          />
          <OffsetStepper
            label="Lyric stamp (가사)"
            value={settings.lyricStampOffsetSec}
            onChange={(v) => patch({ lyricStampOffsetSec: clampNum(v, -LIMIT, LIMIT, DEFAULT_SETTINGS.lyricStampOffsetSec) })}
          />
        </div>

        <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-5 space-y-6">
          <div>
            <div className="text-sm font-semibold text-zinc-200">BTC 스탬프 채우기 타이밍 (매칭 오프셋)</div>
            <p className="text-xs text-zinc-500 mt-1">
              ✦ 스탬프 채우기 버튼이 BTC 데이터에서 코드를 찾을 때, 찍힌 스탬프 시각에 이 값을 더해서 조회합니다.
              예: 스탬프 [02:23.25] + (-0.05) → [02:23.20] 기준으로 매칭. 음수 = 스탬프보다 이른 시점의 코드, 양수 = 늦은 시점의 코드.
              0.05초 단위, 최대 ±2초.
            </p>
          </div>
          <OffsetStepper
            label="BTC stamp fill (스탬프 채우기)"
            value={settings.btcStampFillOffsetSec}
            onChange={(v) => patch({ btcStampFillOffsetSec: clampNum(v, -LIMIT, LIMIT, DEFAULT_SETTINGS.btcStampFillOffsetSec) })}
          />
        </div>
      </div>
    </main>
  );
}
