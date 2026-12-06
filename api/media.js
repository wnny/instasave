import { getPost, parseInput } from './_lib/instagram.js';

export default async function handler(req, res) {
  const parsed = parseInput(req.query.url);
  if (parsed?.type !== 'post') return res.status(400).json({ error: 'Instagram 게시물 링크가 아니에요.' });
  try {
    const post = await getPost(parsed.shortcode);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(post);
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message, detail: e.detail });
  }
}
