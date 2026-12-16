// SPDX-License-Identifier: BUSL-1.1
// Copyright (c) 2026 Calame Tech inc. Licensed under the Business Source License 1.1.
// See ee/LICENSE.BUSL at the root of the ee/ directory for terms.

import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { getHeapStatistics } from 'node:v8';
import {
  DEFAULT_SYNC_HEAP_WARN_RATIO,
  logSyncHeap,
  readSyncHeapWarnThresholdBytes,
} from '../heap-guard.js';
import { runRagMigrations } from '../../storage/schema.js';
import { runSyncJob } from '../../routes/rag-index.js';
import type { RagRouteDeps } from '../../routes/types.js';

const MB = 1024 * 1024;

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
}

describe('readSyncHeapWarnThresholdBytes', () => {
  it('defaults to 75% of the V8 heap limit', () => {
    expect(DEFAULT_SYNC_HEAP_WARN_RATIO).toBe(0.75);
    expect(readSyncHeapWarnThresholdBytes({}, 4096 * MB)).toBe(3072 * MB);
    expect(readSyncHeapWarnThresholdBytes({})).toBe(
      Math.round(getHeapStatistics().heap_size_limit * 0.75),
    );
  });

  it('honours CALAME_HEAP_WARN_MB, 0 disables, invalid falls back', () => {
    expect(readSyncHeapWarnThresholdBytes({ CALAME_HEAP_WARN_MB: '1500' }, 4096 * MB)).toBe(
      1500 * MB,
    );
    expect(readSyncHeapWarnThresholdBytes({ CALAME_HEAP_WARN_MB: '0' }, 4096 * MB)).toBe(0);
    expect(readSyncHeapWarnThresholdBytes({ CALAME_HEAP_WARN_MB: 'abc' }, 4096 * MB)).toBe(
      3072 * MB,
    );
    expect(readSyncHeapWarnThresholdBytes({ CALAME_HEAP_WARN_MB: '-5' }, 4096 * MB)).toBe(
      3072 * MB,
    );
  });
});

describe('logSyncHeap', () => {
  it('logs the heap at debug level, start and end, without warning below the threshold', () => {
    const logger = makeLogger();
    logSyncHeap(logger, 'src', 'job', 'start', 3072 * MB, 200 * MB);
    logSyncHeap(logger, 'src', 'job', 'end', 3072 * MB, 210 * MB);
    expect(logger.debug).toHaveBeenCalledTimes(2);
    expect(logger.debug.mock.calls[0]![0]).toContain('heap at sync start: 200.0 MB');
    expect(logger.debug.mock.calls[1]![0]).toContain('heap at sync end: 210.0 MB');
    expect(logger.debug.mock.calls[0]![1]).toEqual({ component: 'rag-sync/src' });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('warns once, at the end of the sync, above the threshold', () => {
    const logger = makeLogger();
    logSyncHeap(logger, 'src', 'job', 'start', 3072 * MB, 3500 * MB);
    expect(logger.warn).not.toHaveBeenCalled();
    logSyncHeap(logger, 'src', 'job', 'end', 3072 * MB, 3500 * MB);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const msg = logger.warn.mock.calls[0]![0] as string;
    expect(msg).toContain('3500.0 MB');
    expect(msg).toContain('above the warning threshold 3072.0 MB');
    expect(msg).toContain('CALAME_HEAP_WARN_MB');
  });

  it('never warns when the threshold is 0, and tolerates a logger without debug', () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    logSyncHeap(logger, 'src', 'job', 'end', 0, 3900 * MB);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(() => logSyncHeap(undefined, 'src', 'job', 'end')).not.toThrow();
  });
});

describe('runSyncJob heap guard', () => {
  const saved = process.env['CALAME_HEAP_WARN_MB'];
  afterEach(() => {
    if (saved === undefined) delete process.env['CALAME_HEAP_WARN_MB'];
    else process.env['CALAME_HEAP_WARN_MB'] = saved;
  });

  function runOnce(logger: ReturnType<typeof makeLogger>): Promise<void> {
    const db = new Database(':memory:');
    runRagMigrations({ raw: db });
    // A soft-deleted source: the sync bails out early, which is enough to
    // exercise the start / end heap lines around the job.
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO rag_sources
       (id, name, type, config_encrypted, embedding_setting_name, embedding_model_version,
        embedding_dimensions, created_at, updated_at, deleted_at)
       VALUES ('missing', 'Gone', 'local', '{}', 'stub', 'stub', 4, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO rag_jobs (id, source_id, status, progress, total_documents, processed_documents, tenant_id, started_at)
       VALUES ('job-1', 'missing', 'pending', 0, 0, 0, 'default', ?)`,
    ).run(new Date().toISOString());
    const deps = { db, logger } as unknown as RagRouteDeps;
    return runSyncJob(deps, 'missing', 'job-1').finally(() => db.close());
  }

  it('logs the heap at debug level at the start and end of every sync', async () => {
    delete process.env['CALAME_HEAP_WARN_MB'];
    const logger = makeLogger();
    await runOnce(logger);
    const lines = logger.debug.mock.calls.map((c) => c[0] as string);
    expect(lines.filter((l) => l.includes('heap at sync start'))).toHaveLength(1);
    expect(lines.filter((l) => l.includes('heap at sync end'))).toHaveLength(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('warns when the heap is above CALAME_HEAP_WARN_MB', async () => {
    process.env['CALAME_HEAP_WARN_MB'] = '1';
    const logger = makeLogger();
    await runOnce(logger);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]![0]).toContain('above the warning threshold 1.0 MB');
  });
});
