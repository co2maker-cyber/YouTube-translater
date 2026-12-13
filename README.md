# YouTube 번역 자막

YouTube 링크를 붙여넣으면 영상의 자막을 가져와 원하는 언어로 번역하고, 영상 위에 실시간으로 자막을 띄워 주는 웹 앱입니다.

## 기능

- **링크만 붙여넣기**: `watch`, `youtu.be`, `shorts`, `embed`, `live` 링크와 영상 ID 모두 지원
- **번역 엔진 두 가지**
  - **Claude**: 문맥을 이어 가며 자연스럽게 번역합니다 (`ANTHROPIC_API_KEY` 필요)
  - **YouTube 자동번역**: API 키 없이 바로 쓸 수 있습니다
- **영상 위 자막 오버레이**: 번역만 / 번역+원문 / 원문만 표시, 글자 크기와 싱크 조절, 자막이 보이는 전체화면
- **자막 목록**: 현재 줄 강조, 자동 스크롤, 클릭하면 그 지점으로 이동, 검색
- **SRT / VTT 내보내기**
- **자막 파일 업로드**: 자막이 없는 영상은 SRT/VTT 파일을 올려 번역할 수 있습니다
- 번역 결과는 `.cache/`에 저장되어 같은 영상을 다시 열면 바로 나옵니다

## 실행

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt

# Claude 번역을 쓰려면 (선택)
export ANTHROPIC_API_KEY=sk-ant-...

uvicorn app.main:app --reload
```

브라우저에서 http://localhost:8000 을 엽니다.
`http://localhost:8000/?v=<영상ID>&lang=ko` 처럼 주소로 바로 열 수도 있습니다.

## 설정 (환경변수)

| 변수 | 기본값 | 설명 |
|---|---|---|
| `ANTHROPIC_API_KEY` | – | 있으면 기본 엔진이 Claude, 없으면 YouTube 자동번역 |
| `CLAUDE_MODEL` | `claude-opus-5-5` | 번역에 쓸 Claude 모델 |
| `CLAUDE_EFFORT` | `low` | `low` / `medium` / `high` — 높을수록 신중하지만 느리고 비쌈 |
| `TRANSLATE_BATCH_SIZE` | `60` | 한 번에 번역할 자막 줄 수 |
| `TRANSLATE_CONCURRENCY` | `4` | 동시에 보낼 번역 요청 수 |
| `YT_PROXY` | – | YouTube가 서버 IP를 막을 때 쓸 HTTP 프록시 |
| `CACHE_DIR` | `.cache` | 번역 캐시 위치 |

## 구조

```
app/
  main.py        FastAPI 서버, 번역 작업(job) 관리, 캐시
  youtube.py     링크 파싱, 자막 가져오기 (youtube-transcript-api)
  translator.py  Claude 번역: 60줄씩 묶어서, 앞 5줄을 문맥으로 함께 보내고 JSON 스키마로 결과를 받음
  subtitles.py   SRT/VTT 파일 파싱
static/          프런트엔드 (YouTube IFrame API + 자막 오버레이)
tests/           pytest
```

## 알아둘 점

- 자막(수동 또는 자동 생성)이 있는 영상만 링크로 번역할 수 있습니다. 자막이 없으면 파일 업로드를 쓰세요.
- 클라우드 서버(AWS, GCP 등)에서 돌리면 YouTube가 자막 요청을 막는 경우가 많습니다. 로컬 PC에서 실행하거나 `YT_PROXY`를 설정하세요.
- Claude 번역은 Anthropic API 사용량만큼 비용이 듭니다.

## 테스트

```bash
pip install -r requirements-dev.txt
pytest
```
