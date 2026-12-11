"""GPU 가속 감지 + 설정 — Settings 체크박스용.

지원: NVIDIA CUDA / Apple MPS. 그 외(Intel 내장그래픽 등)는 미지원 처리.
설정값: settings.env의 HOLY_DEMUCS_DEVICE = auto(GPU 시도) | cpu(CPU 직행)
"""
from __future__ import annotations

import os
import threading

_LOCK = threading.Lock()
_CACHE: dict | None = None

ENV_KEY = "HOLY_DEMUCS_DEVICE"
SETTINGS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "settings.env")


def _read_settings_env() -> dict:
    out = {}
    try:
        with open(SETTINGS_FILE, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                out[k.strip()] = v.strip()
    except OSError:
        pass
    return out


def _write_settings_env(updates: dict) -> None:
    cur = _read_settings_env()
    cur.update(updates)
    lines = [f"{k}={v}" for k, v in cur.items()]
    tmp = SETTINGS_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    os.replace(tmp, SETTINGS_FILE)


def detect_gpu() -> dict:
    """torch 기반 GPU 감지 (결과 캐시 — 첫 호출만 수 초 소요)."""
    global _CACHE
    with _LOCK:
        if _CACHE is not None:
            return _CACHE
        device, label = None, None
        try:
            import torch  # heavy — 첫 감지 때만 임포트

            if getattr(torch.backends, "cuda", None) and torch.cuda.is_available():
                device = "cuda"
                try:
                    label = f"NVIDIA GPU — {torch.cuda.get_device_name(0)}"
                except Exception:
                    label = "NVIDIA GPU (CUDA)"
            elif getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
                device = "mps"
                label = "Apple GPU (MPS)"
        except Exception:
            pass
        _CACHE = {"device": device, "label": label}
        return _CACHE


def gpu_enabled() -> bool:
    """현재 GPU 가속 사용 여부. 기본(auto) = 가능하면 GPU 사용."""
    val = os.environ.get(ENV_KEY) or _read_settings_env().get(ENV_KEY, "auto")
    return val.strip().lower() != "cpu"


def demucs_device_pref() -> str:
    """separate_stems용 첫 시도 디바이스: 'auto' | 'cpu'. (auto면 mps/cuda 시도)"""
    val = (os.environ.get(ENV_KEY) or _read_settings_env().get(ENV_KEY, "auto")).strip().lower()
    return "cpu" if val == "cpu" else "auto"


def acceleration_status() -> dict:
    g = detect_gpu()
    supported = g["device"] is not None
    return {
        "supported": supported,
        "device": g["device"],
        "label": g["label"] or "이 기기에서 사용 가능한 GPU 가속 없음",
        "enabled": bool(supported and gpu_enabled()),
    }


def set_acceleration(enabled: bool) -> dict:
    status = acceleration_status()
    if not status["supported"]:
        return {**status, "changed": False, "reason": "unsupported"}
    val = "auto" if enabled else "cpu"
    _write_settings_env({ENV_KEY: val})
    os.environ[ENV_KEY] = val  # 재시작 없이 즉시 적용 (별도 스레드여도 env 상속은 호출시점)
    status["enabled"] = enabled
    return {**status, "changed": True, "reason": None}
