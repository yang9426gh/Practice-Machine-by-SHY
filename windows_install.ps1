# Practice Machine by SHY - Windows first-time installer
# Python 3.10+ 가 없으면 winget으로 설치 시도, venv 생성, 의존성 설치.
$ErrorActionPreference = "Stop"
$Root = $PSScriptRoot
$VenvPy = Join-Path $Root "backend\venv\Scripts\python.exe"
$wsh = New-Object -ComObject WScript.Shell

$Headless = ($env:PM_HEADLESS -eq "1")
$InstallStart = Get-Date
function Show-Fail([string]$msg) {
    Write-Host "❌ $msg"
    if (-not $Headless) { $wsh.Popup($msg, 0, "Practice Machine by SHY - 설치 실패") | Out-Null }
}

# ---------- 0) uv 빠른 경로 (시스템 Python 무의존 — Applio 패턴) ----------
$uvDone = $false
$UvPs1 = Join-Path $PSScriptRoot "windows_uv.ps1"
if (Test-Path $UvPs1) {
    Write-Host "⚡ uv 기반 빠른 설치 시도 (Python 자동 다운로드)..."
    . $UvPs1
    try {
        Ensure-Uv
        Install-PMVenv -Root $Root -VenvPy $VenvPy
        if (Test-Path $VenvPy) { $uvDone = $true; Write-Host "⚡ uv 설치 경로 완료" }
    } catch {
        Write-Host "⚠ uv 경로 실패 — 기존 방식으로 폴백: $($_.Exception.Message)"
    }
}

Write-Host "============================================"
Write-Host " Practice Machine by SHY - 설치 (최초 1회)"
Write-Host "============================================"

function Invoke-PyCheck([string]$exe, [string]$flag) {
    try {
        if ($flag) { $ver = & $exe $flag -c "import sys; print('%d%02d' % (sys.version_info[:2]))" 2>$null }
        else { $ver = & $exe -c "import sys; print('%d%02d' % (sys.version_info[:2]))" 2>$null }
        if ($LASTEXITCODE -ne 0) { return $null }
        $n = 0
        if (-not [int]::TryParse("$ver".Trim(), [ref]$n)) { return $null }
        if ($n -ge 310) { return @{ exe = $exe; flag = $flag } }
    } catch { }
    return $null
}

# ---------- 1) Python 찾기 (uv 경로 실패 시에만) ----------
if (-not $uvDone) {
$py = $null
if (Get-Command py -ErrorAction SilentlyContinue) {
    foreach ($f in @("-3.13", "-3.12", "-3.11", "-3.10", "")) {
        $py = Invoke-PyCheck "py" $f
        if ($py) { break }
    }
}
if (-not $py) {
    foreach ($e in @("python", "python3")) {
        if (Get-Command $e -ErrorAction SilentlyContinue) {
            $py = Invoke-PyCheck $e ""
            if ($py) { break }
        }
    }
}

# ---------- 2) 없으면 winget으로 설치 ----------
if (-not $py) {
    Write-Host "📦 Python 없음 — winget으로 설치 시도..."
    if (Get-Command winget -ErrorAction SilentlyContinue) {
        winget install -e --id Python.Python.3.12 --accept-source-agreements --accept-package-agreements
        # 새로 설치된 경로를 현재 세션에 반영
        $env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")
        if (Get-Command py -ErrorAction SilentlyContinue) { $py = Invoke-PyCheck "py" "-3.12" }
        $py312 = Join-Path $env:LOCALAPPDATA "Programs\Python\Python312\python.exe"
        if (-not $py -and (Test-Path $py312)) { $py = @{ exe = $py312; flag = "" } }
    }
    if (-not $py) {
        Write-Host "❌ Python 3.10+ 필요 — https://www.python.org/downloads/ 에서 설치 후 INSTALL.bat 다시 실행"
        Show-Fail "Python이 필요합니다. python.org에서 Python 3.12를 설치한 뒤 INSTALL.bat을 다시 실행해 주세요."
        exit 1
    }
}
Write-Host "✔ python 확인 완료"

# ---------- 3) venv ----------
if (-not (Test-Path $VenvPy)) {
    Write-Host "📦 Python venv 생성..."
    if ($py.flag) { & $py.exe $py.flag -m venv (Join-Path $Root "backend\venv") }
    else { & $py.exe -m venv (Join-Path $Root "backend\venv") }
    if (-not (Test-Path $VenvPy)) {
        Write-Host "❌ venv 생성 실패"
        Show-Fail "venv 생성에 실패했습니다."
        exit 1
    }
}

# ---------- 4) 의존성 (PyTorch 포함 — 첫 설치는 몇 분) ----------
& $VenvPy -c "import fastapi, uvicorn, demucs, soundfile, imageio_ffmpeg, yt_dlp, pystray, PIL" 2>$null
if ($LASTEXITCODE -ne 0) {
    Write-Host "📦 의존성 설치 중 (PyTorch 다운로드 포함 — 몇 분 소요)..."
    & $VenvPy -m pip install --upgrade pip
    & $VenvPy -m pip install -r (Join-Path $Root "backend\requirements.txt")
    # ---------- Windows-only extras (tray launcher) ----------
    $ReqWin = Join-Path $Root "requirements-windows.txt"
    if (Test-Path $ReqWin) {
        Write-Host "📦 Windows 전용 구성요소 설치 (트레이)..."
        & $VenvPy -m pip install -r $ReqWin
    }
    if ($LASTEXITCODE -ne 0) {
        Write-Host "❌ 의존성 설치 실패 — 위 로그 확인"
        Show-Fail "의존성 설치에 실패했습니다. 창의 로그를 확인해 주세요."
        exit 1
    }
} else {
    Write-Host "✔ 의존성 이미 설치됨 — 건너뜀"
}
}  # end if (-not $uvDone)

Write-Host ("[PM-INSTALL] elapsed {0:N0}s" -f ((Get-Date) - $InstallStart).TotalSeconds)

# ---------- 5) 프론트 빌드물 확인 ----------
if (-not (Test-Path (Join-Path $Root "frontend\out\index.html"))) {
    Write-Host "⚠ frontend\out\index.html 없음 — 이 패키지에는 빌드물이 포함되어 있어야 합니다. (재빌드 안내: 개발자 README 참고)"
}

# ---------- 6) 시작메뉴 바로가기 ----------
try {
    $startMenu = [Environment]::GetFolderPath("Programs")
    $lnkDir = Join-Path $startMenu "Practice Machine by SHY"
    New-Item -ItemType Directory -Force -Path $lnkDir | Out-Null
    foreach ($pair in @(@("Practice Machine (트레이).lnk", "START_TRAY.bat"), @("Practice Machine (콘솔).lnk", "START.bat"))) {
        $lnk = $wsh.CreateShortcut((Join-Path $lnkDir $pair[0]))
        $lnk.TargetPath = (Join-Path $Root $pair[1])
        $lnk.WorkingDirectory = $Root
        $lnk.Save()
    }
    Write-Host "✔ 시작메뉴 바로가기 생성 완료"
} catch {
    Write-Host "⚠ 시작메뉴 바로가기 생성 실패: $($_.Exception.Message)"
}

# ---------- 7) 부팅 자동시작 (대화형=Y/N 질의, headless는 PM_AUTOSTART=1일 때만) ----------
$schedName = "PracticeMachine-Tray"
$doAuto = $true
if ($Headless) {
    $doAuto = ($env:PM_AUTOSTART -eq "1")
} else {
    $ans = Read-Host "부팅 시 자동 시작하시겠습니까? [Y/n]"
    if ($ans -match "^[Nn]") { $doAuto = $false }
}
if ($doAuto) {
    $scht = Join-Path $Root "START_TRAY.bat"
    schtasks /Create /F /TN $schedName /TR "`"$scht`"" /SC ONLOGON /RL LIMITED 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { Write-Host "✔ 부팅 시 자동 시작 등록 (schtasks: $schedName)" }
    else { Write-Host "⚠ 자동 시작 등록 실패 — 필요 시 수동 등록: schtasks /Create /F /TN $schedName /TR \`"$scht\`" /SC ONLOGON" }
}

Write-Host ""
Write-Host "✅ 설치 완료! START_TRAY.bat (트레이 모드, 권장) 또는 START.bat 을 실행하세요."
if (-not $Headless) { $wsh.Popup("설치가 완료되었습니다. START_TRAY.bat을 실행해 주세요.", 0, "Practice Machine by SHY - 설치 완료") | Out-Null }
Write-Host ("[PM-INSTALL-DONE] total elapsed {0:N0}s" -f ((Get-Date) - $InstallStart).TotalSeconds)
