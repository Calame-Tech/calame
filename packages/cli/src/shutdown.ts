import type http from 'http';
import type { Logger } from './logger.js';
import type { AppState } from './state.js';
import { getAvailableConnectors } from '@calame/connectors';

const SHUTDOWN_TIMEOUT_MS = 15000;

export async function gracefulShutdown(
  server: http.Server,
  logger: Logger,
  state?: AppState,
): Promise<void> {
  const log = logger.child({ component: 'shutdown' });
  log.info('Shutdown signal received — starting graceful shutdown...');

  // Reported by /health; also ends any MCP subscription opened from now on.
  if (state) state.shutdownRequested = true;

  // Set a hard timeout
  const forceTimer = setTimeout(() => {
    log.error('Graceful shutdown timed out — forcing exit');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  // Allow the process to exit even if the timer is still pending
  forceTimer.unref();

  try {
    // 1. Stop accepting new connections
    const closed = new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    // MCP subscriptions never end on their own: without this the server would
    // wait for them until the hard timeout.
    void state?.closeInactiveMcpSubscriptions().then(() => server.closeIdleConnections());
    await closed;
    log.info('HTTP server closed');
  } catch (err) {
    log.error('Error closing HTTP server', { error: String(err) });
  }

  // 2. Disconnect all database connectors (drain pools)
  try {
    const connectors = getAvailableConnectors();
    for (const connector of connectors) {
      await connector.disconnect();
    }
    log.info('Database connection pools drained');
  } catch (err) {
    log.error('Error disconnecting databases', { error: String(err) });
  }

  // 3. Close all active SSH tunnels
  try {
    if (state) {
      await state.closeAllTunnels();
      log.info('SSH tunnels closed');
    }
  } catch (err) {
    log.error('Error closing SSH tunnels', { error: String(err) });
  }

  // 4. Stop the cloudflared quick tunnel ("Expose for Copilot / ChatGPT"), if running —
  // never leave an orphaned cloudflared.exe behind after the server exits.
  try {
    if (state?.tunnelManager) {
      await state.tunnelManager.stop();
      log.info('Cloudflared tunnel stopped');
    }
  } catch (err) {
    log.error('Error stopping cloudflared tunnel', { error: String(err) });
  }

  // 5. Close internal SQLite database
  try {
    state?.db?.close();
    log.info('Internal database closed');
  } catch (err) {
    log.error('Error closing internal database', { error: String(err) });
  }

  log.info('Graceful shutdown complete');
  process.exit(0);
}
