// Lightweight API guard: blocks bots/crawlers, cross-site hotlinking,
// disallowed HTTP methods, and excessive burst traffic on warm serverless instances.

const BOT_UA_RE =
  /(bot|crawler|spider|scrapy|headless|slurp|ahrefs|semrush|mj12|bytespider|gptbot|claudebot|ccbot|petalbot|blexbot|dataforseo|amazonbot|perplexitybot|meta-externalagent|python-requests|python-urllib|go-http-client|libwww-perl|curl\/|wget\/|httpclient|java\/)/i;

const WINDOW_MS = 60_000;
const MAX_BUCKETS = 2000;
const buckets = new Map();

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.length) return xff.split(',')[0].trim();
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.length) return realIp.trim();
  return req.socket?.remoteAddress || 'unknown';
}

function isSameOriginOrAllowed(req) {
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite === 'cross-site') return false;

  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').toLowerCase();
  if (!host) return true;

  for (const h of [req.headers.origin, req.headers.referer]) {
    if (!h) continue;
    try {
      const u = new URL(String(h));
      const hHost = u.host.toLowerCase();
      if (hHost !== host && !hHost.startsWith('localhost:') && !hHost.startsWith('127.0.0.1:')) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function checkRateLimit(key, limit) {
  const now = Date.now();
  if (buckets.size > MAX_BUCKETS) {
    for (const [k, v] of buckets) {
      if (now >= v.resetAt) buckets.delete(k);
    }
  }
  let entry = buckets.get(key);
  if (!entry || now >= entry.resetAt) {
    entry = { count: 1, resetAt: now + WINDOW_MS };
    buckets.set(key, entry);
    return { allowed: true, remaining: limit - 1, resetAt: entry.resetAt };
  }
  entry.count += 1;
  return { allowed: entry.count <= limit, remaining: Math.max(0, limit - entry.count), resetAt: entry.resetAt };
}

/**
 * Guards an API route against bots, cross-site hotlinking, bad methods, and burst abuse.
 * Returns true if the request is allowed to proceed; otherwise writes the error response and returns false.
 */
export function guardApi(req, res, { limit = 60, bucket = 'api', json = true } = {}) {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    if (json) res.status(405).json({ error: '허용되지 않는 요청 방식이에요.' });
    else res.status(405).send('Method Not Allowed');
    return false;
  }

  const ua = String(req.headers['user-agent'] || '');
  if (!ua || BOT_UA_RE.test(ua)) {
    res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=3600');
    if (json) res.status(403).json({ error: '자동화된 요청은 차단되어 있어요.' });
    else res.status(403).send('Forbidden');
    return false;
  }

  if (!isSameOriginOrAllowed(req)) {
    if (json) res.status(403).json({ error: '허용되지 않은 출처의 요청이에요.' });
    else res.status(403).send('Forbidden');
    return false;
  }

  const ip = getClientIp(req);
  const rl = checkRateLimit(`${bucket}:${ip}`, limit);
  res.setHeader('X-RateLimit-Limit', String(limit));
  res.setHeader('X-RateLimit-Remaining', String(rl.remaining));
  if (!rl.allowed) {
    const retryAfter = Math.max(1, Math.ceil((rl.resetAt - Date.now()) / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    if (json) res.status(429).json({ error: `요청이 너무 많아요. ${retryAfter}초 후 다시 시도해 주세요.` });
    else res.status(429).send('Too Many Requests');
    return false;
  }

  return true;
}
