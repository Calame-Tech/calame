/** Shared helpers for the `subscriptions/listen` tests (MCP 2026-07-28). */

export const MODERN = '2026-07-28';

/** Default keep-alive period of the v2 SDK: identifies its timers. */
const SDK_KEEP_ALIVE_MS = 15_000;

/**
 * Tracks the live SSE keep-alive timers of the SDK. `periodMs` optionally
 * speeds them up so that a test sees keep-alive frames without waiting 15 s.
 */
export function trackKeepAliveTimers(periodMs = SDK_KEEP_ALIVE_MS): {
  live: Set<unknown>;
  restore: () => void;
} {
  const live = new Set<unknown>();
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  // Plain replacements: a `vi.spyOn` mock would retain every callback it gets.
  globalThis.setInterval = ((fn: () => void, ms?: number, ...args: []) => {
    if (ms !== SDK_KEEP_ALIVE_MS) return realSet(fn, ms, ...args);
    const timer = realSet(fn, periodMs, ...args);
    live.add(timer);
    return timer;
  }) as typeof setInterval;
  globalThis.clearInterval = ((timer?: NodeJS.Timeout) => {
    live.delete(timer);
    realClear(timer);
  }) as typeof clearInterval;
  return {
    live,
    restore: () => {
      globalThis.setInterval = realSet;
      globalThis.clearInterval = realClear;
      for (const timer of live) realClear(timer as NodeJS.Timeout);
    },
  };
}

/** `fetch` init of one raw 2026-07-28 request. */
export function modernRequest(
  bearer: string,
  method: string,
  params: Record<string, unknown> = {},
): { method: 'POST'; headers: Record<string, string>; body: string } {
  const name = params['name'] ?? params['uri'];
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MODERN,
      'mcp-method': method,
      ...(typeof name === 'string' ? { 'mcp-name': name } : {}),
      authorization: `Bearer ${bearer}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MODERN,
          'io.modelcontextprotocol/clientInfo': { name: 'fixture-client', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  };
}

/** `fetch` init opening a permanent subscription to the tool list changes. */
export function listenRequest(bearer: string): ReturnType<typeof modernRequest> {
  return modernRequest(bearer, 'subscriptions/listen', {
    notifications: { toolsListChanged: true },
  });
}
