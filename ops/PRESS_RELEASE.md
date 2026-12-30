# 보도자료 파이프라인 운영

## 구성

Gmail `PR/READY` 라벨 → `worker/press-ingest.ts` → 기존 `text_sources` 및 `job_queue` → 기존 Worker/Ollama → Editorial 초안 → Telegram 개인 채팅 승인 → 기사 게시 및 선택적 Feature → 기존 Cloudflare deploy hook.

메일 회신, 추가 자료 요청과 READY 지정은 편집인 또는 dididot이 담당한다. 자동 수집기는 검토 카드가 전송된 메시지의 READY·DONE 라벨만 변경한다. 동일 Gmail 대화는 하나의 기사 제작 요청으로 관리한다.

## 설치 전 확인

- 별도 테스트 DB에서 `20261221024242_press_release.sql`과 `20261221040650_press_editor_publication.sql`을 순서대로 검증한다. 새 정책 마이그레이션은 운영 이력에 `20261221040650`으로 적용되었으며 API·Bot 변경과 함께 반영한다.
- 새 Next.js API, Worker, Bot은 마이그레이션이 적용된 다음 함께 반영한다. 3001 서비스의 운영 빌드와 재시작은 승인된 배포 절차에서만 수행한다.
- 기존 Worker와 Bot을 재사용한다. 신규 상시 Worker는 없다.
- Ubuntu에서 `pdftotext`(Poppler)와 `python3`가 필요하다. `pdftotext`가 없다면 운영 적용 전에 `poppler-utils` 패키지를 설치한다.
- API 외부 공개가 필요하지 않다. 기존 127.0.0.1:3001을 사용한다.

## Gmail OAuth

FEEL THE DROP 공식 Gmail 계정 소유의 Google Auth Platform Personal mode 프로젝트 `digital-layout-518402-f1`(personal-mode-app)에서 Desktop app OAuth 클라이언트 `FEEL THE DROP Press`를 생성하고 Gmail API를 활성화했다. 이 프로젝트의 결제 계정은 미연결 상태이며 Standard Tier를 사용한다. Personal mode는 생성 계정만 승인할 수 있고 External/Internal 모드로 전환할 수 없다. 현재 단일 Gmail 계정 구조에 맞으며 External Testing의 7일 토큰 만료 제한은 적용되지 않는다.

스코프는 `https://www.googleapis.com/auth/gmail.readonly`이다. 필요 시 [Personal mode 온보딩](https://console.cloud.google.com/auth/overview/personal)과 [Google Auth Platform 안내](https://support.google.com/cloud/answer/15544987?hl=en)를 참고한다. 결제 계정 연결이나 Scaled Tier는 필요하지 않다.

`.env.local`에 다음 항목을 추가한다.

```dotenv
GMAIL_CLIENT_ID=
GMAIL_CLIENT_SECRET=
PRESS_BOT_SECRET=
# 선택 사항. 기존 OLLAMA_MODEL로 폴백한다.
OLLAMA_PRESS_MODEL=
```

`PRESS_BOT_SECRET`은 최소 32자 이상의 랜덤 문자열로 생성하고 API와 Bot이 같은 값을 읽도록 한다.

```bash
chmod 600 .env.local
cd worker
./node_modules/.bin/tsx press-oauth.ts
```

터미널에 표시되는 Google 승인 URL을 브라우저에서 열고 **feelthedrop.official@gmail.com** 계정으로 동의한다. 스크립트가 localhost 콜백, PKCE 및 state 검사를 수행하고 계정을 확인한 뒤 `worker/.env.press-oauth`에 refresh token을 0600 권한으로 저장한다. 기존 토큰 파일은 덮어쓰지 않는다. 파일은 Git에서 제외된다.

대체 설정으로 `.env.local`의 `GMAIL_REFRESH_TOKEN`에 이미 발급받은 토큰을 설정할 수 있다. Google 앱 권한 또는 토큰이 만료·철회된 경우 편집인이 토큰을 재발급한다. OAuth 토큰과 Bot secret은 Telegram, 로그, 공개 사이트에 입력하지 않는다.

공식 참고 문서:

- [OAuth Desktop App](https://developers.google.com/identity/protocols/oauth2/native-app)
- [Gmail OAuth scope](https://developers.google.com/workspace/gmail/api/auth/scopes)

## Gmail 라벨 및 수동 실행

Gmail에서 `PR/READY` 라벨을 만들고 충분한 자료가 확보된 테스트 대화에 직접 지정한다. 자료 제공처, 이미지 크레딧 및 엠바고 유무가 명확하도록 해당 대화에 정보를 포함한다. 예시 형식:

첫 실환경 테스트 전 Gmail에서 `PR/READY` 라벨의 전체 대화를 확인한다. 수집기는 해당 라벨의 모든 대화를 읽으므로 테스트 대상 외 대화가 라벨에 남아 있으면 함께 접수될 수 있다. 편집인이 시험 대상만 라벨에 남겨 둔 상태에서 수동 수집기를 실행한다. 타이머는 수동 검증 완료 전 설치·활성화하지 않는다. 라벨을 제거해도 이미 저장된 Job이나 초안은 취소되지 않는다.

```text
자료 제공: 실제 보도자료 제공처
사진 제공: 실제 사진 제공처
엠바고: 2027-01-01T09:00:00+09:00
```

엠바고가 없으면 `엠바고: 없음`을 사용한다. 시간대가 포함되지 않은 모호한 날짜와 원문 엠바고 문구를 편집인 검토 정보로 표시한다.

```bash
cd /home/joonsung/feel-the-drop-news/worker
flock -n .press-ingest.lock ./node_modules/.bin/tsx press-ingest.ts
```

실패 원인을 해결하고 기존 실패 Job을 재요청하는 경우:

```bash
flock -n .press-ingest.lock ./node_modules/.bin/tsx press-ingest.ts --retry-failed
```

동일 이메일에 라벨이 유지되어도 새 Job이나 기사를 생성하지 않는다. 라벨 제거는 대화의 다음 조회를 막는다. 이미 생성된 초안을 삭제해도 동일 대화가 자동 재생성되지 않는다. 추가 메시지는 원본 자료를 갱신하고 기존 초안의 엠바고·권한 확인을 초기화한다.

## 자동 실행

자동 수집은 `gmail.modify`를 사용한다. 기존 읽기 전용 토큰은 유지하며, 공식 Gmail 계정으로 `worker/node_modules/.bin/tsx worker/press-oauth.ts --modify`를 실행해 재동의한다. 토큰은 `worker/.env.press-modify-oauth`에 권한 `0600`으로 별도 저장된다. 첫 실행에서 `PR/DONE`을 생성한다.

`20261224035205_press_message_delivery.sql`을 적용하고, 관리 Job의 기존 완료 알림을 생략하는 Worker 코드를 반영한 뒤 unit을 설치한다.

```bash
sudo install -m 644 ops/systemd/feel-the-drop-press.service /etc/systemd/system/
sudo install -m 644 ops/systemd/feel-the-drop-press.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now feel-the-drop-press.timer
systemctl list-timers feel-the-drop-press.timer
journalctl -u feel-the-drop-press.service --since today
```

매시 15분과 45분(KST)에 실행한다. 먼저 READY 메시지 ID를 접수 기록과 대조한다. 신규 메시지만 본문과 첨부를 수집한다. 활성 Daily Pipeline lease가 있으면 Job 등록을 미루며 Worker는 다른 종류의 Job을 우선 처리한다. 초안이 준비되면 다음 예약 실행에서 Telegram 검토 카드를 보낸다. 카드 전송을 확인한 뒤 그 메시지에만 DONE을 추가하고 READY를 제거한다.

단일 메시지의 수집을 실행하려면 `worker`에서 `flock -n .press-ingest.lock ./node_modules/.bin/tsx press-ingest.ts --deliver --message-id MESSAGE_ID`를 실행한다. 기존 수동 제작 메일은 자동으로 다시 전송하거나 완료 표시하지 않는다. 접수 이후 실패는 `press_message_delivery.last_error`와 서비스 로그에서 확인한다.

### Telegram 장애와 복구

- Telegram 응답에 성공 상태, 지정된 수신 채팅, 메시지 ID가 있으면 수신자별 전송 기록을 남긴다. Telegram이 구조화된 4xx 응답으로 요청을 거절하면 다음 수집에서 그 수신자만 재시도한다.
- 연결이 끊기거나 응답을 확인할 수 없으면 전송 결과 불명으로 기록한다. 해당 수신자의 자동 재전송을 멈추고 초안과 `PR/READY`를 유지한다. 모든 수신자의 전송이 확인되면 라벨 전환만 진행한다.
- 이 PC의 Windows 작업 스케줄러에서 `FEEL THE DROP Press Delivery Alerts`가 매분 `logs/press-alerts`를 확인한다. Windows에 로그인해 있으면 새 장애마다 팝업을 표시한다. 장애 JSON과 표시 기록 `windows-notified.log`는 폴더에 남는다. 팝업 기록은 PC에 알림을 표시했다는 뜻이며, 편집인의 수신 확인은 아래 절차로 기록한다.

WSL의 `worker` 디렉터리에서 예약 수집과 동일한 잠금을 사용한다. `status`의 수신자 번호는 `ALLOWED_USERS`에 지정된 순서다.

```bash
flock -n .press-ingest.lock ./node_modules/.bin/tsx press-telegram-review.ts MESSAGE_ID status
```

Bot 개인 채팅에서 해당 초안의 검토 카드가 실제로 도착했는지 확인한다. 초안은 관리자 기사 목록에서도 열 수 있다. 카드를 확인한 수신자는 `received`, Telegram이 복구된 뒤 해당 카드가 없음을 확인한 수신자는 `not-received`를 사용한다. 아래 예시는 첫 번째 수신자다.

```bash
flock -n .press-ingest.lock ./node_modules/.bin/tsx press-telegram-review.ts MESSAGE_ID received 1
flock -n .press-ingest.lock ./node_modules/.bin/tsx press-telegram-review.ts MESSAGE_ID not-received 1
```

확인 명령은 상태만 기록한다. 다음 예약 실행에서 `received`는 이미 확인된 수신자에 대한 전송을 건너뛰고, `not-received`는 그 수신자에게만 다시 전송한다. 여전히 수신을 판단할 수 없으면 상태를 유지한다.

## 편집 및 게시

1. Worker의 Telegram 보도자료 알림에서 검토를 선택한다. 알림을 놓치면 개인 채팅에서 `/articles` 또는 `/press ARTICLE_ID`로 확인한다.
2. 원고, 분류, 대표 이미지, 이미지 크레딧, 자료 제공처, 원문 엠바고와 사용 권한 기록을 검토 정보로 표시한다. 누락·미확인·미래 엠바고는 편집인이 판단한다.
3. Editorial Editor에서는 비공개 원본에서 대표/본문 이미지를 선택하고 위치와 크레딧, 엠바고 시각을 수정할 수 있다. 확인 체크는 필요하지 않다. 저장 후 최신 Telegram 검토 카드를 다시 조회한다.
4. Telegram에서 **게시** 또는 **게시 + Feature**를 눌러 편집인의 최종 판단을 실행한다. 보류할 수 있다. 자료 권리 확인 기록은 게시 행위로 자동 변경하지 않는다.
5. 승인 버전과 기술 검증이 일치할 때 선정 이미지 공개 전환과 DB 게시가 진행된다. 공개 원본의 파일 경로는 결정적으로 생성하고 이미지 공개 이후 DB 게시 실패 시 정리를 시도한다.
6. Cloudflare hook 실패/cooldown으로 배포 요청이 완료되지 않으면 3분 이후 기존 버튼 또는 `/press ARTICLE_ID`에서 재시도한다. 같은 승인으로 기사·Feature를 다시 생성하지 않는다. hook 성공은 빌드 요청 접수이며 공개 페이지 완성은 Cloudflare에서 확인한다.

오류 또는 보류 시 초안은 비공개 상태를 유지한다. 발행 도중 프로세스가 비정상 종료되어 claim이 남은 경우 1시간 이후 최신 Telegram 카드에서 재시도할 수 있다. 원본 파일은 비공개 버킷에 남으며 공개 전환 파일의 자동 정리에 실패한 경우 운영자가 확인한다.

## 범위와 제약

- 한 Gmail 대화당 기사 1개. 서로 다른 대화 또는 RSS에 동일 릴리즈가 포함된 경우 편집인이 중복 여부를 검토한다.
- Gmail의 실제 첨부 PDF/DOCX에서 텍스트를 추출한다. 스캔 PDF, 비지원 문서 및 파싱 오류는 접수 기록에 남기고 Job을 등록하지 않는다.
- 외부 프레스킷 링크는 메타데이터로 수집한다. 다운로드 및 인증이 필요한 링크는 사용자가 원본 첨부로 확보해야 한다. 수집기는 링크에 HTTP 요청을 보내지 않는다.
- 파일당 최대 25MB, 대화당 100MB, 자료 텍스트 30,000자. 기사에 사용하는 이미지는 기존 JPEG/PNG/WebP 8MB 제한을 따른다. 초과하는 이미지는 최적화한 파일을 동일 대화에 첨부해야 한다.
- PDF 본문과 이메일을 기반으로 기사 초안을 작성한다. 음원 파일 및 기타 지원 자료는 원본으로만 보관하고 음향 분석을 생성하지 않는다.
- Telegram 검토는 허용된 편집인 개인 채팅에서만 진행한다. 원고 및 대표 이미지가 편집 검토를 위해 Telegram 서비스로 전송된다는 점을 고려하여 민감 자료는 관리자 Editor에서 검토하고 보류한다.
- 다른 시스템에서 서둘러 공개하거나 원본에 없는 음악 분석을 수행하지 않는다. 편집인의 최종 검토가 필요하다.

## 검증 절차

운영 데이터에 접근하지 않는 테스트:

```bash
worker/node_modules/.bin/tsx --test tests/press-*.test.ts
PYTHONDONTWRITEBYTECODE=1 python3 tests/press-release-db.test.py
```

실환경 테스트는 편집인 승인과 마이그레이션 적용이 완료된 후 별도의 비공개 테스트 자료로 진행한다.

1. 테스트용 이메일 두 통을 준비하고 한 통에만 `PR/READY`를 부여한다.
2. 텍스트 PDF·DOCX와 사용할 권리가 있는 대표 및 본문 이미지를 첨부한다.
3. 수동 수집을 두 번 실행한다. 라벨이 있는 대화에 대해서만 하나의 접수 및 Job이 존재하는지 확인한다.
4. 기존 Worker에서 기사 생성, 자동 분류 및 이미지 배치를 확인한다. 초안과 원본 버킷의 익명 접근이 불가능한지 검증한다.
5. Editorial Editor에서 제공처와 문장, 이미지 순서를 수정하고 수집을 반복한다. 변경이 유지되어야 한다.
6. 미래 엠바고 또는 미확인 정보가 있는 비공개 초안에서 게시 및 게시 + Feature 버튼을 확인한다. 실제 게시 경로는 격리 테스트에서 검증한다.
7. 테스트 자료의 공개 시점과 사용 가능 범위를 확인하고 편집인이 실제 게시를 승인한 경우에만 게시 및 Feature 선택을 실행한다.
8. Cloudflare 빌드와 공개 기사 URL, 선택된 이미지 및 크레딧을 확인한다.
