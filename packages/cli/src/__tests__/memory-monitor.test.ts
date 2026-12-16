import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  DEFAULT_MEMORY_LOG_INTERVAL_SECONDS,
  mcpRequestsInFlight,
  readHeapWarnThresholdBytes,
  readMemoryLogIntervalMs,
  reportMemory,
  resetMcpRequestStatsForTests,
  startMemoryMonitor,
  trackMcpRequest,
} from '../memory-monitor.js';

const MB = 1024 * 1024;

function usage(heapUsedMb: number): NodeJS.MemoryUsage {
  return {
    rss: 500 * MB,
    heapTotal: heapUsedMb * MB + 10 * MB,
    heapUsed: heapUsedMb * MB,
    external: 5 * MB,
    arrayBuffers: 1 * MB,
  };
}

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn() };
}

afterEach(() => {
  resetMcpRequestStatsForTests();
  vi.useRealTimers();
});

describe('memory monitor configuration', () => {
  it('reports every 10 minutes by default, configurable, 0 disables', () => {
    expect(DEFAULT_MEMORY_LOG_INTERVAL_SECONDS).toBe(600);
    expect(readMemoryLogIntervalMs({})).toBe(600_000);
    expect(readMemoryLogIntervalMs({ CALAME_MEMORY_LOG_INTERVAL_SECONDS: '60' })).toBe(60_000);
    expect(readMemoryLogIntervalMs({ CALAME_MEMORY_LOG_INTERVAL_SECONDS: '0' })).toBe(0);
    expect(readMemoryLogIntervalMs({ CALAME_MEMORY_LOG_INTERVAL_SECONDS: 'abc' })).toBe(600_000);
  });

  it('warns at 75% of the heap limit by default, or at CALAME_HEAP_WARN_MB', () => {
    expect(readHeapWarnThresholdBytes({}, 4096 * MB)).toBe(3072 * MB);
    expect(readHeapWarnThresholdBytes({ CALAME_HEAP_WARN_MB: '1500' }, 4096 * MB)).toBe(1500 * MB);
    expect(readHeapWarnThresholdBytes({ CALAME_HEAP_WARN_MB: '0' }, 4096 * MB)).toBe(0);
    expect(readHeapWarnThresholdBytes({ CALAME_HEAP_WARN_MB: '-3' }, 4096 * MB)).toBe(3072 * MB);
  });
});

describe('reportMemory', () => {
  it('logs heap, rss and MCP activity at info level, no warning below the threshold', () => {
    const logger = makeLogger();
    const report = reportMemory(logger, 3072 * MB, usage(200), 4096 * MB);
    expect(report.overThreshold).toBe(false);
    expect(logger.info).toHaveBeenCalledTimes(1);
    const line = logger.info.mock.calls[0]![0] as string;
    expect(line).toContain('heapUsed=200MB');
    expect(line).toContain('heapLimit=4096MB');
    expect(line).toContain('rss=500MB');
    expect(line).toContain('mcpInFlight=0');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('emits a clear warning above the threshold', () => {
    const logger = makeLogger();
    const report = reportMemory(logger, 3072 * MB, usage(3500), 4096 * MB);
    expect(report.overThreshold).toBe(true);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const warning = logger.warn.mock.calls[0]![0] as string;
    expect(warning).toContain('3500 MB is above the warning threshold 3072 MB');
    expect(warning).toContain('--heapsnapshot-near-heap-limit=1');
    expect(warning).toContain('CALAME_HEAP_WARN_MB');
  });

  it('never warns when the threshold is disabled (0)', () => {
    const logger = makeLogger();
    expect(reportMemory(logger, 0, usage(3900), 4096 * MB).overThreshold).toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('MCP request tracking', () => {
  it('counts in-flight requests until their response closes, and requests per period', () => {
    const a = new EventEmitter();
    const b = new EventEmitter();
    trackMcpRequest(a);
    trackMcpRequest(b);
    expect(mcpRequestsInFlight()).toBe(2);
    a.emit('close');
    expect(mcpRequestsInFlight()).toBe(1);
    const logger = makeLogger();
    expect(reportMemory(logger, 0, usage(10), 4096 * MB)).toMatchObject({
      mcpInFlight: 1,
      mcpRequests: 2,
    });
    b.emit('close');
    b.emit('close'); // `once`: a second close never double-decrements
    expect(mcpRequestsInFlight()).toBe(0);
    // The per-period counter restarts after each report.
    expect(reportMemory(logger, 0, usage(10), 4096 * MB).mcpRequests).toBe(0);
  });
});

describe('startMemoryMonitor', () => {
  it('logs one report per interval and stops cleanly', () => {
    vi.useFakeTimers();
    const logger = makeLogger();
    const stop = startMemoryMonitor(logger, { CALAME_MEMORY_LOG_INTERVAL_SECONDS: '600' });
    vi.advanceTimersByTime(599_000);
    expect(logger.info).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(logger.info).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(600_000);
    expect(logger.info).toHaveBeenCalledTimes(2);
    stop();
    vi.advanceTimersByTime(1_800_000);
    expect(logger.info).toHaveBeenCalledTimes(2);
  });

  it('is a no-op when disabled', () => {
    vi.useFakeTimers();
    const logger = makeLogger();
    startMemoryMonitor(logger, { CALAME_MEMORY_LOG_INTERVAL_SECONDS: '0' })();
    vi.advanceTimersByTime(3_600_000);
    expect(logger.info).not.toHaveBeenCalled();
  });
});
