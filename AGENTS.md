<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# AGENTS.md

이 문서는 코드 작성 에이전트(Claude Code, Codex, Gemini CLI 등)를 위한 최우선 지침서입니다.

---

## 원칙

- 작은 단위로 변경하라. 관련 파일을 먼저 읽고 확인한 뒤 수정하라.
- route 이름, DB 컬럼, 프롬프트 동작, 런타임 가정을 추측하지 마라.
- 불필요한 리팩토링, 의존성 변경, 포맷 수정은 하지 마라.

---

## 기술 스택

- Next.js 16.2.6 App Router (`--webpack` 강제, Turbopack 절대 금지)
- React 19.2.4, Tailwind CSS 4
- Supabase PostgreSQL + Storage
- Ollama (로컬 LLM, 모델은 환경변수로 제어)
- Cloudflare Pages static export

---

## 환경변수
NEXT_PUBLIC_SUPABASE_URL
NEXT_PUBLIC_SUPABASE_ANON_KEY
OLLAMA_BASE_URL          # 기본: http://localhost:11434
OLLAMA_MODEL             # 기본: qwen3:14b
OLLAMA_SUGGEST_MODEL     # 토픽 제안 전용
OLLAMA_INTERVIEW_MODEL   # 인터뷰 번역 전용 (현재: mistral-small3.2:24b)
ADMIN_PASSWORD
CLOUDFLARE_DEPLOY_HOOK_URL
CRON_SECRET
SUPABASE_ACCESS_TOKEN    # Claude Code Supabase MCP용

비밀값을 절대 하드코딩하지 마라. 필수 환경변수가 없으면 명확한 에러를 던져라.

---

## 빌드 및 배포

### 로컬 포트 및 상시 서비스
- `127.0.0.1:3001`은 `feel-the-drop-api.service`와 매일 15시 Daily Pipeline 전용이다. 명시적 승인 없이 이 서비스를 중지·재시작·종료하거나 3001에 개발 서버를 바인딩하지 마라.
- 온디맨드 관리자/개발 UI는 `npm run dev` 또는 `npm run dev:all`로 3002에서 실행한다.
- `feel-the-drop-worker.service`가 상시 실행되므로 `npm run dev:all`은 별도 worker를 시작하지 않는다. 중복 worker를 띄우지 마라.
- 이 live checkout에서 production/static build를 실행하면 상시 API가 사용하는 `.next`가 바뀔 수 있다. 3001 서비스를 건드리지 않는 검증은 별도 worktree에서 수행하라.

### Cloudflare Stash Rule
`scripts/build-static.mjs`는 정적 빌드 시 `app/admin`, `app/api`, `proxy.ts`를 `.cf-build-stash`로 임시 이동한다. 빌드 중 이 파일들이 사라진 것처럼 보여도 절대 새로 생성하거나 삭제하지 마라. 이 스크립트를 임의로 리팩토링하지 마라.

### Next.js 16 특이사항
- `middleware.ts` 대신 `proxy.ts` 사용
- 동적 route handler의 `params`는 Promise
- 정적 export에서 API route 실행 불가

### Cloudflare 배포 훅
기사 게시/수정 시 `CLOUDFLARE_DEPLOY_HOOK_URL`로 재빌드가 트리거된다. 훅 발송 로직을 수정할 때는 반드시 디바운스를 적용하라. 디바운스 없이 연속 요청 시 월 500회 빌드 한도가 빠르게 소진된다.

---

## 파이프라인

이 프로젝트에는 여러 기사 생성 경로가 있다(RSS/URL 기반, 인터뷰 번역, 이미지/SNS 기반 등). 경로마다 구조가 다르므로 관련 route 파일을 먼저 읽고 파악하라.

**공통 원칙: 사람의 검토 없이 기사를 자동 게시하지 마라.**

---

## DB 데이터 시맨틱

- `articles.published = false` → 초안 (비공개)
- `articles.published = true` → 공개 게시
- `suggested_clusters.status = 'published'` → 제안이 기사 생성에 사용됨 (공개 게시 아님)
- 기사 초안 삭제 ≠ 원문 기사 거절

스키마 변경은 반드시 `supabase/migrations/`에 마이그레이션을 추가하고 관련 코드도 함께 수정하라. 컬럼 존재를 가정하지 마라.

- 새 테이블을 만드는 마이그레이션에는 실제 호출 역할에 필요한 `GRANT`를 함께 명시하라. Supabase의 자동 권한 부여에 의존하지 마라.
- 공개 Data API 접근을 허용할 때는 RLS와 정책을 함께 정의하라. `articles`의 공개 조회는 `published IS TRUE`인 기사로 제한하고, 초안 조회·쓰기·발행은 서버의 `service_role`을 사용하라.

---

## LLM / 프롬프트

- `lib/display-names.json` 기반 고유명사 매핑과 사후 치환(post-processing)은 핵심 방어막이다. 건드리지 마라. 단, `generate-from-cluster`는 `lib/edm-entities-v2.json`의 `established` 표기를 사용한다.
- `validateKoreanArticle` 검증 로직(한글 비율 30% 이상, 잡음 패턴 필터)과 1회 재시도 구조를 훼손하지 마라.
- 기사 생성 프롬프트, 출력 스키마, 분류 규칙은 명시적 요청 없이 수정하지 마라.
- Ollama 모델 선택은 환경변수로 제어한다. 하드코딩하지 마라.

### Ollama 타임아웃
로컬 LLM 호출은 수 분이 걸릴 수 있다. `AbortSignal.timeout()`을 적절히 설정하고, Next.js 기본 타임아웃(30초)을 넘는 작업은 스트리밍 또는 비동기 처리를 고려하라.

---

## 검증

변경 후 반드시 실행:

```bash
npx tsc --noEmit
npx eslint [수정한 파일]
```

가능하면:

```bash
npm run build
```

실행이 불가능한 경우 명확히 밝혀라.

---

## Git

명시적 요청 없이 `main`에 직접 커밋하지 마라.
변경 diff를 먼저 보여주고 확인을 받아라.

## 운영 정합성

- 시작 전에 [개발·배포 절차](docs/deployment.md)를 읽고 `git ls-remote origin refs/heads/main`으로 승인 기준인 GitHub main을 확인하라. 기능별 독립 브랜치와 worktree에서만 개발한다. 기존 운영 폴더와 실행 중인 릴리스는 수정하지 않는다.
- 다른 세션의 변경, 미추적 파일과 기존 백업을 보존한다. 실험과 운영 변경을 분리하고 영업 DB, 연락처, 발송 이력, 비공개 연구 자료, 환경 파일은 Git·공개 산출물에 넣지 않는다.
- 운영 DB 단독 변경을 금지한다. migration 파일과 적용 이력을 대조한다. 기능 및 회귀 테스트 후 승인된 대상과 단계만 배포한다. push도 공개 배포를 유발할 수 있다.
- 완료 보고에는 최종 main, 실제 프로세스별 실행 버전과 증거, 배포 ID, migration 대조, 검증 결과와 미확인 사항을 포함한다. checkout SHA만으로 실행 버전을 확정하지 않는다.
