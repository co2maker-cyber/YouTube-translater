import asyncio
import json
import time
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app import main, translator
from app.subtitles import parse_subtitles
from app.youtube import Segment, TranscriptError, extract_video_id


@pytest.mark.parametrize("url", [
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://youtube.com/watch?feature=share&v=dQw4w9WgXcQ&t=10",
    "https://youtu.be/dQw4w9WgXcQ?si=abc",
    "https://www.youtube.com/shorts/dQw4w9WgXcQ",
    "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://www.youtube.com/embed/dQw4w9WgXcQ",
    "https://www.youtube.com/live/dQw4w9WgXcQ",
    "youtube.com/watch?v=dQw4w9WgXcQ",
    "dQw4w9WgXcQ",
])
def test_extract_video_id(url):
    assert extract_video_id(url) == "dQw4w9WgXcQ"


@pytest.mark.parametrize("url", ["", "https://example.com/watch?v=dQw4w9WgXcQ", "https://youtu.be/short"])
def test_extract_video_id_invalid(url):
    with pytest.raises(TranscriptError):
        extract_video_id(url)


def test_parse_srt_and_vtt():
    srt = "1\n00:00:01,000 --> 00:00:03,500\nHello\nworld\n\n2\n00:00:04,000 --> 00:00:05,000\n<i>Bye</i>\n"
    segs = parse_subtitles(srt)
    assert [(s.start, s.duration, s.text) for s in segs] == [(1.0, 2.5, "Hello world"), (4.0, 1.0, "Bye")]
    vtt = "WEBVTT\n\nintro\n00:01.000 --> 00:02.000 align:start\nHi\n\n01:00:00.500 --> 01:00:01.000\nLate"
    segs = parse_subtitles(vtt)
    assert segs[0].text == "Hi" and segs[1].start == 3600.5


class FakeStream:
    def __init__(self, calls, drop_first):
        self.calls, self.drop_first = calls, drop_first

    def __call__(self, **kw):
        self.kw = kw
        self.calls.append(kw)
        return self

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False

    async def get_final_message(self):
        payload = json.loads(self.kw["messages"][0]["content"])
        items = payload["translate"]
        if self.drop_first and len(self.calls) == 1:
            items = items[1:]  # simulate a missing id -> should be retried
        out = {"translations": [{"id": t["id"], "text": f"[{payload['target_language']}] {t['text']}"} for t in items]}
        return SimpleNamespace(stop_reason="end_turn", content=[SimpleNamespace(type="text", text=json.dumps(out))])


def fake_client(drop_first=False):
    calls = []
    stream = FakeStream(calls, drop_first)
    return SimpleNamespace(beta=SimpleNamespace(messages=SimpleNamespace(stream=stream))), calls


def test_translate_segments_batches_and_context(monkeypatch):
    monkeypatch.setattr(translator, "BATCH_SIZE", 4)
    segs = [Segment(i, 1, f"line {i}") for i in range(10)]
    client, calls = fake_client()
    progress = []
    asyncio.run(translator.translate_segments(segs, "ko", "en", client=client, on_progress=lambda d, t: progress.append((d, t))))
    assert all(s.translation == f"[Korean] line {i}" for i, s in enumerate(segs))
    assert len(calls) == 3 and progress[-1] == (3, 3)
    second = json.loads(calls[1]["messages"][0]["content"])
    assert [c["id"] for c in second["context"]] == [0, 1, 2, 3]
    assert calls[0]["output_config"]["format"]["type"] == "json_schema"
    assert calls[0]["model"] == translator.MODEL


def test_translate_retries_missing_ids():
    segs = [Segment(i, 1, f"l{i}") for i in range(3)]
    client, calls = fake_client(drop_first=True)
    asyncio.run(translator.translate_segments(segs, "ja", client=client))
    assert len(calls) == 2
    assert json.loads(calls[1]["messages"][0]["content"])["translate"] == [{"id": 0, "text": "l0"}]
    assert segs[0].translation == "[Japanese] l0"


def _wait(client, job_id):
    for _ in range(100):
        j = client.get(f"/api/jobs/{job_id}").json()
        if j["status"] != "running":
            return j
        time.sleep(0.05)
    raise AssertionError("job did not finish")


def test_api_youtube_engine(monkeypatch, tmp_path):
    monkeypatch.setattr(main, "CACHE_DIR", tmp_path)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("ANTHROPIC_AUTH_TOKEN", raising=False)

    def fake_fetch(vid, src, yt_to):
        assert yt_to == "ko"
        return [Segment(0, 2, "hello", "안녕")], "en"

    monkeypatch.setattr(main, "fetch_transcript", fake_fetch)
    with TestClient(main.app) as c:
        assert c.get("/api/config").json()["claude_available"] is False
        r = c.post("/api/translate", json={"url": "https://youtu.be/dQw4w9WgXcQ", "target_lang": "ko"})
        assert r.status_code == 200
        j = _wait(c, r.json()["job_id"])
        assert j["status"] == "done" and j["result"]["engine"] == "youtube"
        assert j["result"]["segments"][0]["translation"] == "안녕"
        # second request is served from cache
        r2 = c.post("/api/translate", json={"url": "dQw4w9WgXcQ", "target_lang": "ko"})
        assert c.get(f"/api/jobs/{r2.json()['job_id']}").json()["message"] == "완료 (캐시)"
        # claude engine without a key is rejected
        assert c.post("/api/translate", json={"url": "dQw4w9WgXcQ", "engine": "claude"}).status_code == 400
        assert c.post("/api/translate", json={"url": "nope"}).status_code == 400


def test_api_error_is_reported(monkeypatch, tmp_path):
    monkeypatch.setattr(main, "CACHE_DIR", tmp_path)

    def boom(*a):
        raise TranscriptError("이 영상에는 자막이 없습니다.")

    monkeypatch.setattr(main, "fetch_transcript", boom)
    with TestClient(main.app) as c:
        r = c.post("/api/translate", json={"url": "dQw4w9WgXcQ", "engine": "youtube"})
        j = _wait(c, r.json()["job_id"])
        assert j["status"] == "error" and "자막이 없습니다" in j["error"]


def test_index_served():
    with TestClient(main.app) as c:
        assert "YouTube 번역 자막" in c.get("/").text
        assert c.get("/assets/app.js").status_code == 200
        assert c.get("/assets/engine.js").status_code == 200


def test_api_translate_file(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test")

    async def fake_translate(segs, target, src, on_progress=None):
        for s in segs:
            s.translation = "번역:" + s.text
        on_progress(1, 1)

    monkeypatch.setattr(translator, "translate_segments", fake_translate)
    srt = b"1\n00:00:01,000 --> 00:00:02,000\nHello\n"
    with TestClient(main.app) as c:
        r = c.post("/api/translate-file", data={"url": "dQw4w9WgXcQ", "target_lang": "ko"},
                   files={"file": ("a.srt", srt, "application/x-subrip")})
        assert r.status_code == 200, r.text
        j = _wait(c, r.json()["job_id"])
        assert j["result"]["segments"][0]["translation"] == "번역:Hello"
        bad = c.post("/api/translate-file", data={"url": "dQw4w9WgXcQ"}, files={"file": ("a.srt", b"garbage")})
        assert bad.status_code == 400
