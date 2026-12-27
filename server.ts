import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer as createViteServer } from 'vite';
import { createApiRouter } from './server/routes.ts';
import { closeDatabase } from './server/db.ts';
import { WfiTracker } from './server/tracker.ts';
import { createSecurityMiddleware, readSecurityConfigFromEnv } from './server/security.ts';

async function bootstrap(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));

  // A11 — POST uçları için token koruması + IP başına rate limit
  // (WFI_API_TOKEN / WFI_RATE_LIMIT_PER_MIN env'leri ile ayarlanır).
  app.use('/api', createSecurityMiddleware(readSecurityConfigFromEnv()));

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });
  const tracker = new WfiTracker();

  const clients = new Set<WebSocket>();
  wss.on('connection', (socket) => {
    clients.add(socket);
    socket.send(JSON.stringify({ event: 'snapshot', payload: tracker.getSnapshot() }));
    socket.on('close', () => clients.delete(socket));
    socket.on('error', () => clients.delete(socket));
  });

  tracker.setBroadcaster((event, payload) => {
    const serialized = JSON.stringify({ event, payload });
    for (const client of clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  });

  app.use(createApiRouter(tracker));

  const isProd = process.env.NODE_ENV === 'production';
  // A11 — varsayılan 127.0.0.1 (yalnız yerel); dış erişim için HOST env ile
  // 0.0.0.0 açıkça istenir.
  const host = (process.env.HOST ?? '127.0.0.1').trim();
  if (!isProd) {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        // HOST=0.0.0.0 ile dışa açıldığında (örn. proxy/preview arkası) vite'ın
        // host kontrolü gevşetilir; yerel 127.0.0.1 kullanımında koruma aktif kalır.
        allowedHosts: host === '0.0.0.0' ? true : undefined,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT ?? 3000);
  // A12 — açılışta sabit token YÜKLENMEZ; adresi kullanıcı girer (TokenSelectorModal).
  server.listen(port, host, () => {
    console.log(`[WFI] Server listening on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  });

  const shutdown = (): void => {
    closeDatabase();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

void bootstrap();
