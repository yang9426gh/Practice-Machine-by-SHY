#!/usr/bin/env bash
# PM 로컬 스모크 테스트 — 변경 후 회귀 검증용 (텍스트만 출력, 스크린샷 불필요)
# 사용: ./tools/smoke.sh [빠른모드: --quick]
#  - 엔드포인트 상태코드 + 핵심 마커 문자열을 검증 → FAIL이 나면 회귀 의심
#  - 새 엔드포인트/기능 추가 시 CHECKS에 한 줄 추가할 것 (회귀 베이스라인 유지)
set -uo pipefail
cd "$(dirname "$0")/.."

BASE="http://127.0.0.1:8011"
FAIL=0
QUICK="${1:-}"

check() { # check <설명> <기대조건>
  local desc="$1" expect="$2" got="$3"
  if [ "$got" = "$expect" ]; then
    echo "  ✓ $desc"
  else
    echo "  ✗ $desc — 기대:$expect 실제:$got"
    FAIL=1
  fi
}

get() { curl -s -o /dev/null -w "%{http_code}" -m "${2:-15}" "$BASE$1"; }
body() { curl -s -m "${2:-20}" "$BASE$1"; }

echo "=== PM smoke ($(date '+%H:%M:%S')) ==="

check "GET / (연습 UI)"           200 "$(get /)"
check "GET /library/ (Library)"   200 "$(get /library/)"

echo "=== 백엔드 API ==="
check "GET /tracks"               200 "$(get /tracks)"
check "GET /presets"              200 "$(get /presets)"
check "GET /queue"                200 "$(get /queue)"
check "GET /jobs"                 200 "$(get /jobs)"
check "GET /update/check"         200 "$(get /update/check)"

# 핵심 마커 — 응답 본문에 반드시 있어야 하는 문자열
if [ "$QUICK" != "--quick" ]; then
  check "tracks에 video_id 필드"   1 "$(body /tracks | grep -c '"video_id"' | head -1)"
  check "update/check에 update_available"  1 "$(body /update/check | grep -c '"update_available"')"
fi

echo "=== YouTube 검색 (네트워크 필요) ==="
if [ "$QUICK" = "--quick" ]; then
  echo "  - skip (--quick)"
else
  r=$(body "/yt/search?q=test&limit=2")
  check "GET /yt/search 응답 파싱" 1 "$(echo "$r" | grep -c '"results"')"
  n=$(echo "$r" | python3 -c "import json,sys; print(len(json.load(sys.stdin).get('results',[])))" 2>/dev/null || echo "0")
  echo "  검색 결과: ${n}건"
  [ "$n" -ge 1 ] || FAIL=1
fi

echo "=== 프론트 빌드물 ==="
check "out/index.html 존재"        0 "$([ -f frontend/out/index.html ] && echo 0 || echo 1)"
check "out/library/index.html"     0 "$([ -f frontend/out/library/index.html ] && echo 0 || echo 1)"

echo "=== Windows CI 최근 상태 ==="
last=$(gh run list --repo yang9426gh/Practice-Machine-by-SHY --workflow windows-test.yml --limit 1 --json conclusion --jq '.[0].conclusion' 2>/dev/null)
echo "  최근 CI conclusion: $last (success 이어야 함)"
[ "$last" = "success" ] || echo "  ⚠ CI 실패 상태 — 실패 원인: gh run view --log-failed"

if [ "$FAIL" = "0" ]; then echo "✅ SMOKE OK"; else echo "❌ SMOKE FAIL"; fi
exit $FAIL
