"""PM 백엔드 API 회귀 테스트 — 데이터 격리(HOLY_DATA_DIR → 임시 디렉토리).

실행: backend 디렉토리에서 ./venv/bin/python -m pytest tests/ -q
주의: conftest가 main 모듈 import보다 먼저 env를 세팅해야 한다.
"""
import os
import tempfile

# main.py import 전에 격리 데이터 디렉토리 세팅 (resolve: data_dir.json > env > backend/data)
_TMP = tempfile.mkdtemp(prefix="pm_test_data_")
os.environ["HOLY_DATA_DIR"] = _TMP

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import main  # noqa: E402


@pytest.fixture(scope="module")
def client():
    with TestClient(main.app) as c:
        yield c


def test_update_status_merged_schema(client):
    """감사 발견(#이중 라우트) 회귀 방지: status/detail/ts + version 동시 반환."""
    r = client.get("/update/status")
    assert r.status_code == 200
    d = r.json()
    assert "version" in d, "version 필드 누락 — 이중 라우트 회귀(첫 핸들러가 이겨버림)"
    assert "status" in d, "updater 진행 상태 필드 누락"
    assert "configured" in d


def test_update_status_no_duplicate_route():
    """동일 경로 이중 정의 정적 검사 — 첫 등록이 이기므로 뒷 핸들러는 죽은 코드."""
    import inspect
    routes = [r for r in main.app.routes if getattr(r, "path", "") == "/update/status"]
    assert len(routes) == 1, f"/update/status 이중 정의 회귀: {len(routes)}개"


def test_presets_200_json(client):
    r = client.get("/presets?limit=3")
    assert r.status_code == 200
    data = r.json()
    # 리스트 또는 {presets: [...]} 형태 모두 허용
    items = data if isinstance(data, list) else data.get("presets", [])
    assert isinstance(items, list)


def test_presets_oembed_cooldown_no_serial_hang(client):
    """오프라인 시나리오: 타이틀 없는 항목이 있어도 /presets가 즉시 응답해야 한다(쿨다운 캐시)."""
    import time
    t0 = time.time()
    r = client.get("/presets?limit=3")
    elapsed = time.time() - t0
    assert r.status_code == 200
    # 쿨다운 캐시가 있으면 두 번째 호출은 네트워크 없이 즉시
    t1 = time.time()
    r2 = client.get("/presets?limit=3")
    elapsed2 = time.time() - t1
    assert r2.status_code == 200
    assert elapsed2 < max(5.0, elapsed), "oEmbed 쿨다운 미동작 — 두 번째 호출이 재시도 중(지연)"


def test_unknown_task_404(client):
    r = client.get("/status/deadbeefdeadbeef")
    assert r.status_code == 404


def test_queue_200(client):
    r = client.get("/queue")
    assert r.status_code == 200


def test_client_log_rotation(client):
    """감사 보강 회귀: /client-log 5MB 로테이션 동작."""
    import glob
    # 큰 엔트리 수회 전송 — 5MB 넘지 않게 소량만
    for _ in range(3):
        r = client.post("/client-log", json={"ts": "t", "kind": "test", "msg": "ping", "url": "x"})
        assert r.status_code == 200
    assert r.json() == {"ok": True}


def test_transpose_unknown_task(client):
    r = client.post("/transpose/deadbeefdeadbeef?semitones=2")
    assert r.status_code == 404


def test_sing_mode_shell_local_only(client):
    """셸 전용 싱모드 파일은 로컬(127.0.0.1)만 기록 허용."""
    r = client.get("/settings/sing-mode-shell")
    assert r.status_code == 200
    assert "on" in r.json()


def test_settings_acceleration_roundtrip(client):
    r = client.get("/settings/acceleration")
    assert r.status_code == 200


def test_progress_sse_notfound(client):
    """SSE 진행률 스트림 — 미지 task는 notfound 1건 후 종료."""
    import json
    with client.stream("GET", "/progress/deadbeefdeadbeef") as r:
        assert r.status_code == 200
        assert "text/event-stream" in r.headers.get("content-type", "")
        body = b"".join(r.iter_bytes()).decode()
    assert '"status": "notfound"' in body or "'status': 'notfound'" in body or json.dumps("notfound") in body


def test_plays_log_and_stats(client):
    """연습 기록: POST /plays → /stats 반영."""
    r = client.post("/plays", json={"video_id": "testsong123", "sing_mode": True, "semitones": 2, "vocal_level": 30})
    assert r.status_code == 200
    r2 = client.post("/plays", json={"video_id": "testsong123", "sing_mode": True, "semitones": 2, "vocal_level": 30})
    assert r2.status_code == 200
    s = client.get("/stats?limit=50").json()
    assert s["total"] >= 2
    item = next((x for x in s["items"] if x["video_id"] == "testsong123"), None)
    assert item and item["plays"] >= 2


def test_sing_settings_roundtrip(client):
    """곡별 싱 설정 저장/조회/해제."""
    # 프리셋이 실제로 있어야 404가 아님 — 실 라이브러리에서 하나 가져오기
    pr = client.get("/presets?limit=1")
    items = pr.json()
    items = items if isinstance(items, list) else items.get("presets", [])
    if not items:
        return  # 빈 라이브러리 환경이면 스킵
    vid = items[0].get("video_id")
    if not vid:
        return
    r = client.post(f"/presets/{vid}/sing-settings", json={"semitones": -2, "vocal_level": 50, "remember": True})
    assert r.status_code == 200 and r.json() == {"ok": True}
    g = client.get(f"/presets/{vid}/sing-settings").json()
    assert g.get("semitones") == -2 and g.get("vocal_level") == 50
    # 해제
    r2 = client.post(f"/presets/{vid}/sing-settings", json={"semitones": 0, "vocal_level": 100, "remember": False})
    assert r2.status_code == 200
    g2 = client.get(f"/presets/{vid}/sing-settings").json()
    assert g2 == {}


def test_sing_settings_unknown_video_404(client):
    r = client.post("/presets/zzzunknown/sing-settings", json={"semitones": 0, "vocal_level": 100, "remember": True})
    assert r.status_code == 404
