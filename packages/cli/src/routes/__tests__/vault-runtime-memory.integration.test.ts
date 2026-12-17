/**
 * Memory probe of a long-running vault, close to production: the REAL
 * `initRagRuntime` (SyncQueue, PollScheduler, WatchManager, IngestionPipeline,
 * SqliteVecStore, document adapters) over three local sources living in a
 * throw-away tmpdir, all polled continuously, while MCP clients open full
 * sessions on POST /mcp/<profile> (initialize → tools/list → rag_search →
 * rag_read_note → rag_write_document) and abandon them without closing —
 * the way `npx mcp-remote` does. Embeddings come from a fake
 * OpenAI-compatible server on 127.0.0.1.
 *
 * Measured on main / v0.8.8: 6 000 sessions + 12 623 syncs leave the heap
 * flat (~140 MB, no continuous growth) — the production OOM is not
 * reproduced on Node 22; this test guards against regressions.
 * Set CALAME_TEST_VAULT_LEAK_ITERATIONS to run a longer soak.
 *
 * Never touches ~/.calame-vault or ~/ops-notes.
 */
import { afterEach, expect, it } from 'vitest';
import express from 'express';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import http from 'http';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import type { ServeProfile } from '@calame/core';
import { AppState } from '../../state.js';
import { CalameDatabase } from '../../database.js';
import { UserManager } from '../../user.js';
import { AuditLog } from '../../audit.js';
import { AiSettingsManager } from '../../ai-config.js';
import { initRagRuntime } from '../../rag-runtime.js';
import { registerServeRoute } from '../serve.js';

const SESSIONS = Number.parseInt(process.env['CALAME_TEST_VAULT_LEAK_ITERATIONS'] ?? '', 10) || 600;
const WARMUP = 300;
const MAX_GROWTH_BYTES = 4 * 1024 * 1024;
const DIM = 768;

function getGc(): () => void {
  const existing = (globalThis as { gc?: () => void }).gc;
  if (typeof existing === 'function') return existing;
  setFlagsFromString('--expose-gc');
  return runInNewContext('gc') as () => void;
}

const servers: Server[] = [];
let dir: string | undefined;
let state: AppState | undefined;
afterEach(async () => {
  state?.ragRuntime?.pollScheduler.stop();
  state?.ragRuntime?.watchManager.stop();
  await state?.ragRuntime?.syncQueue.drain();
  for (const s of servers.splice(0)) {
    s.closeAllConnections?.();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  state?.db?.close();
  state = undefined;
  if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  dir = undefined;
});

async function listen(app: http.RequestListener): Promise<string> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

it(`heap stays flat: ${SESSIONS} MCP RAG sessions while 3 sources are polled`, async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'calame-vault-leak-'));
  // Fake OpenAI-compatible embeddings endpoint.
  const embedOrigin = await listen((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const input = (JSON.parse(body) as { input: string[] | string }).input;
      const texts = Array.isArray(input) ? input : [input];
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          data: texts.map((t, index) => ({
            index,
            embedding: Array.from({ length: DIM }, (_, i) => ((t.length + i) % 7) / 7 + 0.01),
          })),
          usage: { prompt_tokens: texts.length, total_tokens: texts.length },
        }),
      );
    });
  });

  // Three local sources, one of them with a __pycache__/*.pyc.
  const roots: Record<string, string> = {};
  for (const name of ['OpsNoteProjet', 'VaultHermes', 'Docs']) {
    const root = path.join(dir, 'sources', name);
    await fs.mkdir(path.join(root, 'notes'), { recursive: true });
    for (let i = 0; i < 6; i++) {
      await fs.writeFile(
        path.join(root, 'notes', `n${i}.md`),
        `# ${name} ${i}\n\n${'Journal de reprise, ticket et action. '.repeat(30)}\n`,
      );
    }
    roots[name] = root;
  }
  await fs.mkdir(path.join(roots['OpsNoteProjet']!, 'workflow', '__pycache__'), {
    recursive: true,
  });
  await fs.writeFile(
    path.join(roots['OpsNoteProjet']!, 'workflow', '__pycache__', 'journal.cpython-314.pyc'),
    Buffer.from([0xcb, 0x0d, 0x0d, 0x0a, 0, 0, 0, 0, 0xe3, 0, 0, 0]),
  );

  await fs.mkdir(path.join(dir, 'store'));
  const db = new CalameDatabase(path.join(dir, 'store'));
  state = new AppState();
  state.db = db;
  state.userManager = new UserManager(db);
  state.auditLog = new AuditLog(db);
  const aiSettingsManager = new AiSettingsManager(db);
  aiSettingsManager.createSetting({
    name: 'fake-embed',
    label: 'Fake embeddings',
    provider: 'custom',
    apiKey: 'test',
    baseUrl: `${embedOrigin}/v1`,
    capabilities: ['embeddings'],
    embeddingModel: 'fake',
    embeddingDimensions: DIM,
  });
  state.aiSettingsManager = aiSettingsManager;
  const quiet = { info: () => undefined, warn: () => undefined };
  await initRagRuntime(state, db, aiSettingsManager, quiet);
  const rt = state.ragRuntime;
  expect(rt, state.ragDisabledReason ?? '').toBeDefined();
  if (!rt) return;

  const now = new Date().toISOString();
  const scopes: Record<string, unknown> = {};
  const writeSources: Record<string, unknown> = {};
  for (const [name, root] of Object.entries(roots)) {
    const id = `src-${name}`;
    db.raw
      .prepare(
        `INSERT INTO rag_sources
         (id,name,type,config_encrypted,embedding_setting_name,embedding_model_version,
          embedding_dimensions,tenant_id,created_at,updated_at)
         VALUES (?,?,'local',?,'fake-embed','fake',?,'default',?,?)`,
      )
      .run(id, name, rt.encryptConfig(JSON.stringify({ rootPath: root })), DIM, now, now);
    scopes[id] = { kind: 'document', mode: 'allowAll' };
    writeSources[id] = { folder: 'notes' };
    // Initial full sync, then continuous polling (sub-second interval).
    rt.triggerSync(id);
    rt.pollScheduler.upsert(id, 0.05);
    rt.watchManager.upsert({
      id,
      type: 'local',
      configEncrypted: rt.encryptConfig(JSON.stringify({ rootPath: root })),
    });
  }
  await rt.syncQueue.drain();

  state.serveProfiles = {
    hermes: {
      name: 'hermes',
      label: 'hermes',
      authMode: 'open',
      sources: Object.keys(scopes),
      scopes,
      documentWrite: { enabled: true, sources: writeSources },
    } as unknown as ServeProfile,
  };
  state.activeProfileNames.add('hermes');
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  registerServeRoute(app, state);
  const origin = await listen(app);

  let rpcId = 0;
  const rpc = async (method: string, params: unknown, notification = false): Promise<unknown> => {
    const res = await fetch(`${origin}/mcp/hermes`, {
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
    expect(res.status, text).toBe(200);
    const json = text.startsWith('{') ? text : (/^data: (.*)$/m.exec(text)?.[1] ?? 'null');
    return JSON.parse(json) as unknown;
  };
  const tool = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const out = (await rpc('tools/call', { name, arguments: args })) as {
      result?: { content: Array<{ text: string }>; isError?: boolean };
    };
    expect(out.result?.isError ?? false, JSON.stringify(out)).toBe(false);
    return out.result?.content[0]?.text ?? '';
  };

  const session = async (i: number): Promise<void> => {
    await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'mcp-remote', version: '0.1.0' },
    });
    await rpc('notifications/initialized', {}, true);
    await rpc('tools/list', {});
    await tool('rag_search', { query: `reprise ticket ${i % 10}`, topK: 5 });
    const read = JSON.parse(
      await tool('rag_read_note', { source: 'OpsNoteProjet', path: 'notes/n0.md' }),
    ) as { version: string };
    // Rewrite the same content: the write path runs, nothing really changes.
    if (i % 10 === 0) {
      const note = JSON.parse(
        await tool('rag_read_note', { source: 'OpsNoteProjet', path: 'notes/n1.md' }),
      ) as { content: string; version: string };
      await tool('rag_write_document', {
        source: 'OpsNoteProjet',
        path: 'notes/n1.md',
        content: note.content,
        expectedVersion: note.version,
      });
    }
    expect(read.version).toBeTruthy();
  };

  const gc = getGc();
  const heap = (): number => {
    gc();
    gc();
    return process.memoryUsage().heapUsed;
  };
  let baseline = 0;
  const samples: number[] = [];
  for (let i = 0; i < SESSIONS; i++) {
    await session(i);
    if (i === WARMUP - 1) baseline = heap();
    if (i >= WARMUP && (i + 1) % 250 === 0) samples.push(heap());
  }
  const syncs = (db.raw.prepare(`SELECT COUNT(*) AS n FROM rag_jobs`).get() as { n: number }).n;
  const final = heap();
  const growth = final - baseline;
  const mb = (n: number): string => (n / 1048576).toFixed(2);
  console.info(
    `[vault-runtime-leak] ${SESSIONS} MCP sessions, ${syncs} syncs: heap after warm-up ` +
      `${mb(baseline)} MB, final ${mb(final)} MB, growth ${mb(growth)} MB; samples MB: ` +
      samples.map(mb).join(' '),
  );
  expect(syncs).toBeGreaterThan(SESSIONS / 10);
  expect(growth).toBeLessThan(MAX_GROWTH_BYTES);
}, 600_000);
