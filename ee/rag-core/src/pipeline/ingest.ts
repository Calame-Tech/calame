// SPDX-License-Identifier: BUSL-1.1
// Copyright (c) 2026 Calame Tech inc. Licensed under the Business Source License 1.1.
// See ee/LICENSE.BUSL at the root of the ee/ directory for terms.

import { createHash } from 'node:crypto';
import path from 'node:path';
import { nanoid } from 'nanoid';
import type { Database as BetterSqlite3Database } from 'better-sqlite3';
import type { EmbeddingClient, RagDocument, RagFolder, RagSource, VectorStore } from '../types.js';
import { isUnsupportedFormatIngestError } from '../types.js';
import { pickChunker } from '../chunker/index.js';
import type { ChunkOptions } from '../chunker/types.js';
import { getParserForMimeType, UnsupportedMimeTypeError } from '../parsers/index.js';
import type { ParsedDocument } from '../parsers/types.js';
import { DocumentRejectedError } from './document-errors.js';
import { assertWithinCap, type EmbeddingCapConfig } from '../jobs/embedding-cap.js';
import { timePhase, timePhaseSync, type PhaseTimingSink } from './phase-timings.js';

/** @deprecated Kept for backwards compatibility. Prefer `ChunkOptions`. */
export type TokenChunkOptions = ChunkOptions;

/** Constructor dependencies for the ingestion pipeline. */
export interface IngestionPipelineDeps {
  /** SQLite handle wired to the same DB as the host. */
  db: BetterSqlite3Database;
  /** Vector store (typically a {@link SqliteVecStore}) sharing the same DB. */
  vectorStore: VectorStore;
  /**
   * Embedding client used to produce vectors for new chunks when
   * {@link resolveEmbeddingClient} is absent, or when it's present but the
   * source's `embeddingSettingName` fails to resolve (e.g. the referenced AI
   * setting was deleted) — see the doc comment on that field.
   */
  embeddingClient: EmbeddingClient;
  /**
   * Resolves an AI setting name to its {@link EmbeddingClient}, so each
   * document is embedded with the client its OWN source is configured for
   * (`input.source.embeddingSettingName`) rather than always the process-wide
   * default `embeddingClient`. Optional and falls back to `embeddingClient`
   * when absent, so every caller that constructs a pipeline with a single
   * fixed client (mostly tests) keeps working unchanged.
   *
   * Before this existed, ingestion silently used `embeddingClient` for every
   * source regardless of what `embedding_setting_name` said — masked by the
   * mono-dimension-per-store invariant, but a real bug: a source explicitly
   * configured for one provider would get indexed with a different one.
   */
  resolveEmbeddingClient?: (settingName: string) => EmbeddingClient;
  /** Optional chunker overrides (maxTokens / overlap / minTokens). */
  chunkOptions?: ChunkOptions;
  /**
   * Optional hook fired once per `ingestDocument` call that actually embedded
   * chunks (fast-path skips do NOT fire it). The `count` argument is the sum
   * of `chunk.tokenCount` for every chunk sent to the embedding client.
   *
   * Why a callback rather than a return value: the pipeline is shared by the
   * sync orchestrator (which aggregates over many documents per job row) AND
   * the upload route (which records a single synthetic job per upload). A
   * callback lets each caller decide how to accumulate without forcing every
   * caller to thread the same wrapper API. Counts are precise because the
   * chunker already computed `tokenCount` via gpt-tokenizer (o200k_base) —
   * no extra round-trip to the provider is needed.
   */
  onTokensEmbedded?: (count: number) => void;
  /**
   * Optional monthly embedding-token cap. When set with `monthlyTokenCap > 0`,
   * the pipeline calls {@link assertWithinCap} just BEFORE invoking the
   * embedding client. If the pending embed would push the tenant's
   * month-to-date total over the cap, the pipeline throws
   * {@link EmbeddingCapExceededError} — no provider call is issued and no
   * SQL writes occur (the cap check runs before the transaction opens).
   *
   * The sync orchestrator translates this into a `'failed'` job row with a
   * clear `error` message; the UI surfaces it on the source card and the
   * sync history panel. Undefined / `monthlyTokenCap <= 0` keeps the
   * pre-cap behaviour (unbounded).
   */
  capConfig?: EmbeddingCapConfig;
  /**
   * Optional out-of-process parser runner (in production: an
   * {@link IsolatedParser} worker with a hard per-file timeout). When absent
   * the parser runs in-process — used by tests and as a fallback when the
   * compiled worker script cannot be found. The MIME type is still resolved
   * in-process first so unsupported formats fail fast without a worker trip.
   */
  parseDocument?: (mimeType: string, buffer: Buffer, filename: string) => Promise<ParsedDocument>;
  /**
   * Optional per-phase timing hook (`hash`, `parse`, `chunk`, `embed`,
   * `write`), fired once per phase actually run for a document. Used by the
   * sync benchmark; absent in production, where it costs nothing.
   */
  onPhaseTiming?: PhaseTimingSink;
}

/** Inputs to {@link IngestionPipeline.ingestDocument}. */
export interface IngestDocumentInput {
  source: RagSource;
  folder: RagFolder | null;
  /** Source-relative path identifying the document. Must be stable across syncs. */
  path: string;
  mimeType: string;
  buffer: Buffer;
  /** Optional source-side ETag / version, when available. */
  etag?: string | null;
  /**
   * Per-call override of the constructor-level `onTokensEmbedded` hook. When
   * provided, this fires INSTEAD OF the constructor hook (not in addition),
   * so each caller can choose to accumulate against its own counter. Skipped
   * fast-path documents (hash match) do NOT fire the hook.
   */
  onTokensEmbedded?: (count: number) => void;
  /**
   * Fired when the content hash matches the indexed copy and nothing is
   * re-parsed or re-embedded (fast path). Lets the sync report count the
   * file as "unchanged" rather than "indexed".
   */
  onUnchanged?: () => void;
  /**
   * Fired while the document's chunks are being embedded (texts embedded so
   * far / total), for clients that embed in several batches. Lets the sync
   * keep its progress moving inside one long document.
   */
  onEmbedProgress?: (done: number, total: number) => void;
}

interface DocumentRow {
  id: string;
  source_id: string;
  folder_id: string | null;
  path: string;
  name: string;
  mime_type: string;
  size: number;
  hash: string;
  etag: string | null;
  tenant_id: string;
  last_indexed_at: string;
  deleted_at: string | null;
  ingest_error: string | null;
}

function rowToDocument(row: DocumentRow): RagDocument {
  return {
    id: row.id,
    sourceId: row.source_id,
    folderId: row.folder_id,
    path: row.path,
    name: row.name,
    mimeType: row.mime_type,
    size: row.size,
    hash: row.hash,
    etag: row.etag,
    // Defensive `?? 'default'` for fixtures that bypass the migration.
    tenantId: row.tenant_id ?? 'default',
    lastIndexedAt: row.last_indexed_at,
    deletedAt: row.deleted_at,
    // Defensive `?? null` for fixtures that bypass the v9 migration.
    ingestError: row.ingest_error ?? null,
  };
}

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function deriveDocumentName(p: string): string {
  const base = path.basename(p);
  return base || p;
}

/**
 * Ingestion pipeline: parse → chunk → embed → persist. Handles incremental
 * updates by comparing content hashes (sha256) against the existing document
 * row keyed by `(source_id, path)`.
 */
export class IngestionPipeline {
  private readonly db: BetterSqlite3Database;
  private readonly vectorStore: VectorStore;
  private readonly embeddingClient: EmbeddingClient;
  private readonly resolveEmbeddingClient: ((settingName: string) => EmbeddingClient) | undefined;
  private readonly chunkOptions: ChunkOptions | undefined;
  private readonly onTokensEmbedded: ((count: number) => void) | undefined;
  private readonly capConfig: EmbeddingCapConfig | undefined;
  private readonly parseDocument: IngestionPipelineDeps['parseDocument'];
  private readonly onPhaseTiming: PhaseTimingSink | undefined;

  constructor(deps: IngestionPipelineDeps) {
    this.db = deps.db;
    this.vectorStore = deps.vectorStore;
    this.embeddingClient = deps.embeddingClient;
    this.resolveEmbeddingClient = deps.resolveEmbeddingClient;
    this.chunkOptions = deps.chunkOptions;
    this.onTokensEmbedded = deps.onTokensEmbedded;
    this.capConfig = deps.capConfig;
    this.parseDocument = deps.parseDocument;
    this.onPhaseTiming = deps.onPhaseTiming;
  }

  /**
   * Resolve the client to embed `source`'s documents with: the source's own
   * `embeddingSettingName` when a resolver was supplied, else the process-
   * wide default. Deliberately does NOT fall back to the default when the
   * named setting fails to resolve (e.g. its AI setting was deleted) —
   * silently embedding under a DIFFERENT model than the source is configured
   * for could corrupt the index without any error (dimensions might
   * coincidentally match while the embedding space doesn't). The caller
   * (`runSyncJob` in routes/rag-index.ts) already catches per-document
   * ingestion errors, logs them, and continues with the rest of the sync —
   * failing loud here surfaces a clear, actionable error for just this one
   * document instead.
   */
  private resolveClientForSource(source: RagSource): EmbeddingClient {
    return this.resolveEmbeddingClient
      ? this.resolveEmbeddingClient(source.embeddingSettingName)
      : this.embeddingClient;
  }

  /**
   * Ingest (or refresh) a single document. Returns the resulting
   * {@link RagDocument} row. If the content hash matches the previously
   * indexed copy, no work is performed.
   *
   * Failure semantics — last valid version is kept: parsing, chunking and
   * embedding all happen BEFORE any write, and the write itself (document
   * row + chunks + vectors) is one SQLite transaction. If anything throws, the
   * previously indexed version (row, chunks, vectors, hash, etag) is left
   * exactly as it was and stays searchable; because its stored etag/hash
   * still describe the OLD content, the next sync retries the new content.
   * (The sync worker then sets `ingest_error` on the row to flag it.)
   * A brand-new document that fails leaves no row at all.
   */
  async ingestDocument(input: IngestDocumentInput): Promise<RagDocument> {
    const name = deriveDocumentName(input.path);
    const size = input.buffer.byteLength;
    const folderId = input.folder?.id ?? null;
    const sourceId = input.source.id;

    const { hash, existing } = timePhaseSync(this.onPhaseTiming, 'hash', () => ({
      hash: sha256Hex(input.buffer),
      existing: this.db
        .prepare<
          [string, string],
          DocumentRow
        >(`SELECT * FROM rag_documents WHERE source_id = ? AND path = ?`)
        .get(sourceId, input.path),
    }));

    // Fast path — same content. Still refresh the stored etag when the
    // caller supplied a different one: for stat-based etags (local connector,
    // `local-v1:<size>:<mtimeMs>`) the mtime can change while the content
    // doesn't — without this write the row would keep the stale etag and the
    // sync host's etag fast-path would refetch the file on EVERY sync. This
    // is also the convergence path for rows indexed before the connector
    // reported etags (stored etag NULL): one hash-matched sync stamps the
    // fingerprint and subsequent syncs skip without fetching.
    // The file matches the indexed version again, so a failed re-index
    // recorded in between is over; an unsupported format stays unsupported.
    if (existing && existing.hash === hash && existing.deleted_at === null) {
      const nextEtag = input.etag ?? null;
      const nextError =
        existing.ingest_error && isUnsupportedFormatIngestError(existing.ingest_error)
          ? existing.ingest_error
          : null;
      if (existing.etag !== nextEtag || existing.ingest_error !== nextError) {
        this.db
          .prepare(`UPDATE rag_documents SET etag = ?, ingest_error = ? WHERE id = ?`)
          .run(nextEtag, nextError, existing.id);
        existing.etag = nextEtag;
        existing.ingest_error = nextError;
      }
      input.onUnchanged?.();
      return rowToDocument(existing);
    }

    // Parse + chunk + embed BEFORE we touch the DB so we don't leave it half-written.
    // Pass the source-relative path so the dispatcher can route generic
    // `text/plain` to the code parser when the extension is recognized.
    const parser = getParserForMimeType(input.mimeType, input.path);
    let parsed: ParsedDocument;
    try {
      parsed = await timePhase(this.onPhaseTiming, 'parse', () =>
        this.parseDocument
          ? this.parseDocument(input.mimeType, input.buffer, input.path)
          : parser(input.buffer, input.path),
      );
    } catch (err: unknown) {
      // A parser failure is a property of THIS file (corrupt DOCX, …): tag it
      // so the sync worker isolates it instead of counting it towards the
      // infrastructure circuit-breaker. Nothing has been written yet, so a
      // previously indexed version of the document stays intact.
      if (err instanceof DocumentRejectedError || err instanceof UnsupportedMimeTypeError) {
        throw err;
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new DocumentRejectedError('parse_failed', `The file could not be parsed: ${detail}`, {
        cause: err,
      });
    }
    // Pick the chunker that matches the parser's declared format. Falls
    // back to the plain chunker when the parser omits a format hint.
    // For `code`, the chunker also needs the detected language and the
    // filename so it can emit a language-appropriate preamble.
    const chunker = pickChunker(parsed.format, {
      language: parsed.language,
      filename: parsed.filename ?? deriveDocumentName(input.path),
    });
    const chunks = timePhaseSync(this.onPhaseTiming, 'chunk', () =>
      chunker(parsed.text, this.chunkOptions),
    );

    // Resolve the client for THIS source before the cap gate — the gate
    // itself is conditional on billability (below), and the client is also
    // what the dimension guard right after it checks against.
    const client = this.resolveClientForSource(input.source);

    // Fail fast with a clear error instead of a length-mismatch surfacing
    // deep inside SqliteVecStore.upsert(). RagSource itself doesn't carry
    // embeddingDimensions (only the DB row does), so read it directly —
    // cheap, indexed lookup by primary key.
    if (chunks.length > 0) {
      const sourceRow = this.db
        .prepare<
          [string],
          { embedding_dimensions: number }
        >(`SELECT embedding_dimensions FROM rag_sources WHERE id = ?`)
        .get(sourceId);
      if (sourceRow && sourceRow.embedding_dimensions !== client.dimensions) {
        throw new Error(
          `IngestionPipeline: source "${sourceId}" is configured for ` +
            `${sourceRow.embedding_dimensions} dimensions, but its resolved embedding client ` +
            `("${client.modelName}") produces ${client.dimensions}. Re-index the source with a ` +
            `matching embedding configuration.`,
        );
      }
    }

    // Monthly embedding-cap gate. Runs BEFORE the provider call so we
    // never pay for tokens we're about to refuse to persist. The chunker
    // has already computed `tokenCount` for every chunk via
    // gpt-tokenizer — accurate enough for cap accounting (the cap is a
    // kill-switch, not invoice reconciliation). When `capConfig` is
    // undefined or `monthlyTokenCap <= 0`, `assertWithinCap` is a no-op.
    // Skipped when the resolved client is explicitly non-billable (e.g. the
    // bundled local model) — free embeddings shouldn't burn a paid budget.
    // Defensive tenant fallback mirrors the one below (line ~182) so a
    // caller that built `RagSource` before Phase A still gates against
    // 'default'.
    if (this.capConfig && chunks.length > 0 && client.billable !== false) {
      const attempted = chunks.reduce((sum, c) => sum + c.tokenCount, 0);
      const tenantForCap: string = input.source.tenantId ?? 'default';
      assertWithinCap({ db: this.db, config: this.capConfig }, tenantForCap, attempted);
    }

    const embeddings: number[][] =
      chunks.length > 0
        ? await timePhase(this.onPhaseTiming, 'embed', () =>
            client.embed(
              chunks.map((c) => c.text),
              input.onEmbedProgress ? { onProgress: input.onEmbedProgress } : undefined,
            ),
          )
        : [];

    if (embeddings.length !== chunks.length) {
      throw new Error(
        `IngestionPipeline: embedding count (${embeddings.length}) does not match chunk count (${chunks.length})`,
      );
    }

    const dimensions = client.dimensions;
    const now = new Date().toISOString();
    // Phase A multi-tenancy — the document inherits the parent source's
    // tenant. Defensive fallback to `'default'` covers callers (mostly
    // tests) that built a `RagSource` object before the `tenantId` field
    // existed.
    const tenantId: string = input.source.tenantId ?? 'default';

    // Reuse id when updating; new id otherwise.
    const documentId = existing ? existing.id : nanoid();

    // Wrap the write in a transaction. Vector store upserts are NOT inside the
    // SQL transaction (sqlite-vec writes through the same connection so they
    // are atomic with the surrounding transaction by default).
    const persist = this.db.transaction(() => {
      if (existing) {
        // Drop old chunks (vector + relational) before re-inserting.
        this.vectorStore.deleteByDocument(existing.id);
        this.db.prepare(`DELETE FROM rag_chunks WHERE document_id = ?`).run(existing.id);
        this.db
          .prepare(
            `UPDATE rag_documents
						 SET folder_id = ?, name = ?, mime_type = ?, size = ?, hash = ?, etag = ?,
						     last_indexed_at = ?, deleted_at = NULL, ingest_error = NULL
						 WHERE id = ?`,
          )
          .run(folderId, name, input.mimeType, size, hash, input.etag ?? null, now, existing.id);
      } else {
        this.db
          .prepare(
            `INSERT INTO rag_documents
						 (id, source_id, folder_id, path, name, mime_type, size, hash, etag,
						  tenant_id, last_indexed_at, deleted_at)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            documentId,
            sourceId,
            folderId,
            input.path,
            name,
            input.mimeType,
            size,
            hash,
            input.etag ?? null,
            tenantId,
            now,
          );
      }

      const insertChunk = this.db.prepare(
        `INSERT INTO rag_chunks
				 (id, document_id, position, text, token_count, embedding_dimensions,
				  tenant_id, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i]!;
        const embedding = embeddings[i]!;
        if (embedding.length !== dimensions) {
          throw new Error(
            `IngestionPipeline: embedding[${i}] has length ${embedding.length}, expected ${dimensions}`,
          );
        }
        const chunkId = nanoid();
        insertChunk.run(
          chunkId,
          documentId,
          chunk.position,
          chunk.text,
          chunk.tokenCount,
          dimensions,
          tenantId,
          now,
        );
        this.vectorStore.upsert(chunkId, Float32Array.from(embedding));
      }
    });

    timePhaseSync(this.onPhaseTiming, 'write', persist);

    // Fire the tokens-embedded hook after persistence succeeds, so a thrown
    // transaction doesn't credit tokens we never actually used. Counts come
    // straight from the chunker (gpt-tokenizer, o200k_base) — no extra
    // provider round-trip required. Skipped fast-path returns above don't
    // reach this code, which is by design: a hash-match doesn't re-embed.
    if (chunks.length > 0) {
      const tokensEmbedded = chunks.reduce((sum, c) => sum + c.tokenCount, 0);
      const hook = input.onTokensEmbedded ?? this.onTokensEmbedded;
      hook?.(tokensEmbedded);
    }

    const refreshed = this.db
      .prepare<[string], DocumentRow>(`SELECT * FROM rag_documents WHERE id = ?`)
      .get(documentId);
    if (!refreshed)
      throw new Error(`IngestionPipeline: document ${documentId} vanished after insert`);
    return rowToDocument(refreshed);
  }

  /**
   * Persist a document the sync worker could not ingest (today: only
   * unsupported MIME type) so the tree view can still surface it with a
   * "Format non supporté" badge. The row carries no chunks / embeddings —
   * semantic search ignores it. The `etag` is KEPT so the sync host's etag
   * fast-path can skip the file on subsequent syncs — an unsupported format
   * is deterministic on content, so re-fetching and re-diagnosing it while
   * the etag is unchanged is pure waste. A changed file (new etag) retries
   * it — as does deleting and recreating the source (DELETE
   * /api/rag/sources/:id/permanent); a future parser addition is picked up
   * then. (POST /api/rag/reindex is NOT a recovery path here: it is a
   * dimension migration that no-ops at the same dimension.)
   *
   * Idempotent: if a row already exists for `(source_id, path)`, it's
   * updated in place. If a healthy version of the document existed before
   * (with chunks), those chunks AND the vector entries are dropped — the
   * file became unparseable so its embeddings should not stay searchable.
   */
  markDocumentUnsupported(input: IngestDocumentInput, reason: string): void {
    const name = deriveDocumentName(input.path);
    const folderId = input.folder?.id ?? null;
    const sourceId = input.source.id;
    const tenantId: string = input.source.tenantId ?? 'default';
    const now = new Date().toISOString();
    // We still hash the buffer so we can detect "same broken file" on the
    // next sync without re-running the parser (the connector may not return
    // a stable etag).
    const hash = sha256Hex(input.buffer);
    const size = input.buffer.byteLength;

    const existing = this.db
      .prepare<
        [string, string],
        DocumentRow
      >(`SELECT * FROM rag_documents WHERE source_id = ? AND path = ?`)
      .get(sourceId, input.path);

    const apply = this.db.transaction(() => {
      if (existing) {
        // Drop any chunks left over from a previous healthy ingest.
        this.vectorStore.deleteByDocument(existing.id);
        this.db.prepare(`DELETE FROM rag_chunks WHERE document_id = ?`).run(existing.id);
        this.db
          .prepare(
            `UPDATE rag_documents
						 SET folder_id = ?, name = ?, mime_type = ?, size = ?, hash = ?, etag = ?,
						     last_indexed_at = ?, deleted_at = NULL, ingest_error = ?
						 WHERE id = ?`,
          )
          .run(
            folderId,
            name,
            input.mimeType,
            size,
            hash,
            input.etag ?? null,
            now,
            reason,
            existing.id,
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO rag_documents
						 (id, source_id, folder_id, path, name, mime_type, size, hash, etag,
						  tenant_id, last_indexed_at, deleted_at, ingest_error)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          )
          .run(
            nanoid(),
            sourceId,
            folderId,
            input.path,
            name,
            input.mimeType,
            size,
            hash,
            input.etag ?? null,
            tenantId,
            now,
            reason,
          );
      }
    });
    apply();
  }

  /**
   * Soft-delete a document: drop its vector entries and chunks, then mark
   * `deleted_at`. The row is preserved for audit history.
   */
  markDocumentDeleted(documentId: string): void {
    const now = new Date().toISOString();
    const apply = this.db.transaction(() => {
      this.vectorStore.deleteByDocument(documentId);
      this.db.prepare(`DELETE FROM rag_chunks WHERE document_id = ?`).run(documentId);
      this.db.prepare(`UPDATE rag_documents SET deleted_at = ? WHERE id = ?`).run(now, documentId);
    });
    apply();
  }
}
