"""FastAPI app: YouTube link -> captions -> translation -> synced subtitles."""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import time
import uuid
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import translator
from .subtitles import parse_subtitles
from .youtube import Segment, TranscriptError, extract_video_id, fetch_transcript, list_caption_languages

ROOT = Path(__file__).resolve().parent.parent
CACHE_DIR = Path(os.getenv("CACHE_DIR", ROOT / ".cache"))
CACHE_DIR.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="YouTube Translator")

Engine = Literal["auto", "claude", "youtube"]


class TranslateRequest(BaseModel):
    url: str
    target_lang: str = "ko"
    source_lang: str | None = None
    engine: Engine = "auto"


# ---------------------------------------------------------------- jobs
JOBS: dict[str, dict] = {}


def _new_job() -> dict:
    # Drop finished jobs older than an hour.
    now = time.time()
    for k in [k for k, j in JOBS.items() if now - j["created"] > 3600]:
        JOBS.pop(k, None)
    job = {"id": uuid.uuid4().hex, "status": "running", "progress": 0.0,
           "message": "자막을 가져오는 중…", "result": None, "error": None, "created": now}
    JOBS[job["id"]] = job
    return job


def _cache_path(*parts: str) -> Path:
    key = hashlib.sha256("|".join(parts).encode()).hexdigest()[:24]
    return CACHE_DIR / f"{key}.json"


def _resolve_engine(engine: Engine) -> str:
    if engine == "auto":
        return "claude" if translator.claude_available() else "youtube"
    if engine == "claude" and not translator.claude_available():
        raise HTTPException(400, "ANTHROPIC_API_KEY가 설정되지 않아 Claude 번역을 사용할 수 없습니다.")
    return engine


async def _run_job(job: dict, video_id: str, target: str, engine: str,
                   source_lang: str | None, segments: list[Segment] | None, cache: Path | None):
    try:
        if segments is None:
            segments, src = await asyncio.to_thread(
                fetch_transcript, video_id, source_lang,
                target if engine == "youtube" else None,
            )
        else:
            src = source_lang
        job["progress"] = 0.1
        if engine == "claude":
            job["message"] = f"Claude로 {len(segments)}개 자막 번역 중…"

            def progress(done: int, total: int):
                job["progress"] = 0.1 + 0.9 * done / total
                job["message"] = f"번역 중… ({done}/{total} 묶음)"

            await translator.translate_segments(segments, target, src, on_progress=progress)
        result = {
            "video_id": video_id, "source_lang": src, "target_lang": target, "engine": engine,
            "segments": [s.to_dict() for s in segments],
        }
        if cache:
            cache.write_text(json.dumps(result, ensure_ascii=False))
        job.update(status="done", progress=1.0, message="완료", result=result)
    except (TranscriptError, translator.TranslationError) as e:
        job.update(status="error", error=str(e))
    except Exception as e:  # noqa: BLE001 - report anything else to the UI
        job.update(status="error", error=f"알 수 없는 오류: {type(e).__name__}: {e}")


def _start(video_id, target, engine, source_lang, segments=None, cache=None) -> dict:
    job = _new_job()
    if cache and cache.exists():
        job.update(status="done", progress=1.0, message="완료 (캐시)", result=json.loads(cache.read_text()))
    else:
        asyncio.get_running_loop().create_task(
            _run_job(job, video_id, target, engine, source_lang, segments, cache))
    return {"job_id": job["id"], "video_id": video_id}


# ---------------------------------------------------------------- routes
@app.get("/api/config")
def config():
    return {
        "claude_available": translator.claude_available(),
        "model": translator.MODEL,
        "languages": translator.LANGUAGE_NAMES,
    }


@app.get("/api/captions")
async def captions(url: str):
    try:
        vid = extract_video_id(url)
        return {"video_id": vid, "tracks": await asyncio.to_thread(list_caption_languages, vid)}
    except TranscriptError as e:
        raise HTTPException(400, str(e))


@app.post("/api/translate")
async def translate(req: TranslateRequest):
    try:
        vid = extract_video_id(req.url)
    except TranscriptError as e:
        raise HTTPException(400, str(e))
    engine = _resolve_engine(req.engine)
    model = translator.MODEL if engine == "claude" else "yt"
    cache = _cache_path(vid, req.target_lang, req.source_lang or "", engine, model)
    return _start(vid, req.target_lang, engine, req.source_lang, cache=cache)


@app.post("/api/translate-file")
async def translate_file(url: str = Form(...), target_lang: str = Form("ko"),
                         source_lang: str | None = Form(None), file: UploadFile = File(...)):
    try:
        vid = extract_video_id(url)
    except TranscriptError as e:
        raise HTTPException(400, str(e))
    if not translator.claude_available():
        raise HTTPException(400, "자막 파일 번역에는 ANTHROPIC_API_KEY가 필요합니다.")
    raw = await file.read()
    if len(raw) > 5_000_000:
        raise HTTPException(413, "자막 파일이 너무 큽니다 (최대 5MB).")
    try:
        segments = parse_subtitles(raw.decode("utf-8", errors="replace"))
    except ValueError as e:
        raise HTTPException(400, str(e))
    return _start(vid, target_lang, "claude", source_lang or None, segments=segments)


@app.get("/api/jobs/{job_id}")
def job_status(job_id: str):
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "작업을 찾을 수 없습니다.")
    return {k: v for k, v in job.items() if k != "created"}


app.mount("/static", StaticFiles(directory=ROOT / "static"), name="static")


@app.get("/")
def index():
    return FileResponse(ROOT / "static" / "index.html")
