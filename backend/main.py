from fastapi import FastAPI, BackgroundTasks
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse
from fastapi import HTTPException
from fastapi import Body, Request
from starlette.concurrency import run_in_threadpool
from pydantic import BaseModel
import os
import json
import shutil
import hashlib
import subprocess
import sys
import time
import threading
import traceback
from typing import Optional
from processor import download_youtube_audio, download_youtube_video, separate_stems
from ytmusicapi import YTMusic

from db import init_db, upsert_track, get_track, list_tracks, upsert_preset, list_presets, delete_preset, delete_track, import_library_items

YTM = YTMusic()

from ffmpeg_locate import ffmpeg_bin


def wav_duration_seconds(path: str) -> float:
    """Cheap duration reader for WAV files (no ffmpeg dependency)."""
    try:
        import wave
        with wave.open(path, "rb") as w:
            frames = w.getnframes()
            rate = w.getframerate() or 1
            return float(frames) / float(rate)
    except Exception:
        return 0.0


app = FastAPI()


@app.middleware("http")
async def no_store_shell_pages(request: Request, call_next):
    """index/html은 캐시 금지 — WKWebView·Chrome이 옛 번들을 재사용해
    새 기능이 적용 안 되는 문제(웹뷰 캐시) 방지. 해시 청크는 그대로 캐시됨."""
    resp = await call_next(request)
    p = request.url.path
    if p == "/" or p.endswith(".html"):
        resp.headers["Cache-Control"] = "no-store"
    elif p.startswith("/_next/static/"):
        # 해시 버전닝된 청크는 불변 — 명시적 캐시로 재방문 로딩 단축
        resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    return resp

# Windows 영문 로케일(cp1252) 콘솔에서 한글 print 크래시 방지 — 전부 UTF-8로 강제
for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

# ---------- 첫실행 워밍업: Demucs 가중치를 백그라운드에서 선다운로드 ----------
# (첫 실제 스텝 분리가 큰 다운로드 때문에 멈추는 것을 방지)
try:
    from warmup import start_warmup

    @app.on_event("startup")
    def _pm_warmup_on_startup() -> None:
        start_warmup(os.environ.get("HOLY_DEMUCS_MODEL", "htdemucs_6s"))
        try:
            from updater import set_update_status

            set_update_status("running", "서버 정상 기동")  # 업데이트/실패 상태 소멸
        except Exception:
            pass
        try:
            import telemetry

            telemetry.post_event("start", delay=30)  # 기동 통계 (옵트인 시에만 전송)
        except Exception:
            pass
except Exception as _warmup_err:
    print(f"[warmup] disabled: {_warmup_err}")


# ---------- 라이브러리 DB 자동 백업 (기동 시 1회 + 24h 주기, 7세대 롤링) ----------
def _backup_db_once() -> str | None:
    import shutil
    import glob as _glob

    db = os.path.join(DATA_DIR, "index.db")
    if not os.path.exists(db):
        return None
    bdir = os.path.join(DATA_DIR, "backups")
    try:
        os.makedirs(bdir, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M")
        dst = os.path.join(bdir, f"index-{stamp}.db")
        if not os.path.exists(dst):  # 같은 분 재시작 시 중복 방지
            shutil.copy2(db, dst)
        olds = sorted(_glob.glob(os.path.join(bdir, "index-*.db")))
        for old in olds[:-7]:
            try:
                os.remove(old)
            except OSError:
                pass
        return dst
    except Exception as e:
        print(f"[backup] failed (원본 유지): {e}")
        return None


def _backup_db_loop() -> None:
    while True:
        _backup_db_once()
        threading.Event().wait(24 * 3600)


@app.on_event("startup")
def _pm_db_backup_on_startup() -> None:
    try:
        dst = _backup_db_once()
        if dst:
            print(f"[backup] index.db 백업: {dst}")
        threading.Thread(target=_backup_db_loop, daemon=True).start()
    except Exception as e:
        print(f"[backup] disabled: {e}")


# -----------------------------
# Queue / background worker
# -----------------------------
# NOTE: these must be defined BEFORE starting the worker thread.
from collections import deque

QUEUE = deque()  # items: (url, output_dir, task_id)
QUEUE_LOCK = threading.Lock()
QUEUE_COND = threading.Condition(QUEUE_LOCK)
CURRENT: dict | None = None  # {task_id, url}


def _queue_worker():
    global CURRENT
    while True:
        with QUEUE_COND:
            while not QUEUE:
                QUEUE_COND.wait()
            url, output_dir, task_id = QUEUE.popleft()
            CURRENT = {"task_id": task_id, "url": url}

        try:
            run_pipeline(url, output_dir, task_id)
        except Exception:
            # run_pipeline already sets error stage
            pass
        finally:
            with QUEUE_COND:
                if CURRENT and CURRENT.get("task_id") == task_id:
                    CURRENT = None


WORKER_THREAD = threading.Thread(target=_queue_worker, daemon=True)
WORKER_THREAD.start()

# 프론트엔드와 통신을 위한 설정
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# Data/cache directory: config file (UI setting) > HOLY_DATA_DIR env > backend/data
import data_dir_settings as _dds
DATA_DIR = _dds.resolve_data_dir(os.environ.get("HOLY_DATA_DIR"))
os.makedirs(DATA_DIR, exist_ok=True)

# in-memory task progress (simple dev implementation)
TASKS: dict[str, dict] = {}
TASKS_LOCK = threading.Lock()

# cancellation + running processes (best-effort)
CANCELLED: set[str] = set()
RUNNING_PROCS: dict[str, object] = {}
RUNNING_LOCK = threading.Lock()

# job history
from collections import deque as _deque
JOB_HISTORY = _deque(maxlen=50)  # each: {task_id,url,status,stage,progress,ts}

# init cache DB
init_db(DATA_DIR)

# 분리된 파일들을 웹에서 접근 가능하게 설정
app.mount("/audio", StaticFiles(directory=DATA_DIR), name="audio")


class PresetIn(BaseModel):
    id: str
    name: str
    source_url: str
    video_id: str
    title: str | None = None
    thumbnail_url: str | None = None
    bpm: float | None = None
    key_tonic: str | None = None  # e.g. C, C#, D...
    key_mode: str | None = None   # major|minor
    semitones: int = 0
    master_volume: float = 1.0
    vocal_volume: float = 1.0

def video_id_from_url(url: str) -> str:
    # supports youtube.com/watch?v=... and youtu.be/... and music.youtube.com
    try:
        from urllib.parse import urlparse, parse_qs

        u = urlparse(url)
        if u.netloc.endswith("youtu.be"):
            vid = u.path.strip("/")
            return vid
        qs = parse_qs(u.query)
        vid = (qs.get("v") or [""])[0]
        return vid
    except Exception:
        # fallback best-effort
        if "v=" in url:
            return url.split("v=")[1].split("&")[0]
        return url.split("/")[-1].split("?")[0]


def canonical_watch_url(url: str) -> str:
    vid = video_id_from_url(url)
    if not vid:
        return url
    return f"https://www.youtube.com/watch?v={vid}"


def task_id_for_url(url: str) -> str:
    # deterministic by video id (avoid list/start_radio params breaking cache)
    vid = video_id_from_url(url) or url.strip()
    return hashlib.sha1(vid.encode("utf-8")).hexdigest()[:16]


def output_paths(task_id: str):
    out_dir = os.path.join(DATA_DIR, task_id)
    # legacy paths (2-stem). 6-stem will be discovered dynamically via find_stems().
    # flac 우선, 레거시 wav 폴백 (6-stem)
    orig_dir = os.path.join(out_dir, "htdemucs", "original")
    vocals = os.path.join(orig_dir, "vocals.flac")
    if not os.path.exists(vocals):
        vocals = os.path.join(orig_dir, "vocals.wav")
    no_vocals = os.path.join(orig_dir, "no_vocals.flac")
    if not os.path.exists(no_vocals):
        no_vocals = os.path.join(orig_dir, "no_vocals.wav")
    video = os.path.join(out_dir, "video.mp4")
    return out_dir, vocals, no_vocals, video


def find_stems(out_dir: str) -> dict[str, str]:
    """Return {stem: audio_path} from demucs output. Prefers .flac, falls back to .wav (legacy)."""
    candidates = []
    m = os.environ.get("HOLY_DEMUCS_MODEL", "htdemucs_6s")
    candidates.append(os.path.join(out_dir, m, "original"))
    candidates.append(os.path.join(out_dir, "htdemucs", "original"))
    candidates.append(os.path.join(out_dir, "htdemucs_6s", "original"))
    for c in candidates:
        if os.path.isdir(c):
            stems = {}
            for fn in os.listdir(c):
                low = fn.lower()
                if low.endswith(".flac"):
                    stems[os.path.splitext(fn)[0]] = os.path.join(c, fn)
                elif low.endswith(".wav"):
                    # .wav는 동명 .flac이 없을 때만 (레거시 폴백)
                    if os.path.splitext(fn)[0] not in stems:
                        stems[os.path.splitext(fn)[0]] = os.path.join(c, fn)
            if stems:
                return stems
    return {}


@app.post("/process")
async def process_video(url: str, background_tasks: BackgroundTasks, use_test_run: bool = False, queued: bool = False):
    task_id = task_id_for_url(url)
    output_dir, vocals_file, no_vocals_file, video_file = output_paths(task_id)
    os.makedirs(output_dir, exist_ok=True)

    # If we already cached this video_id, return immediately.
    vid = video_id_from_url(url)
    if vid:
        cached = get_track(DATA_DIR, vid)
        if cached and os.path.exists(cached.get("vocals_path", "")) and os.path.exists(cached.get("no_vocals_path", "")):
            tid = cached.get("task_id")
            video_path = os.path.join(DATA_DIR, str(tid), "video.mp4") if tid else ""
            return {"task_id": tid, "status": "completed", "cached": True, "video": f"/audio/{tid}/video.mp4" if tid and os.path.exists(video_path) else None}

    # cache hit -> already completed (multi-stem)
    if find_stems(output_dir):
        return {"task_id": task_id, "status": "completed", "video": f"/audio/{task_id}/video.mp4" if os.path.exists(video_file) else None}

    # legacy cache hit (2-stem)
    if os.path.exists(vocals_file) and os.path.exists(no_vocals_file):
        return {"task_id": task_id, "status": "completed", "video": f"/audio/{task_id}/video.mp4" if os.path.exists(video_file) else None}

    # optional dev shortcut: reuse local test_run outputs
    if use_test_run:
        test_run_dir = os.path.join(DATA_DIR, "test_run")
        test_vocals = os.path.join(test_run_dir, "htdemucs", "original", "vocals.wav")
        test_no_vocals = os.path.join(test_run_dir, "htdemucs", "original", "no_vocals.wav")
        if os.path.exists(test_vocals) and os.path.exists(test_no_vocals):
            try:
                link_path = os.path.join(output_dir, "htdemucs")
                if not os.path.exists(link_path):
                    os.symlink(os.path.join(test_run_dir, "htdemucs"), link_path)
                return {"task_id": task_id, "status": "completed"}
            except Exception:
                pass

    # run in background (can take minutes)
    # 동일 task_id가 이미 처리 중이면 중복 실행 방지 — 같은 output_dir 동시 기록(캐시 오염) 차단
    with TASKS_LOCK:
        if TASKS.get(task_id, {}).get("status") == "processing":
            raise HTTPException(status_code=409, detail="이미 처리 중인 곡입니다 (잠시 후 다시 시도)")

    set_task(task_id, status="processing", stage="queued", progress=0)

    if queued:
        with QUEUE_COND:
            QUEUE.append((url, output_dir, task_id))
            QUEUE_COND.notify()
        return {"task_id": task_id, "status": "processing", "queued": True}

    background_tasks.add_task(run_pipeline, url, output_dir, task_id)
    return {"task_id": task_id, "status": "processing", "queued": False}


def set_task(task_id: str, **patch):
    with TASKS_LOCK:
        cur = TASKS.get(task_id, {})
        cur.update(patch)
        TASKS[task_id] = cur


def is_cancelled(task_id: str) -> bool:
    return task_id in CANCELLED


def register_proc(task_id: str, proc):
    with RUNNING_LOCK:
        RUNNING_PROCS[task_id] = proc


def clear_proc(task_id: str):
    with RUNNING_LOCK:
        RUNNING_PROCS.pop(task_id, None)


def push_history(task_id: str, url: str, status: str, stage: str | None, progress: int | float | None):
    import time
    JOB_HISTORY.appendleft(
        {
            "task_id": task_id,
            "url": url,
            "status": status,
            "stage": stage,
            "progress": progress,
            "ts": int(time.time()),
        }
    )


# -----------------------------
# Queue system bridge
# -----------------------------
_QUEUE_PROGRESS_CB = None  # queue_system._on_progress 주입용


def set_queue_cb(cb) -> None:
    global _QUEUE_PROGRESS_CB
    _QUEUE_PROGRESS_CB = cb


def _queue_notify(video_id: str, stage: str, progress: int) -> None:
    if _QUEUE_PROGRESS_CB:
        try:
            _QUEUE_PROGRESS_CB(video_id, stage, int(progress))
        except Exception:
            pass


def run_pipeline_sync(url: str, on_stage=None) -> str:
    """큐 워커용 동기 파이프라인. task_id 반환. on_stage(stage, progress) 콜백 지원.

    run_pipeline과 동일 단계(영상→오디오→분리→DB등록)를 수행하되,
    완료 시 presets에도 자동 등록한다.
    """
    import queue_system

    task_id = task_id_for_url(url)
    output_dir, _v, _m, _video = output_paths(task_id)
    os.makedirs(output_dir, exist_ok=True)
    vid = video_id_from_url(url) or url.strip()
    canon = canonical_watch_url(url)

    def _stage(stage: str, progress: int = 0):
        set_task(task_id, status="processing", stage=stage, progress=progress)
        if on_stage:
            try:
                on_stage(stage, progress)
            except Exception:
                pass

    def _prog(p: int):
        # 현재 stage 유지한 채 progress만 갱신
        with TASKS_LOCK:
            cur = TASKS.get(task_id, {})
            stage = cur.get("stage", "processing")
        _stage(stage, p)

    if is_cancelled(task_id):
        # 취소 플래그 정리 — 안 지우면 같은 곡 재추가 시 영구 실패
        with RUNNING_LOCK:
            CANCELLED.discard(task_id)
        raise RuntimeError("cancelled")

    _stage("downloading_video", 0)
    try:
        download_youtube_video(
            canon,
            output_dir,
            max_height=720,
            cancel_cb=lambda: is_cancelled(task_id),
            proc_cb=lambda p: register_proc(task_id, p),
            progress_cb=_prog,
        )
    finally:
        clear_proc(task_id)

    if is_cancelled(task_id):
        raise RuntimeError("cancelled")

    _stage("downloading_audio", 0)
    try:
        orig_file = download_youtube_audio(
            canon,
            output_dir,
            cancel_cb=lambda: is_cancelled(task_id),
            proc_cb=lambda p: register_proc(task_id, p),
            progress_cb=_prog,
        )
    finally:
        clear_proc(task_id)

    if is_cancelled(task_id):
        raise RuntimeError("cancelled")

    _stage("separating", 0)
    try:
        separate_stems(
            orig_file,
            output_dir,
            task_id=task_id,
            model_name=os.environ.get("HOLY_DEMUCS_MODEL", "htdemucs_6s"),
            progress_cb=_prog,
            cancel_cb=lambda: is_cancelled(task_id),
            proc_cb=lambda p: register_proc(task_id, p),
        )
    finally:
        clear_proc(task_id)

    stems = find_stems(output_dir)
    vocals_path = stems.get("vocals") or ""
    no_vocals_path = stems.get("no_vocals") or stems.get("accompaniment") or ""
    # 6-stem 모델은 no_vocals가 없음 — vocals만 있으면 성공
    if not os.path.exists(vocals_path):
        raise RuntimeError("stems missing after separation")

    # DB 등록 (tracks) + 메타 수집
    title = artist = cover_url = None
    if vid:
        try:
            wp = YTM.get_watch_playlist(vid)
            if wp.get("tracks"):
                t = wp["tracks"][0]
                title = t.get("title")
                if t.get("artists"):
                    artist = t["artists"][0].get("name")
                thumbs = t.get("thumbnail") or []
                if thumbs:
                    cover_url = sorted(thumbs, key=lambda x: (x.get("width", 0), x.get("height", 0)))[-1].get("url")
        except Exception:
            pass
        upsert_track(
            DATA_DIR,
            video_id=vid,
            source_url=canon,
            task_id=task_id,
            title=title,
            artist=artist,
            cover_url=cover_url,
            vocals_path=vocals_path,
            no_vocals_path=no_vocals_path,
        )
        # presets 자동 등록 (큐로 추가된 곡 = 라이브러리에 즉시 표시)
        try:
            upsert_preset(
                DATA_DIR,
                id=vid,
                name=title or vid,
                source_url=canon,
                video_id=vid,
                title=title,
                thumbnail_url=cover_url,
                semitones=0,
                master_volume=1.0,
                vocal_volume=1.0,
            )
        except Exception:
            pass
        _queue_notify_progress(vid, "completed", 100)

    set_task(task_id, status="completed", stage="completed", progress=100)
    push_history(task_id, url, "completed", "completed", 100)
    return task_id


def _queue_notify_progress(video_id: str, stage: str, progress: int) -> None:
    """큐 항목에 task 정보 연결 후 프리셋 등록 알림."""
    pass  # presets 등록은 run_pipeline_sync 내부에서 직접 수행


# -----------------------------
# Queue API (라이브러리용 백그라운드 처리)
# -----------------------------
from queue_system import (  # noqa: E402
    queue_add,
    queue_list,
    queue_remove,
    queue_clear_completed,
    queue_update,
    MAX_QUEUE,
)


@app.get("/queue")
async def get_queue():
    return {"items": queue_list(), "max": MAX_QUEUE}


@app.post("/queue")
async def post_queue(url: str = "", name: str = "", thumbnail_url: str = ""):
    vid = video_id_from_url(url)
    if not vid:
        raise HTTPException(status_code=400, detail="Invalid YouTube URL")

    # 이미 처리 완료된 곡이면 큐 대신 즉시 완료 응답 (+ presets에 없으면 자동 등록)
    canon = canonical_watch_url(url)
    output_dir, _v, _m, _vf = output_paths(task_id_for_url(url))
    if find_stems(output_dir):
        try:
            from db import get_preset
            if not get_preset(DATA_DIR, vid):
                title = thumb = None
                try:
                    wp = await run_in_threadpool(YTM.get_watch_playlist, vid)
                    if wp.get("tracks"):
                        t = wp["tracks"][0]
                        title = t.get("title")
                        thumbs = t.get("thumbnail") or []
                        if thumbs:
                            thumb = sorted(thumbs, key=lambda x: (x.get("width", 0), x.get("height", 0)))[-1].get("url")
                except Exception:
                    pass
                upsert_preset(DATA_DIR, id=vid, name=name or title or vid,
                              source_url=canon, video_id=vid, title=title,
                              thumbnail_url=thumb or (thumbnail_url or None),
                              semitones=0, master_volume=1.0, vocal_volume=1.0)
        except Exception:
            pass
        return {"status": "completed", "video_id": vid, "queued": False}

    try:
        item = queue_add(vid, canon, name=name or None,
                         thumbnail_url=thumbnail_url or None)
    except ValueError as e:
        if str(e) == "already_queued":
            return {"status": "already_queued", "video_id": vid, "queued": True}
        raise HTTPException(status_code=400, detail="Queue is full (max 5)")

    # 타이틀/썸네일 비동기 수집 — 큐 카드에 곡명이 몇 초 안에 채워짐
    threading.Thread(target=_fetch_queue_meta, args=(vid,), daemon=True).start()
    return {"status": "queued", "video_id": vid, "queued": True, "item": item}


def _fetch_queue_meta(vid: str) -> None:
    """YTM에서 곡명+썸네일를 가져와 큐 항목에 채움 (실패 무시 — video_id 표시 유지)."""
    try:
        wp = YTM.get_watch_playlist(vid)
        if wp.get("tracks"):
            t = wp["tracks"][0]
            title = t.get("title")
            thumbs = t.get("thumbnail") or []
            thumb = sorted(thumbs, key=lambda x: (x.get("width", 0), x.get("height", 0)))[-1].get("url") if thumbs else None
            queue_update(vid, name=title, thumbnail_url=thumb)
    except Exception:
        pass


@app.delete("/queue/{video_id}")
async def delete_queue_item(video_id: str):
    ok = queue_remove(video_id)
    if not ok:
        raise HTTPException(status_code=400, detail="Not removable (running items use /cancel)")
    return {"ok": True}


@app.post("/queue/clear-completed")
async def clear_completed_queue():
    n = queue_clear_completed()
    return {"removed": n}


def run_pipeline(url: str, output_dir: str, task_id: str):
    _t0 = time.time()
    try:
        if is_cancelled(task_id):
            # 취소 플래그 정리 — 안 지우면 같은 곡 재추가 시 영구 실패
            with RUNNING_LOCK:
                CANCELLED.discard(task_id)
            raise RuntimeError("cancelled")

        vid = video_id_from_url(url)
        set_task(task_id, status="processing", stage="downloading", progress=0, url=url)

        canon = canonical_watch_url(url)

        # Download video for local playback (720p max) - cache reused by task_id
        set_task(task_id, status="processing", stage="downloading_video", progress=0)
        try:
            download_youtube_video(
                canon,
                output_dir,
                max_height=720,
                cancel_cb=lambda: is_cancelled(task_id),
                proc_cb=lambda p: register_proc(task_id, p),
                progress_cb=lambda p: set_task(task_id, progress=p),
            )
        finally:
            clear_proc(task_id)

        if is_cancelled(task_id):
            raise RuntimeError("cancelled")

        set_task(task_id, status="processing", stage="downloading_audio", progress=0)
        try:
            orig_file = download_youtube_audio(
                canon,
                output_dir,
                cancel_cb=lambda: is_cancelled(task_id),
                proc_cb=lambda p: register_proc(task_id, p),
                progress_cb=lambda p: set_task(task_id, progress=p),
            )
        finally:
            clear_proc(task_id)

        if is_cancelled(task_id):
            raise RuntimeError("cancelled")

        set_task(task_id, status="processing", stage="separating", progress=0)
        try:
            separate_stems(
                orig_file,
                output_dir,
                task_id=task_id,
                model_name=os.environ.get("HOLY_DEMUCS_MODEL", "htdemucs_6s"),
                progress_cb=lambda p: set_task(task_id, progress=p),
                cancel_cb=lambda: is_cancelled(task_id),
                proc_cb=lambda p: register_proc(task_id, p),
            )
        finally:
            clear_proc(task_id)

        stems = find_stems(output_dir)
        vocals_path = stems.get("vocals") or ""
        no_vocals_path = stems.get("no_vocals") or stems.get("accompaniment") or ""

        # write to db for fast re-use — vocals만 있으면 등록 (6-stem 모델엔 no_vocals 스템이 없음)
        if vid and os.path.exists(vocals_path):
            title = None
            artist = None
            cover_url = None
            try:
                wp = YTM.get_watch_playlist(vid)
                if wp.get("tracks"):
                    t = wp["tracks"][0]
                    title = t.get("title")
                    if t.get("artists"):
                        artist = t["artists"][0].get("name")
                    thumbs = t.get("thumbnail") or []
                    if thumbs:
                        cover_url = sorted(thumbs, key=lambda x: (x.get("width", 0), x.get("height", 0)))[-1].get("url")
            except Exception:
                pass

            upsert_track(
                DATA_DIR,
                video_id=vid,
                source_url=canon,
                task_id=task_id,
                title=title,
                artist=artist,
                cover_url=cover_url,
                vocals_path=vocals_path,
                no_vocals_path=no_vocals_path,
            )

        set_task(task_id, status="completed", stage="completed", progress=100)
        push_history(task_id, url, "completed", "completed", 100)
        try:
            import telemetry

            telemetry.post_event("sep_done", {
                "duration_sec": round(time.time() - _t0),
                "model": os.environ.get("HOLY_DEMUCS_MODEL", "htdemucs_6s"),
            })
        except Exception:
            pass
    except Exception as e:
        if str(e) == "cancelled" or "cancelled" in str(e).lower():
            set_task(task_id, status="cancelled", stage="cancelled", progress=0, error="cancelled")
            push_history(task_id, url, "cancelled", "cancelled", 0)
            # 플래그 소비 — 안 지우면 같은 곡(동일 task_id) 재추가가 즉시 실패
            with RUNNING_LOCK:
                CANCELLED.discard(task_id)
            return
        set_task(task_id, status="error", stage="error",
                 error=str(e).splitlines()[0] if str(e) else "error")
        print(f"[pipeline] {task_id} error: {traceback.format_exc()}", flush=True)
        push_history(task_id, url, "error", "error", 0)
        try:
            import telemetry

            telemetry.post_event("sep_error", {
                "error": f"{type(e).__name__}: {str(e)[:100]}",
                "elapsed_sec": round(time.time() - _t0),
            })
        except Exception:
            pass
        raise


@app.post("/plays")
async def plays_log(payload: dict = Body(...)):
    """연습 기록 — 재생 시작 시 프론트가 1회 호출."""
    vid = str(payload.get("video_id") or "")
    if not vid:
        raise HTTPException(status_code=400, detail="video_id 필요")
    try:
        from db import log_play
        log_play(DATA_DIR, vid, bool(payload.get("sing_mode")), int(payload.get("semitones") or 0), int(payload.get("vocal_level") or 100))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    return {"ok": True}


@app.get("/stats")
async def stats_summary(limit: int = 20):
    """연습 통계 — 곡별 재생 횟수·마지막 재생."""
    try:
        from db import play_stats
        return play_stats(DATA_DIR, limit=limit)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/presets/{video_id}/sing-settings")
async def preset_sing_settings(video_id: str, payload: dict = Body(...)):
    """곡별 싱 설정 저장/해제 — remember=1이면 다음 로드 시 적용."""
    try:
        from db import save_preset_sing_settings
        ok = save_preset_sing_settings(
            DATA_DIR, video_id,
            int(payload.get("semitones") or 0),
            int(payload.get("vocal_level") or 100),
            bool(payload.get("remember")),
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    if not ok:
        raise HTTPException(status_code=404, detail="해당 video_id의 프리셋 없음")
    return {"ok": True}


@app.get("/presets/{video_id}/sing-settings")
async def preset_sing_settings_get(video_id: str):
    try:
        from db import get_preset_sing_settings
        return get_preset_sing_settings(DATA_DIR, video_id) or {}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/status/{task_id}")
async def get_status(task_id: str):
    output_dir, vocals_file, no_vocals_file, video_file = output_paths(task_id)

    # fallback: if someone already created a test_run, allow task_id=test_run
    if task_id == "test_run":
        output_dir = os.path.join(DATA_DIR, "test_run")
        vocals_file = os.path.join(output_dir, "htdemucs", "original", "vocals.wav")
        no_vocals_file = os.path.join(output_dir, "htdemucs", "original", "no_vocals.wav")
        video_file = os.path.join(output_dir, "video.mp4")

    stems = find_stems(output_dir)

    with TASKS_LOCK:
        meta = TASKS.get(task_id, {}).copy()

    # 알 수 없는 task_id: 흔적(진행 메타·스템 파일)이 전혀 없으면 404
    # — 재시작 후 TASKS 휘발로 폴링이 영원히 안 끝나는 문제 방지
    if not stems and not meta and task_id != "test_run":
        raise HTTPException(status_code=404, detail="Unknown task")

    # prefer multi-stem completion if available
    if stems:
        stage = meta.get("stage")

        # If error happened during post-processing/resync, surface it even though audio exists
        if stage == "error":
            rel = os.path.relpath(os.path.join(output_dir, os.environ.get("HOLY_DEMUCS_MODEL", "htdemucs_6s"), "original"), DATA_DIR)
            if not os.path.isdir(os.path.join(DATA_DIR, rel)):
                # fallback to whatever folder we discovered
                # stems paths are absolute; make relative to DATA_DIR for StaticFiles
                rel = os.path.relpath(os.path.dirname(next(iter(stems.values()))), DATA_DIR)

            _err = str(meta.get("error") or "unknown error").splitlines()[0]
            return {
                "status": "error",
                "stage": "error",
                "progress": meta.get("progress", 0),
                "error": _err,
                "stems": {k: f"/audio/{os.path.relpath(v, DATA_DIR)}" for k, v in stems.items()},
                "video": f"/audio/{os.path.basename(output_dir)}/video.mp4" if os.path.exists(video_file) else None,
            }

        # If we have audio but post-processing is still running, keep status=processing.
        if stage and stage != "completed":
            return {
                "status": "processing",
                "stage": stage,
                "progress": meta.get("progress", 0),
                "stems": {k: f"/audio/{os.path.relpath(v, DATA_DIR)}" for k, v in stems.items()},
            }

        return {
            "status": "completed",
            "stage": meta.get("stage", "completed"),
            "progress": meta.get("progress", 100),
            "stems": {k: f"/audio/{os.path.relpath(v, DATA_DIR)}" for k, v in stems.items()},
            "video": f"/audio/{os.path.basename(output_dir)}/video.mp4" if os.path.exists(video_file) else None,
        }

    if meta.get("stage") == "error":
        _err = str(meta.get("error") or "unknown error").splitlines()[0]
        return {
            "status": "error",
            "stage": "error",
            "progress": meta.get("progress", 0),
            "error": _err,
            "stems": {},
            "video": None,
        }

    return {
        "status": "processing",
        "stage": meta.get("stage", "processing"),
        "progress": meta.get("progress", 0),
    }

@app.get("/progress/{task_id}")
async def progress_stream(task_id: str, request: Request):
    """SSE 진행률 푸시 — 0.5s 간격으로 작업 상태 전송, completed/error 시 스트림 종료."""
    import asyncio
    import json as _json
    from fastapi.responses import StreamingResponse

    async def _gen():
        last_key = None
        for _ in range(1200):  # 최대 10분
            if await request.is_disconnected():
                return
            with TASKS_LOCK:
                st = dict(TASKS.get(task_id, {}))
            if not st:
                yield f"data: {_json.dumps({'status': 'notfound'}, ensure_ascii=False)}\n\n"
                return
            key = (st.get("status"), st.get("stage"), st.get("progress"))
            if key != last_key:
                last_key = key
                yield f"data: {_json.dumps(st, ensure_ascii=False, default=str)}\n\n"
            if st.get("status") in ("completed", "error", "failed"):
                return
            await asyncio.sleep(0.5)

    return StreamingResponse(
        _gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )


@app.get("/meta/{video_id}")
async def meta(video_id: str):
    """Basic metadata (title/artist/album cover) from YouTube Music."""
    try:
        wp = await run_in_threadpool(YTM.get_watch_playlist, video_id)
        if not wp.get("tracks"):
            raise HTTPException(status_code=404, detail="No track metadata")
        t = wp["tracks"][0]
        thumbs = t.get("thumbnail") or []
        cover = None
        if thumbs:
            # pick largest
            cover = sorted(thumbs, key=lambda x: (x.get("width", 0), x.get("height", 0)))[-1].get("url")
        artist = None
        if t.get("artists"):
            artist = t["artists"][0].get("name")
        return {
            "video_id": video_id,
            "title": t.get("title"),
            "artist": artist,
            "cover_url": cover,
        }
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=404, detail=f"No metadata available: {e}")


@app.get("/yt/search")
async def yt_search(q: str = "", limit: int = 12):
    """YouTube 검색 (yt-dlp ytsearch — 브라우저/확장 불필요)."""
    q = (q or "").strip()
    if not q:
        raise HTTPException(status_code=400, detail="empty query")
    limit = max(1, min(25, limit))

    cmd = [
        sys.executable, "-m", "yt_dlp",
        f"ytsearch{limit}:{q}",
        "--flat-playlist", "-J", "--no-check-certificate",
    ]
    cfb = os.environ.get("HOLY_YTDLP_COOKIES_FROM_BROWSER", "").strip()
    if cfb:
        cmd += ["--cookies-from-browser", cfb]

    def _run():
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            out, _e = proc.communicate(timeout=90)
            return proc.returncode, out
        except subprocess.TimeoutExpired:
            # 자식 프로세스 잔류 방지 — kill 후 정리
            proc.kill()
            proc.communicate()
            raise subprocess.TimeoutExpired(cmd, 90)

    try:
        rc, out_b = await run_in_threadpool(_run)
    except subprocess.TimeoutExpired:
        raise HTTPException(status_code=504, detail="search timeout")

    if rc != 0 or not out_b:
        detail = (out_b or b"").decode(errors="ignore")[-200:] or "search failed"
        raise HTTPException(status_code=500, detail=detail)

    try:
        data = json.loads(out_b.decode(errors="ignore"))
    except Exception:
        raise HTTPException(status_code=500, detail="invalid yt-dlp output")

    results = []
    for e in data.get("entries") or []:
        vid = e.get("id")
        if not vid:
            continue
        thumbs = e.get("thumbnails") or []
        thumb = None
        if thumbs:
            thumb = (thumbs[-1] or {}).get("url")
        results.append({
            "id": vid,
            "url": f"https://www.youtube.com/watch?v={vid}",
            "title": e.get("title"),
            "duration": e.get("duration"),
            "uploader": e.get("uploader") or e.get("channel"),
            "thumbnail": thumb or f"https://i.ytimg.com/vi/{vid}/mqdefault.jpg",
        })
    return {"results": results}


@app.get("/jobs")
async def jobs():
    """Unified jobs view: current + queue + recent."""
    with QUEUE_LOCK:
        q_items = [{"task_id": t[2], "url": t[0]} for t in list(QUEUE)]
        cur = CURRENT

    # attach task meta if present
    def meta_for(tid: str):
        with TASKS_LOCK:
            return TASKS.get(tid, {}).copy()

    current = None
    if cur and cur.get("task_id"):
        tid = cur.get("task_id")
        m = meta_for(tid)
        current = {**cur, **m}

    queue = []
    for it in q_items:
        tid = it["task_id"]
        m = meta_for(tid)
        queue.append({**it, **m})

    recent = list(JOB_HISTORY)
    return {"current": current, "queue": queue, "recent": recent}


@app.post("/jobs/{task_id}/cancel")
async def cancel_job(task_id: str):
    """Best-effort cancel: remove from queue and/or terminate running proc."""
    CANCELLED.add(task_id)

    removed = False
    with QUEUE_COND:
        kept = deque([x for x in QUEUE if x[2] != task_id])
        removed = len(kept) != len(QUEUE)
        QUEUE.clear()
        QUEUE.extend(kept)

    # terminate process if running
    with RUNNING_LOCK:
        proc = RUNNING_PROCS.get(task_id)
    if proc is not None:
        try:
            proc.terminate()
        except Exception:
            pass

    set_task(task_id, status="cancelled", stage="cancelled", progress=0, error="cancelled")
    return {"ok": True, "removed_from_queue": removed}


@app.post("/queue/{video_id}/cancel")
async def cancel_queue_item(video_id: str):
    """큐 항목 취소 (video_id 기반 — 실행 중 항목도 가능).
    대기 중이면 큐에서 제거, 실행 중이면 내부 task_id를 역조회해 취소 플래그+프로세스 종료."""
    from queue_system import queue_find, queue_active_task_id, queue_update

    item = queue_find(video_id)
    if item is None:
        raise HTTPException(status_code=404, detail="not in queue")

    # 대기 중이거나 에러/완료 상태면 큐에서 제거만
    if item.get("status") == "queued":
        removed = queue_remove(video_id)
        return {"ok": True, "removed_from_queue": removed, "cancelled_running": False}

    # 실행 중 → 내부 task_id 역조회 후 기존 취소 경로 재사용
    tid = queue_active_task_id(video_id)
    if not tid:
        # task_id가 아직 없(거나 이미 끝남) — 큐 상태만 error로
        queue_update(video_id, status="error", error="cancelled")
        return {"ok": True, "removed_from_queue": False, "cancelled_running": False}

    await cancel_job(tid)
    queue_update(video_id, status="error", stage="cancelled", error="cancelled")
    return {"ok": True, "removed_from_queue": False, "cancelled_running": True}


@app.get("/tracks")
async def library(limit: int = 50):
    """List cached tracks (for UI). /library는 SPA 라이브러리 페이지에 양보."""
    items = list_tracks(DATA_DIR, limit=limit)
    # keep response small
    out = []
    for it in items:
        out.append({
            "video_id": it.get("video_id"),
            "source_url": it.get("source_url"),
            "task_id": it.get("task_id"),
            "title": it.get("title"),
            "artist": it.get("artist"),
            "cover_url": it.get("cover_url"),
            "updated_at": it.get("updated_at"),
        })
    return {"items": out}


# -----------------------------
# Presets (library for UI)
# -----------------------------

@app.get("/presets")
async def presets(limit: int = 100, sort: str = "recent", q: str = ""):
    if q.strip():
        from db import search_presets
        # 서버 검색 — 이름/제목/video_id/URL/가사·코드 본문 (한국어 substring 지원)
        items = search_presets(DATA_DIR, q.strip(), limit=max(limit, 200))
    else:
        items = list_presets(DATA_DIR, limit=limit)

    # Sort options: recent (default), bpm_asc, bpm_desc, key_asc, key_desc
    if sort == "bpm_asc":
        items = sorted(items, key=lambda x: (x.get("bpm") is None, float(x.get("bpm") or 0)))
    elif sort == "bpm_desc":
        items = sorted(items, key=lambda x: (x.get("bpm") is None, -float(x.get("bpm") or 0)))
    elif sort in ("key_asc", "key_desc"):
        order = {"C": 0, "C#": 1, "D": 2, "D#": 3, "E": 4, "F": 5, "F#": 6, "G": 7, "G#": 8, "A": 9, "A#": 10, "B": 11}

        def key_tuple(x):
            tonic = x.get("key_tonic")
            mode = x.get("key_mode")
            # mode order: major first, then minor
            mo = 0 if str(mode) == "major" else 1 if str(mode) == "minor" else 2
            to = order.get(str(tonic), 99)
            missing = tonic is None or mode is None
            return (missing, to, mo)

        items = sorted(items, key=key_tuple, reverse=(sort == "key_desc"))
    # else: keep DB order (updated_at desc)

    out = []

    # oEmbed 실패 쿨다운 — 오프라인/느린 네트워크에서 매 폴링마다 10s 타임아웃 재시도로 /presets가 멈추는 것 방지
    global _oembed_fail_cooldown
    if "_oembed_fail_cooldown" not in globals():
        _oembed_fail_cooldown = {}
    _OE_COOLDOWN = 600.0

    async def fetch_oembed(vid: str):
        try:
            import aiohttp

            canonical = f"https://www.youtube.com/watch?v={vid}"
            url = f"https://www.youtube.com/oembed?url={canonical}&format=json"
            async with aiohttp.ClientSession() as session:
                async with session.get(url, timeout=aiohttp.ClientTimeout(total=10)) as resp:
                    if resp.status != 200:
                        return None
                    return await resp.json()
        except Exception:
            return None

    # quick lookup of queue/current status by task_id — queue_system 항목도 병합 (배지 오표시 방지)
    with QUEUE_LOCK:
        q_tids = {t[2] for t in list(QUEUE)}
        cur_tid = (CURRENT or {}).get("task_id") if CURRENT else None
    try:
        from queue_system import queue_list
        for t in (queue_list() or []):
            try:
                if t.get("task_id"):
                    q_tids.add(t["task_id"])
            except Exception:
                pass
    except Exception:
        pass

    for it in items:
        vid = it.get("video_id")

        # Fill missing title/thumbnail via YouTube oEmbed (best-effort), and persist to DB.
        if vid and (not it.get("title") or not it.get("thumbnail_url")):
            last_fail = _oembed_fail_cooldown.get(str(vid))
            if last_fail is not None and time.time() - last_fail < _OE_COOLDOWN:
                oe = None  # 최근 실패 — 이번 폴링에서는 재시도하지 않음
            else:
                oe = await fetch_oembed(str(vid))
            if oe:
                new_title = (oe.get("title") or "").strip() or None
                new_thumb = (oe.get("thumbnail_url") or "").strip() or None
                if new_title and not it.get("title"):
                    it["title"] = new_title
                if new_thumb and not it.get("thumbnail_url"):
                    it["thumbnail_url"] = new_thumb

                try:
                    upsert_preset(
                        DATA_DIR,
                        id=it.get("id"),
                        name=it.get("name") or (it.get("title") or str(vid)),
                        source_url=it.get("source_url") or canonical_watch_url(str(vid)),
                        video_id=str(vid),
                        title=it.get("title"),
                        thumbnail_url=it.get("thumbnail_url"),
                        bpm=it.get("bpm"),
                        semitones=int(it.get("semitones") or 0),
                        master_volume=float(it.get("master_volume") or 1.0),
                        vocal_volume=float(it.get("vocal_volume") or 1.0),
                    )
                except Exception:
                    pass
            else:
                # 실패 기록 — 10분간 재시도 안 함
                _oembed_fail_cooldown[str(vid)] = time.time()

        tid = hashlib.sha1(str(vid).encode("utf-8")).hexdigest()[:16] if vid else None
        video_path = os.path.join(DATA_DIR, str(tid), "video.mp4") if tid else ""

        meta = {}
        if tid:
            with TASKS_LOCK:
                meta = TASKS.get(tid, {}).copy()

        stage = meta.get("stage")
        progress = meta.get("progress")
        status = meta.get("status")

        out.append(
            {
                **it,
                "task_id": tid,
                "video_ready": bool(tid and os.path.exists(video_path)),
                # 가사/코드 보유 여부 배지용 (본문은 /lyrics API로 별도 로드)
                "has_lyrics": bool(it.get("lyrics_lrc")),
                "has_chords": bool(it.get("chords_lrc")),
                "job": {
                    "status": status,
                    "stage": stage,
                    "progress": progress,
                    "is_current": bool(tid and cur_tid and tid == cur_tid),
                    "is_queued": bool(tid and tid in q_tids),
                },
            }
        )

    # 라이브러리 카드 배지용 재생 횟수 첨부
    try:
        from db import play_counts_map
        pcm = play_counts_map(DATA_DIR)
        for it in items:
            vid = str(it.get("video_id") or "")
            if vid in pcm:
                it["play_count"] = pcm[vid]["plays"]
                it["last_played"] = pcm[vid]["last_played"]
    except Exception:
        pass
    return {"items": out}


@app.get("/presets/{preset_id}")
async def presets_get_one(preset_id: str):
    try:
        from preset_endpoints import get_preset_or_404

        return {"ok": True, "item": get_preset_or_404(DATA_DIR, preset_id)}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"preset lookup failed: {e}")


@app.get("/presets/{preset_id}/chords_btc")
async def presets_chords_btc(preset_id: str):
    """BTC(사전학습 트랜스포머) 전곡 코드 타임라인 사이드카 — 오프라인 분석 결과가 있을 때만."""
    import hashlib
    import json

    tid = hashlib.sha1(preset_id.encode()).hexdigest()[:16]
    path = os.path.join(DATA_DIR, tid, "chords_btc.json")
    if not os.path.exists(path):
        raise HTTPException(status_code=404, detail="no btc timeline for this preset")
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"btc timeline read failed: {e}")


@app.post("/library/import")
async def library_import(payload: dict = Body(default={})):  # noqa: B008
    """공유 .pmd 항목 병합 — video_id 기준 중복 방지, 빈 필드만 채움(기존 값 미덮음)."""
    items = payload.get("items")
    if not isinstance(items, list) or not items:
        raise HTTPException(status_code=400, detail="items (list) required")
    if len(items) > 500:
        raise HTTPException(status_code=400, detail="too many items (max 500)")
    report = import_library_items(DATA_DIR, items)
    summary = {"created": 0, "updated": 0, "unchanged": 0, "skipped": 0}
    for r in report:
        summary[r["action"]] = summary.get(r["action"], 0) + 1
    return {"ok": True, "summary": summary, "report": report}


@app.post("/presets")
async def presets_upsert(p: PresetIn):
    upsert_preset(
        DATA_DIR,
        id=p.id,
        name=p.name,
        source_url=p.source_url,
        video_id=p.video_id,
        title=p.title,
        thumbnail_url=p.thumbnail_url,
        bpm=p.bpm,
        key_tonic=p.key_tonic,
        key_mode=p.key_mode,
        semitones=p.semitones,
        master_volume=p.master_volume,
        vocal_volume=p.vocal_volume,
    )
    return {"ok": True}


@app.post("/presets/{preset_id}/meta")
async def presets_meta(
    preset_id: str,
    payload: dict = Body(default={}),  # noqa: B008
):
    """Patch preset metadata without overwriting the user-defined name."""
    try:
        from presets_meta import update_preset_meta

        bpm = payload.get("bpm")
        key_tonic = payload.get("key_tonic")
        key_mode = payload.get("key_mode")
        title = payload.get("title")
        thumbnail_url = payload.get("thumbnail_url")

        update_preset_meta(
            DATA_DIR,
            id=preset_id,
            bpm=float(bpm) if bpm is not None else None,
            key_tonic=str(key_tonic) if key_tonic is not None else None,
            key_mode=str(key_mode) if key_mode is not None else None,
            title=str(title) if title is not None else None,
            thumbnail_url=str(thumbnail_url) if thumbnail_url is not None else None,
        )
        return {"ok": True}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"meta update failed: {e}")


@app.post("/bpm/{task_id}/detect")
async def bpm_detect(task_id: str):
    out_dir, _v, _m, _video = output_paths(task_id)
    stems = find_stems(out_dir)
    if not stems:
        raise HTTPException(status_code=404, detail="Stems not ready")

    # Prefer drums stem for detection
    wav = stems.get("drums") or stems.get("other") or stems.get("vocals")
    if not wav:
        raise HTTPException(status_code=404, detail="No stem available")

    source = "drums" if stems.get("drums") else ("other" if stems.get("other") else "vocals")

    try:
        from bpm_detect import detect_bpm_and_offset_from_wav

        bpm, start_offset = await run_in_threadpool(detect_bpm_and_offset_from_wav, wav)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"BPM detect failed: {e}")

    if bpm is None:
        raise HTTPException(status_code=422, detail="Could not detect BPM")

    return {"ok": True, "bpm": bpm, "source": source, "start_offset": start_offset}


@app.post("/key/{task_id}/detect")
async def key_detect(task_id: str):
    out_dir, _v, _m, _video = output_paths(task_id)
    stems = find_stems(out_dir)
    if not stems:
        raise HTTPException(status_code=404, detail="Stems not ready")

    # Prefer harmonic content: other/piano/guitar, avoid drums
    wav = stems.get("other") or stems.get("piano") or stems.get("guitar") or stems.get("vocals")
    if not wav:
        raise HTTPException(status_code=404, detail="No stem available")

    source = "other" if stems.get("other") else ("piano" if stems.get("piano") else ("guitar" if stems.get("guitar") else "vocals"))

    try:
        from key_detect import detect_key_from_wav

        res = await run_in_threadpool(detect_key_from_wav, wav)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Key detect failed: {e}")

    if not res:
        raise HTTPException(status_code=422, detail="Could not detect key")

    tonic, mode, conf = res
    return {"ok": True, "tonic": tonic, "mode": mode, "confidence": conf, "source": source}


@app.post("/export/{task_id}")
async def export_mix(task_id: str, payload: dict = Body(default={})):  # noqa: B008
    """Export current mix settings to an mp3 and return a URL under /audio.

    Payload example:
      {
        "mode": {"kind":"master"} | {"kind":"vocal"} | {"kind":"instrument","instrument":"drums"},
        "masterVolume": 100,
        "instrumentalMaster": 100,
        "stemVolumes": {"vocals":100, "drums":100, ...},
        "focusVol": 100,
        "otherInstVol": 100,
        "vocalsVol": 100,
        "instrumentsVol": 100,
        "semitones": 0            # 적용중이면 transposed stems로 믹스 (선택)
      }
    """
    out_dir, _v, _m, _video = output_paths(task_id)
    stems = find_stems(out_dir)
    if not stems:
        raise HTTPException(status_code=404, detail="Stems not ready")

    # transpose 적용 중이면 transposed stems 사용 (Export가 화면과 동일한 키로 나가도록)
    try:
        semitones = int(payload.get("semitones", 0) or 0)
    except (TypeError, ValueError):
        semitones = 0
    if semitones:
        stems = resolve_export_stems(task_id, semitones)

    mode = payload.get("mode") or {"kind": "master"}
    kind = str(mode.get("kind") or "master")
    instrument = str(mode.get("instrument") or "")

    gains = compute_gains(payload, list(stems.keys()))

    # Output path (stable for same mode)
    safe_kind = kind.replace("/", "_")
    safe_inst = instrument.replace("/", "_")
    tag = safe_kind + (f"_{safe_inst}" if safe_inst else "")
    export_dir = os.path.join(DATA_DIR, task_id, "exports")
    out_mp3 = os.path.join(export_dir, f"mix_{tag}.mp3")

    try:
        from export_mix import mixdown_to_mp3

        # 인코딩은 스레드풀로(이벤트 루프 보호) + 임시파일 원자 교체(동시요청·중단 대비)
        import uuid as _uuid
        tmp_mp3 = f"{out_mp3}.tmp{os.getpid()}-{_uuid.uuid4().hex[:8]}"
        try:
            await run_in_threadpool(mixdown_to_mp3, stems, gains, tmp_mp3)
            os.replace(tmp_mp3, out_mp3)
        finally:
            if os.path.exists(tmp_mp3):
                try:
                    os.remove(tmp_mp3)
                except OSError:
                    pass
    except subprocess.CalledProcessError as e:
        raise HTTPException(status_code=500, detail=f"ffmpeg failed: {e}")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"export failed: {e}")

    return {"ok": True, "mp3": f"/audio/{task_id}/exports/mix_{tag}.mp3"}


# -----------------------------
# Export Video — 영상 + 믹스 오디오 + 코드/가사 자막 번인 (백그라운드 작업 + 진행률 폴링)
# -----------------------------
_video_export_jobs: dict[str, dict] = {}
_VIDEO_EXPORT_LOCK = threading.Lock()  # 동시 POST로 ffmpeg 2개 뜨는 race 방지


def compute_gains(payload: dict, stem_names: list[str]) -> dict[str, float]:
    """Export MP3 / Export Video 공통 — 믹스 페이로드 → 스템별 linear gain."""
    mode = payload.get("mode") or {"kind": "master"}
    kind = str(mode.get("kind") or "master")
    instrument = str(mode.get("instrument") or "")

    master = float(payload.get("masterVolume", 100)) / 100.0
    master = max(0.0, min(1.0, master))

    gains: dict[str, float] = {}

    if kind == "master":
        inst_master = float(payload.get("instrumentalMaster", 100)) / 100.0
        inst_master = max(0.0, min(1.0, inst_master))
        stem_vols = payload.get("stemVolumes") or {}
        for nm in stem_names:
            sv = float(stem_vols.get(nm, 100)) / 100.0
            sv = max(0.0, min(1.0, sv))
            if nm == "vocals":
                gains[nm] = master * sv
            else:
                gains[nm] = master * inst_master * sv

    elif kind == "vocal":
        vocals_vol = max(0.0, min(1.0, float(payload.get("vocalsVol", 100)) / 100.0))
        inst_vol = max(0.0, min(1.0, float(payload.get("instrumentsVol", 100)) / 100.0))
        for nm in stem_names:
            if nm == "vocals":
                gains[nm] = master * vocals_vol
            else:
                gains[nm] = master * inst_vol

    elif kind == "instrument":
        focus_vol = max(0.0, min(1.0, float(payload.get("focusVol", 100)) / 100.0))
        other_vol = max(0.0, min(1.0, float(payload.get("otherInstVol", 100)) / 100.0))
        vocals_vol = max(0.0, min(1.0, float(payload.get("vocalsVol", 100)) / 100.0))
        for nm in stem_names:
            if nm == "vocals":
                gains[nm] = master * vocals_vol
            elif instrument and nm == instrument:
                gains[nm] = master * focus_vol
            else:
                gains[nm] = master * other_vol
    else:
        raise HTTPException(status_code=400, detail="Invalid mode")

    return gains


def resolve_export_stems(task_id: str, semitones: int) -> dict[str, str]:
    """transpose 적용 상태의 stems 경로 반환 (transpose_{+n}/ 폴더, drums는 원본 유지)."""
    out_dir, _v, _m, _video = output_paths(task_id)
    base = find_stems(out_dir)
    if not base:
        raise HTTPException(status_code=404, detail="Stems not ready")
    if semitones == 0:
        return base

    tr_dir = transposed_stems_dir(task_id, semitones)
    resolved: dict[str, str] = {}
    missing: list[str] = []
    for name, src in base.items():
        if name == "drums":
            resolved[name] = src  # 드럼은 무피치 — 원본 유지 (transpose_stems와 동일)
            continue
        dst = os.path.join(tr_dir, f"{name}{os.path.splitext(src)[1]}")
        if os.path.exists(dst) and os.path.getsize(dst) > 1024:
            resolved[name] = dst
        else:
            missing.append(name)
    if missing:
        raise HTTPException(
            status_code=409,
            detail=f"Transposed stems not ready: {', '.join(missing)}. Apply transpose first.",
        )
    return resolved


def _video_id_for_task(task_id: str) -> Optional[str]:
    """task_id(=sha1(video_id)[:16]) → video_id 역탐색 (presets.source_url 기반)."""
    try:
        for p in list_presets(DATA_DIR, limit=500):
            url = str(p.get("source_url") or "")
            if not url:
                continue
            vid = video_id_from_url(url) or url.strip()
            if hashlib.sha1(vid.encode("utf-8")).hexdigest()[:16] == task_id:
                return str(p.get("id") or vid)
    except Exception:
        pass
    return None


def _run_video_export_job(task_id: str, payload: dict) -> None:
    job = _video_export_jobs[task_id]
    try:
        from export_video import VideoExportCancelled, build_ass, export_video, probe_video

        def _check_cancel():
            if job["cancel"].is_set():
                raise VideoExportCancelled()

        _check_cancel()
        video_file = os.path.join(DATA_DIR, task_id, "video.mp4")
        if not os.path.exists(video_file):
            raise RuntimeError("Video file not found for this track")

        # stems (transpose 반영)
        stems = resolve_export_stems(task_id, int(payload.get("semitones", 0) or 0))
        gains = compute_gains(payload, list(stems.keys()))

        # 가사/코드 (저장된 것; 없으면 각각 생략)
        chord_lines: list[dict] = []
        lyric_lines: list[dict] = []
        vid = _video_id_for_task(task_id)
        if vid:
            try:
                text = load_lrc(DATA_DIR, vid)
                if text:
                    parsed = parse_lrc(text)
                    off = int(parsed["meta"].get("offset", 0) or 0) / 1000.0
                    lyric_lines = [
                        {"time": float(ln["time"]) + off, "text": ln.get("text", "")}
                        for ln in (parsed.get("lines") or [])
                    ]
            except Exception:
                lyric_lines = []
            try:
                text = load_chords(DATA_DIR, vid)
                if text:
                    parsed = parse_chords(text)
                    off = int(parsed["meta"].get("offset", 0) or 0) / 1000.0
                    chord_lines = [
                        {
                            "time": float(ln["time"]) + off,
                            "chords": [
                                {"time": float(ev["time"]) + off, "text": ev.get("text", "")}
                                for ev in (ln.get("chords") or [])
                            ],
                        }
                        for ln in (parsed.get("lines") or [])
                    ]
            except Exception:
                chord_lines = []

        _check_cancel()
        w, h, dur = probe_video(video_file)
        chord_shift = int(payload.get("semitones", 0) or 0) + int(payload.get("key_adj", 0) or 0)

        # 자막: 가사/코드가 하나라도 있을 때만 생성 (둘 다 없으면 자막 없이 인코딩)
        ass_path = ""
        if chord_lines or lyric_lines:
            ass_text = build_ass(
                width=w,
                height=h,
                chord_lines=chord_lines,
                lyric_lines=lyric_lines,
                chord_shift=chord_shift,
            )
            export_dir = os.path.join(DATA_DIR, task_id, "exports")
            os.makedirs(export_dir, exist_ok=True)
            ass_path = os.path.join(export_dir, "overlay.ass")
            with open(ass_path, "w", encoding="utf-8") as f:
                f.write(ass_text)

        job["stage"] = "encoding"
        export_dir = os.path.join(DATA_DIR, task_id, "exports")
        os.makedirs(export_dir, exist_ok=True)
        out_mp4 = os.path.join(export_dir, "video_mix.mp4")

        def _prog(pct: int):
            job["pct"] = int(pct)

        _check_cancel()
        try:
            export_video(
                video_path=video_file,
                stems=stems,
                gains=gains,
                ass_path=ass_path,
                out_path=out_mp4,
                duration_hint=dur,
                progress_cb=_prog,
                cancel_event=job["cancel"],
                proc_holder=job,
            )
        except VideoExportCancelled:
            try:
                os.remove(out_mp4)  # 부분 인코딩 파일 삭제
            except OSError:
                pass
            job["pct"] = 0
            job["stage"] = "cancelled"
            return

        job["pct"] = 100
        job["stage"] = "done"
        job["out"] = f"/audio/{task_id}/exports/video_mix.mp4"
    except HTTPException as e:
        job["stage"] = "error"
        job["error"] = str(e.detail)
    except Exception as e:
        job["stage"] = "error"
        job["error"] = f"{e}"


@app.post("/export/video/{task_id}")
async def export_video_start(task_id: str, payload: dict = Body(default={})):  # noqa: B008
    """Export Video 시작 (백그라운드). payload: Export MP3와 동일한 믹스 설정 + semitones + key_adj.
    진행률은 GET /export/video/{task_id}/status 로 폴링."""
    out_dir, _v, _m, video_file = output_paths(task_id)
    if not os.path.exists(video_file):
        raise HTTPException(status_code=404, detail="Video not available for this track")
    if not find_stems(out_dir):
        raise HTTPException(status_code=404, detail="Stems not ready")

    with _VIDEO_EXPORT_LOCK:
        cur = _video_export_jobs.get(task_id)
        if cur and cur.get("stage") in ("mixing", "encoding"):
            raise HTTPException(status_code=409, detail="Video export already running")

        # check-then-act race 방지 — 검사와 등록을 잠금 안에서 한 번에
        _video_export_jobs[task_id] = {
            "stage": "mixing",
            "pct": 0,
            "error": None,
            "out": None,
            "cancel": threading.Event(),
            "proc": None,
        }
    thread = threading.Thread(target=_run_video_export_job, args=(task_id, dict(payload or {})), daemon=True)
    thread.start()
    return {"ok": True, "task_id": task_id}


@app.post("/export/video/{task_id}/cancel")
async def export_video_cancel(task_id: str):
    """진행 중인 Export Video 취소. ffmpeg 프로세스 종료 + 부분 파일 삭제됨."""
    job = _video_export_jobs.get(task_id)
    if job is None:
        raise HTTPException(status_code=404, detail="no video export job")
    if job.get("stage") not in ("mixing", "encoding"):
        return {"ok": True, "cancelled": False, "stage": job.get("stage")}  # 이미 종료됨 — 무시

    job["cancel"].set()
    proc = job.get("proc")
    if proc is not None:
        try:
            if proc.poll() is None:
                proc.terminate()
        except Exception:
            pass
    return {"ok": True, "cancelled": True}


@app.get("/export/video/{task_id}/status")
async def export_video_status(task_id: str):
    job = _video_export_jobs.get(task_id)
    if job is None:
        raise HTTPException(status_code=404, detail="no video export job")
    # Event/Popen 객체는 직렬화 불가 — 클라이언트에 필요한 필드만 반환
    return {
        "stage": job.get("stage"),
        "pct": job.get("pct"),
        "error": job.get("error"),
        "out": job.get("out"),
    }


@app.delete("/presets/{preset_id}")
async def presets_delete(preset_id: str):
    """Delete a preset and its associated cached files (video/audio/transpose) if present."""
    deleted = delete_preset(DATA_DIR, preset_id)

    if deleted:
        vid = deleted.get("video_id")
        if vid:
            # remove track DB row too (cached separation)
            try:
                delete_track(DATA_DIR, str(vid))
            except Exception:
                pass

            # move files aside (safer than rm) under data/_deleted
            try:
                task_id = hashlib.sha1(str(vid).encode("utf-8")).hexdigest()[:16]
                src_dir = os.path.join(DATA_DIR, task_id)
                if os.path.exists(src_dir):
                    import time, shutil
                    dst_root = os.path.join(DATA_DIR, "_deleted")
                    os.makedirs(dst_root, exist_ok=True)
                    dst_dir = os.path.join(dst_root, f"{task_id}_{int(time.time())}")
                    shutil.move(src_dir, dst_dir)
            except Exception:
                pass

    return {"ok": True, "deleted": bool(deleted)}


# -----------------------------
# Transpose (offline, cached)
# -----------------------------

def transposed_paths(task_id: str, semitones: int):
    out_dir = os.path.join(DATA_DIR, task_id, f"transpose_{semitones:+d}")
    # 입력이 flac이면 flac으로 출력 (ffmpeg은 확장자로 코덱 결정)
    base_dir, base_v, base_m, _video_file = output_paths(task_id)
    v_ext = os.path.splitext(base_v)[1] or ".flac"
    m_ext = os.path.splitext(base_m)[1] or ".flac"
    vocals = os.path.join(out_dir, f"vocals{v_ext}")
    no_vocals = os.path.join(out_dir, f"no_vocals{m_ext}")
    return out_dir, vocals, no_vocals


def transposed_stems_dir(task_id: str, semitones: int) -> str:
    return os.path.join(DATA_DIR, task_id, f"transpose_{semitones:+d}")


def ensure_transposed(task_id: str, semitones: int):
    base_dir, base_v, base_m, _video_file = output_paths(task_id)
    if not os.path.exists(base_v) or not os.path.exists(base_m):
        raise HTTPException(status_code=404, detail="Base audio not ready")

    out_dir, tv, tm = transposed_paths(task_id, semitones)
    os.makedirs(out_dir, exist_ok=True)

    if (os.path.exists(tv) and os.path.exists(tm)
            and os.path.getsize(tv) > 1024 and os.path.getsize(tm) > 1024):
        return out_dir, tv, tm

    # Pitch factor (2^(n/12))
    factor = 2 ** (float(semitones) / 12.0)
    inv = 1.0 / factor

    import subprocess

    def run(src: str, dst: str):
        # Prefer Rubber Band (R3 engine + formant preservation) for much better quality.
        rb = shutil.which("rubberband") or ""
        if rb:
            # -3 fine engine, -F formant, --centre-focus for stereo, -q quiet
            subprocess.run(
                [
                    rb,
                    "-3",
                    "-F",
                    "--centre-focus",
                    "-q",
                    "-t",
                    "1.0",
                    "-p",
                    str(semitones),
                    src,
                    dst,
                ],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            return

        # Fallback: ffmpeg asetrate+atempo (faster, lower quality)
        # Keep within atempo supported range (0.5-2.0) by chaining if needed
        at = inv
        at_filters = []
        while at < 0.5:
            at_filters.append("atempo=0.5")
            at /= 0.5
        while at > 2.0:
            at_filters.append("atempo=2.0")
            at /= 2.0
        at_filters.append(f"atempo={at:.6f}")

        af = f"asetrate=44100*{factor:.8f},aresample=44100," + ",".join(at_filters)
        subprocess.run(
            [
                ffmpeg_bin(),
                "-y",
                "-i",
                src,
                "-vn",
                "-ar",
                "44100",
                "-af",
                af,
                dst,
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

    run(base_v, tv)
    run(base_m, tm)
    return out_dir, tv, tm


@app.post("/transpose/{task_id}")
async def transpose(task_id: str, semitones: int = 0):
    # UI supports only +/-6 to keep quality reasonable and avoid heavy processing
    if abs(int(semitones)) > 6:
        raise HTTPException(status_code=400, detail="semitones out of range (-6..6)")

    out_dir, _v, _m, video_file = output_paths(task_id)
    base_stems = find_stems(out_dir)

    # Prefer multi-stem transpose when available
    if base_stems:
        if semitones == 0:
            stems_rel = {k: os.path.relpath(v, DATA_DIR) for k, v in base_stems.items()}
        else:
            from transpose_stems import ensure_transposed_stems

            set_task(task_id, status="processing", stage="transposing", progress=0)

            def _prog(p: int):
                set_task(task_id, status="processing", stage="transposing", progress=int(p))

            _od, stems_rel = await run_in_threadpool(
                ensure_transposed_stems,
                data_dir=DATA_DIR,
                task_id=task_id,
                semitones=int(semitones),
                stems=base_stems,
                progress_cb=_prog,
            )

            set_task(task_id, status="completed", stage="completed", progress=100)

        # return as API-style urls
        stems_api = {k: f"/audio/{v}" for k, v in stems_rel.items()}
        return {
            "task_id": task_id,
            "semitones": int(semitones),
            "stems": stems_api,
            "video": f"/audio/{task_id}/video.mp4" if os.path.exists(video_file) else None,
        }

    # Fallback: legacy 2-stem transpose
    if semitones == 0:
        output_dir, vocals_file, no_vocals_file, _video_file = output_paths(task_id)
        if not (os.path.exists(vocals_file) and os.path.exists(no_vocals_file)):
            raise HTTPException(status_code=404, detail="Base audio not ready")
        base = os.path.basename(output_dir)
        return {
            "task_id": task_id,
            "semitones": 0,
            "vocals": f"/audio/{base}/htdemucs/original/{os.path.basename(vocals_file)}",
            "no_vocals": f"/audio/{base}/htdemucs/original/{os.path.basename(no_vocals_file)}",
        }

    # ensure_transposed runs rubberband/ffmpeg and can block; run it off the event loop
    out_dir2, tv, tm = await run_in_threadpool(ensure_transposed, task_id, int(semitones))
    rel = os.path.relpath(out_dir2, DATA_DIR)
    return {
        "task_id": task_id,
        "semitones": int(semitones),
        "vocals": f"/audio/{rel}/{os.path.basename(tv)}",
        "no_vocals": f"/audio/{rel}/{os.path.basename(tm)}",
    }




# -----------------------------
# Lyrics (LRC) — LRCLIB import / manual paste / edit / fetch
# -----------------------------
from lyrics_store import (
    parse_lrc,
    serialize_lrc,
    lrclib_get,
    lrclib_search,
    load_lrc,
    save_lrc,
    lyrics_path,
    lrc_to_yaml,
)
from db import delete_preset_lyrics


@app.get("/lyrics/{video_id}")
async def lyrics_get(video_id: str):
    """저장된 가사 반환. 없으면 404 (프론트는 '가져오기' 버튼 노출)."""
    text = load_lrc(DATA_DIR, video_id)
    if text is None:
        raise HTTPException(status_code=404, detail="no lyrics saved")
    parsed = parse_lrc(text)
    return {
        "video_id": video_id,
        "lrc": text,
        "meta": parsed["meta"],
        "lines": parsed["lines"],
        "offset_ms": int(parsed["meta"].get("offset", 0) or 0),
    }


@app.put("/lyrics/{video_id}")
async def lyrics_put(video_id: str, payload: dict = Body(default={})):  # noqa: B008
    """LRC 텍스트 저장 (직접 붙여넣기 또는 편집). body: {lrc: "..."} 또는 {lines:[...], meta:{...}}"""
    lrc_text = payload.get("lrc")
    if lrc_text is None:
        lines = payload.get("lines")
        if lines is None:
            raise HTTPException(status_code=400, detail="provide 'lrc' or 'lines'")
        lrc_text = serialize_lrc(payload.get("meta") or {}, lines)
    if not str(lrc_text).strip():
        raise HTTPException(status_code=400, detail="empty lyrics")
    save_lrc(DATA_DIR, video_id, str(lrc_text))
    parsed = parse_lrc(str(lrc_text))
    return {
        "ok": True,
        "lines": parsed["lines"],
        "offset_ms": int(parsed["meta"].get("offset", 0) or 0),
    }


@app.delete("/lyrics/{video_id}")
async def lyrics_delete(video_id: str):
    if load_lrc(DATA_DIR, video_id) is None:
        raise HTTPException(status_code=404, detail="no lyrics saved")
    delete_preset_lyrics(DATA_DIR, video_id)
    try:
        os.remove(lyrics_path(DATA_DIR, video_id))  # 구버전 파일 잔존 시 제거
    except FileNotFoundError:
        pass
    return {"ok": True}


# -----------------------------
# Chords (코드악보) — 직접 입력/편집 전용 (외부 DB 없음)
# -----------------------------
from chords_store import parse_chords, serialize_chords, load_chords, save_chords
from db import delete_preset_chords


@app.get("/chords/{video_id}")
async def chords_get(video_id: str):
    """저장된 코드 반환. 없으면 404. lines는 줄 단위 그룹핑: [{time, chords:[{time,text}]}]"""
    text = load_chords(DATA_DIR, video_id)
    if text is None:
        raise HTTPException(status_code=404, detail="no chords saved")
    parsed = parse_chords(text)
    return {
        "video_id": video_id,
        "lrc": text,
        "meta": parsed["meta"],
        "lines": parsed["lines"],
        "offset_ms": int(parsed["meta"].get("offset", 0) or 0),
    }


@app.put("/chords/{video_id}")
async def chords_put(video_id: str, payload: dict = Body(default={})):  # noqa: B008
    """코드 LRC 텍스트 저장. body: {lrc: "..."} 또는 {lines:[...], meta:{...}}"""
    lrc_text = payload.get("lrc")
    if lrc_text is None:
        lines = payload.get("lines")
        if lines is None:
            raise HTTPException(status_code=400, detail="provide 'lrc' or 'lines'")
        lrc_text = serialize_chords(payload.get("meta") or {}, lines)
    if not str(lrc_text).strip():
        raise HTTPException(status_code=400, detail="empty chords")
    save_chords(DATA_DIR, video_id, str(lrc_text))
    parsed = parse_chords(str(lrc_text))
    return {
        "ok": True,
        "lines": parsed["lines"],
        "offset_ms": int(parsed["meta"].get("offset", 0) or 0),
    }


@app.delete("/chords/{video_id}")
async def chords_delete(video_id: str):
    if load_chords(DATA_DIR, video_id) is None:
        raise HTTPException(status_code=404, detail="no chords saved")
    delete_preset_chords(DATA_DIR, video_id)
    return {"ok": True}


@app.post("/lyrics/{video_id}/stamp")
async def lyrics_stamp(video_id: str, payload: dict = Body(default={})):  # noqa: B008
    """빈 스탬프 찍기 — 재생 중 현재 위치의 타임스탬프를 기록.

    body: {position_sec: 83.4}  (프론트에서 현재 재생 위치 전달)
    동작: 저장된 LRC에(없으면 새로 생성) `[mm:ss.xx]` 빈 줄을 시간순으로 추가.
    나중에 편집기에서 해당 줄에 텍스트를 채워 넣는 수동 싱크 워크플로용.
    """
    pos = payload.get("position_sec")
    if pos is None:
        raise HTTPException(status_code=400, detail="position_sec required")
    try:
        t = max(0.0, float(pos))
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="position_sec must be a number")

    text = load_lrc(DATA_DIR, video_id) or ""
    parsed = parse_lrc(text)  # 메타(offset 등)와 기존 줄 모두 보존
    parsed["lines"].append({"time": round(t, 3), "text": ""})
    parsed["lines"].sort(key=lambda x: x["time"])

    new_text = serialize_lrc(parsed["meta"], parsed["lines"])
    save_lrc(DATA_DIR, video_id, new_text)
    mm = int(t // 60)
    ss = t - mm * 60
    return {
        "ok": True,
        "stamp": f"[{mm:02d}:{ss:05.2f}]",
        "total_lines": len(parsed["lines"]),
        "empty_stamps": sum(1 for ln in parsed["lines"] if not ln["text"]),
        "lines": parsed["lines"],
        "offset_ms": int(parsed["meta"].get("offset", 0) or 0),
        "lrc": new_text,
    }


@app.post("/lyrics/{video_id}/import")
async def lyrics_import(video_id: str, payload: dict = Body(default={})):  # noqa: B008
    """LRCLIB에서 가져오기.

    body:
      {title, artist, duration?}  → 정확 매칭(/api/get) 시도 → 실패 시 검색 결과 목록 반환
      {candidate_id}              → 검색 결과에서 선택해 저장
      {q}                         → 자유 검색
    반환:
      saved: true  → 저장 완료 (lines 포함)
      candidates: [...]  → 매칭 실패, 사용자 선택 필요
    """
    title = (payload.get("title") or "").strip()
    artist = (payload.get("artist") or "").strip()
    duration = payload.get("duration")
    q = (payload.get("q") or "").strip()
    candidate_id = payload.get("candidate_id")

    def _save_from(rec: dict) -> dict:
        sl = rec.get("syncedLyrics")
        if not sl:
            raise HTTPException(status_code=422, detail="이 후보에는 동기화 가사가 없습니다 (일반 가사만 있음)")
        if candidate_id or payload.get("force_save"):
            # 검색 결과의 LRC는 헤더 태그 없는 경우가 많아 메타 보강
            sl = f"[ti:{rec.get('trackName','')}]\n[ar:{rec.get('artistName','')}]\n" + sl
        save_lrc(DATA_DIR, video_id, sl)
        parsed = parse_lrc(sl)
        return {"ok": True, "saved": True, "lines": parsed["lines"],
                "offset_ms": int(parsed["meta"].get("offset", 0) or 0),
                "source": {"id": rec.get("id"), "artist": rec.get("artistName"), "title": rec.get("trackName"), "duration": rec.get("duration")}}

    # 1) 후보 선택 저장
    if candidate_id:
        cands = lrclib_search(q=q) if q else lrclib_search(artist=artist, title=title)
        for rec in cands:
            if str(rec.get("id")) == str(candidate_id):
                return _save_from(rec)
        raise HTTPException(status_code=404, detail="candidate not found (search again)")

    # 2) 정확 매칭 (duration 있을 때 유리)
    if title and artist:
        try:
            rec = lrclib_get(artist=artist, title=title, duration=float(duration) if duration else None)
        except Exception:
            rec = None
        if rec and rec.get("syncedLyrics"):
            return _save_from(rec)

    # 3) 검색 후보 목록 반환
    try:
        cands = lrclib_search(artist=artist, title=title, q=q) if (artist or title or q) else []
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"LRCLIB 검색 실패: {e}")

    def _brief(rec: dict) -> dict:
        return {
            "id": rec.get("id"),
            "artist": rec.get("artistName"),
            "title": rec.get("trackName"),
            "album": rec.get("albumName"),
            "duration": rec.get("duration"),
            "synced": bool(rec.get("syncedLyrics")),
            "word_sync": bool(rec.get("hasWordSync")),
            "preview": ((rec.get("syncedLyrics") or rec.get("plainLyrics") or "").splitlines() or [""])[0][:80],
        }

    return {"saved": False, "candidates": [_brief(r) for r in cands[:10]]}


@app.get("/lyrics/{video_id}/yaml")
async def lyrics_yaml(video_id: str):
    """LRCLIB lyricsfile 호환 YAML로 내보내기 (향후 chord 확장 대비)."""
    text = load_lrc(DATA_DIR, video_id)
    if text is None:
        raise HTTPException(status_code=404, detail="no lyrics saved")
    parsed = parse_lrc(text)
    from fastapi.responses import PlainTextResponse
    return PlainTextResponse(
        lrc_to_yaml(parsed["lines"], parsed["meta"]),
        media_type="application/x-yaml",
    )


# -----------------------------
# Self-update (앱 내 원클릭 업데이트 — 곡 데이터·venv 보존, v1.7.0)
# -----------------------------
try:
    import updater as _updater
except ImportError:  # 개발 환경에서 모듈 누락 시에도 서버 전체는 살아있어야 한다
    _updater = None


# ---------- 텔레메트리(옵트인) + 진단 내보내기 ----------
# /update/status는 파일 하단의 통합 핸들러 하나만 정의 (버전 + 업데이트 진행 상태 병합)



# ---------- 저장 위치 폴더 선택기 (OS 네이티브 다이얼로그) ----------
@app.post("/settings/pick-folder")
async def settings_pick_folder():
    """OS 기본 폴더 선택 창을 띄우고 절대 경로를 반환. 유저가 타이핑 없이 클릭만으로 지정."""

    def _pick() -> str:
        try:
            if sys.platform == "darwin":
                r = subprocess.run(
                    ["osascript", "-e",
                     'POSIX path of (choose folder with prompt "데이터 저장 폴더 선택")'],
                    capture_output=True, timeout=600,
                    text=True, encoding="utf-8", errors="replace",
                )
                return r.stdout.strip().rstrip("/") if r.returncode == 0 else ""
            if sys.platform == "win32":
                CREATE_NO_WINDOW = 0x08000000
                ps = (
                    "Add-Type -AssemblyName System.Windows.Forms | Out-Null; "
                    "$f = New-Object System.Windows.Forms.FolderBrowserDialog; "
                    "$f.Description = '데이터 저장 폴더 선택'; "
                    "if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { $f.SelectedPath }"
                )
                r = subprocess.run(
                    ["powershell", "-STA", "-NoProfile", "-Command", ps],
                    capture_output=True, timeout=600, creationflags=CREATE_NO_WINDOW,
                    text=True, encoding="utf-8", errors="replace",
                )
                return r.stdout.strip()
            return ""
        except Exception:
            return ""

    path = await run_in_threadpool(_pick)
    return {"path": path}


# ---------- Sing Mode 전역 상태 (셸 폴링용 — 네이티브 전체화면 제어) ----------
_SING_MODE_FILE = os.path.join(DATA_DIR, "sing_mode.json")


def _read_sing_mode() -> bool:
    try:
        with open(_SING_MODE_FILE, "r", encoding="utf-8") as f:
            return bool(json.load(f).get("on", False))
    except Exception:
        return False


@app.get("/settings/sing-mode")
def settings_sing_mode_get():
    return {"on": _read_sing_mode()}


@app.post("/client-log")
def client_log(entry: dict = Body(...)):
    """클라이언트(JS) 예외 로그 수집 — standalone/브라우저 어디서든. 5MB 로테이션."""
    try:
        log_path = os.path.join(DATA_DIR, "client_errors.log")
        try:
            if os.path.exists(log_path) and os.path.getsize(log_path) > 5 * 1024 * 1024:
                os.replace(log_path, log_path + ".1")
        except OSError:
            pass
        line = json.dumps(
            {"ts": entry.get("ts", ""), "kind": entry.get("kind", ""), "msg": entry.get("msg", ""), "url": entry.get("url", "")},
            ensure_ascii=False,
        )
        with open(log_path, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass
    return {"ok": True}


@app.post("/settings/sing-mode-shell")
def settings_sing_mode_shell(request: Request, v: int = 0):
    """standalone 셸 전용: 셸의 자기 웹뷰(localStorage)에서 프로브한 싱 모드 상태 기록.
    같은 머신의 다른 브라우저 탭이 이 값을 덮어쓰지 않도록 별도 파일 사용."""
    try:
        host = request.client.host if request.client else ""
        if host in ("127.0.0.1", "localhost", "::1"):
            with open(os.path.join(DATA_DIR, "sing_mode_shell.json"), "w", encoding="utf-8") as f:
                json.dump({"on": bool(v)}, f)
    except Exception:
        pass
    return {"ok": True}


@app.get("/settings/sing-mode-shell")
def settings_sing_mode_shell_get():
    try:
        with open(os.path.join(DATA_DIR, "sing_mode_shell.json"), "r", encoding="utf-8") as f:
            return {"on": bool(json.load(f).get("on", False))}
    except Exception:
        return {"on": False}


@app.post("/settings/sing-mode")
def settings_sing_mode_set(request: Request, on: bool = Body(..., embed=True)):
    """Sing Mode 상태 저장. 셸 전체화면은 '로컬(127.0.0.1) 클라이언트'의 상태만 따름 —
    원격 브라우저의 싱 모드가 셸 창 상태를 뒤집는 cross-device 충돌 방지."""
    try:
        host = request.client.host if request.client else ""
        if host in ("127.0.0.1", "localhost", "::1"):
            with open(_SING_MODE_FILE, "w", encoding="utf-8") as f:
                json.dump({"on": bool(on)}, f)
    except Exception:
        pass
    return {"on": _read_sing_mode()}


@app.get("/settings/telemetry")
def settings_telemetry_get():
    try:
        import telemetry

        return {"enabled": telemetry.telemetry_enabled(), "configured": bool(telemetry.telemetry_url())}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


class TelemetryIn(BaseModel):
    enabled: bool
    url: str | None = None


@app.post("/settings/telemetry")
def settings_telemetry_set(payload: TelemetryIn):
    try:
        import telemetry

        telemetry.set_telemetry(payload.enabled, payload.url)
        return {"enabled": telemetry.telemetry_enabled(), "configured": bool(telemetry.telemetry_url())}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/settings/diagnostics")
def settings_diagnostics():
    try:
        import telemetry
        from fastapi import Response

        text = telemetry.build_diagnostics_text()
        return Response(
            content=text,
            media_type="text/plain; charset=utf-8",
            headers={"Content-Disposition": "attachment; filename=pm-diagnostics.txt"},
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/settings/data-dir")
def settings_data_dir_get():
    env = os.environ.get("HOLY_DATA_DIR")
    return {
        "data_dir": DATA_DIR,
        "configured_via": _dds.read_config() and "ui" or (env and "env") or "default",
        "default_dir": _dds.DEFAULT_DIR,
    }


# ---------- GPU 가속 (Settings 체크박스) ----------
@app.get("/settings/acceleration")
def settings_acceleration_get():
    try:
        from acceleration import acceleration_status

        return acceleration_status()
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


class AccelerationIn(BaseModel):
    enabled: bool


@app.post("/settings/acceleration")
def settings_acceleration_set(payload: AccelerationIn):
    try:
        from acceleration import set_acceleration

        result = set_acceleration(payload.enabled)
        if result.get("reason") == "unsupported":
            raise HTTPException(status_code=400, detail="이 기기에서 지원하지 않는 기능입니다")
        return result
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


class DataDirIn(BaseModel):
    path: str
    move: bool = True


@app.post("/settings/data-dir")
def settings_data_dir_set(payload: DataDirIn):
    # 실행 중 작업이 있으면 이동 거부 — copy→delete 구간에서 파이프라인 출력이 소실되는 것 방지
    if RUNNING_PROCS:
        raise HTTPException(status_code=409, detail="실행 중인 작업이 있어 저장 위치를 변경할 수 없습니다 (작업 완료 후 시도)")
    ok, resolved, err = _dds.apply_data_dir(payload.path, DATA_DIR, payload.move)
    if not ok:
        raise HTTPException(status_code=400, detail=err or "경로 변경 실패")
    # launchd KeepAlive가 ~10초 내 새 경로로 재기동 (응답 도달 후 종료)
    try:
        import updater
        updater.schedule_restart(2.0)
    except Exception:
        threading.Timer(2.0, lambda: os._exit(0)).start()
    return {"ok": True, "data_dir": resolved, "moved": payload.move, "restarting": True}


@app.get("/update/status")
def update_status():
    if _updater is None:
        raise HTTPException(status_code=501, detail="updater module missing")
    # updater 진행 상태(update_status.json)를 같은 응답에 병합 — 구조: {status, detail, ts, version, configured, last_update}
    prog: dict = {}
    try:
        p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "update_status.json")
        with open(p, encoding="utf-8") as f:
            prog = json.load(f)
    except Exception:
        prog = {"status": "idle", "detail": "", "ts": 0}
    marker = None
    if os.path.exists(_updater.MARKER_PATH):
        try:
            import json as _json
            with open(_updater.MARKER_PATH, "r", encoding="utf-8") as f:
                marker = _json.load(f)
        except Exception:
            marker = None
    return {
        **prog,
        "version": _updater.current_version(),
        "configured": "MANIFEST_FID_PLACEHOLDER" not in _updater.MANIFEST_URL,
        "last_update": marker,
    }


@app.get("/update/check")
def update_check():
    if _updater is None:
        raise HTTPException(status_code=501, detail="updater module missing")
    if "MANIFEST_FID_PLACEHOLDER" in _updater.MANIFEST_URL:
        raise HTTPException(status_code=501, detail="업데이트 서버 미설정 (manifest URL 없음)")
    try:
        return _updater.check_update()
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"업데이트 확인 실패: {e}")


@app.post("/update/apply")
def update_apply():
    if _updater is None:
        raise HTTPException(status_code=501, detail="updater module missing")
    try:
        result = _updater.apply_update()
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"업데이트 적용 실패: {e}")
    _updater.schedule_restart(2.0)  # 응답이 클라이언트에 도달한 뒤 재시작
    result["restarting"] = True
    return result


# -----------------------------
# Static frontend serving (Next.js out/ — 단일 프로세스 배포)
# -----------------------------
FRONTEND_DIST = os.environ.get(
    "HOLY_FRONTEND_DIST",
    os.path.join(os.path.dirname(__file__), "..", "frontend", "out"),
)


def _no_cache() -> dict:
    """HTML 응답 캐시 방지 — 배포 후 옛 JS 청크 참조로 hydration 실패하는 문제 예방."""
    return {"Cache-Control": "no-cache, no-store, must-revalidate", "Pragma": "no-cache"}


if os.path.isdir(FRONTEND_DIST):
    assets_dir = os.path.join(FRONTEND_DIST, "_next")
    if os.path.isdir(assets_dir):
        app.mount("/_next", StaticFiles(directory=assets_dir), name="next_assets")

    @app.get("/{full_path:path}", include_in_schema=False)
    async def serve_spa(full_path: str):
        # 삭제된 API 경로(/lyrics, /resync 등)는 SPA 폴백 대신 404 — 프론트가 HTML을 파싱하는 일 방지
        removed_api = {"resync"}
        first_seg = full_path.split("/")[0]
        if first_seg in removed_api:
            raise HTTPException(status_code=404, detail="Not found")
        # /library, /settings 등 클라이언트 라우트 → 해당 디렉터리 index.html
        # (단, trailing slash 없는 /library는 API JSON 라우트가 먼저 매칭됨)
        candidate = os.path.normpath(os.path.join(FRONTEND_DIST, full_path))
        if full_path and candidate.startswith(os.path.abspath(FRONTEND_DIST)):
            if os.path.isfile(candidate):
                return FileResponse(candidate, headers=_no_cache())
            idx = os.path.join(candidate, "index.html")
            if os.path.isfile(idx):
                return FileResponse(idx, headers=_no_cache())
        fallback = os.path.join(FRONTEND_DIST, "index.html")
        if os.path.isfile(fallback):
            return FileResponse(fallback, headers=_no_cache())
        raise HTTPException(status_code=404, detail="frontend not built — run install.sh")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)
