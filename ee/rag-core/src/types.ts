// SPDX-License-Identifier: BUSL-1.1
// Copyright (c) 2026 Calame Tech inc. Licensed under the Business Source License 1.1.
// See ee/LICENSE.BUSL at the root of the ee/ directory for terms.

/**
 * Type of a document source. Extensible: new connectors can register their own
 * type strings. Kept as a string union so a connector author can widen it via
 * declaration merging if needed.
 */
export type RagSourceType =
  | 'local'
  | 's3'
  | 'http'
  | 'gdrive'
  | 'gsheets'
  | 'sharepoint'
  | 'notion'
  | 'git';

/**
 * A configured document source. The actual connector configuration (credentials,
 * root paths, polling intervals, etc.) is stored as an opaque encrypted blob in
 * `configEncrypted` — decryption is handled at the API boundary.
 */
export interface RagSource {
  id: string;
  name: string;
  type: RagSourceType;
  /** Opaque encrypted configuration blob — connector-specific shape after decrypt. */
  configEncrypted: string;
  createdAt: string;
  updatedAt: string;
  lastSyncAt?: string;
  /** Reference to AiSetting.name used to compute embeddings for this source. */
  embeddingSettingName: string;
  /** Frozen embedding model identifier captured at index time, for traceability. */
  embeddingModelVersion: string;
  /**
   * Optional auto-sync interval in seconds. When set, the in-process PollScheduler
   * triggers a background sync every N seconds. Range enforced at the API
   * boundary: 60s ≤ N ≤ 86400s (1 minute to 24 hours). `null` / `undefined`
   * means "manual sync only".
   */
  pollingIntervalSeconds?: number | null;
  /**
   * Multi-tenancy foundation (Phase A) — see migration v6 in
   * `storage/schema.ts`. Always `'default'` today; will be resolved from the
   * authenticated request in Phase B. Child rows (`rag_folders`,
   * `rag_documents`, `rag_chunks`, `rag_jobs`) inherit this value at INSERT
   * time so a future `WHERE tenant_id = ?` filter can be applied uniformly.
   */
  tenantId: string;
  /**
   * Soft-delete marker — see migration v8 in `storage/schema.ts`. When non-
   * null (ISO timestamp), the source is hidden from every listing query,
   * the poll scheduler / watch manager skip it on boot, and the cleanup
   * cron (`jobs/soft-delete-cleanup.ts`) hard-deletes it once
   * `deleted_at < now - 7 days`. Cascading FKs drop every dependent
   * `rag_folders` / `rag_documents` / `rag_chunks` / `rag_jobs` row in the
   * same transaction.
   */
  deletedAt: string | null;
}

/**
 * A logical folder inside a source. Hierarchical via `parentId`.
 *
 * Note on `tenantId`: optional so connectors (`ee/rag-connectors`) can
 * construct `RagFolder` instances without knowing about tenancy. The host
 * enriches the object with `tenantId` inherited from the parent source at
 * the storage boundary; downstream code reads the value off the SQLite row
 * (or via `rowToFolder`) where it is always present after migration v6.
 */
export interface RagFolder {
  id: string;
  sourceId: string;
  parentId: string | null;
  /** Full path / S3 prefix / Drive folder path. */
  path: string;
  name: string;
  createdAt: string;
  /**
   * Multi-tenancy (Phase A) — inherited from the parent source. Optional in
   * the type so connector-built instances don't need to set it; the host
   * enriches it before persisting.
   */
  tenantId?: string;
}

/**
 * A document tracked by the RAG layer. Soft-deleted via `deletedAt` to preserve
 * audit history.
 *
 * See {@link RagFolder} for the rationale behind the optional `tenantId`.
 */
export interface RagDocument {
  id: string;
  sourceId: string;
  folderId: string | null;
  path: string;
  name: string;
  mimeType: string;
  size: number;
  /** Content hash (sha256) used for incremental sync. */
  hash: string;
  /** Source-provided ETag / version, when available. */
  etag: string | null;
  lastIndexedAt: string;
  deletedAt: string | null;
  /**
   * Non-null when the last sync attempted to ingest this file but the
   * pipeline couldn't process it. NULL on healthy docs. Two kinds, told apart
   * by {@link isUnsupportedFormatIngestError}:
   *  - unsupported format: metadata-only row, nothing searchable;
   *  - failed re-index of an indexed document: the last indexed version is
   *    still served. The message is built from a fixed reason code, never
   *    from the raw error (which may quote the document or a secret).
   * The frontend renders a badge in both cases.
   *
   * Cleared automatically when a subsequent sync succeeds (e.g. after a new
   * parser is added for the format).
   */
  ingestError: string | null;
  /**
   * Multi-tenancy (Phase A) — inherited from the parent source. Optional in
   * the type so connector-built instances don't need to set it; the host
   * enriches it before persisting.
   */
  tenantId?: string;
}

/**
 * Marker prefix a connector can put in `RagDocument.ingestError` at LISTING
 * time to tell the sync host "this file was deliberately skipped at discovery
 * because it exceeds the source's max file size — do not fetch it". The host
 * counts these as `skippedTooLarge` on the job summary instead of fetching /
 * ingesting them. Defined here (not in @calame-ee/rag-connectors) so the
 * dependency direction stays one-way (rag-connectors → rag-core, never back).
 */
export const RAG_LISTING_SKIP_TOO_LARGE_PREFIX = 'skipped-too-large:';

/**
 * True when a stored `ingest_error` is the deterministic "unsupported format"
 * kind (thrown as `UnsupportedMimeTypeError` and persisted verbatim by
 * `markDocumentUnsupported`). Matching on the message prefix is deliberate:
 * the error class isn't persisted, only its message is, and the prefix is
 * owned by UnsupportedMimeTypeError's ctor.
 */
export function isUnsupportedFormatIngestError(message: string): boolean {
  return message.startsWith('No RAG parser is registered');
}

/**
 * A chunk of a document used for retrieval. The embedding vector itself is
 * stored separately in a sqlite-vec virtual table and looked up by `id`.
 */
export interface RagChunk {
  id: string;
  documentId: string;
  /** 0-based ordinal of the chunk within its document. */
  position: number;
  text: string;
  tokenCount: number;
  embeddingDimensions: number;
  /** Multi-tenancy (Phase A) — inherited from the parent source. Optional. */
  tenantId?: string;
}

export type RagJobStatus = 'pending' | 'running' | 'completed' | 'failed';

/**
 * State of an ingestion / re-index job. Useful for the UI progress card.
 */
export interface RagJob {
  id: string;
  sourceId: string;
  status: RagJobStatus;
  /** Progress in [0, 1]. */
  progress: number;
  totalDocuments: number;
  processedDocuments: number;
  /** Documents skipped pre-fetch because their source-side etag matched the indexed copy. */
  skippedByEtag: number;
  /** Documents soft-deleted by the GC pass because they were absent from the source listing. */
  gcDeleted: number;
  /**
   * Sum of `chunk.tokenCount` for every chunk actually sent to the embedding
   * client during this job. Skipped fast-path documents (hash match) do NOT
   * contribute. Populated at job completion (single UPDATE at the end of
   * `runSyncJob` / `rag-upload`). Defaults to 0 for pre-v7 rows.
   */
  tokensEmbedded: number;
  /** Files (re)indexed by this job (parsed, chunked, embedded, written). */
  indexedDocuments: number;
  /** Files skipped as unchanged — etag fast-path OR content-hash match. */
  unchangedDocuments: number;
  /** Files ignored / in error for a reason of their own (see `rejectedFiles`). */
  rejectedDocuments: number;
  /**
   * The rejected files with a readable reason. Capped server-side (the count
   * in `rejectedDocuments` stays exact). Empty for pre-v11 rows.
   */
  rejectedFiles: RagJobRejectedFile[];
  /**
   * Set only when the job failed GLOBALLY — never because of individual
   * files: `infrastructure` (storage or embedding engine down, or too many
   * consecutive such errors), `cap_exceeded` (monthly embedding cap) or
   * `source` (source missing, connector missing, listing failed). `null` for
   * a job that ran to the end, even with rejected files.
   */
  failureKind: RagJobFailureKind | null;
  /** File being processed right now (running jobs only), else `null`. */
  currentDocument: string | null;
  /** ISO timestamp at which `currentDocument` started, else `null`. */
  currentDocumentStartedAt: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  /** Multi-tenancy (Phase A) — inherited from the parent source. Optional. */
  tenantId?: string;
}

/** Why a sync job failed as a whole — see {@link RagJob.failureKind}. */
export type RagJobFailureKind = 'infrastructure' | 'cap_exceeded' | 'source';

/** One file the sync ignored, with the reason shown in the history panel. */
export interface RagJobRejectedFile {
  /** Source-relative path of the file. */
  path: string;
  /**
   * `parse_failed` | `parse_timeout` | `too_large` | `locked` | `unreadable`
   * (see DocumentRejectionKind) or `unsupported` (no parser for the format).
   */
  kind: string;
  /** Human-readable reason (server message, English). */
  reason: string;
}

/**
 * Per-profile RAG access allowlist. Three granularities supported in parallel:
 *  - source: everything in the source, present and future.
 *  - folder: everything under the folder, recursive, including future files.
 *  - document: exact file allowlist; new files are NOT auto-included.
 */
export interface ProfileRagAccess {
  allowedSources: string[];
  allowedFolders: Record<string, string[]>;
  allowedDocuments: Record<string, string[]>;
}

/**
 * Vector store abstraction. Implemented later by the sqlite-vec adapter
 * (default) and potentially by pgvector / Qdrant adapters in `ee/rag-advanced`.
 */
export interface VectorStore {
  upsert(chunkId: string, embedding: Float32Array): void;
  search(query: Float32Array, topK: number): Array<{ chunkId: string; distance: number }>;
  delete(chunkId: string): void;
  deleteByDocument(documentId: string): void;
}

/**
 * Embedding client abstraction. Implementations wrap an `AiSetting` from
 * `packages/cli/src/ai-config.ts` whose `capabilities` includes `embeddings`.
 */
/** Optional per-call settings for {@link EmbeddingClient.embed}. */
export interface EmbedOptions {
  /**
   * Fired after each internal batch with the number of texts embedded so
   * far, so a long document reports progress while it is being embedded.
   * Clients that embed in one call may never fire it.
   */
  onProgress?: (done: number, total: number) => void;
}

export interface EmbeddingClient {
  /** Number of dimensions produced by the underlying model. */
  dimensions: number;
  /** Human-readable model identifier, persisted as `embeddingModelVersion`. */
  modelName: string;
  /** Embed DOCUMENT / passage text. This IS the document path — models with
   * asymmetric query/document prompts (e.g. EmbeddingGemma) apply their
   * document prefix here. */
  embed(texts: string[], options?: EmbedOptions): Promise<number[][]>;
  /**
   * Embed SEARCH QUERIES. Optional — only implemented by clients whose
   * underlying model needs an asymmetric query prefix. Every OpenAI-
   * compatible client omits it; callers must go through {@link embedQueryWith}
   * rather than call `embedQuery` directly, so the fallback isn't duplicated
   * at every call site.
   */
  embedQuery?(texts: string[]): Promise<number[][]>;
  /**
   * `false` when this client costs nothing to run (e.g. a bundled local
   * model) — callers skip monthly token-cap accounting and cost display for
   * it. `undefined`/`true` (the default) means "billable", matching every
   * existing cloud client's behavior with no code change on their part.
   */
  readonly billable?: boolean;
}

/**
 * Embed search queries through `client`, using its model-specific
 * {@link EmbeddingClient.embedQuery} when it distinguishes queries from
 * documents, falling back to {@link EmbeddingClient.embed} otherwise. Always
 * use this at query time instead of calling `embed`/`embedQuery` directly —
 * see the interface doc for why a second `embed()` parameter was rejected in
 * favor of this optional-method + helper shape.
 */
export function embedQueryWith(client: EmbeddingClient, texts: string[]): Promise<number[][]> {
  return client.embedQuery ? client.embedQuery(texts) : client.embed(texts);
}

/**
 * Result of a `rag_search` call. Each chunk is enriched with the metadata the
 * LLM and audit log need to trace back to the original document.
 */
export interface RagSearchResult {
  chunks: Array<{
    text: string;
    /**
     * Reciprocal Rank Fusion score — an internal ranking signal, NOT a
     * relevance/confidence measure. It is `sum(1 / (k + rank))` across the
     * vector and keyword branches, so it depends on how many candidates were
     * requested and where this chunk landed in each branch's ranking, not on
     * how well it actually matches the query. It cannot be thresholded and
     * is not comparable across different queries or `topK` values — use it
     * only to preserve the result ORDER already applied. See `similarity`
     * for a query-comparable relevance signal.
     */
    score: number;
    /**
     * Cosine similarity in [-1, 1] between the query and this chunk's
     * embedding, computed from the vector branch's raw distance — `null`
     * when this chunk matched ONLY via keyword (FTS5) search and has no
     * vector-branch distance to derive it from. Unlike `score`, this is
     * comparable across queries: a low value (e.g. well under 0.3) means
     * the chunk is a weak semantic match even if it was the best one
     * available, which is the signal needed to say "this isn't in the
     * knowledge base" instead of confidently answering from a bad match.
     */
    similarity: number | null;
    sourceId: string;
    folder: string;
    fileName: string;
    position: number;
    documentId: string;
  }>;
}
