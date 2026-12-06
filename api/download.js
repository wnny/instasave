import { Readable } from 'node:stream';
import { UA, isAllowedCdn } from './_lib/instagram.js';

// Streams an Instagram CDN file through our domain so the browser can save it
// (CDN URLs are hotlink-protected and not CORS-friendly).
export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  const url = String(req.query.url || '');
  if (!isAllowedCdn(url)) return res.status(400).send('invalid url');
  const name = String(req.query.name || 'instagram').replace(/[^\w.-]+/g, '_').slice(0, 120);
  const headers = { 'user-agent': UA, referer: 'https://www.instagram.com/' };
  if (req.headers.range) headers.range = req.headers.range;
  try {
    const up = await fetch(url, { headers, redirect: 'follow' });
    if (!up.ok && up.status !== 206) return res.status(502).send(`upstream ${up.status}`);
    res.status(up.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const v = up.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    if (!req.query.inline) res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('Cache-Control', 'private, max-age=300');
    Readable.fromWeb(up.body).pipe(res);
  } catch (e) {
    if (!res.headersSent) res.status(502).send('download failed');
  }
}
