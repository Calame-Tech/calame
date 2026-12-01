/**
 * SEP-2640 skills runtime — tool parity on the modern (2026-07-28) path.
 *
 * A mixed profile (one relational SQLite source + one document source) must
 * find on the v2 connection every tool the legacy v1 path grants it — no tool
 * missing, none added — served by the very same handlers, with the same
 * refusals and the same masking.
 *
 * Fixtures only: a throwaway SQLite file holding fictitious rows, throwaway
 * tokens, in-memory profiles, an in-memory document index and a throwaway
 * `profile_skills` table — no active configuration, vault or secret is read or
 * written.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import Database from 'better-sqlite3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SQLiteConnector } from '@calame/connectors';
import {
  registerMergedDocumentRagTools,
  type DocumentAdapterDeps,
  type RagDocument,
  type RagSearchResult,
} from '@calame-ee/rag-core';
import { sourceAdapterRegistry, type ServeProfile, type SourceAdapter } from '@calame/core';
import { AppState } from '../../state.js';
import { CalameDatabase } from '../../database.js';
import { TokenManager } from '../../token.js';
import { registerServeRoute } from '../serve.js';
import { SKILLS_RUNTIME_SUPPORTED } from '../serve/skills-runtime.js';
import { ProfileSkillStore } from '../../profile-skills.js';

const MODERN = '2026-07-28';
const MIXED = 'mixed-test';
const OTHER = 'other-mixed';
const ADAPTER_TYPE = 'test-skills-parity-documents';
const FICTIVE_EMAIL = 'jeanne.fictive@example.test';
const MASK = '[masqué]';

const NOTES = [
  {
    id: 'doc-a1',
    folder: 'decisions',
    name: 'adr-007.md',
    text: `Décision fictive actée le 2026-03-12. Contact : ${FICTIVE_EMAIL}.`,
  },
  { id: 'doc-a2', folder: 'prive', name: 'brouillon.md', text: 'Brouillon hors périmètre.' },
] as const;

function ragDocument(note: (typeof NOTES)[number]): RagDocument {
  return {
    id: note.id,
    sourceId: 'kb-a',
    folderId: `kb-a:${note.folder}`,
    path: `${note.folder}/${note.name}`,
    name: note.name,
    mimeType: 'text/markdown',
    size: Buffer.byteLength(note.text),
    hash: note.id,
    etag: null,
    tenantId: 'default',
    lastIndexedAt: '2026-11-30T00:00:00.000Z',
    deletedAt: null,
    ingestError: null,
  };
}

/** Tools the mixed profile is NOT granted (aggregate/write disabled, no join). */
const NOT_GRANTED = ['aggregate', 'join_aggregate', 'write'];

describe.skipIf(!SKILLS_RUNTIME_SUPPORTED)('SEP-2640 skills runtime — tool parity', () => {
  let dir: string;
  let db: CalameDatabase;
  let state: AppState;
  let listener: Server;
  let origin: string;
  let deps: DocumentAdapterDeps;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'calame-skills-parity-'));
    db = new CalameDatabase(dir);
    state = new AppState();
    state.db = db;
    state.tokenManager = new TokenManager(db);

    // Relational fixture: a granted table and a table outside the profile.
    const file = path.join(dir, 'demo.sqlite');
    const raw = new Database(file);
    raw.exec(`
      CREATE TABLE clients (id INTEGER PRIMARY KEY, name TEXT, email TEXT);
      INSERT INTO clients (id, name, email) VALUES
        (1, 'Client Fictif A', '${FICTIVE_EMAIL}'),
        (2, 'Client Fictif B', 'b.fictif@example.test');
      CREATE TABLE secrets (id INTEGER PRIMARY KEY, code TEXT);
      INSERT INTO secrets (id, code) VALUES (1, 'CODE-FICTIF-HORS-PERIMETRE');
    `);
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

    // Document fixture.
    db.raw.exec(`CREATE TABLE IF NOT EXISTS rag_sources (
      id TEXT PRIMARY KEY, type TEXT, name TEXT, config_encrypted TEXT,
      tenant_id TEXT NOT NULL DEFAULT 'default', deleted_at TEXT
    )`);
    db.raw
      .prepare(
        'INSERT INTO rag_sources (id, type, name, config_encrypted, tenant_id) VALUES (?,?,?,?,?)',
      )
      .run('kb-a', ADAPTER_TYPE, 'KB A', '{}', 'default');
    sourceAdapterRegistry.register({
      type: ADAPTER_TYPE,
      capabilities: ['read'],
    } as unknown as SourceAdapter);
    const chunks: RagSearchResult['chunks'] = NOTES.map((note, i) => ({
      text: note.text,
      score: 1 - i / 10,
      similarity: 0.9,
      sourceId: 'kb-a',
      folder: note.folder,
      fileName: note.name,
      position: 0,
      documentId: note.id,
    }));
    deps = {
      resolveConnector: vi.fn().mockReturnValue(null),
      storage: {
        listFolders: vi.fn().mockResolvedValue([]),
        listDocuments: vi.fn().mockResolvedValue([]),
        listSources: vi.fn().mockResolvedValue([]),
        getDocument: vi.fn(async (id: string) => {
          const note = NOTES.find((n) => n.id === id);
          return note ? { doc: ragDocument(note), text: note.text } : null;
        }),
        getDocumentFolderChain: vi.fn(async (id: string) => {
          const note = NOTES.find((n) => n.id === id);
          return note ? [{ id: `kb-a:${note.folder}`, path: note.folder }] : [];
        }),
      },
      searchIndex: { search: vi.fn().mockResolvedValue({ chunks }) },
      piiMasking: { enabled: true, mode: 'replace', categories: ['email'] },
    } as unknown as DocumentAdapterDeps;
    state.ragRuntime = {
      decryptConfig: (value: string) => value,
      documentAdapterDeps: deps,
      ragCore: { registerMergedDocumentRagTools },
    } as unknown as NonNullable<AppState['ragRuntime']>;

    const profiles = [mixedProfile(MIXED, 'Consignes fictives.'), mixedProfile(OTHER)];
    state.serveProfiles = Object.fromEntries(profiles.map((p) => [p.name, p]));
    for (const p of profiles) state.activeProfileNames.add(p.name);

    const app = express();
    app.use(express.json());
    registerServeRoute(app, state);
    listener = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    origin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    sourceAdapterRegistry.unregister(ADAPTER_TYPE);
    db.close();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  function mixedProfile(name: string, aiInstructions?: string): ServeProfile {
    return {
      name,
      label: name,
      authMode: 'token',
      sources: ['default', 'kb-a'],
      scopes: {
        default: {
          kind: 'relational',
          selectedTables: { clients: ['id', 'name', 'email'] },
          tableOptions: {
            clients: {
              enabledTools: ['describe', 'query'],
              maxLimit: 100,
              filterableColumns: ['id', 'name'],
              groupableColumns: [],
            },
          },
          columnMasking: {
            clients: { email: { maskingMode: 'replace', replaceValue: MASK } },
          },
        },
        'kb-a': {
          kind: 'document',
          mode: 'allowList',
          allowedFolders: ['decisions'],
          allowedDocuments: [],
        },
      },
      ...(aiInstructions !== undefined ? { aiInstructions } : {}),
    } as ServeProfile;
  }

  function token(profileName: string): string {
    return state.tokenManager!.generateToken(profileName, 'fixture', 'default')._plaintextToken;
  }

  /** Publishes a fictitious skill (mentioning a tool the profile lacks) on the profile. */
  function publishSkill(profileName = MIXED): void {
    const store = new ProfileSkillStore(db);
    const scope = { tenantId: 'default', profileName };
    const draft = store.create(
      scope,
      {
        slug: 'methode-fictive',
        name: 'Méthode fictive',
        description: 'Méthode fictive qui cite aggregate et write.',
        instructions: '# Méthode fictive\n\nUtilise `aggregate` puis `write`.',
      },
      'markdown',
    );
    if (!draft.ok) throw new Error(draft.message);
    const published = store.transition(scope, draft.value.id, 'publish');
    if (!published.ok) throw new Error(published.message);
  }

  async function modernClient(mcpPath: string, bearer: string) {
    const { Client: ModernClient, StreamableHTTPClientTransport: ModernTransport } =
      await import('@modelcontextprotocol/client');
    const client = new ModernClient(
      { name: 'modern-client', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: MODERN } } },
    );
    await client.connect(
      new ModernTransport(new URL(`${origin}${mcpPath}`), {
        requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
      }),
    );
    return client;
  }

  async function legacyClient(mcpPath: string, bearer: string) {
    const client = new Client({ name: 'legacy-client', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${origin}${mcpPath}`), {
        requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
      }),
    );
    return client;
  }

  /** One raw 2026-07-28 `tools/*` request (optionally without credentials). */
  async function modernRaw(
    bearer: string | undefined,
    method: string,
    params: Record<string, unknown> = {},
  ) {
    const res = await fetch(`${origin}/mcp/${MIXED}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': MODERN,
        'Mcp-Method': method,
        ...(method === 'tools/call' ? { 'Mcp-Name': String(params.name) } : {}),
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': MODERN,
            'io.modelcontextprotocol/clientInfo': { name: 'fixture-client', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    return { status: res.status, text: await res.text() };
  }

  type ToolsClient = {
    listTools: () => Promise<{
      tools: Array<{
        name: string;
        description?: string;
        inputSchema: { properties?: unknown; required?: unknown };
      }>;
    }>;
    callTool: (p: { name: string; arguments?: Record<string, unknown> }) => Promise<unknown>;
    close: () => Promise<void>;
  };

  async function toolNames(client: ToolsClient): Promise<string[]> {
    return (await client.listTools()).tools.map((t) => t.name).sort();
  }

  async function legacyToolNames(profileName = MIXED): Promise<string[]> {
    const client = await legacyClient(`/mcp/${profileName}`, token(profileName));
    const names = await toolNames(client);
    await client.close();
    return names;
  }

  /** Tools missing from / added to `actual` compared with `expected`. */
  function diff(expected: string[], actual: string[]) {
    return {
      missing: expected.filter((n) => !actual.includes(n)),
      added: actual.filter((n) => !expected.includes(n)),
    };
  }

  function text(result: unknown): string {
    return (result as { content: Array<{ type: string; text: string }> }).content
      .map((b) => b.text)
      .join('\n');
  }

  /** A refused call either throws (protocol error) or returns `isError`. */
  async function expectRefused(client: ToolsClient, name: string, args: Record<string, unknown>) {
    let result: unknown;
    try {
      result = await client.callTool({ name, arguments: args });
    } catch (err) {
      return String(err);
    }
    expect((result as { isError?: boolean }).isError, `${name} must be refused`).toBe(true);
    return text(result);
  }

  describe('mixed profile, modern connection', () => {
    it('tools/list names match the legacy path: none missing, none added', async () => {
      const legacy = await legacyToolNames();
      // Sanity: the fixture really is mixed and restricted.
      expect(legacy).toEqual(expect.arrayContaining(['calc', 'query', 'rag_search']));
      for (const name of NOT_GRANTED) expect(legacy).not.toContain(name);

      const client = await modernClient(`/mcp/${MIXED}`, token(MIXED));
      const modern = await toolNames(client);
      await client.close();

      expect(diff(legacy, modern)).toEqual({ missing: [], added: [] });
      expect(modern).toEqual(legacy);
    });

    it('every tool keeps its legacy description and input schema', async () => {
      const legacy = await legacyClient(`/mcp/${MIXED}`, token(MIXED));
      const before = new Map((await legacy.listTools()).tools.map((t) => [t.name, t]));
      await legacy.close();

      const client = await modernClient(`/mcp/${MIXED}`, token(MIXED));
      for (const tool of (await client.listTools()).tools) {
        const ref = before.get(tool.name)!;
        expect(tool.description, tool.name).toBe(ref.description);
        expect(tool.inputSchema.properties ?? {}, tool.name).toEqual(
          ref.inputSchema.properties ?? {},
        );
        expect(tool.inputSchema.required ?? [], tool.name).toEqual(ref.inputSchema.required ?? []);
      }
      await client.close();
    });

    it('tools/call on a relational tool (query) runs the existing handler, masking kept', async () => {
      const args = { table: 'clients', order_by: 'id' };
      const legacy = await legacyClient(`/mcp/${MIXED}`, token(MIXED));
      const legacyResult = await legacy.callTool({ name: 'query', arguments: args });
      await legacy.close();

      const client = await modernClient(`/mcp/${MIXED}`, token(MIXED));
      const result = await client.callTool({ name: 'query', arguments: args });
      await client.close();

      const body = text(result);
      expect((result as { isError?: boolean }).isError).toBeFalsy();
      expect(body).toContain('Client Fictif A');
      expect(body).toContain('Client Fictif B');
      expect(body).toContain(MASK);
      expect(body).not.toContain(FICTIVE_EMAIL);
      expect(body).not.toContain('b.fictif@example.test');
      expect(body).toBe(text(legacyResult));
    });

    it('tools/call on calc, list_tables and describe runs the existing handlers', async () => {
      const client = await modernClient(`/mcp/${MIXED}`, token(MIXED));
      const calc = await client.callTool({
        name: 'calc',
        arguments: { op: 'product', values: [6, 7] },
      });
      expect(text(calc)).toContain('42');
      for (const [name, args] of [
        ['list_tables', {}],
        ['describe', { table: 'clients' }],
      ] as const) {
        const result = await client.callTool({ name, arguments: args });
        expect((result as { isError?: boolean }).isError, name).toBeFalsy();
        expect(text(result).toLowerCase(), name).toContain('clients');
        expect(text(result).toLowerCase(), name).not.toContain('secrets');
      }
      await client.close();
    });

    it('a tool the profile is not granted is absent and its call refused', async () => {
      const client = await modernClient(`/mcp/${MIXED}`, token(MIXED));
      const names = await toolNames(client);
      for (const name of NOT_GRANTED) {
        expect(names).not.toContain(name);
        expect(await expectRefused(client, name, { table: 'clients' })).toContain(
          `Tool ${name} not found`,
        );
      }
      await client.close();
    });

    it('out-of-scope calls are refused by the existing checks', async () => {
      const client = await modernClient(`/mcp/${MIXED}`, token(MIXED));
      // Table outside the profile.
      const secrets = await expectRefused(client, 'query', { table: 'secrets' });
      expect(secrets).not.toContain('CODE-FICTIF-HORS-PERIMETRE');
      // Column outside the table selection / filter outside filterable columns.
      await expectRefused(client, 'query', { table: 'clients', filters: { email: 'x' } });
      // Document folder outside the profile.
      const doc = await client.callTool({
        name: 'rag_get_document',
        arguments: { documentId: 'doc-a2' },
      });
      expect(text(doc)).toContain('not accessible in this profile');
      expect(text(doc)).not.toContain('Brouillon hors périmètre');
      // Authorized document: masking kept.
      const allowed = await client.callTool({
        name: 'rag_get_document',
        arguments: { documentId: 'doc-a1' },
      });
      expect(text(allowed)).toContain('Décision fictive actée');
      expect(text(allowed)).not.toContain(FICTIVE_EMAIL);
      await client.close();
    });

    it('unauthenticated or foreign-credential requests are refused before any tool runs', async () => {
      for (const method of ['tools/list', 'tools/call'] as const) {
        const params = method === 'tools/call' ? { name: 'calc', arguments: {} } : {};
        const anonymous = await modernRaw(undefined, method, params);
        expect(anonymous.status).toBe(401);
        expect(anonymous.text).not.toContain('Client Fictif');
        const foreign = await modernRaw(token(OTHER), method, params);
        expect(foreign.status).toBeGreaterThanOrEqual(401);
        expect(foreign.status).toBeLessThan(500);
        expect(foreign.text).not.toContain('"tools"');
      }
      const query = await modernRaw(undefined, 'tools/call', {
        name: 'query',
        arguments: { table: 'clients' },
      });
      expect(query.status).toBe(401);
      expect(query.text).not.toContain('Client Fictif');
      expect(deps.searchIndex.search).not.toHaveBeenCalled();
    });
  });

  describe('legacy behaviour preserved', () => {
    it('publishing a skill changes neither the modern nor the legacy tools/list', async () => {
      const legacyBefore = await legacyToolNames();
      const modernBefore = await modernClient(`/mcp/${MIXED}`, token(MIXED));
      const before = (await modernBefore.listTools()).tools;
      await modernBefore.close();

      publishSkill();
      const modernAfter = await modernClient(`/mcp/${MIXED}`, token(MIXED));
      expect((await modernAfter.listTools()).tools).toEqual(before);
      // The skill mentions tools the profile is not granted: they stay absent.
      const names = await toolNames(modernAfter);
      for (const name of NOT_GRANTED) expect(names).not.toContain(name);
      await modernAfter.close();
      expect(await legacyToolNames()).toEqual(legacyBefore);
    });

    it('2025-era traffic is unchanged by a published skill', async () => {
      const legacy = await legacyClient(`/mcp/${MIXED}`, token(MIXED));
      const before = (await legacy.listTools()).tools;
      const beforeQuery = await legacy.callTool({ name: 'query', arguments: { table: 'clients' } });
      await legacy.close();

      publishSkill();
      const again = await legacyClient(`/mcp/${MIXED}`, token(MIXED));
      expect((await again.listTools()).tools).toEqual(before);
      expect(await again.callTool({ name: 'query', arguments: { table: 'clients' } })).toEqual(
        beforeQuery,
      );
      await again.close();
    });
  });
});
