"""First-run warm-up: pre-download Demucs weights in the background.

Called from main.py's startup event. Downloads the model weights once so the
first real separation doesn't stall on a large download.
"""
import threading

_WARMED = False
_LOCK = threading.Lock()


def start_warmup(model_name: str = "htdemucs_6s") -> None:
    """Fire-and-forget background download of Demucs model weights."""
    global _WARMED
    with _LOCK:
        if _WARMED:
            return
        _WARMED = True

    def run() -> None:
        print(f"[warmup] pre-downloading Demucs weights ({model_name}) in background...")
        global _WARMED
        try:
            from demucs.pretrained import get_model

            get_model(model_name)
            print("[warmup] Demucs weights ready")
        except Exception as e:  # never break the server over a warm-up
            _WARMED = False  # 실패 시 재시도 허용 (네트워크 일시 오류 복구)
            print(f"[warmup] skipped/failed (retry on next startup): {e}")

    threading.Thread(target=run, daemon=True, name="pm-warmup").start()
