/**
 * SEP-2640 skills runtime (`serve/skills-runtime.ts`) behind
 * `registerServeRoute`: the extension serves exactly the skills published in
 * `profile_skills` for the authenticated tenant and profile.
 *
 * Fixtures only: a throwaway SQLite file (internal database and demo source),
 * throwaway tokens, in-memory profiles and fictitious skills written through
 * `ProfileSkillStore` — no active configuration is read or written.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
import {
  ProfileSkillStore,
  type ProfileSkill,
  type SkillContent,
  type SkillScope,
} from '../../profile-skills.js';
import {
  SKILLS_RUNTIME_SUPPORTED,
  skillMarkdownUri,
  skillPublicationBlocker,
  toSkillMarkdown,
} from '../serve/skills-runtime.js';
import { RETROUVER_DECISION_SKILL_NAME } from './fixtures/retrouver-decision-skill.js';

const MODERN = '2026-07-28';
const EXT = 'io.modelcontextprotocol/skills';
const ENABLED = 'skills-test';
const OTHER = 'other-profile';

const CONTENT: SkillContent = {
  slug: 'synthese-fictive',
  name: 'Synthèse fictive',
  description: 'Résumer un dossier fictif : « citations » et #étiquettes.',
  instructions: '# Synthèse fictive\n\n1. Chercher avec `rag_search`.\n2. Citer mot pour mot.',
};

// Same rule as the admin publish route (runs on every Node version).
describe('skill publication eligibility (shared by the admin API and the MCP endpoint)', () => {
  it('requires an authenticated profile and Node >= 20', () => {
    expect(skillPublicationBlocker('token', true)).toBeNull();
    expect(skillPublicationBlocker(undefined, true)).toBeNull();
    expect(skillPublicationBlocker('oauth', true)).toBeNull();
    expect(skillPublicationBlocker('external', true)).toBeNull();
    expect(skillPublicationBlocker('open', true)).toBe('profile_unauthenticated');
    expect(skillPublicationBlocker('token', false)).toBe('node_unsupported');
    expect(skillPublicationBlocker('open', false)).toBe('profile_unauthenticated');
    expect(skillPublicationBlocker('token')).toBe(
      SKILLS_RUNTIME_SUPPORTED ? null : 'node_unsupported',
    );
  });
});

// The v2 SDK requires Node >= 20 (CI also runs Node 18, where the runtime is
// inert); the v2 client is therefore imported lazily, inside the suite.
describe.skipIf(!SKILLS_RUNTIME_SUPPORTED)('SEP-2640 skills runtime', () => {
  let dir: string;
  let db: CalameDatabase;
  let state: AppState;
  let listener: Server;
  let origin: string;
  let store: ProfileSkillStore;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'calame-skills-runtime-'));
    db = new CalameDatabase(dir);
    state = new AppState();
    state.db = db;
    state.tokenManager = new TokenManager(db);
    store = new ProfileSkillStore(db);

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

  function scope(profileName = ENABLED, tenantId = 'default'): SkillScope {
    return { tenantId, profileName };
  }

  function ok<T>(r: { ok: true; value: T } | { ok: false; message: string }): T {
    if (!r.ok) throw new Error(r.message);
    return r.value;
  }

  function draft(content: Partial<SkillContent> = {}, at = scope()): ProfileSkill {
    return ok(store.create(at, { ...CONTENT, ...content }, 'markdown'));
  }

  function published(content: Partial<SkillContent> = {}, at = scope()): ProfileSkill {
    return ok(store.transition(at, draft(content, at).id, 'publish'));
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

  async function modernClient(mcpPath: string, bearer: string) {
    const { Client: ModernClient, StreamableHTTPClientTransport: ModernTransport } =
      await import('@modelcontextprotocol/client');
    const { SkillsClient } = await import('@modelcontextprotocol/client/ext/skills');
    const client = new ModernClient(
      { name: 'modern-client', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: MODERN } } },
    );
    await client.connect(
      new ModernTransport(new URL(`${origin}${mcpPath}`), {
        requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
      }),
    );
    return { client, skills: new SkillsClient(client) };
  }

  /** Slugs listed by `skills/list` on a raw modern request. */
  async function listed(mcpPath = `/mcp/${ENABLED}`, bearer = token(ENABLED)) {
    const r = await modern(mcpPath, bearer, 'skills/list');
    return (r.json?.result?.skills ?? []).map(
      (s: { frontmatter: { name: string } }) => s.frontmatter.name,
    );
  }

  /** Asserts that neither discovery nor a direct read exposes `slug`. */
  async function expectNotServed(slug: string, mcpPath = `/mcp/${ENABLED}`, bearer?: string) {
    const uri = skillMarkdownUri(slug);
    const list = await modern(mcpPath, bearer, 'skills/list');
    expect(list.text, `skills/list on ${mcpPath}`).not.toContain(uri);
    for (const [method, params] of [
      ['skills/get', { uri }],
      ['resources/read', { uri }],
    ] as const) {
      const r = await modern(mcpPath, bearer, method, params);
      expect(r.json?.result, `${method} ${uri} on ${mcpPath}`).toBeUndefined();
      expect(r.text).not.toContain(CONTENT.instructions.split('\n')[2]);
    }
  }

  describe('discovery and reading', () => {
    it('a standard v2 client negotiates SEP-2640, lists and reads the exact stored skill', async () => {
      const skill = published();
      const { client, skills } = await modernClient(`/mcp/${ENABLED}`, token(ENABLED));
      expect(skills.supported).toBe(true);
      expect(skills.directoryRead).toBe(false);
      const listing = await skills.list();
      expect(listing.skills.map((s) => s.frontmatter)).toEqual([
        { name: skill.slug, description: skill.description },
      ]);
      const file = await skills.read(listing.skills[0]);
      expect(file.verified).toBe(true);
      expect(file.text).toBe(toSkillMarkdown(skill));
      expect(file.text).toContain(skill.instructions);
      await client.close();
    });

    it('server/discover announces the extension; skills/get and resources/read match the manifest', async () => {
      const skill = published();
      const bearer = token(ENABLED);
      const discover = await modern(`/mcp/${ENABLED}`, bearer, 'server/discover');
      expect(discover.json!.result.supportedVersions).toContain(MODERN);
      expect(discover.json!.result.capabilities.extensions[EXT]).toBeDefined();

      const uri = skillMarkdownUri(skill.slug);
      const list = await modern(`/mcp/${ENABLED}`, bearer, 'skills/list');
      const [entry] = list.json!.result.skills;
      expect(entry.uri).toBe(uri);
      const get = await modern(`/mcp/${ENABLED}`, bearer, 'skills/get', { uri });
      expect(get.json!.result.skill).toEqual(entry);

      const read = await modern(`/mcp/${ENABLED}`, bearer, 'resources/read', { uri });
      const [content] = read.json!.result.contents;
      expect(content.text).toBe(toSkillMarkdown(skill));
      const served = Buffer.from(content.text, 'utf8');
      expect(entry.resources[0].digest).toBe(
        `sha256:${createHash('sha256').update(served).digest('hex')}`,
      );
      expect(entry.resources[0].size).toBe(served.byteLength);
    });

    it('serves only the published skills of the profile, never a guessed URI', async () => {
      published();
      const bearer = token(ENABLED);
      for (const uri of [
        'skill://synthese-fictive/../../etc/passwd',
        'skill://autre/SKILL.md',
        `skill://${RETROUVER_DECISION_SKILL_NAME}/SKILL.md`,
      ]) {
        const r = await modern(`/mcp/${ENABLED}`, bearer, 'resources/read', { uri });
        expect(r.json?.result, uri).toBeUndefined();
      }
    });

    it('the former static skill is not served globally: no published skill, empty catalogue', async () => {
      for (const p of [ENABLED, OTHER]) {
        expect(await listed(`/mcp/${p}`, token(p))).toEqual([]);
        await expectNotServed(RETROUVER_DECISION_SKILL_NAME, `/mcp/${p}`, token(p));
      }
    });
  });

  describe('isolation', () => {
    it('drafts and disabled skills are never exposed', async () => {
      draft({ slug: 'brouillon-fictif' });
      const off = published({ slug: 'desactive-fictif' });
      ok(store.transition(scope(), off.id, 'disable'));
      expect(await listed()).toEqual([]);
      await expectNotServed('brouillon-fictif', `/mcp/${ENABLED}`, token(ENABLED));
      await expectNotServed('desactive-fictif', `/mcp/${ENABLED}`, token(ENABLED));
    });

    it("another profile's or tenant's published skills are never exposed", async () => {
      published({ slug: 'autre-profil' }, scope(OTHER));
      published({ slug: 'autre-tenant' }, scope(ENABLED, 'acme'));
      expect(await listed()).toEqual([]);
      await expectNotServed('autre-profil', `/mcp/${ENABLED}`, token(ENABLED));
      await expectNotServed('autre-tenant', `/mcp/${ENABLED}`, token(ENABLED));
      // Each identity sees exactly its own.
      expect(await listed(`/mcp/${OTHER}`, token(OTHER))).toEqual(['autre-profil']);
      expect(await listed(`/mcp/acme/${ENABLED}`, token(ENABLED, 'acme'))).toEqual([
        'autre-tenant',
      ]);
    });

    it('an open (unauthenticated) profile never serves skills, even a stored published one', async () => {
      const OPEN = 'open-profile';
      state.serveProfiles[OPEN] = { ...profile(OPEN), authMode: 'open' } as ServeProfile;
      state.activeProfileNames.add(OPEN);
      // Stored directly (the admin API refuses this publication).
      const skill = published({}, scope(OPEN));
      const r = await modern(`/mcp/${OPEN}`, undefined, 'server/discover');
      expect(r.text).not.toContain(EXT);
      await expectNotServed(skill.slug, `/mcp/${OPEN}`);
    });

    it('credentials are checked before any skill is served', async () => {
      published();
      expect((await modern(`/mcp/${ENABLED}`, undefined, 'skills/list')).status).toBe(401);
      expect((await modern(`/mcp/${ENABLED}`, token(OTHER), 'skills/list')).status).toBe(403);
      await expectNotServed(CONTENT.slug, `/mcp/${ENABLED}`, undefined);
      await expectNotServed(CONTENT.slug, `/mcp/${ENABLED}`, 'not-a-real-token');
      await expectNotServed(CONTENT.slug, `/mcp/${ENABLED}`, token(OTHER));
    });
  });

  describe('freshness (no restart, no per-profile setting)', () => {
    it('a new connection sees a publication', async () => {
      const skill = draft();
      expect(await listed()).toEqual([]);
      ok(store.transition(scope(), skill.id, 'publish'));
      const { client, skills } = await modernClient(`/mcp/${ENABLED}`, token(ENABLED));
      expect((await skills.list()).skills.map((s) => s.frontmatter.name)).toEqual([skill.slug]);
      await client.close();
    });

    it('on an open connection, disabling or editing back to draft withdraws list and read', async () => {
      const skill = published();
      const { client, skills } = await modernClient(`/mcp/${ENABLED}`, token(ENABLED));
      const [entry] = (await skills.list()).skills;
      expect((await skills.read(entry)).text).toBe(toSkillMarkdown(skill));

      ok(store.transition(scope(), skill.id, 'disable'));
      expect((await skills.list()).skills).toEqual([]);
      await expect(skills.read(entry)).rejects.toThrow();

      ok(store.transition(scope(), skill.id, 'publish'));
      expect((await skills.list()).skills).toHaveLength(1);
      const edited = ok(store.update(scope(), skill.id, { description: 'Description modifiée.' }));
      expect(edited.status).toBe('draft');
      expect((await skills.list()).skills).toEqual([]);
      await expect(skills.read(entry)).rejects.toThrow();
      await client.close();
      await expectNotServed(skill.slug, `/mcp/${ENABLED}`, token(ENABLED));
    });
  });

  describe('tools and instructions preserved', () => {
    it('tools/list is identical before and after publication for the same identity', async () => {
      const bearer = token(ENABLED);
      const before = await modern(`/mcp/${ENABLED}`, bearer, 'tools/list');
      expect(before.json!.result.tools.length).toBeGreaterThan(0);
      published({ instructions: '# Synthèse fictive\n\nUtilise `aggregate` et `write`.' });
      const after = await modern(`/mcp/${ENABLED}`, bearer, 'tools/list');
      expect(after.json!.result.tools).toEqual(before.json!.result.tools);
      const names = after.json!.result.tools.map((t: { name: string }) => t.name);
      expect(names).not.toContain('write');
    });

    it('initialize.instructions keep the profile aiInstructions on the modern path', async () => {
      published();
      const { client } = await modernClient(`/mcp/${ENABLED}`, token(ENABLED));
      expect(client.getInstructions()).toBe(
        buildMcpServerInstructions(state.serveProfiles[ENABLED], ENABLED, 'default'),
      );
      await client.close();
    });
  });

  describe('legacy non-regression (no extension negotiation)', () => {
    async function catalogue(profileName: string) {
      const client = new Client({ name: 'legacy-client', version: '1.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${origin}/mcp/${profileName}`), {
          requestInit: { headers: { Authorization: `Bearer ${token(profileName)}` } },
        }),
      );
      const caps = client.getServerCapabilities() as Record<string, unknown>;
      const { tools } = await client.listTools();
      const instructions = client.getInstructions();
      await client.close();
      return { caps, tools, instructions };
    }

    it('tools, instructions and capabilities are unchanged by a publication, extension never announced', async () => {
      const before = { enabled: await catalogue(ENABLED), other: await catalogue(OTHER) };
      expect(before.enabled.tools.length).toBeGreaterThan(0);
      published();
      published({}, scope(OTHER));
      const after = { enabled: await catalogue(ENABLED), other: await catalogue(OTHER) };
      for (const key of ['enabled', 'other'] as const) {
        expect(after[key].tools).toEqual(before[key].tools);
        expect(after[key].instructions).toBe(before[key].instructions);
        expect(JSON.stringify(after[key].caps)).not.toContain(EXT);
        expect(after[key].caps.resources).toBeUndefined();
      }
      expect(after.other.instructions).toBe(
        buildMcpServerInstructions(state.serveProfiles[OTHER], OTHER, 'default'),
      );
    });
  });
});
