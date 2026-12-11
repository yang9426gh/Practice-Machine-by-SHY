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
use tauri::Manager;

const BACKEND_URL: &str = "http://127.0.0.1:8011";
const HEALTH_PATH: &str = "/update/status"; // 가장 가벼운 엔드포인트

struct BackendHandle {
    child: Mutex<Option<Child>>,
    user_stop: AtomicBool,
    restarting: AtomicBool,
}

fn log(msg: &str) {
    // 콘솔 없이 더블클릭 실행되므로 파일 로그가 유일한 관측 수단
    let root = app_root();
    let p = root.join("shell_log.txt");
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(p) {
        use std::io::Write;
        let _ = writeln!(f, "[{stamp}] {msg}");
    }
    eprintln!("[shell] {msg}");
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
    log(&format!("spawn_backend: py={} wd={}", py.display(), wd.display()));
    let mut c = Command::new(py);
    c.arg("-m")
        .arg("uvicorn")
        .arg("main:app")
        .arg("--host")
        .arg("127.0.0.1")
        .arg("--port")
        .arg("8011")
        .current_dir(&wd);
    // 자식 stdout/stderr를 run.log/run.err로 캡처 — pythonw 즉사 원인 진단용 (실측)
    let out = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(wd.join("run.log"))
        .ok();
    let err = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(wd.join("run.err"))
        .ok();
    if let Some(f) = out {
        c.stdout(f);
    }
    if let Some(f) = err {
        c.stderr(f);
    }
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
        Ok(ch) => {
            log("spawn_backend: OK");
            Some(ch)
        }
        Err(e) => {
            log(&format!("spawn_backend FAILED: {e}"));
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
    // 윈도우 생성 전 백엔드 준비 대기 — 최초 화면이 바로 실제 UI가 되도록
    if !wait_healthy(60) {
        eprintln!("[shell] 백엔드가 60초 내 준비되지 않았지만 창을 엽니다 (감독관이 계속 재시도)");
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
        .setup(move |app| {
            log("setup: 시작");
            // 백엔드 원격 URL을 로드하는 메인 윈도우 — on_navigation으로 127.0.0.1 허용
            let url: tauri::Url = BACKEND_URL.parse().expect("backend url");
            log("setup: 윈도우 빌드 시작");
            let win = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::External(url))
                .title("Practice Machine by SHY")
                .inner_size(1280.0, 800.0)
                .resizable(true)
                // Windows 11 26H2+ 신규 빌드의 WebView2 0x80070578 레이스 버그 우회:
                // 윈도우는 숨김 없이 즉시 visible 상태로 생성해야 컨트롤러 생성이 성공함
                // (Handy #2320 검증된 워크어라운드)
                .visible(true)
                .focused(true)
                .on_navigation(|nav_url| {
                    eprintln!("[shell] nav: {}", nav_url);
                    nav_url.host_str() == Some("127.0.0.1") || nav_url.host_str() == Some("localhost")
                })
                .on_page_load(|_webview, payload| {
                    eprintln!(
                        "[shell] page-load({:?}): {:?}",
                        payload.event(),
                        payload.url()
                    );
                })
                .build();
            let win = match win {
                Ok(w) => {
                    log("setup: 윈도우 빌드 OK");
                    w
                }
                Err(e) => {
                    log(&format!("setup: 윈도우 빌드 실패: {e}"));
                    return Ok(());
                }
            };
            // 윈도우 종료 시 백엔드도 정상 종료 (유저 의도) — 윈도우 자체에 핸들러 부착
            let h_exit = Arc::clone(&handle);
            win.on_window_event(move |event| {
                if let tauri::WindowEvent::Destroyed = event {
                    h_exit.user_stop.store(true, Ordering::SeqCst);
                    if let Some(mut ch) = h_exit.child.lock().unwrap().take() {
                        let _ = ch.kill();
                    }
                }
            });

            // ---- Sing Mode 네이티브 전체화면 (폴링) ----
            // 프론트가 Sing Mode 상태를 백엔드(/settings/sing-mode)에 저장하면,
            // 셸이 감시해 OS 창 전체화면을 직접 제어한다. 페이지 이동·영상 로드와
            // 무관하게 창 상태가 고정된다 (HTML5 Fullscreen API는 페이지 수명에 묶여 해제됨).
            //
            // 진동(flapping) 방지: 상태 변경은 "연속 2회 동일 읽답"일 때만 적용하고,
            // 요청 실패/타임아웃은 상태를 알 수 없음(None)으로 보고 기존 창 상태를 유지한다.
            {
                let w2 = win.clone();
                thread::spawn(move || {
                    let mut last_raw: Option<bool> = None;
                    let mut applied: Option<bool> = None;
                    loop {
                        thread::sleep(Duration::from_secs(2));
                        match poll_sing_mode() {
                            Some(on) => {
                                if Some(on) == last_raw && Some(on) != applied {
                                    let _ = w2.set_fullscreen(on);
                                    log(&format!("[sing] fullscreen -> {}", on));
                                    applied = Some(on);
                                }
                                last_raw = Some(on);
                            }
                            None => {
                                // 서버 무응답 — 창 상태 유지, 재확인 요구
                                last_raw = None;
                            }
                        }
                    }
                });
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("tauri run error");
}

/// 백엔드에서 Sing Mode 상태 폴링 (std 전용 미니 HTTP 클라이언트 — 의존성 추가 없이)
/// 성공 시 Some(상태), 실패(접속불가/타임아웃/파싱불가) 시 None — 창 상태를 흔들지 않기 위함
fn poll_sing_mode() -> Option<bool> {
    use std::io::{Read, Write};
    let mut resp = String::new();
    let mut ok = false;
    for _ in 0..2 {
        match std::net::TcpStream::connect("127.0.0.1:8011") {
            Ok(mut s) => {
                let req = "GET /settings/sing-mode HTTP/1.0\r\nHost: 127.0.0.1:8011\r\n\r\n";
                if s.write_all(req.as_bytes()).is_ok() {
                    let _ = s.set_read_timeout(Some(Duration::from_secs(3)));
                    let mut buf = Vec::new();
                    if s.read_to_end(&mut buf).is_ok() {
                        resp = String::from_utf8_lossy(&buf).to_string();
                        ok = true;
                    }
                }
                break;
            }
            Err(_) => {
                // 서버 기동 직후 실패 — 짧게 재시도
                thread::sleep(Duration::from_millis(800));
            }
        }
    }
    if !ok {
        return None;
    }
    // 응답 본문에서 "on": true/false 추출
    resp.rsplit_once("\r\n\r\n").and_then(|(_, body)| {
        if body.contains("\"on\": true") || body.contains("\"on\":true") {
            Some(true)
        } else if body.contains("\"on\": false") || body.contains("\"on\":false") {
            Some(false)
        } else {
            None
        }
    })
}
