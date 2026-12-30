// SPDX-License-Identifier: BUSL-1.1
// Copyright (c) 2026 Calame Tech inc. Licensed under the Business Source License 1.1.
// See ee/LICENSE.BUSL at the root of the ee/ directory for terms.

// Per-file error isolation of the sync worker, driven end-to-end through
// runSyncJob with a REAL IngestionPipeline and a SQL-backed vector store, so
// chunk / vector consistency after failures can be checked in the database.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import type { Database as BetterSqlite3Database } from 'better-sqlite3';
import { Readable } from 'node:stream';

import { runRagMigrations } from '../../storage/schema.js';
import { runSyncJob } from '../rag-index.js';
import { resetRememberedRejectionsForTests } from '../../pipeline/rejection-memory.js';
import { IngestionPipeline } from '../../pipeline/ingest.js';
import { IsolatedParser } from '../../parsers/isolated-parser.js';
import {
  DocumentRejectedError,
  classifyReadError,
  ingestFailureMessage,
  isOfficeTempFile,
} from '../../pipeline/document-errors.js';
import type { ConnectorLike, RagRouteDeps } from '../types.js';
import type { EmbeddingClient, RagSource, VectorStore } from '../../types.js';

const DIM = 4;
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const FAKE_WORKER = new URL(
  '../../parsers/__tests__/fixtures/fake-parse-worker.mjs',
  import.meta.url,
);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface FakeFile {
  /** Content, or a factory for a custom (e.g. failing) stream. */
  body: string | Buffer | (() => Readable);
  mimeType?: string;
  etag: string;
}

function errnoStream(code: string): () => Readable {
  return () =>
    new Readable({
      read() {
        this.destroy(Object.assign(new Error(`${code}: simulated`), { code }));
      },
    });
}

function makeConnector(files: Map<string, FakeFile>): ConnectorLike & {
  fetchDocument: ReturnType<typeof vi.fn>;
} {
  const fetchDocument = vi.fn(async (_cfg: unknown, _sid: string, docId: string) => {
    const f = files.get(docId);
    if (!f) throw new Error(`unknown doc ${docId}`);
    const stream =
      typeof f.body === 'function' ? f.body() : Readable.from([Buffer.from(f.body as string)]);
    return { stream, mimeType: f.mimeType ?? 'text/plain' };
  });
  return {
    type: 'local',
    testConnection: vi.fn(async () => undefined),
    listFolders: vi.fn(async () => []),
    listDocuments: vi.fn(async (_cfg: unknown, sourceId: string, folder: unknown) => {
      if (folder !== undefined) return [];
      return [...files.entries()].map(([path, f]) => ({
        id: path,
        sourceId,
        folderId: null,
        path,
        name: path.split('/').pop() ?? path,
        mimeType: f.mimeType ?? 'text/plain',
        size: 1,
        hash: '',
        etag: f.etag,
        lastIndexedAt: '',
        deletedAt: null,
        ingestError: null,
      }));
    }),
    fetchDocument,
  };
}

/** Vector store persisted in the same SQLite DB (so it shares transactions). */
function makeSqlVectorStore(db: BetterSqlite3Database): VectorStore {
  db.exec(`CREATE TABLE test_vectors (chunk_id TEXT PRIMARY KEY)`);
  return {
    upsert: (chunkId: string) => {
      db.prepare(`INSERT INTO test_vectors (chunk_id) VALUES (?)`).run(chunkId);
    },
    search: () => [],
    delete: (chunkId: string) => {
      db.prepare(`DELETE FROM test_vectors WHERE chunk_id = ?`).run(chunkId);
    },
    deleteByDocument: (documentId: string) => {
      db.prepare(
        `DELETE FROM test_vectors WHERE chunk_id IN (SELECT id FROM rag_chunks WHERE document_id = ?)`,
      ).run(documentId);
    },
  } as unknown as VectorStore;
}

const embeddingClient: EmbeddingClient = {
  dimensions: DIM,
  modelName: 'stub',
  embed: async (texts: string[]) => texts.map(() => [0.1, 0.2, 0.3, 0.4]),
};

const SOURCE: RagSource = {
  id: 'src-iso',
  name: 'Isolation source',
  type: 'local',
  configEncrypted: '{}',
  embeddingSettingName: 'stub',
  embeddingModelVersion: 'stub',
  tenantId: 'default',
  deletedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

interface Harness {
  db: BetterSqlite3Database;
  deps: RagRouteDeps;
  connector: ReturnType<typeof makeConnector>;
  sync(): Promise<Record<string, unknown>>;
}

function makeHarness(
  files: Map<string, FakeFile>,
  parseDocument?: ConstructorParameters<typeof IngestionPipeline>[0]['parseDocument'],
  embedder: EmbeddingClient = embeddingClient,
): Harness {
  const db = new Database(':memory:');
  runRagMigrations({ raw: db });
  db.prepare(
    `INSERT INTO rag_sources
		 (id, name, type, config_encrypted, embedding_setting_name, embedding_model_version,
		  embedding_dimensions, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    SOURCE.id,
    SOURCE.name,
    'local',
    '{}',
    'stub',
    'stub',
    DIM,
    SOURCE.createdAt,
    SOURCE.updatedAt,
  );
  const pipeline = new IngestionPipeline({
    db,
    vectorStore: makeSqlVectorStore(db),
    embeddingClient: embedder,
    ...(parseDocument ? { parseDocument } : {}),
  });
  const connector = makeConnector(files);
  const deps = {
    db,
    pipeline,
    decryptConfig: (s: string) => s,
    resolveConnector: () => connector,
    onAudit: vi.fn(),
  } as unknown as RagRouteDeps;
  let n = 0;
  return {
    db,
    deps,
    connector,
    async sync() {
      const jobId = `job-${++n}`;
      db.prepare(
        `INSERT INTO rag_jobs (id, source_id, status, progress, total_documents, processed_documents, tenant_id, started_at)
				 VALUES (?, ?, 'pending', 0, 0, 0, 'default', ?)`,
      ).run(jobId, SOURCE.id, new Date(Date.now() + n).toISOString());
      await runSyncJob(deps, SOURCE.id, jobId);
      return db.prepare(`SELECT * FROM rag_jobs WHERE id = ?`).get(jobId) as Record<
        string,
        unknown
      >;
    },
  };
}

function indexedPaths(db: BetterSqlite3Database): string[] {
  return (
    db
      .prepare(
        `SELECT path FROM rag_documents WHERE deleted_at IS NULL AND ingest_error IS NULL ORDER BY path`,
      )
      .all() as Array<{ path: string }>
  ).map((r) => r.path);
}

function chunkTexts(db: BetterSqlite3Database, path: string): string[] {
  return (
    db
      .prepare(
        `SELECT c.text FROM rag_chunks c JOIN rag_documents d ON d.id = c.document_id
				 WHERE d.path = ? ORDER BY c.position`,
      )
      .all(path) as Array<{ text: string }>
  ).map((r) => r.text);
}

/** Every chunk has exactly one vector and every vector a chunk; no duplicate docs. */
function assertConsistent(db: BetterSqlite3Database): void {
  const orphanVectors = db
    .prepare(
      `SELECT COUNT(*) AS n FROM test_vectors v LEFT JOIN rag_chunks c ON c.id = v.chunk_id WHERE c.id IS NULL`,
    )
    .get() as { n: number };
  const chunksWithoutVector = db
    .prepare(
      `SELECT COUNT(*) AS n FROM rag_chunks c LEFT JOIN test_vectors v ON v.chunk_id = c.id WHERE v.chunk_id IS NULL`,
    )
    .get() as { n: number };
  const duplicateDocs = db
    .prepare(
      `SELECT COUNT(*) AS n FROM (SELECT source_id, path FROM rag_documents GROUP BY source_id, path HAVING COUNT(*) > 1)`,
    )
    .get() as { n: number };
  expect(orphanVectors.n).toBe(0);
  expect(chunksWithoutVector.n).toBe(0);
  expect(duplicateDocs.n).toBe(0);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('runSyncJob — per-file error isolation', () => {
  const savedEnv = { ...process.env };
  beforeEach(() => {
    process.env['CALAME_RAG_LOCKED_RETRY_DELAY_MS'] = '1';
    process.env['CALAME_RAG_MAX_DOC_BYTES'] = '1024';
    resetRememberedRejectionsForTests();
  });
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('indexes every valid document despite corrupt, oversized, locked and unreadable files', async () => {
    const corruptDocx = Buffer.concat([Buffer.from('PK\u0003\u0004'), Buffer.alloc(64, 7)]);
    const files = new Map<string, FakeFile>([
      ['a.txt', { body: 'alpha document', etag: 'e1' }],
      [
        'Rapport.docx',
        { body: () => Readable.from([corruptDocx]), mimeType: DOCX_MIME, etag: 'e2' },
      ],
      ['b.txt', { body: 'bravo document', etag: 'e3' }],
      ['big.txt', { body: 'x'.repeat(4096), etag: 'e4' }],
      ['locked.docx', { body: errnoStream('EBUSY'), mimeType: DOCX_MIME, etag: 'e5' }],
      ['denied.txt', { body: errnoStream('EACCES'), etag: 'e6' }],
      ['~$Rapport.docx', { body: 'owner-file', mimeType: DOCX_MIME, etag: 'e7' }],
      ['c.txt', { body: 'charlie document', etag: 'e8' }],
    ]);
    // More rejections in a row than the circuit-breaker threshold: they
    // must not abort the job.
    process.env['CALAME_RAG_SYNC_MAX_CONSECUTIVE_FAILURES'] = '2';
    const h = makeHarness(files);
    const job = await h.sync();

    expect(indexedPaths(h.db)).toEqual(['a.txt', 'b.txt', 'c.txt']);
    // Office temp file: never fetched, not counted.
    expect(h.connector.fetchDocument.mock.calls.map((c) => c[2])).not.toContain('~$Rapport.docx');
    expect(job['total_documents']).toBe(7);
    expect(job['processed_documents']).toBe(7);
    // Lock: bounded retries (default 2 → 3 attempts), then rejected.
    expect(h.connector.fetchDocument.mock.calls.filter((c) => c[2] === 'locked.docx')).toHaveLength(
      3,
    );
    // Access denied is not a lock: no retry.
    expect(h.connector.fetchDocument.mock.calls.filter((c) => c[2] === 'denied.txt')).toHaveLength(
      1,
    );
    // Rejected files don't fail the job: it ran to the end.
    expect(job['status']).toBe('completed');
    expect(job['failure_kind']).toBeNull();
    expect(job['current_document']).toBeNull();
    // Report: 3 indexed + 0 unchanged + 4 rejected = 7 processed.
    expect(job['indexed_documents']).toBe(3);
    expect(job['unchanged_documents']).toBe(0);
    expect(job['rejected_documents']).toBe(4);
    const rejected = JSON.parse(String(job['rejected_files'])) as Array<Record<string, string>>;
    expect(rejected.map((r) => [r['path'], r['kind']])).toEqual([
      ['Rapport.docx', 'parse_failed'],
      ['big.txt', 'too_large'],
      ['locked.docx', 'locked'],
      ['denied.txt', 'unreadable'],
    ]);
    for (const r of rejected) expect(r['reason']).not.toBe('');
    expect(String(job['error'])).toMatch(/^4 doc\(s\) skipped; last: denied\.txt: Access denied/);
    const audit = (h.deps.onAudit as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    const terminal = audit[audit.length - 1];
    expect(terminal.type).toBe('rag.sync.completed');
    expect(terminal.payload['reason']).toBeUndefined();
    expect(terminal.payload['failures']).toBe(0);
    expect(terminal.payload['rejected']).toBe(4);
    assertConsistent(h.db);
  });

  it('records the rejected file path and a readable reason', async () => {
    const files = new Map<string, FakeFile>([
      ['ok.txt', { body: 'fine', etag: 'e1' }],
      ['dossier/big.txt', { body: 'x'.repeat(4096), etag: 'e2' }],
    ]);
    const h = makeHarness(files);
    const job = await h.sync();
    expect(String(job['error'])).toContain('dossier/big.txt');
    expect(String(job['error'])).toContain('per-document limit');
  });

  it('isolates a parser that throws and a parser stuck in a loop (hard timeout)', async () => {
    const parser = new IsolatedParser({ workerUrl: FAKE_WORKER, timeoutMs: 300 });
    try {
      const files = new Map<string, FakeFile>([
        ['1.txt', { body: 'one', etag: 'e1' }],
        ['throw.txt', { body: 'x', etag: 'e2' }],
        ['loop.txt', { body: 'x', etag: 'e3' }],
        ['2.txt', { body: 'two', etag: 'e4' }],
      ]);
      const h = makeHarness(files, (m, b, f) => parser.parse(m, b, f));
      const job = await h.sync();
      expect(indexedPaths(h.db)).toEqual(['1.txt', '2.txt']);
      expect(job['status']).toBe('completed');
      expect(job['rejected_documents']).toBe(2);
      expect(String(job['rejected_files'])).toContain('parse_timeout');
      expect(String(job['error'])).toContain('loop.txt');
      expect(String(job['error'])).toMatch(/stopped/);
      // The worker that spun forever is gone; the parser keeps working.
      expect((await parser.parse('text/plain', Buffer.from('z'), 'z.txt')).text).toBe('z');
      assertConsistent(h.db);
    } finally {
      await parser.close();
    }
  });

  it('keeps the last valid version when an update fails, then recovers on the next sync', async () => {
    const corruptDocx = Buffer.concat([Buffer.from('PK\u0003\u0004'), Buffer.alloc(64, 7)]);
    const files = new Map<string, FakeFile>([
      ['doc.txt', { body: 'version one', etag: 'v1' }],
      ['other.txt', { body: 'other', etag: 'o1' }],
    ]);
    const h = makeHarness(files);
    await h.sync();
    expect(chunkTexts(h.db, 'doc.txt').join(' ')).toContain('version one');
    const before = h.db.prepare(`SELECT * FROM rag_documents WHERE path = 'doc.txt'`).get();

    // The file is replaced by unparseable content.
    files.set('doc.txt', {
      body: () => Readable.from([corruptDocx]),
      mimeType: DOCX_MIME,
      etag: 'v2',
    });
    const failed = await h.sync();
    expect(String(failed['error'])).toContain('doc.txt');
    // Previous version untouched: same row (etag/hash), same chunks, vectors.
    // Only the failure marker is added (CALAME-24).
    expect(h.db.prepare(`SELECT * FROM rag_documents WHERE path = 'doc.txt'`).get()).toEqual({
      ...(before as Record<string, unknown>),
      ingest_error: ingestFailureMessage('parse_failed'),
    });
    expect(chunkTexts(h.db, 'doc.txt').join(' ')).toContain('version one');
    assertConsistent(h.db);

    // Fixed on disk → re-indexed; old chunks / vectors replaced, not duplicated.
    files.set('doc.txt', { body: 'version three', etag: 'v3' });
    const fetchesBefore = h.connector.fetchDocument.mock.calls.length;
    const ok = await h.sync();
    expect(ok['status']).toBe('completed');
    expect(chunkTexts(h.db, 'doc.txt').join(' ')).toContain('version three');
    expect(chunkTexts(h.db, 'doc.txt').join(' ')).not.toContain('version one');
    // Incremental: only the changed file was fetched again.
    expect(h.connector.fetchDocument.mock.calls.slice(fetchesBefore).map((c) => c[2])).toEqual([
      'doc.txt',
    ]);
    assertConsistent(h.db);
  });

  it('a new file that fails leaves no partial row behind', async () => {
    const files = new Map<string, FakeFile>([['big.txt', { body: 'x'.repeat(4096), etag: 'e1' }]]);
    const h = makeHarness(files);
    await h.sync();
    expect(h.db.prepare(`SELECT COUNT(*) AS n FROM rag_documents`).get()).toEqual({ n: 0 });
    assertConsistent(h.db);
  });
});

describe('runSyncJob — sync report and final status', () => {
  const savedEnv = { ...process.env };
  beforeEach(() => {
    process.env['CALAME_RAG_LOCKED_RETRY_DELAY_MS'] = '1';
    process.env['CALAME_RAG_MAX_DOC_BYTES'] = '1024';
    resetRememberedRejectionsForTests();
  });
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('counts unchanged files (etag and content hash) separately from indexed ones', async () => {
    const files = new Map<string, FakeFile>([
      ['a.txt', { body: 'alpha', etag: 'a1' }],
      ['b.txt', { body: 'bravo', etag: 'b1' }],
      ['c.txt', { body: 'charlie', etag: 'c1' }],
    ]);
    const h = makeHarness(files);
    const first = await h.sync();
    expect([first['indexed_documents'], first['unchanged_documents']]).toEqual([3, 0]);

    // b.txt: new etag, same bytes (e.g. touched) → hash match, unchanged.
    // c.txt: real edit → re-indexed. a.txt: etag match → unchanged.
    files.set('b.txt', { body: 'bravo', etag: 'b2' });
    files.set('c.txt', { body: 'charlie v2', etag: 'c2' });
    const second = await h.sync();
    expect(second['status']).toBe('completed');
    expect(second['error']).toBeNull();
    expect(second['indexed_documents']).toBe(1);
    expect(second['unchanged_documents']).toBe(2);
    expect(second['skipped_by_etag']).toBe(1);
    expect(second['rejected_documents']).toBe(0);
    expect(second['processed_documents']).toBe(3);
    assertConsistent(h.db);
  });

  it('reports the walk and read phases to the benchmark timing hook', async () => {
    const files = new Map<string, FakeFile>([
      ['a.txt', { body: 'alpha', etag: 'a1' }],
      ['b.txt', { body: 'bravo', etag: 'b1' }],
    ]);
    const h = makeHarness(files);
    const phases: string[] = [];
    h.deps.onSyncPhaseTiming = (phase) => phases.push(phase);
    await h.sync();
    expect(phases).toEqual(['walk', 'read', 'read']);

    // Unchanged resync: listing only, the etag fast-path reads nothing.
    phases.length = 0;
    await h.sync();
    expect(phases).toEqual(['walk']);
  });

  it('reports an embedding engine outage as a global infrastructure failure', async () => {
    const files = new Map<string, FakeFile>([
      ['a.txt', { body: 'alpha', etag: 'a1' }],
      ['b.txt', { body: 'bravo', etag: 'b1' }],
      ['c.txt', { body: 'charlie', etag: 'c1' }],
    ]);
    const down: EmbeddingClient = {
      ...embeddingClient,
      embed: async () => {
        throw new Error('ONNX session failed to load');
      },
    };
    process.env['CALAME_RAG_SYNC_MAX_CONSECUTIVE_FAILURES'] = '2';
    const h = makeHarness(files, undefined, down);
    const job = await h.sync();
    expect(job['status']).toBe('failed');
    expect(job['failure_kind']).toBe('infrastructure');
    // Not disguised as a batch of bad files.
    expect(job['rejected_documents']).toBe(0);
    expect(job['rejected_files']).toBeNull();
    expect(String(job['error'])).toContain('ONNX session failed to load');
    expect(h.db.prepare(`SELECT COUNT(*) AS n FROM rag_documents`).get()).toEqual({ n: 0 });
    assertConsistent(h.db);
  });

  it('marks a job whose listing fails as a source failure', async () => {
    const h = makeHarness(new Map());
    h.connector.listDocuments = vi.fn(async () => {
      throw new Error('EACCES: permission denied, scandir C:\\Partage');
    });
    const job = await h.sync();
    expect(job['status']).toBe('failed');
    expect(job['failure_kind']).toBe('source');
  });

  it('keeps progress visible while one file is running into its timeout', async () => {
    let releaseSlow: () => void = () => undefined;
    let signalStarted: () => void = () => undefined;
    const slowStarted = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const files = new Map<string, FakeFile>([
      ['a.txt', { body: 'alpha', etag: 'a1' }],
      ['slow.txt', { body: 'slow', etag: 's1' }],
      ['z.txt', { body: 'zulu', etag: 'z1' }],
    ]);
    // Stands in for the IsolatedParser: the slow file only settles (with the
    // timeout rejection) when the test says so.
    const h = makeHarness(files, (_mime, buffer, filename) => {
      if (filename !== 'slow.txt') return Promise.resolve({ text: buffer.toString('utf8') });
      signalStarted();
      return new Promise((_resolve, reject) => {
        releaseSlow = () =>
          reject(new DocumentRejectedError('parse_timeout', 'Parsing was stopped after 1 s.'));
      });
    });
    const done = h.sync();
    await slowStarted;
    const running = h.db.prepare(`SELECT * FROM rag_jobs WHERE status = 'running'`).get() as Record<
      string,
      unknown
    >;
    // The first file is accounted for and the stuck one is named.
    expect(running['processed_documents']).toBe(1);
    expect(running['current_document']).toBe('slow.txt');
    expect(typeof running['current_document_started_at']).toBe('string');
    releaseSlow();
    const job = await done;
    expect(job['status']).toBe('completed');
    expect(job['processed_documents']).toBe(3);
    expect(job['indexed_documents']).toBe(2);
    expect(job['rejected_documents']).toBe(1);
    expect(job['current_document']).toBeNull();
    expect(job['current_document_started_at']).toBeNull();
  });
});

describe('runSyncJob — incremental resync', () => {
  const savedEnv = { ...process.env };
  beforeEach(() => {
    process.env['CALAME_RAG_LOCKED_RETRY_DELAY_MS'] = '1';
    process.env['CALAME_RAG_MAX_DOC_BYTES'] = '1024';
    resetRememberedRejectionsForTests();
  });
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  /** Harness whose parser and embedder count what they are asked to do. */
  function countingHarness(files: Map<string, FakeFile>) {
    const parsed: string[] = [];
    const embedded: string[] = [];
    const embedder: EmbeddingClient = {
      ...embeddingClient,
      embed: async (texts: string[]) => {
        embedded.push(...texts);
        return texts.map(() => [0.1, 0.2, 0.3, 0.4]);
      },
    };
    const h = makeHarness(
      files,
      async (_mime, buffer, filename) => {
        parsed.push(filename);
        if (buffer.includes('CORRUPT')) throw new Error('invalid zip');
        return { text: buffer.toString('utf8') };
      },
      embedder,
    );
    return { h, parsed, embedded };
  }

  it('an unchanged resync parses and embeds nothing; an edit re-indexes only that file', async () => {
    const files = new Map<string, FakeFile>(
      Array.from({ length: 20 }, (_, i) => [
        `dir/doc-${i}.txt`,
        { body: `document ${i}`, etag: 'v1' },
      ]),
    );
    const { h, parsed, embedded } = countingHarness(files);
    await h.sync();
    expect(parsed).toHaveLength(20);
    const chunksAfterInitial = h.db.prepare(`SELECT COUNT(*) AS n FROM rag_chunks`).get();

    parsed.length = 0;
    embedded.length = 0;
    const fetchesBefore = h.connector.fetchDocument.mock.calls.length;
    const unchanged = await h.sync();
    expect(unchanged['unchanged_documents']).toBe(20);
    expect(unchanged['indexed_documents']).toBe(0);
    expect(parsed).toEqual([]);
    expect(embedded).toEqual([]);
    expect(h.connector.fetchDocument.mock.calls.length).toBe(fetchesBefore);
    expect(h.db.prepare(`SELECT COUNT(*) AS n FROM rag_chunks`).get()).toEqual(chunksAfterInitial);

    files.set('dir/doc-3.txt', { body: 'document 3, edited', etag: 'v2' });
    files.set('dir/doc-7.txt', { body: 'document 7', etag: 'v2' }); // touched only
    const partial = await h.sync();
    expect(partial['indexed_documents']).toBe(1);
    expect(partial['unchanged_documents']).toBe(19);
    // doc-7 is re-read and hashed (new etag) but neither parsed nor embedded.
    expect(parsed).toEqual(['dir/doc-3.txt']);
    expect(embedded.join(' ')).toContain('edited');
    expect(chunkTexts(h.db, 'dir/doc-3.txt').join(' ')).toContain('edited');
    expect(h.db.prepare(`SELECT COUNT(*) AS n FROM rag_chunks`).get()).toEqual(chunksAfterInitial);
    assertConsistent(h.db);
  });

  it('does not re-parse an unchanged corrupt file, but retries it once it changes', async () => {
    const files = new Map<string, FakeFile>([
      ['ok.txt', { body: 'fine', etag: 'o1' }],
      ['Rapport.docx', { body: 'CORRUPT', etag: 'r1' }],
    ]);
    const { h, parsed } = countingHarness(files);
    const first = await h.sync();
    expect(first['rejected_documents']).toBe(1);
    expect(parsed).toEqual(['ok.txt', 'Rapport.docx']);

    parsed.length = 0;
    const second = await h.sync();
    // Still reported (same reason) so the history stays complete…
    expect(second['status']).toBe('completed');
    expect(second['rejected_documents']).toBe(1);
    expect(second['unchanged_documents']).toBe(1);
    expect(JSON.parse(String(second['rejected_files']))).toEqual(
      JSON.parse(String(first['rejected_files'])),
    );
    // …but neither re-read nor re-parsed.
    expect(parsed).toEqual([]);
    expect(
      h.connector.fetchDocument.mock.calls.filter((c) => c[2] === 'Rapport.docx'),
    ).toHaveLength(1);

    files.set('Rapport.docx', { body: 'repaired report', etag: 'r2' });
    const third = await h.sync();
    expect(parsed).toEqual(['Rapport.docx']);
    expect(third['indexed_documents']).toBe(1);
    expect(third['rejected_documents']).toBe(0);
    expect(indexedPaths(h.db)).toEqual(['Rapport.docx', 'ok.txt']);
    assertConsistent(h.db);
  });

  it('retries a locked file on every sync (a lock is not remembered)', async () => {
    const files = new Map<string, FakeFile>([
      ['locked.docx', { body: errnoStream('EBUSY'), mimeType: DOCX_MIME, etag: 'l1' }],
    ]);
    process.env['CALAME_RAG_LOCKED_RETRIES'] = '0';
    const h = makeHarness(files);
    await h.sync();
    await h.sync();
    expect(h.connector.fetchDocument.mock.calls).toHaveLength(2);

    // Word closed the file: indexed on the next sync.
    files.set('locked.docx', { body: 'now readable', etag: 'l1' });
    const job = await h.sync();
    expect(job['indexed_documents']).toBe(1);
    expect(job['rejected_documents']).toBe(0);
  });

  it('moves progress inside a long document and only times out a stalled one', async () => {
    process.env['CALAME_RAG_DOC_TIMEOUT_MS'] = '200';
    const progressSeen: number[] = [];
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    // Five batches of 120 ms: 600 ms in total, more than the 200 ms budget,
    // but never 200 ms without progress.
    const batched: EmbeddingClient = {
      ...embeddingClient,
      embed: async (texts, options) => {
        if (texts.join(' ').includes('stalled')) {
          await sleep(400);
        } else {
          for (let i = 1; i <= 5; i++) {
            await sleep(120);
            options?.onProgress?.(i, 5);
            const row = h.db
              .prepare(`SELECT progress FROM rag_jobs WHERE status = 'running'`)
              .get() as {
              progress: number;
            };
            progressSeen.push(row.progress);
          }
        }
        return texts.map(() => [0.1, 0.2, 0.3, 0.4]);
      },
    };
    const files = new Map<string, FakeFile>([
      ['long.txt', { body: 'long document', etag: 'l1' }],
      ['stalled.txt', { body: 'stalled document', etag: 's1' }],
    ]);
    const h: Harness = makeHarness(files, undefined, batched);
    const job = await h.sync();
    expect(indexedPaths(h.db)).toEqual(['long.txt']);
    // Progress advanced between 0 and 1/2 while long.txt (1st of 2) was embedded.
    expect(progressSeen.some((p) => p > 0 && p < 0.5)).toBe(true);
    // The stalled embed is an engine problem, reported as such.
    expect(job['status']).toBe('failed');
    expect(job['failure_kind']).toBe('infrastructure');
    expect(String(job['error'])).toMatch(/stalled\.txt.*timed out/);
    await sleep(250); // let the abandoned embed settle before the DB closes
    assertConsistent(h.db);
  });
});

describe('runSyncJob — failed re-index of an indexed document', () => {
  const savedEnv = { ...process.env };
  beforeEach(() => {
    process.env['CALAME_RAG_LOCKED_RETRIES'] = '0';
    process.env['CALAME_RAG_MAX_DOC_BYTES'] = '1024';
    resetRememberedRejectionsForTests();
  });
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  const ingestError = (h: Harness, path: string): string | null | undefined =>
    (
      h.db.prepare(`SELECT ingest_error AS e FROM rag_documents WHERE path = ?`).get(path) as
        | { e: string | null }
        | undefined
    )?.e;

  /** Parser failing on demand, with a message quoting the document and a secret. */
  function flakyHarness(files: Map<string, FakeFile>) {
    const state = { failing: false, parsed: 0 };
    const h = makeHarness(files, async (_mime, buffer) => {
      state.parsed++;
      const text = buffer.toString('utf8');
      if (state.failing) throw new Error(`token=sk-secret-123 near "${text}"`);
      return { text };
    });
    return { h, state };
  }

  it('retries a rejected update on every sync, unchanged file included, then clears the error', async () => {
    const files = new Map<string, FakeFile>([['doc.txt', { body: 'version one', etag: 'v1' }]]);
    const { h, state } = flakyHarness(files);
    await h.sync();
    expect(ingestError(h, 'doc.txt')).toBeNull();

    files.set('doc.txt', { body: 'version two', etag: 'v2' });
    state.failing = true;
    for (let i = 0; i < 2; i++) {
      const parsedBefore = state.parsed;
      const job = await h.sync();
      expect(state.parsed).toBe(parsedBefore + 1);
      expect(job['rejected_documents']).toBe(1);
      expect(ingestError(h, 'doc.txt')).toBe(ingestFailureMessage('parse_failed'));
      expect(ingestError(h, 'doc.txt')).not.toMatch(/secret|version (one|two)/);
      expect(chunkTexts(h.db, 'doc.txt')).toEqual(['version one']);
    }

    state.failing = false;
    const ok = await h.sync();
    expect(ok['indexed_documents']).toBe(1);
    expect(ingestError(h, 'doc.txt')).toBeNull();
    expect(chunkTexts(h.db, 'doc.txt')).toEqual(['version two']);
    assertConsistent(h.db);

    // Healthy again: back on the etag fast-path.
    expect((await h.sync())['skipped_by_etag']).toBe(1);
  });

  it('clears the error when the file goes back to its indexed content', async () => {
    const files = new Map<string, FakeFile>([['doc.txt', { body: 'version one', etag: 'v1' }]]);
    const { h, state } = flakyHarness(files);
    await h.sync();
    files.set('doc.txt', { body: 'version two', etag: 'v2' });
    state.failing = true;
    await h.sync();
    expect(ingestError(h, 'doc.txt')).not.toBeNull();

    // Same etag as the indexed copy: must not be skipped with a stale error.
    files.set('doc.txt', { body: 'version one', etag: 'v1' });
    const job = await h.sync();
    expect(job['unchanged_documents']).toBe(1);
    expect(ingestError(h, 'doc.txt')).toBeNull();
    expect(chunkTexts(h.db, 'doc.txt')).toEqual(['version one']);
  });

  it('flags read failures too, with the reason but not the raw error', async () => {
    const files = new Map<string, FakeFile>([['doc.txt', { body: 'version one', etag: 'v1' }]]);
    const h = makeHarness(files);
    await h.sync();
    files.set('doc.txt', { body: errnoStream('EBUSY'), etag: 'v2' });
    await h.sync();
    expect(ingestError(h, 'doc.txt')).toBe(ingestFailureMessage('locked'));
    files.set('doc.txt', { body: 'x'.repeat(4096), etag: 'v3' });
    await h.sync();
    expect(ingestError(h, 'doc.txt')).toBe(ingestFailureMessage('too_large'));
    expect(chunkTexts(h.db, 'doc.txt')).toEqual(['version one']);
  });

  it('leaves unsupported documents on their own marker and fast-path', async () => {
    const mimeType = 'application/x-foo';
    const files = new Map<string, FakeFile>([['doc.xyz', { body: 'v1', mimeType, etag: 'v1' }]]);
    const h = makeHarness(files);
    await h.sync();
    const unsupported = ingestError(h, 'doc.xyz');
    expect(unsupported).toMatch(/^No RAG parser is registered/);
    expect((await h.sync())['skipped_by_etag']).toBe(1);

    // Touched, same bytes: the hash match must not make it look healthy.
    // Unreadable: there is no indexed version to warn about.
    files.set('doc.xyz', { body: 'v1', mimeType, etag: 'v2' });
    await h.sync();
    expect(ingestError(h, 'doc.xyz')).toBe(unsupported);
    files.set('doc.xyz', { body: errnoStream('EACCES'), mimeType, etag: 'v3' });
    await h.sync();
    expect(ingestError(h, 'doc.xyz')).toBe(unsupported);
  });
});

describe('per-file error helpers', () => {
  it('recognises Office temp files with POSIX and Windows separators', () => {
    expect(isOfficeTempFile('~$Rapport.docx')).toBe(true);
    expect(isOfficeTempFile('dossier/~$Rapport.docx')).toBe(true);
    expect(isOfficeTempFile('C:\\Users\\rafael\\Documents\\~$Rapport.docx')).toBe(true);
    expect(isOfficeTempFile('\\\\serveur\\partage\\~$note.docx')).toBe(true);
    expect(isOfficeTempFile('C:\\Users\\rafael\\Documents\\Rapport.docx')).toBe(false);
    expect(isOfficeTempFile('dossier/Rapport~$.docx')).toBe(false);
  });

  it('classifies Windows lock / access errors', () => {
    const errno = (code: string) => Object.assign(new Error(code), { code });
    expect(classifyReadError(errno('EBUSY'))?.kind).toBe('locked');
    expect(classifyReadError(errno('EPERM'))?.kind).toBe('locked');
    expect(classifyReadError(errno('EACCES'))?.kind).toBe('unreadable');
    expect(classifyReadError(errno('ENOENT'))?.kind).toBe('unreadable');
    expect(classifyReadError(new Error('HTTP 503'))).toBeNull();
    const rejected = new DocumentRejectedError('too_large', 'big');
    expect(classifyReadError(rejected)).toBe(rejected);
  });
});
