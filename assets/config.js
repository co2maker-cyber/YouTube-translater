// 사이트 기본 설정. Cloudflare Worker를 배포한 뒤 주소를 넣어 두면
// 방문자가 따로 설정하지 않아도 링크만으로 자막을 가져옵니다.
window.APP_CONFIG = {
  workerUrl: "", // 예: "https://yt-caption-relay.<계정>.workers.dev"
  claudeModel: "claude-opus-5-5",
};
