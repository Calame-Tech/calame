// Incremental sync of a local source, end to end: LocalFolderConnector →
// runSyncJob → IngestionPipeline → SqliteVecStore on a real on-disk
// CalameDatabase, over a folder created in a throw-away tmpdir.
//
//  - an unchanged resync embeds nothing and rewrites no chunk (same chunk
//    rows, same vector rows);
//  - a touched-but-identical file (new mtime, same bytes) is confirmed by its
//    content hash and not re-embedded either;
//  - a modified file is the only one re-embedded / re-chunked;
//  - a deleted file leaves the index (chunks + vectors gone, row soft-deleted);
//  - __pycache__/, *.pyc and known binaries are never listed, so rewriting
//    them never makes the source look modified; a not-yet-indexable user file
//    (image) is diagnosed once and then rides the etag fast-path.
//
// Never touches ~/.calame-vault or ~/ops-notes.

import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { CalameDatabase } from '../../database.js';
import { runRagMigrations } from '../../../../../ee/rag-core/src/storage/schema.js';
import { SqliteVecStore } from '../../../../../ee/rag-core/src/storage/sqlite-vec-store.js';
import { IngestionPipeline } from '../../../../../ee/rag-core/src/pipeline/ingest.js';
import { runSyncJob } from '../../../../../ee/rag-core/src/routes/rag-index.js';
import type { RagRouteDeps } from '../../../../../ee/rag-core/src/routes/types.js';
import type { EmbeddingClient } from '../../../../../ee/rag-core/src/types.js';
import { LocalFolderConnector } from '../../../../../ee/rag-connectors/src/local-folder.js';

const DIM = 8;

let dir: string;
let db: CalameDatabase;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'calame-incremental-'));
});
afterEach(async () => {
  db?.close();
  await rm(dir, { recursive: true, force: true });
});

interface JobRow {
  status: string;
  total_documents: number;
  indexed_documents: number;
  unchanged_documents: number;
  rejected_documents: number;
  gc_deleted: number;
  tokens_embedded: number;
}

it('re-indexes only what changed and drops what disappeared', async () => {
  const root = path.join(dir, 'notes');
  await mkdir(path.join(root, 'workflow', '__pycache__'), { recursive: true });
  const note = (name: string, words: string): string => `# ${name}\n\n${`${words} `.repeat(60)}\n`;
  await writeFile(path.join(root, 'a.md'), note('A', 'alpha'));
  await writeFile(path.join(root, 'b.md'), note('B', 'bravo'));
  await writeFile(path.join(root, 'c.md'), note('C', 'charlie'));
  await writeFile(path.join(root, 'workflow', 'journal.py'), 'def main():\n    return 0\n');
  await writeFile(path.join(root, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const binaries = [
    path.join(root, 'workflow', '__pycache__', 'journal.cpython-314.pyc'),
    path.join(root, 'workflow', 'stray.pyc'),
    path.join(root, 'native.so'),
    path.join(root, 'tool.exe'),
  ];
  for (const b of binaries) await writeFile(b, Buffer.from([0xcb, 0x0d, 0x0d, 0x0a, 1]));

  await mkdir(path.join(dir, 'store'));
  db = new CalameDatabase(path.join(dir, 'store'));
  const raw = db.raw;
  runRagMigrations({ raw });
  const embedded: string[] = [];
  const embeddingClient: EmbeddingClient = {
    dimensions: DIM,
    modelName: 'stub',
    embed: async (texts: string[]) => {
      embedded.push(...texts);
      return texts.map(() => Array.from({ length: DIM }, (_, i) => (i + 1) / DIM));
    },
  };
  const vectorStore = new SqliteVecStore(raw, DIM);
  const pipeline = new IngestionPipeline({ db: raw, vectorStore, embeddingClient });
  const connector = new LocalFolderConnector();
  const now = new Date().toISOString();
  raw
    .prepare(
      `INSERT INTO rag_sources
       (id,name,type,config_encrypted,embedding_setting_name,embedding_model_version,
        embedding_dimensions,tenant_id,created_at,updated_at)
       VALUES ('ops','OpsNoteProjet','local',?,'stub','stub',?,'default',?,?)`,
    )
    .run(JSON.stringify({ rootPath: root }), DIM, now, now);
  const deps = {
    db: raw,
    pipeline,
    vectorStore,
    decryptConfig: (v: string) => v,
    resolveConnector: () => connector,
    getTenantId: () => 'default',
  } as unknown as RagRouteDeps;

  let n = 0;
  const sync = async (): Promise<JobRow> => {
    const jobId = `job-${++n}`;
    raw
      .prepare(
        `INSERT INTO rag_jobs (id, source_id, status, progress, total_documents, processed_documents, tenant_id, started_at)
         VALUES (?, 'ops', 'pending', 0, 0, 0, 'default', ?)`,
      )
      .run(jobId, new Date(Date.now() + n).toISOString());
    embedded.length = 0;
    await runSyncJob(deps, 'ops', jobId);
    return raw.prepare(`SELECT * FROM rag_jobs WHERE id = ?`).get(jobId) as JobRow;
  };
  /** Chunk + vector rows, keyed by document path, with their SQLite rowids. */
  const indexState = (): Record<string, string> => {
    const rows = raw
      .prepare(
        `SELECT d.path AS path, c.id AS id, c.rowid AS rowid, c.text AS text
         FROM rag_chunks c JOIN rag_documents d ON d.id = c.document_id
         ORDER BY d.path, c.position`,
      )
      .all() as Array<{ path: string; id: string; rowid: number; text: string }>;
    const out: Record<string, string> = {};
    for (const r of rows) out[r.path] = `${out[r.path] ?? ''}|${r.id}@${r.rowid}:${r.text}`;
    return out;
  };
  const counts = () => ({
    chunks: (raw.prepare(`SELECT COUNT(*) AS n FROM rag_chunks`).get() as { n: number }).n,
    vectors: (raw.prepare(`SELECT COUNT(*) AS n FROM rag_chunks_vec`).get() as { n: number }).n,
  });
  const listedPaths = (): string[] =>
    (
      raw.prepare(`SELECT path FROM rag_documents ORDER BY path`).all() as Array<{
        path: string;
      }>
    ).map((r) => r.path);

  // 1. First sync: 3 notes + journal.py indexed, the image diagnosed as
  //    unsupported, bytecode and native binaries never listed.
  const first = await sync();
  expect(first).toMatchObject({ status: 'completed', total_documents: 5, indexed_documents: 4 });
  expect(listedPaths()).toEqual(['a.md', 'b.md', 'c.md', 'photo.png', 'workflow/journal.py']);
  expect(embedded.length).toBeGreaterThan(0);
  const before = indexState();
  const beforeCounts = counts();
  expect(beforeCounts.vectors).toBe(beforeCounts.chunks);

  // 2. Unchanged resync: nothing embedded, no chunk / vector rewritten.
  const unchanged = await sync();
  expect(unchanged).toMatchObject({
    status: 'completed',
    total_documents: 5,
    indexed_documents: 0,
    unchanged_documents: 5,
    rejected_documents: 0,
    gc_deleted: 0,
    tokens_embedded: 0,
  });
  expect(embedded).toEqual([]);
  expect(indexState()).toEqual(before);
  expect(counts()).toEqual(beforeCounts);

  // 3. Bytecode / binaries rewritten (as running the script does): the
  //    source is still unchanged.
  for (const b of binaries) await writeFile(b, Buffer.from([0xcb, 0x0d, 0x0d, 0x0a, 2, 3]));
  const afterBinaries = await sync();
  expect(afterBinaries).toMatchObject({
    total_documents: 5,
    indexed_documents: 0,
    unchanged_documents: 5,
  });
  expect(embedded).toEqual([]);
  expect(indexState()).toEqual(before);

  // 4. Touched but identical (new mtime, same bytes): the content hash
  //    confirms it, nothing is re-embedded or rewritten.
  const later = new Date(Date.now() + 60_000);
  await utimes(path.join(root, 'b.md'), later, later);
  const touched = await sync();
  expect(touched).toMatchObject({ indexed_documents: 0, unchanged_documents: 5 });
  expect(embedded).toEqual([]);
  expect(indexState()).toEqual(before);

  // 5. One file modified: only it is re-embedded and re-chunked.
  await writeFile(path.join(root, 'a.md'), note('A', 'alpha modifié'));
  const modified = await sync();
  expect(modified).toMatchObject({ indexed_documents: 1, unchanged_documents: 4 });
  expect(embedded.length).toBeGreaterThan(0);
  expect(embedded.every((t) => t.includes('alpha'))).toBe(true);
  const afterEdit = indexState();
  expect(afterEdit['a.md']).not.toEqual(before['a.md']);
  for (const p of ['b.md', 'c.md', 'workflow/journal.py']) expect(afterEdit[p]).toEqual(before[p]);
  expect(counts().vectors).toBe(counts().chunks);

  // 6. One file deleted: it leaves the index, the others are untouched.
  await unlink(path.join(root, 'c.md'));
  const deleted = await sync();
  expect(deleted).toMatchObject({ total_documents: 4, gc_deleted: 1, indexed_documents: 0 });
  expect(embedded).toEqual([]);
  const afterDelete = indexState();
  expect(afterDelete['c.md']).toBeUndefined();
  for (const p of ['a.md', 'b.md', 'workflow/journal.py'])
    expect(afterDelete[p]).toEqual(afterEdit[p]);
  const gone = raw.prepare(`SELECT deleted_at FROM rag_documents WHERE path = 'c.md'`).get() as {
    deleted_at: string | null;
  };
  expect(gone.deleted_at).not.toBeNull();
  expect(counts().vectors).toBe(counts().chunks);

  // 7. And the next tick is a no-op again.
  const quiet = await sync();
  expect(quiet).toMatchObject({ indexed_documents: 0, unchanged_documents: 4, gc_deleted: 0 });
  expect(embedded).toEqual([]);
  expect(indexState()).toEqual(afterDelete);
});
