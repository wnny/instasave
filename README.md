# InstaSave

Svelte 5 + Vite + Vercel Serverless 웹 앱으로, 공개 Instagram 게시물(사진·동영상·캐러셀)과 공개 프로필의 미디어를 원본 해상도로 미리보고 개별 또는 선택/일괄 ZIP 다운로드할 수 있습니다.

## 주요 기능 (UX/UI)

- **링크/유저 ID 자동 인식**: 게시물·릴스 URL과 유저 ID·프로필 URL을 자동으로 판별해 모드를 전환합니다.
- **최근 조회 기록**: 최근 조회한 게시물/유저를 로컬에 저장해 클릭 한 번으로 다시 열 수 있습니다(클라이언트 캐시와 연동).
- **선택 다운로드 & 미디어 필터**: 캐러셀 게시물과 프로필 그리드에서 사진/동영상 필터 및 원하는 항목만 골라 ZIP으로 묶어 저장할 수 있습니다.
- **확대 미리보기(Lightbox) & 프로필 빠른 보기**: 이미지 확대/키보드 탐색(`←`/`→`/`Esc`), 프로필 타일 클릭 시 앱 내 미리보기 모달을 지원합니다.
- **진행률 표시 & 취소**: ZIP 생성 및 로딩 진행률 바, 언제든 중단 가능한 취소 버튼, 토스트 알림을 제공합니다.

## CDN 트래픽(Vercel Edge Requests) 절감 및 보호 조치

1. **크롤러 / 봇 트래픽 차단**
   - `public/robots.txt`: `/api/` 크롤링 금지 및 주요 AI/SEO 크롤러(`GPTBot`, `CCBot`, `ClaudeBot`, `Bytespider`, `AhrefsBot`, `SemrushBot` 등) 차단.
   - `vercel.json` & `api/_lib/guard.js`: `/api/*`에 `X-Robots-Tag: noindex, nofollow, noarchive` 부여, 봇 User-Agent·크로스사이트 핫링크(`Sec-Fetch-Site: cross-site`, 외부 Origin/Referer)·비허용 메서드 차단, 인스턴스 내 IP 단위 Rate Limiting 적용.
   - `public/favicon.svg`: `/favicon.ico` 반복 404 Edge Request 방지.
2. **정적 자산 및 미디어 캐싱**
   - `vercel.json`: Vite 해시 번들(`/assets/*`)에 `Cache-Control: public, max-age=31536000, immutable` 적용.
   - `api/download.js`: 인라인 미리보기 응답에 `public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400` 적용.
   - 프론트엔드 미리보기와 ZIP/사진 다운로드가 동일한 `inline=1` 캐시 URL과 클라이언트 메모리 캐시를 재사용해 중복 `/api/download` 호출을 제거.
3. **과도한 프리페치 / 폴링 방지**
   - 클라이언트 폴링 없음, `<video preload="none">`, 모든 이미지 `loading="lazy" decoding="async"`.
   - API 응답 클라이언트 캐시(5분 TTL) + 동시 요청 중복 제거 + 자동 페이지 로드 상한(최대 10페이지) + `visibilitychange` 탭 비활성 감지.
4. **정적 SPA + Edge 캐싱 (`s-maxage` / `stale-while-revalidate`)**
   - 프론트엔드는 SSR 없는 완전 정적 Vite SPA로 빌드 (`dist/`), `/`에 `s-maxage=3600, stale-while-revalidate=86400` 적용.
   - `api/media.js` 및 공개 `api/profile.js`에 `public, max-age=120, s-maxage=300, stale-while-revalidate=600` 적용 (세션 인증 프로필은 `private, max-age=120`).

> **권장 추가 설정 (Vercel Dashboard → Firewall)**
> 코드 레벨 차단에 더해, Vercel 대시보드 Firewall에서 `/api/*` 경로에 대한 Rate Limiting 규칙 및 Bot/Challenge 규칙을 함께 켜두면 엣지 단계에서 봇 트래픽을 더 확실히 차단할 수 있습니다.

## Development & Build

```bash
npm install
npm run dev
npm run build
```

## Vercel 배포

1. Vercel에서 이 저장소를 Import (Framework: Vite, 설정은 `vercel.json`에 포함).
2. (선택, 유저 전체 게시물 페이지네이션용) Environment Variables에 `INSTAGRAM_SESSIONID` = 본인 인스타그램 로그인 쿠키 `sessionid` 값을 추가.
   - 없으면 로그아웃 상태에서 공개되는 최근 게시물만 가져옵니다.
   - 이 값은 계정 접근 권한이므로 절대 공개하지 말고, 가급적 별도 계정을 사용하세요.

## Scope

공개 Instagram 게시물/릴스/프로필만 처리하며 로그인 우회, 비공개 계정 접근, 안티봇 우회 등을 시도하지 않습니다. 저작권은 원작자에게 있습니다.
