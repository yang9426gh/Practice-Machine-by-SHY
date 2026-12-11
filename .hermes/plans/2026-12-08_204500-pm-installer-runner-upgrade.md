# PM Installer/Runner Upgrade Plan (Applio 벤치마킹)

> **For Hermes:** Use subagent-driven-development skill to implement this plan task-by-task.

**Goal:** Applio의 설치·실행 경험에서 PM보다 나은 부분(uv 인스톨러, 시스템 Python 무의존, 첫실행 진행바, GPU 폴백 플래그, 플랫폼 정리)을 PM의 Windows/macOS 설치·실행 파이프라인에 적용한다.

**Architecture:** 기존 bat/ps1/sh 구조를 유지하면서 Python 확보 방식만 `uv` 기반으로 교체(기존 경로는 폴백), 첫실행 자산 다운로드는 INSTALL(의존성)과 분리해 진행바 표시. 트레이 런처(tray_app.pyw, v1.7.2 추가됨)를 기본 실행 경로로 승격하고, 인스톨러가 시작메뉴 바로가기+부팅 자동시작 옵션을 만들도록 확장.

**Tech Stack:** uv (astral, standalone exe), PowerShell 5.1 호환 ps1, bash (mac), GitHub Actions windows-latest.

---

## Gap Analysis (실측 기반)

| # | 항목 | Applio | PM 현재 | 격차 |
|---|---|---|---|---|
| G1 | Python 확보 | uv가 3.12 자체 다운로드 → 시스템 무의존 | py/winget/PATH 의존, 실패 시 popup+exit | 큼 |
| G2 | 의존성 설치 속도 | uv (torch 포함 수 분) | pip (torch 수백 MB, 느림) | 큼 |
| G3 | 설치 중 진행 표시 | uv 진행바 인라인 | 대부분 침묵, 실패 시 popup | 중간 |
| G4 | 헤드리스 안전성 | 프롬프트 없으면 일부 실패(단점) | popup은 headless에서 무한 대기 가능 (PM도 취약) | 중간 (양쪽 다) |
| G5 | GPU 폴백 env | MPS 폴백 플래그 내장 | 없음 (torch MPS 기본 동작, 명시적 제어 없음) | 작음 |
| G6 | 플랫폼 파일 정리 | mac/linux에서 .bat 삭제 | 안 함 (zip에 전부 포함) | 사소 |
| G7 | 시작메뉴/자동시작 | 없음(폴더 실행형) | 없음 | 중간 (우리만의 추가 개선) |

**PM이 이미 우위인 것 (유지):** DMG 읽기전용 복구, 기존 설치 마이그레이션(곡 데이터 보존), 자가업데이트 채널, 무인 견고함. Applio의 대화형 confirm/popup 패턴은 **도입 금지**.

---

## Phase 1: Windows uv 인스톨러 (G1+G2+G3)

### Task 1: uv 부트스트랩 헬퍼 작성
**Files:** Create `windows_uv.ps1` (repo root)
- 함수 `Ensure-Uv`: `%LOCALAPPDATA%\PM\uv\uv.exe`가 없으면 `https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-pc-windows-msvc.zip` 다운로드(Invoke-WebRequest, 진행 표시) 후 압축 해제. 실패 시 exit 1 (popup 없음).
- 함수 `Install-PMVenv`: `uv python install 3.12` → `uv venv backend\venv --python 3.12` → `uv pip install -r backend\requirements.txt --torch-backend=auto` (uv 0.6+ torch 백엔드 자동 선택) → `uv pip install -r requirements-windows.txt`
- 검증: `& backend\venv\Scripts\python.exe -c "import torch, fastapi"` exit 0.

### Task 2: windows_install.ps1에 uv 경로 통합 (기존 경로는 폴백)
**Files:** Modify `windows_install.ps1:1-110`
- 순서: `Ensure-Uv` 성공 → Install-PMVenv (빠른 경로). 실패/uv 미지원 → 기존 py/winget 로직 그대로 폴백 (삭제 금지).
- popup: `$env:PM_HEADLESS=1`이면 모든 `$wsh.Popup` 대신 `Write-Host` (CI 헤드리스 안전 — G4).

### Task 3: 설치 시간 측정 로그
- Install 시작/종료 타임스탬프 `Write-Host "[PM-INSTALL] elapsed ..."` → CI에서 측정 가능.

### Task 4: CI 검증
**Files:** Modify `.github/workflows/windows-test.yml`
- Install 단계에 `PM_HEADLESS=1` 환경변수, elapsed 로그 확인 assert.
- `gh run watch`로 전체 green 확인 (30분 타임아웃).

---

## Phase 2: 실행 경험 (트레이 승격 + 진행바)

### Task 5: INSTALL.bat/START.bat 리디렉션
- `START.bat` 상단에 안내 1줄 추가: "권장: START_TRAY.bat (트레이 모드)" 후 기존 동작 유지 (호환성).
- INSTALL.bat 완료 메시지에 "이제 START_TRAY.bat 실행" 추가.

### Task 6: 첫실행 자산 다운로드 진행바 (선택, G3 연장)
- demucs 모델 가중치는 현재 첫 스텝 분리 시 자동 다운로드(무표시) → 백엔드 기동 후 백그라운드 워밍업으로 선다운로드 + 트레이 툴팁에 진행 표시. (백엔드 코드: `backend/main.py` 기동 훅)
- 파일: Create `backend/warmup.py`, Modify `backend/main.py` (startup 이벤트에서 warmup 스레드).

### Task 7: MPS 폴백 플래그 (G5, mac)
**Files:** Modify `launcher.sh` / `run.sh`
- `export PYTORCH_ENABLE_MPS_FALLBACK=1` 추가 + demucs 호출부 MPS 디바이스 사용 확인 (`backend/main.py` 내 torch.device 결정 로직 점검 → device="cuda" if ... else "mps" if torch.backends.mps.is_available() else "cpu").

---

## Phase 3: 배포 UX (G7 + 우리 추가 개선)

### Task 8: Windows 시작메뉴 바로가기 + 자동시작
**Files:** Modify `windows_install.ps1`
- 성공 시: Start Menu에 `START_TRAY.bat` 바로가기(.lnk, WScript.Shell COM) 생성 + "부팅 시 자동 시작" 질의(Y/N) → schtasks 등록 `/sc onlogon`.
- CI/헤드리스에서는 자동으로 둘 다 생성(프롬프트 스킵).

### Task 9: mac 플랫폼 정리 (G6)
**Files:** Modify `install.sh` (mac 분기 끝)
- `find . -maxdepth 1 -name "*.bat" -delete` 1줄 추가.

### Task 10: 릴리스 + CI 확인
- `frontend/package.json` 버전 → 1.7.3
- `./build_update_zip.sh` && `./build_package_windows.sh` && `./build_package.sh`
- GitHub release v1.7.3 게시 (update.zip+manifest+win zip+DMG) → windows-test 자동 실행 green 확인 → Drive 미러 재발행 (pm-release 스킬 절차)

---

## Verification
- Windows CI: install elapsed < 10분 (uv 경로), `/` 200, tray import OK, pythonw 존재
- 수동: 실제 Windows에서 INSTALL→START_TRAY→브라우저 연결
- mac: install.sh 재실행 → 기존 설치 마이그레이션 무손상 (기존 테스트 HOLY_MIGRATE_TEST=1 활용)

## Risks / Tradeoffs
- uv torch 백엔드 자동선택은 uv 신규 기능 — 실패 시 기존 pip 폴백이 반드시 남아 있어야 함 (Task 2에서 보장)
- allmulti/ufw 같은 환경 이슈는 이번 범위 아님
- master_capable 등 Dante 관련 없음
- 릴리스는 기존 5~6 사용자에게 자동 푸시됨 — pm-release 스킬 게이트 준수 (SHY 승인 후)

## 진행 상황 (2026-12-08 업데이트)
- ✅ Task 1-3 (Phase 1): windows_uv.ps1 + uv 빠른 경로 + headless 안전 + BOM 수정 + CI 오버레이 — 커밋 4857c00
- ✅ Task 4: Windows CI 실측 — ① v1.7.1 zip: 시스템 Python venv 생성 실패(재현) ② BOM 수정 후 uv 경로: **GREEN 1m46s** (run 48210482051)
- ✅ Task 5: INSTALL/README 안내 갱신 (START_TRAY 권장)
- ✅ Task 6: backend/warmup.py — startup 이벤트에서 Demucs 가중치 백그라운드 선다운로드 (main.py 훅)
- ✅ Task 7: MPS — **이미 구현돼 있었음** (processor.py:367 demucs --device mps → CPU 폴백) — 계획서 작성 시 미파악
- ✅ Task 8: 시작메뉴 바로가기(트레이/콘솔 2종) + 부팅 자동시작(헤드리스=자동, 대화형=Y/N) — windows_install.ps1 §6-7
- ✅ Task 9: mac install.sh .bat 정리 1줄
- ✅ 패키징: build_package_windows.sh (assets 제외 → mac 전용물만 제외로 수정 + 신규 파일 필수검증 5건) + build_update_zip.sh (tray_app.pyw·requirements-windows.txt·아이콘 포함)
- 🔄 Task 10: v1.7.3 릴리스 — **SHY 승인 대기** (CI run 48211467487 검증 통과 후)

## Open Questions
- Windows 설치 위치: 기본은 zip 해제 위치(현행 유지) vs Program Files 설치? → 현행 유지 권장 (휴대성·권한 문제 없음)

---

## UI/UX 섹션 (2026-12-08 추가 — Applio vs PM 실화면 비교)

### Applio (Gradio 커스텀 다크테마) 강점
- 페이지 제목 + 한 줄 설명 + "User guide ↗" — 첫 방문자 즉시 이해
- 번호 단계 가이드(① Voice Model ② …) — 작업 순서를 UI가 안내
- 일관된 다크 테마 + 버전 배지, 빈 상태 설명 포함
- 약점: Gradio 리렌더 무거움, 고급 파라미터 전노출, 모바일 약함

### PM 강점 / 약점
- 강점: 연습 태스크 특화 한 화면(BPM·Key·스텝 토글), 앱형 툴바, 한국어 네이티브, ♥ Support 버튼
- 약점: ① 빈 상태가 텍스트 1줄 ② 로딩 표시 약함 ③ 툴바/스테이지 위계 동일 ④ 가이드 부재 ⑤ 액센트 컬러 다수

## Backlog (보류된 아이디어)
- **분리 엔진 교체 검토 (2026-12-10 보류)**: demucs는 유지보수 중단 상태. **참고 프로젝트 = ZFTurbo/Music-Source-Separation-Training (MSST, MIT, 활발)** — MVSEP의 엔진. mdx23c/htdemucs/bs_roformer/mel_band_roformer/segm_models 통합 트레이닝·추론, `pip install msst`, pretrained_models.md에 다중 스텝 모델 지속 추가(6스텝 HTDemucs4 = 우리가 쓰는 것과 동일 가중치 5c90dfd2, 메타 README도 piano 품질 부실 인정). 대체 후보 = BS-RoFormer viperx 1296(보컬 SDR 12.1dB, demucs 9.0 대비 압도)·Mel-Band RoFormer. 단 공개 체크포인트 대부분 2스텝(보컬/인스트루)이라 6스텝 악기 토글과 상충 + RoFormer는 CPU에서 더 무거움. **GPU 기기용 고품질 옵션 + 보컬 연습 특화 시 재검토**. 실청 비교 선행 조건.
- **앱 네이티브 래핑 (보류)**: Chrome --app 모드로 만족 시 유지. 부족하면 Tauri 래핑 (시스템 WebView, 경량).

### 적용 완료 (커밋 54b2267)
- 빈 상태 온보딩 카드: 🎤 제목 + 설명 + [Library 열기] + 💡 노래 추가 팁 — 프론트 out/ 빌드, 라이브 8011 즉시 반영 확인 (스크린샷 검증)

### 신규: YouTube 검색 탭 (2026-12-09, 커밋 d588307) — 확장 계획 대체
- **결정**: Chrome 확장은 CWS 게시 불가(YouTube 다운로더 정책) + Chrome 137+ --load-extension 제거 + Forcelist는 AD/MDM 머신만 지원(조사 확인) → **확장 없이 해결하는 방향으로 전환**
- 백엔드: `GET /yt/search?q=&limit=` — yt-dlp ytsearch --flat-playlist -J (cookies-from-browser env 지원) + main.py에 json/sys import 추가
- 프론트: Library ADD NEW SONG 카드에 검색창 + 결과 카드(썸네일·길이·업로더) + [+ Queue] → 기존 /queue POST 재사용
- **E2E 실측**: UI에서 "아이유" 검색 → 결과 표시 → + Queue 클릭 → demucs 분리 자동 시작(56% 확인) — 확장·클립보드·외부 브라우저 전부 불필요
- 남은 후보: 클립보드 감시(트레이 토글), pywebview 내장 브라우저(로그인 제약 주의) — 검색 탭으로 대부분 커버돼 우선순위 하향

### 남은 UI/UX 과제 (우선순위)
1. 각 뷰 제목 + 한 줄 설명 패턴 (Library/Settings에도)
2. 로딩 스켈레톤 (스텝 분리 진행률은 이미 백엔드 폴링 있음 → UI 노출 강화)
3. 스테이지 컨트롤 그룹핑 (재생 · 조성 · 스템 3블록 + 라벨)
4. 헤더 "User guide ↗" 링크 (GitHub README 연결)
5. 액센트 컬러 통일 (브랜드 오렌지)
- 원칙: Applio의 대화형 프롬프트/불필요 외부통신(Discord RPC) 패턴은 도입 금지
