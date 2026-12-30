# 일일 기사 초안 파이프라인 운영

## 특파원 중단 기록 자동 정리 (2026-09-22)

실행 시작 및 자동 복구 점검 전에 `expire_abandoned_correspondent_runs()`를 호출한다. 특파원 활성 상태의 lease가 만료된 지 15분을 넘고 연결된 pending/processing job이 없으면 `timed_out`으로 기록하고 소유권을 해제한다. 같은 advisory lock으로 acquire와 직렬화하며 기존 원문·초안·item은 삭제하지 않는다. lease가 없거나 유효한 실행과 활성 job은 정리하지 않는다.

정리된 과거 특파원 실행은 자동 재수집하지 않는다. 오늘 RSS와 후속 특파원 실행을 새로 진행하도록 차단만 해제한다. 정리 알림은 `interruption_notified_at` 기록 전 Telegram 응답을 검증하며 실패하면 다음 점검에서 다시 보낸다. 전송 후 기록 저장 실패나 동시 점검에서는 중복 알림이 가능하다.

acquire 거부 시 같은 날짜 실행의 종료/유효 lease를 확인한다. 둘 다 아니면 시작 차단 오류로 종료하고 Telegram 경고를 보낸다. 복구 진입점의 DB/API 실패도 최종 오류 알림을 시도한다. 네트워크가 완전히 끊긴 경우에는 Telegram 즉시 전달을 보장할 수 없다.

## 예약과 별도인 수동 실행

`--manual [요청 UUID]`는 날짜별 예약 실행을 소비하지 않는다. 매번 새 UUID로 요청하면 같은 날에도 새 실행이 만들어지고, 같은 UUID 재시도는 기존 실행을 이어받는다. 완료된 요청 UUID는 다시 생성하지 않는다.

```bash
worker/node_modules/.bin/tsx scripts/daily-pipeline.ts --manual
# 장시간 실행은 별도 systemd 인스턴스로 시작 (새 요청마다 새 UUID)
sudo systemctl start --no-block "feel-the-drop-manual@${REQUEST_UUID:?요청 UUID 지정}.service"
```

DB의 `manual_request_id IS NULL` 실행만 날짜별 예약 고유 제약에 포함된다. 특파원 자식도 부모의 수동 요청 ID를 이어받는다. 수동 경로는 기존 pending 제안 일괄 삭제를 건너뛰며 초안·이력을 보존한다. 수집/제안/생성 및 Telegram 카드 경로는 공유하며 자동 게시하지 않는다. 예약 타이머와 API/worker 재시작은 필요 없다.

다른 활성 실행이나 작업이 있으면 수동 runner가 readiness 제한(기본 5분)까지 기다린다. 대기가 만료되면 같은 UUID로 재시도한다. 수동 작업이 실행 중인 순간에는 예약 작업도 동시 실행 방지 잠금 때문에 대기/복구가 필요할 수 있으나, 수동 완료 기록 자체는 예약분을 막지 않는다. RSS 수집 자료와 중복 제거 상태는 공유하므로 두 실행의 기사 구성이 서로 완전히 독립적이라는 뜻은 아니다.

이 구성은 서버리스가 아니다. Next.js API, worker, Telegram bot은 WSL2의 systemd 서비스로 상시 실행하고, one-shot runner를 매일 한국 시간 15시에 timer로 시작한다. runner의 고정 실행 순서는 `pending Suggest 정리 → RSS 수집 → Suggest 1 → 초안 생성 → Telegram 알림`이다. 자동 생성 결과는 항상 비공개 초안이며 Telegram에서 사람이 선택해야 게시된다.

## 환경 변수

비밀값은 unit 파일에 쓰지 않고 프로젝트의 `.env.local`에서 읽는다. 파일 권한은 `chmod 600 .env.local`로 제한한다.

예제 unit의 `PATH`는 현재 설치된 fnm Node.js `v24.15.0` 경로를 사용한다. Node.js 버전을 바꾸면 `readlink -f "$(command -v node)"`로 실제 설치 경로를 확인해 관련 unit의 `Environment=PATH=...`를 함께 갱신한다.

필수 값은 `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `BOT_TOKEN`, `ALLOWED_USERS`, `ADMIN_PASSWORD`다. Ollama 관련 값은 기존 설정을 사용한다. `LOCAL_API=http://127.0.0.1:3001`, `AUTO_DRAFT_LIMIT=15`를 권장한다. 선택 값은 `DAILY_PIPELINE_HTTP_TIMEOUT_MS`, `DAILY_PIPELINE_JOB_TIMEOUT_MS`, `DAILY_PIPELINE_POLL_INTERVAL_MS`, `DAILY_PIPELINE_READINESS_TIMEOUT_MS`, `OLLAMA_GENERATE_TIMEOUT_MS`다. `OLLAMA_GENERATE_TIMEOUT_MS`의 기본값은 10분이며 Node 내장 fetch의 5분 제한을 사용하지 않는다. runner는 DB 실행을 만들기 전에 Next API와 Ollama가 준비될 때까지 제한된 시간 동안 기다린다. `/api/cron`은 `CRON_SECRET`과 Bearer 인증이 필요하다. 로컬 one-shot runner는 수집 API를 직접 호출하므로 이 설정을 사용하지 않는다.

## 설치와 시작

아래 절차는 새 환경을 대상으로 한다. 가동 중인 checkout에서는 빌드하지 않는다. 별도 릴리스 디렉터리에서 production Next.js 빌드를 먼저 만들고 전환 승인 후에만 실제 서비스 경로와 unit을 교체한다.

```bash
cd "${FTD_RELEASE_DIR:?검증한 릴리스 디렉터리 지정}"
sudo install -m 644 ops/systemd/feel-the-drop-{api,worker,bot,daily,daily-resume@,daily-recovery,manual@}.service ops/systemd/feel-the-drop-{daily,daily-recovery}.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now feel-the-drop-api.service feel-the-drop-worker.service feel-the-drop-bot.service
sudo systemctl enable --now feel-the-drop-daily.timer
systemctl list-timers feel-the-drop-daily.timer
```

timer 표현 검증:

```bash
systemd-analyze calendar '*-*-* 15:00:00 Asia/Seoul'
systemd-analyze verify ops/systemd/feel-the-drop-daily.timer ops/systemd/feel-the-drop-daily.service
```

수동 one-shot은 중복 방지 제약을 그대로 사용한다. 같은 한국 날짜의 실행이 진행 중이거나 완료됐다면 새 실행이나 job을 만들지 않는다.

```bash
sudo systemctl start feel-the-drop-daily.service
journalctl -u feel-the-drop-daily.service -f
```

Windows 바탕화면 버튼도 테스트용 스크립트가 아니라 위와 동일한 unit을 비동기로 시작한다. 바로가기 대상은 `C:\Windows\System32\wsl.exe`, 인수는 다음과 같다.

```text
-d Ubuntu --user root --exec /usr/bin/systemctl start --no-block feel-the-drop-daily.service
```

따라서 수동 버튼과 15시 timer는 실행 주체만 다르고 실제 pipeline 진입점은 완전히 같다.

## 재시작과 상태 확인

### 자동 복구 (2026-09-13)

기존 15시 `Persistent=true` timer는 유지한다. 추가 recovery timer가 WSL 부팅 2분 후와 각 점검 종료 10분 후 실행된다. PC를 깨우지는 않는다.

- 최근 7일 이력 중 중단된 실행을 원래 날짜로 한 번에 하나씩 재개한다. 당일 실행 이력이 없으면 한국 시간 15시 이후 새 실행을 보충한다.
- 설치 unit은 `DAILY_PIPELINE_RECOVERY_FROM_DATE=2026-09-13`을 추가 적용한다. 도입 전 9/9·9/10 잔여 실행은 자동 재전송하지 않는다. 이력 복구 시작 날짜를 변경하려면 unit 설정을 명시적으로 바꾼다.
- 저장된 clear/collect/suggest 단계는 다시 실행하지 않고 기존 item/job 및 idempotency key를 재사용한다. job 완료를 집계한 뒤 기존 Telegram 보고 경로를 실행한다. 자동 게시하지 않는다.
- 이전 날짜는 세 단계 결과가 모두 저장된 실행만 복구한다. 지난 날짜의 RSS를 새로 수집하거나 현재 pending 제안을 삭제하지 않는다.
- succeeded/partial 및 전체 생성 실패까지 집계된 실행은 재실행하지 않는다. 개별 failed job의 생성 재시도와 Telegram만 실패한 완료 실행의 재전송은 별도 작업이다.
- 유효한 DB lease는 건드리지 않는다. 실행 중 단계 저장과 job 집계 중 1분마다 lease를 연장한다. 강제 종료/재부팅 시 기본 최대 약 4시간의 기존 lease 만료 후 다음 점검에서 인계한다. 정상적으로 timed_out/failed를 기록한 경우 lock이 해제되어 최소 10분 후 점검에서 재개한다.
- 네트워크/API/Ollama가 계속 unavailable이면 다음 점검에서 다시 시도한다. 전체 과정의 무조건 성공이나 Telegram exactly-once 전달을 보장하지 않는다.

기존 API/worker/bot을 재시작하거나 production 빌드하지 않고 설치한다:

```bash
sudo install -m 644 ops/systemd/feel-the-drop-daily-recovery.service /etc/systemd/system/feel-the-drop-daily-recovery.service
sudo install -m 644 ops/systemd/feel-the-drop-daily-recovery.timer /etc/systemd/system/feel-the-drop-daily-recovery.timer
sudo systemctl daemon-reload
sudo systemctl enable --now feel-the-drop-daily-recovery.timer
systemctl list-timers feel-the-drop-daily-recovery.timer
```

DB/API/Telegram을 변경하지 않고 복구 대상만 확인:

```bash
DAILY_PIPELINE_RECOVERY_FROM_DATE=2026-09-13 worker/node_modules/.bin/tsx scripts/daily-pipeline.ts --recover-pending --dry-run
journalctl -u feel-the-drop-daily-recovery.service --since today
```

중지/롤백은 `sudo systemctl disable --now feel-the-drop-daily-recovery.timer`로 다음 자동 점검을 끈다. 이미 진행 중인 recovery service는 별도로 확인한다. 기존 일일 timer에는 영향이 없다.

```bash
sudo systemctl restart feel-the-drop-api feel-the-drop-worker feel-the-drop-bot
systemctl status feel-the-drop-api feel-the-drop-worker feel-the-drop-bot feel-the-drop-daily.timer
journalctl -u feel-the-drop-worker -u feel-the-drop-daily.service --since today
```

runner가 비정상 종료되면 lease 만료 후 같은 날짜의 수동 실행이 영속 상태에서 재개된다. worker의 `processing` job도 lease가 만료되면 다시 claim된다. suggestion별 unique job과 기존 cluster/article 재사용 로직이 재실행 중복 초안을 막는다.

정상적으로 `failed` 또는 `timed_out` 상태가 기록된 실행을 원인 해결 후 같은 날 재개하려면 명시적으로 retry 옵션을 사용한다. 이 옵션이 없으면 timer와 일반 수동 실행은 terminal 실행을 다시 열지 않는다.

```bash
cd /home/joonsung/feel-the-drop-news
worker/node_modules/.bin/tsx scripts/daily-pipeline.ts --retry-failed
```

자동 job idempotency는 일일 실행별 key에만 적용된다. Telegram에서 수동으로 등록한 실패 job은 같은 suggestion으로 다시 시도할 수 있다. 생성 결과는 suggestion 기반 `generation_key`로 보호되어 stale worker가 겹쳐 실행되더라도 초안은 하나만 저장된다.

## 검토 완료와 최종 배포

Daily 카드의 게시/삭제는 각 item을 각각 `published`/`deleted`로 기록한다. 생성에 실패한 `failed` item을 포함해 선택된 모든 item이 종료 상태가 된 마지막 요청만 DB RPC로 최종 Cloudflare 배포 권한을 claim한다. 이전 item 처리에서는 deploy hook을 호출하지 않으며, callback 재전송이나 동시 클릭은 같은 run의 claim을 다시 얻을 수 없다. 일반 수동 기사 게시의 기존 배포 동작은 이 경로와 분리되어 있다.

최종 배포 실패는 run의 `deploy_status=failed`와 `deploy_error`에 남고 Telegram으로 알린다. 원인을 해결한 뒤 해당 run만 명시적으로 재시도한다.

```text
/daily_status
/daily_deploy_retry RUN_ID
```

재시도 API는 `POST /api/daily-pipeline/[runId]/deploy`이며, 실패 상태 또는 15분 이상 stale한 claim만 다시 claim할 수 있다. 성공한 run이나 아직 검토가 끝나지 않은 run은 거부한다.

## Windows 재부팅 후 WSL 시작

Windows 작업 스케줄러에서 "컴퓨터 시작 시" 또는 "사용자 로그온 시" 작업을 만든다. 프로그램은 `C:\Windows\System32\wsl.exe`, 인수는 사용하는 배포판 이름에 맞춰 `-d Ubuntu --exec /bin/true`로 지정한다. "가능한 빨리 실행"과 필요 시 "가장 높은 권한으로 실행"을 선택한다. WSL의 `/etc/wsl.conf`에는 다음 설정이 필요하다.

```ini
[boot]
systemd=true
```

설정 변경 후 Windows 터미널에서 `wsl --shutdown`을 한 번 실행하고 WSL을 다시 시작한다. 앞에서 systemd unit을 enable했다면 WSL 시작 시 상시 서비스와 timer가 함께 복구된다.

## 전원과 절전 제약

PC가 꺼져 있거나 Windows가 절전·최대 절전 상태이면 WSL 프로세스, Ollama, systemd timer 모두 실행되지 않는다. `Persistent=true`는 WSL과 systemd가 다시 시작된 뒤 놓친 실행을 보충할 뿐, 꺼진 PC를 깨우지는 못한다. 정확히 15시에 실행해야 한다면 Windows 작업 스케줄러의 "작업을 실행하기 위해 컴퓨터 깨우기"와 전원 정책을 별도로 설정해야 한다. Ollama와 네트워크가 준비되지 않은 상태에서는 실행이 실패하며 Telegram 실패 알림을 시도한다.

## 안전한 검증

운영 migration 적용, 실제 Telegram 전송, 실제 publish는 별도 승인 후 수행한다. publish 검증 전에는 mock API 또는 사용자가 지정한 비공개 테스트 초안만 사용한다.

## 특파원 자동 후속 실행

`DAILY_CORRESPONDENT_ENABLED=true`를 설정하기 전에 DB migration과 `GET /api/suggest-clusters?capabilities=daily-source-scope`의 `strictDailySourceScope: true`를 확인한다. [Python 설치 절차](../correspondent/README.md)에 따라 크롤러 환경과 브라우저를 준비한다. Daily와 Recovery는 운영 drop-in의 유효 제한 시간인 10시간을 템플릿에 반영했다. 서비스별 실행 계정과 디렉터리 권한은 설치 전에 확인한다.

RSS와 후속 특파원은 별도 run이며 각각의 origin 및 ingestion ID로 후보를 제한한다. RSS 알림이 완료되면 특파원 수집을 시작한다. 부분 오류는 원문이 저장된 경우에만 후속 단계를 허용한다. 자동 복구는 만료된 특파원 수집을 임의로 다시 실행하지 않는다. 수집기 로그에서 취재원별 오류도 확인한다.

국내 후보 수집기와 [확장 특파원](../correspondent/expansion/README.md)은 별도 사용자 unit이다. `ops/systemd/feel-the-drop-collector*`와 `correspondent/expansion/feel-the-drop-expansion.*`은 시스템 전용 경로가 아닌 사용자 `~/.config/systemd/user/`에 설치한다. 승인 후 사용자 timer와 Viewer를 활성화하되 기존 인스턴스를 중복 기동하지 않는다. 단위 파일에서 User가 생략된 시스템 서비스는 root로 동작한다. 서비스 계정 분리는 Python·브라우저 캐시·로그·상태 파일의 접근 권한을 별도로 검증한 뒤 진행한다. 로그아웃·재부팅 후에도 실행하려면 담당 계정의 linger와 WSL 시작을 확인한다. 이전 `correspondent/logs/`의 수집기 SQLite와 discovery 상태·예약 원장, 확장 특파원의 `~/.local/state/ftd-scout/`을 비공개로 보존한다. 확장 경로만 KST 하루 10건을 제한하며 기존 RSS와 특파원에 이 상한을 합산하지 않는다.
