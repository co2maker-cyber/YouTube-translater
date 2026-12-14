// 사이트 버전 기록. 업데이트할 때마다 맨 위에 한 줄 추가합니다(최신이 맨 위).
// 페이지 맨 아래에 최신 버전과 전체 기록이 표시됩니다.
export const VERSIONS = [
  { version: "1.10", date: "2026-12-14", note: "긴 영상(영화) 파일도 메모리 부족 없이: MP4 소리를 조금씩 읽어 인식, 자막 입힌 영상은 만들면서 바로 파일에 저장" },
  { version: "1.9", date: "2026-12-14", note: "페이지 맨 아래에 버전과 업데이트 기록 표시" },
  { version: "1.8.1", date: "2026-12-14", note: "README에 영화 자막식 번역과 새로 번역 버튼 설명" },
  { version: "1.8", date: "2026-12-14", note: "영화 자막처럼 번역(끊긴 줄을 문장 단위로 합침·두 줄 나눔) + 🔄 새로 번역" },
  { version: "1.7", date: "2026-12-13", note: "영상 파일로 자막 만들기 + 자막 입힌 영상 저장" },
  { version: "1.6", date: "2026-12-13", note: "Claude로 자연스러운 AI 번역 + 영상 소리 인식 번역" },
  { version: "1.5", date: "2026-12-13", note: "Cloudflare Worker로 링크 바로 번역" },
  { version: "1.4", date: "2026-12-13", note: "번역 진행 애니메이션과 예상 남은 시간" },
  { version: "1.3", date: "2026-12-13", note: "GitHub Actions 번역 대기열(언어 자동 인식)" },
  { version: "1.2", date: "2026-12-13", note: "사이트 주인의 Claude 키로 방문자 번역" },
  { version: "1.1", date: "2026-12-13", note: "웹 사이트 모드(GitHub Pages)와 전체화면 개선" },
  { version: "1.0", date: "2026-12-13", note: "YouTube 링크 번역 자막 첫 버전" },
];
