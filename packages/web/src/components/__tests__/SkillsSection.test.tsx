// Skills section of the MCP profile page: listing, the three creation modes,
// editing of the four fields with a draft that persists across reloads, server
// errors, FR/EN — against an in-memory fake of the admin API (fictitious data).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, fireEvent, act, within } from '@testing-library/react';
import SkillsSection, { type ProfileSkillView } from '../SkillsSection.js';
import { render, flushEffects } from '../../pages/__tests__/testUtils.js';
import en from '../../i18n/messages/en.json' with { type: 'json' };
import fr from '../../i18n/messages/fr.json' with { type: 'json' };

interface Call {
  method: string;
  url: string;
  body: Record<string, unknown> | undefined;
}

/** Stateful fake of /api/profiles/:name/skills (one profile, runtime not wired). */
function installSkillsBackend(initial: ProfileSkillView[] = []) {
  const skills = initial.map((s) => ({ ...s }));
  const calls: Call[] = [];
  let seq = skills.length;
  let nextError: { status: number; body: unknown } | null = null;
  const respond = (status: number, body: unknown) =>
    ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;
  const runtime = { wired: false, publicationEnabled: false };

  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body
      ? (JSON.parse(init.body as string) as Record<string, unknown>)
      : undefined;
    calls.push({ method, url, body });
    if (method !== 'GET' && nextError) {
      const err = nextError;
      nextError = null;
      return respond(err.status, err.body);
    }
    const m = /^\/api\/profiles\/([^/]+)\/skills(?:\/([^/]+))?$/.exec(url);
    if (!m) return respond(404, { success: false });
    const id = m[2] ? decodeURIComponent(m[2]) : undefined;
    if (method === 'GET' && !id) return respond(200, { success: true, skills, runtime });
    if (method === 'POST' && !id) {
      const content =
        body?.mode === 'template'
          ? {
              slug: 'retrouver-une-decision',
              name: 'Retrouver une décision et la sourcer',
              description: 'Retrouve une décision.',
              instructions: '# Étapes\n1. Chercher.',
            }
          : body?.mode === 'import'
            ? {
                slug: 'importe',
                name: 'Importé',
                description: 'Depuis SKILL.md',
                instructions: String((body.file as { content: string }).content),
              }
            : {
                slug: String(body?.slug),
                name: String(body?.name),
                description: String(body?.description),
                instructions: String(body?.instructions),
              };
      const skill: ProfileSkillView = {
        id: `sk-${++seq}`,
        ...content,
        status: 'draft',
        origin: body?.mode as ProfileSkillView['origin'],
        updatedAt: '2026-12-01T00:00:00.000Z',
      };
      skills.push(skill);
      return respond(201, { success: true, skill, runtime });
    }
    if (method === 'PATCH' && id) {
      const skill = skills.find((s) => s.id === id);
      if (!skill) return respond(404, { success: false, code: 'skill_not_found' });
      Object.assign(skill, body, { status: 'draft' });
      return respond(200, { success: true, skill, runtime });
    }
    return respond(404, { success: false });
  });
  vi.stubGlobal('fetch', fetchMock);
  return {
    skills,
    calls,
    failNext(status: number, body: unknown) {
      nextError = { status, body };
    },
  };
}

const sample = (overrides: Partial<ProfileSkillView> = {}): ProfileSkillView => ({
  id: 'sk-1',
  slug: 'ma-procedure',
  name: 'Ma procédure',
  description: 'Une procédure fictive.',
  instructions: 'Étape 1.',
  status: 'draft',
  origin: 'markdown',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...overrides,
});

function field(id: string): HTMLInputElement | HTMLTextAreaElement {
  return document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement;
}

async function click(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
  await flushEffects();
}

const s = en.mcpDetail.skills;

describe('SkillsSection', () => {
  beforeEach(() => {
    localStorage.setItem('calame-locale', 'en');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.removeItem('calame-locale');
  });

  it('lists the profile skills from the admin API of that profile', async () => {
    const backend = installSkillsBackend([sample()]);
    render(<SkillsSection profileName="team docs" />);
    await flushEffects();
    expect(backend.calls[0]).toMatchObject({
      method: 'GET',
      url: '/api/profiles/team%20docs/skills',
    });
    const list = screen.getByTestId('skills-list');
    expect(within(list).getByText('Ma procédure')).toBeTruthy();
    expect(within(list).getByTestId('skill-status').textContent).toBe(s.status.draft);
  });

  it('shows the empty state and the three creation modes', async () => {
    installSkillsBackend();
    render(<SkillsSection profileName="docs" />);
    await flushEffects();
    expect(screen.getByText(s.empty)).toBeTruthy();
    expect(screen.getByRole('button', { name: s.create.template })).toBeTruthy();
    expect(screen.getByText(s.create.import)).toBeTruthy();
    expect(screen.getByRole('button', { name: s.create.markdown })).toBeTruthy();
  });

  it('creates a draft from the « Retrouver une décision » template and opens it', async () => {
    const backend = installSkillsBackend();
    render(<SkillsSection profileName="docs" />);
    await flushEffects();
    await click(s.create.template);

    expect(backend.calls.find((c) => c.method === 'POST')?.body).toEqual({ mode: 'template' });
    expect(field('skill-slug-input').value).toBe('retrouver-une-decision');
    expect(field('skill-name-input').value).toBe('Retrouver une décision et la sourcer');
    expect(screen.getByText(s.created)).toBeTruthy();
    expect(screen.getByTestId('skill-status').textContent).toBe(s.status.draft);
  });

  it('imports a single SKILL.md as text', async () => {
    const backend = installSkillsBackend();
    render(<SkillsSection profileName="docs" />);
    await flushEffects();
    const text = '---\nname: importe\ndescription: Depuis SKILL.md\n---\n# Importé\nCorps.';
    const file = new File([text], 'SKILL.md', { type: 'text/markdown' });
    await act(async () => {
      fireEvent.change(screen.getByTestId('skill-import-input'), { target: { files: [file] } });
    });
    await flushEffects();
    await flushEffects();

    const post = backend.calls.find((c) => c.method === 'POST');
    expect(post?.body).toEqual({ mode: 'import', file: { filename: 'SKILL.md', content: text } });
    expect(field('skill-slug-input').value).toBe('importe');
  });

  it('refuses an oversized import without calling the API', async () => {
    const backend = installSkillsBackend();
    render(<SkillsSection profileName="docs" />);
    await flushEffects();
    const file = new File(['x'.repeat(64 * 1024 + 1)], 'SKILL.md', { type: 'text/markdown' });
    await act(async () => {
      fireEvent.change(screen.getByTestId('skill-import-input'), { target: { files: [file] } });
    });
    expect(screen.getByRole('alert').textContent).toBe(s.errors.skill_import_too_large);
    expect(backend.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('creates a skill from free Markdown', async () => {
    const backend = installSkillsBackend();
    render(<SkillsSection profileName="docs" />);
    await flushEffects();
    await click(s.create.markdown);
    fireEvent.change(field('skill-name-input'), { target: { value: 'Note libre' } });
    fireEvent.change(field('skill-slug-input'), { target: { value: 'note-libre' } });
    fireEvent.change(field('skill-description-input'), { target: { value: 'Desc' } });
    fireEvent.change(field('skill-instructions-input'), { target: { value: '# Faire' } });
    await click(s.editor.saveDraft);

    expect(backend.calls.find((c) => c.method === 'POST')?.body).toEqual({
      mode: 'markdown',
      slug: 'note-libre',
      name: 'Note libre',
      description: 'Desc',
      instructions: '# Faire',
    });
    expect(backend.skills).toHaveLength(1);
    expect(within(screen.getByTestId('skills-list')).getByText('Note libre')).toBeTruthy();
  });

  it('edits the four fields and the draft persists after a reload', async () => {
    const backend = installSkillsBackend([sample()]);
    const { unmount } = render(<SkillsSection profileName="docs" />);
    await flushEffects();
    await click('Ma procédure /ma-procedure Draft');
    fireEvent.change(field('skill-name-input'), { target: { value: 'Nouveau nom' } });
    fireEvent.change(field('skill-slug-input'), { target: { value: 'nouveau-slug' } });
    fireEvent.change(field('skill-description-input'), { target: { value: 'Nouvelle desc' } });
    fireEvent.change(field('skill-instructions-input'), { target: { value: 'Nouvelles étapes' } });
    await click(s.editor.saveDraft);

    const patch = backend.calls.find((c) => c.method === 'PATCH');
    expect(patch?.url).toBe('/api/profiles/docs/skills/sk-1');
    expect(patch?.body).toEqual({
      slug: 'nouveau-slug',
      name: 'Nouveau nom',
      description: 'Nouvelle desc',
      instructions: 'Nouvelles étapes',
    });
    expect(screen.getByText(s.saved)).toBeTruthy();

    // Reload: a fresh mount reads the persisted draft from the API.
    unmount();
    render(<SkillsSection profileName="docs" />);
    await flushEffects();
    await click('Nouveau nom /nouveau-slug Draft');
    expect(field('skill-name-input').value).toBe('Nouveau nom');
    expect(field('skill-slug-input').value).toBe('nouveau-slug');
    expect(field('skill-description-input').value).toBe('Nouvelle desc');
    expect(field('skill-instructions-input').value).toBe('Nouvelles étapes');
    expect(screen.getByTestId('skill-status').textContent).toBe(s.status.draft);
  });

  it('shows the explicit server error and keeps the stored skill unchanged', async () => {
    const backend = installSkillsBackend([sample()]);
    render(<SkillsSection profileName="docs" />);
    await flushEffects();
    await click('Ma procédure /ma-procedure Draft');
    fireEvent.change(field('skill-slug-input'), { target: { value: 'Pas Valide' } });
    backend.failNext(400, { success: false, code: 'skill_slug_invalid', field: 'slug' });
    await click(s.editor.saveDraft);

    expect(screen.getByRole('alert').textContent).toBe(s.errors.skill_slug_invalid);
    expect(backend.skills[0].slug).toBe('ma-procedure');
  });

  it('never labels a skill « Published » nor offers a publish action while not wired', async () => {
    installSkillsBackend([sample({ status: 'published' })]);
    render(<SkillsSection profileName="docs" />);
    await flushEffects();
    expect(screen.getByTestId('skills-not-wired')).toBeTruthy();
    expect(screen.getByTestId('skill-status').textContent).toBe(s.status.draft);
    expect(screen.queryByText(s.status.published)).toBeNull();
    expect(screen.queryByRole('button', { name: /publish/i })).toBeNull();
  });

  it('renders in French', async () => {
    localStorage.setItem('calame-locale', 'fr');
    installSkillsBackend();
    render(<SkillsSection profileName="docs" />);
    await flushEffects();
    expect(screen.getByText(fr.mcpDetail.skills.heading)).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Ajouter depuis le modèle « Retrouver une décision »' }),
    ).toBeTruthy();
    expect(screen.getByText(fr.mcpDetail.skills.empty)).toBeTruthy();
  });
});
