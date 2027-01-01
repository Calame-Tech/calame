# Memory diagnostics (long-running server)

A vault server running for ~14 days stopped with
`FATAL ERROR: Ineffective mark-compacts near heap limit … JavaScript heap out of memory`
(heap ~3.9 GB). Heap snapshots traced a leak to MCP `subscriptions/listen`
streams, fixed in 0.8.9 (see "What was found" below). The server reports its
memory periodically, and this page explains how to capture a heap snapshot if it
ever grows again.

## Periodic memory report

Every 10 minutes the server logs one `info` line (component `memory`):

```
[memory] heapUsed=142.3MB heapTotal=170.0MB heapLimit=4144.0MB rss=402.1MB external=12.4MB mcpInFlight=0 mcpSubscriptions=2 mcpRequestsSinceLastReport=318
```

- `mcpInFlight`: MCP requests (`POST /mcp/<profile>`) currently being served.
  The endpoint is stateless, so this is the number of open MCP "sessions";
  it should return to 0 between client calls.
- `mcpSubscriptions`: open `subscriptions/listen` streams (MCP 2026-07-28), not
  included in `mcpInFlight`. Each lasts as long as its client stays connected;
  a number that only ever grows means they are not released.
- `mcpRequestsSinceLastReport`: MCP requests received since the previous line.

When `heapUsed` crosses the warning threshold, a `warn` line follows it:
`Heap usage … MB is above the warning threshold … MB …`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `CALAME_MEMORY_LOG_INTERVAL_SECONDS` | `600` | Report period; `0` disables the report. |
| `CALAME_HEAP_WARN_MB` | 75 % of the V8 heap limit | Warning threshold in MB; `0` disables the warning. |

Each RAG sync also logs the heap at its start and end at `debug` level
(`[rag-sync] heap at sync start: … MB`, run with `CALAME_LOG_LEVEL=debug` to see
them), and warns at the end of the sync when the heap is above the same
`CALAME_HEAP_WARN_MB` threshold — so a growth can be tied to the syncs, or
ruled out for them.

A steadily rising `heapUsed` from one line to the next, across days, is a leak.
A slowly rising `rss` with a flat `heapUsed` points to native memory instead
(SQLite, ONNX runtime, buffers) — a heap snapshot will not show it.

## Capturing a heap snapshot before the crash

Start the server with Node's diagnostic flags so that V8 writes a snapshot
when the heap approaches its limit (the process keeps running until the OOM):

```sh
mkdir -p ~/calame-heap-snapshots
node --heapsnapshot-near-heap-limit=1 \
     --diagnostic-dir="$HOME/calame-heap-snapshots" \
     packages/cli/dist/index.js
```

- `--heapsnapshot-near-heap-limit=1` writes at most one snapshot
  (`Heap.<date>.<pid>.<n>.heapsnapshot`). Writing it needs extra memory and can
  pause the process for a while; a few GB of free disk space is required.
- To get a snapshot earlier, lower the heap limit for the test run, e.g.
  `--max-old-space-size=1024`.
- Through `NODE_OPTIONS`:
  `NODE_OPTIONS="--heapsnapshot-near-heap-limit=1 --diagnostic-dir=$HOME/calame-heap-snapshots"`.
- On demand, without waiting for the limit: start Node with
  `--heapsnapshot-signal=SIGUSR2`, then `kill -USR2 <pid>` (one snapshot per
  signal, written to the diagnostic dir).

Open the `.heapsnapshot` in Chrome DevTools (Memory tab → Load). Taking two
snapshots a few hours apart and using the "Comparison" view shows which
constructors keep growing; "Retainers" shows what holds them.

Snapshots contain the process memory (document text, tokens, …): keep them
local and delete them once analysed.

## What was found

On 0.8.8, each `subscriptions/listen` stream opened on an authenticated profile
was retained after its client had left, with a keep-alive message added every
15 s: 370 streams and 235 → 594 MB in 20 h on a real vault (Node 26.7.0). With
the fix, the same vault stayed between 235 and 260 MB for 20 h. Guarded by
`mcp-session-memory.integration.test.ts` (token profile) and
`serve-subscriptions.integration.test.ts`.

## What was ruled out (Node 22, v0.8.8 code)

Measured after a forced GC, with throw-away data in a temp directory:

- RAG polling of an unchanged local source (the reported scenario): each tick
  rides the etag fast-path (no re-read, no re-embedding); +0.29 MB over 550
  syncs, no continuous growth (`rag-sync-memory.integration.test.ts`).
- MCP endpoint, sessions abandoned without closing (as `mcp-remote` does):
  plateau after warm-up over 6 000 sessions (`mcp-session-memory.integration.test.ts`).
- Full RAG runtime (`initRagRuntime`: queue, poll scheduler, watch manager)
  with three local sources polled continuously plus MCP sessions calling
  `rag_search`, `rag_read_note` and `rag_write_document`: 6 000 sessions and
  12 623 syncs, heap flat at ~140 MB (`vault-runtime-memory.integration.test.ts`).

These measurements used `open` profiles, which never reach the 2026-07-28
handler: that is why they did not show the leak above.
