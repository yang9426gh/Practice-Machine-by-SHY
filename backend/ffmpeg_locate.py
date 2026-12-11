"""ffmpeg 바이너리 탐색 — Homebrew 의존 제거.

우선순위:
1. HOLY_FFMPEG 환경변수
2. imageio-ffmpeg 번들 바이너리 (pip 설치 — 별도 설치 불필요)
3. PATH 상의 ffmpeg (homebrew 등)
"""
from __future__ import annotations

import os
import shutil


def ffmpeg_bin() -> str:
    env = os.environ.get("HOLY_FFMPEG", "").strip()
    if env and os.path.isfile(env):
        return env

    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        pass

    found = shutil.which("ffmpeg")
    if found:
        return found

    # 일반적인 homebrew 경로 최후 폴백
    for p in ("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"):
        if os.path.isfile(p):
            return p

    raise FileNotFoundError(
        "ffmpeg not found. Install with: pip install imageio-ffmpeg (recommended) "
        "or brew install ffmpeg, or set HOLY_FFMPEG=/path/to/ffmpeg"
    )


def ffmpeg_shim_dir() -> str:
    """`ffmpeg`라는 이름으로 호출 가능한 디렉토리 보장 (demucs 등 외부 도구용).

    imageio-ffmpeg 바이너리는 ffmpeg-win-x86_64-v9.0.2.exe처럼 버전명을 갖고,
    shutil.which('ffmpeg')로 안 잡힌다 → 이름을 맞춰 복사한 shim 디렉토리를 제공.
    (Windows 실측 버그: demucs --flac 저장이 'requires ffmpeg'로 사망 — 2026-12-10)
    """
    ff = ffmpeg_bin()
    if os.path.basename(ff) in ("ffmpeg", "ffmpeg.exe"):
        return os.path.dirname(ff)

    shim = os.path.join(os.path.dirname(os.path.abspath(__file__)), "bin")
    os.makedirs(shim, exist_ok=True)
    target = os.path.join(shim, "ffmpeg.exe" if os.name == "nt" else "ffmpeg")
    if not os.path.exists(target):
        try:
            import shutil as _sh
            _sh.copy2(ff, target)
        except Exception:
            pass
    return shim
