"""옵트인 원격 진단(텔레메트리) — Google Forms formResponse로 이벤트 전송.

개인정보 원칙: 곡 URL/제목/사용자 파일 경로는 전송하지 않는다.
수집 항목: 이벤트 종류, PM 버전, OS/아키텍처, GPU 종류, 단계별 소요시간(초), 에러 요약(앞 100자).

설정 (settings.env 또는 환경변수):
  HOLY_TELEMETRY      1=사용(옵트인), 0/미설정=중단 (기본 OFF)
  HOLY_TELEMETRY_URL  Google Forms formResponse URL (엔트리 ID는 유저가 폼 생성 후 지정)
"""
from __future__ import annotations

import os
import platform
import threading
import urllib.parse
import urllib.request

_ENV_URL = "HOLY_TELEMETRY_URL"
_ENV_ON = "HOLY_TELEMETRY"
_SETTINGS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "settings.env")

# Google Forms entry 매핑 (폼: "PM Telemetry", 2026-12-10 확정)
FORM_RESPONSE_URL = "https://docs.google.com/forms/d/e/1FAIpQLSeGMm9XD7GvcxphvBUkXAQS7axDGp54lwHmxRYHJACJ1TfRTA/formResponse"
ENTRY_MAP = {
    "event": "entry.1445419236",
    "version": "entry.850425378",
    "os": "entry.1873403112",
    "arch": "entry.1467214307",
    "device": "entry.850256250",
    "duration_sec": "entry.982464757",
    "error": "entry.1794636212",
}


def _read_settings_env() -> dict:
    out = {}
    try:
        with open(_SETTINGS_FILE, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                out[k.strip()] = v.strip()
    except OSError:
        pass
    return out


def telemetry_url() -> str:
    return (os.environ.get(_ENV_URL) or _read_settings_env().get(_ENV_URL, "")).strip() or FORM_RESPONSE_URL


def telemetry_enabled() -> bool:
    val = (os.environ.get(_ENV_ON) or _read_settings_env().get(_ENV_ON, "")).strip().lower()
    return val == "1"  # URL은 코드 기본값(FORM_RESPONSE_URL)이 있으므로 플래그만 보면 됨


def set_telemetry(enabled: bool, url: str | None = None) -> None:
    cur = _read_settings_env()
    cur[_ENV_ON] = "1" if enabled else "0"
    if url is not None and url.strip():
        cur[_ENV_URL] = url.strip()
    lines = [f"{k}={v}" for k, v in cur.items()]
    tmp = _SETTINGS_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    os.replace(tmp, _SETTINGS_FILE)
    os.environ[_ENV_ON] = cur[_ENV_ON]
    os.environ[_ENV_URL] = cur.get(_ENV_URL, "")


def _app_version() -> str:
    try:
        import updater

        return updater.current_version()
    except Exception:
        return "?"


def _gpu_label() -> str:
    try:
        from acceleration import detect_gpu

        return detect_gpu().get("device") or "cpu"
    except Exception:
        return "?"


def post_event(event: str, fields: dict | None = None, delay: float = 0.0) -> None:
    """fire-and-forget — 실패해도 절대 서버 동작에 영향 없음."""
    if not telemetry_enabled():
        return

    def _run() -> None:
        try:
            import time as _t

            if delay:
                _t.sleep(delay)
            payload = {
                "event": event,
                "version": _app_version(),
                "os": f"{platform.system()} {platform.release()}",
                "arch": platform.machine(),
                "device": _gpu_label(),
            }
            payload.update(fields or {})
            # 필드명 → Google Forms entry 키 변환
            data = urllib.parse.urlencode(
                {ENTRY_MAP.get(k, k): ("" if v is None else str(v)) for k, v in payload.items() if k in ENTRY_MAP}
            ).encode()
            url = telemetry_url()
            req = urllib.request.Request(url, data=data, method="POST")
            urllib.request.urlopen(req, timeout=10)
        except Exception:
            pass  # 조용히 무시 — 텔레메트리는 서버를 절대 죽이지 않는다

    threading.Thread(target=_run, daemon=True, name="pm-telemetry").start()


def build_diagnostics_text() -> str:
    """수동 진단 번들 (C) — 유저가 확인 후 선택적으로 공유."""
    lines = []
    add = lines.append
    add("=== Practice Machine 진단 정보 ===")
    add(f"생성: {platform.system()} {platform.release()} / {platform.machine()}")
    add(f"버전: {_app_version()}")
    add(f"GPU: {_gpu_label()}")
    add("")
    try:
        from acceleration import acceleration_status

        st = acceleration_status()
        add(f"GPU 가속: supported={st['supported']} enabled={st['enabled']}")
    except Exception as e:
        add(f"GPU 가속: 확인 실패 ({e})")
    add("")
    try:
        base = os.path.dirname(os.path.abspath(__file__))
        for name in ("run.log", "run.err"):
            p = os.path.join(base, name)
            add(f"--- {name} (마지막 40줄) ---")
            try:
                with open(p, encoding="utf-8", errors="ignore") as f:
                    tail = f.readlines()[-40:]
                add("".join(tail) if tail else "(비어 있음)")
            except OSError:
                add("(파일 없음)")
            add("")
    except Exception as e:
        add(f"로그 수집 실패: {e}")
    add("※ 이 파일에는 곡 URL이 포함될 수 있습니다 — 공유 전 확인하세요.")
    return "\n".join(lines)
