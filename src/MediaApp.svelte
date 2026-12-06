<script>
  import { onDestroy, onMount } from 'svelte';
  import { ZipBuilder } from './zip.js';

  const CACHE_TTL_MS = 5 * 60 * 1000;
  const MAX_BYTE_CACHE_ITEMS = 25;
  const MAX_BYTE_CACHE_BYTES = 35 * 1024 * 1024;
  const MAX_AUTO_PAGES = 10;
  const HISTORY_KEY = 'instasave_recent_v1';
  const MAX_HISTORY = 8;

  // Client-side response & media caches to avoid repeat Edge Requests.
  const apiCache = new Map(); // key -> { data, exp }
  const inflight = new Map(); // key -> Promise
  const byteCache = new Map(); // url -> Uint8Array
  let byteCacheBytes = 0;

  let mode = 'post'; // 'post' | 'user'
  let input = '';
  let loading = false;
  let loadingLabel = 'Instagram에서 불러오는 중…';
  let error = '';
  let errorDetail = '';
  let copied = false;
  let post = null; // single post result
  let profile = null; // { user, posts, nextCursor, limited }
  let progress = null; // { done, total, label }
  let busy = false;
  let captionExpanded = false;

  // Filtering & selection state
  let postFilter = 'all'; // 'all' | 'image' | 'video'
  let profileFilter = 'all'; // 'all' | 'image' | 'video'
  let selectedPostItems = new Set(); // Set<number> indices in post.items
  let selectedProfileCodes = new Set(); // Set<string> shortcodes in profile.posts
  let selectMode = false;

  // Modals & notifications
  let lightbox = null; // { items, index, prefix, shortcode }
  let modalPost = null; // quick-view post from profile grid
  let toast = null; // { message, tone: 'info' | 'success' | 'warn' }
  let toastTimer = null;
  let recent = []; // [{ type: 'post' | 'user', value, label }]

  let activeAbort = null;
  let zipAbort = null;
  let tabHidden = false;

  const dlUrl = (url, name) => `/api/download?url=${encodeURIComponent(url)}&name=${encodeURIComponent(name)}`;
  const proxied = (u) => (u ? `/api/download?url=${encodeURIComponent(u)}&inline=1` : '');

  const ext = (item) => {
    try {
      const m = new URL(item.url).pathname.match(/\.(jpe?g|png|webp|heic|mp4|mov)$/i);
      if (m) return m[1].toLowerCase();
    } catch {}
    return item.kind === 'video' ? 'mp4' : 'jpg';
  };

  const fileName = (prefix, code, item, i, total) =>
    `${prefix}${code}${total > 1 ? '_' + String(i + 1).padStart(2, '0') : ''}.${ext(item)}`;

  const resolution = (w, h) => (w && h ? `${w.toLocaleString()} × ${h.toLocaleString()} px` : '원본');

  function showToast(message, tone = 'info', ms = 2600) {
    clearTimeout(toastTimer);
    toast = { message, tone };
    toastTimer = setTimeout(() => (toast = null), ms);
  }

  function detectInputType(raw) {
    const text = String(raw || '').trim();
    if (!text) return null;
    if (/instagram\.com\/(?:[^/?#]+\/)?(p|reel|reels|tv)\/[A-Za-z0-9_-]+/i.test(text)) return 'post';
    const u = text.match(/instagram\.com\/([A-Za-z0-9._]+)\/?(?:[?#].*)?$/i);
    if (u && !['p', 'reel', 'reels', 'tv', 'explore', 'stories', 'accounts'].includes(u[1].toLowerCase())) {
      return 'user';
    }
    const clean = text.replace(/^@/, '');
    if (/^[A-Za-z0-9._]{1,30}$/.test(clean) && !text.includes('/')) return 'user';
    return null;
  }

  function loadHistory() {
    try {
      const saved = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
      if (Array.isArray(saved)) recent = saved.slice(0, MAX_HISTORY);
    } catch {}
  }

  function saveHistory(type, value, label) {
    const cleanVal = String(value || '').trim();
    if (!cleanVal) return;
    const next = [{ type, value: cleanVal, label: label || cleanVal }, ...recent.filter((r) => !(r.type === type && r.value === cleanVal))].slice(
      0,
      MAX_HISTORY,
    );
    recent = next;
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
    } catch {}
  }

  function removeHistory(item) {
    recent = recent.filter((r) => !(r.type === item.type && r.value === item.value));
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(recent));
    } catch {}
  }

  function clearHistory() {
    recent = [];
    try {
      localStorage.removeItem(HISTORY_KEY);
    } catch {}
  }

  function cachePutBytes(url, bytes) {
    if (bytes.byteLength > 10 * 1024 * 1024) return; // skip caching very large video files in RAM
    if (byteCache.has(url)) return;
    while (byteCache.size >= MAX_BYTE_CACHE_ITEMS || byteCacheBytes + bytes.byteLength > MAX_BYTE_CACHE_BYTES) {
      const oldestKey = byteCache.keys().next().value;
      if (!oldestKey) break;
      byteCacheBytes -= byteCache.get(oldestKey).byteLength;
      byteCache.delete(oldestKey);
    }
    byteCache.set(url, bytes);
    byteCacheBytes += bytes.byteLength;
  }

  async function api(path, params, signal) {
    const qs = new URLSearchParams(params).toString();
    const key = `${path}?${qs}`;
    const cached = apiCache.get(key);
    if (cached && Date.now() < cached.exp) return cached.data;
    if (inflight.has(key)) return inflight.get(key);

    const p = (async () => {
      const r = await fetch(key, { signal });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw Object.assign(new Error(j.error || `요청 실패 (${r.status})`), { detail: j.detail });
      apiCache.set(key, { data: j, exp: Date.now() + CACHE_TTL_MS });
      return j;
    })();
    inflight.set(key, p);
    try {
      return await p;
    } finally {
      inflight.delete(key);
    }
  }

  async function pasteLink() {
    try {
      const t = await navigator.clipboard.readText();
      if (t && t.trim()) {
        input = t.trim();
        const detected = detectInputType(input);
        if (detected && detected !== mode) mode = detected;
        copied = true;
        showToast('클립보드에서 붙여넣었어요', 'success', 1800);
        setTimeout(() => (copied = false), 1400);
      } else {
        showToast('클립보드가 비어 있어요', 'warn');
      }
    } catch {
      showToast('브라우저에서 클립보드 접근을 막았어요 — 입력창에 직접 붙여넣어 주세요', 'warn', 3200);
    }
  }

  async function copyText(text, msg = '복사했어요') {
    try {
      await navigator.clipboard.writeText(text);
      showToast(msg, 'success', 1800);
    } catch {
      showToast('복사에 실패했어요', 'warn');
    }
  }

  function setMode(m, keepInput = false) {
    mode = m;
    error = '';
    errorDetail = '';
    post = null;
    profile = null;
    postFilter = 'all';
    profileFilter = 'all';
    selectedPostItems = new Set();
    selectedProfileCodes = new Set();
    selectMode = false;
    captionExpanded = false;
    if (!keepInput) input = '';
  }

  function cancelLoading() {
    activeAbort?.abort();
    activeAbort = null;
    loading = false;
    showToast('불러오기를 취소했어요', 'info');
  }

  function cancelZip() {
    zipAbort?.abort();
    zipAbort = null;
    busy = false;
    progress = null;
    showToast('ZIP 다운로드를 취소했어요', 'info');
  }

  async function run(overrideInput, overrideMode) {
    const raw = (overrideInput ?? input).trim();
    if (!raw) return;

    const detected = overrideMode || detectInputType(raw);
    if (detected && detected !== mode) {
      mode = detected;
      showToast(detected === 'post' ? '게시물 링크로 자동 전환했어요' : '유저 프로필 모드로 자동 전환했어요', 'info', 2000);
    }
    input = raw;

    activeAbort?.abort();
    activeAbort = new AbortController();

    error = '';
    errorDetail = '';
    post = null;
    profile = null;
    postFilter = 'all';
    profileFilter = 'all';
    selectedPostItems = new Set();
    selectedProfileCodes = new Set();
    selectMode = false;
    captionExpanded = false;
    loading = true;
    loadingLabel = mode === 'post' ? '게시물 미디어를 분석하는 중…' : '프로필 게시물을 불러오는 중…';

    try {
      if (mode === 'post') {
        post = await api('/api/media', { url: raw }, activeAbort.signal);
        const label = post.owner?.username ? `@${post.owner.username} · ${post.shortcode}` : post.shortcode;
        saveHistory('post', raw, label);
      } else {
        profile = await api('/api/profile', { user: raw }, activeAbort.signal);
        saveHistory('user', profile.user.username, `@${profile.user.username}`);
      }
    } catch (e) {
      if (e.name === 'AbortError') return;
      error = e.message || '요청 중 오류가 발생했어요.';
      errorDetail = e.detail || '';
    } finally {
      loading = false;
      activeAbort = null;
    }
  }

  function openUserFromPost(username) {
    if (!username) return;
    run(username, 'user');
  }

  async function loadMore() {
    if (!profile?.nextCursor || loading) return;
    activeAbort?.abort();
    activeAbort = new AbortController();
    loading = true;
    loadingLabel = '추가 게시물을 불러오는 중…';
    try {
      const more = await api('/api/profile', { user: profile.user.username, cursor: profile.nextCursor }, activeAbort.signal);
      const seen = new Set(profile.posts.map((p) => p.shortcode));
      const fresh = more.posts.filter((p) => !seen.has(p.shortcode));
      profile = { ...profile, posts: [...profile.posts, ...fresh], nextCursor: more.nextCursor };
    } catch (e) {
      if (e.name !== 'AbortError') {
        error = e.message;
        errorDetail = e.detail || '';
      }
    } finally {
      loading = false;
      activeAbort = null;
    }
  }

  // Safely load up to MAX_AUTO_PAGES pages to prevent runaway API requests on massive profiles.
  async function loadBatchPages() {
    let pages = 0;
    while (profile?.nextCursor && !error && pages < MAX_AUTO_PAGES) {
      if (tabHidden) {
        showToast('탭이 비활성화되어 추가 로딩을 잠시 멈췄어요', 'warn');
        break;
      }
      await loadMore();
      pages++;
    }
    if (profile?.nextCursor && pages >= MAX_AUTO_PAGES) {
      showToast(`안전 제한으로 ${MAX_AUTO_PAGES}페이지까지 먼저 불러왔어요`, 'info', 3000);
    }
  }

  // Reuses the canonical inline=1 URL so previewed images hit browser + Vercel Edge cache
  // without issuing a second distinct /api/download request.
  async function fetchBytes(item, signal) {
    const cached = byteCache.get(item.url);
    if (cached) return cached;
    const r = await fetch(proxied(item.url), { signal });
    if (!r.ok) throw new Error(String(r.status));
    const buf = new Uint8Array(await r.arrayBuffer());
    cachePutBytes(item.url, buf);
    return buf;
  }

  async function saveSingleItem(item, name) {
    // Stream large videos directly via Content-Disposition to avoid high mobile RAM usage.
    if (item.kind === 'video') {
      const a = document.createElement('a');
      a.href = dlUrl(item.url, name);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      showToast('동영상 다운로드를 시작했어요', 'success', 2000);
      return;
    }
    try {
      const bytes = await fetchBytes(item);
      const blob = new Blob([bytes], { type: 'application/octet-stream' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      showToast('사진을 저장했어요', 'success', 1800);
    } catch {
      location.href = dlUrl(item.url, name);
    }
  }

  async function zipDownload(entries, zipName) {
    if (!entries.length) return;
    zipAbort?.abort();
    zipAbort = new AbortController();
    const { signal } = zipAbort;

    busy = true;
    progress = { done: 0, total: entries.length, label: 'ZIP 파일 생성 중…' };
    const zip = new ZipBuilder();
    let failed = 0;
    let cancelled = false;
    const queue = [...entries];

    const worker = async () => {
      while (queue.length && !signal.aborted) {
        const e = queue.shift();
        try {
          zip.add(e.name, await fetchBytes(e.item, signal));
        } catch (err) {
          if (err?.name === 'AbortError' || signal.aborted) {
            cancelled = true;
            return;
          }
          failed++;
        }
        if (!signal.aborted && progress) {
          progress = { ...progress, done: progress.done + 1 };
        }
      }
    };

    await Promise.all([worker(), worker(), worker()]);

    if (cancelled || signal.aborted) {
      busy = false;
      progress = null;
      zipAbort = null;
      return;
    }

    const blob = zip.finish();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = zipName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);

    const saved = entries.length - failed;
    showToast(`ZIP 저장 완료 · ${saved}개 파일${failed ? ` (${failed}개 실패)` : ''}`, failed ? 'warn' : 'success', 3200);
    busy = false;
    progress = null;
    zipAbort = null;
  }

  const postEntries = (p, prefix = '', indices = null) => {
    const list = indices ? p.items.map((item, i) => ({ item, i })).filter(({ i }) => indices.has(i)) : p.items.map((item, i) => ({ item, i }));
    return list.map(({ item, i }) => ({ item, name: fileName(prefix, p.shortcode, item, i, p.items.length) }));
  };

  function togglePostItem(index) {
    const next = new Set(selectedPostItems);
    if (next.has(index)) next.delete(index);
    else next.add(index);
    selectedPostItems = next;
  }

  function toggleAllPostItems() {
    if (!post) return;
    if (selectedPostItems.size === visiblePostItems.length) {
      selectedPostItems = new Set();
    } else {
      selectedPostItems = new Set(visiblePostItems.map((x) => x.index));
    }
  }

  function toggleProfilePost(shortcode) {
    const next = new Set(selectedProfileCodes);
    if (next.has(shortcode)) next.delete(shortcode);
    else next.add(shortcode);
    selectedProfileCodes = next;
  }

  function toggleAllProfilePosts() {
    if (!profile) return;
    if (selectedProfileCodes.size === filteredProfilePosts.length) {
      selectedProfileCodes = new Set();
    } else {
      selectedProfileCodes = new Set(filteredProfilePosts.map((p) => p.shortcode));
    }
  }

  async function downloadPostPrimary() {
    if (!post) return;
    if (selectedPostItems.size > 0) {
      const entries = postEntries(post, 'instagram_', selectedPostItems);
      if (entries.length === 1) {
        await saveSingleItem(entries[0].item, entries[0].name);
      } else {
        await zipDownload(entries, `instagram_${post.shortcode}_selected.zip`);
      }
      return;
    }
    const visibleIndices = new Set(visiblePostItems.map((x) => x.index));
    const entries = postEntries(post, 'instagram_', visibleIndices);
    if (entries.length === 1) {
      await saveSingleItem(entries[0].item, entries[0].name);
    } else {
      await zipDownload(entries, `instagram_${post.shortcode}.zip`);
    }
  }

  async function downloadProfileZip(loadMoreFirst = false) {
    if (!profile) return;
    if (loadMoreFirst && profile.nextCursor) {
      await loadBatchPages();
    }
    const targetPosts =
      selectedProfileCodes.size > 0
        ? filteredProfilePosts.filter((p) => selectedProfileCodes.has(p.shortcode))
        : filteredProfilePosts;
    const entries = targetPosts.flatMap((p) => postEntries(p, `${profile.user.username}_`));
    if (!entries.length) {
      showToast('저장할 미디어가 없어요', 'warn');
      return;
    }
    const suffix = selectedProfileCodes.size > 0 ? '_selected' : '';
    await zipDownload(entries, `${profile.user.username}${suffix}.zip`);
  }

  function openLightbox(items, index, prefix, shortcode) {
    lightbox = { items, index, prefix, shortcode };
  }

  function stepLightbox(delta) {
    if (!lightbox) return;
    const len = lightbox.items.length;
    lightbox = { ...lightbox, index: (lightbox.index + delta + len) % len };
  }

  function handleKeydown(e) {
    if (e.key === 'Escape') {
      if (lightbox) lightbox = null;
      else if (modalPost) modalPost = null;
    } else if (lightbox && e.key === 'ArrowRight') {
      stepLightbox(1);
    } else if (lightbox && e.key === 'ArrowLeft') {
      stepLightbox(-1);
    }
  }

  function handleVisibility() {
    tabHidden = document.hidden;
  }

  onMount(() => {
    loadHistory();
    window.addEventListener('keydown', handleKeydown);
    document.addEventListener('visibilitychange', handleVisibility);
  });

  onDestroy(() => {
    clearTimeout(toastTimer);
    activeAbort?.abort();
    zipAbort?.abort();
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', handleKeydown);
      document.removeEventListener('visibilitychange', handleVisibility);
    }
  });

  // Reactive derived counts & filtered views
  $: postImageCount = post ? post.items.filter((it) => it.kind !== 'video').length : 0;
  $: postVideoCount = post ? post.items.filter((it) => it.kind === 'video').length : 0;
  $: visiblePostItems = post
    ? post.items
        .map((item, index) => ({ item, index }))
        .filter(({ item }) => postFilter === 'all' || (postFilter === 'video' ? item.kind === 'video' : item.kind !== 'video'))
    : [];

  $: profileImagePosts = profile ? profile.posts.filter((p) => p.items.some((it) => it.kind !== 'video')).length : 0;
  $: profileVideoPosts = profile ? profile.posts.filter((p) => p.items.some((it) => it.kind === 'video')).length : 0;
  $: filteredProfilePosts = profile
    ? profile.posts.filter((p) => {
        if (profileFilter === 'all') return true;
        if (profileFilter === 'video') return p.items.some((it) => it.kind === 'video');
        return p.items.some((it) => it.kind !== 'video');
      })
    : [];

  $: targetProfileFileCount = (
    selectedProfileCodes.size > 0
      ? filteredProfilePosts.filter((p) => selectedProfileCodes.has(p.shortcode))
      : filteredProfilePosts
  ).reduce((n, p) => n + p.items.length, 0);

  $: progressPct = progress && progress.total > 0 ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : 0;
</script>

<main class="page">
  <div class="ambient ambient-one"></div>
  <div class="ambient ambient-two"></div>

  <section class="shell">
    <header class="topbar">
      <div class="brand">
        <div class="brand-mark"><span>IS</span></div>
        <div class="brand-name">InstaSave</div>
      </div>
      <div class="availability"><i></i> PUBLIC MEDIA</div>
    </header>

    <div class="hero">
      <div class="hero-kicker"><span>01</span> INSTAGRAM MEDIA EXTRACTOR</div>
      <h1>원본 사진·동영상을<br /><em>깔끔하게 저장하세요.</em></h1>
      <p>게시물 링크나 유저 ID를 입력하면 원본 해상도로 미리보고, 원하는 항목만 골라 ZIP으로 저장할 수 있어요.</p>
    </div>

    <div class="tabs" role="tablist" aria-label="추출 모드">
      <button
        type="button"
        role="tab"
        aria-selected={mode === 'post'}
        class:active={mode === 'post'}
        on:click={() => setMode('post')}
      >
        게시물 링크
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={mode === 'user'}
        class:active={mode === 'user'}
        on:click={() => setMode('user')}
      >
        유저 ID 전체
      </button>
    </div>

    <section class="extract-card">
      <div class="card-topline">
        <div>
          <span class="step-dot">1</span>
          <span>{mode === 'post' ? 'Instagram 게시물 / 릴스 링크' : 'Instagram 유저 ID 또는 프로필 링크'}</span>
        </div>
        <button type="button" class="paste" on:click={pasteLink}>
          {copied ? '붙여넣음 ✓' : '클립보드 붙여넣기'}
        </button>
      </div>

      <form on:submit|preventDefault={() => run()}>
        <div class="input-shell">
          <span class="input-icon">{mode === 'post' ? '↗' : '@'}</span>
          <div class="input-wrap">
            <input
              bind:value={input}
              type="text"
              inputmode="url"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              aria-label="Instagram 링크 또는 유저 ID"
              placeholder={mode === 'post'
                ? 'instagram.com/p/... 또는 /reel/... (유저 ID도 자동 인식)'
                : '유저 ID 또는 프로필 링크 (예: natgeo)'}
            />
            {#if input}
              <button type="button" class="clear" aria-label="입력 지우기" on:click={() => (input = '')}>×</button>
            {/if}
          </div>
          <button class="primary" type="submit" disabled={loading || !input.trim()}>
            <span>{loading ? '분석 중…' : mode === 'post' ? '미디어 찾기' : '게시물 불러오기'}</span>
            <b>→</b>
          </button>
        </div>
      </form>

      <div class="helper">
        <span>✦</span> 원본 해상도 · 사진/동영상/캐러셀 · 링크/유저 ID 자동 인식 · 공개 계정만 지원
      </div>

      {#if recent.length}
        <div class="recent-row">
          <span class="recent-label">최근 조회</span>
          <div class="recent-chips">
            {#each recent as item}
              <div class="chip">
                <button type="button" class="chip-main" on:click={() => run(item.value, item.type)}>
                  <span class="chip-type">{item.type === 'post' ? '링크' : '@'}</span>
                  <span>{item.label}</span>
                </button>
                <button
                  type="button"
                  class="chip-del"
                  aria-label={`${item.label} 기록 삭제`}
                  on:click={() => removeHistory(item)}
                >
                  ×
                </button>
              </div>
            {/each}
          </div>
          <button type="button" class="recent-clear" on:click={clearHistory}>기록 비우기</button>
        </div>
      {/if}
    </section>

    {#if loading}
      <div class="progress" role="status" aria-live="polite">
        <div class="progress-main">
          <div class="loader"><span></span><span></span><span></span></div>
          <div class="progress-copy">
            <strong>{loadingLabel}</strong>
            <small>잠시만 기다려 주세요</small>
          </div>
        </div>
        <button type="button" class="cancel-btn" on:click={cancelLoading}>취소</button>
      </div>
    {/if}

    {#if progress}
      <div class="progress progress-zip" role="status" aria-live="polite">
        <div class="progress-main">
          <div class="loader"><span></span><span></span><span></span></div>
          <div class="progress-copy">
            <div class="progress-top">
              <strong>{progress.label} ({progress.done} / {progress.total})</strong>
              <span class="pct">{progressPct}%</span>
            </div>
            <div class="bar-track" role="progressbar" aria-valuenow={progressPct} aria-valuemin="0" aria-valuemax="100">
              <div class="bar-fill" style={`width:${progressPct}%`}></div>
            </div>
            <small>창을 닫지 마세요 · 이미 미리본 이미지는 캐시에서 빠르게 묶어요</small>
          </div>
        </div>
        <button type="button" class="cancel-btn" on:click={cancelZip}>취소</button>
      </div>
    {/if}

    {#if error}
      <div class="error" role="alert">
        <div class="error-icon">!</div>
        <div class="error-copy">
          <strong>{error}</strong>
          {#if errorDetail}<span>{errorDetail}</span>{/if}
        </div>
        <button type="button" on:click={() => run()}>다시 시도 ↗</button>
      </div>
    {/if}

    {#if post}
      <article class="result">
        <div class="result-head">
          <div class="result-meta">
            <span class="live-dot"></span>
            {#if post.owner?.username}
              <button type="button" class="owner-link" on:click={() => openUserFromPost(post.owner.username)}>
                @{post.owner.username}
              </button>
              <span class="sep">·</span>
            {/if}
            <span>
              {#if postImageCount && postVideoCount}
                사진 {postImageCount} · 동영상 {postVideoCount}
              {:else if postVideoCount}
                동영상 {postVideoCount}개
              {:else}
                사진 {postImageCount}개
              {/if}
            </span>
          </div>

          <div class="head-actions">
            <a class="ghost-link" href={post.permalink} target="_blank" rel="noopener noreferrer">원본 ↗</a>
            <button type="button" class="ghost-link" on:click={() => copyText(post.permalink, '게시물 링크를 복사했어요')}>
              링크 복사
            </button>
            <button class="download" disabled={busy || !visiblePostItems.length} on:click={downloadPostPrimary}>
              <span>
                {#if selectedPostItems.size > 0}
                  선택 {selectedPostItems.size}개 {selectedPostItems.size > 1 ? 'ZIP 저장' : '저장'}
                {:else if visiblePostItems.length > 1}
                  전체 {visiblePostItems.length}개 ZIP 저장
                {:else if visiblePostItems[0]?.item.kind === 'video'}
                  동영상 저장
                {:else}
                  사진 저장
                {/if}
              </span>
              <b>↓</b>
            </button>
          </div>
        </div>

        {#if post.caption}
          <div class="caption-box">
            <p class:clamped={!captionExpanded}>{post.caption}</p>
            {#if post.caption.length > 110}
              <button type="button" class="caption-toggle" on:click={() => (captionExpanded = !captionExpanded)}>
                {captionExpanded ? '접기' : '더보기'}
              </button>
            {/if}
          </div>
        {/if}

        {#if post.items.length > 1}
          <div class="toolbar">
            {#if postImageCount && postVideoCount}
              <div class="filter-pills">
                <button type="button" class:active={postFilter === 'all'} on:click={() => (postFilter = 'all')}>
                  전체 ({post.items.length})
                </button>
                <button type="button" class:active={postFilter === 'image'} on:click={() => (postFilter = 'image')}>
                  사진 ({postImageCount})
                </button>
                <button type="button" class:active={postFilter === 'video'} on:click={() => (postFilter = 'video')}>
                  동영상 ({postVideoCount})
                </button>
              </div>
            {:else}
              <span class="toolbar-hint">항목을 체크해 원하는 미디어만 골라 받을 수 있어요</span>
            {/if}

            <button type="button" class="text-btn" on:click={toggleAllPostItems}>
              {selectedPostItems.size === visiblePostItems.length && visiblePostItems.length > 0 ? '선택 해제' : '전체 선택'}
            </button>
          </div>
        {/if}

        <div class="media-grid">
          {#each visiblePostItems as { item, index } (index)}
            {@const checked = selectedPostItems.has(index)}
            <div class="media-card" class:selected={checked}>
              <div class="media-stage">
                {#if post.items.length > 1}
                  <button
                    type="button"
                    class="select-badge"
                    class:checked
                    aria-pressed={checked}
                    aria-label={`${index + 1}번 미디어 선택`}
                    on:click={() => togglePostItem(index)}
                  >
                    {checked ? '✓' : index + 1}
                  </button>
                {/if}

                {#if item.kind === 'video'}
                  <video
                    src={proxied(item.url)}
                    poster={proxied(item.thumb)}
                    controls
                    playsinline
                    preload="none"
                  >
                    <track kind="captions" />
                  </video>
                {:else}
                  <button
                    type="button"
                    class="img-trigger"
                    aria-label="이미지 크게 보기"
                    on:click={() => openLightbox(post.items, index, 'instagram_', post.shortcode)}
                  >
                    <img src={proxied(item.url)} alt={`Instagram media ${index + 1}`} loading="lazy" decoding="async" />
                    <span class="zoom-hint">크게 보기</span>
                  </button>
                {/if}
              </div>

              <div class="media-bar">
                <span>{item.kind === 'video' ? 'VIDEO' : 'IMAGE'} · {resolution(item.width, item.height)}</span>
                <button
                  type="button"
                  class="dl-btn"
                  on:click={() => saveSingleItem(item, fileName('instagram_', post.shortcode, item, index, post.items.length))}
                >
                  저장 ↓
                </button>
              </div>
            </div>
          {/each}
        </div>
      </article>
    {/if}

    {#if profile}
      <article class="result">
        <div class="user-head">
          {#if profile.user.avatar}
            <img class="avatar" src={proxied(profile.user.avatar)} alt={profile.user.username} loading="lazy" decoding="async" />
          {/if}
          <div class="user-info">
            <strong>@{profile.user.username}</strong>
            <small>
              {profile.user.fullName || ''}
              {profile.user.postsCount ? ` · 전체 게시물 ${profile.user.postsCount.toLocaleString()}개` : ''}
              · 불러온 게시물 {profile.posts.length}개
            </small>
          </div>
          <a
            class="ghost-link"
            href={`https://www.instagram.com/${profile.user.username}/`}
            target="_blank"
            rel="noopener noreferrer"
          >
            프로필 ↗
          </a>
        </div>

        {#if profile.limited}
          <p class="notice">
            로그인 없이 공개되는 최근 게시물 {profile.posts.length}개만 표시돼요. 전체 게시물을 받으려면 Vercel 환경변수
            <code>INSTAGRAM_SESSIONID</code>를 설정하세요.
          </p>
        {/if}

        <div class="toolbar">
          <div class="filter-pills">
            <button type="button" class:active={profileFilter === 'all'} on:click={() => (profileFilter = 'all')}>
              전체 ({profile.posts.length})
            </button>
            <button type="button" class:active={profileFilter === 'image'} on:click={() => (profileFilter = 'image')}>
              사진 ({profileImagePosts})
            </button>
            <button type="button" class:active={profileFilter === 'video'} on:click={() => (profileFilter = 'video')}>
              동영상 ({profileVideoPosts})
            </button>
          </div>

          <div class="select-controls">
            <button
              type="button"
              class="text-btn"
              class:active-text={selectMode}
              on:click={() => {
                selectMode = !selectMode;
                if (!selectMode) selectedProfileCodes = new Set();
              }}
            >
              {selectMode ? '선택 완료' : '골라 담기'}
            </button>
            {#if selectMode}
              <button type="button" class="text-btn" on:click={toggleAllProfilePosts}>
                {selectedProfileCodes.size === filteredProfilePosts.length && filteredProfilePosts.length > 0 ? '선택 해제' : '전체 선택'}
              </button>
            {/if}
          </div>
        </div>

        <div class="actions">
          <button
            class="download"
            disabled={busy || loading || !targetProfileFileCount}
            on:click={() => downloadProfileZip(false)}
          >
            <span>
              {#if selectedProfileCodes.size > 0}
                선택 {selectedProfileCodes.size}개 게시물 ({targetProfileFileCount}파일) ZIP
              {:else}
                불러온 {targetProfileFileCount}개 파일 ZIP 저장
              {/if}
            </span>
            <b>↓</b>
          </button>

          {#if profile.nextCursor}
            <button class="secondary" disabled={loading || busy} on:click={loadMore}>더 불러오기</button>
            <button class="secondary" disabled={loading || busy} on:click={() => downloadProfileZip(true)}>
              최대 {MAX_AUTO_PAGES}페이지 일괄 ZIP
            </button>
          {/if}
        </div>

        <div class="post-grid">
          {#each filteredProfilePosts as p (p.shortcode)}
            {@const checked = selectedProfileCodes.has(p.shortcode)}
            <button
              type="button"
              class="post-tile"
              class:selected={checked}
              aria-label={`게시물 ${p.shortcode} ${selectMode ? '선택' : '미리보기'}`}
              on:click={() => (selectMode ? toggleProfilePost(p.shortcode) : (modalPost = p))}
            >
              <img src={proxied(p.thumb)} alt="" loading="lazy" decoding="async" />
              {#if p.items.length > 1 || p.items[0]?.kind === 'video'}
                <span class="tile-badge">{p.items.length > 1 ? `❐ ${p.items.length}` : '▶'}</span>
              {/if}
              {#if selectMode}
                <span class="tile-check" class:checked>{checked ? '✓' : ''}</span>
              {/if}
            </button>
          {/each}
        </div>
      </article>
    {/if}

    <footer class="footer">
      <div class="trust">
        <span>✦</span>
        <p>공개 콘텐츠만 처리하며 비공개 게시물은 지원하지 않습니다. 저작권은 원작자에게 있어요.</p>
      </div>
    </footer>
  </section>
</main>

{#if modalPost}
  <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
  <div class="modal-backdrop" on:click|self={() => (modalPost = null)}>
    <div class="modal-sheet" role="dialog" aria-modal="true" aria-label="게시물 미리보기">
      <div class="modal-head">
        <div>
          <strong>게시물 미리보기</strong>
          <small>{modalPost.items.length}개 미디어 · {modalPost.shortcode}</small>
        </div>
        <div class="modal-head-actions">
          <a class="ghost-link" href={modalPost.permalink} target="_blank" rel="noopener noreferrer">Instagram ↗</a>
          {#if modalPost.items.length > 1}
            <button
              type="button"
              class="download sm"
              disabled={busy}
              on:click={() =>
                zipDownload(
                  postEntries(modalPost, `${profile?.user?.username || 'instagram'}_`),
                  `${profile?.user?.username || 'instagram'}_${modalPost.shortcode}.zip`,
                )}
            >
              ZIP 저장 ↓
            </button>
          {/if}
          <button type="button" class="close-btn" aria-label="닫기" on:click={() => (modalPost = null)}>×</button>
        </div>
      </div>

      <div class="media-grid modal-grid">
        {#each modalPost.items as item, i}
          <div class="media-card">
            {#if item.kind === 'video'}
              <video src={proxied(item.url)} poster={proxied(item.thumb)} controls playsinline preload="none">
                <track kind="captions" />
              </video>
            {:else}
              <button
                type="button"
                class="img-trigger"
                aria-label="이미지 크게 보기"
                on:click={() =>
                  openLightbox(modalPost.items, i, `${profile?.user?.username || 'instagram'}_`, modalPost.shortcode)}
              >
                <img src={proxied(item.url)} alt={`media ${i + 1}`} loading="lazy" decoding="async" />
              </button>
            {/if}
            <div class="media-bar">
              <span>{item.kind === 'video' ? 'VIDEO' : 'IMAGE'} · {resolution(item.width, item.height)}</span>
              <button
                type="button"
                class="dl-btn"
                on:click={() =>
                  saveSingleItem(
                    item,
                    fileName(`${profile?.user?.username || 'instagram'}_`, modalPost.shortcode, item, i, modalPost.items.length),
                  )}
              >
                저장 ↓
              </button>
            </div>
          </div>
        {/each}
      </div>
    </div>
  </div>
{/if}

{#if lightbox}
  {@const current = lightbox.items[lightbox.index]}
  <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
  <div class="lightbox-backdrop" on:click|self={() => (lightbox = null)}>
    <div class="lightbox-inner" role="dialog" aria-modal="true" aria-label="미디어 확대 보기">
      <div class="lightbox-top">
        <span class="lightbox-count">
          {lightbox.index + 1} / {lightbox.items.length} · {resolution(current.width, current.height)}
        </span>
        <div class="lightbox-actions">
          <button
            type="button"
            class="download sm"
            on:click={() =>
              saveSingleItem(
                current,
                fileName(lightbox.prefix, lightbox.shortcode, current, lightbox.index, lightbox.items.length),
              )}
          >
            원본 저장 ↓
          </button>
          <button type="button" class="close-btn" aria-label="닫기" on:click={() => (lightbox = null)}>×</button>
        </div>
      </div>

      <div class="lightbox-stage">
        {#if lightbox.items.length > 1}
          <button type="button" class="nav-btn prev" aria-label="이전 미디어" on:click={() => stepLightbox(-1)}>‹</button>
        {/if}

        {#if current.kind === 'video'}
          <video src={proxied(current.url)} poster={proxied(current.thumb)} controls playsinline preload="none">
            <track kind="captions" />
          </video>
        {:else}
          <img src={proxied(current.url)} alt="Instagram media preview" decoding="async" />
        {/if}

        {#if lightbox.items.length > 1}
          <button type="button" class="nav-btn next" aria-label="다음 미디어" on:click={() => stepLightbox(1)}>›</button>
        {/if}
      </div>
    </div>
  </div>
{/if}

{#if toast}
  <div class="toast" class:success={toast.tone === 'success'} class:warn={toast.tone === 'warn'} role="status" aria-live="polite">
    {toast.message}
  </div>
{/if}

<style>
  .tabs {
    display: flex;
    gap: 8px;
    margin: 0 0 12px;
  }
  .tabs button {
    flex: 1;
    padding: 12px;
    border-radius: 13px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.02);
    color: #b4b4c0;
    font-size: 13px;
    font-weight: 600;
    transition: background 0.15s, border-color 0.15s, color 0.15s;
  }
  .tabs button.active {
    background: rgba(157, 124, 255, 0.16);
    border-color: rgba(157, 124, 255, 0.52);
    color: #fff;
    font-weight: 700;
  }

  .recent-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 12px;
    padding-top: 11px;
    border-top: 1px solid rgba(255, 255, 255, 0.07);
  }
  .recent-label {
    font-size: 11px;
    font-weight: 700;
    color: #7c7c89;
  }
  .recent-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    flex: 1;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.04);
    overflow: hidden;
  }
  .chip-main {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 8px 4px 9px;
    border: 0;
    background: transparent;
    color: #d6d6e0;
    font-size: 11px;
    font-weight: 600;
  }
  .chip-main:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #fff;
  }
  .chip-type {
    color: #a88cff;
    font-size: 10px;
    font-weight: 800;
  }
  .chip-del {
    padding: 4px 7px 4px 4px;
    border: 0;
    background: transparent;
    color: #7e7e8c;
    font-size: 13px;
    line-height: 1;
  }
  .chip-del:hover {
    color: #ff9dbb;
  }
  .recent-clear {
    border: 0;
    background: transparent;
    color: #7c7c8a;
    font-size: 11px;
    font-weight: 600;
    padding: 2px 4px;
  }
  .recent-clear:hover {
    color: #fff;
  }

  .progress-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }
  .pct {
    font-size: 12px;
    font-weight: 800;
    color: #b79eff;
  }
  .bar-track {
    width: 100%;
    height: 6px;
    margin: 7px 0 4px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.1);
    overflow: hidden;
  }
  .bar-fill {
    height: 100%;
    border-radius: 999px;
    background: linear-gradient(90deg, #7b5cff, #c29dff);
    transition: width 0.2s ease;
  }
  .cancel-btn {
    padding: 7px 12px;
    border: 1px solid rgba(255, 255, 255, 0.15);
    border-radius: 9px;
    background: rgba(255, 255, 255, 0.06);
    color: #e4e4ec;
    font-size: 12px;
    font-weight: 700;
    flex-shrink: 0;
  }
  .cancel-btn:hover {
    background: rgba(255, 88, 137, 0.18);
    border-color: rgba(255, 122, 160, 0.35);
    color: #ffd0dd;
  }

  .result-meta {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 7px;
    color: #d6d6e2;
  }
  .owner-link {
    border: 0;
    padding: 0;
    background: transparent;
    color: #b99fff;
    font-weight: 800;
    font-size: 13px;
  }
  .owner-link:hover {
    text-decoration: underline;
  }
  .sep {
    opacity: 0.45;
  }
  .head-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }
  .ghost-link {
    padding: 8px 11px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.04);
    color: #cfd0db;
    font-size: 12px;
    font-weight: 600;
    text-decoration: none;
    white-space: nowrap;
  }
  .ghost-link:hover {
    background: rgba(255, 255, 255, 0.1);
    color: #fff;
  }

  .caption-box {
    margin-top: 12px;
    padding: 11px 13px;
    border-radius: 12px;
    background: rgba(255, 255, 255, 0.035);
    border: 1px solid rgba(255, 255, 255, 0.06);
  }
  .caption-box p {
    margin: 0;
    color: #c2c2ce;
    font-size: 13px;
    line-height: 1.55;
    white-space: pre-line;
    word-break: break-word;
  }
  .caption-box p.clamped {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .caption-toggle {
    margin-top: 6px;
    padding: 0;
    border: 0;
    background: transparent;
    color: #a88cff;
    font-size: 12px;
    font-weight: 700;
  }

  .toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px;
    margin: 14px 0 12px;
  }
  .toolbar-hint {
    font-size: 12px;
    color: #848494;
  }
  .filter-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .filter-pills button {
    padding: 6px 11px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.03);
    color: #aaaab8;
    font-size: 12px;
    font-weight: 600;
  }
  .filter-pills button.active {
    background: rgba(157, 124, 255, 0.18);
    border-color: rgba(157, 124, 255, 0.5);
    color: #fff;
  }
  .select-controls {
    display: flex;
    gap: 8px;
  }
  .text-btn {
    padding: 6px 11px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 9px;
    background: rgba(255, 255, 255, 0.04);
    color: #d0d0dc;
    font-size: 12px;
    font-weight: 700;
  }
  .text-btn.active-text {
    border-color: #9d7cff;
    background: rgba(157, 124, 255, 0.2);
    color: #fff;
  }

  .media-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
    gap: 12px;
    margin-top: 12px;
  }
  .media-card {
    border-radius: 14px;
    overflow: hidden;
    background: rgba(255, 255, 255, 0.045);
    border: 1px solid rgba(255, 255, 255, 0.08);
    transition: border-color 0.15s, box-shadow 0.15s;
  }
  .media-card.selected {
    border-color: #9d7cff;
    box-shadow: 0 0 0 2px rgba(157, 124, 255, 0.28);
  }
  .media-stage {
    position: relative;
    background: #050507;
  }
  .select-badge {
    position: absolute;
    top: 8px;
    left: 8px;
    z-index: 2;
    min-width: 28px;
    height: 28px;
    padding: 0 7px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.35);
    background: rgba(10, 10, 14, 0.72);
    color: #fff;
    font-size: 12px;
    font-weight: 800;
    backdrop-filter: blur(6px);
  }
  .select-badge.checked {
    border-color: #b79eff;
    background: #7b5cff;
  }
  .img-trigger {
    position: relative;
    display: block;
    width: 100%;
    padding: 0;
    border: 0;
    background: #000;
  }
  .zoom-hint {
    position: absolute;
    right: 8px;
    bottom: 8px;
    padding: 4px 8px;
    border-radius: 7px;
    background: rgba(0, 0, 0, 0.65);
    color: #e6e6f0;
    font-size: 11px;
    font-weight: 600;
    opacity: 0;
    transition: opacity 0.15s;
  }
  .img-trigger:hover .zoom-hint {
    opacity: 1;
  }
  .media-card img,
  .media-card video {
    width: 100%;
    display: block;
    max-height: 400px;
    object-fit: contain;
    background: #000;
  }
  .media-bar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    padding: 10px 12px;
    font-size: 12px;
    color: #b8b8c6;
  }
  .dl-btn {
    border: 0;
    padding: 5px 9px;
    border-radius: 8px;
    background: rgba(157, 124, 255, 0.16);
    color: #dcd0ff;
    font-size: 12px;
    font-weight: 700;
  }
  .dl-btn:hover {
    background: rgba(157, 124, 255, 0.3);
    color: #fff;
  }

  .user-head {
    display: flex;
    gap: 12px;
    align-items: center;
    margin-bottom: 12px;
  }
  .user-info {
    flex: 1;
    min-width: 0;
  }
  .user-info strong {
    font-size: 16px;
  }
  .user-info small {
    display: block;
    margin-top: 2px;
    color: #8f8f9e;
    font-size: 12px;
  }
  .avatar {
    width: 52px;
    height: 52px;
    border-radius: 50%;
    object-fit: cover;
    border: 1px solid rgba(255, 255, 255, 0.15);
    flex-shrink: 0;
  }
  .notice {
    font-size: 13px;
    color: #b8b8c6;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 11px;
    padding: 10px 12px;
    margin: 0 0 12px;
    line-height: 1.5;
  }
  .notice code {
    color: #c7b1ff;
    font-size: 12px;
  }

  .post-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(112px, 1fr));
    gap: 7px;
    margin-top: 14px;
  }
  .post-tile {
    position: relative;
    aspect-ratio: 1;
    padding: 0;
    border: 2px solid transparent;
    overflow: hidden;
    border-radius: 10px;
    background: #14141a;
    transition: transform 0.12s, border-color 0.15s;
  }
  .post-tile:hover {
    transform: translateY(-1px);
    border-color: rgba(255, 255, 255, 0.28);
  }
  .post-tile.selected {
    border-color: #9d7cff;
  }
  .post-tile img {
    width: 100%;
    height: 100%;
    display: block;
    object-fit: cover;
  }
  .tile-badge {
    position: absolute;
    top: 6px;
    right: 6px;
    font-size: 11px;
    font-weight: 700;
    background: rgba(0, 0, 0, 0.68);
    padding: 2px 6px;
    border-radius: 6px;
    color: #fff;
  }
  .tile-check {
    position: absolute;
    top: 6px;
    left: 6px;
    width: 22px;
    height: 22px;
    display: grid;
    place-items: center;
    border-radius: 50%;
    border: 2px solid rgba(255, 255, 255, 0.8);
    background: rgba(0, 0, 0, 0.55);
    color: #fff;
    font-size: 12px;
    font-weight: 800;
  }
  .tile-check.checked {
    border-color: #b79eff;
    background: #7b5cff;
  }

  .modal-backdrop,
  .lightbox-backdrop {
    position: fixed;
    inset: 0;
    z-index: 40;
    background: rgba(4, 4, 8, 0.82);
    backdrop-filter: blur(8px);
    display: grid;
    place-items: center;
    padding: 18px;
  }
  .lightbox-backdrop {
    z-index: 50;
  }
  .modal-sheet {
    width: min(100%, 760px);
    max-height: 88svh;
    overflow-y: auto;
    padding: 16px;
    border-radius: 20px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: #101016;
    box-shadow: 0 30px 90px rgba(0, 0, 0, 0.6);
  }
  .modal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px;
    padding-bottom: 12px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }
  .modal-head small {
    display: block;
    color: #8c8c9c;
    font-size: 12px;
    margin-top: 2px;
  }
  .modal-head-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .download.sm {
    min-width: auto;
    padding: 7px 12px;
    font-size: 12px;
  }
  .close-btn {
    width: 34px;
    height: 34px;
    display: grid;
    place-items: center;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.06);
    color: #fff;
    font-size: 20px;
    line-height: 1;
  }
  .close-btn:hover {
    background: rgba(255, 255, 255, 0.14);
  }

  .lightbox-inner {
    width: min(100%, 960px);
    max-height: 92svh;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .lightbox-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .lightbox-count {
    font-size: 13px;
    font-weight: 700;
    color: #d6d6e2;
  }
  .lightbox-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .lightbox-stage {
    position: relative;
    display: grid;
    place-items: center;
    min-height: 260px;
  }
  .lightbox-stage img,
  .lightbox-stage video {
    max-width: 100%;
    max-height: 78svh;
    border-radius: 14px;
    background: #000;
    object-fit: contain;
  }
  .nav-btn {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    width: 42px;
    height: 42px;
    border-radius: 50%;
    border: 1px solid rgba(255, 255, 255, 0.2);
    background: rgba(10, 10, 14, 0.75);
    color: #fff;
    font-size: 26px;
    line-height: 1;
    display: grid;
    place-items: center;
  }
  .nav-btn.prev {
    left: 10px;
  }
  .nav-btn.next {
    right: 10px;
  }

  .toast {
    position: fixed;
    left: 50%;
    bottom: 22px;
    transform: translateX(-50%);
    z-index: 60;
    padding: 11px 16px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(20, 20, 28, 0.94);
    color: #f4f4f8;
    font-size: 13px;
    font-weight: 600;
    box-shadow: 0 14px 40px rgba(0, 0, 0, 0.45);
    backdrop-filter: blur(12px);
    max-width: calc(100vw - 28px);
    text-align: center;
  }
  .toast.success {
    border-color: rgba(114, 230, 161, 0.4);
    color: #c8f9dc;
  }
  .toast.warn {
    border-color: rgba(255, 196, 107, 0.42);
    color: #ffe3b8;
  }
</style>
