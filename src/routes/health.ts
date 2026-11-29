import { Hono } from 'hono';
import type { Env } from '../types/env';

export const healthRoutes = new Hono<{ Bindings: Env }>();

healthRoutes.get('/health', (c) => {
  return c.json({
    status: 'ok',
    service: 'monetra-app',
    timezone: c.env.DEFAULT_TIMEZONE || 'Asia/Jakarta',
    timestamp: new Date().toISOString(),
  });
});
