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
    adopted: AtomicBool, // 기동 시 이미 살아있던 백엔드를 입양했는지 (종료 시 포트 정리용)
}

fn log(msg: &str) {
    // 콘솔 없이 더블클릭 실행되므로 파일 로그가 유일한 관측 수단 (5MB 초과 시 트렁케이트)
    let root = app_root();
    let p = root.join("shell_log.txt");
    if let Ok(md) = std::fs::metadata(&p) {
        if md.len() > 5 * 1024 * 1024 {
            let _ = std::fs::write(&p, b"");
        }
    }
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
    // ureq 2.x는 4xx/5xx를 Err로 반환 — 상태코드 검증 포함됨
    ureq::get(format!("{BACKEND_URL}{HEALTH_PATH}").as_str())
        .timeout(Duration::from_secs(4))
        .call()
        .is_ok()
}

/// 8011 포트 리스너 정리 (macOS) — 입양한 백엔드의 종료 시 사용
fn kill_port_owners() {
    #[cfg(target_os = "macos")]
    {
        if let Ok(o) = Command::new("lsof").args(["-ti", "tcp:8011"]).output() {
            let pids = String::from_utf8_lossy(&o.stdout).to_string();
            for pid in pids.split_whitespace() {
                let _ = Command::new("kill").arg("-9").arg(pid).output();
            }
            if !pids.trim().is_empty() {
                log("kill_port_owners: 잔여 백엔드 정리");
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        // Windows는 schtasks 백엔드를 별도 관리 — 여기서는 정리하지 않음
    }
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
        adopted: AtomicBool::new(false),
    });

    // 최초 기동 — 이미 8011 리스너가 살아있으면 입양(스폰 생략).
    // 이전 셸 비정상 종료로 남은 백엔드를 그대로 쓰고, 종료 시 포트 점유자를 정리한다.
    if healthy() {
        handle.adopted.store(true, Ordering::SeqCst);
        log("backend already healthy — 입양 (스폰 생략)");
    } else if let Some(ch) = spawn_backend(&root, &py) {
        *handle.child.lock().unwrap() = Some(ch);
    }
    // 백엔드 준비 대기는 창 생성 후 백그라운드로 — 빈 화면 60초 방지 (준비되면 웹뷰 리로드)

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
                let _ = old.wait(); // 좀비 방지
            }
            if let Some(ch) = spawn_backend(&root2, &py2) {
                *handle.child.lock().unwrap() = Some(ch);
            }
            let _ = wait_healthy(30);
            // 재시작 대기 동안 유저가 창을 닫았다면 방금 띄운 백엔드를 즉시 정리 (orphan 방지)
            if handle.user_stop.load(Ordering::SeqCst) {
                if let Some(mut ch) = handle.child.lock().unwrap().take() {
                    let _ = ch.kill();
                    let _ = ch.wait();
                }
                handle.restarting.store(false, Ordering::SeqCst);
                eprintln!("[shell] 유저 종료 요청 감지 — 재기동 중단");
                break;
            }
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
                    // host + 포트(8011) 모두 검증 — 같은 머신의 다른 로컬 서비스로 이동 차단
                    (nav_url.host_str() == Some("127.0.0.1") || nav_url.host_str() == Some("localhost"))
                        && nav_url.port() == Some(8011)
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
            // 입양한 백엔드(child 없음)라면 포트 점유자를 직접 정리 — 무인 백엔드 잔존 방지
            let h_exit = Arc::clone(&handle);
            win.on_window_event(move |event| {
                if let tauri::WindowEvent::Destroyed = event {
                    h_exit.user_stop.store(true, Ordering::SeqCst);
                    if let Some(mut ch) = h_exit.child.lock().unwrap().take() {
                        let _ = ch.kill();
                        let _ = ch.wait(); // 좀비 방지
                    } else if h_exit.adopted.load(Ordering::SeqCst) {
                        // 입양한 백엔드 — 포트 점유자를 직접 정리 (무인 잔존 방지)
                        kill_port_owners();
                    }
                }
            });

            // ---- 백엔드 준비 대기 (백그라운드) — 준비되면 웹뷰 리로드해 실제 UI 로드 ----
            {
                let w3 = win.clone();
                thread::spawn(move || {
                    if wait_healthy(60) {
                        log("backend healthy — webview reload");
                        let _ = w3.eval("location.reload()");
                    } else {
                        log("backend not ready in 60s — supervisor keeps retrying");
                    }
                });
            }

            // ---- Sing Mode 네이티브 전체화면 (폴링) ----
            // 셸이 자기 웹뷰의 localStorage를 직접 프로브해 백엔드에 기록하고,
            // 그 값(셸 전용 파일)만 따라 전체화면을 제어한다.
            // → 같은 머신의 다른 브라우저 탭/원격 기기가 상태를 뒤집을 수 없음 (cross-device 충돌 제거)
            {
                let w2 = win.clone();
                thread::spawn(move || {
                    let mut last_raw: Option<bool> = None;
                    let mut applied: Option<bool> = None;
                    let mut eval_logged = false;
                    let mut poll_fail_logged = false;
                    loop {
                        thread::sleep(Duration::from_secs(2));
                        // 자기 웹뷰에 프로브 주입: localStorage의 싱 모드 값을 백엔드에 기록
                        match w2.eval(
                            "(function(){try{var v=localStorage.getItem('pm_sing_mode')==='1'?1:0;fetch('/settings/sing-mode-shell?v='+v,{method:'POST'});}catch(e){}})();",
                        ) {
                            Ok(_) => {
                                if !eval_logged {
                                    log("[probe] eval ok");
                                    eval_logged = true;
                                }
                            }
                            Err(e) => log(&format!("[probe] eval err: {e}")),
                        }
                        match poll_sing_mode_shell() {
                            Some(on) => {
                                poll_fail_logged = false;
                                if Some(on) == last_raw && Some(on) != applied {
                                    let _ = w2.set_fullscreen(on);
                                    log(&format!("[sing] fullscreen -> {}", on));
                                    applied = Some(on);
                                }
                                last_raw = Some(on);
                            }
                            None => {
                                // 서버 무응답 — 창 상태 유지, 재확인 요구
                                if !poll_fail_logged {
                                    log("[probe] poll failed (backend unreachable?)");
                                    poll_fail_logged = true;
                                }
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

/// 셸 전용 상태 파일(sing_mode_shell.json) 폴링 — 성공 Some(상태), 실패 None
fn poll_sing_mode_shell() -> Option<bool> {
    use std::io::{Read, Write};
    let mut resp = String::new();
    let mut ok = false;
    for _ in 0..2 {
        match std::net::TcpStream::connect("127.0.0.1:8011") {
            Ok(mut s) => {
                let req = "GET /settings/sing-mode-shell HTTP/1.0\r\nHost: 127.0.0.1:8011\r\n\r\n";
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
                thread::sleep(Duration::from_millis(800));
            }
        }
    }
    if !ok {
        return None;
    }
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
