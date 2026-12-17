// Memory regression guard for the RAG polling path. Investigation of the
// vault that died on "JavaScript heap out of memory" (~3.9 GB after ~14 days
// of polling an unchanged local source every ~5 min, ~16 900 syncs) showed
// that every tick rides the etag fast-path and that this path does NOT retain
// memory (+0.29 MB over 550 measured syncs on main / v0.8.8). This test keeps
// it that way: it drives the production sync path — SyncQueue → runSyncJob →
// LocalFolderConnector → IngestionPipeline → SqliteVecStore on a real on-disk
// CalameDatabase — hundreds of times over a small, unchanged folder created
// in a throw-away tmpdir, and checks that the heap (measured after a forced
// GC) does not keep growing. It also checks that a __pycache__/*.pyc is no
// longer listed at all.
//
// Never touches ~/.calame-vault or ~/ops-notes: everything lives under
// os.tmpdir() and is removed in afterEach.

import { afterEach, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { CalameDatabase } from '../../database.js';
import { runRagMigrations } from '../../../../../ee/rag-core/src/storage/schema.js';
import { SqliteVecStore } from '../../../../../ee/rag-core/src/storage/sqlite-vec-store.js';
import { IngestionPipeline } from '../../../../../ee/rag-core/src/pipeline/ingest.js';
import { SyncQueue } from '../../../../../ee/rag-core/src/jobs/sync-queue.js';
import { runSyncJob } from '../../../../../ee/rag-core/src/routes/rag-index.js';
import type { RagRouteDeps } from '../../../../../ee/rag-core/src/routes/types.js';
import type { EmbeddingClient } from '../../../../../ee/rag-core/src/types.js';
import { LocalFolderConnector } from '../../../../../ee/rag-connectors/src/local-folder.js';

const DIM = 8;
const SYNCS = Number.parseInt(process.env['CALAME_TEST_SYNC_LEAK_ITERATIONS'] ?? '', 10) || 600;
const WARMUP = 50;
/**
 * Allowed heap growth between the end of the warm-up and the last sync. A
 * retention of even ~1 KB per sync over 550 measured syncs, or of a few
 * hundred bytes per document visit (73 docs/sync in production), lands well
 * above this; GC noise after a forced full collection stays far below it.
 */
const MAX_GROWTH_BYTES = 2 * 1024 * 1024;

/** `global.gc` when the runner was started with --expose-gc, else enable it at runtime. */
function getGc(): () => void {
  const existing = (globalThis as { gc?: () => void }).gc;
  if (typeof existing === 'function') return existing;
  setFlagsFromString('--expose-gc');
  return runInNewContext('gc') as () => void;
}

function heapAfterGc(gc: () => void): number {
  gc();
  gc();
  return process.memoryUsage().heapUsed;
}

let dir: string | undefined;
let db: CalameDatabase | undefined;
afterEach(async () => {
  db?.close();
  db = undefined;
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

it(`heap stays flat across ${SYNCS} syncs of an unchanged local source`, async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'calame-sync-leak-'));
  const root = path.join(dir, 'notes');
  await mkdir(path.join(root, 'projets'), { recursive: true });
  await mkdir(path.join(root, 'workflow', '__pycache__'), { recursive: true });
  for (let i = 0; i < 12; i++) {
    await writeFile(
      path.join(root, 'projets', `2026-12-${String(i + 1).padStart(2, '0')}.md`),
      `# Journal ${i}\n\n## projet\n\n### ticket\n\n${'Une ligne de journal. '.repeat(40)}\n`,
    );
  }
  await writeFile(path.join(root, 'workflow', 'journal.py'), 'def main():\n    return 0\n');
  // A compiled .pyc: discovered by the listing but never indexable.
  await writeFile(
    path.join(root, 'workflow', '__pycache__', 'journal.cpython-312.pyc'),
    Buffer.from([0x55, 0x0d, 0x0d, 0x0a, 0, 0, 0, 0, 0xe3, 0, 0, 0]),
  );
  await mkdir(path.join(dir, 'store'));

  db = new CalameDatabase(path.join(dir, 'store'));
  runRagMigrations({ raw: db.raw });
  const raw = db.raw;
  const embeddingClient: EmbeddingClient = {
    dimensions: DIM,
    modelName: 'leak-stub',
    embed: async (texts: string[]) => {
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
        embedding_dimensions,tenant_id,created_at,updated_at,polling_interval_seconds)
       VALUES ('ops','OpsNoteProjet','local',?,'leak-stub','leak-stub',?,'default',?,?,300)`,
    )
    .run(JSON.stringify({ rootPath: root }), DIM, now, now);

  // Same wiring as packages/cli/src/rag-runtime.ts: logger + audit hooks that
  // format every line, a SyncQueue whose runJob builds the deps per job, and
  // the shared triggerSync (INSERT pending row → enqueue).
  const sink = (msg: string): void => {
    void msg;
  };
  const log = { info: sink, warn: sink, debug: sink };
  const queue: SyncQueue = new SyncQueue({
    runJob: (sourceId, jobId) =>
      runSyncJob(
        {
          db: raw,
          pipeline,
          vectorStore,
          syncQueue: queue,
          decryptConfig: (v: string) => v,
          encryptConfig: (v: string) => v,
          resolveConnector: (type: string) => (type === 'local' ? connector : null),
          getTenantId: () => 'default',
          onAudit: (entry: { type: string; payload: unknown }) =>
            sink(`[rag-audit] ${entry.type} ${JSON.stringify(entry.payload)}`),
          logger: log,
        } as unknown as RagRouteDeps,
        sourceId,
        jobId,
      ),
  });
  const triggerSync = (sourceId: string): string | null => {
    const jobId = randomUUID();
    raw
      .prepare(
        `INSERT INTO rag_jobs
         (id, source_id, status, progress, total_documents, processed_documents,
          skipped_by_etag, gc_deleted, tenant_id, started_at)
         VALUES (?, ?, 'pending', 0, 0, 0, 0, 0, 'default', ?)`,
      )
      .run(jobId, sourceId, new Date().toISOString());
    if (!queue.enqueue(sourceId, jobId)) {
      raw.prepare(`DELETE FROM rag_jobs WHERE id = ?`).run(jobId);
      return null;
    }
    return jobId;
  };

  const gc = getGc();
  let baseline = 0;
  const samples: number[] = [];
  for (let i = 0; i < SYNCS; i++) {
    expect(triggerSync('ops')).not.toBeNull();
    await queue.drain();
    if (i === WARMUP - 1) {
      baseline = heapAfterGc(gc);
    }
    if (i >= WARMUP && (i + 1) % 50 === 0) samples.push(heapAfterGc(gc));
  }
  const final = heapAfterGc(gc);
  const growth = final - baseline;
  const mb = (n: number): string => (n / 1048576).toFixed(2);
  console.info(
    `[rag-sync-leak] ${SYNCS} syncs: heap after warm-up ${mb(baseline)} MB, ` +
      `final ${mb(final)} MB, growth ${mb(growth)} MB ` +
      `(${Math.round(growth / (SYNCS - WARMUP))} B/sync); samples MB: ${samples.map(mb).join(' ')}`,
  );

  // Sanity: the jobs really ran to completion against the tmp source.
  const last = raw.prepare(`SELECT status FROM rag_jobs ORDER BY rowid DESC LIMIT 1`).get() as {
    status: string;
  };
  expect(last.status).toBe('completed');
  // 12 notes + journal.py: the bytecode cache is excluded by default.
  const listed = raw
    .prepare(`SELECT total_documents AS n FROM rag_jobs ORDER BY rowid DESC LIMIT 1`)
    .get() as { n: number };
  expect(listed.n).toBe(13);
  const pyc = raw
    .prepare(`SELECT COUNT(*) AS n FROM rag_documents WHERE path LIKE '%.pyc'`)
    .get() as { n: number };
  expect(pyc.n).toBe(0);
  expect(growth).toBeLessThan(MAX_GROWTH_BYTES);
}, 300_000);
