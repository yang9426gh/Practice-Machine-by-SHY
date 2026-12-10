#!/usr/bin/env bash
# PM 백엔드 재시작 + 헬스체크 + 엔드포인트 등록 확인 — 1커맨드
# (mac: launchd가 uvicorn을 KeepAlive 관리하므로 kill하면 자동 부활하며 새 코드 로드)
# 사용: ./tools/dev-restart.sh [--nowait]
set -uo pipefail
cd "$(dirname "$0")/.."

BASE="http://127.0.0.1:8011"
FAIL=0

echo "=== 1) 백엔드 재시작 (kill → launchd 자동 부활) ==="
pkill -f "uvicorn main:app" 2>/dev/null || true
for i in $(seq 1 15); do
  sleep 2
  curl -s -m 2 "$BASE/" >/dev/null 2>&1 && { echo "  ✓ 서버 부활 (시도 $i)"; break; }
  [ "$i" = "15" ] && { echo "  ✗ 서버 부활 실패 (15회)"; FAIL=1; }
done

echo "=== 2) 엔드포인트 등록 확인 (openapi) ==="
for ep in "/yt/search" "/queue" "/tracks" "/presets" "/update/check" "/library/import"; do
  if curl -s -m 5 "$BASE/openapi.json" | grep -q "\"$ep\""; then
    echo "  ✓ $ep"
  else
    echo "  ✗ $ep 미등록 — 서버가 옛 코드로 돌고 있을 가능성"
    FAIL=1
  fi
done

echo "=== 3) 헬스 ==="
code=$(curl -s -o /dev/null -w "%{http_code}" -m 5 "$BASE/")
echo "  / -> HTTP $code (200 이어야 함)"
[ "$code" = "200" ] || FAIL=1

echo "=== 4) 프론트 빌드물 검증 ==="
[ -f frontend/out/index.html ] && echo "  ✓ frontend/out/index.html 존재 (수정 시 out/은 즉시 라이브 — 재시작 불필요)" || { echo "  ✗ out/index.html 없음"; FAIL=1; }

echo "=== 5) 최근 에러 로그 ==="
tail -3 backend/run.err 2>/dev/null || echo "  (run.err 없음)"

if [ "$FAIL" = "0" ]; then echo "✅ RESTART OK"; else echo "❌ RESTART FAIL — 위 항목 확인"; fi
exit $FAIL
