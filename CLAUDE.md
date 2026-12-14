# 작업 규칙

- **업데이트할 때마다 버전 기록**: 사이트를 바꾸는 작업(PR)마다 `assets/version.js`의 `VERSIONS` 맨 위에 한 줄을 추가한다. 기능 추가·변경은 둘째 자리(1.9 → 1.10), 작은 수정·문서는 셋째 자리(1.9 → 1.9.1). 날짜는 그날, 설명은 사용자가 알아볼 한국어 한 줄. 페이지 맨 아래에 최신 버전과 기록이 표시된다.
- 저장소는 공개: API 키 등 비밀값을 파일에 쓰지 않는다.
- 테스트: `npm ci && npm test`
- 배포: Cloudflare Workers Builds가 프로덕션 브랜치 `main`을 실제 사이트(youtube-translater.rot744891.workers.dev)에 배포한다. 작업 브랜치는 PR로 main에 머지해야 사이트에 나간다. 머지 후 `gh api repos/co2maker-cyber/YouTube-translater/commits/main/check-runs`에서 "Workers Builds" 성공을 확인한다.
