// Shared Instagram helpers for the Vercel serverless functions.
// Strategy (no login required): the public /embed/ pages ship the full media JSON
// (video_url, display_url, sidecar children) in "contextJSON". An optional
// INSTAGRAM_SESSIONID env var unlocks full-profile pagination.

export const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const APP_ID = '936619743392459';

export const CDN_RE = /(^|\.)(cdninstagram\.com|fbcdn\.net)$/i;

export function isAllowedCdn(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && CDN_RE.test(u.hostname);
  } catch {
    return false;
  }
}

export function parseInput(value) {
  const text = String(value || '').trim();
  const m = text.match(/instagram\.com\/(?:[^/?#]+\/)?(p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i);
  if (m) return { type: 'post', shortcode: m[2] };
  const u = text.match(/instagram\.com\/([A-Za-z0-9._]+)\/?(?:[?#].*)?$/i);
  if (u && !['p', 'reel', 'reels', 'tv', 'explore', 'stories', 'accounts'].includes(u[1].toLowerCase()))
    return { type: 'user', username: u[1].toLowerCase() };
  const name = text.replace(/^@/, '');
  if (/^[A-Za-z0-9._]{1,30}$/.test(name)) return { type: 'user', username: name.toLowerCase() };
  return null;
}

const sessionHeaders = () => {
  const sid = process.env.INSTAGRAM_SESSIONID;
  return sid ? { cookie: `sessionid=${sid}` } : {};
};

async function getHtml(url) {
  const r = await fetch(url, {
    // NOTE: a full browser UA makes Instagram return a JS-rendered shell without
    // the embedded media JSON; a bare UA gets the server-rendered embed.
    headers: { 'user-agent': 'Mozilla/5.0', 'accept-language': 'en-US,en;q=0.9', ...sessionHeaders() },
    redirect: 'follow',
  });
  if (!r.ok) throw new Error(`Instagram ${r.status}`);
  return r.text();
}

function contextJson(html) {
  // contextJSON is a JSON string embedded in JSON, sometimes escaped once more
  // (profile embed vs. post embed), so unescape until we reach an object.
  const m = html.match(/"contextJSON":"((?:[^"\\]|\\.)*)"/);
  if (!m) return null;
  let v = m[1];
  try {
    for (let i = 0; i < 4 && typeof v === 'string'; i++) {
      try {
        v = JSON.parse(v);
      } catch {
        v = JSON.parse(`"${v}"`);
      }
    }
    return typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

function findKey(o, key, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 8) return null;
  if (o[key]) return o[key];
  for (const v of Object.values(o)) {
    const f = findKey(v, key, depth + 1);
    if (f) return f;
  }
  return null;
}

// ---- normalisation ------------------------------------------------------
function bestImage(node) {
  const cands = [];
  if (node.display_url)
    cands.push({ url: node.display_url, width: node.dimensions?.width || 0, height: node.dimensions?.height || 0 });
  for (const r of node.display_resources || []) cands.push({ url: r.src, width: r.config_width, height: r.config_height });
  cands.sort((a, b) => (b.width || 0) - (a.width || 0));
  // display_url is the un-resized original; prefer it unless a bigger resource exists.
  return cands[0];
}

function fromGraphNode(node) {
  const img = bestImage(node) || {};
  const thumb = node.display_resources?.[0]?.src || node.display_url || img.url;
  if (node.is_video || node.video_url) {
    return node.video_url
      ? [{ kind: 'video', url: node.video_url, thumb, width: node.dimensions?.width || 0, height: node.dimensions?.height || 0 }]
      : [];
  }
  return img.url ? [{ kind: 'image', url: img.url, thumb, width: img.width, height: img.height }] : [];
}

export function mediaFromGraph(node) {
  const kids = node.edge_sidecar_to_children?.edges;
  return kids?.length ? kids.flatMap((e) => fromGraphNode(e.node)) : fromGraphNode(node);
}

function fromApiItem(it) {
  const cover = it.image_versions2?.candidates?.[0];
  const thumb = it.image_versions2?.candidates?.slice(-1)[0]?.url || cover?.url;
  const v = it.video_versions?.[0];
  if (v) return [{ kind: 'video', url: v.url, thumb, width: v.width, height: v.height }];
  return cover ? [{ kind: 'image', url: cover.url, thumb, width: cover.width, height: cover.height }] : [];
}

export function mediaFromApi(it) {
  return it.carousel_media?.length ? it.carousel_media.flatMap(fromApiItem) : fromApiItem(it);
}

const summary = (shortcode, items, extra = {}) => ({
  shortcode,
  permalink: `https://www.instagram.com/p/${shortcode}/`,
  thumb: items[0]?.thumb,
  items,
  ...extra,
});

const extractCaption = (node) => {
  const raw =
    node?.edge_media_to_caption?.edges?.[0]?.node?.text ||
    node?.caption?.text ||
    '';
  const trimmed = String(raw).trim();
  return trimmed.length > 360 ? `${trimmed.slice(0, 360)}…` : trimmed;
};

const extractOwner = (node) => {
  const o = node?.owner || node?.user;
  if (!o?.username) return null;
  return { username: o.username, fullName: o.full_name || '' };
};

// ---- single post --------------------------------------------------------
async function postViaEmbed(shortcode) {
  const html = await getHtml(`https://www.instagram.com/p/${shortcode}/embed/captioned/`);
  const ctx = contextJson(html);
  const node = findKey(ctx, 'shortcode_media');
  if (node) {
    return {
      items: mediaFromGraph(node),
      owner: extractOwner(node),
      caption: extractCaption(node),
    };
  }
  // Newer embed layout: plain <video src> / <img class="EmbeddedMediaImage">
  const items = [];
  const vid = html.match(/"video_url":"([^"]+)"/);
  if (vid) items.push({ kind: 'video', url: JSON.parse(`"${vid[1]}"`), thumb: '', width: 0, height: 0 });
  return { items, owner: null, caption: '' };
}

async function postViaGraphql(shortcode) {
  const body = new URLSearchParams({
    variables: JSON.stringify({ shortcode, fetch_tagged_user_count: null, hoisted_comment_id: null, hoisted_reply_id: null }),
    doc_id: '8845758582119845',
  });
  const r = await fetch('https://www.instagram.com/graphql/query', {
    method: 'POST',
    headers: { 'user-agent': UA, 'x-ig-app-id': APP_ID, 'content-type': 'application/x-www-form-urlencoded', ...sessionHeaders() },
    body,
  });
  if (!r.ok) throw new Error(`graphql ${r.status}`);
  const j = await r.json();
  const node = j?.data?.xdt_shortcode_media;
  if (!node) throw new Error('graphql empty');
  return {
    items: mediaFromGraph(node),
    owner: extractOwner(node),
    caption: extractCaption(node),
  };
}

export async function getPost(shortcode) {
  const errors = [];
  for (const fn of [postViaEmbed, postViaGraphql]) {
    try {
      const res = await fn(shortcode);
      if (res.items.length) {
        const extra = {};
        if (res.owner) extra.owner = res.owner;
        if (res.caption) extra.caption = res.caption;
        return summary(shortcode, res.items, extra);
      }
    } catch (e) {
      errors.push(e.message);
    }
  }
  const err = new Error('게시물에서 미디어를 찾지 못했어요. 비공개 계정이거나 삭제된 게시물일 수 있어요.');
  err.detail = errors.join(' | ');
  err.status = 404;
  throw err;
}

// ---- user ---------------------------------------------------------------
export const hasSession = () => Boolean(process.env.INSTAGRAM_SESSIONID);

// Logged-out fallback: the profile embed exposes the latest few posts.
async function profileViaEmbed(username) {
  const html = await getHtml(`https://www.instagram.com/${username}/embed/`);
  const ctx = contextJson(html)?.context;
  if (!ctx?.username) throw new Error('profile not found');
  const posts = [];
  for (const g of ctx.graphql_media || []) {
    const node = g.shortcode_media;
    if (!node) continue;
    const items = mediaFromGraph(node);
    posts.push(summary(node.shortcode, items, { isVideo: !!node.is_video, needsResolve: node.__typename !== 'GraphImage' }));
  }
  return {
    user: { username: ctx.username, fullName: ctx.full_name, avatar: ctx.profile_pic_url, postsCount: ctx.posts_count },
    posts,
    nextCursor: null,
    limited: true,
  };
}

async function profileViaSession(username, cursor) {
  const h = { 'user-agent': UA, 'x-ig-app-id': APP_ID, ...sessionHeaders() };
  const q = new URLSearchParams({ count: '33' });
  if (cursor) q.set('max_id', cursor);
  const r = await fetch(`https://www.instagram.com/api/v1/feed/user/${username}/username/?${q}`, { headers: h });
  if (!r.ok) throw new Error(`feed ${r.status}`);
  const j = await r.json();
  const posts = (j.items || []).map((it) => summary(it.code, mediaFromApi(it)));
  const u = j.user || j.items?.[0]?.user || {};
  return {
    user: { username: u.username || username, fullName: u.full_name, avatar: u.profile_pic_url },
    posts,
    nextCursor: j.more_available ? j.next_max_id : null,
    limited: false,
  };
}

export async function getProfile(username, cursor) {
  if (hasSession()) {
    try {
      return await profileViaSession(username, cursor);
    } catch (e) {
      if (cursor) throw e;
    }
  }
  if (cursor) throw new Error('커서 이동에는 INSTAGRAM_SESSIONID 환경변수가 필요해요.');
  return profileViaEmbed(username);
}
