/**
 * Lightweight in-memory sliding window rate limiter per client IP.
 * Zero external dependencies.
 */

const WINDOW_MS = 60 * 1000; // 1 minute
const MAX_REQUESTS = 180; // 180 requests per minute per IP for normal API
const MAX_MAP_REQUESTS = 1200; // 1200 requests per minute per IP for map vector tiles and fonts

const ipMap = new Map();
const mapIpMap = new Map();

// Periodically clean up expired entries
setInterval(() => {
  const now = Date.now();
  for (const [ip, data] of ipMap.entries()) {
    if (now > data.resetTime) ipMap.delete(ip);
  }
  for (const [ip, data] of mapIpMap.entries()) {
    if (now > data.resetTime) mapIpMap.delete(ip);
  }
}, 30000);

export function rateLimiter(req, res, next) {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const isLocal = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip.includes('127.0.0.1');
  const maxRequests = isLocal ? 1200 : MAX_REQUESTS;

  let entry = ipMap.get(ip);
  if (!entry || now > entry.resetTime) {
    entry = { count: 1, resetTime: now + WINDOW_MS };
    ipMap.set(ip, entry);
    res.setHeader('X-RateLimit-Limit', maxRequests);
    res.setHeader('X-RateLimit-Remaining', maxRequests - 1);
    return next();
  }

  entry.count++;
  const remaining = Math.max(0, maxRequests - entry.count);
  res.setHeader('X-RateLimit-Limit', maxRequests);
  res.setHeader('X-RateLimit-Remaining', remaining);

  if (entry.count > maxRequests) {
    res.status(429).json({
      error: 'Too Many Requests',
      message: 'Rate limit exceeded. Please wait a moment.',
      retryAfterSec: Math.ceil((entry.resetTime - now) / 1000)
    });
    return;
  }

  next();
}

export function mapRateLimiter(req, res, next) {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  const now = Date.now();

  let entry = mapIpMap.get(ip);
  if (!entry || now > entry.resetTime) {
    entry = { count: 1, resetTime: now + WINDOW_MS };
    mapIpMap.set(ip, entry);
    res.setHeader('X-RateLimit-Limit', MAX_MAP_REQUESTS);
    res.setHeader('X-RateLimit-Remaining', MAX_MAP_REQUESTS - 1);
    return next();
  }

  entry.count++;
  const remaining = Math.max(0, MAX_MAP_REQUESTS - entry.count);
  res.setHeader('X-RateLimit-Limit', MAX_MAP_REQUESTS);
  res.setHeader('X-RateLimit-Remaining', remaining);

  if (entry.count > MAX_MAP_REQUESTS) {
    res.status(429).json({
      error: 'Too Many Map Requests',
      message: 'Map tile rate limit exceeded. Please wait a moment.',
      retryAfterSec: Math.ceil((entry.resetTime - now) / 1000)
    });
    return;
  }

  next();
}
