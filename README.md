# YouTube 번역 자막

YouTube 영상의 자막을 GitHub Actions에서 번역해 저장해 두고, GitHub Pages 사이트에서 영상 위에 번역 자막을 띄워 보는 웹 앱입니다. GitHub만 씁니다.

## 기능

- **번역 대기열**: GitHub Actions에 링크를 넣고 실행하면 자막을 가져와 번역해 사이트에 올립니다. `watch`, `youtu.be`, `shorts`, `embed`, `live` 링크와 영상 ID 모두 지원
- **번역된 영상 목록**: 사이트 첫 화면에서 골라 바로 봅니다
- **번역 방식**: Claude(문맥을 이어 가며 자연스럽게 번역, 저장소 주인의 키), YouTube 자동번역(무료), Google 번역(무료)
- **영상 위 자막 오버레이**: 번역만 / 번역+원문 / 원문만 표시, 글자 크기와 싱크 조절
- **전체화면**: 자막이 보이는 전체화면. 영상 오른쪽 위 버튼, `전체화면` 버튼, `F` 키로 들어가고, 화면 위쪽 도구바에서 자막 표시·크기를 바꾸거나 나갈 수 있습니다. 아이폰처럼 일반 전체화면이 안 되는 브라우저에서는 화면을 꽉 채우는 방식으로 바뀝니다. `C` 키로 자막 표시 방식을 돌아가며 바꿉니다.
- **자막 목록**: 현재 줄 강조, 자동 스크롤, 클릭하면 그 지점으로 이동, 검색
- **SRT / VTT 내보내기**, **자막 파일 업로드 번역**

## 설정

모두 GitHub 화면에서 합니다.

1. **사이트**: GitHub Pages가 `main` 브랜치 루트를 배포합니다. 주소: `https://co2maker-cyber.github.io/YouTube-translater/`
2. **Claude 키 넣기 (선택)**: 저장소 → Settings → Secrets and variables → Actions → **New repository secret** → 이름 `ANTHROPIC_API_KEY`. 없으면 YouTube 자동번역을 씁니다. 모델을 바꾸려면 같은 화면의 Variables 탭에 `CLAUDE_MODEL`을 넣으세요(기본 `claude-opus-5-5`).

## 영상 번역하기

1. 저장소 → **Actions** → **Translate video** → **Run workflow**
2. YouTube 링크, 언어, 번역 방식(auto / claude / youtube / google)을 고르고 실행
3. 1~2분 뒤 사이트의 **번역된 영상** 목록에 나타납니다. `?v=<영상ID>&lang=ko` 주소로 바로 열 수도 있습니다.

결과는 `data/<영상ID>.<언어>.json`으로 저장소에 커밋됩니다. 같은 영상·언어를 다시 실행하면 덮어씁니다.

- 저장소에 쓰기 권한이 있는 사람만 실행할 수 있어서, Claude 비용은 직접 실행한 만큼만 나갑니다. 그래도 Claude Console에서 키의 월 사용 한도를 정해 두면 안전합니다.
- YouTube가 GitHub 서버의 요청을 막을 수 있습니다. 그러면 실행이 "YouTube가 요청을 차단했습니다"로 실패합니다. 잠시 뒤 다시 실행하거나, 자막 파일을 사이트에 직접 올려 번역하세요.

## 사이트에서 자막 파일 번역

자막이 없는 영상이나 Actions가 막힐 때는 사이트의 **자막 파일 직접 업로드**에 SRT/VTT 파일을 올리면 브라우저에서 바로 번역합니다. Google 번역(무료) 또는 방문자 본인의 Claude 키(**설정**에 입력, 그 브라우저에만 저장, api.anthropic.com으로만 전송)를 씁니다. Claude SDK는 외부 CDN이 아니라 저장소의 `assets/vendor/anthropic-sdk.js`(1.20.0 고정)에서 불러옵니다.

## 구조

```
index.html          화면
assets/
  app.js            번역된 영상 목록, 플레이어, 자막 오버레이, 전체화면, 자막 목록
  engine.js         저장된 번역 불러오기, Google/Claude 번역, SRT/VTT 파싱 (사이트와 Actions가 함께 씀)
  claude.js         Claude 프롬프트와 응답 형식
  config.js         사이트 기본 설정
  vendor/           고정 버전 Claude SDK
scripts/
  translate.mjs     번역 대기열 작업: 자막 가져오기 → 번역 → data/에 저장
  youtube.mjs       YouTube 자막 가져오기
data/               번역 결과 (Actions가 커밋)
.github/workflows/  translate.yml (번역 대기열), test.yml (테스트)
tests/js/           node --test
```

## 알아둘 점

- 자막(수동 또는 자동 생성)이 있는 영상만 링크로 번역할 수 있습니다.
- Google 번역(무료)은 공식 API가 아닌 공개 주소를 쓰므로 갑자기 막힐 수 있습니다.
- YouTube 플레이어 자체의 전체화면 버튼은 자막이 가려지므로 숨겼습니다. 사이트의 전체화면 버튼을 쓰세요.

## 테스트

```bash
npm test        # Node 20+
```

Claude SDK를 새 버전으로 바꾸려면 `npm run vendor-sdk`.
