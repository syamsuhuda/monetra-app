import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { authRoutes } from './routes/auth';
import { healthRoutes } from './routes/health';
import { telegramWebhookRoutes } from './routes/telegramWebhook';
import { waGatewayWebhookRoutes } from './routes/waGatewayWebhook';
import { webRoutes } from './routes/web/index';
import { webhookRoutes } from './routes/webhook';
import type { Env } from './types/env';

export function createApp(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.use('*', async (c, next) => {
    await next();
    c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Frame-Options', 'DENY');
    if (
      c.req.path.startsWith('/api/v1/web/') ||
      c.req.path.startsWith('/api/v1/auth/')
    ) {
      c.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
      if (!c.res.headers.get('Cache-Control')) {
        c.header('Cache-Control', 'no-store');
      }
    }
  });

  app.use(
    '/api/v1/*',
    cors({
      origin: (origin) => {
        if (!origin) return '*';
        if (
          origin === 'https://monetra.msh.my.id' ||
          origin === 'https://app.monetra-fin.workers.dev' ||
          origin === 'http://localhost:5173' ||
          origin === 'http://127.0.0.1:5173' ||
          origin === 'http://localhost:8787' ||
          origin === 'http://127.0.0.1:8787'
        ) {
          return origin;
        }
        return undefined;
      },
      allowHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      exposeHeaders: ['Content-Disposition', 'X-Export-Count', 'Retry-After'],
    })
  );

  app.onError((err, c) => {
    console.error('[app] Unhandled error:', err);
    return c.json(
      {
        error: 'Internal Server Error',
      },
      500
    );
  });

  app.notFound((c) => {
    if (!c.req.path.startsWith('/api/') && c.env.ASSETS) {
      return c.env.ASSETS.fetch(c.req.raw);
    }
    return c.json({ error: 'Not Found' }, 404);
  });

  // API v1 routes (WhatsApp, WA Gateway, Telegram, Auth, & Monetra Web PWA)
  app.route('/api/v1', healthRoutes);
  app.route('/api/v1', authRoutes);
  app.route('/api/v1', webRoutes);
  app.route('/api/v1', webhookRoutes);
  app.route('/api/v1', waGatewayWebhookRoutes);
  app.route('/api/v1', telegramWebhookRoutes);

  return app;
}
