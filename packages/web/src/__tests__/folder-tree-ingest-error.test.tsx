/**
 * Folder tree of a knowledge base: a document whose last re-index failed is
 * flagged (its older version is still served), distinctly from an unsupported
 * format, in the current language.
 */
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FolderTreeView } from '@calame-ee/rag-core/web';

const SOURCE = {
  id: 'src_1',
  name: 'Docs',
  type: 'local',
} as Parameters<typeof FolderTreeView>[0]['source'];

const doc = (name: string, ingestError: string | null) => ({
  id: name,
  sourceId: 'src_1',
  folderId: null,
  path: name,
  name,
  mimeType: 'text/markdown',
  size: 1,
  hash: 'h',
  etag: null,
  lastIndexedAt: '2026-01-01T00:00:00.000Z',
  deletedAt: null,
  ingestError,
});

const DOCUMENTS = [
  doc('ok.md', null),
  doc('stale.md', 'Indexing failed (parse_failed). The last indexed version is still served.'),
  doc('engine.md', 'Indexing failed (indexing_error). The last indexed version is still served.'),
  doc('image.png', 'No RAG parser is registered for MIME type "image/png".'),
];

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input), 'http://localhost');
      const body = pathname.endsWith('/documents')
        ? { documents: DOCUMENTS }
        : pathname.endsWith('/folders')
          ? { folders: [] }
          : { jobs: [] };
      return Promise.resolve(
        new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } }),
      );
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('FolderTreeView — ingest error badge', () => {
  it.each([
    ['fr', 'Non à jour', 'Illisible ou corrompu', /dernière version indexée/, 'Non supporté'],
    ['en', 'Out of date', 'Unreadable or corrupt', /last indexed version/, 'Unsupported'],
  ])('%s', async (locale, badge, reason, hint, unsupported) => {
    localStorage.setItem('calame-locale', locale);
    render(<FolderTreeView source={SOURCE} />);

    const row = async (name: string) => (await screen.findByText(name)).closest('li')!;
    const stale = await row('stale.md');
    expect(stale).toHaveTextContent(badge);
    const title = stale.querySelector('[title]')!.getAttribute('title')!;
    expect(title).toContain(reason);
    expect(title).toMatch(hint);

    const engine = await row('engine.md');
    expect(engine).toHaveTextContent(badge);
    expect(engine.querySelector('[title]')!.getAttribute('title')).toMatch(hint);

    expect(await row('image.png')).toHaveTextContent(unsupported);
    expect(await row('image.png')).not.toHaveTextContent(badge);
    expect((await row('ok.md')).querySelector('[title]')).toBeNull();
  });
});
