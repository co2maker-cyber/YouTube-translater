# YouTube 번역 자막

YouTube 링크를 붙여넣으면 영상의 자막을 가져와 원하는 언어로 번역하고, 영상 위에 실시간으로 자막을 띄워 주는 웹 앱입니다.

## 기능

- **링크만 붙여넣기**: `watch`, `youtu.be`, `shorts`, `embed`, `live` 링크와 영상 ID 모두 지원
- **번역 엔진**: Claude(문맥을 이어 가며 자연스럽게 번역), YouTube 자동번역(무료), Google 번역(무료, 웹 사이트 모드)
- **영상 위 자막 오버레이**: 번역만 / 번역+원문 / 원문만 표시, 글자 크기와 싱크 조절
- **전체화면**: 자막이 보이는 전체화면. 영상 오른쪽 위 버튼, `전체화면` 버튼, `F` 키로 들어가고, 화면 위쪽 도구바에서 자막 표시·크기를 바꾸거나 나갈 수 있습니다. 아이폰처럼 일반 전체화면이 안 되는 브라우저에서는 화면을 꽉 채우는 방식으로 바뀝니다. `C` 키로 자막 표시 방식을 돌아가며 바꿉니다.
- **자막 목록**: 현재 줄 강조, 자동 스크롤, 클릭하면 그 지점으로 이동, 검색
- **SRT / VTT 내보내기**, **자막 파일 업로드 번역**
- 번역 결과를 저장해 두어 같은 영상을 다시 열면 바로 나옵니다

## 실행 방법은 두 가지

### 1) 웹 사이트로 쓰기 (GitHub Pages + Cloudflare Worker)

서버 없이 브라우저에서 동작합니다. 브라우저는 보안 규칙(CORS) 때문에 YouTube 자막을 직접 읽을 수 없어서, 자막만 작은 Cloudflare Worker(무료)가 대신 가져옵니다. 번역은 브라우저에서 합니다.

1. **사이트**: 이 저장소의 GitHub Pages가 `main` 브랜치 루트를 배포하면 `https://<계정>.github.io/YouTube-translater/` 에서 열립니다.
2. **자막 중계 Worker 배포 — GitHub에서 (추천)**: PC에서 명령을 칠 필요가 없습니다.
   1. Cloudflare 대시보드 → My Profile → API Tokens → Create Token → **Edit Cloudflare Workers** 템플릿으로 토큰을 만듭니다. 계정 ID는 대시보드의 Workers & Pages 화면 오른쪽에 있습니다. 처음 쓰는 계정이면 Workers & Pages 화면을 한 번 열어 `workers.dev` 하위 도메인을 정해 두세요.
   2. GitHub 저장소 → Settings → Secrets and variables → Actions → **New repository secret**으로 `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, (방문자에게 Claude 번역을 제공하려면) `ANTHROPIC_API_KEY`를 넣습니다.
   3. Actions 탭 → **Deploy Worker** → **Run workflow**. 테스트 후 Worker를 배포하고, 나온 주소를 `assets/config.js`에 넣어 커밋하고, 사이트를 다시 빌드합니다. 이후에는 `worker/` 등을 고쳐 main에 머지하면 자동으로 다시 배포됩니다.

   **PC에서 직접 배포**하려면 (한 번만):
   ```bash
   cd worker
   npx wrangler login     # Cloudflare 계정으로 로그인 (무료)
   npx wrangler deploy    # https://yt-caption-relay.<계정>.workers.dev 주소가 나옵니다
   ```
   `worker/wrangler.toml`의 `ALLOWED_ORIGINS`는 `"https://co2maker-cyber.github.io"`로 정해 두어 다른 사이트에서는 쓸 수 없습니다. 저장소를 다른 계정으로 옮기면 이 값을 바꾸고 다시 배포하세요.
3. **Worker 주소 연결**: `assets/config.js`의 `workerUrl`에 주소를 넣어 커밋하면 모든 방문자가 바로 쓸 수 있습니다. 또는 사이트의 **설정**에서 입력해도 됩니다(그 브라우저에만 저장).
4. **사이트 키로 Claude 번역 제공(선택)**: 방문자가 키 없이 Claude 번역을 쓰게 하려면, 사이트 주인의 키를 Worker 비밀값으로 넣고 다시 배포합니다.
   ```bash
   cd worker
   npx wrangler secret put ANTHROPIC_API_KEY   # 키를 물어보면 붙여 넣기 (코드나 채팅에 쓰지 마세요)
   ```
   키는 Worker 안에만 있고 페이지에는 보이지 않습니다. 모든 방문자의 번역 비용이 이 키로 청구되므로 Worker가 다음을 막습니다: `ALLOWED_ORIGINS` 밖의 사이트, 방문자 IP마다 1분에 20번(한 번에 최대 80줄)을 넘는 요청. 모델은 `wrangler.toml`의 `CLAUDE_MODEL`로 정합니다. 사이트 확인은 브라우저에만 통하고 IP 제한도 완벽하지 않으므로, **Claude Console에서 이 키의 월 사용 한도를 꼭 정해 두세요.** 키를 빼려면 `npx wrangler secret delete ANTHROPIC_API_KEY`.
5. **본인 키로 Claude 번역(선택)**: 사이트의 **설정**에 본인 Anthropic API 키를 넣으면 사이트 키 대신 그 키로 번역합니다. 키는 그 브라우저에만 저장되고 api.anthropic.com으로만 전송됩니다. Claude SDK는 외부 CDN이 아니라 저장소의 `assets/vendor/anthropic-sdk.js`(1.20.0 고정)에서 불러옵니다. 키가 없으면 YouTube 자동번역이나 Google 번역을 씁니다.

Worker 없이도 **자막 파일 업로드**로는 번역할 수 있습니다.

### 2) Python 서버로 쓰기

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt

# Claude 번역을 쓰려면 (선택)
export ANTHROPIC_API_KEY=sk-ant-...

uvicorn app.main:app --reload
```

브라우저에서 http://localhost:8000 을 엽니다. 같은 화면이 서버 모드로 동작하고, API 키는 서버에만 있습니다.
`http://localhost:8000/?v=<영상ID>&lang=ko` 처럼 주소로 바로 열 수도 있습니다(웹 사이트 모드도 동일).

## Python 서버 설정 (환경변수)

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
index.html       화면 (GitHub Pages와 Python 서버가 함께 씀)
assets/
  app.js         플레이어, 자막 오버레이, 전체화면, 자막 목록. Python 서버가 있으면 서버 모드, 없으면 웹 사이트 모드
  engine.js      웹 사이트 모드: Worker로 자막 가져오기, 브라우저에서 Google/Claude 번역, SRT/VTT 파싱
  config.js      사이트 기본 설정 (Worker 주소)
  style.css
worker/          Cloudflare Worker: YouTube 자막 중계 (CORS 허용)
app/
  main.py        FastAPI 서버, 번역 작업(job) 관리, 캐시
  youtube.py     링크 파싱, 자막 가져오기 (youtube-transcript-api)
  translator.py  Claude 번역: 60줄씩 묶어서, 앞 5줄을 문맥으로 함께 보내고 JSON 스키마로 결과를 받음
  subtitles.py   SRT/VTT 파일 파싱
tests/           pytest, tests/js (node --test)
```

## 알아둘 점

- 자막(수동 또는 자동 생성)이 있는 영상만 링크로 번역할 수 있습니다. 자막이 없으면 파일 업로드를 쓰세요.
- YouTube는 클라우드 서버의 요청을 막기도 합니다. Python 서버는 로컬 PC에서 실행하거나 `YT_PROXY`를 설정하세요. Cloudflare Worker도 막힐 수 있으며, 그때는 잠시 후 다시 시도하거나 자막 파일을 업로드하세요.
- Google 번역(무료)은 공식 API가 아닌 공개 주소를 쓰므로 갑자기 막힐 수 있습니다.
- Claude 번역은 Anthropic API 사용량만큼 비용이 듭니다. 웹 사이트 모드에서는 입력한 사람의 키로 요금이 나갑니다.
- YouTube 플레이어 자체의 전체화면 버튼은 자막이 가려지므로 숨겼습니다. 사이트의 전체화면 버튼을 쓰세요.

## 테스트

```bash
pip install -r requirements-dev.txt
pytest
npm test        # 브라우저/Worker 코드 (Node 20+)
```
