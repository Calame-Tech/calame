/**
 * `subscriptions/listen` (MCP 2026-07-28) on POST /mcp/<profile>: a permanent
 * SSE stream. It must reach the client as it is produced, and everything it
 * holds (SDK keep-alive timer, handler, request counter) must be released when
 * the client leaves, the profile is deactivated or the server stops.
 *
 * Real HTTP server on an ephemeral port, token profile with tools (without any
 * tool the SDK ends the subscription at once). Throw-away tmpdir only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import fs from 'fs/promises';
import http from 'http';
import path from 'path';
import os from 'os';
import type { AddressInfo } from 'net';
import Database from 'better-sqlite3';
import { McpServer as LegacyMcpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getConnector, SQLiteConnector } from '@calame/connectors';
import type { ServeProfile } from '@calame/core';
import { AppState } from '../../state.js';
import { AuditLog } from '../../audit.js';
import { CalameDatabase } from '../../database.js';
import { TokenManager } from '../../token.js';
import type { Logger } from '../../logger.js';
import { mcpRequestsInFlight, reportMemory } from '../../memory-monitor.js';
import { ProfileSkillStore } from '../../profile-skills.js';
import { gracefulShutdown } from '../../shutdown.js';
import { registerServeRoute } from '../serve.js';
import { registerServeStatusRoute } from '../serve-status.js';
import { listenRequest, modernRequest, trackKeepAliveTimers } from './fixtures/mcp-subscription.js';

/** Observes (and optionally stalls or replaces) the v2 SDK handlers. */
const sdk = vi.hoisted(() => ({
  open: 0,
  created: 0,
  signals: [] as AbortSignal[],
  gate: undefined as Promise<void> | undefined,
  response: undefined as (() => Response) | undefined,
}));
vi.mock('@modelcontextprotocol/server', async (importOriginal) => {
  const original = await importOriginal<typeof import('@modelcontextprotocol/server')>();
  return {
    ...original,
    createMcpHandler: (...args: Parameters<typeof original.createMcpHandler>) => {
      const handler = original.createMcpHandler(...args);
      sdk.open++;
      sdk.created++;
      let closed = false;
      return {
        ...handler,
        fetch: async (...fetchArgs: Parameters<typeof handler.fetch>) => {
          sdk.signals.push(fetchArgs[0].signal);
          await sdk.gate;
          return sdk.response ? sdk.response() : handler.fetch(...fetchArgs);
        },
        close: async () => {
          if (!closed) sdk.open--;
          closed = true;
          await handler.close();
        },
      };
    },
  };
});

/** External authentication stalled on demand (disconnection before the handler). */
const auth = vi.hoisted(() => ({ gate: undefined as Promise<void> | undefined, calls: 0 }));
vi.mock('../../external-auth.js', () => ({
  validateExternalToken: async () => {
    auth.calls++;
    await auth.gate;
    return { valid: true, email: 'fixture@example.test' };
  },
}));

const PROFILE = 'demo';
const EXTERNAL = 'external-demo';
const TIMEOUT = 3000;

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

function within<T>(promise: Promise<T>, what: string, ms = TIMEOUT): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out: ${what}`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

describe('subscriptions/listen on a token profile', () => {
  let dir: string;
  let db: CalameDatabase;
  let state: AppState;
  let server: http.Server;
  let origin: string;
  let bearer: string;
  let timers: ReturnType<typeof trackKeepAliveTimers>;
  let clients: AbortController[];
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
  const unhandled = vi.fn();
  /** Node warnings (e.g. MaxListenersExceededWarning): written to stderr in production. */
  const warning = vi.fn();

  beforeEach(async () => {
    vi.clearAllMocks();
    logger.child.mockReturnValue(logger);
    Object.assign(sdk, { open: 0, created: 0, signals: [], gate: undefined, response: undefined });
    Object.assign(auth, { gate: undefined, calls: 0 });
    process.on('unhandledRejection', unhandled);
    process.on('uncaughtException', unhandled);
    process.on('warning', warning);
    timers = trackKeepAliveTimers(20);
    clients = [];

    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'calame-subscriptions-'));
    db = new CalameDatabase(dir);
    state = new AppState();
    state.db = db;
    state.logger = logger as unknown as Logger;
    state.tokenManager = new TokenManager(db);
    state.auditLog = new AuditLog(db);
    const file = path.join(dir, 'demo.sqlite');
    const raw = new Database(file);
    raw.exec(
      "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1,'a')",
    );
    raw.close();
    state.addConnection('default', {
      connection: {
        name: 'default',
        label: 'Demo',
        databaseType: 'sqlite',
        connectionString: file,
      },
      schema: await new SQLiteConnector().introspect(file),
      piiDetections: null,
    });
    const profile = {
      name: PROFILE,
      label: PROFILE,
      authMode: 'token',
      sources: ['default'],
      scopes: { default: { kind: 'relational', selectedTables: { items: ['id', 'name'] } } },
    } as unknown as ServeProfile;
    const external = { ...profile, name: EXTERNAL, authMode: 'external', externalAuthConfig: {} };
    state.serveProfiles = { [PROFILE]: profile, [EXTERNAL]: external as unknown as ServeProfile };
    state.activeProfileNames.add(PROFILE).add(EXTERNAL);
    bearer = state.tokenManager.generateToken(PROFILE, 'fixture', 'default')._plaintextToken;

    const app = express();
    app.use(express.json());
    registerServeRoute(app, state);
    registerServeStatusRoute(app, state);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    for (const client of clients) client.abort();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    timers.restore();
    vi.restoreAllMocks();
    process.off('unhandledRejection', unhandled);
    process.off('uncaughtException', unhandled);
    process.off('warning', warning);
    db.close();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  function post(init: ReturnType<typeof modernRequest>, profile = PROFILE) {
    const client = new AbortController();
    clients.push(client);
    const response = fetch(`${origin}/mcp/${profile}`, { ...init, signal: client.signal });
    response.catch(() => {});
    return { client, response };
  }

  /** The same request as a 2025-era client sends it. */
  function legacyRequest(method: string, params: unknown): ReturnType<typeof modernRequest> {
    const init = modernRequest(bearer, method);
    return {
      ...init,
      headers: { ...init.headers, 'mcp-protocol-version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    };
  }

  /** Opens a subscription and waits for its first event. */
  async function subscribe() {
    const { client, response } = post(listenRequest(bearer));
    const res = await within(response, 'SSE headers');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const readUntil = async (expected: string) => {
      while (!text.includes(expected)) {
        const { done, value } = await within(reader.read(), `"${expected}" in the stream`);
        if (done) throw new Error(`stream ended before "${expected}": ${text}`);
        text += decoder.decode(value, { stream: true });
      }
    };
    /** Reads to the end of the stream; resolves with the whole text. */
    const readToEnd = async () => {
      for (;;) {
        const { done, value } = await within(reader.read(), 'end of the stream');
        if (done) return text;
        text += decoder.decode(value, { stream: true });
      }
    };
    await readUntil('notifications/subscriptions/acknowledged');
    return { client, readUntil, readToEnd };
  }

  async function expectReleased() {
    await vi.waitFor(
      () => {
        expect(timers.live.size, 'keep-alive timers').toBe(0);
        expect(sdk.open, 'open SDK handlers').toBe(0);
        expect(mcpRequestsInFlight(), 'mcpInFlight').toBe(0);
        reportMemory(logger, 0);
        expect(logger.info.mock.lastCall![0]).toContain('mcpSubscriptions=0');
      },
      { timeout: TIMEOUT },
    );
  }

  /** A normal interruption leaves no error behind. */
  async function expectQuiet() {
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
    expect(unhandled).not.toHaveBeenCalled();
  }

  const admin = (route: string, body: unknown = {}) =>
    within(
      fetch(`${origin}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      route,
    );

  it('delivers the headers, the acknowledgement and each keep-alive as they are produced', async () => {
    const sub = await subscribe();
    expect(timers.live.size).toBe(1);
    await sub.readUntil(': keepalive\n\n: keepalive\n\n');
    await expectQuiet();
    sub.client.abort();
    await expectReleased();
    await expectQuiet();
  });

  it('releases every timer and handler after repeated subscriptions and disconnections', async () => {
    for (let round = 0; round < 3; round++) {
      const subs = await Promise.all(Array.from({ length: 5 }, () => subscribe()));
      expect(timers.live.size).toBe(5);
      for (const sub of subs) sub.client.abort();
      await expectReleased();
    }
    expect(sdk.created).toBe(15);
    await expectQuiet();
  });

  it('counts an open subscription apart from the requests in flight', async () => {
    const sub = await subscribe();
    expect(mcpRequestsInFlight()).toBe(0);
    reportMemory(logger, 0);
    expect(logger.info.mock.lastCall![0]).toContain('mcpInFlight=0 mcpSubscriptions=1');
    sub.client.abort();
    await expectReleased();
  });

  it('cancels when the client leaves before the handler has answered', async () => {
    const gate = deferred();
    sdk.gate = gate.promise;
    const { client } = post(listenRequest(bearer));
    await vi.waitFor(() => expect(sdk.signals).toHaveLength(1));
    expect(sdk.signals[0].aborted).toBe(false);
    client.abort();
    await vi.waitFor(() => expect(sdk.signals[0].aborted).toBe(true));
    gate.resolve();
    await expectReleased();
    await expectQuiet();
  });

  it('opens nothing when the client leaves during the authentication', async () => {
    const gate = deferred();
    auth.gate = gate.promise;
    const { client } = post(listenRequest('external-token'), EXTERNAL);
    await vi.waitFor(() => expect(auth.calls).toBe(1));
    expect(mcpRequestsInFlight()).toBe(1);
    client.abort();
    await vi.waitFor(() => expect(mcpRequestsInFlight()).toBe(0));
    gate.resolve();
    await expectQuiet();
    await expectReleased();
  });

  it('respects backpressure when the client does not read', async () => {
    const total = 1000;
    let produced = 0;
    sdk.response = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (produced === total) return controller.close();
            produced++;
            controller.enqueue(new Uint8Array(64 * 1024));
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    const init = listenRequest(bearer);
    const res = await within(
      new Promise<http.IncomingMessage>((resolve, reject) => {
        const req = http.request(`${origin}/mcp/${PROFILE}`, init, resolve);
        req.on('error', reject);
        req.end(init.body);
      }),
      'SSE headers',
    );
    // Not reading: the producer stops once the socket buffers are full.
    let before = -1;
    while (before !== produced) {
      before = produced;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(produced).toBeLessThan(total / 2);
    let received = 0;
    for await (const chunk of res) received += (chunk as Buffer).length;
    expect(received).toBe(total * 64 * 1024);
    await expectReleased();
  });

  it('still reports a genuine stream failure', async () => {
    sdk.response = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => controller.enqueue(new TextEncoder().encode(': first\n\n')),
          pull: (controller) => controller.error(new Error('fixture failure')),
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    const { response } = post(listenRequest(bearer));
    await within(
      response.then((res) => res.text()).catch(() => ''),
      'end of the failed stream',
    );
    await vi.waitFor(() =>
      expect(logger.error).toHaveBeenCalledWith(
        'Error',
        expect.objectContaining({ error: 'fixture failure' }),
      ),
    );
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(unhandled).not.toHaveBeenCalled();
    await expectReleased();
  });

  it.each([
    ['selective stop', '/api/serve/stop', { profiles: [PROFILE] }],
    ['stop of all profiles', '/api/serve/stop', {}],
    ['toggle', `/api/serve/profile/${PROFILE}/toggle`, {}],
  ])('ends the subscription when its profile is deactivated (%s)', async (_, route, body) => {
    const sub = await subscribe();
    expect((await admin(route, body)).status).toBe(200);
    // Graceful end: the subscription result, then the end of the stream.
    expect(await sub.readToEnd()).toContain('"resultType":"complete"');
    await expectReleased();
    expect((await within(post(listenRequest(bearer)).response, 'refusal')).status).toBe(503);
    await expectQuiet();
  });

  it('keeps the subscription when another profile is deactivated, and closes one opened while its profile stops', async () => {
    const sub = await subscribe();
    await admin('/api/serve/stop', { profiles: [EXTERNAL] });
    await sub.readUntil(': keepalive');
    expect(timers.live.size).toBe(1);

    const gate = deferred();
    sdk.gate = gate.promise;
    const late = post(listenRequest(bearer));
    await vi.waitFor(() => expect(sdk.signals).toHaveLength(2));
    await admin('/api/serve/stop', { profiles: [PROFILE] });
    gate.resolve();
    const text = await within(
      late.response.then((res) => res.text()),
      'end of the late subscription',
    );
    expect(text).toContain('"resultType":"complete"');
    await expectReleased();
    await expectQuiet();
  });

  it('shuts the server down with open subscriptions, one of them not being read', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const sub = await subscribe();
    const end = sub.readToEnd();
    // A client that stopped reading must not hold the shutdown either.
    sdk.response = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull: (controller) => controller.enqueue(new Uint8Array(64 * 1024)),
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    const init = listenRequest(bearer);
    const stalled = await within(
      new Promise<http.IncomingMessage>((resolve, reject) => {
        const req = http.request(`${origin}/mcp/${PROFILE}`, init, resolve);
        req.on('error', reject);
        req.end(init.body);
      }),
      'SSE headers',
    );
    stalled.on('error', () => {});

    await within(gracefulShutdown(server, logger as unknown as Logger, state), 'shutdown', 5000);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(await end).toContain('"resultType":"complete"');
    await expectReleased();
    await expectQuiet();
  }, 15_000);

  it.each([
    [
      '2026-07-28',
      (params: Record<string, unknown>) => modernRequest(bearer, 'tools/call', params),
    ],
    ['2025', (params: Record<string, unknown>) => legacyRequest('tools/call', params)],
  ])('audits a tool call interrupted by the client and releases it (%s)', async (_, request) => {
    const v1Close = vi.spyOn(LegacyMcpServer.prototype, 'close');
    const gate = deferred();
    const connector = getConnector('sqlite');
    const query = vi.spyOn(connector, 'query').mockImplementation(async () => {
      await gate.promise;
      return { rows: [{ id: 1, name: 'a' }], rowCount: 1 } as never;
    });
    const list = (await (await post(modernRequest(bearer, 'tools/list')).response).json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(list.result.tools.map((t) => t.name)).toContain('query');
    query.mockClear();
    v1Close.mockClear();
    const audited = state.auditLog!.getEntries().total;
    const { client } = post(request({ name: 'query', arguments: { table: 'items' } }));
    await vi.waitFor(() => expect(query).toHaveBeenCalled());
    client.abort();
    // Released without waiting for the tool to finish.
    await expectReleased();
    await vi.waitFor(() => expect(v1Close).toHaveBeenCalledTimes(1));
    gate.resolve();
    await vi.waitFor(() => expect(state.auditLog!.getEntries().total).toBe(audited + 1));
    await expectQuiet();
  });

  it('subscriptions add no audit entry, and the other requests keep working beside one', async () => {
    const store = new ProfileSkillStore(db);
    const scope = { tenantId: 'default', profileName: PROFILE };
    const skill = store.create(
      scope,
      { slug: 'fiche', name: 'Fiche', description: 'Fiche fictive.', instructions: '# Fiche' },
      'markdown',
    );
    if (!skill.ok) throw new Error(skill.message);
    store.transition(scope, skill.value.id, 'publish');

    const sub = await subscribe();
    expect(state.auditLog!.getEntries().total).toBe(0);
    const rpc = async (init: ReturnType<typeof modernRequest>) => {
      const res = await within(post(init).response, 'response');
      expect(res.status).toBe(200);
      return res;
    };

    const list = await rpc(modernRequest(bearer, 'tools/list'));
    // Non-SSE responses are still sent whole, with their length.
    expect(list.headers.get('content-type')).toContain('application/json');
    const listText = await list.text();
    expect(Number(list.headers.get('content-length'))).toBe(Buffer.byteLength(listText));
    const names = (text: string) =>
      (JSON.parse(text) as { result: { tools: Array<{ name: string }> } }).result.tools.map(
        (t) => t.name,
      );
    expect(names(listText)).toContain('calc');

    const calc = { name: 'calc', arguments: { op: 'sum', values: [1, 2, 3] } };
    expect(await (await rpc(modernRequest(bearer, 'tools/call', calc))).text()).toContain('6');
    const read = await rpc(
      modernRequest(bearer, 'resources/read', { uri: 'skill://fiche/SKILL.md' }),
    );
    expect(await read.text()).toContain('# Fiche');

    // 2025-era requests stay on the v1 path: same catalogue, no v2 handler.
    const created = sdk.created;
    const legacy = async (method: string, params: unknown) => {
      const res = await rpc(legacyRequest(method, params));
      return /^data: (.*)$/m.exec(await res.text())![1];
    };
    expect(names(await legacy('tools/list', {}))).toEqual(names(listText));
    expect(await legacy('tools/call', calc)).toContain('6');
    expect(sdk.created).toBe(created);
    expect(state.auditLog!.getEntries().total).toBe(2);

    await sub.readUntil(': keepalive');
    sub.client.abort();
    await expectReleased();
    await expectQuiet();
  });
});
