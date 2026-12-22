# Development dependency audit (CALAME-23)

Inventory and fix of the high and critical advisories reported by the full
`pnpm audit` (dev dependencies included), 2026-12-22, from `main` at `0e266e1`
(after PR #66).

## Results

| Command                                | Before                                         | After                                          |
| -------------------------------------- | ---------------------------------------------- | ---------------------------------------------- |
| `pnpm audit`                           | 110: 5 critical, 20 high, 75 moderate, 10 low  | 58: 0 critical, 0 high, 50 moderate, 8 low     |
| `pnpm audit --prod --audit-level=high` | exit 0: 0 critical, 0 high, 48 moderate, 6 low | exit 0: 0 critical, 0 high, 48 moderate, 6 low |

No high or critical advisory remains, so there is no residual one to justify. No
audit exception was added and the CI audit step is unchanged. Moderate and low
advisories were out of scope.

## Inventory before the fix

23 advisories. `pnpm audit` counts 25 because two of them hit both installed Vite
versions. All were reachable through development dependencies only.

| Severity | Package (installed)     | Advisories                                                                                              | Dependency chain                                                                                    | Fixed in         | Now         |
| -------- | ----------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------- | ----------- |
| critical | `vitest` 2.1.9          | GHSA-5xrq-8626-4rwp                                                                                     | direct, root and every tested package                                                               | 3.2.6            | 4.1.12      |
| critical | `tinypool` 1.1.1        | GHSA-5gmw-xhrv-c9v3, GHSA-85c8-ppgw-ccpr                                                                | `vitest`                                                                                            | 2.1.1, 2.1.2     | removed     |
| critical | `vite` 5.4.21 and 6.4.1 | GHSA-p4f5-76q4-ffq7                                                                                     | 5.x: `vitest`, `vite-node`, `@vitest/mocker`; 6.x: direct in `packages/web`, `@vitejs/plugin-react` | 6.4.6            | 6.4.6 only  |
| high     | `vite` 5.4.21 and 6.4.1 | GHSA-587h-7wmj-h5pm                                                                                     | same as above                                                                                       | 6.4.4            | 6.4.6 only  |
| high     | `vite` 6.4.1            | GHSA-p9ff-h696-f583                                                                                     | direct in `packages/web`, `@vitejs/plugin-react`                                                    | 6.4.2            | 6.4.6       |
| high     | `brace-expansion` 2.1.1 | GHSA-3jxr-9vmj-r5cp, GHSA-mh99-v99m-4gvg, GHSA-rgw5-rvv9-x895, GHSA-6j4f-fj2g-mc7p, GHSA-qhr7-859c-m2p7 | `@vitest/coverage-v8` > `test-exclude` > `glob` 10 > `minimatch` 9                                  | 2.1.2 to 2.1.6   | 2.x removed |
| high     | `picomatch` 2.3.1       | GHSA-c2c7-rcm5-vvqj                                                                                     | `lint-staged` > `micromatch`; `tailwindcss` > `micromatch`, `fast-glob`, `chokidar`                 | 2.3.2            | 2.3.2       |
| high     | `picomatch` 4.0.3       | GHSA-c2c7-rcm5-vvqj                                                                                     | `@typescript-eslint/*` > `typescript-estree` > `tinyglobby`; `vite` 6                               | 4.0.4            | 4.0.7       |
| high     | `postcss` 8.5.8         | GHSA-6g55-p6wh-862q, GHSA-r28c-9q8g-f849                                                                | direct in `packages/web`; `vite`, `tailwindcss`, `autoprefixer`                                     | 8.5.12, 8.5.18   | 8.5.35      |
| high     | `nanoid` 3.3.11         | GHSA-xwg4-73v4-xw9w, GHSA-28wg-ghj8-5hjv, GHSA-2v37-7h3g-55p8                                           | `postcss`                                                                                           | 3.3.12 to 3.3.18 | 3.3.20      |
| high     | `source-map-js` 1.2.1   | GHSA-68fv-2mgg-jv7q                                                                                     | `postcss`; `@vitest/coverage-v8` > `magicast`                                                       | 1.2.2            | 1.3.0       |
| high     | `browserslist` 4.28.1   | GHSA-c83g-rgw3-j3cx, GHSA-73wf-gq98-2v4g                                                                | `autoprefixer`; `@vitejs/plugin-react` > `@babel/core` > `@babel/helper-compilation-targets`        | 4.28.7           | 4.30.0      |
| high     | `flatted` 3.4.1         | GHSA-rf6f-7fwh-wjgh                                                                                     | `eslint` > `file-entry-cache` > `flat-cache`                                                        | 3.4.2            | 3.6.1       |
| high     | `parse5` 7.3.0          | GHSA-wp8c-jm64-5g84                                                                                     | `jsdom` 25, direct in `packages/web`                                                                | 8.1.1            | 8.1.1       |

### Actual exposure

None of these packages is served to users or runs in the production server. Vite,
PostCSS, Tailwind and their dependencies do run when the web UI is built, on this
repository's own sources.

- **`vitest`**: the flaw needs the UI server. `@vitest/ui` is not installed and no
  script or CI step uses `--ui`.
- **`tinypool`**: needs an already polluted `Object.prototype` in the test runner.
  Workers only run the repository's tests, locally and in CI.
- **`vite`**: concerns the dev server. `pnpm --filter @calame/web dev` runs it on a
  workstation, on localhost by default (no `--host` in the repository). This was the
  most tangible exposure: a developer who adds `--host` was vulnerable. CI only runs
  `vite build` and Vitest, never a network-exposed dev server.
  GHSA-587h-7wmj-h5pm only concerns Windows workstations.
- **`brace-expansion`, `picomatch`**: denial of service through hostile patterns. All
  patterns come from the repository's configuration.
- **`postcss`, `source-map-js`, `nanoid`**: need hostile CSS or source maps, or
  unusual size arguments. Only the repository's and its dependencies' files are
  processed.
- **`browserslist`**: needs a hostile statistics file or an endless stream of distinct
  queries. The repository has neither.
- **`flatted`**: reads ESLint's local cache, which no script enables (`--cache`).
- **`parse5`**: parses the HTML of our own component tests.

A malicious pull request could supply hostile input to the build or lint tools in CI,
but it can already run arbitrary code there through its tests.

## What changed

- **`vitest` and `@vitest/coverage-v8` 2 → 4**. Vitest 3 fixes its own advisory but
  still depends on `tinypool` 1, which has no fixed 1.x release. Vitest 4 no longer
  uses it. Vitest 5 was not needed.
- **`jsdom` 25 → 27**, the first major that uses `parse5` 8 (no fixed 7.x release).
- **`vite` ≥ 6.4.6** and **`postcss` ≥ 8.5.18** in `packages/web`, same majors.
- The other transitive packages were refreshed in `pnpm-lock.yaml` within the ranges
  their parents already allow. No `pnpm.overrides` entry was needed.

Vitest 4 required these adaptations. No test was removed, skipped or relaxed:

- `vitest.workspace.ts` is replaced by `test.projects` in `vitest.config.ts`.
- `dist/` is no longer excluded by default: each project excludes it explicitly.
- `coverage.include` is explicit, otherwise files no test imports would be left out
  and the 30 % threshold would mean less.
- Mocks called with `new` use `function` instead of an arrow function.
- `ReturnType<typeof vi.fn>` is no longer callable: mocks have an explicit type.
- With jsdom 27, inline elements no longer add a space to accessible names
  (`SkillsSection.test.tsx`).

## Node.js compatibility

`engines` (`>=22`) and the CI matrix (22/24) are unchanged. Vitest 4 and Vite 6
accept any Node 22 or 24. jsdom 27 needs Node ≥ 22.12 on the 22 line, which only
matters for running the web tests: CI uses the latest 22.x and the release workflow
22.18.0.

Checked locally on Node 22.22.3 only. Node 24 was not available there: the CI matrix
has to confirm it.

## Verification

macOS, Node 22.22.3, starting without `dist/` or `.tsbuildinfo`: `build`, `lint`,
`typecheck` and `format:check` pass.

`test:coverage` is subject to the macOS port collisions tracked in CALAME-22: another
local process sometimes answers in place of the test server. The failing HTTP tests
change from run to run.

| Run                                                      | Failed | Passed | Skipped |
| -------------------------------------------------------- | ------ | ------ | ------- |
| Before, unmodified `main`                                | 5      | 3427   | 20      |
| After, this branch as is                                 | 9      | 3423   | 20      |
| After, with the CALAME-22 test setup temporarily applied | 0      | 3432   | 20      |

The last run exits 0, with 59.32 % of lines covered (threshold: 30 %). The failures
therefore come from CALAME-22, not from this upgrade. Its fix is not included here.
The skipped tests include the SQL Server integration suites, which run in CI.
