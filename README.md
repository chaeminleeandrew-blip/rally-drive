# RALLY DRIVE — 3D Table Tennis

3D 탁구 아케이드 게임의 웹 버전입니다. 피클(Pickle) 앱 안의 미니앱 `rally-drive`를 웹에서 바로 열 수 있도록 옮기고, Vercel 서버리스 API + 무료 Upstash Redis DB로 실제 온라인 대전·글로벌 랭킹·코인/XP/상점/닉네임 저장을 지원합니다.

- 라이브: https://rally-drive.vercel.app/
- 구성: `index.html`(100% 클라이언트 게임) + Vercel Serverless Functions(`api/[route].js`, `api/duel/[action].js` → 공용 로직 `lib/store.js`) + Upstash Redis (Vercel Marketplace "Upstash for Redis", Free 플랜 $0)
- 의존성 없음: 서버 함수는 Node 내장 `fetch`로 Upstash REST API를 직접 호출

## 게임 기능

- 3D 원근 시점의 탁구 코트 (왼쪽 뒤 대각선 카메라)
- 스킬 4종: 🔥 톱스핀(고속서브/스매시) · ⚡ 횡회전(커브/치키타) · ❄️ 커트(짧은서브/수비) · 🛡️ 블록(스태미나 +10)
- 서브 토스·바운드 애니메이션, PERFECT 타이밍, 콤보 랠리
- 모드: 11점 매치(3판 2선승) / 무한 랠리
- AI 난이도: Easy · Normal · Hard · Impossible
- 상점: 라켓 4종 · 공 4종 · 테이블 4종 (코인으로 구매 → 즉시 장착)
- 온라인 대전: 🪙 30 참가비, 상대 유저 매치메이킹 / 4자리 방 번호 참가 / 점수 실시간 동기화, 승리 시 🪙 60
- 성능: 배경 `bgCanvas` 캐싱, `backdrop-filter` 미사용 (iOS Safari/Chrome 60fps 지향)

## 조작

- 모바일: 화면 드래그로 이동(좌우 + 손가락 위/아래로 네트 앞·뒤 이동), 빠른 플릭 또는 아래 스킬 버튼으로 타구, 짧은 탭은 블록
- 데스크톱: 방향키 `←/→/↑/↓` 4방향 이동(`A/D` 좌우 가능) · 스킬은 `W`/`1`(톱스핀) · `Q`/`E`/`2`(횡회전) · `S`/`3`(커트) · `Space`/`4`(블록)
- 앞으로 붙으면 빠른 푸시/드라이브, 뒤로 물러나면 로브/수비 커트가 나갑니다.
- AI는 `ai.z`(0.62~1.65)로 앞뒤 이동하며 짧은 공을 받으러 전진하고, 플레이어의 득점 패턴(숏볼·좌우 코너·회전)을 학습해 대기 위치와 반응 속도를 조정합니다.

## 유저 식별 · 저장 방식 (Vercel 서버 모드)

- 브라우저 `localStorage`의 `rally_drive_uid_v1`에 영구 UUID를 만들어 두고, 모든 API 요청에 `X-User-Id` 헤더로 보냅니다. 서버는 이 `user_id` 기준으로 DB(Upstash Redis)에 프로필을 생성/조회합니다.
- 저장 항목: 닉네임, XP·티어, 코인, 승/패, 최고 랠리, 보유/장착 장비. 글로벌 랭킹에는 실제 접속한 유저만 기록됩니다(봇 없음).
- 코인 규칙: 봇전 승리 +30코인(패배 0) / 온라인 대전 참가비 −30코인(`api/duel/enter`)·승리 +60코인(패배 0).

## API (`api/[route].js`, `api/duel/[action].js` + `lib/store.js`)

| 메서드 | 경로 | 설명 |
| --- | --- | --- |
| GET | `/api/load` | 상점 카탈로그(12종), 랭킹, 내 프로필(`X-User-Id`가 있으면) |
| GET | `/api/me` | 내 프로필 + 랭킹 |
| POST | `/api/nickname` | `{ nickname }` 닉네임 변경 |
| POST | `/api/match` | 경기 결과 반영 (XP/코인/전적/최고 랠리) |
| POST | `/api/buy` | `{ item_id }` 구매 또는 보유 장비 장착 |
| POST | `/api/duel/enter` | 온라인 대전 참가비 30코인 차감 (부족 시 400) |
| POST | `/api/duel/matchmake` | 대기 중인 상대 방에 입장(`matched=true`) 또는 4자리 코드 방 생성 |
| GET | `/api/duel/poll?code=...` | 방 상태 조회 |
| POST | `/api/duel/cancel` | `{ code }` 대기 중인 내 방 삭제 |
| POST | `/api/duel/create` | 방 생성 |
| POST | `/api/duel/join` | `{ code }` 코드로 입장 |
| POST | `/api/duel/sync` | `{ code, score, best_rally, finished }` 점수 동기화 |
| GET | `/api/health` | API·DB 연결 상태 |

### 환경변수 (Vercel 프로젝트 `rally-drive`에 자동 주입됨)

- `KV_REST_API_URL`, `KV_REST_API_TOKEN` (Upstash for Redis 연결 시 Vercel Marketplace가 주입)

### DB 구조 (Upstash Redis)

- `rd:player:<user_id>` — 유저 프로필 JSON
- `rd:players` — 전체 유저 ID Set (랭킹 산출용)
- `rd:duels` — 대전 방 JSON 문서 (방 코드 → 방 정보, 120초 지난 waiting 방 자동 정리)
