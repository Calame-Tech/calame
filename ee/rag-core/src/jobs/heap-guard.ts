// SPDX-License-Identifier: BUSL-1.1
// Copyright (c) 2026 Calame Tech inc. Licensed under the Business Source License 1.1.
// See ee/LICENSE.BUSL at the root of the ee/ directory for terms.

import { getHeapStatistics } from 'node:v8';

const MB = 1024 * 1024;

/** Default warning threshold, as a share of V8's heap size limit. */
export const DEFAULT_SYNC_HEAP_WARN_RATIO = 0.75;

/**
 * Heap warning threshold for sync jobs, in bytes. Same knob as the host's
 * periodic memory report: `CALAME_HEAP_WARN_MB` (`0` disables the warning).
 * Default: 75 % of V8's heap size limit (~3 GB on a 4 GB heap) — early enough
 * to restart or take a heap snapshot before "JavaScript heap out of memory".
 * Invalid / negative values fall back to the default.
 */
export function readSyncHeapWarnThresholdBytes(
  env: NodeJS.ProcessEnv = process.env,
  heapLimitBytes: number = getHeapStatistics().heap_size_limit,
): number {
  const raw = env['CALAME_HEAP_WARN_MB'];
  const mb = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  if (Number.isFinite(mb) && mb >= 0) return mb * MB;
  return Math.round(heapLimitBytes * DEFAULT_SYNC_HEAP_WARN_RATIO);
}

export interface SyncHeapLogger {
  warn: (msg: string, meta?: Record<string, unknown>) => void;
  debug?: (msg: string, meta?: Record<string, unknown>) => void;
}

const toMb = (n: number): string => (n / MB).toFixed(1);

/**
 * Log the heap size at the start or end of a sync (debug), and warn when it is
 * above the threshold — checked at the end of the sync only, so one sync
 * emits at most one warning. Returns the measured `heapUsed`.
 */
export function logSyncHeap(
  logger: SyncHeapLogger | undefined,
  sourceId: string,
  jobId: string,
  moment: 'start' | 'end',
  thresholdBytes: number = readSyncHeapWarnThresholdBytes(),
  heapUsed: number = process.memoryUsage().heapUsed,
): number {
  if (!logger) return heapUsed;
  const meta = { component: `rag-sync/${sourceId}` };
  logger.debug?.(
    `[rag-sync] heap at sync ${moment}: ${toMb(heapUsed)} MB (job ${jobId}, warn above ${toMb(thresholdBytes)} MB)`,
    meta,
  );
  if (moment === 'end' && thresholdBytes > 0 && heapUsed > thresholdBytes) {
    logger.warn(
      `[rag-sync] Heap usage ${toMb(heapUsed)} MB after the sync of source ${sourceId} is above ` +
        `the warning threshold ${toMb(thresholdBytes)} MB (CALAME_HEAP_WARN_MB). The server may ` +
        `run out of memory: restart it, and see docs/memory-diagnostics.md to capture a heap snapshot.`,
      meta,
    );
  }
  return heapUsed;
}
