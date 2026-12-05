"""Data directory setting: change where song data (stems, video cache, index.db) lives.

Resolution order at startup:  data_dir.json (UI setting)  >  HOLY_DATA_DIR env  >  backend/data.
UI POST moves existing data safely (copy -> verify -> delete) and then restarts the
server via updater.schedule_restart() (launchd KeepAlive respawns with the new path).
"""

import json
import os
import shutil

CONFIG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data_dir.json")
DEFAULT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")

ERR_SELF = "현재 경로와 같아요."
ERR_SUB = "현재 데이터 폴더 안쪽(또는 바깥 포함 관계)은 쓸 수 없어요."
ERR_NOTDIR = "그 경로에는 폴더를 만들 수 없어요."


def resolve_data_dir(env_value: str | None) -> str:
    """config file wins so the UI setting survives launchd's HOLY_DATA_DIR."""
    configured = read_config()
    if configured:
        return configured
    if env_value:
        return env_value
    return DEFAULT_DIR


def read_config() -> str | None:
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            d = json.load(f)
        p = d.get("data_dir")
        return p if isinstance(p, str) and p else None
    except (OSError, ValueError):
        return None


def _write_config(path: str) -> None:
    with open(CONFIG_PATH, "w", encoding="utf-8") as f:
        json.dump({"data_dir": path}, f, ensure_ascii=False, indent=2)


def validate_new_dir(new_path: str, current: str) -> tuple[str | None, str | None]:
    """Returns (normalized_path, error_message)."""
    p = os.path.abspath(os.path.expanduser(new_path.strip()))
    if p == os.path.abspath(current):
        return None, ERR_SELF
    cu = os.path.abspath(current).rstrip(os.sep) + os.sep
    nu = p.rstrip(os.sep) + os.sep
    if nu.startswith(cu) or cu.startswith(nu):
        return None, ERR_SUB
    try:
        os.makedirs(p, exist_ok=True)
    except OSError:
        return None, ERR_NOTDIR
    return p, None


def _dir_stats(root: str) -> tuple[int, int]:
    n = 0
    total = 0
    for dirpath, _dirnames, filenames in os.walk(root):
        for name in filenames:
            fp = os.path.join(dirpath, name)
            try:
                total += os.path.getsize(fp)
                n += 1
            except OSError:
                pass
    return n, total


def copy_data(src: str, dst: str) -> tuple[bool, str | None]:
    """Copy the whole data tree to dst. Verify file count + byte size. Never deletes src."""
    try:
        os.makedirs(dst, exist_ok=True)
        for entry in os.listdir(src):
            s = os.path.join(src, entry)
            d = os.path.join(dst, entry)
            if os.path.isdir(s):
                shutil.copytree(s, d, dirs_exist_ok=True)
            else:
                shutil.copy2(s, d)
        sn, sb = _dir_stats(src)
        dn, db = _dir_stats(dst)
        if sn != dn or sb != db:
            return False, f"복사 검증 실패 (파일 {dn}/{sn}개, {db}/{sb}바이트) — 원본은 그대로 보존됐어요."
        return True, None
    except OSError as e:
        return False, f"복사 실패: {e} — 원본은 그대로 보존됐어요."


def delete_data(root: str) -> None:
    """Delete the CONTENTS of root, keeping the directory itself."""
    for entry in os.listdir(root):
        p = os.path.join(root, entry)
        try:
            if os.path.isdir(p) and not os.path.islink(p):
                shutil.rmtree(p)
            else:
                os.remove(p)
        except OSError:
            pass


def apply_data_dir(new_path: str, current: str, move: bool) -> tuple[bool, str | None, str | None]:
    """Validate + (optionally) move + persist config. Caller restarts afterwards.
    Returns (ok, resolved_path, error)."""
    resolved, err = validate_new_dir(new_path, current)
    if resolved is None or err:
        return False, None, err or "경로가 올바르지 않아요."
    if move:
        ok, err = copy_data(current, resolved)
        if not ok:
            return False, None, err
        delete_data(current)
    _write_config(resolved)
    return True, resolved, None
