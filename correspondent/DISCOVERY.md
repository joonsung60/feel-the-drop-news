# 국내 축제·호텔 발견 — 현재 동작 (2026-09-16)

## 범위와 실행

HTTP 발견 → 정밀 대기 → 명시적 모델 호출 → 기존 gate → 신규 raw_articles 저장.
기본 실행은 DB·LLM·브라우저·OCR를 호출하지 않는다. 초안·알림·게시·배포는 연결하지 않았다.
기존 crawler, HARVEST_PROMPT, gate, 모델 설정, DB 스키마, 스케줄은 이번 수정에서 변경하지 않았다.

```bash
cd /home/joonsung/feel-the-drop-news
PYTHONDONTWRITEBYTECODE=1 correspondent/.venv/bin/python correspondent/discovery.py --dry-run
# 기존 수집/모델 작업이 없고 일일 예산이 남았음을 확인한 뒤에만:
PYTHONDONTWRITEBYTECODE=1 correspondent/.venv/bin/python correspondent/discovery.py --precise --max-precise 1
```

기본 상태는 correspondent/logs/discovery-state.json, 일일 ledger는
correspondent/logs/discovery-precision-ledger.json이다. ledger는 상태 파일 변경으로 우회할 수 없다.
같은 날 더 큰 한도를 전달해도 최초 낮은 한도를 유지한다. 호출 전 예약·flock·원자 저장을 유지한다.
모델 실패/중단도 예약 예산을 소모한다. DB 중복은 모델 예산을 소모하지 않으며 다음 후보로 보충한다.

## 탐색·상태·비용

- 공식 3개 목록 각 1페이지. 상세 최대 10, 그중 키워드 없는 표본 최대 5. 동시 HTTP 2.
- HTTP 요청당 30초, 발견 단계 전체 300초, 응답당 4 MB. 정밀 모델 시간은 이 300초에 포함되지 않는다.
- 상세 신규/변경 우선, 마지막 성공 확인이 오래된 순으로 순환. 일반 재확인 24시간, 14일 이내 행사 6시간.
- 게시일은 행사일로 사용하지 않는다. 생략 범위는 명시된 연도 안에서만 해석한다.
- 현대는 호텔/리조트 계열사 카드만 상세 표본으로 선택한다. 일반적인 축제 제목은 표본 탐색을 유지한다.
- 상세에서 발견한 강한 신호와 목록 밖으로 밀린 미해결 후보도 로컬 상태에 남는다.
- precision_pending, needs_verification, failed를 구별한다. 같은 본문은 기존 gate 결과/사유를 재사용한다.
- 종료 행사는 상세/모델 예산을 소모하지 않는다. 목록 일정이 새로 바뀌면 신규 근거를 확인한다.

## 일시적 실패

모델 timeout/connection error, HTTP 408/429/500/502/503/504만 제한적으로 재시도한다.
30분 뒤 다음 명시적 실행에서 한 번만 재시도한다. 즉 같은 본문의 모델 시도는 최대 2회이며,
두 번째도 일일 모델 ledger 예산이 필요하다. 한 실행 안에서 자동 반복 호출하지 않는다.
DB 조회 오류도 같은 방식으로 1회 재시도하며 LLM 예산은 소모하지 않는다.
DB insert 일시 실패는 gate를 이미 통과한 payload만 보존하여 1회 재시도한다. LLM은 재호출하지 않는다.
기존 URL 충돌 무시 저장을 재사용하므로 응답 유실 후 재시도도 중복 원문을 만들지 않는다.
인증/접근 거절, 구조/JSON/의미 오류는 무조건 재시도하지 않는다. 소진된 실패는 검토 상태로 보존한다.
HTTP 상세도 일시 오류에 한해 다음 실행 30분 뒤 1회 재시도. redirect나 접근 제한을 우회하지 않는다.
발견 시간/요청 예산으로 미룬 것은 장애 시도로 계산하지 않는다.

## 프로그램별 근거

명시적 `체험 1`, `프로그램 2`, `PROGRAM 3` 구획을 본문과 각 이미지 alt에서 각각 추출한다.
옆 프로그램이나 페이지 공통 안내에서 날짜/시각/장소/입장을 보충하지 않는다.
자기 구획 안에 연도 있는 날짜·시각·장소·입장/참여 안내가 있는 강한 후보만 정밀 입력으로 사용한다.
완전한 공식 alt는 출처 필드를 기록한 텍스트 근거다. OCR 추정과 같지 않으며 자동 승인 근거도 아니다.
불완전/중복 충돌 라벨, 경계 불명, 병렬 무대 표는 검증 필요로 남긴다.
모든 페이지 형식을 임의로 해석하는 일반 프로그램 파서는 아니다. 명확한 프로그램 상세 URL이 있으면
외부 조사를 통해 확보하는 것이 추가 휴리스틱보다 우선이다.

한 페이지의 정밀 입력은 여러 명시적 프로그램 블록과 분리된 행사명 문맥을 포함한다.
실제 Ollama 호출은 한 번이다. 반환 항목을 기존 source binding으로 단일 프로그램에 결합한 뒤,
해당 텍스트만 기존 CorrespondentCrawler.harvest_page에 replay한다. replay는 추가 모델 호출이 아니다.
날짜 해석·gate·저장은 기존 함수를 사용한다. 근거가 섞인 항목, 모델이 누락한 프로그램은 검증 필요다.
프로그램 원문 URL은 공식 URL + #ftd-program-구획키다. 키는 출처 필드와 명시적 번호에서 만들며,
내용 수정으로 새 URL을 만들지 않는다. 동일 번호가 서로 다른 내용을 가리키면 자동 처리하지 않는다.
부분 저장은 개별 저장 결과와 미해결 프로그램을 함께 기록한다. 일부 저장으로 전체 성공을 표시하지 않는다.

## Suggest 연결

기존 crawler 저장 계약(origin=correspondent, suggestion_state=new, ingestion_run_id)을 그대로 사용한다.
기본 fresh_only_v1 풀은 최근 72시간 내 eligible 특파원 원문을 **여러 실행에서** 선택한다.
일반 Suggest는 RSS 요청이 없어도 특파원 후보를 선택한다. RSS 실행 ID가 명시됐지만 사용 가능한 RSS 실행이 없으면 빈 결과를 반환한다. RSS와 같은 실행 ID를 쓰는 특파원 원문은 일반 혼합 풀에서 제외한다. RSS가 있을 때 70/30 배분과 총 후보 상한은 유지한다.
strictScope(특정 ingestion 실행만 조회)는 그대로다. Daily Pipeline의 다른 strict 실행에 발견 결과를
임의로 합치지 않는다. 발견 수집을 운영에 편입할 때는 해당 ingestion ID를 Suggest에 명시적으로
넘기거나 일반 Suggest 경로를 사용해야 한다. 이 작업에서 실제 Suggest/초안 생성은 실행하지 않았다.

## 활성화 전 조치

1. 동일 상태 파일로 공식 3곳을 하루 1회 HTTP 탐색한다. 처음 정밀 한도는 1회/일.
2. 정밀 직전 Daily Pipeline/crawler/jobs/유효 lease/Ollama 연결이 모두 비활성인지 확인한다.
   전역 모델 스케줄러/예약은 추가하지 않았다. 작업이 겹치거나 불명확하면 정밀 실행을 생략한다.
3. 서비스에 Suggest 변경을 반영하려면 격리 빌드 후 승인된 운영 전환이 필요하다.
4. 새 후보·gate 통과·저장·Suggest 도달을 따로 집계한다. 1주일에도 새 후보가 없으면 출처를 먼저 보강한다.

## 공식 검토 기록 (2026-09-16 마무리)

기본 correspondent/official-reviews.json의 후보별 검토를 적용한다. 검토 HTTP도 상세 10건 예산 안에 포함된다.
원본 HTML 해시를 기록하고, 동적 공통 영역을 제외한 명시적 내용 구획의 텍스트·이미지 alt/src 해시를 재확인한다.
후보 본문 해시 또는 공식 근거가 달라지거나 HTTP/예산으로 확인하지 못하면 needs_verification으로 보류한다.
이전 검토의 파생 날짜·상태는 매 실행 복원 후 다시 적용한다. 이 기능은 종료 제외 또는 검토 주석만 지원하며
원문·모델 입력·gate 승인 조건을 변경하지 않는다. HTTP 실패와 실제 근거 변경은 failures에서 구분한다.
## 폭넓은 HTTP 후보 수집 운영 (2026-09-25)

이전의 정확성 우선 정밀 경로와 별도로 collector.py를 운영한다. 후보는 LLM/gate 전에 SQLite에 보존한다.
현재 모델 승인 여부와 무관하게 날짜 불명·종료·입장/연령/관련성 미확정을 표시해 남긴다.
목록: http://localhost:3003/ / correspondent/logs/collector/public/index.html
저장소: correspondent/logs/collector/candidates.sqlite3 (원문 후보·내용 버전·수집 이력)
독립 user timer: feel-the-drop-collector.timer, 매일09:20/21:20 KST. 첫 실제 timer 실행 검증 완료.
기존 precision state/ledger와 DB/Suggest/기사 경로는 연결하지 않는다. 전체 기사 파이프라인 스케줄은 그대로다.
출처당 목록2페이지·상세총12·동시2·HTTP180초 안에서 실제 목록 링크와 상세 표본을 순환한다.
