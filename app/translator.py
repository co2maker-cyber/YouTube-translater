"""Subtitle translation with Claude.

Segments are translated in batches. Each batch carries a few preceding
segments as read-only context so pronouns, terminology and tone stay
consistent across batch boundaries. Output is constrained with a JSON schema
so every segment id comes back exactly once.
"""
from __future__ import annotations

import asyncio
import json
import os

import anthropic

from .youtube import Segment

MODEL = os.getenv("CLAUDE_MODEL", "claude-opus-5-5")
EFFORT = os.getenv("CLAUDE_EFFORT", "low")  # subtitle translation rarely needs deep reasoning
BATCH_SIZE = int(os.getenv("TRANSLATE_BATCH_SIZE", "60"))
CONTEXT_SIZE = 5
CONCURRENCY = int(os.getenv("TRANSLATE_CONCURRENCY", "4"))

LANGUAGE_NAMES = {
    "ko": "Korean", "en": "English", "ja": "Japanese", "zh-Hans": "Simplified Chinese",
    "zh-Hant": "Traditional Chinese", "es": "Spanish", "fr": "French", "de": "German",
    "pt": "Portuguese", "ru": "Russian", "vi": "Vietnamese", "th": "Thai",
    "id": "Indonesian", "it": "Italian", "ar": "Arabic", "hi": "Hindi", "tr": "Turkish",
}

SYSTEM_PROMPT = """You are a professional subtitle translator.
You receive numbered subtitle lines from a video transcript and translate each line into the target language.

- Translate every line in the "translate" list, keeping the same id. Output exactly one translation per id.
- Lines in "context" were translated earlier; use them only to keep meaning, names and tone consistent. Do not output them.
- Auto-generated captions often split sentences across lines and lack punctuation. Translate so that each line reads naturally on screen while staying aligned with what is said in that line's time window; do not move content between lines.
- Keep subtitles concise and natural, as a native speaker would write them. Keep proper nouns, brand names and code as appropriate for the target language.
- Sound tags like [Music] or [Applause] should be translated as tags, e.g. [음악].
- If a line is already in the target language, return it unchanged."""

SCHEMA = {
    "type": "object",
    "properties": {
        "translations": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {"id": {"type": "integer"}, "text": {"type": "string"}},
                "required": ["id", "text"],
                "additionalProperties": False,
            },
        }
    },
    "required": ["translations"],
    "additionalProperties": False,
}


class TranslationError(Exception):
    pass


def claude_available() -> bool:
    return bool(os.getenv("ANTHROPIC_API_KEY") or os.getenv("ANTHROPIC_AUTH_TOKEN"))


def language_name(code: str) -> str:
    return LANGUAGE_NAMES.get(code, code)


async def translate_segments(
    segments: list[Segment],
    target_lang: str,
    source_lang: str | None = None,
    client: anthropic.AsyncAnthropic | None = None,
    on_progress=None,
) -> None:
    """Fill ``Segment.translation`` in place."""
    if not segments:
        return
    client = client or anthropic.AsyncAnthropic()
    sem = asyncio.Semaphore(CONCURRENCY)
    batches = [range(i, min(i + BATCH_SIZE, len(segments))) for i in range(0, len(segments), BATCH_SIZE)]
    done = 0

    async def run(idx: range) -> None:
        nonlocal done
        async with sem:
            await _translate_batch(client, segments, idx, target_lang, source_lang)
        done += 1
        if on_progress:
            on_progress(done, len(batches))

    await asyncio.gather(*(run(b) for b in batches))


async def _translate_batch(client, segments, idx: range, target_lang, source_lang) -> None:
    ctx_start = max(0, idx.start - CONTEXT_SIZE)
    payload = {
        "source_language": language_name(source_lang) if source_lang else "auto-detect",
        "target_language": language_name(target_lang),
        "context": [{"id": i, "text": segments[i].text} for i in range(ctx_start, idx.start)],
        "translate": [{"id": i, "text": segments[i].text} for i in idx],
    }
    wanted = set(idx)
    result: dict[int, str] = {}
    for _attempt in range(2):
        missing = [i for i in idx if i not in result]
        payload["translate"] = [{"id": i, "text": segments[i].text} for i in missing]
        result.update(await _call_claude(client, payload))
        if wanted <= result.keys():
            break
    for i in idx:
        # Never leave a hole: fall back to the original line if one id is still missing.
        segments[i].translation = result.get(i) or segments[i].text


async def _call_claude(client, payload: dict) -> dict[int, str]:
    try:
        async with client.beta.messages.stream(
            model=MODEL,
            max_tokens=32000,
            system=SYSTEM_PROMPT,
            messages=[{"role": "user", "content": json.dumps(payload, ensure_ascii=False)}],
            output_config={"effort": EFFORT, "format": {"type": "json_schema", "schema": SCHEMA}},
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
        ) as stream:
            message = await stream.get_final_message()
    except anthropic.AuthenticationError as e:
        raise TranslationError("Anthropic API 키가 올바르지 않습니다.") from e
    except anthropic.RateLimitError as e:
        raise TranslationError("Claude API 사용량 한도에 도달했습니다. 잠시 후 다시 시도하세요.") from e
    except anthropic.APIStatusError as e:
        raise TranslationError(f"Claude API 오류 ({e.status_code}): {e.message}") from e
    except anthropic.APIConnectionError as e:
        raise TranslationError("Claude API에 연결할 수 없습니다.") from e

    if message.stop_reason == "refusal":
        raise TranslationError("Claude가 이 자막의 번역을 거절했습니다.")
    if message.stop_reason == "max_tokens":
        raise TranslationError("번역 응답이 너무 깁니다. TRANSLATE_BATCH_SIZE를 줄여 보세요.")
    text = next((b.text for b in message.content if b.type == "text"), "")
    try:
        data = json.loads(text)
    except json.JSONDecodeError as e:
        raise TranslationError("Claude 응답을 해석하지 못했습니다.") from e
    return {int(t["id"]): t["text"].strip() for t in data.get("translations", [])}
