/**
 * Experimental SEP-2640 skills prototype (`serve/skills-prototype.ts`) behind
 * `registerServeRoute`.
 *
 * Fixtures only: a throwaway SQLite file, throwaway tokens, in-memory profiles
 * and the static `recherche-vault/SKILL.md` constant. The opt-in is set per test through
 * `vi.stubEnv` — no active configuration is read or written.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createHash } from 'crypto';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import Database from 'better-sqlite3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SQLiteConnector } from '@calame/connectors';
import type { ServeProfile } from '@calame/core';
import { AppState } from '../../state.js';
import { CalameDatabase } from '../../database.js';
import { TokenManager } from '../../token.js';
import { registerServeRoute } from '../serve.js';
import { buildMcpServerInstructions } from '../../profile-ai-instructions.js';
import { SKILLS_PROTOTYPE_ENV, SKILLS_PROTOTYPE_SUPPORTED } from '../serve/skills-prototype.js';
import { RECHERCHE_VAULT_SKILL_MD } from '../serve/skills-fixture.js';

const MODERN = '2026-07-28';
const SKILL_URI = 'skill://recherche-vault/SKILL.md';
const ENABLED = 'skills-test';
const OTHER = 'other-profile';

// The v2 SDK requires Node >= 20 (CI also runs Node 18, where the prototype is
// inert); the v2 client is therefore imported lazily, inside the suite.
describe.skipIf(!SKILLS_PROTOTYPE_SUPPORTED)('SEP-2640 skills prototype', () => {
  let dir: string;
  let db: CalameDatabase;
  let state: AppState;
  let listener: Server;
  let origin: string;
  const fixture = RECHERCHE_VAULT_SKILL_MD;

  beforeEach(async () => {
    vi.stubEnv(SKILLS_PROTOTYPE_ENV, '');
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'calame-skills-prototype-'));
    db = new CalameDatabase(dir);
    state = new AppState();
    state.db = db;
    state.tokenManager = new TokenManager(db);

    const file = path.join(dir, 'demo.sqlite');
    const raw = new Database(file);
    raw.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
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

    const profiles = [profile(ENABLED, 'Consignes fictives A.'), profile(OTHER, 'Consignes B.')];
    state.serveProfiles = Object.fromEntries(profiles.map((p) => [p.name, p]));
    for (const p of profiles) state.activeProfileNames.add(p.name);
    // Same profile name under another tenant: a distinct profile identity.
    db.raw
      .prepare("INSERT OR REPLACE INTO profiles (key, data, tenant_id) VALUES ('main', ?, 'acme')")
      .run(JSON.stringify({ profiles: { [ENABLED]: profile(ENABLED) } }));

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
    db.close();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  function profile(name: string, aiInstructions?: string): ServeProfile {
    return {
      name,
      label: name,
      authMode: 'token',
      sources: ['default'],
      scopes: { default: { kind: 'relational', selectedTables: { main: ['items'] } } },
      ...(aiInstructions !== undefined ? { aiInstructions } : {}),
    } as ServeProfile;
  }

  function token(profileName: string, tenantId = 'default'): string {
    return state.tokenManager!.generateToken(profileName, 'fixture', tenantId)._plaintextToken;
  }

  function enable(): void {
    vi.stubEnv(SKILLS_PROTOTYPE_ENV, ENABLED);
  }

  /** One raw 2026-07-28 request; returns the HTTP status, raw bytes and parsed JSON. */
  async function modern(
    mcpPath: string,
    bearer: string | undefined,
    method: string,
    params: Record<string, unknown> = {},
  ) {
    const res = await fetch(`${origin}${mcpPath}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': MODERN,
        'Mcp-Method': method,
        ...(method === 'resources/read' ? { 'Mcp-Name': String(params.uri) } : {}),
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
    const bytes = Buffer.from(await res.arrayBuffer());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw JSON-RPC payloads
    let json: Record<string, any> | undefined;
    try {
      json = JSON.parse(bytes.toString('utf8'));
    } catch {
      json = undefined;
    }
    return { status: res.status, text: bytes.toString('utf8'), json };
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

  /** Asserts that none of the skill-surface requests leaks the fixture. */
  async function expectNoSkill(mcpPath: string, bearer: string | undefined) {
    for (const [method, params] of [
      ['server/discover', {}],
      ['skills/list', {}],
      ['skills/get', { uri: SKILL_URI }],
      ['resources/read', { uri: SKILL_URI }],
    ] as const) {
      const r = await modern(mcpPath, bearer, method, params);
      expect(r.json?.result, `${method} on ${mcpPath}`).toBeUndefined();
      expect(r.text).not.toContain('recherche-vault');
      expect(r.text).not.toContain('io.modelcontextprotocol/skills');
    }
  }

  describe('enabled test profile', () => {
    it('negotiates 2026-07-28 and announces resources + skills without directoryRead', async () => {
      enable();
      const discover = await modern(`/mcp/${ENABLED}`, token(ENABLED), 'server/discover');
      expect(discover.status).toBe(200);
      const result = discover.json!.result;
      expect(result.supportedVersions).toContain(MODERN);
      expect(result.capabilities.resources).toBeDefined();
      const ext = result.capabilities.extensions['io.modelcontextprotocol/skills'];
      expect(ext).toBeDefined();
      expect(ext).not.toHaveProperty('directoryRead');

      // A real v2 client pinned to the revision negotiates and sees the extension.
      const { Client: ModernClient, StreamableHTTPClientTransport: ModernTransport } =
        await import('@modelcontextprotocol/client');
      const { SkillsClient } = await import('@modelcontextprotocol/client/ext/skills');
      const client = new ModernClient(
        { name: 'modern-client', version: '1.0.0' },
        { versionNegotiation: { mode: { pin: MODERN } } },
      );
      await client.connect(
        new ModernTransport(new URL(`${origin}/mcp/${ENABLED}`), {
          requestInit: { headers: { Authorization: `Bearer ${token(ENABLED)}` } },
        }),
      );
      const skills = new SkillsClient(client);
      expect(skills.supported).toBe(true);
      expect(skills.directoryRead).toBe(false);
      const listing = await skills.list();
      expect(listing.skills.map((s) => s.frontmatter.name)).toEqual(['recherche-vault']);
      const file = await skills.read(listing.skills[0]);
      expect(file.verified).toBe(true);
      expect(file.text).toBe(fixture);
      await client.close();
    });

    it('skills/list returns exactly recherche-vault and skills/get the same entry', async () => {
      enable();
      const bearer = token(ENABLED);
      const list = await modern(`/mcp/${ENABLED}`, bearer, 'skills/list');
      expect(list.json!.result.skills).toHaveLength(1);
      const [entry] = list.json!.result.skills;
      expect(entry.uri).toBe(SKILL_URI);
      expect(entry.frontmatter).toEqual({
        name: 'recherche-vault',
        description:
          'Exemple fictif de méthode de recherche documentaire. Prototype SEP-2640 statique, sans accès à un vault réel.',
      });
      expect(entry.resources).toHaveLength(1);
      expect(entry.resources[0].uri).toBe(SKILL_URI);

      const get = await modern(`/mcp/${ENABLED}`, bearer, 'skills/get', { uri: SKILL_URI });
      expect(get.json!.result.skill).toEqual(entry);
    });

    it('resources/read serves the fixture bytes matching the manifest digest and size', async () => {
      enable();
      const bearer = token(ENABLED);
      const list = await modern(`/mcp/${ENABLED}`, bearer, 'skills/list');
      const [manifest] = list.json!.result.skills[0].resources;

      const read = await modern(`/mcp/${ENABLED}`, bearer, 'resources/read', { uri: SKILL_URI });
      const [content] = read.json!.result.contents;
      expect(content.uri).toBe(SKILL_URI);
      expect(content.text).toBe(fixture);

      const served = Buffer.from(content.text, 'utf8');
      expect(manifest.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(manifest.digest).toBe(`sha256:${createHash('sha256').update(served).digest('hex')}`);
      expect(manifest.size).toBe(served.byteLength);
    });

    it('serves nothing outside the fixture, even for a guessed URI', async () => {
      enable();
      const bearer = token(ENABLED);
      for (const uri of ['skill://recherche-vault/../../etc/passwd', 'skill://autre/SKILL.md']) {
        const r = await modern(`/mcp/${ENABLED}`, bearer, 'resources/read', { uri });
        expect(r.json?.result).toBeUndefined();
      }
    });
  });

  describe('access control', () => {
    it('is disabled by default, even on the test profile', async () => {
      await expectNoSkill(`/mcp/${ENABLED}`, token(ENABLED));
    });

    it('a non-enabled profile cannot discover or fetch the skill', async () => {
      enable();
      await expectNoSkill(`/mcp/${OTHER}`, token(OTHER));
    });

    it('another profile identity cannot discover or fetch the skill', async () => {
      enable();
      // Same name, other tenant.
      await expectNoSkill(`/mcp/acme/${ENABLED}`, token(ENABLED, 'acme'));
      // Valid credential for another profile, aimed at the enabled one.
      const r = await modern(`/mcp/${ENABLED}`, token(OTHER), 'skills/list');
      expect(r.status).toBe(403);
      await expectNoSkill(`/mcp/${ENABLED}`, token(OTHER));
    });

    it('a client without the required rights cannot discover or fetch the skill', async () => {
      enable();
      expect((await modern(`/mcp/${ENABLED}`, undefined, 'skills/list')).status).toBe(401);
      await expectNoSkill(`/mcp/${ENABLED}`, undefined);
      await expectNoSkill(`/mcp/${ENABLED}`, 'not-a-real-token');
    });

    it('the extension is not announced on the legacy path', async () => {
      enable();
      const client = await legacyClient(`/mcp/${ENABLED}`, token(ENABLED));
      const caps = client.getServerCapabilities() as Record<string, unknown>;
      expect(JSON.stringify(caps)).not.toContain('io.modelcontextprotocol/skills');
      expect(caps.resources).toBeUndefined();
      await client.close();
    });
  });

  describe('legacy non-regression', () => {
    async function catalogue(profileName: string) {
      const client = await legacyClient(`/mcp/${profileName}`, token(profileName));
      const { tools } = await client.listTools();
      const instructions = client.getInstructions();
      await client.close();
      return { tools, instructions };
    }

    it('tools/list and aiInstructions are unchanged on the legacy path', async () => {
      const before = { enabled: await catalogue(ENABLED), other: await catalogue(OTHER) };
      expect(before.enabled.tools.length).toBeGreaterThan(0);
      enable();
      const after = { enabled: await catalogue(ENABLED), other: await catalogue(OTHER) };
      expect(after.enabled.tools).toEqual(before.enabled.tools);
      expect(after.other.tools).toEqual(before.other.tools);
      expect(after.other.instructions).toBe(before.other.instructions);
      expect(after.other.instructions).toBe(
        buildMcpServerInstructions(state.serveProfiles[OTHER], OTHER, 'default'),
      );
    });

    it('rejects ambiguous opt-in values (no list, no wildcard)', async () => {
      for (const value of [`${ENABLED},${OTHER}`, '*', `default/${ENABLED}/x`]) {
        vi.stubEnv(SKILLS_PROTOTYPE_ENV, value);
        const r = await modern(`/mcp/${ENABLED}`, token(ENABLED), 'skills/list');
        expect(r.text).not.toContain('recherche-vault');
      }
    });
  });
});
