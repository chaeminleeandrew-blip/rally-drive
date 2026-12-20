# RALLY DRIVE — 3D Table Tennis

3D 탁구 아케이드 게임의 정적 웹 버전입니다. 피클(Pickle) 앱 안의 미니앱 `rally-drive`를 GitHub Pages에서 바로 열 수 있도록 옮겼습니다.

- 라이브: https://chaeminleeandrew-blip.github.io/rally-drive/
- 구성: 단일 `index.html` (외부 라이브러리·백엔드 없음, 100% 클라이언트)

## 게임 기능

- 3D 원근 시점의 탁구 코트 (왼쪽 뒤 대각선 카메라)
- 스킬 4종: 🔥 톱스핀(고속서브/스매시) · ⚡ 횡회전(커브/치키타) · ❄️ 커트(짧은서브/수비) · 🛡️ 블록(스태미나 +10)
- 서브 토스·바운드 애니메이션, PERFECT 타이밍, 콤보 랠리
- 모드: 11점 매치(3판 2선승) / 무한 랠리
- AI 난이도: Easy · Normal · Hard · Impossible
- 상점: 라켓 4종 · 공 4종 · 테이블 4종 (코인으로 구매 → 즉시 장착)
- 성능: 배경 `bgCanvas` 캐싱, `backdrop-filter` 미사용 (iOS Safari/Chrome 60fps 지향)

## 조작

- 모바일: 화면 드래그로 이동, 아래 스킬 버튼 또는 스와이프로 기술 발동
- 데스크톱: `←/→` 또는 `A/D` 이동, `↑/W` 톱스핀, `↓/S` 커트, `Space` 블록

## 저장 방식 (정적 호스팅)

- 백엔드(Flask API)가 없는 GitHub Pages에서는 플레이어 기록을 브라우저 `localStorage`에 저장합니다.
  - 키 `rally_drive_profile_v1`: `nickname`, `xp`, `coins`, `wins`, `losses`, `best_rally`, `unlocked_items`, `equipped_paddle`, `equipped_ball`, `equipped_arena`
  - 난이도별 최고 랠리: `rally_best_<difficulty>`
- 상점 구매·장착, 경기 결과(XP/코인), 닉네임 변경은 백엔드가 없을 때 즉시 로컬에 저장됩니다.
- **한계**: 실시간 글로벌 온라인 매칭·랭킹은 별도 서버/DB가 필요합니다. 웹 버전은 내 브라우저 기록이 저장되며, 글로벌 실시간 매칭·랭킹은 Vercel/DB 연동 시 확장 가능합니다. 랭킹·온라인 대전 탭에는 이 안내가 표시되며, 경기 탭의 AI 연습·랭크 매치는 즉시 플레이할 수 있습니다.
- 백엔드 API(`api/me`, `api/match`, `api/buy`, `api/nickname`, `api/duel/*`)가 응답하면 그대로 서버 모드로 동작하도록 이중화되어 있습니다.
