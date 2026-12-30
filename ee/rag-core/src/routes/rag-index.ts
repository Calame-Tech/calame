// SPDX-License-Identifier: BUSL-1.1
// Copyright (c) 2026 Calame Tech inc. Licensed under the Business Source License 1.1.
// See ee/LICENSE.BUSL at the root of the ee/ directory for terms.

import type { Express, Request, Response } from 'express';
import type { Database as BetterSqlite3Database } from 'better-sqlite3';
import { nanoid } from 'nanoid';
import type {
  RagFolder,
  RagJob,
  RagJobFailureKind,
  RagJobRejectedFile,
  RagJobStatus,
  RagSource,
  RagSourceType,
} from '../types.js';
import { RAG_LISTING_SKIP_TOO_LARGE_PREFIX, isUnsupportedFormatIngestError } from '../types.js';
import type { ConnectorLike, RagRouteDeps } from './types.js';
import { EmbeddingCapExceededError } from '../jobs/embedding-cap.js';
import { UnsupportedMimeTypeError } from '../parsers/index.js';
import {
  DocumentRejectedError,
  ingestFailureMessage,
  isOfficeTempFile,
} from '../pipeline/document-errors.js';
import { fetchDocumentBytes, readDocTimeoutMs, withTimeout } from './sync-io.js';
import { timePhase } from '../pipeline/phase-timings.js';
import { logSyncHeap } from '../jobs/heap-guard.js';
import {
  forgetRejection,
  recallRejection,
  rememberRejection,
} from '../pipeline/rejection-memory.js';

/**
 * Resolve the tenant id for a request, falling back to the literal
 * `'default'` when the host hasn't wired a resolver (e.g. test deps).
 */
function resolveTenantId(deps: RagRouteDeps, req?: Request): string {
  return deps.getTenantId ? deps.getTenantId(req) : 'default';
}

interface SourceRow {
  id: string;
  name: string;
  type: string;
  config_encrypted: string;
  embedding_setting_name: string;
  embedding_model_version: string;
  tenant_id: string;
  created_at: string;
  updated_at: string;
  last_sync_at: string | null;
  /** Phase 12 (Q7) soft-delete marker — non-null sources are off-limits to sync. */
  deleted_at: string | null;
}

interface JobRow {
  id: string;
  source_id: string;
  status: string;
  progress: number;
  total_documents: number;
  processed_documents: number;
  skipped_by_etag: number;
  gc_deleted: number;
  tokens_embedded: number | null;
  indexed_documents?: number | null;
  unchanged_documents?: number | null;
  rejected_documents?: number | null;
  rejected_files?: string | null;
  failure_kind?: string | null;
  current_document?: string | null;
  current_document_started_at?: string | null;
  error: string | null;
  tenant_id: string;
  started_at: string;
  finished_at: string | null;
}

/**
 * Mini shape used by the etag fast-path. Intentionally NOT reusing
 * `DocumentRow` from `pipeline/ingest.ts` (private to the pipeline) — only the
 * columns we need to decide whether to skip a fetch.
 */
interface ExistingDocLookupRow {
  id: string;
  etag: string | null;
  deleted_at: string | null;
  ingest_error: string | null;
}

function rowToSource(row: SourceRow): RagSource {
  return {
    id: row.id,
    name: row.name,
    type: row.type as RagSourceType,
    configEncrypted: row.config_encrypted,
    embeddingSettingName: row.embedding_setting_name,
    embeddingModelVersion: row.embedding_model_version,
    // Defensive `?? 'default'` for fixtures that hand-roll rows without
    // going through `runRagMigrations` — projections lands as undefined
    // at runtime when the column isn't present.
    tenantId: row.tenant_id ?? 'default',
    // Normalize undefined → null for fixtures that bypass the v8 migration.
    deletedAt: row.deleted_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.last_sync_at !== null ? { lastSyncAt: row.last_sync_at } : {}),
  };
}

function rowToJob(row: JobRow): RagJob {
  return {
    id: row.id,
    sourceId: row.source_id,
    status: row.status as RagJobStatus,
    progress: row.progress,
    totalDocuments: row.total_documents,
    processedDocuments: row.processed_documents,
    skippedByEtag: row.skipped_by_etag,
    gcDeleted: row.gc_deleted,
    // Defensive `?? 0` for fixtures or pre-v7 rows that bypass the migration.
    tokensEmbedded: row.tokens_embedded ?? 0,
    // Defensive `?? 0` / `?? null` for pre-v11 rows and fixtures.
    indexedDocuments: row.indexed_documents ?? 0,
    unchangedDocuments: row.unchanged_documents ?? 0,
    rejectedDocuments: row.rejected_documents ?? 0,
    rejectedFiles: parseRejectedFiles(row.rejected_files ?? null),
    failureKind: (row.failure_kind ?? null) as RagJobFailureKind | null,
    currentDocument: row.current_document ?? null,
    currentDocumentStartedAt: row.current_document_started_at ?? null,
    error: row.error,
    tenantId: row.tenant_id ?? 'default',
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

/** Decode `rag_jobs.rejected_files` — tolerant of NULL / malformed JSON. */
function parseRejectedFiles(raw: string | null): RagJobRejectedFile[] {
  if (raw === null || raw === '') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as RagJobRejectedFile[]) : [];
  } catch {
    return [];
  }
}

/**
 * Max rejected files kept (path + reason) on one job row. Beyond this the
 * count in `rejected_documents` stays exact but the list is truncated, so a
 * folder of 50 000 broken files cannot bloat the job row / the history
 * response. The server log still has every rejected path.
 */
const MAX_REJECTED_FILES_RECORDED = 200;

function sendError(res: Response, status: number, message: string): void {
  res.status(status).json({ error: message });
}

/**
 * Look up the indexed copy of a document by `(source_id, path)`. Returns the
 * minimal shape required by the etag fast-path: the id, the previously
 * recorded etag and the soft-delete marker. Returns `null` when no row exists.
 */
function lookupExistingDoc(
  db: BetterSqlite3Database,
  sourceId: string,
  path: string,
): { etag: string | null; deletedAt: string | null; ingestError: string | null } | null {
  const row = db
    .prepare<
      [string, string],
      ExistingDocLookupRow
    >(`SELECT id, etag, deleted_at, ingest_error FROM rag_documents WHERE source_id = ? AND path = ?`)
    .get(sourceId, path);
  if (!row) return null;
  return { etag: row.etag, deletedAt: row.deleted_at, ingestError: row.ingest_error };
}

/** Recursively walk a connector to enumerate every document under a source. */
async function walkConnector(
  connector: ConnectorLike,
  config: Record<string, unknown>,
  sourceId: string,
  tenantId: string,
  db: BetterSqlite3Database,
): Promise<
  Array<{
    doc: Awaited<ReturnType<ConnectorLike['listDocuments']>>[number];
    folder: RagFolder | null;
  }>
> {
  const out: Array<{
    doc: Awaited<ReturnType<ConnectorLike['listDocuments']>>[number];
    folder: RagFolder | null;
  }> = [];

  // Prepared once and reused across all recursive `visit` calls. INSERT OR
  // IGNORE makes this idempotent: folder ids are stable per connector, so
  // re-syncs that re-encounter the same folder are a no-op. The row MUST be
  // present before `ingestDocument` writes a `rag_documents` row that carries
  // `folder_id` — the foreign key constraint requires it.
  const insertFolder = db.prepare(
    `INSERT OR IGNORE INTO rag_folders (id, source_id, parent_id, path, name, tenant_id)
		 VALUES (?, ?, ?, ?, ?, ?)`,
  );

  async function visit(folder: RagFolder | undefined): Promise<void> {
    const folderArg = folder ? { id: folder.id, path: folder.path } : undefined;
    const docs = await connector.listDocuments(config, sourceId, folderArg);
    for (const d of docs) {
      out.push({ doc: d, folder: folder ?? null });
    }
    const subfolders = await connector.listFolders(config, sourceId, folderArg);
    for (const sf of subfolders) {
      // Persist BEFORE recursing/ingesting docs — the foreign key on
      // rag_documents.folder_id requires this row to exist. INSERT OR IGNORE
      // makes this idempotent across re-syncs (folder ids are stable per
      // connector and act as a natural upsert key).
      insertFolder.run(sf.id, sourceId, folder?.id ?? null, sf.path, sf.name, tenantId);
      // Connectors don't know about tenancy; the folder inherits the
      // parent source's tenant. This keeps the pipeline downstream from
      // having to defensively check `?? 'default'` at every consumer.
      await visit({ ...sf, tenantId });
    }
  }

  await visit(undefined);
  return out;
}

/**
 * True when the stored row still serves an indexed version of the document:
 * not deleted, and not a metadata-only "unsupported format" row.
 */
function hasIndexedVersion(existing: ReturnType<typeof lookupExistingDoc>): boolean {
  return (
    existing !== null &&
    existing.deletedAt === null &&
    (existing.ingestError === null || !isUnsupportedFormatIngestError(existing.ingestError))
  );
}

/**
 * Truncate a message string to `maxLen` characters, appending an ellipsis
 * when truncation occurs. Null-safe: returns '' for null input.
 */
function truncateMessage(msg: string | null, maxLen: number): string {
  if (msg === null) return '';
  if (msg.length <= maxLen) return msg;
  return msg.slice(0, maxLen - 1) + '…';
}

/**
 * Read the maximum number of consecutive per-document failures before the
 * sync worker aborts the job early. Sourced from the
 * `CALAME_RAG_SYNC_MAX_CONSECUTIVE_FAILURES` environment variable.
 *
 * - Default: 5
 * - Set to 0 to disable the circuit-breaker entirely.
 */
function readMaxConsecutiveFailures(): number {
  const raw = process.env['CALAME_RAG_SYNC_MAX_CONSECUTIVE_FAILURES'];
  if (raw === undefined) return 5;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) return 5;
  return parsed;
}

/**
 * Execute a sync job end-to-end against a source. The job row MUST already
 * exist in `rag_jobs` (status `'pending'`); this function transitions it to
 * `'running'`, walks the connector, ingests / skips / GCs documents, and
 * finally writes the terminal state (`'completed'` | `'failed'`).
 *
 * Never throws — failures are persisted on the job row and reported via the
 * audit hook. Designed to be called from a background worker (see
 * {@link SyncQueue}); callers MUST NOT use the return value to decide HTTP
 * status, since by the time this resolves the HTTP 202 has already been sent.
 *
 * Tests can call this directly to drive the full sync pipeline against a fake
 * connector + pipeline.
 */
export async function runSyncJob(
  deps: RagRouteDeps,
  sourceId: string,
  jobId: string,
): Promise<void> {
  // Heap guard: debug line at the start and end of every sync, warning at the
  // end when the heap is above CALAME_HEAP_WARN_MB (default 75 % of the limit).
  logSyncHeap(deps.logger, sourceId, jobId, 'start');
  try {
    await runSyncJobBody(deps, sourceId, jobId);
  } finally {
    logSyncHeap(deps.logger, sourceId, jobId, 'end');
  }
}

async function runSyncJobBody(deps: RagRouteDeps, sourceId: string, jobId: string): Promise<void> {
  try {
    const row = deps.db
      .prepare<[string], SourceRow>(`SELECT * FROM rag_sources WHERE id = ?`)
      .get(sourceId);
    if (!row) {
      // Source vanished between enqueue and worker pick-up. Mark the job
      // failed and bail.
      deps.db
        .prepare(
          `UPDATE rag_jobs SET status = 'failed', failure_kind = 'source', error = ?, finished_at = ? WHERE id = ?`,
        )
        .run(`Source "${sourceId}" not found.`, new Date().toISOString(), jobId);
      deps.onAudit?.({
        type: 'rag.sync.failed',
        payload: { sourceId, jobId, error: 'source not found' },
        timestamp: new Date().toISOString(),
      });
      return;
    }
    // Source was soft-deleted between enqueue and worker pick-up. Treat the
    // same as "vanished" — mark the job failed and bail without touching
    // the source's stale documents. The cleanup cron will hard-delete the
    // source (and this job row) once the retention window expires.
    if (row.deleted_at !== null) {
      deps.db
        .prepare(
          `UPDATE rag_jobs SET status = 'failed', failure_kind = 'source', error = ?, finished_at = ? WHERE id = ?`,
        )
        .run(
          `Source "${sourceId}" was deleted while the job was queued.`,
          new Date().toISOString(),
          jobId,
        );
      deps.onAudit?.({
        type: 'rag.sync.failed',
        payload: { sourceId, jobId, error: 'source soft-deleted' },
        timestamp: new Date().toISOString(),
      });
      return;
    }
    const source = rowToSource(row);

    const connector = deps.resolveConnector?.(source.type);
    if (!connector) {
      const msg =
        `Connector for source type "${source.type}" is not installed. ` +
        `Install @calame-ee/rag-connectors or wait until the connector lands.`;
      deps.db
        .prepare(
          `UPDATE rag_jobs SET status = 'failed', failure_kind = 'source', error = ?, finished_at = ? WHERE id = ?`,
        )
        .run(msg, new Date().toISOString(), jobId);
      deps.onAudit?.({
        type: 'rag.sync.failed',
        payload: { sourceId, jobId, error: msg },
        timestamp: new Date().toISOString(),
      });
      return;
    }

    let config: Record<string, unknown>;
    try {
      config = JSON.parse(deps.decryptConfig(row.config_encrypted)) as Record<string, unknown>;
    } catch (err: unknown) {
      const m = err instanceof Error ? err.message : String(err);
      deps.db
        .prepare(
          `UPDATE rag_jobs SET status = 'failed', failure_kind = 'source', error = ?, finished_at = ? WHERE id = ?`,
        )
        .run(`Failed to decrypt source configuration: ${m}`, new Date().toISOString(), jobId);
      deps.onAudit?.({
        type: 'rag.sync.failed',
        payload: { sourceId, jobId, error: m },
        timestamp: new Date().toISOString(),
      });
      return;
    }

    // Transition pending → running. We do this once we have all the inputs
    // we need; if the source / connector / config lookup failed above we
    // leave the row at its terminal `failed` state without ever flipping to
    // running, which keeps the UI accurate.
    const startedAt = new Date().toISOString();
    deps.db
      .prepare(`UPDATE rag_jobs SET status = 'running', started_at = ? WHERE id = ?`)
      .run(startedAt, jobId);

    deps.onAudit?.({
      type: 'rag.sync.started',
      payload: { sourceId, jobId },
      timestamp: startedAt,
    });

    let entries: Awaited<ReturnType<typeof walkConnector>>;
    try {
      const walk = () => walkConnector(connector, config, source.id, source.tenantId, deps.db);
      entries = await timePhase(deps.onSyncPhaseTiming, 'walk', walk);
    } catch (err: unknown) {
      const m = err instanceof Error ? err.message : String(err);
      deps.db
        .prepare(
          `UPDATE rag_jobs SET status = 'failed', failure_kind = 'source', error = ?, finished_at = ? WHERE id = ?`,
        )
        .run(m, new Date().toISOString(), jobId);
      deps.onAudit?.({
        type: 'rag.sync.failed',
        payload: { sourceId, jobId, error: m },
        timestamp: new Date().toISOString(),
      });
      return;
    }

    // Office owner/lock files (`~$Report.docx`) are never real documents —
    // Word creates one next to every open file. Drop them before counting so
    // they neither fail nor appear in the summary; a stale indexed copy (from
    // before this filter existed) is GC'd below since its path is no longer
    // listed.
    const officeTempCount = entries.length;
    entries = entries.filter((e) => !isOfficeTempFile(e.doc.path));
    if (entries.length !== officeTempCount) {
      deps.logger?.info(
        `[rag-sync] ignored ${officeTempCount - entries.length} Office temp file(s) (~$*)`,
        { component: `rag-sync/${source.id}` },
      );
    }

    deps.db
      .prepare(`UPDATE rag_jobs SET total_documents = ? WHERE id = ?`)
      .run(entries.length, jobId);

    let processed = 0;
    // `failures` counts errors that are NOT a property of one file — storage
    // or embedding engine errors, soft timeouts of the ingest step, unknown
    // connector errors. Any of them makes the job `failed` (infrastructure).
    // Per-file rejections are tracked separately in `rejectedFiles` and leave
    // the job `completed` (with files ignored).
    let failures = 0;
    let skippedByEtag = 0;
    let skippedUnsupported = 0;
    let skippedTooLarge = 0;
    let gcDeleted = 0;
    // Sync report: indexed = (re)embedded and written; unchanged = etag
    // fast-path OR content-hash match; rejected = ignored / in error for a
    // reason of their own. processed = indexed + unchanged + rejected +
    // failures (the GC pass is reported separately).
    let indexedDocs = 0;
    let unchangedDocs = 0;
    let rejectedDocs = 0;
    const rejectedFiles: RagJobRejectedFile[] = [];
    let lastRejection: string | null = null;
    // Accumulated sum of chunk.tokenCount across every document that was
    // actually embedded by this job. Fast-path (hash-match) docs do not
    // contribute — the pipeline's `onTokensEmbedded` hook only fires after
    // a successful re-embed. Persisted in a single UPDATE at the end of
    // the job so the usage endpoint can aggregate per source / period.
    let tokensEmbeddedThisJob = 0;
    let lastError: string | null = null;
    // Sticky flag set when ANY per-document error was an
    // EmbeddingCapExceededError. Surfaced in the terminal audit event
    // (`payload.reason = 'cap_exceeded'`) so operators can filter the
    // audit log without re-parsing the error string. We bubble out of
    // the per-document loop on the first hit since every subsequent doc
    // would observe the same condition.
    let capExceeded = false;
    // Circuit-breaker: abort the loop after this many consecutive failures.
    // 0 disables the breaker entirely. Sourced from
    // CALAME_RAG_SYNC_MAX_CONSECUTIVE_FAILURES (default 5).
    const maxConsecutiveFailures = readMaxConsecutiveFailures();
    let consecutiveFailures = 0;
    let circuitBroken = false;

    const progressStmt = deps.db.prepare(
      `UPDATE rag_jobs
			 SET processed_documents = ?, progress = ?, skipped_by_etag = ?, indexed_documents = ?,
			     unchanged_documents = ?, rejected_documents = ?, error = ?
			 WHERE id = ?`,
    );
    /**
     * Persist the counters after each document so the UI progresses steadily.
     * `currentFraction` (0..1) is the share of the CURRENT document already
     * embedded, so progress also moves inside one long document.
     */
    const writeProgress = (currentFraction = 0): void => {
      const errorSummary =
        failures > 0
          ? `${failures}/${processed} failed so far; last: ${truncateMessage(lastError, 200)}`
          : rejectedDocs > 0
            ? `${rejectedDocs} doc(s) skipped so far; last: ${truncateMessage(lastRejection, 200)}`
            : null;
      progressStmt.run(
        processed,
        entries.length === 0 ? 1 : (processed + currentFraction) / entries.length,
        skippedByEtag,
        indexedDocs,
        unchangedDocs,
        rejectedDocs,
        errorSummary,
        jobId,
      );
    };
    const rejectedStmt = deps.db.prepare(`UPDATE rag_jobs SET rejected_files = ? WHERE id = ?`);
    /** Record one file the sync ignores, with a readable reason for the history. */
    const recordRejection = (path: string, kind: string, reason: string): void => {
      rejectedDocs++;
      lastRejection = `${path}: ${reason}`;
      if (rejectedFiles.length < MAX_REJECTED_FILES_RECORDED) {
        rejectedFiles.push({ path, kind, reason });
        rejectedStmt.run(JSON.stringify(rejectedFiles), jobId);
      }
    };
    /**
     * Flag an indexed document whose refresh just failed: its last indexed
     * version stays searchable, but no longer silently. Etag and hash are left
     * alone (they describe that version), so the next sync retries the file.
     * Best effort — if storage itself is failing, the sync already reports it.
     */
    const markStale = (path: string, code: Parameters<typeof ingestFailureMessage>[0]): void => {
      try {
        if (!hasIndexedVersion(lookupExistingDoc(deps.db, source.id, path))) return;
        deps.db
          .prepare(`UPDATE rag_documents SET ingest_error = ? WHERE source_id = ? AND path = ?`)
          .run(ingestFailureMessage(code), source.id, path);
      } catch (err: unknown) {
        const m = err instanceof Error ? err.message : String(err);
        deps.logger?.warn(`[rag-sync] could not flag ${path} as out of date: ${m}`, {
          component: `rag-sync/${source.id}`,
        });
      }
    };
    // The file being worked on is written BEFORE its fetch/parse starts, so
    // the history shows which file is running (and since when) even while a
    // slow or stuck one runs into its timeout and the counters don't move.
    const currentDocStmt = deps.db.prepare(
      `UPDATE rag_jobs SET current_document = ?, current_document_started_at = ? WHERE id = ?`,
    );

    let entryIndex = 0;
    for (const { doc, folder } of entries) {
      deps.logger?.info(
        `[rag-sync] ingesting doc ${entryIndex + 1}/${entries.length}: ${doc.path}`,
        { component: `rag-sync/${source.id}` },
      );
      try {
        // Listing-time skip: the connector flagged this file at DISCOVERY
        // (today: over the size cap) — never fetch it. Counted separately so
        // the sync summary stays honest. The path stays in `entries`, so a
        // previously indexed copy is not GC'd — it just stops refreshing.
        const listingError = doc.ingestError ?? null;
        if (listingError !== null && listingError.startsWith(RAG_LISTING_SKIP_TOO_LARGE_PREFIX)) {
          skippedTooLarge++;
          recordRejection(doc.path, 'too_large', listingError);
          markStale(doc.path, 'too_large');
          processed++;
          consecutiveFailures = 0; // a deliberate skip is not a failure
          deps.logger?.info(`[rag-sync] SKIPPED (too large) ${doc.path}: ${listingError}`, {
            component: `rag-sync/${source.id}`,
          });
          writeProgress();
          entryIndex++;
          continue;
        }

        // Etag pre-fetch fast-path: if the connector reports a non-empty
        // etag and our indexed copy has the same etag (and is not
        // soft-deleted), skip both the network fetch and the ingest.
        // Without this, the pipeline only short-circuits on sha256
        // AFTER the buffer has been fetched — wasteful for S3/HTTP.
        const docEtag = doc.etag ?? null;
        const existing = lookupExistingDoc(deps.db, source.id, doc.path);
        if (docEtag !== null && docEtag !== '') {
          if (
            existing !== null &&
            existing.deletedAt === null &&
            existing.etag === docEtag &&
            // Docs whose last re-index failed (parser crash, embedding
            // outage, …) are retried every sync. Docs whose
            // failure is the deterministic "unsupported format" kind are
            // skipped like healthy ones while their etag is unchanged: the
            // outcome cannot change until the file itself does, so they are
            // fetched/diagnosed once and then ride the fast-path. A changed
            // file (new etag) retries them — as does deleting and recreating
            // the source (DELETE /api/rag/sources/:id/permanent), which is
            // also how a newly added parser eventually picks them up.
            // (POST /api/rag/reindex is a dimension migration, not a force
            // re-read — it no-ops at the same dimension.)
            // TODO(follow-up): a per-source force-resync (one run that
            // ignores stored etags) would be a cheaper recovery than
            // delete + recreate.
            (existing.ingestError === null || isUnsupportedFormatIngestError(existing.ingestError))
          ) {
            skippedByEtag++;
            unchangedDocs++;
            processed++;
            consecutiveFailures = 0; // etag-skip is not a failure
            deps.logger?.info(`[rag-sync] etag-skip ${doc.path}`, {
              component: `rag-sync/${source.id}`,
            });
            writeProgress();
            entryIndex++;
            continue;
          }
        }

        // Same bytes as a previous content-stable rejection (corrupt, parser
        // timeout, too large): report it again without re-reading/re-parsing.
        // Not when an older version is still being served: search would stay
        // out of date, so that file is retried on every sync.
        const remembered = hasIndexedVersion(existing)
          ? null
          : recallRejection(source.id, doc.path, docEtag);
        if (remembered !== null) {
          recordRejection(doc.path, remembered.kind, remembered.reason);
          processed++;
          deps.logger?.info(`[rag-sync] REJECTED (unchanged since last failure) ${doc.path}`, {
            component: `rag-sync/${source.id}`,
          });
          writeProgress();
          entryIndex++;
          continue;
        }

        currentDocStmt.run(doc.path, new Date().toISOString(), jobId);
        const docTimeoutMs = readDocTimeoutMs();
        deps.logger?.info(`[rag-sync] fetch ${doc.path}`, {
          component: `rag-sync/${source.id}`,
        });
        const fetched = await timePhase(deps.onSyncPhaseTiming, 'read', () =>
          fetchDocumentBytes(connector, config, source.id, doc, docTimeoutMs),
        );
        const buffer = fetched.buffer;
        deps.logger?.info(
          `[rag-sync] ingest ${doc.path} (${buffer.byteLength} bytes, ${fetched.mimeType})`,
          { component: `rag-sync/${source.id}` },
        );
        let unchanged = false;
        let resetDocTimeout = (): void => {};
        // Embedding progress inside the document: move the progress bar (at
        // most once a second — each write is an UPDATE) and keep the soft
        // timeout from cutting off a long document that is still advancing.
        let lastProgressWrite = 0;
        const onEmbedProgress = (done: number, total: number): void => {
          resetDocTimeout();
          const now = Date.now();
          if (now - lastProgressWrite < 1000 || total === 0) return;
          lastProgressWrite = now;
          writeProgress(done / total);
        };
        try {
          await withTimeout(
            deps.pipeline.ingestDocument({
              source,
              folder,
              path: doc.path,
              mimeType: fetched.mimeType,
              buffer,
              etag: docEtag,
              // Per-job override of the pipeline-level hook so this counter
              // stays scoped to the current sync. The pipeline only fires
              // the hook on actual re-embeds (skipped fast-path → no fire).
              onTokensEmbedded: (count: number) => {
                tokensEmbeddedThisJob += count;
              },
              onUnchanged: () => {
                unchanged = true;
              },
              onEmbedProgress,
            }),
            docTimeoutMs,
            `ingestDocument(${doc.path})`,
            (reset) => {
              resetDocTimeout = reset;
            },
          );
        } catch (ingestErr: unknown) {
          if (ingestErr instanceof UnsupportedMimeTypeError) {
            // Persist a metadata-only row so the file appears in the
            // tree view with a "Format non supporté" badge. We do this
            // inside the inner try/catch so the outer `fetched`/`buffer`
            // are still in scope.
            deps.pipeline.markDocumentUnsupported(
              {
                source,
                folder,
                path: doc.path,
                mimeType: fetched.mimeType,
                buffer,
                etag: docEtag,
              },
              ingestErr.message,
            );
          }
          throw ingestErr;
        }
        if (unchanged) unchangedDocs++;
        else indexedDocs++;
        forgetRejection(source.id, doc.path);
        deps.logger?.info(`[rag-sync] OK ${doc.path}`, { component: `rag-sync/${source.id}` });
        consecutiveFailures = 0;
      } catch (err: unknown) {
        if (err instanceof UnsupportedMimeTypeError) {
          skippedUnsupported++;
          recordRejection(doc.path, 'unsupported', err.message);
          consecutiveFailures = 0; // reset — this isn't a failure of the embedding pipeline
          deps.logger?.info(`[rag-sync] SKIPPED (unsupported MIME) ${doc.path}: ${err.message}`, {
            component: `rag-sync/${source.id}`,
          });
        } else if (err instanceof DocumentRejectedError) {
          // Per-file rejection (corrupt, parser timeout, too large, locked,
          // unreadable): record it with the file path and move on. It says
          // nothing about the storage / embedding infrastructure, so it
          // neither trips nor resets the consecutive-failure breaker, and it
          // does not make the job `failed`. The previously indexed version,
          // if any, is left untouched.
          recordRejection(doc.path, err.kind, err.message);
          rememberRejection(source.id, doc.path, doc.etag ?? null, err.kind, err.message);
          markStale(doc.path, err.kind);
          deps.logger?.warn(`[rag-sync] REJECTED (${err.kind}) ${doc.path}: ${err.message}`, {
            component: `rag-sync/${source.id}`,
          });
        } else {
          const errMsg = err instanceof Error ? err.message : String(err);
          failures++;
          lastError = errMsg;
          markStale(
            doc.path,
            err instanceof EmbeddingCapExceededError ? 'cap_exceeded' : 'indexing_error',
          );
          deps.logger?.warn(`[rag-sync] FAILED ${doc.path}: ${errMsg}`, {
            component: `rag-sync/${source.id}`,
          });
          if (err instanceof EmbeddingCapExceededError) {
            // The cap is process-wide and tenant-scoped — no point
            // continuing to walk remaining documents in this job
            // since every one will hit the same gate. Bail early
            // with the flag set so the terminal audit event can
            // report `reason: 'cap_exceeded'`.
            capExceeded = true;
            processed++;
            writeProgress();
            break;
          }
          consecutiveFailures++;
          if (maxConsecutiveFailures > 0 && consecutiveFailures >= maxConsecutiveFailures) {
            circuitBroken = true;
            lastError = `Aborted after ${maxConsecutiveFailures} consecutive failures. Last error: ${lastError}`;
            processed++;
            writeProgress();
            break;
          }
        }
      }
      processed++;
      writeProgress();
      entryIndex++;
    }

    // GC pass: any document tracked under this source whose path is no
    // longer reported by the connector listing is treated as removed at
    // the source and soft-deleted. We do this UNCONDITIONALLY for the
    // MVP because `walkConnector` either returns a complete listing or
    // throws (which is handled above and aborts the sync before this
    // point). Limitation: if we ever add support for partial walks
    // (e.g. continue-on-folder-error), this GC must become conditional
    // on "the listing is known to be complete" — otherwise an outage on
    // a single subfolder would soft-delete every doc under it.
    //
    // Cap-aborted and circuit-broken runs ALSO skip the GC pass: the document
    // loop was cut short, so docs we never reached would be wrongly flagged
    // as removed. Skipping the pass preserves their indexed state until the
    // next sync.
    interface IndexedDocRow {
      id: string;
      path: string;
    }
    if (!capExceeded && !circuitBroken) {
      const indexedRows = deps.db
        .prepare<
          [string],
          IndexedDocRow
        >(`SELECT id, path FROM rag_documents WHERE source_id = ? AND deleted_at IS NULL`)
        .all(source.id);
      const seenPaths = new Set(entries.map((e) => e.doc.path));
      for (const row of indexedRows) {
        if (!seenPaths.has(row.path)) {
          try {
            deps.pipeline.markDocumentDeleted(row.id);
            gcDeleted++;
          } catch (err: unknown) {
            failures++;
            lastError = err instanceof Error ? err.message : String(err);
          }
        }
      }
    }

    // Final status. A job that walked every file is `completed` even when
    // some files were ignored (their list is on the row); only a GLOBAL
    // problem — storage / embedding engine errors, the circuit-breaker, the
    // monthly cap — makes it `failed`, tagged with `failure_kind` so the UI
    // never presents an infrastructure outage as a batch of corrupt files.
    const finalStatus: RagJobStatus = failures === 0 && !capExceeded ? 'completed' : 'failed';
    const failureKind: RagJobFailureKind | null = capExceeded
      ? 'cap_exceeded'
      : failures > 0
        ? 'infrastructure'
        : null;
    const fileRejections = rejectedDocs - skippedUnsupported - skippedTooLarge;
    const finishedAt = new Date().toISOString();
    deps.db
      .prepare(
        `UPDATE rag_jobs
				 SET status = ?, finished_at = ?, error = ?, progress = 1,
				     skipped_by_etag = ?, gc_deleted = ?, tokens_embedded = ?,
				     indexed_documents = ?, unchanged_documents = ?, rejected_documents = ?,
				     rejected_files = ?, failure_kind = ?,
				     current_document = NULL, current_document_started_at = NULL
				 WHERE id = ?`,
      )
      .run(
        finalStatus,
        finishedAt,
        failures > 0
          ? `${failures}/${entries.length} failed; last: ${lastError}`
          : fileRejections > 0
            ? `${rejectedDocs} doc(s) skipped; last: ${lastRejection}`
            : skippedUnsupported > 0
              ? `${skippedUnsupported} doc(s) skipped — unsupported format. Convert to PDF/DOCX/MD/TXT or wait for native support.`
              : skippedTooLarge > 0
                ? `${skippedTooLarge} doc(s) skipped — larger than the source's max file size. Raise the limit or split the file.`
                : null,
        skippedByEtag,
        gcDeleted,
        tokensEmbeddedThisJob,
        indexedDocs,
        unchangedDocs,
        rejectedDocs,
        rejectedFiles.length > 0 ? JSON.stringify(rejectedFiles) : null,
        failureKind,
        jobId,
      );
    deps.db
      .prepare(`UPDATE rag_sources SET last_sync_at = ? WHERE id = ?`)
      .run(finishedAt, sourceId);

    // When the cap kill-switch or circuit-breaker fired we report
    // `rag.sync.failed` regardless of how many docs landed before the gate.
    // `payload.reason` lets the audit log be filtered without re-parsing the
    // error string downstream.
    const terminalType =
      capExceeded || circuitBroken
        ? 'rag.sync.failed'
        : failures === 0
          ? 'rag.sync.completed'
          : 'rag.sync.partial';
    const terminalPayload: Record<string, unknown> = {
      sourceId,
      jobId,
      total: entries.length,
      processed,
      skippedByEtag,
      skippedUnsupported,
      skippedTooLarge,
      gcDeleted,
      failures,
      indexed: indexedDocs,
      unchanged: unchangedDocs,
      rejected: rejectedDocs,
      tokensEmbedded: tokensEmbeddedThisJob,
    };
    if (capExceeded) terminalPayload['reason'] = 'cap_exceeded';
    if (circuitBroken) terminalPayload['reason'] = 'consecutive_failures';
    deps.onAudit?.({
      type: terminalType,
      payload: terminalPayload,
      timestamp: finishedAt,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    deps.db
      .prepare(
        `UPDATE rag_jobs SET status = 'failed', failure_kind = 'infrastructure', current_document = NULL, error = ?, finished_at = ? WHERE id = ?`,
      )
      .run(message, new Date().toISOString(), jobId);
    deps.onAudit?.({
      type: 'rag.sync.failed',
      payload: { sourceId, jobId, error: message },
      timestamp: new Date().toISOString(),
    });
  }
}

/** Valid terminal + transient job statuses, used to validate `?status=` query values. */
const VALID_JOB_STATUSES: ReadonlySet<RagJobStatus> = new Set([
  'pending',
  'running',
  'completed',
  'failed',
]);

/**
 * Parse the `?status=` query value into a concrete list of `RagJobStatus`
 * values, applying the synthetic `active` alias (`pending` + `running`).
 *
 * Rules:
 *  - Accepts a single value (`?status=active`) or a CSV (`?status=pending,running`).
 *  - The `active` token expands to `['pending', 'running']`.
 *  - Unknown tokens are silently dropped (defensive — never crash on bad input).
 *  - If EVERY token is invalid the function returns `[]`, signalling "no filter
 *    on status" rather than "match nothing" (so an `?status=garbage` query
 *    still returns all jobs).
 *  - Returns deduplicated values to avoid `IN ('pending','pending')` noise.
 */
function parseStatusFilter(raw: unknown): RagJobStatus[] {
  if (typeof raw !== 'string' || raw.length === 0) return [];
  const out = new Set<RagJobStatus>();
  for (const token of raw.split(',')) {
    const t = token.trim().toLowerCase();
    if (t === 'active') {
      out.add('pending');
      out.add('running');
      continue;
    }
    if ((VALID_JOB_STATUSES as ReadonlySet<string>).has(t)) {
      out.add(t as RagJobStatus);
    }
  }
  return Array.from(out);
}

/** Clamp `?limit=` to the allowed [1, 200] window with a default of 50. */
function parseLimit(raw: unknown): number {
  if (typeof raw !== 'string' || raw.length === 0) return 50;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return 50;
  if (n < 1) return 1;
  if (n > 200) return 200;
  return n;
}

/**
 * Routes:
 *  - POST /api/rag/sources/:id/sync — enqueue a background sync. Returns 202
 *    with the freshly inserted (pending) job. The actual work runs on the
 *    queue's single worker; clients poll /api/rag/jobs to track progress.
 *  - GET  /api/rag/jobs              — list recent jobs, newest first.
 *    Query string:
 *      - sourceId=X            — restrict to a single source.
 *      - status=active         — alias for pending+running.
 *      - status=completed      — only completed.
 *      - status=failed         — only failed.
 *      - status=pending,running (CSV) — any of the listed statuses.
 *      - limit=N               — 1..200, default 50.
 *    Unknown status tokens are dropped silently; the route never 400s on bad
 *    query input.
 */
export function registerRagIndexRoutes(app: Express, deps: RagRouteDeps): void {
  app.get('/api/rag/jobs', (req: Request, res: Response) => {
    try {
      const tenantId = resolveTenantId(deps, req);
      const sourceId = req.query['sourceId'];
      const statusList = parseStatusFilter(req.query['status']);
      const limit = parseLimit(req.query['limit']);

      // Build the WHERE clause dynamically with parameterized values — never
      // concatenate user input into the SQL string. `where` and `params`
      // stay in lock-step so the placeholders line up with the bindings.
      //
      // The JOIN + `s.deleted_at IS NULL` filter hides jobs for soft-deleted
      // sources from the history panel. `OR s.id IS NULL` covers the rare
      // race where a job row outlived its source — keeps the row visible
      // rather than silently dropping it.
      //
      // Phase B multi-tenancy: `j.tenant_id = ?` filters at the job row
      // level (every job inherits its tenant from the parent source at
      // INSERT time), so even orphan jobs whose source row vanished
      // stay scoped to the caller's tenant.
      const where: string[] = ['(s.id IS NULL OR s.deleted_at IS NULL)', 'j.tenant_id = ?'];
      const params: unknown[] = [tenantId];
      if (typeof sourceId === 'string' && sourceId.length > 0) {
        where.push('j.source_id = ?');
        params.push(sourceId);
      }
      if (statusList.length > 0) {
        where.push(`j.status IN (${statusList.map(() => '?').join(',')})`);
        params.push(...statusList);
      }

      const whereClause = `WHERE ${where.join(' AND ')}`;
      const sql = `SELECT j.* FROM rag_jobs j LEFT JOIN rag_sources s ON s.id = j.source_id ${whereClause} ORDER BY j.started_at DESC LIMIT ?`;
      params.push(limit);

      const rows = deps.db.prepare<unknown[], JobRow>(sql).all(...params);
      res.json({ jobs: rows.map(rowToJob) });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      sendError(res, 500, message);
    }
  });

  app.post('/api/rag/sources/:id/sync', (req: Request, res: Response) => {
    const id = String(req.params['id'] ?? '');
    try {
      const tenantId = resolveTenantId(deps, req);
      // 1. Source must exist within the caller's tenant — otherwise 404.
      //    Soft-deleted sources are treated the same as missing: restore
      //    first if you want to re-trigger a sync. Cross-tenant ids also
      //    resolve as 404 (the tenant filter is part of the lookup, so a
      //    foreign source's existence is never leaked).
      const row = deps.db
        .prepare<
          [string, string],
          SourceRow
        >(`SELECT * FROM rag_sources WHERE id = ? AND tenant_id = ?`)
        .get(id, tenantId);
      if (!row) {
        sendError(res, 404, `Source "${id}" not found.`);
        return;
      }
      if (row.deleted_at !== null) {
        sendError(res, 404, `Source "${id}" not found.`);
        return;
      }

      // 2. Insert a `pending` job. We do this BEFORE asking the queue so
      //    the row exists by the time the worker (which may run on the
      //    next microtask) picks it up.
      //
      //    The job inherits its tenant from the parent source — that's
      //    the authoritative value for any background work that follows.
      //    Falling back to the resolved request tenant covers fixtures
      //    that bypass migration v6 (where `row.tenant_id` is undefined).
      const jobId = nanoid();
      const now = new Date().toISOString();
      const jobTenantId = row.tenant_id ?? tenantId;
      deps.db
        .prepare(
          `INSERT INTO rag_jobs
					 (id, source_id, status, progress, total_documents, processed_documents,
					  tenant_id, started_at)
					 VALUES (?, ?, 'pending', 0, 0, 0, ?, ?)`,
        )
        .run(jobId, id, jobTenantId, now);

      // 3. Try to enqueue. Returns false when a sync for this source is
      //    already running OR queued — in that case we DELETE the row we
      //    just inserted (so we don't leave a phantom 'pending' entry the
      //    UI would chase forever) and answer 409.
      const accepted = deps.syncQueue.enqueue(id, jobId);
      if (!accepted) {
        deps.db.prepare(`DELETE FROM rag_jobs WHERE id = ?`).run(jobId);
        sendError(res, 409, 'Sync already in progress for this source.');
        return;
      }

      deps.onAudit?.({
        type: 'rag.sync.queued',
        payload: { sourceId: id, jobId },
        timestamp: now,
      });

      // 4. Read back the inserted row and return it. The status is still
      //    `'pending'` here — the worker will flip it to `'running'`
      //    asynchronously. UI polling on GET /api/rag/jobs will see the
      //    transition.
      const inserted = deps.db
        .prepare<[string], JobRow>(`SELECT * FROM rag_jobs WHERE id = ?`)
        .get(jobId);
      res.status(202).json({ job: inserted ? rowToJob(inserted) : null });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      sendError(res, 500, message);
    }
  });
}
