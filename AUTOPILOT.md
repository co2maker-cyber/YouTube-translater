# AUTOPILOT

YouTube 번역 자막 사이트 자동 작업 일지. 매시간 실행이 이 파일을 읽고 고쳐 써서 작업 브랜치 `claude/magical-edison-utb8mw`에 커밋·푸시한다. 이 파일이 유일한 기억이다. (비밀값 금지: 공개 저장소)

## 목표
- 음성 인식 정확도 더 올리기 (음악·효과음 섞인 영화 소리)
- 노래 가사 자막 개선 (빠짐·틀림 줄이기)
- 자막 입힌 영상 화질·호환성 (윈도우 재생기, AC3 등 소리 형식)
- 버그 찾기·정리
- 완료 조건: 각 항목에서 측정 가능한 개선을 사이트에 반영하고, 더 할 만한 개선이 없거나 사용자가 중지할 때

## 규칙
- 작업 위치: 클라우드 작업 공간 + GitHub co2maker-cyber/YouTube-translater, 작업 브랜치 `claude/magical-edison-utb8mw`
- 머지: `npm ci && npm test` 통과하면 PR 만들어 main에 머지 허용 (사용자 승인 2026-12-18). `gh api -X PUT repos/co2maker-cyber/YouTube-translater/pulls/N/merge -f merge_method=merge` (405면 몇 초 뒤 재시도). 머지 성공 확인 후 `git fetch origin main && git checkout -B claude/magical-edison-utb8mw origin/main && git push origin claude/magical-edison-utb8mw`. 사이트 https://youtube-translater.rot744891.workers.dev/assets/version.js 로 배포 확인 (GitHub "Workers Builds" failure여도 배포되는 경우 많음)
- CLAUDE.md: 사이트 바꾸는 PR마다 `assets/version.js` VERSIONS 맨 위 한 줄 (기능 둘째 자리, 수정 셋째 자리)
- 비용 드는 시험: 조금 허용 (실제 서버 /api/listen에 1분짜리 시험 소리 몇 개, 하루 몇 달러 이내)
- 금지: 비밀값 커밋, YouTube 영상/소리 내려받기·차단 우회, 알려진 가사를 기억으로 채우기(저작권)
- 무응답 시: 안전한 작업만 계속 (테스트 통과하는 작은 개선, 측정, 조사)
- 시험 소리 다시 만들기 (세션마다 사라짐): archive.org(User-Agent 일반 이름) LibriVox 러시아어 `childhood_2312_librivox` 첫 mp3의 30~90초, 중국어 `art_of_war_chinese_1506_librivox` 60~120초. 음악: 78rpm 보컬 `78_harlem-sandman-steppin-out-with-my-baby_the-dinning-sisters-artie-dunn-the-three-su_gbia0520873b`, 스테레오 `NowhereLand_201610`. 말소리 활성 구간 기준 SNR로 섞음(5dB/0dB, 스테레오는 말소리 가운데 -5dB). 사이트와 같은 흐름(listen.js listenChunk quality "file" → refineTimes → songGaps → quality "song")으로 실제 서버 호출, 깨끗한 소리 결과를 기준으로 글자 오류율(CER, 문장부호 제거·소문자·ё→е) 비교
- 서버 점검: /api/listen 요청에 `debug: true`면 Whisper 원래 결과(raw), 응답 `asr`(nova-3+whisper/whisper), `asr_note`

## 현재 상태
진행 중

## 다음 할 일
1. 버그: 최근 변경(v1.33~v1.39: 노래 다시 듣기, Nova-3+Whisper 합치기, 10초 조각, 스테레오 가운데 뽑기, MKV 읽기) 코드 검토 → 찾은 버그 고치기
2. 노래: 저작권 끝난 러시아어/중국어 노래 녹음(archive.org 78rpm 등) 찾아 시험 소리 만들고 노래 자막 빠짐·틀림 측정 → 개선
3. 인식: 0dB(음악=대사 크기)에서 결과가 흔들리는 원인 — debug 출력에 Nova-3 줄·합친 줄·Claude 입력 추가해서 확인
4. 자막 입힌 영상/호환성: AC3/EAC3 소리 MKV 처리 방법 조사 (브라우저에서 풀 수 있는 WASM 디코더 등, 라이선스 확인)

## 승인 대기 (아직 반영 안 됨)
- 없음

## 답변 대기 질문
- 없음

## 기록
- 2026-12-18 사용자 답변: 우선순위 '버그 검토부터' (다음 할 일 1번 그대로)
- 2026-12-18 12:45 (KST) 1회차: 예약 작업 설정(매시간 :41, 새 세션, 휴대폰 알림), 상태 파일을 저장소로(매시간 세션은 아티팩트 도구가 없음). 사이트 파일 목록(.assetsignore)상 AUTOPILOT.md는 사이트에 안 나감 확인. 최근 변경 일부 훑어봄(MKV 읽기·합치기·조각 인식) — 뚜렷한 버그 없음, 전체 검토는 다음 회차
- 2026-12-18 오토파일럿 시작. 사이트 v1.39. 지금까지 측정: 러시아어 낭독+보컬 음악 5dB CER 18.4%→0.7% (v1.37.2), 스테레오 -5dB 66~70%→9~22% (v1.38), 중국어 10초 조각 0~1.5%
