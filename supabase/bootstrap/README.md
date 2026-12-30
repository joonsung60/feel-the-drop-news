# 새 프로젝트의 DB 초기화

기존 운영 DB에는 이 디렉터리의 SQL을 실행하지 않는다. 2026-12-30 기준 40개
마이그레이션보다 먼저 존재했던 일곱 테이블과 이미지 버킷을 새 프로젝트에서만
복원한다. 마이그레이션 폴더에 가짜 과거 버전을 추가하지 않는다.

## 격리 검증

저장소 루트에서 Docker를 사용할 수 있는 환경으로 실행한다. 테스트는 이름이
임의로 지정된 빈 컨테이너를 만들고 호스트 포트와 외부 네트워크를 사용하지 않는다.
PostgreSQL 역할과 Storage 테이블은 최소한의 테스트용 모형으로 만든다.

```sh
python3 tests/migrations-db.test.py --postgres 17
python3 tests/migrations-db.test.py --postgres 15
python3 tests/press-release-db.test.py
python3 tests/daily-correspondent-db.test.py
```

## 신규 Supabase 전용 절차

1. 빈 프로젝트임을 확인하고 앱과 공개 Data API 연결을 차단한 상태에서 시작한다.
   Supabase 역할과 Storage 스키마가 필요하다. 기존 테이블, 버킷 또는 마이그레이션
   이력이 있으면 중단하고 별도 복구 절차를 사용한다.
2. 새 DB에 연결된 관리자 세션에서 `legacy-schema.sql`을 단일 트랜잭션으로 실행한다.
   psql 사용 시 `-X -v ON_ERROR_STOP=1 -1 -f supabase/bootstrap/legacy-schema.sql`을 사용한다.
3. 동일한 신규 대상에서 Supabase 마이그레이션 실행기로 `supabase/migrations`의 SQL을
   버전순으로 한 번씩 적용하고 이력에 기록한다. 과거 버전이 누락되었거나 예상 외
   변경이 있으면 중단한다. `supabase-planned-migrations.sql`은 실행하지 않는다.
4. 동일한 신규 DB에서 `finalize.sql`을 단일 트랜잭션으로 실행한다. 기본 권한을
   점검하고 기사 공개 조회, 원문 이미지 대체 표시, 관리자 RSS 집계, 서버 작업에
   필요한 권한을 확인한다. 과거의 익명 쓰기 허용 정책은 별도로 복원하지 않는다.
5. DB 행과 Storage 객체는 포함되지 않는다. 별도 승인된 데이터·객체 백업으로
   복구한 뒤 API와 파일 접근을 확인하고 앱 연결을 연다. 스키마 전체를 포함한
   덤프를 사용하는 경우 이 초기화 절차와 중복 실행하지 않는다.
