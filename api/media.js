import { guardApi } from './_lib/guard.js';
import { getPost, parseInput } from './_lib/instagram.js';

export default async function handler(req, res) {
  if (!guardApi(req, res, { limit: 60, bucket: 'media', json: true })) return;

  const parsed = parseInput(req.query.url);
  if (parsed?.type !== 'post') {
    return res.status(400).json({ error: 'Instagram 게시물 링크가 아니에요.' });
  }
  try {
    const post = await getPost(parsed.shortcode);
    // Cache public post metadata at the Vercel Edge + browser to avoid repeated origin hits.
    res.setHeader('Cache-Control', 'public, max-age=120, s-maxage=300, stale-while-revalidate=600');
    res.status(200).json(post);
  } catch (e) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(e.status || 502).json({ error: e.message, detail: e.detail });
  }
}
