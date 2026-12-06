# InstaSave

Svelte + Vite mobile web app for extracting a preview image from a public Instagram post and saving it.

## Stack

- Svelte
- Vite
- GitHub Pages
- Microlink metadata API for server-side page metadata lookup

## Development

```bash
npm install
npm run dev
```

## Build

```bash
npm run build
```

The Vite base path is configured for the project site: `/svelte/`.

## Scope

The app targets public Instagram posts/reels and does not attempt to bypass login, private-account restrictions, anti-bot controls, or other access controls. Use it only for content you are permitted to save.

The extraction layer uses Microlink because a GitHub Pages browser cannot reliably fetch Instagram page HTML directly due to cross-origin/access restrictions. The free Microlink endpoint has usage limits, so it is intended for low-volume personal use rather than a production-scale downloader.

## Vercel 배포

GitHub Pages 대신 Vercel에 배포합니다 (`/api` 서버리스 함수 필요).

1. Vercel에서 이 저장소를 Import (Framework: Vite, 설정은 `vercel.json`에 포함).
2. (선택, 유저 전체 게시물용) Environment Variables에 `INSTAGRAM_SESSIONID` = 본인 인스타그램 로그인 쿠키 `sessionid` 값을 추가. 
   - 없으면 로그아웃 상태에서 공개되는 **최근 게시물 6개**만 가져옵니다. 있으면 페이지네이션으로 **전체 게시물**을 가져옵니다.
   - 이 값은 계정 접근 권한이므로 절대 공개하지 말고, 가급적 별도 계정을 사용하세요.

### 구조
- `api/media.js` 게시물 링크 → 원본 이미지/동영상/캐러셀 URL
- `api/profile.js` 유저 ID → 게시물 목록(+동영상)
- `api/download.js` 인스타 CDN 프록시 (hotlink/CORS 우회, 스트리밍 다운로드)
- 프론트엔드가 여러 파일을 ZIP으로 묶어 저장
