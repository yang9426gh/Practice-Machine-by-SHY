// Practice Machine standalone shell
// - Python 백엔드(uvicorn 8011)를 자식 프로세스로 기동·감시·자동 재시작
// - 준비 전엔 네이티브 오프라인 페이지, 준비되면 실제 UI로 전환
// - 셸이 살아있는 한 서버는 항상 되살아난다 (Phase B 감독관)
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

const BACKEND_URL: &str = "http://127.0.0.1:8011";
const HEALTH_PATH: &str = "/update/status"; // 가장 가벼운 엔드포인트

struct BackendHandle {
    child: Mutex<Option<Child>>,
    user_stop: AtomicBool,
    restarting: AtomicBool,
}

fn app_root() -> std::path::PathBuf {
    // 실행 파일부터 상위로 올라가 backend/main.py 가 있는 루트를 탐지
    let exe = std::env::current_exe().expect("exe path");
    let mut cur = exe.parent().unwrap().to_path_buf();
    for _ in 0..8 {
        if cur.join("backend").join("main.py").exists() {
            return cur;
        }
        match cur.parent() {
            Some(p) => cur = p.to_path_buf(),
            None => break,
        }
    }
    std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."))
}

fn backend_python(root: &std::path::Path) -> std::path::PathBuf {
    #[cfg(target_os = "windows")]
    {
        let p = root
            .join("backend")
            .join("venv")
            .join("Scripts")
            .join("pythonw.exe");
        if p.exists() {
            return p;
        }
        root.join("backend")
            .join("venv")
            .join("Scripts")
            .join("python.exe")
    }
    #[cfg(not(target_os = "windows"))]
    {
        root.join("backend").join("venv").join("bin").join("python")
    }
}

fn spawn_backend(root: &std::path::Path, py: &std::path::Path) -> Option<Child> {
    let wd = root.join("backend");
    let mut c = Command::new(py);
    c.arg("-m")
        .arg("uvicorn")
        .arg("main:app")
        .arg("--host")
        .arg("127.0.0.1")
        .arg("--port")
        .arg("8011")
        .current_dir(&wd);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    #[cfg(unix)]
    {
        c.stdout(std::process::Stdio::null());
        c.stderr(std::process::Stdio::null());
        unsafe {
            use std::os::unix::process::CommandExt;
            c.process_group(0); // 셸 프로세스 그룹과 분리
        }
    }
    match c.spawn() {
        Ok(ch) => Some(ch),
        Err(e) => {
            eprintln!("[shell] 백엔드 기동 실패: {e}");
            None
        }
    }
}

fn healthy() -> bool {
    ureq::get(format!("{BACKEND_URL}{HEALTH_PATH}").as_str())
        .timeout(Duration::from_secs(4))
        .call()
        .is_ok()
}

fn wait_healthy(max_secs: u32) -> bool {
    for _ in 0..max_secs {
        if healthy() {
            return true;
        }
        thread::sleep(Duration::from_secs(1));
    }
    false
}

fn main() {
    let root = app_root();
    eprintln!("[shell] app root: {}", root.display());

    let py = backend_python(&root);
    let handle = Arc::new(BackendHandle {
        child: Mutex::new(None),
        user_stop: AtomicBool::new(false),
        restarting: AtomicBool::new(false),
    });

    // 최초 기동
    if let Some(ch) = spawn_backend(&root, &py) {
        *handle.child.lock().unwrap() = Some(ch);
    }

    // 감독관 스레드: 서버가 죽으면 (유저 종료 요청이 없으면) 재기동
    {
        let handle = Arc::clone(&handle);
        let root2 = root.clone();
        let py2 = py.clone();
        thread::spawn(move || loop {
            thread::sleep(Duration::from_secs(5));
            if healthy() || handle.restarting.load(Ordering::SeqCst) {
                continue;
            }
            if handle.user_stop.load(Ordering::SeqCst) {
                continue;
            }
            handle.restarting.store(true, Ordering::SeqCst);
            eprintln!("[shell] 백엔드 응답 없음 — 재기동");
            if let Some(mut old) = handle.child.lock().unwrap().take() {
                let _ = old.kill();
            }
            if let Some(ch) = spawn_backend(&root2, &py2) {
                *handle.child.lock().unwrap() = Some(ch);
            }
            let _ = wait_healthy(30);
            handle.restarting.store(false, Ordering::SeqCst);
        });
    }

    tauri::Builder::default()
        .setup(|app| {
            let win = app
                .get_webview_window("main")
                .expect("main window");
            // 백엔드 준비가 되면 오프라인 페이지 → 실제 UI 전환 (백그라운드 스레드)
            thread::spawn(move || {
                if wait_healthy(60) {
                    let _ = win.eval(&format!(
                        "window.location.replace('{BACKEND_URL}/')"
                    ));
                    eprintln!("[shell] 백엔드 준비 완료 — UI 전환");
                } else {
                    let _ = win.eval(
                        "document.getElementById('title').textContent='백엔드 기동 실패'; document.getElementById('msg').innerHTML='로그: backend/run.log 를 확인해주세요.';",
                    );
                }
            });
            // 윈도우 종료 시 백엔드도 정상 종료 (유저 의도)
            let handle = Arc::clone(&handle);
            app.on_window_event(move |event| {
                if let tauri::WindowEvent::Destroyed = event {
                    handle.user_stop.store(true, Ordering::SeqCst);
                    if let Some(mut ch) = handle.child.lock().unwrap().take() {
                        let _ = ch.kill();
                    }
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("tauri run error");
}
