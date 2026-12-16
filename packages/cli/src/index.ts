#!/usr/bin/env node

import express from 'express';
import http from 'http';
import https from 'https';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

import { createApp } from './app.js';
import { AppState } from './state.js';
import { CalameDatabase } from './database.js';
import { AiSettingsManager, ensureBuiltInSettings } from './ai-config.js';
import { runMigrations } from './migration.js';
import { loadConfig, validateConfig, isPackagedMode } from './config.js';
import { createLogger } from './logger.js';
import { gracefulShutdown } from './shutdown.js';
import { startMemoryMonitor } from './memory-monitor.js';
import { initRagRuntime } from './rag-runtime.js';
import { initSsoRuntime } from './sso-runtime.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Resolve project root (monorepo root where pnpm-workspace.yaml lives)
function findProjectRoot(startDir: string): string {
  let dir = startDir;
  while (dir !== path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return dir;
    dir = path.dirname(dir);
  }
  return startDir;
}

// In packaged mode there is no pnpm-workspace.yaml around the bundled server, and the bundle
// may not even live inside a writable/relevant directory tree — skip the search and leave the
// process cwd untouched (the Tauri sidecar sets it up, or it simply doesn't matter since every
// path Calame needs is resolved via env vars / config in packaged mode).
if (!isPackagedMode()) {
  const projectRoot = findProjectRoot(__dirname);
  process.chdir(projectRoot);
}

// Parse CLI args
function parsePort(args: string[]): number | undefined {
  const portIndex = args.indexOf('--port');
  if (portIndex !== -1 && args[portIndex + 1]) {
    const port = parseInt(args[portIndex + 1], 10);
    if (!isNaN(port) && port > 0 && port < 65536) return port;
  }
  return undefined;
}

const cliPort = parsePort(process.argv.slice(2));

// Load configuration
const config = loadConfig(cliPort ? { port: cliPort } : undefined);

// Create logger
const logger = createLogger({ level: config.logLevel, format: config.logFormat });

// Ensure data directory exists (needed before secret persistence)
if (config.dataDir !== process.cwd()) {
  fs.mkdirSync(config.dataDir, { recursive: true });
}

// Auto-generate CALAME_SECRET_KEY if not set, persisted in dataDir so it
// survives container restarts (volume-mounted in Docker, working dir in dev).
const SECRET_FILE = path.join(config.dataDir, '.calame-secret');

if (!config.secretKey) {
  let secret: string | null = null;
  try {
    secret = fs.readFileSync(SECRET_FILE, 'utf-8').trim();
  } catch {
    secret = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(SECRET_FILE, secret, { mode: 0o600 });
    logger.info(`Generated CALAME_SECRET_KEY and saved to ${SECRET_FILE}`, {
      component: 'security',
    });
  }
  process.env.CALAME_SECRET_KEY = secret;
  config.secretKey = secret;
}

// Validate configuration (after secret auto-gen so prod doesn't fail unnecessarily)
try {
  validateConfig(config);
} catch (err) {
  logger.error((err as Error).message, { component: 'config' });
  process.exit(1);
}

// Initialize internal SQLite database and run schema migrations
const appState = new AppState();
appState.db = new CalameDatabase(config.dataDir);
runMigrations(appState.db);

// Self-heals the built-in local embedding AI setting on EVERY boot (not just
// once via migration v17) — recovers a user who deleted the row via direct
// SQL access outside the app. See ensureBuiltInSettings's doc comment.
ensureBuiltInSettings(appState.db, {
  warn: (msg: string) => logger.warn(msg, { component: 'ai-config' }),
});

// AiSettingsManager must exist before initRagRuntime so RAG can resolve
// embedding settings. Pre-create it here; createApp will reuse the instance.
appState.aiSettingsManager = new AiSettingsManager(appState.db);

// Initialize the optional SSO runtime BEFORE createApp so the route layer can
// register OIDC routes synchronously. When @calame-ee/sso is missing this is a
// no-op and createApp simply skips SSO route registration.
await initSsoRuntime(appState, appState.db, {
  info: (msg: string) => logger.info(msg, { component: 'sso' }),
  warn: (msg: string) => logger.warn(msg, { component: 'sso' }),
});

// Initialize the optional RAG runtime BEFORE createApp so the route layer can
// register `/api/rag/*` synchronously. When @calame-ee/rag-core is missing
// this is a no-op and createApp simply skips RAG route registration.
await initRagRuntime(
  appState,
  appState.db,
  appState.aiSettingsManager,
  {
    info: (msg: string) => logger.info(msg, { component: 'rag' }),
    warn: (msg: string) => logger.warn(msg, { component: 'rag' }),
    debug: (msg: string) => logger.debug(msg, { component: 'rag' }),
  },
  { packaged: config.packaged, overridePath: config.localEmbeddingModelDir },
);

const app = createApp({ state: appState, config, logger });

// Serve the frontend static files. In packaged mode `__dirname` points at the bundle's
// location (e.g. a Tauri resources dir), not the monorepo layout, so CALAME_WEB_DIST is the
// primary mechanism there; the relative path remains the fallback for the monorepo dev/prod
// layout where this file always sits at packages/cli/dist/index.js.
const staticPath = config.webDistPath ?? path.join(__dirname, '../../web/dist');

if (config.basePath !== '/') {
  // Mount under base path
  const router = express.Router();
  router.use(express.static(staticPath));
  router.get('*', (req, res, next) => {
    if (
      req.path.startsWith('/.well-known') ||
      req.path.startsWith('/authorize') ||
      req.path.startsWith('/token') ||
      req.path.startsWith('/register') ||
      req.path.startsWith('/mcp/')
    ) {
      next();
      return;
    }
    res.sendFile(path.join(staticPath, 'index.html'));
  });
  app.use(config.basePath, router);
} else {
  app.use(express.static(staticPath));
  app.get('*', (req, res, next) => {
    if (
      req.path.startsWith('/.well-known') ||
      req.path.startsWith('/authorize') ||
      req.path.startsWith('/token') ||
      req.path.startsWith('/register') ||
      req.path.startsWith('/mcp/')
    ) {
      next();
      return;
    }
    res.sendFile(path.join(staticPath, 'index.html'));
  });
}

// Create server (HTTP or HTTPS)
let server: http.Server;
if (config.tlsCert && config.tlsKey) {
  const cert = fs.readFileSync(config.tlsCert, 'utf-8');
  const key = fs.readFileSync(config.tlsKey, 'utf-8');
  server = https.createServer({ cert, key }, app);
  logger.info('TLS enabled — using provided certificate', { component: 'server' });
} else {
  server = http.createServer(app);
}

// Periodic heap / RSS / MCP activity report (info, every 10 min by default)
// with a warning above CALAME_HEAP_WARN_MB — see memory-monitor.ts.
startMemoryMonitor(logger);

// Graceful shutdown
const shutdown = () => gracefulShutdown(server, logger, appState);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(config.port, config.host, () => {
  const protocol = config.tlsCert ? 'https' : 'http';
  logger.info(
    `Calame is running on ${protocol}://localhost:${config.port}${config.basePath} (bound to ${config.host})`,
    {
      component: 'server',
    },
  );

  // Only open a browser in standalone development. Never in packaged desktop
  // mode: the Tauri window already displays the UI, so auto-opening the
  // system browser would pop a redundant second window on every launch.
  if (process.env.NODE_ENV !== 'production' && !isPackagedMode()) {
    import('open').then((mod) => mod.default(`http://localhost:${config.port}${config.basePath}`));
  }
});
