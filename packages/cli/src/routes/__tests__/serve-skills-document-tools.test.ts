/**
 * SEP-2640 skills runtime: `rag_search` and `rag_get_document` (among every
 * other tool of the profile) on the 2026-07-28 connection, bridged from
 * the tools `registerToolsViaAdapters` registers through the real
 * `registerMergedDocumentRagTools` handlers.
 *
 * Fixtures only: a throwaway SQLite file, throwaway tokens, in-memory profiles
 * and an in-memory document index holding strictly fictitious notes. The
 * skill is the former « Retrouver une décision » model (origin `template`, a
 * legacy origin still served), published per test in the
 * throwaway `profile_skills` table — no active configuration, vault or secret
 * is read or written.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  registerMergedDocumentRagTools,
  type DocumentAdapterDeps,
  type RagDocument,
  type RagSearchResult,
  type RegisterMergedDocumentRagToolsOpts,
} from '@calame-ee/rag-core';
import { sourceAdapterRegistry, type ServeProfile, type SourceAdapter } from '@calame/core';
import { AppState } from '../../state.js';
import { CalameDatabase } from '../../database.js';
import { TokenManager } from '../../token.js';
import { registerServeRoute } from '../serve.js';
import { buildMcpServerInstructions } from '../../profile-ai-instructions.js';
import { SKILLS_RUNTIME_SUPPORTED, toSkillMarkdown } from '../serve/skills-runtime.js';
import { ProfileSkillStore, type ProfileSkill } from '../../profile-skills.js';
import {
  getRetrouverDecisionTemplate,
  RETROUVER_DECISION_SKILL_MD,
  RETROUVER_DECISION_SKILL_NAME,
} from './fixtures/retrouver-decision-skill.js';

const MODERN = '2026-07-28';
const ENABLED = 'skills-docs';
const OTHER = 'other-docs';
const ADAPTER_TYPE = 'test-skills-documents';
const FICTIVE_EMAIL = 'jeanne.fictive@example.test';

/**
 * Fictitious notes: (source, folder, document) → text. `kb-a/decisions` holds
 * the decision set of the skill: a proposal, a superseded decision and the
 * current one.
 */
const NOTES = [
  {
    id: 'doc-a1',
    sourceId: 'kb-a',
    folder: 'decisions',
    name: 'adr-007-stockage.md',
    tenantId: 'default',
    text: `Statut : acté. Décision actée le 2026-03-12 : le projet Atlas (fictif) stocke ses archives en Parquet. Remplace ADR-004. Contact : ${FICTIVE_EMAIL}.`,
  },
  {
    id: 'doc-a3',
    sourceId: 'kb-a',
    folder: 'decisions',
    name: 'adr-004-stockage.md',
    tenantId: 'default',
    text: 'Statut : remplacé par ADR-007 le 2026-03-12. Décision actée le 2026-02-03 : le projet Atlas (fictif) stocke ses archives en ORC.',
  },
  {
    id: 'doc-a4',
    sourceId: 'kb-a',
    folder: 'decisions',
    name: 'proposition-stockage-avro.md',
    tenantId: 'default',
    text: 'Statut : proposé, non acté. Proposition du 2026-01-20 : stocker les archives du projet Atlas (fictif) en Avro.',
  },
  {
    id: 'doc-a2',
    sourceId: 'kb-a',
    folder: 'prive',
    name: 'brouillon.md',
    tenantId: 'default',
    text: 'Brouillon hors périmètre : stockage Atlas en CSV.',
  },
  {
    id: 'doc-b1',
    sourceId: 'kb-b',
    folder: 'notes',
    name: 'autre.md',
    tenantId: 'default',
    text: 'Note d’un autre profil : stockage Atlas en JSON.',
  },
  {
    id: 'doc-acme1',
    sourceId: 'kb-acme',
    folder: 'decisions',
    name: 'acme.md',
    tenantId: 'acme',
    text: 'Note d’un autre tenant : stockage Atlas en XML.',
  },
] as const;

const DECISION_SET = ['doc-a1', 'doc-a3', 'doc-a4'];

function ragDocument(note: (typeof NOTES)[number]): RagDocument {
  return {
    id: note.id,
    sourceId: note.sourceId,
    folderId: `${note.sourceId}:${note.folder}`,
    path: `${note.folder}/${note.name}`,
    name: note.name,
    mimeType: 'text/markdown',
    size: Buffer.byteLength(note.text),
    hash: note.id,
    etag: null,
    tenantId: note.tenantId,
    lastIndexedAt: '2026-11-30T00:00:00.000Z',
    deletedAt: null,
    ingestError: null,
  };
}

/** Document tools the skill relies on (all v1 tools are bridged, these included). */
const DOCUMENT_TOOLS = ['rag_search', 'rag_get_document'] as const;

describe.skipIf(!SKILLS_RUNTIME_SUPPORTED)('SEP-2640 skills runtime — document tools', () => {
  let dir: string;
  let db: CalameDatabase;
  let state: AppState;
  let listener: Server;
  let origin: string;
  let deps: DocumentAdapterDeps;
  let registerSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'calame-skills-documents-'));
    db = new CalameDatabase(dir);
    db.raw.exec(`CREATE TABLE IF NOT EXISTS rag_sources (
      id TEXT PRIMARY KEY, type TEXT, name TEXT, config_encrypted TEXT,
      tenant_id TEXT NOT NULL DEFAULT 'default', deleted_at TEXT
    )`);
    for (const [id, name, tenant] of [
      ['kb-a', 'KB A', 'default'],
      ['kb-b', 'KB B', 'default'],
      ['kb-acme', 'KB ACME', 'acme'],
    ]) {
      db.raw
        .prepare(
          'INSERT INTO rag_sources (id, type, name, config_encrypted, tenant_id) VALUES (?,?,?,?,?)',
        )
        .run(id, ADAPTER_TYPE, name, '{}', tenant);
    }
    sourceAdapterRegistry.register({
      type: ADAPTER_TYPE,
      capabilities: ['read'],
    } as unknown as SourceAdapter);

    // Deliberately permissive index: it returns every fictitious chunk, from
    // every source and tenant, so only the Calame handler can narrow results.
    const chunks: RagSearchResult['chunks'] = NOTES.map((note, i) => ({
      text: note.text,
      score: 1 - i / 10,
      similarity: 0.9,
      sourceId: note.sourceId,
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
          return note ? [{ id: `${note.sourceId}:${note.folder}`, path: note.folder }] : [];
        }),
      },
      searchIndex: { search: vi.fn().mockResolvedValue({ chunks }) },
      piiMasking: { enabled: true, mode: 'replace', categories: ['email'] },
    } as unknown as DocumentAdapterDeps;
    registerSpy = vi.fn((opts: RegisterMergedDocumentRagToolsOpts) =>
      registerMergedDocumentRagTools(opts),
    );

    state = new AppState();
    state.db = db;
    state.tokenManager = new TokenManager(db);
    state.ragRuntime = {
      decryptConfig: (value: string) => value,
      documentAdapterDeps: deps,
      ragCore: { registerMergedDocumentRagTools: registerSpy },
    } as unknown as NonNullable<AppState['ragRuntime']>;

    const profiles = [
      profile(ENABLED, 'kb-a', ['decisions'], 'Consignes fictives A : citer les chemins.'),
      profile(OTHER, 'kb-b', null, 'Consignes fictives B.'),
    ];
    state.serveProfiles = Object.fromEntries(profiles.map((p) => [p.name, p]));
    for (const p of profiles) state.activeProfileNames.add(p.name);
    // Same profile name under another tenant: a distinct profile identity.
    db.raw
      .prepare("INSERT OR REPLACE INTO profiles (key, data, tenant_id) VALUES ('main', ?, 'acme')")
      .run(JSON.stringify({ profiles: { [ENABLED]: profile(ENABLED, 'kb-acme', null) } }));

    const app = express();
    app.use(express.json());
    registerServeRoute(app, state);
    listener = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    origin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    sourceAdapterRegistry.unregister(ADAPTER_TYPE);
    db.close();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  function profile(
    name: string,
    sourceId: string,
    allowedFolders: string[] | null,
    aiInstructions?: string,
  ): ServeProfile {
    return {
      name,
      label: name,
      authMode: 'token',
      sources: [sourceId],
      scopes: {
        [sourceId]: allowedFolders
          ? { kind: 'document', mode: 'allowList', allowedFolders, allowedDocuments: [] }
          : { kind: 'document', mode: 'allowAll', allowedFolders: [], allowedDocuments: [] },
      },
      ...(aiInstructions !== undefined ? { aiInstructions } : {}),
    } as ServeProfile;
  }

  function token(profileName: string, tenantId = 'default'): string {
    return state.tokenManager!.generateToken(profileName, 'fixture', tenantId)._plaintextToken;
  }

  /** Publishes the « Retrouver une décision » template on the default-tenant profile. */
  function enable(): ProfileSkill {
    const store = new ProfileSkillStore(db);
    const scope = { tenantId: 'default', profileName: ENABLED };
    const draft = store.create(scope, getRetrouverDecisionTemplate(), 'template');
    if (!draft.ok) throw new Error(draft.message);
    const published = store.transition(scope, draft.value.id, 'publish');
    if (!published.ok) throw new Error(published.message);
    return published.value;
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

  /** Parses the single JSON text block every rag_* handler returns. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw tool payloads
  function payload(result: unknown): Record<string, any> {
    const [block] = (result as { content: Array<{ type: string; text: string }> }).content;
    return JSON.parse(block.text);
  }

  describe('opt-in 2026-07-28 connection', () => {
    it('exposes every legacy tool, rag_search and rag_get_document included, with the legacy descriptions and schemas', async () => {
      const legacy = await legacyClient(`/mcp/${ENABLED}`, token(ENABLED));
      const legacyTools = new Map((await legacy.listTools()).tools.map((t) => [t.name, t]));
      const legacyInstructions = legacy.getInstructions();
      await legacy.close();

      enable();
      const client = await modernClient(`/mcp/${ENABLED}`, token(ENABLED));
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([...legacyTools.keys()].sort());
      expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining([...DOCUMENT_TOOLS]));
      for (const tool of tools) {
        const before = legacyTools.get(tool.name)!;
        expect(tool.description).toBe(before.description);
        if (tool.name.startsWith('rag_'))
          expect(tool.description).toContain('Consignes fictives A');
        expect(tool.inputSchema.properties).toEqual(before.inputSchema.properties);
        expect(tool.inputSchema.required ?? []).toEqual(before.inputSchema.required ?? []);
      }
      expect(client.getInstructions()).toBe(legacyInstructions);
      expect(client.getInstructions()).toBe(
        buildMcpServerInstructions(state.serveProfiles[ENABLED], ENABLED, 'default'),
      );
      await client.close();
    });

    it('rag_search runs the Calame handler: profile source, allowed folder, masking', async () => {
      enable();
      const client = await modernClient(`/mcp/${ENABLED}`, token(ENABLED));
      const result = payload(
        await client.callTool({ name: 'rag_search', arguments: { query: 'stockage Atlas' } }),
      );
      expect(result.chunks.map((c: { documentId: string }) => c.documentId).sort()).toEqual(
        DECISION_SET,
      );
      for (const chunk of result.chunks) {
        expect(chunk.sourceName).toBe('KB A');
        expect(chunk.folder).toBe('decisions');
      }
      expect(JSON.stringify(result)).toContain('Décision actée le 2026-03-12');
      expect(JSON.stringify(result)).not.toContain(FICTIVE_EMAIL);
      for (const leaked of ['CSV', 'JSON', 'XML'])
        expect(JSON.stringify(result)).not.toContain(leaked);

      // A source outside the profile cannot be targeted by name.
      const foreign = payload(
        await client.callTool({
          name: 'rag_search',
          arguments: { query: 'stockage Atlas', source: 'KB B' },
        }),
      );
      expect(foreign.error).toContain('Unknown source "KB B"');
      await client.close();

      expect(registerSpy).toHaveBeenCalled();
      for (const [opts] of registerSpy.mock.calls) {
        expect(opts.tenantId).toBe('default');
        expect(opts.sources.map((s: { source: { id: string } }) => s.source.id)).toEqual(['kb-a']);
      }
      expect(deps.searchIndex.search).toHaveBeenCalledWith(
        'kb-a',
        'stockage Atlas',
        expect.objectContaining({ tenantId: 'default' }),
      );
    });

    it('rag_get_document runs the Calame handler: profile source, allowed folder, tenant, masking', async () => {
      enable();
      const client = await modernClient(`/mcp/${ENABLED}`, token(ENABLED));
      const get = async (documentId: string) =>
        payload(await client.callTool({ name: 'rag_get_document', arguments: { documentId } }));

      const doc = await get('doc-a1');
      expect(doc).toMatchObject({ id: 'doc-a1', name: 'adr-007-stockage.md', sourceName: 'KB A' });
      expect(doc.text).toContain('Décision actée le 2026-03-12');
      expect(doc.text).not.toContain(FICTIVE_EMAIL);

      expect((await get('doc-a2')).error).toContain('not accessible in this profile');
      expect((await get('doc-b1')).error).toBe('Document "doc-b1" not found.');
      expect((await get('doc-acme1')).error).toBe('Document "doc-acme1" not found.');
      await client.close();
      expect(deps.storage.getDocument).toHaveBeenCalledWith('doc-a1');
    });

    it('omits rag_get_document when the profile disables direct fetch', async () => {
      state.serveProfiles[ENABLED] = {
        ...state.serveProfiles[ENABLED],
        scopes: {
          'kb-a': {
            kind: 'document',
            mode: 'allowList',
            allowedFolders: ['decisions'],
            allowedDocuments: [],
            directFetchDisabled: true,
          },
        },
      } as ServeProfile;
      const legacy = await legacyClient(`/mcp/${ENABLED}`, token(ENABLED));
      const legacyNames = (await legacy.listTools()).tools.map((t) => t.name).sort();
      await legacy.close();
      expect(legacyNames).not.toContain('rag_get_document');

      enable();
      const client = await modernClient(`/mcp/${ENABLED}`, token(ENABLED));
      const names = (await client.listTools()).tools.map((t) => t.name).sort();
      expect(names).toEqual(legacyNames);
      expect(names).toContain('rag_search');
      await client.close();
    });
  });

  describe('skill « Retrouver une décision et la sourcer », end to end', () => {
    it('one v2 connection discovers and reads the skill, then rag_search and rag_get_document', async () => {
      const stored = enable();
      const client = await modernClient(`/mcp/${ENABLED}`, token(ENABLED));
      const { SkillsClient } = await import('@modelcontextprotocol/client/ext/skills');

      // 1. Discover and read the skill.
      const skills = new SkillsClient(client);
      expect(skills.supported).toBe(true);
      const listing = await skills.list();
      expect(listing.skills.map((s) => s.frontmatter.name)).toEqual([
        RETROUVER_DECISION_SKILL_NAME,
      ]);
      const skill = await skills.read(listing.skills[0]);
      expect(skill.verified).toBe(true);
      expect(skill.text).toBe(toSkillMarkdown(stored));
      expect(skill.text).toContain(stored.instructions);

      // 2. Search through the real Calame handler: the whole decision set, nothing else.
      const search = payload(
        await client.callTool({
          name: 'rag_search',
          arguments: { query: 'décision stockage archives Atlas' },
        }),
      );
      const paths = new Map<string, string>(
        search.chunks.map((c: { documentId: string; folder: string; fileName: string }) => [
          c.documentId,
          `${c.folder}/${c.fileName}`,
        ]),
      );
      const found = [...paths.keys()].sort();
      expect(found).toEqual(DECISION_SET);
      expect(paths.get('doc-a1')).toBe('decisions/adr-007-stockage.md');
      expect(paths.get('doc-a3')).toBe('decisions/adr-004-stockage.md');
      expect(paths.get('doc-a4')).toBe('decisions/proposition-stockage-avro.md');

      // 3. Open every candidate note: status and date are checkable in the full text.
      const docs = new Map<string, Record<string, string>>();
      for (const documentId of found) {
        const doc = payload(
          await client.callTool({ name: 'rag_get_document', arguments: { documentId } }),
        );
        expect(doc.error).toBeUndefined();
        expect(doc).toMatchObject({ id: documentId, sourceName: 'KB A' });
        expect(paths.get(documentId)).toBe(`decisions/${doc.name}`);
        docs.set(documentId, doc);
      }
      expect(docs.get('doc-a1')!.text).toContain('Statut : acté. Décision actée le 2026-03-12');
      expect(docs.get('doc-a1')!.text).not.toContain(FICTIVE_EMAIL);
      expect(docs.get('doc-a3')!.text).toContain('Statut : remplacé par ADR-007 le 2026-03-12');
      expect(docs.get('doc-a4')!.text).toContain('Statut : proposé, non acté');
      await client.close();

      expect(deps.searchIndex.search).toHaveBeenCalledTimes(1);
      expect(deps.storage.getDocument).toHaveBeenCalledTimes(DECISION_SET.length);
    });

    it('the skill prescribes the method and grants no right', () => {
      for (const required of [
        'rag_search',
        'rag_get_document',
        'date',
        'statut',
        'actée',
        'proposée',
        'remplacée',
        'chemin',
        'mot pour mot',
        'Contradiction',
        'Preuve insuffisante',
        'ne donne aucun droit',
      ]) {
        expect(RETROUVER_DECISION_SKILL_MD).toContain(required);
      }
    });
  });

  describe('isolation', () => {
    async function skillNames(mcpPath: string, bearer: string) {
      const client = await modernClient(mcpPath, bearer);
      const { SkillsClient } = await import('@modelcontextprotocol/client/ext/skills');
      const names = (await new SkillsClient(client).list()).skills.map((s) => s.frontmatter.name);
      await client.close();
      return names;
    }

    it('another profile does not see the published skill', async () => {
      enable();
      expect(await skillNames(`/mcp/${OTHER}`, token(OTHER))).toEqual([]);
    });

    it('the same profile name under another tenant does not see the published skill', async () => {
      enable();
      expect(await skillNames(`/mcp/acme/${ENABLED}`, token(ENABLED, 'acme'))).toEqual([]);
    });

    it('a credential for another profile is refused before any tool runs', async () => {
      enable();
      await expect(modernClient(`/mcp/${ENABLED}`, token(OTHER))).rejects.toThrow();
      expect(deps.searchIndex.search).not.toHaveBeenCalled();
      expect(deps.storage.getDocument).not.toHaveBeenCalled();
    });
  });

  describe('legacy non-regression', () => {
    async function catalogue(mcpPath: string, bearer: string) {
      const client = await legacyClient(mcpPath, bearer);
      const { tools } = await client.listTools();
      const instructions = client.getInstructions();
      const search = payload(
        await client.callTool({ name: 'rag_search', arguments: { query: 'stockage Atlas' } }),
      );
      await client.close();
      return { tools, instructions, search };
    }

    it('tools, aiInstructions and results are unchanged for every profile and tenant', async () => {
      const targets = [
        [`/mcp/${ENABLED}`, () => token(ENABLED)],
        [`/mcp/${OTHER}`, () => token(OTHER)],
        [`/mcp/acme/${ENABLED}`, () => token(ENABLED, 'acme')],
      ] as const;
      const before = [];
      for (const [p, t] of targets) before.push(await catalogue(p, t()));
      expect(before[0].tools.map((t) => t.name)).toEqual(
        expect.arrayContaining(['calc', 'rag_search', 'rag_list_sources', 'rag_get_document']),
      );

      enable();
      for (const [i, [p, t]] of targets.entries()) {
        const after = await catalogue(p, t());
        expect(after.tools).toEqual(before[i].tools);
        expect(after.instructions).toBe(before[i].instructions);
        expect(after.search).toEqual(before[i].search);
      }
      expect(before[1].search.chunks.map((c: { documentId: string }) => c.documentId)).toEqual([
        'doc-b1',
      ]);
      expect(before[2].search.chunks.map((c: { documentId: string }) => c.documentId)).toEqual([
        'doc-acme1',
      ]);
    });
  });
});
