// A note that mentions model special tokens (<|endoftext|>, …), end to end:
// real local folder → LocalFolderConnector → runSyncJob → IngestionPipeline →
// SqliteVecStore → the host's search index and document storage. Then the
// failure path: a failed re-index is visible on the document while its last
// indexed version stays searchable.
//
// Everything lives in a throw-away tmpdir; never touches ~/.calame-vault,
// ~/vault or ~/ops-notes.

import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import * as ragCore from '@calame-ee/rag-core';
import { CalameDatabase } from '../../database.js';
import { buildDocumentAdapterDeps } from '../../rag/document-adapters.js';
import type { AiSettingsManager } from '../../ai-config.js';
import { SqliteVecStore } from '../../../../../ee/rag-core/src/storage/sqlite-vec-store.js';
import { IngestionPipeline } from '../../../../../ee/rag-core/src/pipeline/ingest.js';
import { runSyncJob } from '../../../../../ee/rag-core/src/routes/rag-index.js';
import type { RagRouteDeps } from '../../../../../ee/rag-core/src/routes/types.js';
import type { EmbeddingClient } from '../../../../../ee/rag-core/src/types.js';
import { LocalFolderConnector } from '../../../../../ee/rag-connectors/src/local-folder.js';

const DIM = 8;
let dir: string;
let db: CalameDatabase;
let savedRerank: string | undefined;

beforeEach(async () => {
  savedRerank = process.env['CALAME_RAG_RERANK'];
  process.env['CALAME_RAG_RERANK'] = 'off';
  dir = await mkdtemp(path.join(tmpdir(), 'calame-special-tokens-'));
  await mkdir(path.join(dir, 'notes'));
  await mkdir(path.join(dir, 'store'));
  db = new CalameDatabase(path.join(dir, 'store'));
  ragCore.runRagMigrations({ raw: db.raw });
});
afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
  if (savedRerank === undefined) delete process.env['CALAME_RAG_RERANK'];
  else process.env['CALAME_RAG_RERANK'] = savedRerank;
});

/** Letter-frequency embedding: deterministic, no network. */
function embed(text: string): number[] {
  const v = Array.from({ length: DIM }, () => 0);
  for (const ch of text) v[ch.charCodeAt(0) % DIM]! += 1;
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

function setup() {
  const raw = db.raw;
  const root = path.join(dir, 'notes');
  let failure: Error | null = null;
  const embeddingClient: EmbeddingClient = {
    dimensions: DIM,
    modelName: 'stub',
    embed: async (texts) => {
      if (failure) throw failure;
      return texts.map(embed);
    },
  };
  const vectorStore = new SqliteVecStore(raw, DIM);
  const connector = new LocalFolderConnector();
  const now = new Date().toISOString();
  raw
    .prepare(
      `INSERT INTO rag_sources
       (id,name,type,config_encrypted,embedding_setting_name,embedding_model_version,
        embedding_dimensions,tenant_id,created_at,updated_at)
       VALUES ('src','Notes','local',?,'stub','stub',?,'default',?,?)`,
    )
    .run(JSON.stringify({ rootPath: root }), DIM, now, now);
  const syncDeps = {
    db: raw,
    pipeline: new IngestionPipeline({ db: raw, vectorStore, embeddingClient }),
    vectorStore,
    decryptConfig: (v: string) => v,
    resolveConnector: () => connector,
    getTenantId: () => 'default',
  } as unknown as RagRouteDeps;
  const queryClient: EmbeddingClient = {
    ...embeddingClient,
    embed: async (texts) => texts.map(embed),
  };
  const host = buildDocumentAdapterDeps({
    db,
    ragCore,
    vectorStore,
    resolveEmbeddingClient: () => queryClient,
    resolveConnector: () => connector,
    aiSettingsManager: {} as AiSettingsManager,
    rateLimiter: new ragCore.RateLimiter(),
    log: { info: () => {}, warn: () => {} },
  });
  let n = 0;
  return {
    write: (name: string, text: string) => writeFile(path.join(root, name), text),
    failWith: (err: Error | null) => {
      failure = err;
    },
    sync: async () => {
      const jobId = `job-${++n}`;
      raw
        .prepare(
          `INSERT INTO rag_jobs (id, source_id, status, progress, total_documents, processed_documents, tenant_id, started_at)
           VALUES (?, 'src', 'pending', 0, 0, 0, 'default', ?)`,
        )
        .run(jobId, new Date(Date.now() + n).toISOString());
      await runSyncJob(syncDeps, 'src', jobId);
      return raw.prepare(`SELECT status, error FROM rag_jobs WHERE id = ?`).get(jobId);
    },
    search: async (query: string) =>
      (await host.searchIndex.search('src', query, { topK: 5 })).chunks,
    getDocument: (id: string) => host.storage.getDocument(id),
  };
}

it('indexes a Markdown note containing special tokens and returns its exact text', async () => {
  const h = setup();
  // No heading: the Markdown chunker prefixes chunks with their heading path,
  // and this test compares the text exactly.
  const text = [
    'Le séparateur <|endoftext|> et <|im_start|> restent du texte.',
    '```text\n<|fim_prefix|>def f():<|fim_suffix|>\n<|endoftext|>\n```',
  ].join('\n\n');
  await h.write('tokens.md', text);
  await h.write('autre.md', '# Autre\n\nRecette de tarte aux pommes.');

  expect(await h.sync()).toEqual({ status: 'completed', error: null });

  const [hit] = await h.search('séparateur endoftext');
  expect(hit).toMatchObject({ fileName: 'tokens.md', text });
  const found = await h.getDocument(hit!.documentId);
  expect(found?.text).toBe(text);
  expect(found?.doc.ingestError).toBeNull();
});

it('keeps the last version searchable and flags the document until a re-index succeeds', async () => {
  const h = setup();
  await h.write('fiche.md', 'Version une.');
  await h.sync();
  const [initial] = await h.search('Version');
  const id = initial!.documentId;

  // The raw error quotes the document and a credential.
  await h.write('fiche.md', 'Version deux, contenu confidentiel.');
  h.failWith(new Error('401 key=sk-secret-123 input="Version deux, contenu confidentiel."'));
  // Repeated failures on an unchanged file: retried and still flagged.
  for (let i = 0; i < 2; i++) {
    expect(await h.sync()).toMatchObject({ status: 'failed' });
    const doc = (await h.getDocument(id))!.doc;
    expect(doc.ingestError).toMatch(/^Indexing failed \(indexing_error\)/);
    expect(doc.ingestError).not.toMatch(/sk-secret|confidentiel|Version|401/);
    expect((await h.search('Version')).map((c) => c.text)).toEqual(['Version une.']);
  }

  // Same file, engine back: retried although its etag has not changed.
  h.failWith(null);
  expect(await h.sync()).toEqual({ status: 'completed', error: null });
  expect((await h.getDocument(id))!.doc.ingestError).toBeNull();
  expect((await h.search('Version')).map((c) => c.text)).toEqual([
    'Version deux, contenu confidentiel.',
  ]);
});
