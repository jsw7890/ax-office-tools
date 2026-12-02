# ax-office-tools 웹 버전 (Cloudflare Workers + Supabase)

## 구조

| 구분 | 경로 | 설명 |
| --- | --- | --- |
| PC (기존) | `/` Next.js 15 + PGlite + Ollama | `npm run dev` / `npm test` (변경 없음) |
| 웹 | `web/` | Hono Worker + `public/` 정적 화면 |
| 공용 로직 | `shared/` | 챗봇 분류·키워드 검색 등 (PC `src/`는 미참조, PC 동작 불변) |
| DB (웹) | Supabase 스키마 **`ax`** | 마이그레이션 `web/supabase/migrations/0006_ax_web_schema.sql` |
| 적재 스크립트 | `web/scripts/` | `apply-migration`, `load-regulations`, `embed-regulations` |

**번들 방식 선택:** `@opennextjs/cloudflare`로 Next 15 전체를 옮기면 React·Next 런타임만으로 Workers 무료 플랜 gzip 3MB를 넘기기 쉽습니다. Worker 단독 dry-run 기준 **gzip 약 189KB** (`npx wrangler deploy --dry-run`)이므로 **Hono + 정적 HTML/API**로 구현했습니다.

## 로그인

- `docs/screens.md`와 동일: 샘플 버튼, 비밀번호 없음
- **서명된 쿠키** (`HttpOnly`, 12시간): `web/src/session.ts`
- 서명 키: 대시보드 시크릿 **`SESSION_SECRET`** (값은 저장소에 커밋하지 않음)

## 챗봇 (웹)

1. Workers AI **`@cf/baai/bge-m3`** 질문 임베딩
2. Supabase RPC **`ax.hybrid_regulation_search`** (벡터 + 키워드 RRF)
3. Workers AI 답변 모델(JSON 답 유무 + 근거 답)
4. 하루 **20회** (`ax.chat_logs_guard` 트리거)
5. Worker **IP당 분당 10회** (`web/src/rate-limit.ts`)

거절 문구는 PC와 동일:

- 범위 밖: `규정 질문만 답할 수 있어요.`
- 조문 없음: `규정에서 확인되지 않습니다. 관리자에게 문의하세요.`

기본 답변 모델 (`wrangler.toml` `[vars]`): `@cf/qwen/qwen3-30b-a3b-fp8`  
비교 후보: `@cf/google/gemma-4-26b-a4b-it` (평가 시 `ANSWER_MODEL` 또는 `/api/eval` body `model`로 지정)

## 평가 API

- `POST /api/eval` — 헤더 `Authorization: Bearer <EVAL_TOKEN>`
- 시크릿 이름: **`EVAL_TOKEN`** (대시보드 등록, 값 미커밋)
- 질문 세트: `web/public/eval-questions.json` (= PC `tests/eval/questions.json`)

## PC 대비 평가 (레퍼런스 · PC는 저장소 기록)

| 지표 | PC (기록) | 웹 (이 VM) |
| --- | --- | --- |
| 키워드만 상위3 일상어 | 0/24 | (임베딩 미적재 시 키워드 fallback) |
| 하이브리드 상위3 일상어 | 20/24 | **배포·임베딩 후 `/api/eval` 재실행 필요** |
| 홀드아웃 상위3 | 15/17 | 동일 |
| 잘못 거절 (범위 안 26) | 1/26 | 동일 |
| 범위 밖 거절 | 3/6 (PC) | 모델 판정 |
| 응답 중앙값 | ~11초 | Workers AI·네트워크 의존 |

**임베딩 적재 (2026-12-02 VM):** 로컬 Ollama 없음 → `npm run embed-regulations` **실패** (exit 2). 조문 131건은 `load-regulations`로 Supabase `ax`에 적재 완료. 벡터는 (1) PC에서 Ollama bge-m3 후 `web/scripts/embed-regulations.ts` 재실행, 또는 (2) 배포 후 Workers AI 기반 적재 스크립트 추가.

## 테스트 (이 브랜치)

| 묶음 | 건수 | 결과 |
| --- | --- | --- |
| PC `npm test` | 48 | 48 pass (ax 마이그레이션을 `web/supabase/`로 분리 후) |
| 웹 `tests/web.test.ts` | 3 | session, rate limit, shared 키워드 |

## 무료 한도·한계

| 항목 | 한도 |
| --- | --- |
| Cloudflare Workers | 무료 플랜, Worker gzip ~189KB (본 빌드) |
| Workers AI | 일 10,000 neurons — 초과 시 챗봇 친절 안내 문구 |
| Supabase | 무료 프로젝트, `ax` 스키마 전용 |
| RLS | `ax` 전 테이블 ON, **공개 정책 없음** — Worker service_role만 |

- IP rate limit은 Worker isolate 메모리(재시작 시 초기화).
- Supabase 대시보드에서 **API → Exposed schemas**에 `ax` 추가 필요.
- `wrangler deploy`는 **사용자**가 Cloudflare Workers Builds에서 실행 (`루트: web`, `npx wrangler deploy`).

## 대시보드에 등록할 시크릿 (이름만)

| 이름 | 용도 |
| --- | --- |
| `SESSION_SECRET` | 쿠키 HMAC 서명 |
| `SUPABASE_SERVICE_ROLE_KEY` | Worker → Supabase `ax` |
| `EVAL_TOKEN` | `/api/eval` 보호 |
| (이미 있음) `SUPABASE_URL`, `SUPABASE_DB_URL` | 마이그레이션·스크립트 (Runtime/빌드) |

`wrangler.toml`에 비밀값 넣지 않음. `SUPABASE_URL`만 `[vars]` 공개 URL.

## 사용자 작업 체크리스트

1. Cloudflare 프로젝트: root=`web`, build=`npm ci --legacy-peer-deps`, deploy=`npx wrangler deploy`
2. Workers 시크릿: `SESSION_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`, `EVAL_TOKEN`
3. Supabase: exposed schema `ax`
4. `cd web && npm run apply-migration && npm run load-regulations` (1회)
5. bge-m3 임베딩 적재 (`embed-regulations`, Ollama 또는 후속 Workers 스크립트)
6. 배포 후 `POST /api/eval`로 PC와 동일 질문 세트 재측정