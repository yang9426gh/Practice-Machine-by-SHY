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
            if line.startswith("HOLY_HOST"):
                host = line.split("=", 1)[1].strip()
            elif line.startswith("HOLY_PORT"):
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
    subprocess.Popen(
        [pyw, "-m", "uvicorn", "main:app", "--host", host, "--port", str(port)],
        cwd=str(BACKEND), stdout=log, stderr=err,
        creationflags=CREATE_NO_WINDOW,
    )
    for _ in range(30):
        time.sleep(1)
        if server_up():
            break
    notify(icon, "서버 시작" if server_up() else "서버 시작 실패 — VIEW_LOG.bat 확인")


def stop_server(icon=None, item=None):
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
        # fall back: kill whatever holds the port via taskkill by name+port is
        # unreliable without psutil; ask uvicorn to die by killing pythonw
        subprocess.run(["taskkill", "/F", "/IM", "pythonw.exe"],
                       creationflags=CREATE_NO_WINDOW, capture_output=True)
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
    os.startfile(url)  # Windows default browser, no console


def notify(icon, text):
    if icon is not None and hasattr(icon, "tooltip"):
        icon.tooltip = f"Practice Machine by SHY — {text}"
        try:
            icon.update_menu()
        except Exception:
            pass


def status_watcher(icon):
    host, port = read_settings()
    while True:
        up = server_up()
        base = "Practice Machine by SHY"
        try:
            icon.title = f"{base} — {'실행 중' if up else '중지됨'} (http://127.0.0.1:{port})"
        except Exception:
            pass
        time.sleep(5)


def main():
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
