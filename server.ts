import 'dotenv/config';
import { getRequestListener, serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { createServer as createViteServer } from 'vite';
import fs from 'fs';
import path from 'path';
import http from 'http';
import { appConfigFromEnv, createApp } from './server/app';

const DATA_DIR = path.join(process.cwd(), 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR);

// ========== Production secret guard ==========
if (process.env.NODE_ENV === 'production') {
  const required = ['JWT_SECRET', 'DATABASE_URL', 'PROVIDER_ENCRYPTION_KEY'];
  for (const key of required) {
    if (!process.env[key]) throw new Error(`Missing required environment variable: ${key}`);
  }
}

async function startServer() {
  const port = Number(process.env.PORT || 3000);
  if (Number.isNaN(port) || port <= 0) {
    throw new Error(`Invalid PORT value: ${process.env.PORT}`);
  }

  const { app, dlnaService, startBackgroundWork, startQueueRecovery, attachLive } = await createApp(appConfigFromEnv());
  console.log('Connected to PostgreSQL via Prisma');
  startBackgroundWork();

  // === Server setup ===
  if (process.env.NODE_ENV !== 'production') {
    // Dev: Hono is the primary server, Vite is mounted as middleware
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });

    const honoListener = getRequestListener(app.fetch);

    const server = http.createServer((req, res) => {
      const url = req.url || '';
      if (url.startsWith('/api/') || url === '/dav' || url.startsWith('/dav/') || url === '/tv' || url.startsWith('/tv/') || url.startsWith('/tv?') || url.startsWith('/mcp') || url.startsWith('/authorize') || url.startsWith('/register') || url.startsWith('/token') || url.startsWith('/.well-known/') || url.startsWith('/healthz') || url.startsWith('/readyz') || url.startsWith('/api/assistant')) {
        honoListener(req, res);
      } else {
        vite.middlewares(req, res);
      }
    });

    // Increase the max body size to handle large image uploads (default is ~1MB)
    server.maxRequestsPerSocket = 0;
    (server as any).timeout = 120000; // 2 minute timeout for uploads
    attachLive(server);

    server.listen(port, '0.0.0.0', () => {
      console.log(`Server running on http://localhost:${port}`);
      startQueueRecovery();
      void dlnaService.start();
    });
  } else {
    // Production: Hono serves everything
    const distPath = path.join(process.cwd(), 'dist');

    // Service worker must not be HTTP-cached so updates roll out immediately
    app.get('/sw.js', async (c) => {
      const swPath = path.join(distPath, 'sw.js');
      const body = fs.readFileSync(swPath);
      return new Response(body, {
        headers: {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Service-Worker-Allowed': '/',
        },
      });
    });

    const serveIndexHtml = () => {
      const html = fs.readFileSync(path.join(distPath, 'index.html'), 'utf-8');
      return new Response(html, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Pragma': 'no-cache',
          'Expires': '0',
        },
      });
    };

    // Serve static assets with correct MIME types
    const staticAssetMiddleware = serveStatic({ root: './dist' });
    app.use('*', async (c, next) => {
      const reqPath = c.req.path;
      if (reqPath === '/' || reqPath === '/index.html') {
        return serveIndexHtml();
      }
      const res = await staticAssetMiddleware(c, next);
      const response = res ?? c.res;
      if (reqPath.startsWith('/assets/') && response && response.status === 200) {
        response.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
      }
      return res;
    });

    // SPA fallback: return index.html for navigation routes, 404 for missing static files
    app.get('*', async (c) => {
      const reqPath = c.req.path;
      const lastSegment = reqPath.slice(reqPath.lastIndexOf('/') + 1);
      if (reqPath.startsWith('/assets/') || lastSegment.includes('.')) {
        return c.text('Not found', 404, {
          'Cache-Control': 'no-store',
        });
      }
      return serveIndexHtml();
    });

    const server = serve({ fetch: app.fetch, port }, () => {
      console.log(`Server running on http://localhost:${port}`);
      startQueueRecovery();
      void dlnaService.start();
    });
    attachLive(server as http.Server);
  }
}

startServer();
