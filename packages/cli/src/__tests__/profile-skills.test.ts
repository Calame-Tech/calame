import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { CalameDatabase } from '../database.js';
import { getRetrouverDecisionTemplate } from '../routes/__tests__/fixtures/retrouver-decision-skill.js';
import {
  ProfileSkillStore,
  SKILL_LIMITS,
  nextSkillStatus,
  parseSkillImport,
  parseSkillMarkdown,
  validateSkillContent,
  validateSkillPatch,
  validateSkillSlug,
  type SkillScope,
} from '../profile-skills.js';

const VALID = {
  slug: 'resumer-reunion',
  name: 'Résumer une réunion',
  description: 'Résume un compte rendu fictif.',
  instructions: '# Résumer\n\n1. Lire la note.\n2. Résumer.',
};

const SKILL_MD = [
  '---',
  'name: resumer-reunion',
  'description: Résume un compte rendu fictif.',
  '---',
  '',
  '# Résumer une réunion',
  '',
  'Utilise `rag_search` puis résume.',
  '',
].join('\n');

describe('validateSkillSlug', () => {
  it.each(['a', 'retrouver-decision', 'skill-2', '9lives'])('accepts %s', (slug) => {
    expect(validateSkillSlug(slug)).toEqual({ ok: true, value: slug });
  });

  it.each([
    '',
    '  ',
    'Upper',
    'with space',
    '-lead',
    'trail-',
    'double--dash',
    'é',
    'a_b',
    '../x',
    42,
  ])('rejects %j', (slug) => {
    const res = validateSkillSlug(slug);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.field).toBe('slug');
  });

  it('enforces the length limit', () => {
    expect(validateSkillSlug('a'.repeat(SKILL_LIMITS.slugMaxLength)).ok).toBe(true);
    const res = validateSkillSlug('a'.repeat(SKILL_LIMITS.slugMaxLength + 1));
    expect(res).toMatchObject({ ok: false, code: 'skill_too_long', field: 'slug' });
  });
});

describe('validateSkillContent / validateSkillPatch', () => {
  it('trims and accepts valid content', () => {
    const res = validateSkillContent({ ...VALID, name: `  ${VALID.name}  ` });
    expect(res).toEqual({ ok: true, value: VALID });
  });

  it('rejects non-objects and missing fields', () => {
    expect(validateSkillContent(null)).toMatchObject({ ok: false, code: 'skill_invalid' });
    expect(validateSkillContent([VALID])).toMatchObject({ ok: false, code: 'skill_invalid' });
    expect(validateSkillContent({ ...VALID, description: '' })).toMatchObject({
      ok: false,
      code: 'skill_description_invalid',
    });
    expect(validateSkillContent({ ...VALID, instructions: 12 })).toMatchObject({
      ok: false,
      code: 'skill_instructions_invalid',
    });
  });

  it('rejects multi-line names and control characters', () => {
    expect(validateSkillContent({ ...VALID, name: 'a\nb' })).toMatchObject({
      ok: false,
      code: 'skill_name_invalid',
    });
    expect(validateSkillContent({ ...VALID, instructions: 'a\u0000b' })).toMatchObject({
      ok: false,
      code: 'skill_instructions_invalid',
    });
  });

  it.each([
    ['name', SKILL_LIMITS.nameMaxLength],
    ['description', SKILL_LIMITS.descriptionMaxLength],
    ['instructions', SKILL_LIMITS.instructionsMaxLength],
  ] as const)('enforces the %s limit (%d)', (field, max) => {
    expect(validateSkillContent({ ...VALID, [field]: 'x'.repeat(max) }).ok).toBe(true);
    expect(validateSkillContent({ ...VALID, [field]: 'x'.repeat(max + 1) })).toMatchObject({
      ok: false,
      code: 'skill_too_long',
      field,
    });
  });

  it('validates only the provided fields of a patch', () => {
    expect(validateSkillPatch({ name: 'Nouveau' })).toEqual({
      ok: true,
      value: { name: 'Nouveau' },
    });
    expect(validateSkillPatch({})).toMatchObject({ ok: false, code: 'skill_invalid' });
    expect(validateSkillPatch({ slug: 'Bad Slug' })).toMatchObject({
      ok: false,
      code: 'skill_slug_invalid',
    });
  });
});

describe('SKILL.md import', () => {
  it('parses frontmatter, heading and body', () => {
    expect(parseSkillImport({ filename: 'SKILL.md', content: SKILL_MD })).toEqual({
      ok: true,
      value: {
        slug: 'resumer-reunion',
        name: 'Résumer une réunion',
        description: 'Résume un compte rendu fictif.',
        instructions: '# Résumer une réunion\n\nUtilise `rag_search` puis résume.',
      },
    });
  });

  it('falls back to the slug when the body has no heading, and accepts CRLF + BOM', () => {
    const md = '\uFEFF---\r\nname: sans-titre\r\ndescription: Desc\r\n---\r\nCorps du skill.\r\n';
    expect(parseSkillMarkdown(md)).toMatchObject({
      ok: true,
      value: { slug: 'sans-titre', name: 'sans-titre', instructions: 'Corps du skill.' },
    });
  });

  it.each([
    ['an array of files', [{ filename: 'SKILL.md', content: SKILL_MD }]],
    [
      'two files in one array',
      [
        { filename: 'SKILL.md', content: SKILL_MD },
        { filename: 'script.sh', content: 'echo' },
      ],
    ],
    ['another file name', { filename: 'skill.md', content: SKILL_MD }],
    ['a path', { filename: 'dir/SKILL.md', content: SKILL_MD }],
    ['a zip', { filename: 'skill.zip', content: 'PK\u0003\u0004' }],
    ['non-text content', { filename: 'SKILL.md', content: { bytes: [1, 2] } }],
    ['binary content', { filename: 'SKILL.md', content: `---\nname: a\n---\n\u0000` }],
    ['no frontmatter', { filename: 'SKILL.md', content: '# Titre\n\nCorps' }],
    ['invalid YAML', { filename: 'SKILL.md', content: '---\nname: [a\n---\nCorps' }],
    ['scalar frontmatter', { filename: 'SKILL.md', content: '---\njust text\n---\nCorps' }],
    ['null', null],
  ])('rejects %s', (_label, input) => {
    const res = parseSkillImport(input);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('skill_import_invalid');
  });

  it('rejects a frontmatter with an invalid slug or a missing description', () => {
    expect(
      parseSkillImport({
        filename: 'SKILL.md',
        content: SKILL_MD.replace('resumer-reunion', 'Bad Name'),
      }),
    ).toMatchObject({ ok: false, code: 'skill_slug_invalid' });
    expect(
      parseSkillImport({
        filename: 'SKILL.md',
        content: SKILL_MD.replace('description: Résume un compte rendu fictif.\n', ''),
      }),
    ).toMatchObject({ ok: false, code: 'skill_description_invalid' });
  });

  it('rejects an oversized file before parsing it', () => {
    const content = SKILL_MD + 'x'.repeat(SKILL_LIMITS.importMaxBytes);
    expect(parseSkillImport({ filename: 'SKILL.md', content })).toMatchObject({
      ok: false,
      code: 'skill_import_too_large',
    });
  });

  it('parses the former « Retrouver une décision » model (fixture)', () => {
    const t = getRetrouverDecisionTemplate();
    expect(t.slug).toBe('retrouver-decision');
    expect(t.name).toBe('Retrouver une décision et la sourcer');
    expect(t.description).toContain('rag_search');
    expect(t.instructions.startsWith('# Retrouver une décision et la sourcer')).toBe(true);
    expect(t.instructions).not.toContain('---\nname:');
  });
});

describe('nextSkillStatus', () => {
  it('allows publish from draft/disabled and disable from published only', () => {
    expect(nextSkillStatus('draft', 'publish')).toEqual({ ok: true, value: 'published' });
    expect(nextSkillStatus('disabled', 'publish')).toEqual({ ok: true, value: 'published' });
    expect(nextSkillStatus('published', 'disable')).toEqual({ ok: true, value: 'disabled' });
    expect(nextSkillStatus('published', 'publish').ok).toBe(false);
    expect(nextSkillStatus('draft', 'disable').ok).toBe(false);
    expect(nextSkillStatus('disabled', 'disable').ok).toBe(false);
    expect(nextSkillStatus('draft', 'delete' as never)).toMatchObject({
      ok: false,
      code: 'skill_transition_invalid',
    });
  });
});

describe('ProfileSkillStore (migration v20)', () => {
  let tmpDir: string;
  let db: CalameDatabase;
  let store: ProfileSkillStore;
  const A: SkillScope = { tenantId: 'default', profileName: 'fictif-a' };
  const B: SkillScope = { tenantId: 'default', profileName: 'fictif-b' };
  const OTHER_TENANT: SkillScope = { tenantId: 'tenant-x', profileName: 'fictif-a' };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calame-skills-test-'));
    db = new CalameDatabase(tmpDir);
    store = new ProfileSkillStore(db);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('creates the profile_skills table with the status constraint', () => {
    expect(db.getSchemaVersion()).toBe(20);
    expect(() =>
      db.raw
        .prepare(
          `INSERT INTO profile_skills (id, profile_name, slug, name, description, instructions,
             status, origin, created_at, updated_at) VALUES ('x','p','s','n','d','i','live','markdown','t','t')`,
        )
        .run(),
    ).toThrow();
  });

  it('creates drafts only, and persists them across store instances', () => {
    const res = store.create(A, VALID, 'markdown');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toMatchObject({ ...VALID, status: 'draft', origin: 'markdown', ...A });
    expect(res.value.publishedAt).toBeNull();
    expect(store.listPublished(A)).toEqual([]);

    const reopened = new ProfileSkillStore(db);
    expect(reopened.get(A, res.value.id)).toEqual(res.value);
    expect(reopened.list(A)).toHaveLength(1);
  });

  it('still stores the legacy template origin, and creates from an import', () => {
    const t = store.create(A, getRetrouverDecisionTemplate(), 'template');
    const imported = parseSkillImport({ filename: 'SKILL.md', content: SKILL_MD });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    const i = store.create(A, imported.value, 'import');
    expect(t).toMatchObject({ ok: true, value: { slug: 'retrouver-decision', status: 'draft' } });
    expect(i).toMatchObject({ ok: true, value: { slug: 'resumer-reunion', origin: 'import' } });
  });

  it('refuses invalid input or an unknown origin without writing anything', () => {
    expect(store.create(A, { ...VALID, slug: 'Bad' }, 'markdown').ok).toBe(false);
    expect(store.create(A, VALID, 'zip' as never)).toMatchObject({
      ok: false,
      code: 'skill_invalid',
    });
    expect(store.list(A)).toEqual([]);
  });

  it('enforces slug uniqueness within a profile only', () => {
    expect(store.create(A, VALID, 'markdown').ok).toBe(true);
    expect(store.create(A, { ...VALID, name: 'Autre' }, 'markdown')).toMatchObject({
      ok: false,
      code: 'skill_slug_taken',
      field: 'slug',
    });
    expect(store.create(B, VALID, 'markdown').ok).toBe(true);
    expect(store.create(OTHER_TENANT, VALID, 'markdown').ok).toBe(true);
    expect(store.list(A)).toHaveLength(1);
  });

  it('caps the number of skills per profile', () => {
    for (let i = 0; i < SKILL_LIMITS.maxSkillsPerProfile; i++) {
      expect(store.create(A, { ...VALID, slug: `s-${i}` }, 'markdown').ok).toBe(true);
    }
    expect(store.create(A, { ...VALID, slug: 'one-more' }, 'markdown')).toMatchObject({
      ok: false,
      code: 'skill_limit_reached',
    });
    expect(store.create(B, VALID, 'markdown').ok).toBe(true);
  });

  it('updates the four fields and persists them', () => {
    const created = store.create(A, VALID, 'markdown');
    if (!created.ok) throw new Error('setup');
    const patch = {
      slug: 'nouveau-slug',
      name: 'Nouveau nom',
      description: 'Nouvelle description',
      instructions: 'Nouvelles instructions',
    };
    expect(store.update(A, created.value.id, patch)).toMatchObject({ ok: true, value: patch });
    expect(new ProfileSkillStore(db).get(A, created.value.id)).toMatchObject(patch);
  });

  it('refuses an invalid or conflicting update without altering the skill', () => {
    const first = store.create(A, VALID, 'markdown');
    const second = store.create(A, { ...VALID, slug: 'autre' }, 'markdown');
    if (!first.ok || !second.ok) throw new Error('setup');
    expect(store.update(A, second.value.id, { slug: VALID.slug, name: 'X' })).toMatchObject({
      ok: false,
      code: 'skill_slug_taken',
    });
    expect(store.update(A, second.value.id, { name: 'x'.repeat(500) })).toMatchObject({
      ok: false,
      code: 'skill_too_long',
    });
    expect(store.get(A, second.value.id)).toEqual(second.value);
  });

  it('isolates profiles and tenants on read, update and transition', () => {
    const created = store.create(A, VALID, 'markdown');
    if (!created.ok) throw new Error('setup');
    const id = created.value.id;
    for (const scope of [B, OTHER_TENANT]) {
      expect(store.get(scope, id)).toBeNull();
      expect(store.list(scope)).toEqual([]);
      expect(store.update(scope, id, { name: 'Pirate' })).toMatchObject({
        ok: false,
        code: 'skill_not_found',
      });
      expect(store.transition(scope, id, 'publish')).toMatchObject({
        ok: false,
        code: 'skill_not_found',
      });
    }
    expect(store.get(A, id)).toEqual(created.value);
  });

  it('applies publish/disable transitions and selects published skills per profile', () => {
    const created = store.create(A, VALID, 'markdown');
    store.create(A, { ...VALID, slug: 'reste-brouillon' }, 'markdown');
    store.create(B, VALID, 'markdown');
    if (!created.ok) throw new Error('setup');
    const id = created.value.id;

    expect(store.transition(A, id, 'disable')).toMatchObject({
      ok: false,
      code: 'skill_transition_invalid',
    });
    const published = store.transition(A, id, 'publish');
    expect(published).toMatchObject({ ok: true, value: { status: 'published' } });
    if (published.ok) expect(published.value.publishedAt).not.toBeNull();
    expect(store.listPublished(A).map((s) => s.slug)).toEqual([VALID.slug]);
    expect(store.listPublished(B)).toEqual([]);

    const disabled = store.transition(A, id, 'disable');
    expect(disabled).toMatchObject({ ok: true, value: { status: 'disabled' } });
    expect(store.listPublished(A)).toEqual([]);
  });

  it('puts a published skill back to draft when its content changes', () => {
    const created = store.create(A, VALID, 'markdown');
    if (!created.ok) throw new Error('setup');
    store.transition(A, created.value.id, 'publish');
    // No real change: status kept.
    expect(store.update(A, created.value.id, { name: VALID.name })).toMatchObject({
      ok: true,
      value: { status: 'published' },
    });
    expect(store.update(A, created.value.id, { instructions: 'Modifié' })).toMatchObject({
      ok: true,
      value: { status: 'draft' },
    });
    expect(store.listPublished(A)).toEqual([]);
  });
});
