# PM installer — uv bootstrap helpers (Windows)
# Provides: Ensure-Uv, Install-PMVenv
# The fast path: uv downloads its own Python 3.12, so the system Python is irrelevant.

function Ensure-Uv {
    $script:UvExe = Join-Path $env:LOCALAPPDATA "PM\uv\uv.exe"
    if (Test-Path $script:UvExe) { return }
    # PS 5.1 + 구버전 Win10: TLS 1.2 미설정 시 연결 종료 계열 실패 방지
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}
    # ARM64 Windows는 x86_64 바이너리 불가 — pip 폴백 경로로 유도
    if ($env:PROCESSOR_ARCHITECTURE -match "ARM64") {
        throw "uv는 ARM64 Windows 미지원 — 기존 Python/pip 경로로 폴백됩니다"
    }
    Write-Host "📥 uv 다운로드 중..."
    $zip = Join-Path $env:TEMP "pm-uv.zip"
    $dest = Join-Path $env:TEMP "pm-uv"
    Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-pc-windows-msvc.zip" -OutFile $zip
    Expand-Archive -Path $zip -DestinationPath $dest -Force
    New-Item -ItemType Directory -Force -Path (Split-Path $script:UvExe) | Out-Null
    $exe = Join-Path $dest "uv.exe"
    if (-not (Test-Path $exe)) { throw "uv.exe not found in downloaded zip" }
    Copy-Item $exe $script:UvExe -Force
    Remove-Item $zip, $dest -Recurse -Force -ErrorAction SilentlyContinue
}

function Install-PMVenv {
    param([string]$Root, [string]$VenvPy)
    & $script:UvExe python install 3.12
    if ($LASTEXITCODE -ne 0) { throw "uv python install failed" }
    & $script:UvExe venv (Join-Path $Root "backend\venv") --python 3.12
    if (-not (Test-Path $VenvPy)) { throw "uv venv creation failed" }
    $env:UV_HTTP_TIMEOUT = "600"
    Write-Host "📦 의존성 설치 중 (uv — PyTorch 포함, 몇 분)..."
    & $script:UvExe pip install --python $VenvPy -r (Join-Path $Root "backend\requirements.txt")
    if ($LASTEXITCODE -ne 0) { throw "requirements install failed" }
    $reqWin = Join-Path $Root "requirements-windows.txt"
    if (Test-Path $reqWin) {
        & $script:UvExe pip install --python $VenvPy -r $reqWin
        if ($LASTEXITCODE -ne 0) { throw "requirements-windows 설치 실패 (exit $LASTEXITCODE)" }
    }
    & $VenvPy -c "import fastapi, uvicorn, demucs, soundfile" 2>$null
    if ($LASTEXITCODE -ne 0) { throw "dependency import check failed" }
}
