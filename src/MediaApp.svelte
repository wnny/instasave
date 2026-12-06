<script>
  import { ZipBuilder } from './zip.js';

  let mode = 'post'; // 'post' | 'user'
  let input = '';
  let loading = false;
  let error = '';
  let status = '';
  let copied = false;
  let post = null; // single post result
  let profile = null; // { user, posts, nextCursor, limited }
  let progress = null; // { done, total }
  let busy = false;

  const dlUrl = (url, name) => `/api/download?url=${encodeURIComponent(url)}&name=${encodeURIComponent(name)}`;
  const ext = (item) => {
    try { const m = new URL(item.url).pathname.match(/\.(jpe?g|png|webp|heic|mp4|mov)$/i); if (m) return m[1].toLowerCase(); } catch {}
    return item.kind === 'video' ? 'mp4' : 'jpg';
  };
  const fileName = (prefix, code, item, i, total) =>
    `${prefix}${code}${total > 1 ? '_' + String(i + 1).padStart(2, '0') : ''}.${ext(item)}`;
  const resolution = (w, h) => (w && h ? `${w.toLocaleString()} × ${h.toLocaleString()} px` : '원본');
  const proxied = (u) => (u ? `/api/download?url=${encodeURIComponent(u)}&inline=1` : '');

  async function api(path, params) {
    const r = await fetch(`${path}?${new URLSearchParams(params)}`);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `요청 실패 (${r.status})`), { detail: j.detail });
    return j;
  }

  async function pasteLink() {
    try { const t = await navigator.clipboard.readText(); if (t) { input = t.trim(); copied = true; setTimeout(() => (copied = false), 1200); } } catch {}
  }

  function setMode(m) { mode = m; error = ''; status = ''; post = null; profile = null; input = ''; }

  async function run() {
    error = ''; status = ''; post = null; profile = null;
    if (!input.trim()) return;
    loading = true;
    try {
      if (mode === 'post') post = await api('/api/media', { url: input.trim() });
      else profile = await api('/api/profile', { user: input.trim() });
    } catch (e) { error = e.message; status = e.detail || ''; }
    finally { loading = false; }
  }

  async function loadMore() {
    if (!profile?.nextCursor) return;
    loading = true;
    try {
      const more = await api('/api/profile', { user: profile.user.username, cursor: profile.nextCursor });
      profile = { ...profile, posts: [...profile.posts, ...more.posts], nextCursor: more.nextCursor };
    } catch (e) { error = e.message; }
    finally { loading = false; }
  }

  // Load every page (when a session is configured), then zip everything.
  async function loadAll() {
    while (profile?.nextCursor && !error) await loadMore();
  }

  async function fetchBytes(item, name) {
    const r = await fetch(dlUrl(item.url, name));
    if (!r.ok) throw new Error(String(r.status));
    return new Uint8Array(await r.arrayBuffer());
  }

  async function zipDownload(entries, zipName) {
    busy = true; progress = { done: 0, total: entries.length };
    const zip = new ZipBuilder(); let failed = 0;
    const queue = [...entries];
    const worker = async () => {
      while (queue.length) {
        const e = queue.shift();
        try { zip.add(e.name, await fetchBytes(e.item, e.name)); } catch { failed++; }
        progress = { done: progress.done + 1, total: entries.length };
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    const blob = zip.finish();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = zipName;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    status = `ZIP 저장 완료 · ${entries.length - failed}개 파일${failed ? ` (${failed}개 실패)` : ''}`;
    busy = false; progress = null;
  }

  const postEntries = (p, prefix = '') => p.items.map((item, i) => ({ item, name: fileName(prefix, p.shortcode, item, i, p.items.length) }));

  async function downloadAllUser() {
    if (profile.nextCursor) await loadAll();
    const entries = profile.posts.flatMap((p) => postEntries(p, `${profile.user.username}_`));
    if (entries.length) await zipDownload(entries, `${profile.user.username}.zip`);
  }

  $: totalFiles = profile ? profile.posts.reduce((n, p) => n + p.items.length, 0) : 0;
</script>

<svelte:head>
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="theme-color" content="#08080a" />
</svelte:head>

<main class="page">
  <div class="ambient ambient-one"></div><div class="ambient ambient-two"></div>
  <section class="shell">
    <header class="topbar"><div class="brand"><div class="brand-mark"><span>IS</span></div><div class="brand-name">InstaSave</div></div><div class="availability"><i></i> PUBLIC MEDIA</div></header>
    <div class="hero"><div class="hero-kicker"><span>01</span> INSTAGRAM MEDIA EXTRACTOR</div><h1>원본 사진·동영상을<br/><em>깔끔하게 저장하세요.</em></h1><p>게시물 링크 하나, 또는 유저 ID로 모든 게시물을 한 번에 ZIP으로 받을 수 있어요.</p></div>

    <div class="tabs" role="tablist">
      <button type="button" class:active={mode === 'post'} on:click={() => setMode('post')}>게시물 링크</button>
      <button type="button" class:active={mode === 'user'} on:click={() => setMode('user')}>유저 ID 전체</button>
    </div>

    <section class="extract-card"><div class="card-topline"><div><span class="step-dot">1</span><span>{mode === 'post' ? 'Instagram 링크' : 'Instagram 유저 ID'}</span></div><button type="button" class="paste" on:click={pasteLink}>{copied ? '붙여넣음 ✓' : '클립보드 붙여넣기'}</button></div>
      <form on:submit|preventDefault={run}><div class="input-shell"><span class="input-icon">{mode === 'post' ? '↗' : '@'}</span><input bind:value={input} type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="입력" placeholder={mode === 'post' ? 'instagram.com/p/... 또는 /reel/...' : '유저 ID 또는 프로필 링크 (예: natgeo)'}/>{#if input}<button type="button" class="clear" aria-label="입력 지우기" on:click={() => (input = '')}>×</button>{/if}<button class="primary" type="submit" disabled={loading}><span>{loading ? '분석 중' : mode === 'post' ? '미디어 찾기' : '게시물 불러오기'}</span><b>→</b></button></div></form>
      <div class="helper"><span>✦</span> 서버에서 임베드 데이터로 원본 해상도 추출 · 사진/동영상/캐러셀 · 공개 계정만</div>
    </section>

    {#if loading}<div class="progress"><div class="loader"><span></span><span></span><span></span></div><div><strong>Instagram에서 불러오는 중…</strong></div></div>{/if}
    {#if error}<div class="error"><div class="error-icon">!</div><div class="error-copy"><strong>{error}</strong><span>{status}</span></div><button type="button" on:click={run}>다시 시도 ↗</button></div>{/if}

    {#if post}
      <article class="result"><div class="result-head"><div><span class="live-dot"></span> {post.items.length}개 미디어</div><button class="download" disabled={busy} on:click={() => post.items.length === 1 ? (location.href = dlUrl(post.items[0].url, fileName('instagram_', post.shortcode, post.items[0], 0, 1))) : zipDownload(postEntries(post, 'instagram_'), `instagram_${post.shortcode}.zip`)}><span>{post.items.length > 1 ? '전체 ZIP 저장' : post.items[0].kind === 'video' ? '동영상 저장' : '사진 저장'}</span><b>↓</b></button></div>
        <div class="media-grid">
          {#each post.items as item, i}
            <div class="media-card">
              {#if item.kind === 'video'}<video src={proxied(item.url)} poster={proxied(item.thumb)} controls playsinline preload="metadata"><track kind="captions"/></video>{:else}<img src={proxied(item.url)} alt="Instagram media" loading="lazy"/>{/if}
              <div class="media-bar"><span>{item.kind === 'video' ? 'VIDEO' : 'IMAGE'} · {resolution(item.width, item.height)}</span><a class="dl-link" href={dlUrl(item.url, fileName('instagram_', post.shortcode, item, i, post.items.length))}>저장 ↓</a></div>
            </div>
          {/each}
        </div>
      </article>
    {/if}

    {#if profile}
      <article class="result"><div class="user-head">{#if profile.user.avatar}<img class="avatar" src={proxied(profile.user.avatar)} alt=""/>{/if}<div><strong>@{profile.user.username}</strong><small>{profile.user.fullName || ''}{profile.user.postsCount ? ` · 게시물 ${profile.user.postsCount.toLocaleString()}개` : ''}</small></div></div>
        {#if profile.limited}<p class="notice">로그인 없이 가져올 수 있는 최근 게시물 {profile.posts.length}개만 표시돼요. 전체 게시물을 받으려면 Vercel 환경변수 <code>INSTAGRAM_SESSIONID</code>를 설정하세요 (README 참고).</p>{/if}
        <div class="actions"><button class="download" disabled={busy || loading || !totalFiles} on:click={downloadAllUser}><span>{profile.nextCursor ? '전부 불러와서 ZIP 저장' : `전체 ${totalFiles}개 ZIP 저장`}</span><b>↓</b></button>{#if profile.nextCursor}<button class="secondary" disabled={loading} on:click={loadMore}>더 불러오기</button>{/if}</div>
        <div class="post-grid">{#each profile.posts as p}<a class="post-tile" href={p.permalink} target="_blank" rel="noopener noreferrer"><img src={proxied(p.thumb)} alt="" loading="lazy"/>{#if p.items.length > 1 || p.items[0]?.kind === 'video'}<span>{p.items.length > 1 ? `❐ ${p.items.length}` : '▶'}</span>{/if}</a>{/each}</div>
      </article>
    {/if}

    {#if progress}<div class="progress"><div class="loader"><span></span><span></span><span></span></div><div><strong>다운로드 중 {progress.done} / {progress.total}</strong><small>창을 닫지 마세요</small></div></div>{/if}
    {#if status && !error}<p class="status">{status}</p>{/if}

    <footer class="footer"><div class="trust"><span>✦</span><p>공개 콘텐츠만 처리하며 비공개 게시물은 지원하지 않습니다. 저작권은 원작자에게 있어요.</p></div></footer>
  </section>
</main>

<style>
  .tabs { display: flex; gap: 8px; margin: 0 0 12px; }
  .tabs button { flex: 1; padding: 12px; border-radius: 12px; border: 1px solid rgba(255,255,255,.12); background: transparent; color: inherit; font: inherit; cursor: pointer; }
  .tabs button.active { background: rgba(255,255,255,.12); border-color: rgba(255,255,255,.4); font-weight: 600; }
  .media-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 12px; margin-top: 12px; }
  .media-card { border-radius: 14px; overflow: hidden; background: rgba(255,255,255,.05); }
  .media-card img, .media-card video { width: 100%; display: block; max-height: 420px; object-fit: contain; background: #000; }
  .media-bar { display: flex; justify-content: space-between; padding: 10px 12px; font-size: 12px; }
  .dl-link { color: inherit; font-weight: 600; text-decoration: none; }
  .user-head { display: flex; gap: 12px; align-items: center; margin-bottom: 12px; }
  .user-head small { display: block; opacity: .6; }
  .avatar { width: 52px; height: 52px; border-radius: 50%; object-fit: cover; }
  .notice { font-size: 13px; opacity: .75; margin: 0 0 12px; line-height: 1.5; }
  .post-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap: 6px; margin-top: 14px; }
  .post-tile { position: relative; aspect-ratio: 1; overflow: hidden; border-radius: 8px; background: #111; }
  .post-tile img { width: 100%; height: 100%; object-fit: cover; }
  .post-tile span { position: absolute; top: 6px; right: 6px; font-size: 11px; background: rgba(0,0,0,.6); padding: 2px 6px; border-radius: 6px; color: #fff; }
</style>
