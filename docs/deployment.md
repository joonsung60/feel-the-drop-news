# FEEL THE DROP 개발·배포 절차

## 작업 시작

1. 원격 주소와 `git ls-remote origin refs/heads/main`, `git worktree list`, `git status --short --branch`를 확인한다. 읽기 전용 감사에서는 fetch도 하지 않는다.
2. 개발할 때만 `git fetch origin main` 후 `git rev-parse FETCH_HEAD`가 확인한 SHA와 같은지 확인하고 `git worktree add -b codex/<작업명> ../ftd-<작업명> FETCH_HEAD`로 분리한다. 운영 릴리스와 예전 운영 폴더는 편집하지 않는다. 다른 세션의 변경을 reset, checkout, clean, stash로 치우지 않는다.
3. 기능별 diff와 신규 파일을 검토한 뒤 지정한 파일만 stage한다. 영업·연구 자료와 인증정보는 Git 외부에 접근을 제한하고 독립 매체에 암호화해 보관한다. 복구 키는 별도 보관하고 실제 복원을 검증한다. 미승인 실험은 별도 브랜치에서 유지한다.
4. SQL은 버전별 migration에 기록한다. 운영 SQL 변경은 별도 승인을 받는다. 적용된 파일은 덮어쓰지 않는다. 새 DB에만 bootstrap을 사용한다. 버전, 이름, 본문, 실제 구조, RLS와 grants를 함께 확인한다.

## 릴리스

1. 최신 main과의 차이를 검토한다. 기능별 테스트, 기존 회귀 테스트, 타입 검사, ESLint, 격리 DB 재현, Python·Node 검증과 webpack API·정적 빌드를 진행한다. 두 빌드는 별도 깨끗한 경로에서 수행한다. 모의 데이터로 만든 빌드를 배포하지 않는다.
2. 승인 범위를 기록한다. 원격 push, main 병합, DB, 로컬 전환, 공개 배포는 각각 확인한다. 원격 변경이 Cloudflare Pages 자동 배포를 유발할 수 있다. GitHub 체크와 Pages production 상태를 먼저 확인하고 중복 훅을 보내지 않는다. 강제 push 없이 최종 SHA 및 검증한 트리와의 차이를 확인한다.
3. 기존 checkout, 빌드, 설정, 비밀값, 로그·SQLite 상태와 예약 작업을 백업하고 복구 가능성을 확인한다. Daily, Recovery, Press, 특파원 예약과 실행, Worker 큐 및 Telegram 승인 대기를 확인한다. 진행 중 작업을 중복 처리할 위험이 있으면 중단한다.
4. 최종 main의 전체 SHA별 `~/ftd-releases/<SHA>`에 별도 깨끗한 checkout을 준비한다. 고정 의존성과 로컬 전용 설정을 준비하고 운영용 API를 새로 빌드한다. 빌드 직후 `.next/BUILD_ID`를 릴리스 외부의 `~/ftd-releases/<SHA>.build-id`로 기록한다. 기존 빌드 위에 쓰지 않는다.
5. 시스템 및 사용자 unit의 WorkingDirectory, ExecStart, 설정·상태 경로, Windows 예약 작업을 검토한다. 서비스별로 `Environment=FTD_RELEASE_SHA=<SHA>`를 설정하고 기존 호출이 끝난 뒤 기존 인스턴스를 먼저 정지한다. API 인증과 응답 확인 후 Worker, Bot을 각각 한 번만 가동한다. timer 복귀와 다음 실행 시각을 확인한다.
6. 공개 도메인과 동일 배포의 대표 기사, 국가 허브, 연재, 이미지와 사이트맵을 비교한다. 공개 관리자 접근 차단, API 인증, Bot·Worker 연결, Gmail·Ollama 상태를 검증한다. 실제 발행·발송은 별도 승인 없이는 테스트에 쓰지 않는다.
7. 핵심 회귀나 중복 위험이 있으면 추가 전환을 멈춘다. 새 작업을 차단하고 실행 중인 작업과 전송 영수증을 대조한다. 안전한 시점에 새 인스턴스를 중지하고 보존한 이전 unit과 빌드로 복귀한다. DB나 큐를 과거 사본으로 덮지 않는다. Pages 이전 배포 복귀와 Git revert는 각각 승인 범위를 확인한다.

## 읽기 전용 점검

WSL에서 `python3 scripts/check-deployment.py`를 실행한다. Python 표준 라이브러리와 git, systemctl을 사용한다. 기본 경로는 API의 WorkingDirectory다. 시스템 프로세스의 /proc 접근이 제한되면 해당 버전은 UNKNOWN이다. 서비스 실행 SHA는 시작 당시 환경 표식, 실제 PID의 cwd, 깨끗한 Git 트리, 릴리스 경로 및 API 빌드 기록을 대조한 결과다. 메모리 내용이나 의존성 변조까지 증명하지 않는다.

선택적으로 별도 보호된 환경을 통해 읽기 권한만 제공한다. 스크립트는 환경 파일을 실행하거나 읽지 않는다.

- CLOUDFLARE_ACCOUNT_ID 및 CLOUDFLARE_API_TOKEN으로 edm-star-news의 canonical production 배포를 확인한다. 별도 도메인 캐시는 직접 검증한다.
- SUPABASE_PROJECT_REF 및 SUPABASE_ACCESS_TOKEN으로 migration 버전과 이름을 비교한다. 본문과 권한은 별도 대조한다.

출력은 현황 보고용이다. 종료 코드로 배포를 승인하지 않는다. 미확인 항목을 성공 처리하지 않는다. 시각, 대상 SHA, PID와 시작 시각, 빌드 ID, 테스트 결과, 공개 배포 ID, migration 차이, 롤백 대상 및 잔여 위험을 비밀값 없이 기록한다.
