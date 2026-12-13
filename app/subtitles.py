"""Parse uploaded SRT / WebVTT subtitle files into segments."""
from __future__ import annotations

import re

from .youtube import Segment

_TS = r"(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})"
_CUE = re.compile(_TS + r"\s*-->\s*" + _TS)
_TAG = re.compile(r"<[^>]+>")


def _sec(h, m, s, ms) -> float:
    return int(h or 0) * 3600 + int(m) * 60 + int(s) + int(ms.ljust(3, "0")) / 1000


def parse_subtitles(content: str) -> list[Segment]:
    content = content.replace("\r\n", "\n").replace("\r", "\n").lstrip("﻿")
    segments: list[Segment] = []
    for block in re.split(r"\n\s*\n", content):
        lines = [l for l in block.split("\n") if l.strip()]
        for i, line in enumerate(lines):
            m = _CUE.search(line)
            if not m:
                continue
            start = _sec(*m.groups()[:4])
            end = _sec(*m.groups()[4:])
            text = " ".join(_TAG.sub("", l).strip() for l in lines[i + 1:]).strip()
            if text:
                segments.append(Segment(start, max(0.0, end - start), text))
            break
    if not segments:
        raise ValueError("자막 파일을 해석하지 못했습니다. SRT 또는 VTT 형식인지 확인하세요.")
    return segments
