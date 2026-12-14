# YouTube 번역 자막

YouTube 링크를 붙여넣으면 자막을 사람이 말하듯 자연스럽게 번역해서 영상 위에 띄워 주는 웹 앱입니다. 자막은 Cloudflare Worker가 가져오고, AI(Claude)가 앞뒤 문맥을 보며 번역합니다. AI를 쓸 수 없을 때는 YouTube 자동번역이나 Google 번역으로 보여 줍니다.

## 기능

- **링크로 바로 번역**: 사이트에 링크를 붙여넣고 **번역해서 보기**를 누르면 Cloudflare Worker가 자막을 가져오고 바로 번역합니다. `watch`, `youtu.be`, `shorts`, `embed`, `live` 링크와 영상 ID 모두 지원. 한 번 번역한 영상은 그 브라우저에 저장되어 다시 열면 바로 나옵니다
- **번역 대기열 (선택)**: GitHub Actions에 링크를 넣고 실행하면 번역해서 저장소에 저장하고, 모든 방문자의 **번역된 영상** 목록에 올립니다
- **번역된 영상 목록**: 사이트 첫 화면에서 골라 바로 봅니다
- **원문 언어 자동 인식**: 영상 자막의 언어를 그대로 알아내고, 업로드한 자막 파일은 Google이 언어를 감지합니다. 원문이 이미 고른 언어면 번역하지 않습니다
- **영화 자막처럼 AI 번역**: Claude가 끊긴 자동 자막 조각을 한 문장 단위 자막으로 합치고, 화자의 말투(반말/존댓말, 농담, 강의체)에 맞춰 실제로 말하듯 번역합니다. 군더더기 말은 빼고, 길면 두 줄로 나누며, 문장 끝 마침표는 쓰지 않습니다. **🔄 새로 번역**을 누르면 저장된 번역을 지우고 처음부터 다시 번역합니다. 사이트 주인의 Anthropic API 키(Cloudflare 비밀값)로 동작하며, 한 번 번역한 영상은 Cloudflare에 저장되어 다른 방문자에게는 요금 없이 바로 나옵니다
- **소리로 번역 (음성 인식)**: 자막이 없거나 부정확한 영상은 소리를 직접 알아듣고(Cloudflare Workers AI의 Whisper) Claude로 번역합니다.
  - **실시간**: 영상 아래 **🎧 소리 듣고 번역**을 누르고, 브라우저가 묻는 화면 공유에서 **이 탭**과 **탭 오디오 공유**를 고르면, 영상이 재생되는 동안 약 12초씩 듣고 5~15초 늦게 자막을 띄웁니다. PC의 크롬·엣지에서만 됩니다. 들은 자막은 브라우저에 저장되어 다음에 그 영상을 열면 바로 나옵니다
  - **파일**: **파일로 번역**에서 그 영상의 오디오·영상 파일(mp3, m4a, wav, mp4, webm)을 올리면 통째로 알아듣고 번역합니다. 휴대폰에서도 됩니다. 1시간 안쪽 파일을 권장합니다
- **기계 번역 (대체)**: AI 번역을 쓸 수 없을 때 YouTube 자동번역, 안 되면 Google 번역(무료)
- **영상 위 자막 오버레이**: 번역만 / 번역+원문 / 원문만 표시, 글자 크기와 싱크 조절
- **전체화면**: 자막이 보이는 전체화면. 영상 오른쪽 위 버튼, `전체화면` 버튼, `F` 키로 들어가고, 화면 위쪽 도구바에서 자막 표시·크기를 바꾸거나 나갈 수 있습니다. 아이폰처럼 일반 전체화면이 안 되는 브라우저에서는 화면을 꽉 채우는 방식으로 바뀝니다. `C` 키로 자막 표시 방식을 돌아가며 바꿉니다.
- **자막 목록**: 현재 줄 강조, 자동 스크롤, 클릭하면 그 지점으로 이동, 검색
- **SRT / VTT 내보내기**, **자막 파일 업로드 번역**
- **영상 파일로 시작**: YouTube 링크 없이 링크 칸 아래 **🎞 영상 파일로 시작**에서 가진 영상 파일을 올리면, 사이트에서 그 파일을 재생하면서 소리를 알아듣고(Whisper) AI로 번역한 자막을 띄웁니다. 자막 목록·전체화면·SRT/VTT 저장이 모두 되고, 아래 **자막 입힌 영상 저장**을 누르면 같은 파일에 자막을 입혀 바로 저장합니다. 영상 파일은 서버로 보내지 않고, 소리만 1분씩 잘라 음성 인식에 보냅니다. 같은 파일·언어는 브라우저에 저장되어 다시 올리면 바로 나옵니다
- **자막 입힌 영상 저장**: 영상 아래 **🎬 자막 입힌 영상 저장**에서 그 영상의 원본 파일(mp4 등)을 고르면, 지금 보이는 자막(표시 방식·글자 크기·싱크 그대로)을 화면에 입힌 영상을 만들어 내려받습니다. 브라우저 안에서 만들고 파일을 서버로 보내지 않습니다. 영상 길이만큼 시간이 걸리고 그동안 탭을 띄워 두어야 합니다(다른 탭으로 가면 잠시 멈췄다가 돌아오면 이어서 만듭니다). PC 크롬·엣지에서는 MP4로, 그 밖에는 WebM으로 저장됩니다. 남의 영상에 자막을 입혀 다시 올리는 것은 저작권에 걸릴 수 있으니 개인적으로만 쓰세요

## 사이트 주소와 배포

| 주소 | 배포 | 자막 가져오기 |
|---|---|---|
| `https://youtube-translater.rot744891.workers.dev` | Cloudflare (GitHub 연결, `main`에 푸시하면 자동) | 같은 주소의 `/api/captions` |
| `https://co2maker-cyber.github.io/YouTube-translater/` | GitHub Pages (`main` 브랜치 루트) | `assets/config.js`의 `relayUrl` (위 Cloudflare 주소) |

- Cloudflare 설정은 저장소 루트의 `wrangler.jsonc`에 있습니다. Worker 하나가 사이트 화면(`index.html`, `assets/`, `data/`)과 자막 중계(`/api/captions`)를 함께 제공합니다. 올릴 파일은 `.assetsignore`로 고릅니다.
- GitHub Pages 사이트가 자막 중계를 쓸 수 있도록 `wrangler.jsonc`의 `ALLOWED_ORIGINS`에 `https://co2maker-cyber.github.io`가 들어 있습니다. 다른 사이트는 쓸 수 없습니다.
- Cloudflare 무료 요금제로 동작합니다. AI 번역 결과 저장소(KV)는 첫 배포 때 Cloudflare가 자동으로 만듭니다.

## AI 번역 켜기 (Anthropic API 키)

1. https://console.anthropic.com 에서 API 키를 만듭니다. 결제 수단 등록과 **월 사용 한도(Spend limit)** 설정을 권장합니다.
2. Cloudflare 대시보드 → **Workers 및 Pages** → `youtube-translater` → **설정** → **변수 및 비밀**(Variables and Secrets) → **추가**
   - 유형: **비밀**(Secret), 이름: `ANTHROPIC_API_KEY`, 값: 만든 키
3. 저장하면 바로 적용됩니다. 키는 Cloudflare에만 있고 방문자에게 보이지 않습니다. (비밀값은 GitHub에서 다시 배포해도 지워지지 않습니다.)

키가 없으면 AI 번역 없이 기계 번역으로만 동작합니다.

**비용과 제한** (`wrangler.jsonc`에서 바꿀 수 있음)
- 모델 `CLAUDE_MODEL` = `claude-opus-5-5`, 생각 깊이 `CLAUDE_EFFORT` = `medium`. 대략 10분 영상에 300~500원, 1시간 영상에 2,000~3,000원, 2시간이 넘는 영화는 4,000원 안팎입니다(어림값, 실제는 말의 양에 따라 다름). `CLAUDE_EFFORT`를 `low`로 낮추면 더 싸고 빠릅니다.
- 같은 영상·언어는 30일 동안 저장해 두고 다시 요금을 내지 않습니다.
- 새 AI 번역은 하루 `DAILY_LIMIT` = 20개, 방문자마다 1분에 5번까지입니다. 한도를 넘으면 기계 번역으로 보여 줍니다.
- 자막 1,800줄이 넘는 아주 긴 영상은 AI로 번역하지 않고 기계 번역으로 보여 줍니다.
- 음성 인식은 하루 `DAILY_AUDIO_MINUTES` = 600분까지(사이트 전체, 한국 시간 오전 9시 초기화), 방문자마다 1분에 20조각까지입니다. Cloudflare Workers AI 무료 사용량은 하루 약 214분이고, 넘는 만큼은 Cloudflare 유료 요금제(Workers Paid, 월 5달러)에서 오디오 1분에 약 0.0005달러가 붙습니다(600분이면 하루 최대 약 0.19달러). 무료 요금제로 돌아가면 이 값을 180 정도로 낮추세요. 소리로 번역할 때 Claude 번역 요금은 따로 들며, 실시간은 빨리 번역하려고 `LISTEN_EFFORT` = `low`로 번역합니다.

## 번역 순서

**번역해서 보기**를 누르면 다음 순서로 찾습니다.
1. 이 브라우저에 저장해 둔 AI 번역
2. Cloudflare Worker의 AI 번역 (Cloudflare에 저장된 번역이 있으면 바로, 없으면 Claude로 새로 번역)
3. AI 번역을 쓸 수 없을 때: Actions로 저장해 둔 번역(`data/`) → Worker로 자막을 가져와 YouTube 자동번역, 안 되면 Google 번역
4. Worker에 연결할 수 없으면 Actions 번역 대기열 안내

## Actions로 미리 번역하기 (선택, 기계 번역)

1. 저장소 → **Actions** → **Translate video** → **Run workflow**
2. YouTube 링크, 번역할 언어, 번역 방식(auto: YouTube 자동번역, 안 되면 Google / youtube / google)을 고르고 실행. 원문 언어는 자동으로 알아냅니다
3. 1~2분 뒤 사이트의 **번역된 영상** 목록에 나타납니다. `?v=<영상ID>&lang=ko` 주소로 바로 열 수도 있습니다.

결과는 `data/<영상ID>.<언어>.json`으로 저장소에 커밋됩니다. 같은 영상·언어를 다시 실행하면 덮어씁니다.

- 저장소에 쓰기 권한이 있는 사람만 실행할 수 있습니다.
- YouTube가 GitHub 서버의 요청을 막을 수 있습니다. 그러면 실행이 "YouTube가 요청을 차단했습니다"로 실패합니다. 잠시 뒤 다시 실행하거나, 사이트에서 바로 번역하거나, 자막 파일을 올려 번역하세요.

## 사이트에서 자막 파일 번역

자막이 없는 영상이나 Actions가 막힐 때는 사이트의 **자막 파일 직접 업로드**에 SRT/VTT 파일을 올리면 브라우저에서 바로 번역합니다. 원문 언어는 Google이 자동으로 감지합니다.

## 구조

```
index.html          화면
wrangler.jsonc      Cloudflare Worker 설정 (.assetsignore: 올릴 사이트 파일)
worker/
  worker.js         Cloudflare Worker: 사이트 제공, AI 번역(/api/translate), 자막 중계(/api/captions)
  (worker.js)       음성 인식 /api/listen: 16kHz WAV 조각 → Whisper → Claude 번역
  claude.js         Claude 번역: 60줄씩, 앞 6줄·뒤 4줄을 문맥으로 함께 보내고 JSON 스키마로 줄마다 받음
  settings.js       재시도 횟수, 최대 자막 줄 수
assets/
  app.js            번역된 영상 목록, 플레이어, 자막 오버레이, 전체화면, 자막 목록
  burn.js           자막 입힌 영상 만들기: 원본 영상을 캔버스에 그리며 자막을 얹고 소리와 함께 녹화
  listen.js         소리로 번역: 탭 오디오 실시간 듣기, 오디오·영상 파일 읽기, 조용한 지점에서 조각 나누기
  engine.js         자막 중계 호출, 영상 번역 순서(YouTube → Google), 저장된 번역 불러오기, SRT/VTT 파싱 (사이트와 Actions가 함께 씀)
  config.js         사이트 기본 설정
scripts/
  translate.mjs     번역 대기열 작업: 자막 가져오기(언어 인식) → 번역 → data/에 저장
  youtube.mjs       YouTube 자막 가져오기 (Actions와 Cloudflare Worker가 함께 씀)
data/               번역 결과 (Actions가 커밋)
.github/workflows/  translate.yml (번역 대기열), test.yml (테스트)
tests/js/           node --test
```

## 알아둘 점

- 자막(수동 또는 자동 생성)이 있는 영상만 링크로 번역할 수 있습니다.
- YouTube 자동번역과 Google 번역은 기계 번역이라 말투나 문맥이 어색할 수 있습니다.
- YouTube는 자동번역 요청을 자주 거절합니다(429). 그때는 자동으로 Google 번역을 씁니다. YouTube가 Cloudflare의 자막 요청 자체를 막으면 "YouTube가 요청을 차단했습니다"가 나옵니다. 잠시 뒤 다시 시도하거나 자막 파일을 올리세요.
- Google 번역(무료)은 공식 API가 아닌 공개 주소를 쓰므로 갑자기 막힐 수 있습니다.
- YouTube 플레이어 자체의 전체화면 버튼은 자막이 가려지므로 숨겼습니다. 사이트의 전체화면 버튼을 쓰세요.

## 테스트

```bash
npm test                 # Node 20+
npx wrangler dev         # Cloudflare Worker를 내 PC에서 실행 (http://localhost:8787)
```
