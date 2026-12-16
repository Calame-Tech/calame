// SPDX-License-Identifier: BUSL-1.1
// Copyright (c) 2026 Calame Tech inc. Licensed under the Business Source License 1.1.
// See ee/LICENSE.BUSL at the root of the ee/ directory for terms.

import { createReadStream } from 'node:fs';
import { opendir, readdir, stat } from 'node:fs/promises';
import { basename, relative, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';
import chokidar from 'chokidar';
import mime from 'mime-types';

import type { RagDocument, RagFolder, RagSourceType } from '@calame-ee/rag-core';

import type {
  DocumentSourceConfig,
  DocumentSourceConnector,
  Unsubscribe,
  WatchEvent,
} from './types.js';
import { makeDocIdCodec } from './doc-id.js';
import {
  DocumentNotFoundError as ConnectorDocumentNotFoundError,
  ConnectorConfigError,
} from './errors.js';
import { deterministicId, isDirExcluded, matchGlobs, safeResolveUnderRoot } from './utils.js';

/**
 * Compiled / machine-code artefacts no parser can read: Python bytecode,
 * JVM classes, object files, native libraries and executables, WebAssembly.
 * They are build outputs (often rewritten on every run, like `*.pyc`), so
 * listing them only produced an "unsupported" row whose etag changed again
 * and again. User content that is merely not indexable yet (images, archives,
 * media) is NOT in this list: it stays discovered and reported as such.
 * Upper-case variants cover Windows names (`SETUP.EXE`).
 */
const KNOWN_BINARY_EXTENSIONS = [
  'pyc',
  'pyo',
  'class',
  'o',
  'obj',
  'so',
  'dylib',
  'dll',
  'exe',
  'lib',
  'a',
  'wasm',
] as const;

/**
 * Directories that are practically never worth indexing and can explode a
 * walk by several orders of magnitude (a single `node_modules` tree easily
 * holds 100k+ files), Python bytecode caches (`__pycache__/`), and files with
 * a {@link KNOWN_BINARY_EXTENSIONS known binary extension}. Always applied
 * unless `disableDefaultExcludes` is set; user-provided `excludeGlobs` are
 * ADDED to (not substituted for) this list.
 */
export const DEFAULT_EXCLUDE_GLOBS: readonly string[] = [
  '**/node_modules/**',
  '**/.git/**',
  '**/__pycache__/**',
  `**/*.{${[...KNOWN_BINARY_EXTENSIONS, ...KNOWN_BINARY_EXTENSIONS.map((e) => e.toUpperCase())].join(',')}}`,
];

/**
 * Default per-file size cap, matching the browser upload cap (50 MB). Files
 * larger than this are skipped at DISCOVERY time — no read, no hash — and
 * flagged for the host via `ingestError` so the sync summary stays honest.
 */
export const DEFAULT_MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024;

/**
 * MUST stay identical to `RAG_LISTING_SKIP_TOO_LARGE_PREFIX` exported by
 * `@calame-ee/rag-core` (src/types.ts). Kept as a literal here because every
 * rag-core import in this package is type-only — a runtime value import would
 * load the whole rag-core module graph (parsers, sqlite glue, …) just for one
 * string. Drift is caught by local-folder.test.ts, which value-imports the
 * rag-core constant (tests may do that) and asserts the emitted marker
 * starts with it.
 */
const SKIP_TOO_LARGE_PREFIX = 'skipped-too-large:';

/**
 * Configuration for `LocalFolderConnector`. Stored encrypted by the host.
 */
export interface LocalFolderConfig {
  /** Absolute path on disk. The admin is trusted; any directory is accepted. */
  rootPath: string;
  /** Optional include allowlist. Defaults to "include everything". */
  includeGlobs?: string[];
  /**
   * Optional exclude denylist. ADDED to {@link DEFAULT_EXCLUDE_GLOBS} unless
   * `disableDefaultExcludes` is set.
   *
   * NOTE: a `!`-prefixed pattern is minimatch's single-pattern negation
   * ("everything EXCEPT this glob"), NOT gitignore-style re-inclusion — one
   * `!foo` entry in an exclude list effectively excludes everything but
   * `foo`, which is almost never what you want. To carve entries back out
   * of the defaults, use `disableDefaultExcludes` and list your own
   * excludes instead.
   */
  excludeGlobs?: string[];
  /**
   * Include hidden entries (files / folders whose name starts with `.`).
   * Default `false`: dotfiles are noise for a knowledge base (`.env`,
   * `.DS_Store`, editor state, …) and occasionally secrets.
   */
  includeHidden?: boolean;
  /**
   * Power-user escape hatch: drop {@link DEFAULT_EXCLUDE_GLOBS} entirely and
   * apply ONLY the user-provided `excludeGlobs`. Default `false`.
   */
  disableDefaultExcludes?: boolean;
  /**
   * Per-file size cap in bytes. Files larger than this are skipped at
   * discovery (no read) and reported to the host as skipped-too-large.
   * Default {@link DEFAULT_MAX_FILE_SIZE_BYTES} (50 MB). `0` or negative
   * disables the cap.
   */
  maxFileSizeBytes?: number;
  /** Whether to follow symbolic links during traversal. Default `false`. */
  followSymlinks?: boolean;
}

/**
 * Narrow the opaque `DocumentSourceConfig` to the shape this connector
 * understands. Throws a clear error if the config is malformed — the host is
 * expected to have validated the config at its API boundary, but we still
 * defend in depth here.
 */
function narrowConfig(config: DocumentSourceConfig): LocalFolderConfig {
  const rootPath = config.rootPath;
  if (typeof rootPath !== 'string' || rootPath.length === 0) {
    throw new ConnectorConfigError(
      'local',
      'LocalFolderConnector requires a non-empty `rootPath` string in config',
    );
  }
  const includeGlobs = config.includeGlobs;
  const excludeGlobs = config.excludeGlobs;
  if (includeGlobs !== undefined && !Array.isArray(includeGlobs)) {
    throw new ConnectorConfigError(
      'local',
      'LocalFolderConnector: `includeGlobs` must be an array of strings',
    );
  }
  if (excludeGlobs !== undefined && !Array.isArray(excludeGlobs)) {
    throw new ConnectorConfigError(
      'local',
      'LocalFolderConnector: `excludeGlobs` must be an array of strings',
    );
  }
  const maxFileSizeBytes = config.maxFileSizeBytes;
  if (maxFileSizeBytes !== undefined && typeof maxFileSizeBytes !== 'number') {
    throw new ConnectorConfigError(
      'local',
      'LocalFolderConnector: `maxFileSizeBytes` must be a number',
    );
  }
  return {
    rootPath,
    includeGlobs: includeGlobs as string[] | undefined,
    excludeGlobs: excludeGlobs as string[] | undefined,
    includeHidden: config.includeHidden === true,
    disableDefaultExcludes: config.disableDefaultExcludes === true,
    maxFileSizeBytes: maxFileSizeBytes as number | undefined,
    followSymlinks: config.followSymlinks === true,
  };
}

/**
 * Effective exclude list: defaults + user-provided, unless the escape hatch
 * `disableDefaultExcludes` is set (then user globs only).
 */
function effectiveExcludeGlobs(config: LocalFolderConfig): string[] {
  const user = config.excludeGlobs ?? [];
  if (config.disableDefaultExcludes) return user;
  return [...DEFAULT_EXCLUDE_GLOBS, ...user];
}

/**
 * True when any path segment of `relPath` (forward-slash separated) starts
 * with a dot — i.e. the entry is hidden or lives under a hidden directory.
 */
function isHiddenRelPath(relPath: string): boolean {
  return relPath.split('/').some((segment) => segment.startsWith('.'));
}

/**
 * True for Microsoft Office owner/lock files (`~$Report.docx`): Word creates
 * one next to every open document; it is a tiny binary stub, not a real
 * document, and parsing it always fails. MUST stay in line with
 * `isOfficeTempFile` in `@calame-ee/rag-core` (pipeline/document-errors.ts),
 * duplicated for the same reason as {@link SKIP_TOO_LARGE_PREFIX}. The host
 * filters them too; skipping them here also keeps the watcher from
 * triggering a sync every time Word opens or closes a file.
 */
function isOfficeTempFileName(relPath: string): boolean {
  return (relPath.split('/').pop() ?? relPath).startsWith('~$');
}

/** Resolved per-file size cap: default 50 MB; <= 0 disables the cap. */
function effectiveMaxFileSize(config: LocalFolderConfig): number {
  const cap = config.maxFileSizeBytes ?? DEFAULT_MAX_FILE_SIZE_BYTES;
  return cap <= 0 ? Number.POSITIVE_INFINITY : cap;
}

/**
 * Build the chokidar `ignored` filter for a watch rooted at `root`, so the
 * watcher PRUNES excluded trees instead of recursing into them and dropping
 * their events afterwards. Without this, chokidar registers native watches
 * on every directory under node_modules/.git — inotify-handle exhaustion on
 * Linux and a slow initial scan, exactly the explosion the default excludes
 * exist to prevent.
 *
 * Reuses the SAME semantics as the listing side (hidden-entry check +
 * `isDirExcluded` over `effectiveExcludeGlobs`) via a `(path) => boolean`
 * callback, rather than re-expressing the globs in chokidar's own matcher
 * dialect. `includeGlobs` are deliberately NOT applied here: they describe
 * FILES, so pruning directories on them would drop everything; the
 * post-event `map()` filter handles them (and stays as a second line of
 * defense for excludes too).
 *
 * Exported for direct unit-testing (driving chokidar's native watcher in a
 * test is slow and platform-dependent).
 */
export function buildWatchIgnored(
  root: string,
  config: LocalFolderConfig,
): (absPath: string) => boolean {
  const excludes = effectiveExcludeGlobs(config);
  return (absPath: string): boolean => {
    const relPath = relative(root, absPath).split(sep).join('/');
    // Never ignore the root itself, and leave out-of-root paths (symlink
    // targets) to the map() filter, which already drops them.
    if (relPath === '' || relPath.startsWith('..')) return false;
    if (!config.includeHidden && isHiddenRelPath(relPath)) return true;
    return isDirExcluded(relPath, excludes);
  };
}

/**
 * Error messages of `assertReadableRoot`. Stable English prefixes: the web UI
 * matches them to show a translated message (rag-core onboarding-strings.ts,
 * translateJobError) — keep both in sync.
 */
export const LOCAL_ROOT_ERRORS = {
  missing: (root: string) => `Local folder "${root}" does not exist.`,
  notDirectory: (root: string) => `Local folder "${root}" is not a folder.`,
  notReadable: (root: string, code: string) => `Local folder "${root}" is not readable (${code}).`,
} as const;

/**
 * Checks that `root` exists, is a directory and can be listed. Windows drive
 * paths (`D:\docs`) and UNC shares (`\\server\share`) go through the same
 * `stat` / `readdir` calls; an absent drive or unreachable share surfaces as
 * ENOENT (missing) or another errno (not readable).
 */
export async function assertReadableRoot(root: string): Promise<void> {
  const errnoCode = (err: unknown): string =>
    err !== null && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
      ? err.code
      : err instanceof Error
        ? err.message
        : String(err);
  let stats;
  try {
    stats = await stat(root);
  } catch (err: unknown) {
    const code = errnoCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new ConnectorConfigError('local', LOCAL_ROOT_ERRORS.missing(root));
    }
    throw new ConnectorConfigError('local', LOCAL_ROOT_ERRORS.notReadable(root, code));
  }
  if (!stats.isDirectory()) {
    throw new ConnectorConfigError('local', LOCAL_ROOT_ERRORS.notDirectory(root));
  }
  try {
    // access(R_OK) is not meaningful on Windows (ACLs) — actually opening
    // the directory is the reliable "can list" probe on every platform.
    const dir = await opendir(root);
    await dir.close();
  } catch (err: unknown) {
    throw new ConnectorConfigError('local', LOCAL_ROOT_ERRORS.notReadable(root, errnoCode(err)));
  }
}

/**
 * Raised by `fetchDocument` when the supplied `docId` cannot be resolved to a
 * real path. Phase 1 limitation: ids are encoded as `path:<relPath>`, so the
 * caller should always have a valid id straight from `listDocuments`.
 */
export class DocumentNotFoundError extends ConnectorDocumentNotFoundError {
  constructor(docId: string) {
    super('local', `Document "${docId}" not found in local folder source`);
    this.name = 'DocumentNotFoundError';
  }
}

const DOC_ID_PREFIX = 'path:';

const docIdCodec = makeDocIdCodec(DOC_ID_PREFIX, (docId) => new DocumentNotFoundError(docId), {
  encoding: 'base64url',
});

/**
 * Encode a relative path into a stable, opaque-looking document id. We keep
 * the path inside the id so `fetchDocument` can be stateless across processes
 * (no in-memory cache required between `listDocuments` and `fetchDocument`).
 *
 * Other connectors (S3, GDrive, …) will use opaque random ids; this scheme is
 * specific to the local connector and documented on the class.
 */
function encodeDocId(relPath: string): string {
  return docIdCodec.encode(relPath.split(sep).join('/'));
}

function decodeDocId(docId: string): string {
  return docIdCodec.decode(docId);
}

/**
 * Connector for a local filesystem directory tree.
 *
 * Phase 1 capabilities:
 *  - `testConnection` validates that `rootPath` exists, is a directory, and is
 *    readable (never creates it). Root-level listings run the same check, so a
 *    sync on a missing / unreadable folder fails with that error instead of
 *    completing with 0 documents.
 *  - `listFolders` / `listDocuments` walk **only the direct children** of the
 *    requested folder; recursion is the caller's job (via repeated calls).
 *  - `fetchDocument` opens a `fs.createReadStream` on the resolved path with
 *    a strict guard against `..` escapes (`safeResolveUnderRoot`).
 *  - Change detection is stat-based: listings report a cheap
 *    `local-v1:<size>:<mtimeMs>` etag (one stat, zero content reads) that the
 *    host's etag fast-path compares against the indexed copy. Content SHA-256
 *    is computed by the ingest pipeline only for files whose etag changed.
 *  - Hidden entries and `DEFAULT_EXCLUDE_GLOBS` (node_modules, .git) are
 *    excluded by default; `includeHidden` / `disableDefaultExcludes` opt out.
 *  - Files over `maxFileSizeBytes` (default 50 MB) are skipped at discovery
 *    and flagged via `ingestError` so the host can report them.
 *
 * Phase 4 additions:
 *  - `watch()` (chokidar-based incremental sync). Emits `created` / `updated`
 *    / `deleted` events for files only — directory-level events (`addDir`,
 *    `unlinkDir`) are silently dropped because folders are derived from
 *    `listFolders`, not from the event stream.
 */
export class LocalFolderConnector implements DocumentSourceConnector {
  readonly type: RagSourceType = 'local';

  async testConnection(rawConfig: DocumentSourceConfig): Promise<void> {
    const config = narrowConfig(rawConfig);
    await assertReadableRoot(resolve(config.rootPath));
  }

  async listFolders(
    rawConfig: DocumentSourceConfig,
    sourceId: string,
    parent?: RagFolder,
  ): Promise<RagFolder[]> {
    const config = narrowConfig(rawConfig);
    const root = resolve(config.rootPath);
    if (!parent) await assertReadableRoot(root);
    const targetAbs = parent ? safeResolveUnderRoot(root, parent.path) : root;
    const entries = await readdir(targetAbs, { withFileTypes: true });

    // Hoisted out of the loop — effectiveExcludeGlobs allocates a new array.
    const excludes = effectiveExcludeGlobs(config);

    const folders: RagFolder[] = [];
    for (const entry of entries) {
      if (!this.#isDirectoryEntry(entry, config)) continue;

      const childAbs = resolve(targetAbs, entry.name);
      const relPath = relative(root, childAbs);
      // Normalize to forward slashes for storage / glob matching.
      const normalizedRel = relPath.split(sep).join('/');

      // Hidden folders (`.git`, `.cache`, …) are excluded by default; the
      // `includeHidden` flag re-enables them.
      if (!config.includeHidden && isHiddenRelPath(normalizedRel)) {
        continue;
      }
      // Directory-aware exclusion so `**/node_modules/**` prunes the WHOLE
      // subtree here (plain matchGlobs would only filter its files one by
      // one while still walking the tree).
      if (isDirExcluded(normalizedRel, excludes)) {
        continue;
      }

      let createdAt = '';
      try {
        const childStats = await stat(childAbs);
        createdAt = childStats.mtime.toISOString();
      } catch {
        // If stat fails (race with deletion / permissions), skip the entry.
        continue;
      }

      folders.push({
        id: deterministicId(sourceId, normalizedRel),
        sourceId,
        parentId: parent?.id ?? null,
        path: normalizedRel,
        name: basename(childAbs),
        createdAt,
      });
    }
    return folders;
  }

  async listDocuments(
    rawConfig: DocumentSourceConfig,
    sourceId: string,
    folder?: RagFolder,
  ): Promise<RagDocument[]> {
    const config = narrowConfig(rawConfig);
    const root = resolve(config.rootPath);
    if (!folder) await assertReadableRoot(root);
    const targetAbs = folder ? safeResolveUnderRoot(root, folder.path) : root;
    const entries = await readdir(targetAbs, { withFileTypes: true });

    // Hoisted out of the loop — both helpers allocate/derive per call.
    const excludes = effectiveExcludeGlobs(config);
    const maxSize = effectiveMaxFileSize(config);

    const documents: RagDocument[] = [];
    for (const entry of entries) {
      if (!this.#isFileEntry(entry, config)) continue;

      const fileAbs = resolve(targetAbs, entry.name);
      const relPath = relative(root, fileAbs);
      const normalizedRel = relPath.split(sep).join('/');

      // Hidden files are excluded by default (see `includeHidden`).
      if (!config.includeHidden && isHiddenRelPath(normalizedRel)) {
        continue;
      }
      if (isOfficeTempFileName(normalizedRel)) continue;
      if (!matchGlobs(normalizedRel, config.includeGlobs, excludes)) {
        continue;
      }

      let size = 0;
      let mtimeMs = 0;
      try {
        const fileStats = await stat(fileAbs);
        size = fileStats.size;
        mtimeMs = fileStats.mtimeMs;
      } catch {
        continue;
      }

      const lookup = mime.lookup(entry.name);
      const mimeType = typeof lookup === 'string' ? lookup : 'application/octet-stream';

      // Size cap enforced at DISCOVERY — before any content read. The file is
      // still reported (with an `ingestError` marker) so the host can count it
      // as skipped-too-large in the sync summary and so its path stays in the
      // listing (a previously indexed copy is not GC'd behind the admin's
      // back — it simply stops being refreshed).
      const tooLarge = size > maxSize;

      // Change-detection fingerprint. `local-v1:<size>:<mtimeMs>` is cheap
      // (one stat, zero reads) and deterministic, so the host's etag fast-path
      // can skip unchanged files WITHOUT fetching them. The content sha256 is
      // computed by the ingest pipeline as a second-line check for the case
      // where mtime changed but the content didn't.
      //
      // Known tradeoff: a write that preserves BOTH size and mtime (e.g.
      // deliberate `touch -r`/utimes back-dating, or a restore tool that
      // replays timestamps) produces the same fingerprint and is not
      // re-indexed. This is rare and intentional — the recovery path is to
      // delete and recreate the source (DELETE /api/rag/sources/:id/permanent
      // then POST /api/rag/sources), which re-reads everything.
      const etag = `local-v1:${size}:${mtimeMs}`;

      documents.push({
        id: encodeDocId(normalizedRel),
        sourceId,
        folderId: folder?.id ?? null,
        path: normalizedRel,
        name: entry.name,
        mimeType,
        size,
        // The host never trusts a connector-listing hash (it recomputes the
        // content sha256 at ingest time from the fetched bytes), so we no
        // longer pay a full read + SHA-256 per file per listing here.
        hash: '',
        etag,
        // Caller (host pipeline) overwrites this when the document is indexed.
        lastIndexedAt: '',
        deletedAt: null,
        ingestError: tooLarge
          ? `${SKIP_TOO_LARGE_PREFIX} file is ${size} bytes, max is ${maxSize} bytes`
          : null,
      });
    }
    return documents;
  }

  async fetchDocument(
    rawConfig: DocumentSourceConfig,
    _sourceId: string,
    docId: string,
  ): Promise<{ stream: Readable; mimeType: string }> {
    const config = narrowConfig(rawConfig);
    const relPath = decodeDocId(docId);
    const root = resolve(config.rootPath);
    const fileAbs = safeResolveUnderRoot(root, relPath);

    let stats;
    try {
      stats = await stat(fileAbs);
    } catch {
      throw new DocumentNotFoundError(docId);
    }
    if (!stats.isFile()) {
      throw new DocumentNotFoundError(docId);
    }

    const lookup = mime.lookup(fileAbs);
    const mimeType = typeof lookup === 'string' ? lookup : 'application/octet-stream';
    const stream = createReadStream(fileAbs);
    return { stream, mimeType };
  }

  /**
   * Subscribe to filesystem changes under `rootPath` via chokidar. Returns an
   * `Unsubscribe` that closes the watcher when called.
   *
   * **Filtering**: events are filtered through `matchGlobs(includeGlobs,
   * excludeGlobs)` so the host only receives notifications for paths it would
   * have indexed at sync time. We normalize separators to forward slashes so
   * the same patterns work on POSIX and Windows.
   *
   * **Initial scan**: chokidar is configured with `ignoreInitial: true` —
   * pre-existing files do NOT replay as `created` events at watcher boot. The
   * initial state is what the host loaded via `listDocuments` already; events
   * cover deltas only.
   *
   * **Stability**: we use `awaitWriteFinish` (500ms stability threshold) so a
   * single multi-write file save (editors writing in chunks, partial uploads,
   * …) coalesces into ONE event instead of a flurry of `change`s. The host's
   * own debounce on top of this still applies.
   *
   * **Symlinks**: we honor the connector's `followSymlinks` setting so the
   * watcher behaves like `listDocuments`. When `followSymlinks` is false,
   * symlinks at the root are followed once (standard chokidar behavior on
   * the rootPath itself) but children that are symlinks are not traversed.
   *
   * **Errors**: chokidar emits `error` events when a directory disappears or
   * is unreadable. We log and continue — we never crash the watcher because
   * the upstream host has no recovery path beyond restarting the source.
   *
   * **Windows quirks**: chokidar uses ReadDirectoryChangesW on Windows, which
   * fires events even for files inside subdirectories that get renamed.
   * Atomic saves by some editors (e.g. VSCode "save through tmp") show up as
   * `unlink` + `add` for the same path within milliseconds. The host's
   * downstream debounce coalesces these into a single sync trigger.
   */
  watch(
    rawConfig: DocumentSourceConfig,
    _sourceId: string,
    onChange: (event: WatchEvent) => void,
  ): Unsubscribe {
    const config = narrowConfig(rawConfig);
    const root = resolve(config.rootPath);

    const watcher = chokidar.watch(root, {
      ignoreInitial: true,
      followSymlinks: config.followSymlinks ?? false,
      awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 100 },
      // Prune excluded trees at the WATCHER level (no native watches inside
      // node_modules/.git, no slow initial scan) — see buildWatchIgnored.
      ignored: buildWatchIgnored(root, config),
    });

    // Hoisted out of the per-event path — effectiveExcludeGlobs allocates.
    const excludes = effectiveExcludeGlobs(config);

    const map = (kind: 'add' | 'change' | 'unlink', absPath: string): WatchEvent | null => {
      const relPath = relative(root, absPath).split(sep).join('/');
      // chokidar can emit events for paths that resolve outside the root when
      // following symlinks; matchGlobs would still test, but a parent-escape
      // means the host has no doc for this path. Skip those cleanly.
      if (relPath === '' || relPath.startsWith('..')) return null;
      // Mirror listDocuments' filtering so the host only receives events for
      // paths it would actually index: hidden entries (unless includeHidden)
      // and the default excludes are dropped here too. Second line of
      // defense behind the `ignored` pruning above.
      if (!config.includeHidden && isHiddenRelPath(relPath)) return null;
      if (isOfficeTempFileName(relPath)) return null;
      if (!matchGlobs(relPath, config.includeGlobs, excludes)) {
        return null;
      }
      const type = kind === 'add' ? 'created' : kind === 'change' ? 'updated' : 'deleted';
      return { type, documentId: encodeDocId(relPath) };
    };

    const handle = (kind: 'add' | 'change' | 'unlink', absPath: string): void => {
      const event = map(kind, absPath);
      if (event !== null) onChange(event);
    };

    watcher.on('add', (p) => handle('add', p));
    watcher.on('change', (p) => handle('change', p));
    watcher.on('unlink', (p) => handle('unlink', p));
    // Directory events are intentionally ignored — folders are derived from
    // `listFolders`, not from the event stream, and re-listing on the next
    // sync picks up any directory-level structural changes.
    watcher.on('error', (err) => {
      // eslint-disable-next-line no-console
      console.error('LocalFolderConnector watch error:', err);
    });

    return () => {
      void watcher.close();
    };
  }

  // -- helpers --------------------------------------------------------------

  #isDirectoryEntry(
    entry: { isDirectory(): boolean; isSymbolicLink(): boolean },
    config: LocalFolderConfig,
  ): boolean {
    if (entry.isDirectory()) return true;
    if (config.followSymlinks && entry.isSymbolicLink()) {
      // Symlink type is resolved later via `stat` when we read children.
      return true;
    }
    return false;
  }

  #isFileEntry(
    entry: { isFile(): boolean; isSymbolicLink(): boolean },
    config: LocalFolderConfig,
  ): boolean {
    if (entry.isFile()) return true;
    if (config.followSymlinks && entry.isSymbolicLink()) {
      return true;
    }
    return false;
  }
}
