import { guardApi } from './_lib/guard.js';
import { getPost, getProfile, hasSession, parseInput } from './_lib/instagram.js';

export default async function handler(req, res) {
  if (!guardApi(req, res, { limit: 40, bucket: 'profile', json: true })) return;

  const parsed = parseInput(req.query.user);
  if (parsed?.type !== 'user') {
    return res.status(400).json({ error: '유저 ID(또는 프로필 링크)를 입력해 주세요.' });
  }
  try {
    const data = await getProfile(parsed.username, req.query.cursor || '');
    // The profile embed omits video URLs and carousel videos: resolve those posts one by one.
    await Promise.all(
      data.posts.map(async (p) => {
        if (!p.needsResolve) return;
        try {
          const full = await getPost(p.shortcode);
          p.items = full.items;
          p.thumb = p.thumb || full.thumb;
        } catch {}
        delete p.needsResolve;
      }),
    );
    data.posts = data.posts.filter((p) => p.items.length);
    // Cache public logged-out profiles at the Edge; keep session-backed responses private to the browser.
    if (data.limited || !hasSession()) {
      res.setHeader('Cache-Control', 'public, max-age=120, s-maxage=300, stale-while-revalidate=600');
    } else {
      res.setHeader('Cache-Control', 'private, max-age=120');
    }
    res.status(200).json(data);
  } catch (e) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(e.status || 502).json({
      error: '프로필을 불러오지 못했어요. 존재하지 않거나 비공개 계정일 수 있어요.',
      detail: e.message,
    });
  }
}
