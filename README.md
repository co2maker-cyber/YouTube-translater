# YouTube 번역 자막

YouTube 링크를 붙여넣으면 자막을 바로 번역해서 영상 위에 띄워 주는 웹 앱입니다. 자막은 Cloudflare Worker가 가져오고, 번역은 브라우저에서 합니다. GitHub Actions로 미리 번역해 저장해 둘 수도 있습니다.

## 기능

- **링크로 바로 번역**: 사이트에 링크를 붙여넣고 **번역해서 보기**를 누르면 Cloudflare Worker가 자막을 가져오고 바로 번역합니다. `watch`, `youtu.be`, `shorts`, `embed`, `live` 링크와 영상 ID 모두 지원. 한 번 번역한 영상은 그 브라우저에 저장되어 다시 열면 바로 나옵니다
- **번역 대기열 (선택)**: GitHub Actions에 링크를 넣고 실행하면 번역해서 저장소에 저장하고, 모든 방문자의 **번역된 영상** 목록에 올립니다
- **번역된 영상 목록**: 사이트 첫 화면에서 골라 바로 봅니다
- **원문 언어 자동 인식**: 영상 자막의 언어를 그대로 알아내고, 업로드한 자막 파일은 Google이 언어를 감지합니다. 원문이 이미 고른 언어면 번역하지 않습니다
- **번역 방식**: YouTube 자동번역(무료), 안 되면 Google 번역(무료). AI(Claude)는 쓰지 않으며 키나 비밀값이 필요 없습니다
- **영상 위 자막 오버레이**: 번역만 / 번역+원문 / 원문만 표시, 글자 크기와 싱크 조절
- **전체화면**: 자막이 보이는 전체화면. 영상 오른쪽 위 버튼, `전체화면` 버튼, `F` 키로 들어가고, 화면 위쪽 도구바에서 자막 표시·크기를 바꾸거나 나갈 수 있습니다. 아이폰처럼 일반 전체화면이 안 되는 브라우저에서는 화면을 꽉 채우는 방식으로 바뀝니다. `C` 키로 자막 표시 방식을 돌아가며 바꿉니다.
- **자막 목록**: 현재 줄 강조, 자동 스크롤, 클릭하면 그 지점으로 이동, 검색
- **SRT / VTT 내보내기**, **자막 파일 업로드 번역**

## 사이트 주소와 배포

| 주소 | 배포 | 자막 가져오기 |
|---|---|---|
| `https://youtube-translater.rot744891.workers.dev` | Cloudflare (GitHub 연결, `main`에 푸시하면 자동) | 같은 주소의 `/api/captions` |
| `https://co2maker-cyber.github.io/YouTube-translater/` | GitHub Pages (`main` 브랜치 루트) | `assets/config.js`의 `relayUrl` (위 Cloudflare 주소) |

- Cloudflare 설정은 저장소 루트의 `wrangler.jsonc`에 있습니다. Worker 하나가 사이트 화면(`index.html`, `assets/`, `data/`)과 자막 중계(`/api/captions`)를 함께 제공합니다. 올릴 파일은 `.assetsignore`로 고릅니다.
- GitHub Pages 사이트가 자막 중계를 쓸 수 있도록 `wrangler.jsonc`의 `ALLOWED_ORIGINS`에 `https://co2maker-cyber.github.io`가 들어 있습니다. 다른 사이트는 쓸 수 없습니다.
- 넣을 키나 비밀값은 없습니다. Cloudflare 무료 요금제(하루 10만 요청)로 충분합니다.

## 번역 순서

**번역해서 보기**를 누르면 다음 순서로 찾습니다.
1. Actions로 저장해 둔 번역(`data/`)
2. 이 브라우저에 저장해 둔 번역
3. Cloudflare Worker로 자막을 가져와 바로 번역: YouTube 자동번역을 먼저 쓰고, YouTube가 거절하면 Google 번역
4. Worker에 연결할 수 없으면 Actions 번역 대기열 안내

## Actions로 미리 번역하기 (선택)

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
  worker.js         Cloudflare Worker: 사이트 제공 + 자막 중계(/api/captions)
assets/
  app.js            번역된 영상 목록, 플레이어, 자막 오버레이, 전체화면, 자막 목록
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
