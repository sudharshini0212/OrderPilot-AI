import express from 'express';
import fs from 'fs';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { ENV } from './server/config/env.ts';
import { initDatabase } from './server/db/connection.ts';
import { seedDatabase } from './server/db/seed.ts';
import { handleMcpHttpRequest } from './server/mcp/mcpServer.ts';
import { apiRouter } from './server/routes/api.ts';

async function bootstrap() {
  const dbStatus = await initDatabase();
  const seedResult = await seedDatabase(false);
  console.log(
    `[OrderPilot AI] Storage: ${dbStatus.mode}${dbStatus.error ? ` (${dbStatus.error})` : ''} | Initial seed: ${
      seedResult.seeded ? 'populated demo dataset' : 'existing records preserved'
    }`
  );

  const app = express();
  app.use(express.json({ limit: '2mb' }));

  // Hosted MCP Streamable HTTP endpoint (strictly separate from REST /api routes)
  app.all('/mcp', handleMcpHttpRequest);

  // REST API routes
  app.use('/api', apiRouter);

  const isProd = process.env.NODE_ENV === 'production';
  const distDir = path.resolve(process.cwd(), 'dist');

  if (!isProd || !fs.existsSync(distDir)) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(ENV.PORT, '0.0.0.0', () => {
    console.log(`[OrderPilot AI] Operations Command Center running on http://0.0.0.0:${ENV.PORT}`);
    console.log(`[OrderPilot AI] MCP Streamable HTTP Server active at http://0.0.0.0:${ENV.PORT}/mcp`);
  });
}

bootstrap().catch((err) => {
  console.error('[OrderPilot AI] Fatal startup error:', err);
  process.exit(1);
});
