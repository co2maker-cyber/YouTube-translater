// 사이트 기본 설정.
window.APP_CONFIG = {
  // 자막 중계(Cloudflare Worker) 주소. GitHub Pages에서 열었을 때 이 주소로 자막을 가져와 바로 번역합니다.
  // Cloudflare 주소(*.workers.dev)에서 열면 같은 주소를 쓰므로 이 값은 쓰지 않습니다.
  relayUrl: "https://youtube-translater.rot744891.workers.dev",
  // 번역 대기열(GitHub Actions)이 있는 저장소. 중계 서버에 연결할 수 없을 때 안내에 씁니다.
  repo: "co2maker-cyber/YouTube-translater",
};
