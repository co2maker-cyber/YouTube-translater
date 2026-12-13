"""YouTube URL parsing and transcript (caption) fetching."""
from __future__ import annotations

import os
import re
from dataclasses import dataclass, asdict
from urllib.parse import parse_qs, urlparse

from youtube_transcript_api import (
    NoTranscriptFound,
    TranscriptsDisabled,
    VideoUnavailable,
    YouTubeTranscriptApi,
    YouTubeTranscriptApiException,
)
from youtube_transcript_api.proxies import GenericProxyConfig

_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")


class TranscriptError(Exception):
    """User-facing error while fetching captions."""


@dataclass
class Segment:
    start: float
    duration: float
    text: str
    translation: str = ""

    def to_dict(self) -> dict:
        return asdict(self)


def extract_video_id(url_or_id: str) -> str:
    """Accepts watch/shorts/embed/live/youtu.be URLs or a bare 11-char id."""
    s = (url_or_id or "").strip()
    if _ID_RE.match(s):
        return s
    if not re.match(r"^https?://", s):
        s = "https://" + s
    u = urlparse(s)
    host = (u.hostname or "").lower().removeprefix("www.").removeprefix("m.")
    candidate = None
    if host == "youtu.be":
        candidate = u.path.lstrip("/").split("/")[0]
    elif host.endswith("youtube.com") or host.endswith("youtube-nocookie.com"):
        if u.path == "/watch":
            candidate = parse_qs(u.query).get("v", [None])[0]
        else:
            m = re.match(r"^/(shorts|embed|live|v)/([^/?#]+)", u.path)
            if m:
                candidate = m.group(2)
    if candidate and _ID_RE.match(candidate):
        return candidate
    raise TranscriptError("올바른 YouTube 링크가 아닙니다.")


def _api() -> YouTubeTranscriptApi:
    proxy = os.getenv("YT_PROXY")
    if proxy:
        return YouTubeTranscriptApi(proxy_config=GenericProxyConfig(http_url=proxy, https_url=proxy))
    return YouTubeTranscriptApi()


def _clean(text: str) -> str:
    return re.sub(r"\s+", " ", text.replace("\n", " ")).strip()


def list_caption_languages(video_id: str) -> list[dict]:
    api = _api()
    try:
        tl = api.list(video_id)
    except YouTubeTranscriptApiException as e:
        raise TranscriptError(_explain(e)) from e
    return [
        {
            "code": t.language_code,
            "name": t.language,
            "generated": t.is_generated,
            "translatable": t.is_translatable,
        }
        for t in tl
    ]


def fetch_transcript(
    video_id: str,
    source_lang: str | None = None,
    youtube_translate_to: str | None = None,
) -> tuple[list[Segment], str]:
    """Return (segments, source_language_code).

    Picks a manually-created caption track first, then an auto-generated one.
    If ``youtube_translate_to`` is given, YouTube's own machine translation is
    applied and the translated text is put into ``Segment.translation``.
    """
    api = _api()
    try:
        tl = api.list(video_id)
        tracks = list(tl)
        if not tracks:
            raise TranscriptError("이 영상에는 자막이 없습니다.")
        transcript = None
        if source_lang:
            try:
                transcript = tl.find_transcript([source_lang])
            except NoTranscriptFound:
                transcript = None
        if transcript is None:
            manual = [t for t in tracks if not t.is_generated]
            transcript = (manual or tracks)[0]

        original = transcript.fetch()
        segments = [
            Segment(s.start, s.duration, _clean(s.text))
            for s in original
            if _clean(s.text)
        ]

        if youtube_translate_to and youtube_translate_to != transcript.language_code:
            if not transcript.is_translatable:
                raise TranscriptError("YouTube 자동 번역을 지원하지 않는 자막입니다.")
            translated = transcript.translate(youtube_translate_to).fetch()
            _merge_translation(segments, [(s.start, _clean(s.text)) for s in translated])
        return segments, transcript.language_code
    except TranscriptError:
        raise
    except YouTubeTranscriptApiException as e:
        raise TranscriptError(_explain(e)) from e


def _merge_translation(segments: list[Segment], translated: list[tuple[float, str]]) -> None:
    by_start = {round(st, 2): tx for st, tx in translated}
    for i, seg in enumerate(segments):
        tx = by_start.get(round(seg.start, 2))
        if tx is None and i < len(translated):
            tx = translated[i][1]
        seg.translation = tx or ""


def _explain(e: Exception) -> str:
    if isinstance(e, TranscriptsDisabled):
        return "이 영상은 자막이 비활성화되어 있습니다. 자막 파일(SRT/VTT)을 직접 업로드해 보세요."
    if isinstance(e, NoTranscriptFound):
        return "요청한 언어의 자막을 찾을 수 없습니다."
    if isinstance(e, VideoUnavailable):
        return "영상을 찾을 수 없거나 비공개 영상입니다."
    name = type(e).__name__
    if name in {"RequestBlocked", "IpBlocked"}:
        return ("YouTube가 서버의 요청을 차단했습니다(클라우드 IP 차단). "
                "로컬 PC에서 실행하거나 YT_PROXY 환경변수로 프록시를 설정하세요.")
    return f"자막을 가져오지 못했습니다: {name}"
