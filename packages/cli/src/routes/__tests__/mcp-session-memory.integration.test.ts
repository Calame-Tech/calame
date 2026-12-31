/**
 * Memory regression guard for the MCP endpoint (POST /mcp/<profile>) that
 * external clients (`npx mcp-remote`, claude.ai via a tunnel) hit
 * continuously: thousands of full client "sessions" (initialize →
 * notifications/initialized → tools/list → tools/call), each abandoned
 * without any DELETE/close — exactly what mcp-remote does when a client
 * goes away. The heap, measured after a forced GC, must not keep growing.
 *
 * Everything lives in a throw-away tmpdir (never ~/.calame-vault).
 */
import { afterEach, beforeEach, expect, it } from 'vitest';
import express from 'express';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import Database from 'better-sqlite3';
import { SQLiteConnector } from '@calame/connectors';
import type { ServeProfile } from '@calame/core';
import { AppState } from '../../state.js';
import { CalameDatabase } from '../../database.js';
import { UserManager } from '../../user.js';
import { AuditLog } from '../../audit.js';
import { registerServeRoute } from '../serve.js';
import { mcpRequestsInFlight } from '../../memory-monitor.js';
import { TokenManager } from '../../token.js';
import { listenRequest, trackKeepAliveTimers } from './fixtures/mcp-subscription.js';

const SESSIONS = Number.parseInt(process.env['CALAME_TEST_MCP_LEAK_ITERATIONS'] ?? '', 10) || 2000;
const WARMUP = 1000;
/**
 * Measured on main / v0.8.8: the heap plateaus (≈ +2.3 MB over 5 800
 * sessions, mostly JIT / inline caches warming up, then flat) — a per-session
 * retention of even ~1 KB would cross this bound well before 1 300 sessions.
 */
const MAX_GROWTH_BYTES = 3 * 1024 * 1024;

function getGc(): () => void {
  const existing = (globalThis as { gc?: () => void }).gc;
  if (typeof existing === 'function') return existing;
  setFlagsFromString('--expose-gc');
  return runInNewContext('gc') as () => void;
}

function heapAfterGc(gc: () => void): number {
  gc();
  gc();
  return process.memoryUsage().heapUsed;
}

let dir: string;
let db: CalameDatabase;
let state: AppState;
let listener: Server;
let origin: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'calame-mcp-leak-'));
  db = new CalameDatabase(dir);
  state = new AppState();
  state.db = db;
  state.userManager = new UserManager(db);
  state.auditLog = new AuditLog(db);
  const app = express();
  app.use(express.json());
  registerServeRoute(app, state);
  listener = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  origin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
});

afterEach(async () => {
  listener.closeAllConnections?.();
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  db.close();
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

let rpcId = 0;
async function rpc(method: string, params: unknown, notification = false): Promise<unknown> {
  const res = await fetch(`${origin}/mcp/demo`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify(
      notification
        ? { jsonrpc: '2.0', method, params }
        : { jsonrpc: '2.0', id: ++rpcId, method, params },
    ),
  });
  const text = await res.text();
  if (notification) return null;
  expect(res.status).toBe(200);
  // Streamable HTTP answers either JSON or a one-event SSE stream.
  const json = text.startsWith('{') ? text : (/^data: (.*)$/m.exec(text)?.[1] ?? 'null');
  return JSON.parse(json) as unknown;
}

async function abandonedSession(): Promise<void> {
  await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'mcp-remote', version: '0.1.0' },
  });
  await rpc('notifications/initialized', {}, true);
  const list = (await rpc('tools/list', {})) as { result?: { tools: unknown[] } };
  expect(list.result?.tools.length ?? 0).toBeGreaterThan(0);
  const call = (await rpc('tools/call', {
    name: 'calc',
    arguments: { op: 'sum', values: [1, 2, 3] },
  })) as { result?: unknown };
  expect(call.result).toBeDefined();
  // No DELETE / no close: the client just goes away.
}

/** Serves the `demo` profile over a throw-away SQLite source. */
async function serveDemo(authMode: 'open' | 'token'): Promise<void> {
  const file = path.join(dir, 'demo.sqlite');
  const raw = new Database(file);
  raw.exec(
    "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1,'a')",
  );
  raw.close();
  const schema = await new SQLiteConnector().introspect(file);
  state.addConnection('default', {
    connection: { name: 'default', label: 'Demo', databaseType: 'sqlite', connectionString: file },
    schema,
    piiDetections: null,
  });
  state.serveProfiles = {
    demo: {
      name: 'demo',
      label: 'demo',
      authMode,
      sources: ['default'],
      scopes: { default: { kind: 'relational', selectedTables: { main: ['items'] } } },
    } as unknown as ServeProfile,
  };
  state.activeProfileNames.add('demo');
}

it(`heap stays flat across ${SESSIONS} abandoned MCP sessions`, async () => {
  await serveDemo('open');

  const gc = getGc();
  let baseline = 0;
  const samples: number[] = [];
  for (let i = 0; i < SESSIONS; i++) {
    await abandonedSession();
    if (i === WARMUP - 1) baseline = heapAfterGc(gc);
    if (i >= WARMUP && (i + 1) % 250 === 0) samples.push(heapAfterGc(gc));
  }
  const final = heapAfterGc(gc);
  const growth = final - baseline;
  const mb = (n: number): string => (n / 1048576).toFixed(2);
  console.info(
    `[mcp-session-leak] ${SESSIONS} sessions: heap after warm-up ${mb(baseline)} MB, ` +
      `final ${mb(final)} MB, growth ${mb(growth)} MB ` +
      `(${Math.round(growth / (SESSIONS - WARMUP))} B/session); samples MB: ${samples.map(mb).join(' ')}`,
  );
  expect(growth).toBeLessThan(MAX_GROWTH_BYTES);
  // Every abandoned request was released (response `close` seen).
  for (let i = 0; i < 100 && mcpRequestsInFlight() > 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(mcpRequestsInFlight()).toBe(0);
}, 600_000);

/**
 * The `open` profile above never reaches the 2026-07-28 handler: only an
 * authenticated profile does. Each subscription is a permanent SSE stream that
 * the client drops; before the fix every one of them kept its request, its
 * handler and a 15 s keep-alive timer forever.
 */
it('heap stays flat across dropped subscriptions/listen streams (token profile)', async () => {
  await serveDemo('token');
  state.tokenManager = new TokenManager(db);
  const bearer = state.tokenManager.generateToken('demo', 'fixture', 'default')._plaintextToken;
  const timers = trackKeepAliveTimers();
  const batchSize = 20;
  let started = 0;

  const droppedSubscription = async (): Promise<void> => {
    const client = new AbortController();
    const giveUp = setTimeout(() => client.abort(), 1000);
    try {
      const res = await fetch(`${origin}/mcp/demo`, {
        ...listenRequest(bearer),
        signal: client.signal,
      });
      const first = await res.body!.getReader().read();
      if (Buffer.from(first.value ?? []).includes('subscriptions/acknowledged')) started++;
    } catch {
      // Gave up: nothing was received (`started` tells).
    } finally {
      clearTimeout(giveUp);
      client.abort();
    }
  };
  const drop = async (count: number): Promise<void> => {
    for (let i = 0; i < count; i += batchSize) {
      await Promise.all(Array.from({ length: batchSize }, droppedSubscription));
    }
    for (let i = 0; i < 100 && timers.live.size + mcpRequestsInFlight() > 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  try {
    const gc = getGc();
    await drop(200);
    const baseline = heapAfterGc(gc);
    await drop(400);
    const growth = heapAfterGc(gc) - baseline;
    console.info(
      `[mcp-subscription-leak] 400 dropped subscriptions: growth ${(growth / 1048576).toFixed(2)} MB, ` +
        `${started}/600 started, ${timers.live.size} keep-alive timers left`,
    );
    expect(timers.live.size).toBe(0);
    expect(mcpRequestsInFlight()).toBe(0);
    expect(started).toBe(600);
    expect(growth).toBeLessThan(MAX_GROWTH_BYTES);
  } finally {
    timers.restore();
  }
}, 600_000);
