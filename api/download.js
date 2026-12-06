import { Readable } from 'node:stream';
import { guardApi } from './_lib/guard.js';
import { UA, isAllowedCdn } from './_lib/instagram.js';

// Streams an Instagram CDN file through our domain so the browser can save it
// (CDN URLs are hotlink-protected and not CORS-friendly).
export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  if (!guardApi(req, res, { limit: 180, bucket: 'download', json: false })) return;

  const url = String(req.query.url || '');
  if (!isAllowedCdn(url)) return res.status(400).send('invalid url');
  const isInline = Boolean(req.query.inline);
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
    if (!isInline) {
      res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
      res.setHeader('Cache-Control', 'private, max-age=3600');
    } else if (up.status === 200) {
      // Inline previews/images can be cached at both the Edge and browser to cut repeat origin hits.
      res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400');
    } else {
      res.setHeader('Cache-Control', 'private, max-age=3600');
    }
    if (req.method === 'HEAD') return res.end();
    Readable.fromWeb(up.body).pipe(res);
  } catch {
    if (!res.headersSent) res.status(502).send('download failed');
  }
}
