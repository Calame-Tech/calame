import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createApp } from '../../app.js';
import { AppState } from '../../state.js';
import { UserManager } from '../../user.js';
import { CalameDatabase } from '../../database.js';
import { AuditLog } from '../../audit.js';
import { createAdminSessionMiddleware, createSession } from '../../session.js';
import { registerProfileSkillsRoute } from '../profile-skills.js';
import { ProfileSkillStore, SKILL_LIMITS } from '../../profile-skills.js';
import { getRetrouverDecisionTemplate } from './fixtures/retrouver-decision-skill.js';
import { setupAdminAndGetCookie } from './helpers.js';

// The app's publish route follows the MCP runtime rule (Node >= 20): pin it as
// supported so this suite does not depend on the Node version running it; the
// unsupported case is tested explicitly with `runtimeSupported: false`.
vi.mock('../serve/skills-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../serve/skills-runtime.js')>()),
  SKILLS_RUNTIME_SUPPORTED: true,
}));

const RUNTIME_OK = {
  wired: true,
  publicationEnabled: true,
  publishable: true,
  unavailableReason: null,
};

// Fictitious data only.
const SKILL_MD = `---
name: resume-reunion
description: Résume une réunion fictive à partir des notes.
---

# Résumer une réunion

1. Cherche les notes de la réunion.
2. Résume les décisions.
`;

const MARKDOWN = {
  mode: 'markdown',
  slug: 'note-fictive',
  name: 'Note fictive',
  description: 'Une description de test.',
  instructions: '# Étapes\n\nFais quelque chose de fictif.',
};

/** A small Markdown skill naming the two document read tools. */
const RAG_READ = {
  ...MARKDOWN,
  slug: 'lecture-fictive',
  instructions: 'Cherche avec `rag_search`, puis ouvre la note avec rag_get_document.',
};

describe('profile skills admin API', () => {
  let app: ReturnType<typeof createApp>;
  let originalCwd: string;
  let tmpDir: string;
  let db: CalameDatabase;
  let state: AppState;
  let cookie: string;

  function seed(profiles: Record<string, unknown>, tenantId = 'default'): void {
    db.raw
      .prepare("INSERT OR REPLACE INTO profiles (key, data, tenant_id) VALUES ('main', ?, ?)")
      .run(JSON.stringify({ profiles }), tenantId);
  }

  function countRows(): number {
    return (db.raw.prepare('SELECT COUNT(*) AS n FROM profile_skills').get() as { n: number }).n;
  }

  function rowsSnapshot(): unknown[] {
    return db.raw.prepare('SELECT * FROM profile_skills ORDER BY id').all();
  }

  const base = (profile = 'docs') => `/api/profiles/${profile}/skills`;

  function create(body: unknown, profile = 'docs', tenant?: string) {
    const r = request(app).post(base(profile)).set('Cookie', cookie);
    if (tenant) r.set('X-Tenant-Id', tenant);
    return r.send(body as object);
  }

  beforeEach(async () => {
    originalCwd = process.cwd();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'calame-profile-skills-test-'));
    process.chdir(tmpDir);

    state = new AppState();
    db = new CalameDatabase(tmpDir);
    state.db = db;
    state.userManager = new UserManager(db);
    state.auditLog = new AuditLog(db);
    app = createApp(state);
    cookie = await setupAdminAndGetCookie(app);
    seed({ docs: { label: 'Docs' }, other: { label: 'Other' } });
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  describe('creation', () => {
    it('refuses the removed template mode like an unknown mode, creating nothing', async () => {
      const res = await create({ mode: 'template' }).expect(400);
      expect(res.body).toMatchObject({ success: false, code: 'skill_invalid', field: 'mode' });
      expect(countRows()).toBe(0);
    });

    it('creates a draft written in Markdown', async () => {
      const res = await create(MARKDOWN).expect(201);
      expect(res.body.skill).toMatchObject({
        slug: MARKDOWN.slug,
        name: MARKDOWN.name,
        description: MARKDOWN.description,
        instructions: MARKDOWN.instructions,
        status: 'draft',
        origin: 'markdown',
        tenantId: 'default',
        profileName: 'docs',
        publishedAt: null,
      });
      expect(res.body.runtime).toEqual(RUNTIME_OK);
    });

    it('creates a draft from an imported SKILL.md', async () => {
      const res = await create({
        mode: 'import',
        file: { filename: 'SKILL.md', content: SKILL_MD },
      }).expect(201);
      expect(res.body.skill).toMatchObject({
        slug: 'resume-reunion',
        name: 'Résumer une réunion',
        description: 'Résume une réunion fictive à partir des notes.',
        status: 'draft',
        origin: 'import',
      });
      expect(res.body.skill.instructions).toContain('Résume les décisions.');
    });

    it('creates a draft from free Markdown', async () => {
      const res = await create(MARKDOWN).expect(201);
      expect(res.body.skill).toMatchObject({
        slug: 'note-fictive',
        status: 'draft',
        origin: 'markdown',
      });
    });

    it('answers an explicit error for an import whose JSON body exceeds the default 100 KB', async () => {
      const content = SKILL_MD + '"'.repeat(60_000); // ~60 KB raw, ~120 KB once JSON-escaped
      expect(Buffer.byteLength(content)).toBeLessThan(SKILL_LIMITS.importMaxBytes);
      const res = await create({ mode: 'import', file: { filename: 'SKILL.md', content } }).expect(
        400,
      );
      expect(res.body).toMatchObject({ code: 'skill_too_long', field: 'instructions' });
      expect(countRows()).toBe(0);
    });

    it('ignores a status sent by the client: creation is always a draft', async () => {
      const res = await create({ ...MARKDOWN, status: 'published' }).expect(201);
      expect(res.body.skill.status).toBe('draft');
    });
  });

  describe('validation', () => {
    const invalid: Array<[string, unknown, number, string]> = [
      ['unknown mode', { mode: 'zip' }, 400, 'skill_invalid'],
      ['missing mode', {}, 400, 'skill_invalid'],
      ['bad slug', { ...MARKDOWN, slug: 'Bad Slug' }, 400, 'skill_slug_invalid'],
      ['leading hyphen', { ...MARKDOWN, slug: '-x' }, 400, 'skill_slug_invalid'],
      ['slug too long', { ...MARKDOWN, slug: 'a'.repeat(65) }, 400, 'skill_too_long'],
      ['empty name', { ...MARKDOWN, name: '  ' }, 400, 'skill_name_invalid'],
      ['multi-line name', { ...MARKDOWN, name: 'a\nb' }, 400, 'skill_name_invalid'],
      [
        'description too long',
        { ...MARKDOWN, description: 'x'.repeat(SKILL_LIMITS.descriptionMaxLength + 1) },
        400,
        'skill_too_long',
      ],
      [
        'instructions too long',
        { ...MARKDOWN, instructions: 'x'.repeat(SKILL_LIMITS.instructionsMaxLength + 1) },
        400,
        'skill_too_long',
      ],
      [
        'non-text instructions',
        { ...MARKDOWN, instructions: 42 },
        400,
        'skill_instructions_invalid',
      ],
      [
        'import with another filename',
        { mode: 'import', file: { filename: 'skill.zip', content: SKILL_MD } },
        400,
        'skill_import_invalid',
      ],
      [
        'import of several files',
        { mode: 'import', file: [{ filename: 'SKILL.md', content: SKILL_MD }] },
        400,
        'skill_import_invalid',
      ],
      [
        'import with binary content',
        { mode: 'import', file: { filename: 'SKILL.md', content: `${SKILL_MD}\u0000` } },
        400,
        'skill_import_invalid',
      ],
      [
        'import without frontmatter',
        { mode: 'import', file: { filename: 'SKILL.md', content: '# Titre\n\ntexte' } },
        400,
        'skill_import_invalid',
      ],
      [
        'import too large',
        {
          mode: 'import',
          file: {
            filename: 'SKILL.md',
            content: SKILL_MD + 'x'.repeat(SKILL_LIMITS.importMaxBytes),
          },
        },
        413,
        'skill_import_too_large',
      ],
    ];

    it.each(invalid)('refuses %s without creating a skill', async (_label, body, status, code) => {
      const res = await create(body).expect(status);
      expect(res.body).toMatchObject({ success: false, code });
      expect(typeof res.body.message).toBe('string');
      expect(countRows()).toBe(0);
    });

    it('refuses a duplicate slug in the same profile but allows it in another profile', async () => {
      await create(MARKDOWN).expect(201);
      const dup = await create({ ...MARKDOWN, name: 'Autre' }).expect(409);
      expect(dup.body).toMatchObject({ code: 'skill_slug_taken', field: 'slug' });
      await create(MARKDOWN, 'other').expect(201);
      // The `profiles` table holds one tenant blob at a time (singleton key).
      seed({ docs: { label: 'Docs Acme' } }, 'acme');
      await create(MARKDOWN, 'docs', 'acme').expect(201);
      expect(countRows()).toBe(3);
    });

    it('refuses a creation beyond the per-profile limit', async () => {
      for (let i = 0; i < SKILL_LIMITS.maxSkillsPerProfile; i++) {
        await create({ ...MARKDOWN, slug: `s-${i}` }).expect(201);
      }
      const res = await create({ ...MARKDOWN, slug: 'one-too-many' }).expect(409);
      expect(res.body.code).toBe('skill_limit_reached');
    });
  });

  describe('edition and persistence', () => {
    it('persists edits of the four fields and returns them on reload', async () => {
      const { body } = await create(MARKDOWN).expect(201);
      const id = body.skill.id as string;
      const edits = {
        slug: 'decision-fictive',
        name: 'Décision fictive',
        description: 'Description modifiée.',
        instructions: '# Nouvelles étapes\n\n- une',
      };
      const res = await request(app)
        .patch(`${base()}/${id}`)
        .set('Cookie', cookie)
        .send({ ...edits, status: 'published', tenantId: 'acme', profileName: 'other' })
        .expect(200);
      expect(res.body.skill).toMatchObject({ ...edits, status: 'draft', profileName: 'docs' });

      const reload = await request(app).get(`${base()}/${id}`).set('Cookie', cookie).expect(200);
      expect(reload.body.skill).toMatchObject({ ...edits, status: 'draft', tenantId: 'default' });
      const list = await request(app).get(base()).set('Cookie', cookie).expect(200);
      expect(list.body.skills).toHaveLength(1);
      expect(list.body.skills[0]).toMatchObject(edits);
      expect(list.body.limits).toEqual(SKILL_LIMITS);
      expect(list.body.runtime.wired).toBe(true);
    });

    it('refuses an invalid edit without altering the skill', async () => {
      const { body } = await create(MARKDOWN).expect(201);
      await create({ ...MARKDOWN, slug: 'deuxieme' }).expect(201);
      const before = rowsSnapshot();
      const id = body.skill.id as string;

      for (const [patch, status, code] of [
        [{ slug: 'Not Valid' }, 400, 'skill_slug_invalid'],
        [{ slug: 'deuxieme' }, 409, 'skill_slug_taken'],
        [{ name: '' }, 400, 'skill_name_invalid'],
        [
          { instructions: 'x'.repeat(SKILL_LIMITS.instructionsMaxLength + 1) },
          400,
          'skill_too_long',
        ],
        [{}, 400, 'skill_invalid'],
        [{ status: 'published' }, 400, 'skill_invalid'],
      ] as Array<[object, number, string]>) {
        const res = await request(app)
          .patch(`${base()}/${id}`)
          .set('Cookie', cookie)
          .send(patch)
          .expect(status);
        expect(res.body.code).toBe(code);
      }
      expect(rowsSnapshot()).toEqual(before);
    });

    it('audits skill changes without the skill text', async () => {
      const { body } = await create(MARKDOWN).expect(201);
      await request(app)
        .patch(`${base()}/${body.skill.id}`)
        .set('Cookie', cookie)
        .send({ instructions: 'Texte secret fictif' })
        .expect(200);
      const entries = state.auditLog!.getEntries().entries;
      expect(entries.map((e) => e.toolName)).toEqual(
        expect.arrayContaining(['profile.skill.created', 'profile.skill.updated']),
      );
      const dump = JSON.stringify(entries);
      expect(dump).not.toContain('Texte secret fictif');
      expect(dump).not.toContain(MARKDOWN.instructions);
    });
  });

  describe('authorization', () => {
    it('refuses every route without a session', async () => {
      const { body } = await create(MARKDOWN).expect(201);
      const id = body.skill.id as string;
      await request(app).get(base()).expect(401);
      await request(app).get(`${base()}/${id}`).expect(401);
      await request(app).post(base()).send(MARKDOWN).expect(401);
      await request(app).patch(`${base()}/${id}`).send({ name: 'X' }).expect(401);
      await request(app).post(`${base()}/${id}/publish`).expect(401);
      await request(app).post(`${base()}/${id}/disable`).expect(401);
      expect(countRows()).toBe(1);
    });

    it('refuses a non-admin user session', async () => {
      const { body } = await create(MARKDOWN).expect(201);
      const id = body.skill.id as string;
      const before = rowsSnapshot();
      const user = state.userManager!.createUser({
        name: 'Membre fictif',
        email: 'member-skills@example.test',
        role: 'user',
        profiles: [
          { profileName: 'docs', allowedTables: null, allowedTools: null, accessMode: 'mcp' },
        ],
      });
      const userCookie = `calame_session=${createSession(user.id)}`;
      await request(app).get(base()).set('Cookie', userCookie).expect(403);
      await request(app).get(`${base()}/${id}`).set('Cookie', userCookie).expect(403);
      await request(app).post(base()).set('Cookie', userCookie).send(MARKDOWN).expect(403);
      await request(app)
        .patch(`${base()}/${id}`)
        .set('Cookie', userCookie)
        .send({ name: 'X' })
        .expect(403);
      await request(app).post(`${base()}/${id}/publish`).set('Cookie', userCookie).expect(403);
      expect(rowsSnapshot()).toEqual(before);
    });

    it('answers 404 for an unknown profile without creating anything', async () => {
      await request(app).get(base('ghost')).set('Cookie', cookie).expect(404);
      await create(MARKDOWN, 'ghost').expect(404);
      expect(countRows()).toBe(0);
    });
  });

  describe('isolation between profiles and tenants', () => {
    it('never reads nor writes another profile’s skill', async () => {
      const { body } = await create(MARKDOWN, 'docs').expect(201);
      const id = body.skill.id as string;
      const before = rowsSnapshot();

      const list = await request(app).get(base('other')).set('Cookie', cookie).expect(200);
      expect(list.body.skills).toEqual([]);
      await request(app)
        .get(`${base('other')}/${id}`)
        .set('Cookie', cookie)
        .expect(404);
      const patch = await request(app)
        .patch(`${base('other')}/${id}`)
        .set('Cookie', cookie)
        .send({ name: 'Piraté' })
        .expect(404);
      expect(patch.body.code).toBe('skill_not_found');
      await request(app)
        .post(`${base('other')}/${id}/publish`)
        .set('Cookie', cookie)
        .expect(404);
      expect(rowsSnapshot()).toEqual(before);
    });

    it('never reads nor writes another tenant’s skill, even with the same profile name', async () => {
      const { body } = await create(MARKDOWN, 'docs').expect(201);
      const id = body.skill.id as string;
      const before = rowsSnapshot();
      const asAcme = <T extends { set: (k: string, v: string) => T }>(r: T) =>
        r.set('Cookie', cookie).set('X-Tenant-Id', 'acme');

      // `acme` has no profile blob: its profile "docs" does not exist.
      await asAcme(request(app).get(base())).expect(404);
      await asAcme(request(app).patch(`${base()}/${id}`))
        .send({ name: 'Piraté' })
        .expect(404);

      // The `profiles` table holds one tenant blob at a time (singleton key):
      // give `acme` its own profile "docs" — the default tenant's skill must
      // still be invisible and untouchable from `acme`.
      seed({ docs: { label: 'Docs Acme' } }, 'acme');
      const list = await asAcme(request(app).get(base())).expect(200);
      expect(list.body.skills).toEqual([]);
      await asAcme(request(app).get(`${base()}/${id}`)).expect(404);
      const patch = await asAcme(request(app).patch(`${base()}/${id}`))
        .send({ name: 'Piraté' })
        .expect(404);
      expect(patch.body.code).toBe('skill_not_found');
      await asAcme(request(app).post(`${base()}/${id}/disable`)).expect(404);
      expect(rowsSnapshot()).toEqual(before);

      // Same slug allowed in the other tenant, and invisible to the default tenant.
      const acme = await create(MARKDOWN, 'docs', 'acme').expect(201);
      expect(acme.body.skill.tenantId).toBe('acme');
      seed({ docs: { label: 'Docs' }, other: { label: 'Other' } });
      const own = await request(app).get(base()).set('Cookie', cookie).expect(200);
      expect(own.body.skills.map((s: { id: string }) => s.id)).toEqual([id]);
      await request(app).get(`${base()}/${acme.body.skill.id}`).set('Cookie', cookie).expect(404);
      await request(app)
        .patch(`${base()}/${acme.body.skill.id}`)
        .set('Cookie', cookie)
        .send({ name: 'Piraté' })
        .expect(404);
      expect(
        (
          db.raw
            .prepare('SELECT name FROM profile_skills WHERE id = ?')
            .get(acme.body.skill.id) as {
            name: string;
          }
        ).name,
      ).toBe(MARKDOWN.name);
    });
  });

  describe('draft / published distinction', () => {
    it('saving a draft never publishes it', async () => {
      const { body } = await create(MARKDOWN).expect(201);
      await request(app)
        .patch(`${base()}/${body.skill.id}`)
        .set('Cookie', cookie)
        .send({ name: 'Encore un brouillon' })
        .expect(200);
      const list = await request(app).get(base()).set('Cookie', cookie).expect(200);
      expect(list.body.skills.map((s: { status: string }) => s.status)).toEqual(['draft']);
      expect(list.body.skills[0].publishedAt).toBeNull();
    });

    it('refuses publish / disable when publication is not enabled, without changing the skill', async () => {
      // Isolated app registered without the option — the production app enables it.
      const off = express();
      off.use(express.json());
      off.use('/api', createAdminSessionMiddleware(state.userManager!));
      registerProfileSkillsRoute(off, state);

      const { body } = await create(MARKDOWN).expect(201);
      const before = rowsSnapshot();
      for (const action of ['publish', 'disable']) {
        const res = await request(off)
          .post(`${base()}/${body.skill.id}/${action}`)
          .set('Cookie', cookie)
          .expect(409);
        expect(res.body.success).toBe(false);
        expect(res.body.code).toBe('skill_publication_unavailable');
      }
      expect(rowsSnapshot()).toEqual(before);
    });

    it('refuses publish on an open (unauthenticated) profile, keeps drafts editable, allows disable', async () => {
      seed({ docs: { label: 'Docs' }, open: { label: 'Open', authMode: 'open' } });
      const list = await request(app).get(base('open')).set('Cookie', cookie).expect(200);
      expect(list.body.runtime).toEqual({
        wired: true,
        publicationEnabled: true,
        publishable: false,
        unavailableReason: 'profile_unauthenticated',
      });

      // Drafts remain creatable and editable.
      const { body } = await create(MARKDOWN, 'open').expect(201);
      const id = body.skill.id as string;
      await request(app)
        .patch(`${base('open')}/${id}`)
        .set('Cookie', cookie)
        .send({ name: 'Révisé' })
        .expect(200);

      const before = rowsSnapshot();
      const res = await request(app)
        .post(`${base('open')}/${id}/publish`)
        .set('Cookie', cookie)
        .expect(409);
      expect(res.body).toMatchObject({
        success: false,
        code: 'skill_publication_unavailable',
        reason: 'profile_unauthenticated',
      });
      expect(rowsSnapshot()).toEqual(before);
      const reloaded = await request(app)
        .get(`${base('open')}/${id}`)
        .set('Cookie', cookie);
      expect(reloaded.body.skill.status).toBe('draft');

      // A skill published before the profile became open can still be withdrawn.
      db.raw.prepare("UPDATE profile_skills SET status = 'published' WHERE id = ?").run(id);
      const dis = await request(app)
        .post(`${base('open')}/${id}/disable`)
        .set('Cookie', cookie)
        .expect(200);
      expect(dis.body.skill.status).toBe('disabled');

      // An authenticated profile (authMode unset = token) stays publishable.
      const docs = await request(app).get(base()).set('Cookie', cookie).expect(200);
      expect(docs.body.runtime).toEqual(RUNTIME_OK);
    });

    it('refuses publish when the MCP skills runtime is unsupported (Node < 20)', async () => {
      const node18 = express();
      node18.use(express.json());
      node18.use('/api', createAdminSessionMiddleware(state.userManager!));
      registerProfileSkillsRoute(node18, state, {
        publicationEnabled: true,
        runtimeSupported: false,
      });

      const list = await request(node18).get(base()).set('Cookie', cookie).expect(200);
      expect(list.body.runtime).toMatchObject({
        publishable: false,
        unavailableReason: 'node_unsupported',
      });
      const created = await request(node18)
        .post(base())
        .set('Cookie', cookie)
        .send(MARKDOWN)
        .expect(201);
      expect(created.body.skill.status).toBe('draft');
      const before = rowsSnapshot();
      const res = await request(node18)
        .post(`${base()}/${created.body.skill.id}/publish`)
        .set('Cookie', cookie)
        .expect(409);
      expect(res.body).toMatchObject({
        success: false,
        code: 'skill_publication_unavailable',
        reason: 'node_unsupported',
      });
      expect(rowsSnapshot()).toEqual(before);
    });

    it('still reads, edits and publishes a stored skill of the legacy template origin', async () => {
      const legacy = new ProfileSkillStore(db).create(
        { tenantId: 'default', profileName: 'docs' },
        getRetrouverDecisionTemplate(),
        'template',
      );
      if (!legacy.ok) throw new Error(legacy.message);
      const id = legacy.value.id;

      const list = await request(app).get(base()).set('Cookie', cookie).expect(200);
      expect(list.body.skills).toHaveLength(1);
      expect(list.body.skills[0]).toMatchObject({ id, origin: 'template', status: 'draft' });
      const one = await request(app).get(`${base()}/${id}`).set('Cookie', cookie).expect(200);
      expect(one.body.skill).toMatchObject({ slug: 'retrouver-decision', origin: 'template' });

      const edited = await request(app)
        .patch(`${base()}/${id}`)
        .set('Cookie', cookie)
        .send({ name: 'Décision fictive' })
        .expect(200);
      expect(edited.body.skill).toMatchObject({ name: 'Décision fictive', origin: 'template' });

      const published = await request(app)
        .post(`${base()}/${id}/publish`)
        .set('Cookie', cookie)
        .expect(200);
      expect(published.body.skill).toMatchObject({ status: 'published', origin: 'template' });
      const reload = await request(app).get(`${base()}/${id}`).set('Cookie', cookie).expect(200);
      expect(reload.body.skill).toMatchObject({ status: 'published', name: 'Décision fictive' });
    });

    it('publishes, disables and puts an edited published skill back to draft, persistently', async () => {
      const { body } = await create(MARKDOWN).expect(201);
      const id = body.skill.id as string;
      const url = (a: string, profile = 'docs') => `/api/profiles/${profile}/skills/${id}/${a}`;
      const reload = async () =>
        (await request(app).get(`${base()}/${id}`).set('Cookie', cookie).expect(200)).body
          .skill as { status: string; publishedAt: string | null; disabledAt: string | null };

      // Refusals answer an error and leave the skill untouched.
      const bad = await request(app).post(url('disable')).set('Cookie', cookie).expect(409);
      expect(bad.body).toMatchObject({ success: false, code: 'skill_transition_invalid' });
      await request(app).post(url('publish', 'other')).set('Cookie', cookie).expect(404);
      await request(app)
        .post(url('publish'))
        .set('Cookie', cookie)
        .set('X-Tenant-Id', 'acme')
        .expect(404);
      expect((await reload()).status).toBe('draft');

      const pub = await request(app).post(url('publish')).set('Cookie', cookie).expect(200);
      expect(pub.body.skill.status).toBe('published');
      expect(pub.body.skill.publishedAt).toEqual(expect.any(String));
      expect(pub.body.runtime).toEqual(RUNTIME_OK);
      expect(await reload()).toMatchObject({ status: 'published' });
      const again = await request(app).post(url('publish')).set('Cookie', cookie).expect(409);
      expect(again.body.code).toBe('skill_transition_invalid');

      const dis = await request(app).post(url('disable')).set('Cookie', cookie).expect(200);
      expect(dis.body.skill.status).toBe('disabled');
      expect(await reload()).toMatchObject({ status: 'disabled', disabledAt: expect.any(String) });

      // Re-publish, then a real edit of the published skill brings it back to draft.
      await request(app).post(url('publish')).set('Cookie', cookie).expect(200);
      const edit = await request(app)
        .patch(`${base()}/${id}`)
        .set('Cookie', cookie)
        .send({ name: 'Révisé' })
        .expect(200);
      expect(edit.body.skill.status).toBe('draft');
      expect(await reload()).toMatchObject({ status: 'draft' });

      const list = await request(app).get(base()).set('Cookie', cookie).expect(200);
      expect(list.body.skills.map((s: { status: string }) => s.status)).toEqual(['draft']);
    });

    it('audits publication and deactivation without the skill text', async () => {
      const { body } = await create(MARKDOWN).expect(201);
      const id = body.skill.id as string;
      await request(app).post(`${base()}/${id}/publish`).set('Cookie', cookie).expect(200);
      await request(app).post(`${base()}/${id}/disable`).set('Cookie', cookie).expect(200);
      const entries = state.auditLog!.getEntries().entries;
      expect(entries.map((e) => e.toolName)).toEqual(
        expect.arrayContaining(['profile.skill.published', 'profile.skill.disabled']),
      );
      expect(JSON.stringify(entries)).not.toContain(MARKDOWN.instructions);
    });
  });

  describe('required tools versus the profile’s effective rights', () => {
    const docScope = {
      kind: 'document',
      mode: 'allowAll',
      allowedFolders: [],
      allowedDocuments: [],
    };

    function seedSource(id: string, type = 'local', tenantId = 'default', deletedAt?: string) {
      db.raw.exec(`CREATE TABLE IF NOT EXISTS rag_sources (
        id TEXT PRIMARY KEY, type TEXT, name TEXT, config_encrypted TEXT,
        tenant_id TEXT NOT NULL DEFAULT 'default', deleted_at TEXT
      )`);
      db.raw
        .prepare(
          'INSERT INTO rag_sources (id, type, name, config_encrypted, tenant_id, deleted_at) VALUES (?,?,?,?,?,?)',
        )
        .run(id, type, id, '{}', tenantId, deletedAt ?? null);
    }

    async function listAccess(profile = 'docs') {
      const res = await request(app).get(base(profile)).set('Cookie', cookie).expect(200);
      return res.body as {
        skills: Array<{ requiredTools: string[]; missingTools: string[] }>;
        toolAccess: { checkedTools: string[]; availableTools: string[] };
      };
    }

    it('flags rag_search / rag_get_document as missing on a profile without document source', async () => {
      await create(RAG_READ).expect(201);
      const body = await listAccess();
      expect(body.toolAccess.availableTools).toEqual([]);
      expect(body.skills[0].requiredTools).toEqual(['rag_search', 'rag_get_document']);
      expect(body.skills[0].missingTools).toEqual(['rag_search', 'rag_get_document']);
    });

    it('reports no missing read tool when the profile has a live document source', async () => {
      seedSource('vault');
      seed({ docs: { label: 'Docs', sources: ['vault'], scopes: { vault: docScope } } });
      await create(RAG_READ).expect(201);
      const body = await listAccess();
      expect(body.toolAccess.availableTools).toContain('rag_search');
      expect(body.toolAccess.availableTools).not.toContain('rag_write_document');
      expect(body.skills[0].missingTools).toEqual([]);
    });

    it('keeps write tools missing unless documentWrite targets a local source of the profile', async () => {
      seedSource('vault');
      const write = { ...MARKDOWN, instructions: 'Utilise `rag_append_note` puis rag_search.' };
      seed({ docs: { label: 'Docs', sources: ['vault'], scopes: { vault: docScope } } });
      await create(write).expect(201);
      expect((await listAccess()).skills[0].missingTools).toEqual(['rag_append_note']);

      seed({
        docs: {
          label: 'Docs',
          sources: ['vault'],
          scopes: { vault: docScope },
          documentWrite: { enabled: true, sources: { vault: {} } },
        },
      });
      const body = await listAccess();
      expect(body.skills[0].missingTools).toEqual([]);
      expect(body.toolAccess.availableTools).toContain('rag_append_note');
    });

    it('never counts another tenant’s or a deleted source as a right', async () => {
      seedSource('foreign', 'local', 'acme');
      seedSource('gone', 'local', 'default', '2026-01-01T00:00:00Z');
      seed({
        docs: {
          label: 'Docs',
          sources: ['foreign', 'gone'],
          scopes: { foreign: docScope, gone: docScope },
          documentWrite: { enabled: true, sources: { foreign: {}, gone: {} } },
        },
      });
      await create(RAG_READ).expect(201);
      const body = await listAccess();
      expect(body.toolAccess.availableTools).toEqual([]);
      expect(body.skills[0].missingTools).toEqual(['rag_search', 'rag_get_document']);
    });

    it('reading the check never changes the profile’s rights', async () => {
      seed({ docs: { label: 'Docs' } });
      const before = db.raw.prepare('SELECT data FROM profiles').all();
      const { body } = await create(RAG_READ).expect(201);
      const one = await request(app)
        .get(`${base()}/${body.skill.id}`)
        .set('Cookie', cookie)
        .expect(200);
      expect(one.body.skill.missingTools).toEqual(['rag_search', 'rag_get_document']);
      expect(one.body.toolAccess.availableTools).toEqual([]);
      expect(db.raw.prepare('SELECT data FROM profiles').all()).toEqual(before);
    });
  });
});
