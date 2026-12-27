import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer as createViteServer } from 'vite';
import { createApiRouter } from './server/routes.ts';
import { closeDatabase } from './server/db.ts';
import { WfiTracker } from './server/tracker.ts';

async function bootstrap(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));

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
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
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
  server.listen(port, '0.0.0.0', () => {
    console.log(`[WFI] Server listening on http://localhost:${port}`);
    // Pre-initialize default verified mainnet token (CAKE on BSC + CAKEUSDT) in background so first load is immediately real live data
    void tracker
      .selectToken({
        chainId: 56,
        contractAddress: '0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82',
        binanceSymbol: 'CAKEUSDT',
      })
      .catch((err) => {
        console.error('[WFI] Initial real token load error:', err instanceof Error ? err.message : String(err));
      });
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
