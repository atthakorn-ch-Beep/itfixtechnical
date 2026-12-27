/**
 * Full-Stack Express Server + Vite Dev Middleware (SRS-ITR-001 Backend API).
 * Binds to port 3000. All sensitive keys & credentials stay strictly server-side.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { sessionManager } from './server/auth.ts';
import { PostgresPersistence } from './server/db.ts';
import { getExternalNotificationStatus } from './server/notifications.ts';
import { adminRouter } from './server/routes/admin.ts';
import { authRouter } from './server/routes/auth.ts';
import { jobsRouter } from './server/routes/jobs.ts';
import { masterRouter } from './server/routes/master.ts';
import { technicianRouter } from './server/routes/technician.ts';
import { store } from './server/store.ts';
import { scanExpiredResponseTimeouts } from './server/worker.ts';

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT ?? 3000);
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));

// Attach Correlation ID & basic security headers on every request
app.use((req: Request, res: Response, next: NextFunction) => {
  const corr =
    typeof req.headers['x-correlation-id'] === 'string' && req.headers['x-correlation-id'].length <= 64
      ? req.headers['x-correlation-id']
      : `cor-${crypto.randomBytes(6).toString('hex')}`;
  req.correlationId = corr;
  res.setHeader('X-Correlation-Id', corr);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Health Check
app.get('/api/v1/health', (_req: Request, res: Response) => {
  res.json({
    ok: true,
    service: 'it-repair-dispatch-api',
    ruleVersion: store.getActiveRules().rule_version,
    persistenceMode: store.getPersistenceMode(),
    notifications: getExternalNotificationStatus(),
    dataStore: store.getGoogleSheetsStatus(),
  });
});

// Domain Routers
app.use(authRouter);
app.use(masterRouter);
app.use(jobsRouter);
app.use(technicianRouter);
app.use(adminRouter);

// Safe API 404 & Error Handler
app.use('/api', (req: Request, res: Response) => {
  res.status(404).json({
    errorCode: 'ENDPOINT_NOT_FOUND',
    message: `ไม่พบ Endpoint ${req.method} ${req.path}`,
    correlationId: req.correlationId,
  });
});

app.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
  console.error(`[${req.correlationId}]`, err.message);
  res.status(500).json({
    errorCode: 'INTERNAL_SERVER_ERROR',
    message: 'เกิดข้อผิดพลาดภายในระบบ กรุณาลองใหม่อีกครั้ง',
    correlationId: req.correlationId,
  });
});

export { app };

async function startServer() {
  let db: PostgresPersistence | null = null;
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (databaseUrl) {
    db = new PostgresPersistence(databaseUrl);
    await db.init();
    const stateOutcome = await store.initPersistence(db);
    sessionManager.attachPersistence(db);
    await sessionManager.hydrateFromDb();
    console.log(`PostgreSQL persistence ready (${stateOutcome})`);
  }

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req: Request, res: Response) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  // Background persistent timeout scanner (every 30s)
  const timeoutScanner = setInterval(() => {
    scanExpiredResponseTimeouts().catch(() => undefined);
  }, 30_000);

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`IT Repair Dispatch server listening on http://localhost:${PORT}`);
  });

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}, shutting down gracefully...`);
    clearInterval(timeoutScanner);
    server.close(async () => {
      if (db) {
        await db.close().catch(() => undefined);
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

const isEntryPoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntryPoint) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
