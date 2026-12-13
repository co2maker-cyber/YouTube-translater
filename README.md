# YouTube 번역 자막

YouTube 링크를 붙여넣으면 영상의 자막을 가져와 원하는 언어로 번역하고, 영상 위에 실시간으로 자막을 띄워 주는 웹 앱입니다.

## 기능

- **링크만 붙여넣기**: `watch`, `youtu.be`, `shorts`, `embed`, `live` 링크와 영상 ID 모두 지원
- **번역 엔진**: Claude(문맥을 이어 가며 자연스럽게 번역), YouTube 자동번역(무료), Google 번역(무료)
- **영상 위 자막 오버레이**: 번역만 / 번역+원문 / 원문만 표시, 글자 크기와 싱크 조절
- **전체화면**: 자막이 보이는 전체화면. 영상 오른쪽 위 버튼, `전체화면` 버튼, `F` 키로 들어가고, 화면 위쪽 도구바에서 자막 표시·크기를 바꾸거나 나갈 수 있습니다. 아이폰처럼 일반 전체화면이 안 되는 브라우저에서는 화면을 꽉 채우는 방식으로 바뀝니다. `C` 키로 자막 표시 방식을 돌아가며 바꿉니다.
- **자막 목록**: 현재 줄 강조, 자동 스크롤, 클릭하면 그 지점으로 이동, 검색
- **SRT / VTT 내보내기**, **자막 파일 업로드 번역**
- 번역 결과를 저장해 두어 같은 영상을 다시 열면 바로 나옵니다

## 설정 (GitHub에서만)

사이트는 **GitHub Pages**로, 자막을 가져오는 작은 Cloudflare Worker는 **GitHub Actions**로 배포합니다. PC에서 실행할 것은 없습니다. 브라우저는 보안 규칙(CORS) 때문에 YouTube 자막을 직접 읽을 수 없어서 Worker가 대신 가져옵니다.

1. **사이트**: GitHub Pages가 `main` 브랜치 루트를 배포합니다. 주소는 `https://co2maker-cyber.github.io/YouTube-translater/` 입니다.
2. **Cloudflare 토큰 만들기** (한 번만): Cloudflare 대시보드 → My Profile → API Tokens → Create Token → **Edit Cloudflare Workers** 템플릿. 계정 ID는 Workers & Pages 화면에 있습니다. 처음 쓰는 계정이면 Workers & Pages 화면을 한 번 열어 `workers.dev` 하위 도메인을 정해 두세요.
3. **GitHub 비밀값 넣기**: 저장소 → Settings → Secrets and variables → Actions → **New repository secret**
   - `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` (필수)
   - `ANTHROPIC_API_KEY` (선택): 넣으면 방문자가 키 없이 Claude 번역을 씁니다. 비용은 이 키로 청구됩니다.
4. **배포**: Actions 탭 → **Deploy Worker** → **Run workflow**. 테스트 → Worker 배포 → 동작 확인 → Worker 주소를 `assets/config.js`에 커밋 → 사이트 다시 빌드까지 자동으로 합니다. 이후에는 `worker/`나 번역 코드를 고쳐 main에 머지하면 자동으로 다시 배포됩니다.

### 사이트 키로 하는 Claude 번역

키는 Worker 비밀값으로만 보관되고 페이지에는 보이지 않습니다. 모든 방문자의 번역 비용이 이 키로 나가므로 Worker가 다음을 막습니다: `ALLOWED_ORIGINS`(github.io) 밖의 사이트, 방문자 IP마다 1분에 20번(한 번에 최대 80줄)을 넘는 요청. 모델은 `worker/wrangler.toml`의 `CLAUDE_MODEL`로 정합니다. 이 장치들은 완벽하지 않으므로 **Claude Console에서 키의 월 사용 한도를 꼭 정해 두세요.** 키를 바꾸거나 빼려면 GitHub 비밀값을 고치고 워크플로를 다시 실행하세요(비밀값을 지우면 새로 넣지 않을 뿐 Worker에 남은 키는 Cloudflare 대시보드에서 지워야 합니다).

방문자는 사이트의 **설정**에 본인 Anthropic API 키를 넣어 그 키로 번역할 수도 있습니다. 키는 그 브라우저에만 저장되고 api.anthropic.com으로만 전송됩니다. Claude SDK는 외부 CDN이 아니라 저장소의 `assets/vendor/anthropic-sdk.js`(1.20.0 고정)에서 불러옵니다.

Worker가 없어도 **자막 파일 업로드**로는 번역할 수 있습니다.

## 구조

```
index.html          화면
assets/
  app.js            플레이어, 자막 오버레이, 전체화면, 자막 목록
  engine.js         Worker로 자막 가져오기, Google/Claude 번역, SRT/VTT 파싱
  claude.js         Claude 프롬프트와 응답 형식 (브라우저와 Worker가 함께 씀)
  config.js         사이트 기본 설정 (Worker 주소, 배포 워크플로가 채움)
  vendor/           고정 버전 Claude SDK
worker/             Cloudflare Worker: YouTube 자막 중계, 사이트 키 Claude 번역
.github/workflows/  Worker 배포
tests/js/           node --test
```

## 알아둘 점

- 자막(수동 또는 자동 생성)이 있는 영상만 링크로 번역할 수 있습니다. 자막이 없으면 파일 업로드를 쓰세요.
- YouTube는 클라우드 서버의 요청을 막기도 합니다. Worker가 막히면 잠시 후 다시 시도하거나 자막 파일을 업로드하세요.
- Google 번역(무료)은 공식 API가 아닌 공개 주소를 쓰므로 갑자기 막힐 수 있습니다.
- YouTube 플레이어 자체의 전체화면 버튼은 자막이 가려지므로 숨겼습니다. 사이트의 전체화면 버튼을 쓰세요.

## 테스트

```bash
npm test        # Node 20+
```

`worker/`의 Claude SDK를 새 버전으로 바꾸려면 `npm run vendor-sdk`.
