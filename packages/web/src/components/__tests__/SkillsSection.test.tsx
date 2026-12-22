// Skills section of the MCP profile page: listing, the three creation modes,
// editing of the four fields with a draft that persists across reloads, server
// errors, FR/EN — against an in-memory fake of the admin API (fictitious data).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, fireEvent, act, within } from '@testing-library/react';
import SkillsSection, { type ProfileSkillView } from '../SkillsSection.js';
import { render, flushEffects } from '../../pages/__tests__/testUtils.js';
import en from '../../i18n/messages/en.json' with { type: 'json' };
import fr from '../../i18n/messages/fr.json' with { type: 'json' };

const CHECKED_TOOLS = [
  'rag_search',
  'rag_list_sources',
  'rag_list_folders',
  'rag_list_documents',
  'rag_get_document',
  'rag_write_document',
  'rag_append_note',
];

interface Call {
  method: string;
  url: string;
  body: Record<string, unknown> | undefined;
}

/** Stateful fake of /api/profiles/:name/skills (one profile, runtime wired by default). */
function installSkillsBackend(
  initial: ProfileSkillView[] = [],
  toolAccess: { checkedTools: string[]; availableTools: string[] } = {
    checkedTools: CHECKED_TOOLS,
    availableTools: [],
  },
  runtime: {
    wired: boolean;
    publicationEnabled: boolean;
    publishable?: boolean;
    unavailableReason?: string | null;
  } = {
    wired: true,
    publicationEnabled: true,
    publishable: true,
    unavailableReason: null,
  },
) {
  const skills = initial.map((s) => ({ ...s }));
  const calls: Call[] = [];
  let seq = skills.length;
  let nextError: { status: number; body: unknown } | null = null;
  const respond = (status: number, body: unknown) =>
    ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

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
    const m = /^\/api\/profiles\/([^/]+)\/skills(?:\/([^/]+))?(?:\/(publish|disable))?$/.exec(url);
    if (!m) return respond(404, { success: false });
    const id = m[2] ? decodeURIComponent(m[2]) : undefined;
    const action = m[3];
    if (method === 'POST' && id && action) {
      const skill = skills.find((s) => s.id === id);
      if (!skill) return respond(404, { success: false, code: 'skill_not_found' });
      const allowed =
        action === 'publish' ? skill.status !== 'published' : skill.status === 'published';
      if (!allowed) return respond(409, { success: false, code: 'skill_transition_invalid' });
      skill.status = action === 'publish' ? 'published' : 'disabled';
      return respond(200, { success: true, skill: { ...skill }, runtime });
    }
    if (method === 'GET' && !id) {
      return respond(200, {
        success: true,
        skills: skills.map((sk) => ({ ...sk })),
        runtime,
        toolAccess,
      });
    }
    if (method === 'POST' && !id) {
      const content =
        body?.mode === 'import'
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
      return respond(201, { success: true, skill: { ...skill }, runtime });
    }
    if (method === 'PATCH' && id) {
      const skill = skills.find((s) => s.id === id);
      if (!skill) return respond(404, { success: false, code: 'skill_not_found' });
      const changed = (['slug', 'name', 'description', 'instructions'] as const).some(
        (k) => body?.[k] !== undefined && body[k] !== skill[k],
      );
      Object.assign(skill, body, changed ? { status: 'draft' } : {});
      return respond(200, { success: true, skill: { ...skill }, runtime });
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

// jsdom has no Tailwind CSS: the slug and the status badge are inline spans there,
// so the accessible name has no space between them.
async function click(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
  await flushEffects();
}

const s = en.mcpDetail.skills;

const NOT_WIRED = { wired: false, publicationEnabled: false };

const OPEN_PROFILE = {
  wired: true,
  publicationEnabled: true,
  publishable: false,
  unavailableReason: 'profile_unauthenticated',
};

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

  it('shows the empty state and the two creation modes, without any built-in template', async () => {
    installSkillsBackend();
    render(<SkillsSection profileName="docs" />);
    await flushEffects();
    expect(screen.getByText(s.empty)).toBeTruthy();
    expect(screen.getByText(s.create.import)).toBeTruthy();
    expect(screen.getByRole('button', { name: s.create.markdown })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /template|find a decision/i })).toBeNull();
    expect('template' in s.create).toBe(false);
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
    expect(screen.getByText(s.created)).toBeTruthy();
    expect(screen.getByTestId('skill-status').textContent).toBe(s.status.draft);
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
    await click('Ma procédure /ma-procedureDraft');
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
    await click('Nouveau nom /nouveau-slugDraft');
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
    await click('Ma procédure /ma-procedureDraft');
    fireEvent.change(field('skill-slug-input'), { target: { value: 'Pas Valide' } });
    backend.failNext(400, { success: false, code: 'skill_slug_invalid', field: 'slug' });
    await click(s.editor.saveDraft);

    expect(screen.getByRole('alert').textContent).toBe(s.errors.skill_slug_invalid);
    expect(backend.skills[0].slug).toBe('ma-procedure');
  });

  it('never labels a skill « Published » nor offers a publish action while not wired', async () => {
    installSkillsBackend([sample({ status: 'published' })], undefined, NOT_WIRED);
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
    expect(screen.getByText('Importer un SKILL.md')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Saisir en Markdown' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /modèle|retrouver une décision/i })).toBeNull();
    expect('template' in fr.mcpDetail.skills.create).toBe(false);
    expect(screen.getByText(fr.mcpDetail.skills.empty)).toBeTruthy();
  });

  it('imports a SKILL.md and writes a Markdown skill in French', async () => {
    localStorage.setItem('calame-locale', 'fr');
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
    expect(backend.calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([
      { mode: 'import', file: { filename: 'SKILL.md', content: text } },
    ]);
    expect(screen.getByText(fr.mcpDetail.skills.created)).toBeTruthy();

    await click('Saisir en Markdown');
    fireEvent.change(field('skill-name-input'), { target: { value: 'Note libre' } });
    fireEvent.change(field('skill-slug-input'), { target: { value: 'note-libre' } });
    fireEvent.change(field('skill-description-input'), { target: { value: 'Desc' } });
    fireEvent.change(field('skill-instructions-input'), { target: { value: '# Faire' } });
    await click(fr.mcpDetail.skills.editor.saveDraft);
    expect(backend.calls.filter((c) => c.method === 'POST')[1]?.body).toEqual({
      mode: 'markdown',
      slug: 'note-libre',
      name: 'Note libre',
      description: 'Desc',
      instructions: '# Faire',
    });
    expect(backend.skills.map((sk) => sk.origin)).toEqual(['import', 'markdown']);
  });

  describe('preview, missing tools and example command', () => {
    it('previews the Markdown without active HTML nor dangerous link schemes', async () => {
      installSkillsBackend([
        sample({
          instructions: [
            '# Titre fictif',
            '',
            '<script>window.__pwned = true</script>',
            '<img src="x" onerror="window.__pwned = true">',
            '',
            '[sûr](https://exemple.invalid/doc) [piège](javascript:alert(1))',
            '[données](data:text/html;base64,PHNjcmlwdD4=) [vb](VBScript:msgbox)',
            '![image distante](https://exemple.invalid/pixel.png)',
          ].join('\n'),
        }),
      ]);
      render(<SkillsSection profileName="docs" />);
      await flushEffects();
      await click('Ma procédure /ma-procedureDraft');
      await click(s.preview.show);

      const preview = screen.getByTestId('skill-preview');
      expect(within(preview).getByRole('heading', { name: 'Titre fictif' })).toBeTruthy();
      expect(preview.querySelector('script, img, iframe, [onerror]')).toBeNull();
      const links = Array.from(preview.querySelectorAll('a'));
      expect(links.map((a) => a.getAttribute('href'))).toEqual(['https://exemple.invalid/doc']);
      expect(links[0].getAttribute('rel')).toBe('noopener noreferrer nofollow');
      expect(within(preview).getByText('piège').closest('a')).toBeNull();
      expect(preview.innerHTML).not.toMatch(/javascript:|data:text|vbscript:/i);
      expect(within(preview).getByText('[image distante]')).toBeTruthy();
      expect((window as unknown as { __pwned?: boolean }).__pwned).toBeUndefined();
    });

    it('reports the required tools the profile does not authorize, live, without changing rights', async () => {
      const backend = installSkillsBackend(
        [sample({ instructions: 'Utilise `rag_search` puis rag_get_document.' })],
        { checkedTools: CHECKED_TOOLS, availableTools: ['rag_search', 'rag_list_sources'] },
      );
      render(<SkillsSection profileName="docs" />);
      await flushEffects();
      await click('Ma procédure /ma-procedureDraft');

      const warning = screen.getByTestId('skill-missing-tools');
      expect(within(warning).getByText('rag_get_document')).toBeTruthy();
      expect(within(warning).queryByText('rag_search')).toBeNull();

      fireEvent.change(field('skill-instructions-input'), {
        target: { value: 'Écris avec rag_write_document.' },
      });
      expect(
        within(screen.getByTestId('skill-missing-tools')).getByText('rag_write_document'),
      ).toBeTruthy();
      fireEvent.change(field('skill-instructions-input'), { target: { value: 'rag_search' } });
      expect(screen.queryByTestId('skill-missing-tools')).toBeNull();

      // Only the skills API is read; no profile right is ever written.
      expect(backend.calls.every((c) => c.url.startsWith('/api/profiles/docs/skills'))).toBe(true);
      expect(backend.calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
    });

    it('shows the exact Claude Code invocation of the skill', async () => {
      installSkillsBackend([sample({ status: 'published' })]);
      render(<SkillsSection profileName="Team Docs" />);
      await flushEffects();
      await click('Ma procédure /ma-procedurePublished');

      const example = screen.getByTestId('skill-example-command');
      expect(within(example).getByText(s.example.title)).toBeTruthy();
      expect(example.querySelector('pre')?.textContent).toBe('/calame-team-docs:ma-procedure');
      expect(
        within(example).getByText(s.example.notice.replaceAll('{server}', 'calame-team-docs')),
      ).toBeTruthy();
      expect(within(example).queryByText(s.example.notServed)).toBeNull();
    });

    it('warns that the command will not find a skill that is not published', async () => {
      installSkillsBackend([sample()]);
      render(<SkillsSection profileName="docs" />);
      await flushEffects();
      await click('Ma procédure /ma-procedureDraft');
      const example = screen.getByTestId('skill-example-command');
      expect(example.querySelector('pre')?.textContent).toBe('/calame-docs:ma-procedure');
      expect(within(example).getByText(s.example.notServed)).toBeTruthy();
      expect(screen.getByTestId('skill-editor-status').textContent).toBe(
        s.editor.statusNotice.draft,
      );
    });

    it('offers no publish action on a draft while not wired', async () => {
      installSkillsBackend([sample()], undefined, NOT_WIRED);
      render(<SkillsSection profileName="docs" />);
      await flushEffects();
      await click('Ma procédure /ma-procedureDraft');
      expect(screen.getByTestId('skill-editor-status').textContent).toBe(s.editor.draftNotice);
      expect(screen.queryByText(s.status.published)).toBeNull();
      expect(screen.queryByRole('button', { name: /publish|disable/i })).toBeNull();
    });

    it('never shows « Publié » nor a publish button in French, even for a stored published skill', async () => {
      localStorage.setItem('calame-locale', 'fr');
      installSkillsBackend([sample({ status: 'published' })], undefined, NOT_WIRED);
      render(<SkillsSection profileName="docs" />);
      await flushEffects();
      await click(`Ma procédure /ma-procedure${fr.mcpDetail.skills.status.draft}`);
      expect(screen.queryByText(fr.mcpDetail.skills.status.published)).toBeNull();
      expect(screen.queryByRole('button', { name: /publi|désactiv/i })).toBeNull();
      expect(screen.queryByRole('button', { name: /publi|désactiv/i })).toBeNull();
    });
  });

  describe('publish and disable', () => {
    it('publishes a draft; the « Published » status persists after a reload', async () => {
      const backend = installSkillsBackend([sample()]);
      const { unmount } = render(<SkillsSection profileName="docs" />);
      await flushEffects();
      await click('Ma procédure /ma-procedureDraft');
      expect(screen.queryByRole('button', { name: s.actions.disable })).toBeNull();
      await click(s.actions.publish);

      const post = backend.calls.find((c) => c.url.endsWith('/publish'));
      expect(post).toMatchObject({ method: 'POST', url: '/api/profiles/docs/skills/sk-1/publish' });
      expect(screen.getByText(s.published)).toBeTruthy();
      expect(screen.getByTestId('skill-status').textContent).toBe(s.status.published);
      expect(screen.getByTestId('skill-editor-status').textContent).toBe(
        s.editor.statusNotice.published,
      );
      expect(screen.queryByRole('button', { name: s.actions.publish })).toBeNull();
      expect(screen.getByRole('button', { name: s.actions.disable })).toBeTruthy();

      unmount();
      render(<SkillsSection profileName="docs" />);
      await flushEffects();
      expect(screen.getByTestId('skill-status').textContent).toBe(s.status.published);
    });

    it('disables a published skill; the « Disabled » status persists after a reload', async () => {
      const backend = installSkillsBackend([sample({ status: 'published' })]);
      const { unmount } = render(<SkillsSection profileName="docs" />);
      await flushEffects();
      await click('Ma procédure /ma-procedurePublished');
      await click(s.actions.disable);

      expect(backend.calls.some((c) => c.method === 'POST' && c.url.endsWith('/disable'))).toBe(
        true,
      );
      expect(screen.getByText(s.disabled)).toBeTruthy();
      expect(screen.getByTestId('skill-status').textContent).toBe(s.status.disabled);
      expect(screen.getByRole('button', { name: s.actions.publish })).toBeTruthy();

      unmount();
      render(<SkillsSection profileName="docs" />);
      await flushEffects();
      expect(screen.getByTestId('skill-status').textContent).toBe(s.status.disabled);
    });

    it('editing a published skill puts it back to draft, persistently', async () => {
      installSkillsBackend([sample({ status: 'published' })]);
      const { unmount } = render(<SkillsSection profileName="docs" />);
      await flushEffects();
      await click('Ma procédure /ma-procedurePublished');
      fireEvent.change(field('skill-instructions-input'), { target: { value: 'Étape révisée.' } });
      await click(s.editor.saveDraft);

      expect(screen.getByText(s.savedUnpublished)).toBeTruthy();
      expect(screen.getByTestId('skill-status').textContent).toBe(s.status.draft);
      expect(screen.getByRole('button', { name: s.actions.publish })).toBeTruthy();

      unmount();
      render(<SkillsSection profileName="docs" />);
      await flushEffects();
      expect(screen.getByTestId('skill-status').textContent).toBe(s.status.draft);
    });

    it('does not publish unsaved edits: Publish waits for the draft to be saved', async () => {
      const backend = installSkillsBackend([sample()]);
      render(<SkillsSection profileName="docs" />);
      await flushEffects();
      await click('Ma procédure /ma-procedureDraft');
      fireEvent.change(field('skill-name-input'), { target: { value: 'Pas encore enregistré' } });
      const publish = screen.getByRole('button', { name: s.actions.publish }) as HTMLButtonElement;
      expect(publish.disabled).toBe(true);
      expect(screen.getByTestId('skill-save-before-publish').textContent).toBe(
        s.editor.saveBeforePublish,
      );
      expect(backend.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    });

    it('shows a refusal as an error, never as a success, and keeps the stored status', async () => {
      const backend = installSkillsBackend([sample()]);
      render(<SkillsSection profileName="docs" />);
      await flushEffects();
      await click('Ma procédure /ma-procedureDraft');
      backend.failNext(409, { success: false, code: 'skill_transition_invalid' });
      await click(s.actions.publish);

      expect(screen.getByRole('alert').textContent).toBe(s.errors.skill_transition_invalid);
      expect(screen.queryByText(s.published)).toBeNull();
      expect(screen.getByTestId('skill-status').textContent).toBe(s.status.draft);
      expect(backend.skills[0].status).toBe('draft');
    });

    it('shows a server failure as an error, never as a success', async () => {
      const backend = installSkillsBackend([sample({ status: 'published' })]);
      render(<SkillsSection profileName="docs" />);
      await flushEffects();
      await click('Ma procédure /ma-procedurePublished');
      backend.failNext(500, { success: false, message: 'Failed to process the skill request.' });
      await click(s.actions.disable);

      expect(screen.getByRole('alert').textContent).toBe(s.errors.disableFailed);
      expect(screen.queryByText(s.disabled)).toBeNull();
      expect(screen.getByTestId('skill-status').textContent).toBe(s.status.published);
    });

    it('on an open profile, explains why and offers no Publish, but keeps drafts editable', async () => {
      const backend = installSkillsBackend([sample()], undefined, OPEN_PROFILE);
      render(<SkillsSection profileName="docs" />);
      await flushEffects();
      expect(screen.getByTestId('skills-publication-unavailable').textContent).toBe(
        s.unavailable.profile_unauthenticated,
      );
      await click('Ma procédure /ma-procedureDraft');
      expect(screen.queryByRole('button', { name: s.actions.publish })).toBeNull();
      expect(screen.getByTestId('skill-editor-status').textContent).toBe(
        s.editor.unavailableNotice.replace('{status}', s.status.draft),
      );
      fireEvent.change(field('skill-name-input'), { target: { value: 'Renommé' } });
      await click(s.editor.saveDraft);
      expect(backend.calls.some((c) => c.method === 'PATCH')).toBe(true);
      expect(backend.skills[0]).toMatchObject({ name: 'Renommé', status: 'draft' });
      expect(backend.calls.some((c) => c.url.endsWith('/publish'))).toBe(false);
    });

    it('never labels a stored published skill « Published » when the endpoint cannot serve it', async () => {
      installSkillsBackend([sample({ status: 'published' })], undefined, {
        ...OPEN_PROFILE,
        unavailableReason: 'node_unsupported',
      });
      render(<SkillsSection profileName="docs" />);
      await flushEffects();
      expect(screen.getByTestId('skills-publication-unavailable').textContent).toBe(
        s.unavailable.node_unsupported,
      );
      expect(screen.getByTestId('skill-status').textContent).toBe(s.status.notServed);
      await click(`Ma procédure /ma-procedure${s.status.notServed}`);
      expect(screen.queryByRole('button', { name: s.actions.publish })).toBeNull();
      // It can still be withdrawn.
      expect(screen.getByRole('button', { name: s.actions.disable })).toBeTruthy();
    });

    it('shows the server reason when publication is unavailable, in French, without success', async () => {
      localStorage.setItem('calame-locale', 'fr');
      const f = fr.mcpDetail.skills;
      const backend = installSkillsBackend([sample()]);
      render(<SkillsSection profileName="docs" />);
      await flushEffects();
      await click(`Ma procédure /ma-procedure${f.status.draft}`);
      backend.failNext(409, {
        success: false,
        code: 'skill_publication_unavailable',
        reason: 'node_unsupported',
      });
      await click(f.actions.publish);
      expect(screen.getByRole('alert').textContent).toBe(f.unavailable.node_unsupported);
      expect(screen.queryByText(f.published)).toBeNull();
      expect(screen.getByTestId('skill-status').textContent).toBe(f.status.draft);
      expect(backend.skills[0].status).toBe('draft');
    });

    it('renders the actions, states and errors in French', async () => {
      localStorage.setItem('calame-locale', 'fr');
      const f = fr.mcpDetail.skills;
      const backend = installSkillsBackend([sample()]);
      render(<SkillsSection profileName="docs" />);
      await flushEffects();
      await click(`Ma procédure /ma-procedure${f.status.draft}`);
      backend.failNext(409, { success: false, code: 'skill_publication_unavailable' });
      await click(f.actions.publish);
      expect(screen.getByRole('alert').textContent).toBe(f.errors.skill_publication_unavailable);

      await click(f.actions.publish);
      expect(screen.getByText(f.published)).toBeTruthy();
      expect(screen.getByTestId('skill-status').textContent).toBe('Publié');
      await click(f.actions.disable);
      expect(screen.getByText(f.disabled)).toBeTruthy();
      expect(screen.getByTestId('skill-status').textContent).toBe('Désactivé');
    });
  });
});
