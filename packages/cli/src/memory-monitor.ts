// Periodic memory report for long-running servers.
//
// Context: a vault running ~14 days died on "JavaScript heap out of memory"
// (heap ~3.9 GB) and the growth could not be reproduced in tests — neither
// the RAG polling syncs nor the MCP endpoint retain memory on Node 22. This
// module is the instrumentation that lets the next occurrence be diagnosed in
// production: an `info` line every 10 minutes with the heap / RSS figures and
// the MCP request activity, plus a clear `warn` once the heap crosses a
// threshold. See docs/memory-diagnostics.md for capturing a heap snapshot.

import { getHeapStatistics } from 'node:v8';

const MB = 1024 * 1024;

/** Default report period: 10 minutes. */
export const DEFAULT_MEMORY_LOG_INTERVAL_SECONDS = 600;
/** Default warning threshold, as a share of V8's heap size limit. */
export const DEFAULT_HEAP_WARN_RATIO = 0.75;

// MCP endpoint activity. The endpoint is stateless (one McpServer +
// transport per POST), so "open sessions" are the requests in flight.
let mcpInFlight = 0;
// Open `subscriptions/listen` streams. They last as long as the client stays
// connected, so they are counted apart from the requests in flight.
const mcpSubscriptions = new Set<object>();
let mcpRequestsSinceReport = 0;

/**
 * Count one MCP request until its response is closed (finished OR aborted by
 * the client — `close` fires in both cases, exactly once per response).
 */
export function trackMcpRequest(res: {
  once(event: 'close', listener: () => void): unknown;
}): void {
  mcpInFlight++;
  mcpRequestsSinceReport++;
  res.once('close', () => {
    if (!mcpSubscriptions.delete(res)) mcpInFlight--;
  });
}

/**
 * Reclassify a tracked request (see `trackMcpRequest`), still open, as a
 * long-lived subscription until its response is closed.
 */
export function trackMcpSubscription(res: object): void {
  if (mcpSubscriptions.has(res)) return;
  mcpSubscriptions.add(res);
  mcpInFlight--;
}

/** MCP requests currently in flight (test / diagnostics helper). */
export function mcpRequestsInFlight(): number {
  return mcpInFlight;
}

/** Test-only: reset the MCP counters (module state). */
export function resetMcpRequestStatsForTests(): void {
  mcpInFlight = 0;
  mcpSubscriptions.clear();
  mcpRequestsSinceReport = 0;
}

function readPositiveNumber(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Report period in ms from `CALAME_MEMORY_LOG_INTERVAL_SECONDS` (default 600;
 * `0` disables the periodic report). Invalid values fall back to the default.
 */
export function readMemoryLogIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const seconds = readPositiveNumber(env['CALAME_MEMORY_LOG_INTERVAL_SECONDS']);
  return (seconds ?? DEFAULT_MEMORY_LOG_INTERVAL_SECONDS) * 1000;
}

/**
 * Heap warning threshold in bytes from `CALAME_HEAP_WARN_MB` (`0` disables
 * the warning). Default: 75 % of V8's heap size limit — ~3 GB on a 4 GB heap,
 * early enough to take a snapshot before the process dies.
 */
export function readHeapWarnThresholdBytes(
  env: NodeJS.ProcessEnv = process.env,
  heapLimitBytes: number = getHeapStatistics().heap_size_limit,
): number {
  const mb = readPositiveNumber(env['CALAME_HEAP_WARN_MB']);
  if (mb !== null) return mb * MB;
  return Math.round(heapLimitBytes * DEFAULT_HEAP_WARN_RATIO);
}

export interface MemoryReport {
  heapUsed: number;
  heapTotal: number;
  heapLimit: number;
  rss: number;
  external: number;
  mcpInFlight: number;
  mcpSubscriptions: number;
  mcpRequests: number;
  overThreshold: boolean;
}

interface MonitorLogger {
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
}

const toMb = (n: number): number => Math.round((n / MB) * 10) / 10;

/** Log one memory report (info) and a warning when the heap is over the threshold. */
export function reportMemory(
  logger: MonitorLogger,
  thresholdBytes: number,
  usage: NodeJS.MemoryUsage = process.memoryUsage(),
  heapLimit: number = getHeapStatistics().heap_size_limit,
): MemoryReport {
  const report: MemoryReport = {
    heapUsed: usage.heapUsed,
    heapTotal: usage.heapTotal,
    heapLimit,
    rss: usage.rss,
    external: usage.external,
    mcpInFlight,
    mcpSubscriptions: mcpSubscriptions.size,
    mcpRequests: mcpRequestsSinceReport,
    overThreshold: thresholdBytes > 0 && usage.heapUsed > thresholdBytes,
  };
  mcpRequestsSinceReport = 0;
  const meta = { component: 'memory' };
  logger.info(
    `heapUsed=${toMb(report.heapUsed)}MB heapTotal=${toMb(report.heapTotal)}MB ` +
      `heapLimit=${toMb(heapLimit)}MB rss=${toMb(report.rss)}MB external=${toMb(report.external)}MB ` +
      `mcpInFlight=${report.mcpInFlight} mcpSubscriptions=${report.mcpSubscriptions} ` +
      `mcpRequestsSinceLastReport=${report.mcpRequests}`,
    meta,
  );
  if (report.overThreshold) {
    logger.warn(
      `Heap usage ${toMb(report.heapUsed)} MB is above the warning threshold ` +
        `${toMb(thresholdBytes)} MB (V8 heap limit ${toMb(heapLimit)} MB). The server may run ` +
        `out of memory: restart it, and to find the cause run Node with ` +
        `--heapsnapshot-near-heap-limit=1 --diagnostic-dir=<folder> (see docs/memory-diagnostics.md). ` +
        `Threshold: CALAME_HEAP_WARN_MB.`,
      meta,
    );
  }
  return report;
}

/**
 * Start the periodic report. Returns a stop function. The timer is unref'd so
 * it never keeps the process alive on its own.
 */
export function startMemoryMonitor(
  logger: MonitorLogger,
  env: NodeJS.ProcessEnv = process.env,
): () => void {
  const intervalMs = readMemoryLogIntervalMs(env);
  if (intervalMs <= 0) return () => undefined;
  const threshold = readHeapWarnThresholdBytes(env);
  const timer = setInterval(() => {
    reportMemory(logger, threshold);
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
