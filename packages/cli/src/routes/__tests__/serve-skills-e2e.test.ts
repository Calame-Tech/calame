/**
 * End-to-end check of MCP Skills V1 on one `createApp` server (CALAME-17):
 * a skill is published through the admin API, then a standard v2 MCP client
 * opens a new connection on the profile's endpoint, negotiates SEP-2640,
 * lists and reads the real stored skill, compares `tools/list` before and
 * after, and sees the skill withdrawn after a disable or an edit (back to
 * draft) — without restart nor per-profile server setting.
 *
 * Fixtures only: a throwaway data directory (internal SQLite and demo source),
 * a throwaway admin account and token, a fictitious profile and skill.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import Database from 'better-sqlite3';
import { SQLiteConnector } from '@calame/connectors';
import type { ServeProfile } from '@calame/core';
import { createApp } from '../../app.js';
import { AppState } from '../../state.js';
import { CalameDatabase } from '../../database.js';
import { UserManager } from '../../user.js';
import { AuditLog } from '../../audit.js';
import { TokenManager } from '../../token.js';
import { SKILLS_RUNTIME_SUPPORTED, toSkillMarkdown } from '../serve/skills-runtime.js';
import type { ProfileSkill } from '../../profile-skills.js';
import { setupAdminAndGetCookie } from './helpers.js';

const MODERN = '2026-07-28';
const PROFILE = 'docs-e2e';

const SKILL = {
  mode: 'markdown',
  slug: 'synthese-e2e',
  name: 'Synthèse E2E',
  description: 'Résumer un dossier fictif de bout en bout.',
  instructions: '# Synthèse E2E\n\n1. Chercher les éléments fictifs.\n2. Citer mot pour mot.',
};

describe.skipIf(!SKILLS_RUNTIME_SUPPORTED)(
  'MCP Skills V1 end to end (admin API → SEP-2640)',
  () => {
    let originalCwd: string;
    let dir: string;
    let db: CalameDatabase;
    let state: AppState;
    let app: ReturnType<typeof createApp>;
    let cookie: string;
    let listener: Server;
    let origin: string;
    let bearer: string;

    beforeEach(async () => {
      originalCwd = process.cwd();
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'calame-skills-e2e-'));
      process.chdir(dir);
      db = new CalameDatabase(dir);
      state = new AppState();
      state.db = db;
      state.userManager = new UserManager(db);
      state.auditLog = new AuditLog(db);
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
      const profile = {
        name: PROFILE,
        label: 'Docs E2E',
        authMode: 'token',
        sources: ['default'],
        scopes: { default: { kind: 'relational', selectedTables: { main: ['items'] } } },
        aiInstructions: 'Consignes fictives E2E.',
      } as ServeProfile;
      state.serveProfiles = { [PROFILE]: profile };
      state.activeProfileNames.add(PROFILE);
      db.raw
        .prepare(
          "INSERT OR REPLACE INTO profiles (key, data, tenant_id) VALUES ('main', ?, 'default')",
        )
        .run(JSON.stringify({ profiles: { [PROFILE]: profile } }));

      app = createApp(state);
      cookie = await setupAdminAndGetCookie(app);
      bearer = state.tokenManager.generateToken(PROFILE, 'fixture', 'default')._plaintextToken;
      listener = await new Promise<Server>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      origin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      process.chdir(originalCwd);
      db.close();
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    });

    const admin = (p = '') => `/api/profiles/${PROFILE}/skills${p}`;

    /** A new standard v2 MCP connection on the profile's endpoint. */
    async function connect() {
      const { Client, StreamableHTTPClientTransport } =
        await import('@modelcontextprotocol/client');
      const { SkillsClient } = await import('@modelcontextprotocol/client/ext/skills');
      const client = new Client(
        { name: 'e2e-client', version: '1.0.0' },
        { versionNegotiation: { mode: { pin: MODERN } } },
      );
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${origin}/mcp/${PROFILE}`), {
          requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
        }),
      );
      return { client, skills: new SkillsClient(client) };
    }

    it('publish via the admin API, discover/read on a new connection, withdraw on disable and edit', async () => {
      // Before: no published skill, tools snapshot.
      const first = await connect();
      expect(first.skills.supported).toBe(true);
      expect((await first.skills.list()).skills).toEqual([]);
      const toolsBefore = (await first.client.listTools()).tools;
      expect(toolsBefore.length).toBeGreaterThan(0);
      await first.client.close();

      // Admin: create a draft (not served), then publish it.
      const created = await request(app)
        .post(admin())
        .set('Cookie', cookie)
        .send(SKILL)
        .expect(201);
      const id = (created.body.skill as ProfileSkill).id;
      expect(created.body.skill.status).toBe('draft');
      const draftConn = await connect();
      expect((await draftConn.skills.list()).skills).toEqual([]);
      await draftConn.client.close();

      const pub = await request(app)
        .post(admin(`/${id}/publish`))
        .set('Cookie', cookie)
        .expect(200);
      const skill = pub.body.skill as ProfileSkill;
      expect(skill.status).toBe('published');
      // Persisted: a reload of the list shows « published ».
      const reloaded = await request(app).get(admin()).set('Cookie', cookie).expect(200);
      expect(reloaded.body.skills[0].status).toBe('published');

      // New connection (no restart): the real stored skill, exact content.
      const conn = await connect();
      const listing = await conn.skills.list();
      expect(listing.skills.map((s) => s.frontmatter)).toEqual([
        { name: SKILL.slug, description: SKILL.description },
      ]);
      const read = await conn.skills.read(listing.skills[0]);
      expect(read.verified).toBe(true);
      expect(read.text).toBe(toSkillMarkdown(skill));
      expect(read.text).toContain(SKILL.instructions);
      // Same identity, same tools.
      expect((await conn.client.listTools()).tools).toEqual(toolsBefore);

      // Disable via the admin API: withdrawn on the already-open connection.
      await request(app)
        .post(admin(`/${id}/disable`))
        .set('Cookie', cookie)
        .expect(200)
        .expect((r) => expect(r.body.skill.status).toBe('disabled'));
      expect((await conn.skills.list()).skills).toEqual([]);
      await expect(conn.skills.read(listing.skills[0])).rejects.toThrow();
      // A second disable is refused, not reported as a success.
      const refused = await request(app)
        .post(admin(`/${id}/disable`))
        .set('Cookie', cookie);
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ success: false, code: 'skill_transition_invalid' });

      // Republish, then a real edit puts it back to draft and withdraws it.
      await request(app)
        .post(admin(`/${id}/publish`))
        .set('Cookie', cookie)
        .expect(200);
      expect((await conn.skills.list()).skills).toHaveLength(1);
      const edited = await request(app)
        .patch(admin(`/${id}`))
        .set('Cookie', cookie)
        .send({ description: 'Description modifiée.' })
        .expect(200);
      expect(edited.body.skill.status).toBe('draft');
      expect((await conn.skills.list()).skills).toEqual([]);
      await expect(conn.skills.read(listing.skills[0])).rejects.toThrow();
      expect((await conn.client.listTools()).tools).toEqual(toolsBefore);
      await conn.client.close();

      const after = await request(app).get(admin()).set('Cookie', cookie).expect(200);
      expect(after.body.skills[0].status).toBe('draft');
    });
  },
);
