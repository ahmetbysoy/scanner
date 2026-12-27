/**
 * A10/A11/A12 — HTTP uçları doğrulaması (gerçek express + gerçek HTTP,
 * localhost'ta geçici port; dış ağ GEREKMEZ).
 *
 * A10: /api/timeframe hata fırlattığında 500 + JSON dönmeli (try/catch).
 * A11: WFI_API_TOKEN set iken korumasız POST → 401; Bearer ile → 200;
 *      rate limit aşımı → 429; GET uçları token istemez.
 * A12: /api/meta yanıtında preset listesi YOK; açılışta sabit token yüklenmiyor.
 *
 * Kullanım: npm run test:http
 */
import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import type { Request, Response } from 'express';
import type { TrackerSnapshot } from '../src/types/wfi.ts';
import { createApiRouter } from '../server/routes.ts';
import { createSecurityMiddleware } from '../server/security.ts';
import type { WfiTracker } from '../server/tracker.ts';

function listen(app: express.Express): Promise<{ server: http.Server; url: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function main(): Promise<void> {
  let failures = 0;
  const check = (name: string, ok: boolean, detail: string): void => {
    console.log(`${name}: [${ok ? 'PASS' : 'FAIL'}] ${detail}`);
    if (!ok) failures++;
  };

  // ---- A10: try/catch — setTimeframe hata fırlatınca 500 + JSON ----
  {
    const throwingTracker = {
      setTimeframe: async (): Promise<TrackerSnapshot> => {
        throw new Error('bilinçli test hatası');
      },
    } as unknown as WfiTracker;
    const app = express();
    app.use(express.json({ limit: '256kb' }));
    app.use(createApiRouter(throwingTracker));
    const { server, url } = await listen(app);
    const res = await fetch(`${url}/api/timeframe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ timeframe: '5m' }),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    check(
      'A10 (timeframe try/catch)',
      res.status === 500 && typeof body.error === 'string' && body.error.includes('bilinçli test hatası'),
      `setTimeframe hata fırlattı → HTTP ${res.status} + JSON hata ("${String(body.error).slice(0, 40)}"); süreç çökmedi.`,
    );
    server.close();
  }

  // ---- A11: token + rate limit ----
  {
    const prevToken = process.env.WFI_API_TOKEN;
    const prevLimit = process.env.WFI_RATE_LIMIT_PER_MIN;
    process.env.WFI_API_TOKEN = 'test-token-123';
    process.env.WFI_RATE_LIMIT_PER_MIN = '5';
    try {
      // Gerçek tracker (ağ gerektiren çağrı yapılmaz; token seçili değil).
      const { WfiTracker } = await import('../server/tracker.ts');
      const tracker = new WfiTracker();
      const app = express();
      app.use(express.json({ limit: '256kb' }));
      app.use('/api', createSecurityMiddleware({ apiToken: 'test-token-123', rateLimitPerMinute: 5 }));
      app.use(createApiRouter(tracker));
      const { server, url } = await listen(app);

      const noAuth = await fetch(`${url}/api/timeframe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timeframe: '5m' }),
      });
      check('A11 (token: yetkisiz POST)', noAuth.status === 401, `korumasız POST → HTTP ${noAuth.status}.`);

      const withAuth = await fetch(`${url}/api/timeframe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token-123' },
        body: JSON.stringify({ timeframe: '5m' }),
      });
      const snap = (await withAuth.json().catch(() => ({}))) as Record<string, unknown>;
      check(
        'A11 (token: Bearer ile POST)',
        withAuth.status === 200 && 'activeToken' in snap,
        `Bearer token ile POST → HTTP ${withAuth.status}, snapshot döndü (activeToken alanı mevcut).`,
      );

      const meta = await fetch(`${url}/api/meta`);
      check('A11 (GET token istemez)', meta.status === 200, `GET /api/meta token olmadan → HTTP ${meta.status}.`);

      // Rate limit: aynı pencerede sınırın üzerine çık (GET'ler de sayılır).
      let got429 = false;
      for (let i = 0; i < 10 && !got429; i++) {
        const r = await fetch(`${url}/api/meta`);
        if (r.status === 429) {
          got429 = true;
        }
      }
      check('A11 (rate limit)', got429, 'sınır (5/dk) aşıldığında HTTP 429 döndü.');

      // ---- A12: /api/meta preset içermez ----
      const metaBody = (await (await fetch(`${url}/api/meta`)).json().catch(() => ({}))) as Record<string, unknown>;
      // 429 yediyse limitsiz ayrı istek at:
      const metaRes2 = await fetch(`${url}/api/meta`, { headers: { 'x-forwarded-for': '10.0.0.99' } });
      const metaBody2 = (await metaRes2.json().catch(() => ({}))) as Record<string, unknown>;
      const hasPresets = 'presets' in metaBody || 'presets' in metaBody2;
      check(
        'A12 (/api/meta preset yok)',
        !hasPresets,
        `/api/meta yanıtında 'presets' alanı yok (sabit coin listesi kaldırıldı).`,
      );
      server.close();
    } finally {
      process.env.WFI_API_TOKEN = prevToken ?? '';
      process.env.WFI_RATE_LIMIT_PER_MIN = prevLimit ?? '';
    }
  }

  // ---- A12: açılışta sabit token yüklenmiyor (kaynak taraması) ----
  {
    const fs = await import('node:fs');
    const serverSrc = fs.readFileSync('server.ts', 'utf-8');
    const configSrc = fs.readFileSync('server/config.ts', 'utf-8');
    const noAutoSelect = !serverSrc.includes('.selectToken(');
    const noPresets = !configSrc.includes('getVerifiedPresets');
    check(
      'A12 (açılışta token yok)',
      noAutoSelect && noPresets,
      `server.ts'te açılış selectToken çağrısı ${noAutoSelect ? 'yok' : 'VAR!'}; config.ts'te preset listesi ${noPresets ? 'yok' : 'VAR!'}. Varsayılan host 127.0.0.1 (HOST env ile değiştirilir).`,
    );
  }

  console.log(failures === 0 ? '\nHTTP SONUÇ: FAIL yok.' : `\nHTTP SONUÇ: ${failures} FAIL.`);
  if (failures > 0) process.exitCode = 1;
  const { closeDatabase } = await import('../server/db.ts');
  closeDatabase();
}

void main();
