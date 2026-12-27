import type { NextFunction, Request, RequestHandler, Response } from 'express';

export interface SecurityConfig {
  /** Boşsa token koruması kapalı (yalnız yerel geliştirme). */
  apiToken: string;
  rateLimitPerMinute: number;
}

export function readSecurityConfigFromEnv(): SecurityConfig {
  const raw = (process.env.WFI_RATE_LIMIT_PER_MIN ?? '').trim();
  const parsed = raw === '' ? NaN : Number(raw);
  return {
    apiToken: (process.env.WFI_API_TOKEN ?? '').trim(),
    rateLimitPerMinute: Number.isFinite(parsed) && parsed >= 10 ? Math.floor(parsed) : 60,
  };
}

/**
 * A11 — /api uçları için (1) IP başına sabit-pencere rate limit ve (2) yazma
 * (POST/PUT/DELETE) istekleri için WFI_API_TOKEN taşıyıcı-token doğrulaması.
 * Gerçek express uygulaması ve HTTP testleri aynı middleware'i kullanır.
 */
export function createSecurityMiddleware(config: SecurityConfig): RequestHandler {
  const rateBuckets = new Map<string, { windowStart: number; count: number }>();
  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const windowMs = 60_000;
    const ip = String(req.socket.remoteAddress ?? 'unknown');
    let bucket = rateBuckets.get(ip);
    if (!bucket || now - bucket.windowStart >= windowMs) {
      bucket = { windowStart: now, count: 0 };
      rateBuckets.set(ip, bucket);
    }
    bucket.count += 1;
    if (bucket.count > config.rateLimitPerMinute) {
      res.status(429).json({ error: `Rate limit aşıldı (dakikada ${config.rateLimitPerMinute} istek).` });
      return;
    }
    if (config.apiToken && (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE')) {
      const header = String(req.headers.authorization ?? '');
      const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
      const custom = String(req.headers['x-api-token'] ?? '').trim();
      if (bearer !== config.apiToken && custom !== config.apiToken) {
        res.status(401).json({ error: 'Yetkisiz: WFI_API_TOKEN gerekiyor (Authorization: Bearer veya x-api-token).' });
        return;
      }
    }
    next();
  };
}
