# -*- coding: utf-8 -*-
"""Practice Machine by SHY - Windows tray launcher (no console window).

Runs virgild-style: starts the backend with pythonw (hidden), shows a system
tray icon with Open / Start / Stop / Quit. Double-click the tray icon to open
the app in your browser.

Launch with START_TRAY.bat (uses backend\\venv\\Scripts\\pythonw.exe).
"""
import os
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
BACKEND = ROOT / "backend"
ICON_PATH = ROOT / "assets" / "pm.ico"
PNG_PATH = ROOT / "assets" / "pm.png"
CREATE_NO_WINDOW = 0x08000000


def read_settings():
    host, port = "127.0.0.1", 8011
    f = BACKEND / "settings.env"
    if f.exists():
        for line in f.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = line.strip()
            key = line.split("=", 1)[0].strip()
            if key == "HOLY_HOST":
                host = line.split("=", 1)[1].strip()
            elif key == "HOLY_PORT":
                try:
                    port = int(line.split("=", 1)[1].strip())
                except ValueError:
                    pass
    return host, port


def server_up():
    host, port = read_settings()
    try:
        urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=1.5)
        return True
    except Exception:
        return False


def start_server(icon=None, item=None):
    if server_up():
        notify(icon, "이미 실행 중입니다")
        return
    pyw = str(BACKEND / "venv" / "Scripts" / "pythonw.exe")
    if not os.path.exists(pyw):
        notify(icon, "미설치 상태 — 먼저 INSTALL.bat 실행")
        return
    host, port = read_settings()
    log = open(str(BACKEND / "run.log"), "ab")
    err = open(str(BACKEND / "run.err"), "ab")
    try:
        subprocess.Popen(
            [pyw, "-m", "uvicorn", "main:app", "--host", host, "--port", str(port)],
            cwd=str(BACKEND), stdout=log, stderr=err,
            creationflags=CREATE_NO_WINDOW,
        )
    finally:
        # 자식이 핸들을 물려받았으므로 부모 쪽 사본은 닫아 핸들 누적 방지
        for fh in (log, err):
            try:
                fh.close()
            except Exception:
                pass
    for _ in range(30):
        time.sleep(1)
        if server_up():
            break
    notify(icon, "서버 시작" if server_up() else "서버 시작 실패 — VIEW_LOG.bat 확인")


def update_status():
    """backend/update_status.json 읽기 (업데이트 진행 신호 — updater가 기록)."""
    try:
        import json as _json

        with open(str(BACKEND / "update_status.json"), encoding="utf-8") as f:
            return _json.load(f)
    except Exception:
        return {"status": "idle"}


_user_stop = threading.Event()


def stop_server(icon=None, item=None):
    _user_stop.set()  # 유저 요청 종료 — 자동 재시작 억제
    pid_file = BACKEND / "run.pid"
    stopped = False
    if pid_file.exists():
        try:
            pid = int(pid_file.read_text().strip())
            subprocess.run(["taskkill", "/F", "/PID", str(pid)],
                           creationflags=CREATE_NO_WINDOW,
                           capture_output=True)
            stopped = True
        except Exception:
            pass
    if not stopped and server_up():
        # fall back: PID 미확 시에도 전면 kill은 위험(타 앱 pythonw까지 종료) — 안내만 하고 종료
        print("[tray] PID 미확인 — 작업관리자에서 Practice Machine 서버(pythonw)를 직접 종료하세요")
        # unreliable without psutil; collateral-kill 방지를 위해 전면 taskkill 제거
        stopped = True
    try:
        pid_file.unlink()
    except Exception:
        pass
    notify(icon, "서버 중지" if stopped else "서버가 실행 중이 아님")


def open_browser(icon=None, item=None):
    _, port = read_settings()
    webbrowser_open(f"http://127.0.0.1:{port}/")


def webbrowser_open(url):
    # 독립 앱 창 모드 (Applio처럼) — Chrome/Edge의 --app 실행, 없으면 기본 브라우저
    cands = [
        os.path.expandvars(r"%ProgramFiles%\Google\Chrome\Application\chrome.exe"),
        os.path.expandvars(r"%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"),
        os.path.expandvars(r"%LocalAppData%\Google\Chrome\Application\chrome.exe"),
        os.path.expandvars(r"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"),
        os.path.expandvars(r"%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"),
    ]
    for exe in cands:
        if os.path.exists(exe):
            try:
                subprocess.Popen([exe, f"--app={url}"],
                                 creationflags=CREATE_NO_WINDOW,
                                 close_fds=True)
                return
            except Exception:
                pass
    os.startfile(url)  # fallback: Windows default browser


def notify(icon, text):
    if icon is not None and hasattr(icon, "tooltip"):
        icon.tooltip = f"Practice Machine by SHY — {text}"
        try:
            icon.update_menu()
        except Exception:
            pass


def status_watcher(icon):
    down_ticks = 0      # 서버 다운 연속 카운트 (5초 단위)
    while True:
        _, port = read_settings()  # 루프마다 재호출 — 설정 포트 변경 반영
        up = server_up()
        base = "Practice Machine by SHY"
        try:
            icon.title = f"{base} — {'실행 중' if up else '중지됨'} (http://127.0.0.1:{port})"
        except Exception:
            pass

        # ---- 감독관: 유저 요청이 아닌 서버 사망 → 자동 재시작 ----
        if not up:
            down_ticks += 1
            # 업데이트 진행 중이면 90초까지 관대하게 대기 (새 코드 교체·재시작 여유)
            limit = 18 if update_status().get("status") == "updating" else 6
            if down_ticks >= limit and not _user_stop.is_set():
                notify(icon, "서버가 중단되어 자동 재시작합니다…")
                start_server(icon)
                down_ticks = 0
        else:
            down_ticks = 0
            _user_stop.clear()
        time.sleep(5)


def main():
    # 단일 인스턴스 가드 — 트레이 이중 실행 시 감독관 경쟁으로 유령 서버·GUI 사망 (실측)
    try:
        import ctypes

        _mutex = ctypes.windll.kernel32.CreateMutexW(None, False, "PM_Tray_SingleInstance")
        if ctypes.windll.kernel32.GetLastError() == 183:  # ERROR_ALREADY_EXISTS
            return
    except Exception:
        pass
    try:
        import pystray
        from PIL import Image
    except ImportError:
        # without tray deps, just start the server and open the browser
        start_server()
        _, port = read_settings()
        webbrowser_open(f"http://127.0.0.1:{port}/")
        return

    if ICON_PATH.exists():
        image = Image.open(ICON_PATH)
    elif PNG_PATH.exists():
        image = Image.open(PNG_PATH)
    else:
        image = Image.new("RGB", (64, 64), (24, 28, 44))

    menu = pystray.Menu(
        pystray.MenuItem("🎤 연습 화면 열기", open_browser, default=True),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("▶ 서버 시작", start_server),
        pystray.MenuItem("■ 서버 중지", stop_server),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("종료 (서버 중지 후)", lambda icon, item: (stop_server(), icon.stop())),
    )

    icon = pystray.Icon("PracticeMachine", image, "Practice Machine by SHY", menu)
    threading.Thread(target=status_watcher, args=(icon,), daemon=True).start()

    # auto-start server on launch
    threading.Thread(target=start_server, args=(icon,), daemon=True).start()
    icon.run()


if __name__ == "__main__":
    main()
