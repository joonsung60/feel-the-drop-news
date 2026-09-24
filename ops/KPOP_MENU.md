# KPOP x EDM 메뉴

- 경로: /kpop-edm/ (50건씩 페이지 나눔)
- category와 genre는 그대로 유지한다. articles.tags에 kpop이 있으면 KPOP x EDM 목록에 노출한다.
- 썸네일 왼쪽 위의 카테고리와 KPOP은 각각 독립 배지다.
- 관리자 Editorial Editor에서 KPOP x EDM 체크박스로 지정/해제한다. 기존 요청이 tags를 생략하면 저장된 태그를 보존한다.
- 공개 목록에는 published=true 기사만 표시한다.

## 적용 순서

1. 이번 변경만 담은 ops/kpop-menu-review.patch 검토.
2. supabase/migrations/20260924060737_article_tags.sql 적용.
3. 승인 후 코드 커밋과 정적 사이트 배포. 상시 API/worker 재시작은 별도 승인 필요.

운영 DB에서 기존 nullable text[] tags 컬럼과 전부 NULL인 값을 확인했다. 마이그레이션은 기존 컬럼을 재사용하고, 신규 DB에도 컬럼을 추가한다.
별도 KPOP 특파원 작업의 확인된 generation_key 계약(kpop: + SHA-256 64자리)을 이용해 INSERT 때 태그를 추가하고, 기존 동일 경로 기사도 분류한다.
UPDATE에는 자동 부여하지 않으므로 편집자가 태그를 해제할 수 있다. category/genre/published 값은 변경하지 않는다.
검증 시점에 해당 초안 2건, 공개 기사 0건이 확인됐다. 2026-09-24 사용자 승인 후 운영 DB 마이그레이션을 적용하고 두 초안의 kpop 태그 및 비공개 상태를 확인했다. 기사 공개 게시는 실행하지 않았다.

## 검증

- npx tsc --noEmit
- 수정한 TS/TSX/MJS 파일 ESLint
- tsx --test tests/article-tags.test.tsx tests/article-tags-archive.test.ts tests/editorial-article-input.test.ts tests/editorial-article-service.test.ts tests/legacy-article-update.test.ts (14건)
- 격리 PGlite PostgreSQL: 신규 컬럼 / 기존 nullable 컬럼 각각 마이그레이션 후 tests/article-tags-migration.sql 검증
- 별도 worktree /tmp/feel-the-drop-kpop-menu-verify 에서 npm run build:static: 589 페이지와 discoverability 검증 통과
- 운영 API 3001과 상시 worker는 변경하지 않았다.

릴리즈 검증: origin/main에서 KPOP 변경만 적용한 codex/kpop-edm-menu 브랜치에서 타입 검사, 회귀 테스트 10건, ESLint, 정적 589페이지 빌드 및 discoverability 검증 통과.
