# Flaky HTTP tests on macOS: loopback port collisions

Diagnosis of CALAME-22, 2026-12-22, macOS (Darwin 27.2.0), Node 22.22.3,
supertest 7.2.2.

## Symptom

On macOS, `pnpm test:coverage` failed a few different tests on most runs, with
`Parse Error: Expected HTTP/, RTSP/ or ICE/` or unexpected statuses (500, 401,
404…). Linux was never affected.

## Cause

The port collision hypothesis is **confirmed**:

1. `request(app)` in supertest calls `app.listen(0)`, which binds the wildcard
   address `::`, then connects to `127.0.0.1:<port>`.
2. macOS lets a wildcard socket bind a port that another process already holds on
   `127.0.0.1`, and `listen(0)` can return such a port. Linux refuses this with
   `EADDRINUSE`.
3. The connection goes to the most specific listener: the other process. The test
   receives that process's answer.

The Mac had about 50 listeners in the ephemeral range (49152–65535), mostly local
Python services bound to `127.0.0.1`. `listen(0)` walks that range sequentially,
so the affected test changes from run to run.

The 401s are a side effect: when the `/api/auth/setup` call of
`setupAdminAndGetCookie` is answered by another service, no admin is created and
the fallback login, on the right server, fails.

## Evidence

A preload script compared each client connection with those accepted by the test
process's own server, and ran `lsof` on the port whenever they did not match.

**Full suite before the fix.** Uninstrumented: 8 failures. Instrumented: 2
failures and exactly 2 foreign answers, in the same two tests:

| Failing test              | Port  | First bytes received                         | Owner of `127.0.0.1:<port>` |
| ------------------------- | ----- | -------------------------------------------- | --------------------------- |
| `profile-skills.test.ts`  | 53322 | `1` (not HTTP: parse error)                  | another local Python process |
| `oauth.register.test.ts`  | 53536 | `HTTP/1.1 500 …` with `server: uvicorn`      | another local Python process |

**Bind behaviour**, with a port already held on `127.0.0.1`:

| Second bind | macOS                             | Linux        |
| ----------- | --------------------------------- | ------------ |
| `::`        | accepted, _other_ service answers | `EADDRINUSE` |
| `0.0.0.0`   | accepted, _other_ service answers | `EADDRINUSE` |
| `127.0.0.1` | `EADDRINUSE`                      | `EADDRINUSE` |

**Controlled experiment.** 815 decoy servers answering `418` were bound to
`127.0.0.1` on every 20th port of the range (about 5 %):

| Case                                        | Before (`::`)                   | After (`127.0.0.1`) |
| ------------------------------------------- | ------------------------------- | ------------------- |
| 4000 bare servers: answered by another one  | 396                             | 0                   |
| 5 runs of the suites below: failures per run | 30, 26, 46, 22, 25 (of 180)     | 0, 0, 0, 0, 0       |

Without decoys, the same 5 runs before the fix gave 2, 0, 2, 0, 0 failures. With
them, the failures showed `got 418 "I'm a Teapot"`: the decoys' own answer.

The bare servers hit a decoy about 10 % of the time, not 5 %, because each request
also uses one port for its client socket: successive `listen(0)` calls advance by
2 (measured), and every decoy sits on an even port.

A first attempt with 3000 decoys created through `listen(0)` was discarded. No
decoy was ever hit, most likely because sequential allocation leaves consecutive
ports behind the kernel's cursor. The decoys must be spread over the range.

### Reproducing

Run this in one terminal:

```bash
ulimit -n 8192
node -e '
const http = require("http");
for (let p = 49152; p <= 65535; p += 20)
  http.createServer((q, r) => { r.statusCode = 418; r.end("decoy"); })
    .on("error", () => {}).listen(p, "127.0.0.1");'
```

And this in another, with the `setupFiles` line removed from
`packages/cli/vitest.config.ts`:

```bash
pnpm vitest run --project calame profile-skills profiles.test tokens.test chat.test oauth.client-errors
```

## Fix

`packages/cli/src/__tests__/setup.ts`, loaded for every CLI test file, makes
supertest bind `127.0.0.1`, the address it connects to. The kernel then never
returns a port already held there. Listening on an explicit host is asynchronous,
so the request is sent once the server is listening. No test was changed, and
there is no retry, skip or reduced parallelism.

`packages/cli/src/__tests__/supertest-loopback.test.ts` guards against regression
by checking the bound address. It fails without the fix on any OS.

Tests that start a server themselves must also use `listen(0, '127.0.0.1')`.

## Validation

- macOS, Node 22.22.3: 10 consecutive full runs of `pnpm test:coverage`, all exit
  code 0, each with 3431 passed, 19 skipped (existing skips), 0 failed.
- Linux (Docker), full suite: Node 22.24.0 and Node 24.24.0, both exit code 0 with
  3429 passed, 21 skipped, 0 failed.
