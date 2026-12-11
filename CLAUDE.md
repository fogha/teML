# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

TeML (Terminal Markup Language) turns TeML, Markdown, or HTML into terminal output: one-shot reports, a full-screen reader, and interactive apps driven from Node in-process or from Rust/Go/Python hosts over NDJSON. Node ≥ 20, pnpm ≥ 10, ESM TypeScript (`NodeNext`, so relative imports use `.js` suffixes).

## Commands

```bash
pnpm install --frozen-lockfile
pnpm run build             # clean + tsc + copy themes/profiles/docs into dist/
pnpm test                  # test:invariants then test:system
pnpm run test:invariants   # tests/** except tests/system and tests/perf
pnpm run test:system       # tests/system/** — drives the built CLI end to end
pnpm run test:perf         # timing budgets, serial; load-sensitive, rerun alone before calling it a regression
pnpm run test:watch        # invariants in watch mode
pnpm run test:mutation     # StrykerJS over src/{core,render,layout}; slow, not in CI (stryker.config.mjs)
pnpm run test:hosts        # Rust + Go + Python host contract suites (each also has test:{rust,go,python}-host)
pnpm run lint              # eslint .
pnpm run format:check      # prettier --check .
pnpm run dev -- view examples/markup/demo.teml   # run the CLI from src via tsx, no build
```

Single test file or name:

```bash
pnpm exec vitest run --config vitest.invariants.config.ts tests/layout/table.test.ts
pnpm exec vitest run --config vitest.invariants.config.ts -t "name of test"
pnpm exec vitest run --config vitest.system.config.ts tests/system/cli-journey.test.ts
```

**Build before testing.** `pretest:*` runs `scripts/assert-built.mjs`, which fails if `dist/cli/main.js` is missing or any file in `src/` is newer than it. After editing `src/`, run `pnpm run build` again or the test scripts will refuse to run. (Calling `vitest` directly skips the guard, but system tests still exercise whatever is in `dist/`.)

Pre-PR check (matches CI): `pnpm run build && pnpm test && pnpm run lint && pnpm run format:check`.

## Property and mutation tests

`tests/property/` holds fast-check properties checked against oracles that don't reuse the code under test: `tests/helpers/terminal-oracles.ts` decodes ANSI output independently, and the width tables, the colour palette and the href confinement checks are stated in the tests. Each run uses a fresh seed. A failure prints the seed and a shrunk counterexample; reproduce it with `TEML_FC_SEED=<seed>`, and use `TEML_FC_RUNS=<n>` to search harder locally. Make generators produce dangerous shapes often, not by luck: a case that turns up once in 300 runs is effectively untested.

`pnpm run test:mutation` runs StrykerJS through `vitest.mutation.config.ts`. That config leaves out tests that execute `dist/`, widens the timing canaries and pins the fast-check seed. Narrow the scope with `--mutate "src/render/**/*.ts"`. Surviving mutants are listed in `reports/mutation/index.html`. A survivor is either a missing test or an equivalent mutant; decide which before writing a test for it.

## Snapshots

Snapshots use vitest `toMatchFileSnapshot` under `tests/**/snapshots/`. Fixtures (the conformance corpus) live in `fixtures/{teml,markdown,html,adversarial,protocol}/`. When a renderer or fixture change is intentional, regenerate with vitest's `-u` flag rather than hand-editing. `tests/system/snapshots/interactive-v1.ndjson` is the byte-level wire-protocol golden: change it only for a deliberate wire-compatibility decision (fixture 36, `--width 40 --no-color`, a single `{"type":"exit"}` command) and review the raw diff.

## Architecture

There is a single canonical TypeScript engine. The Rust (`crates/teml-host`), Go (`hosts/go`), and Python (`hosts/python`) packages are protocol adapters only. They spawn `teml run` and talk NDJSON over stdio, and must never reimplement parsing or layout. Each host finds the engine in this order: explicit option, `TEML_CLI`, repo/package path, `teml` on `PATH`. A host never downloads an engine.

The pipeline is `frontend → TDoc AST → normalize → layout (terminal cells) → renderer`:

- **Frontends**: `src/teml/` (remark plus directives for `.teml`), `src/markdown/`, and `src/html/` (parse5/linkedom; Readability extraction; element-mapping profiles in `src/html/profiles/`). All of them produce the `TDoc` defined in `src/core/ast.ts`.
- **`src/document/compiler.ts`** owns parse/normalize ordering and the difference between full documents and fragments grafted into an existing doc. `frontends.ts` is the synchronous frontend registry that sessions use. The CLI lazy-loads only the frontend it needs.
- **`src/core/`**: AST, normalization, diagnostics, limits, href resolution, validation, and `sanitize.ts`.
- **`src/layout/`**: text wrapping and width measurement (`string-width`), tables, dashboards and grids, interactive widgets, canvas, scroll and viewport math, and hit regions.
- **`src/render/`**: `ansi.ts`, `plain.ts`, `speech.ts`, and `screen.ts` (damage-diffed frames).
- **`src/cli/`**: commander commands `view`, `convert`, `render`, `inspect`, `read`, `run`, and `demo`.

The execution modes are separate on purpose:
- `view`, `convert`, and `render` are inert, one-shot operations. `view` never goes full-screen just because stdout is a TTY.
- `read` (`src/reader/`) is an inert full-screen viewer. Local navigation is confined to the document root, external links need confirmation, and widgets never dispatch actions.
- `run` is the headless NDJSON application protocol (`src/interactive/protocol.ts`, spec in `docs/interactive-protocol.md`). The host owns the terminal.
- `teml/interactive` (`src/interactive/host.ts`, `runInteractiveApp`) is the in-process Node equivalent of `run`.

Interactive state:
- `InteractiveSession` (`src/interactive/session.ts`) clones the incoming document and then mutates that private copy. Live widget values are stored in widget attributes, which layout already reads; there is no separate value store.
- All document changes go through `transitionDocument`. A full render resets defaults and scroll, a mutation preserves surviving editing state, and a safe append invalidates only its containing layout block (`layout-cache.ts`).
- `WidgetState` holds transient per-id editing state. `carryWidgetValues` carries values across document replacement.
- `bindings()` is a push-only map keyed by updatable widget ID. Each assignment emits one `update` command. Reading it returns the last value the host assigned, not engine state (user edits come from `ctx.values()`).

Terminal ownership: `src/terminal/client/driver.ts` is shared by Reader and the Node app helper and owns raw mode, input decoding, escape timers, mouse, signals, painting, and idempotent teardown. Session code only produces events and must not acquire terminal resources.

Public library exports are in `src/index.ts` (`teml`) and `src/interactive/host.ts` (`teml/interactive`).

## Invariants enforced by tests

- **Single ANSI emitter**: only `src/render/ansi.ts` may emit raw escape sequences. If you need a new control sequence, add it to that file's `TERMINAL_CONTROL` exports and import it from there. `tests/security/single-emitter.test.ts` enforces this.
- **Sanitization chokepoint**: every string that enters the AST must pass through `src/core/sanitize.ts`. A new frontend or parser has to route its text through it.
- **Frame completion rule**: every decoded command yields its semantic events and then exactly one frame. Only a frame, or an `error` with `frame:false`, completes a command. Hosts must surface unrecognized event types and keep reading until the frame. Keep `fixtures/engine/fake-engine.mjs`, the three hosts and `docs/interactive-protocol.md` in agreement.
- **Ambiguous-width terminals**: with `ambiguousWide`, `layoutBlock`/`layoutDocument` switch decorations to ASCII (`decorationSafe` in `src/layout/layout.ts`), because every box-drawing glyph is East-Asian "ambiguous" and layout repeats decoration glyphs assuming one cell each.
- Parser cost guards (nesting, delimiter runs, bracket depth, table pipes, HTML depth) are centralized in `src/core/limits.ts` (`guardedParse`). A new frontend must go through them.
- `no-control-regex` is disabled project-wide on purpose, because matching control bytes is part of this library's job.
- Changes to parsing, link resolution, theme loading, or Reader directory confinement are security-relevant (see the Security section of `docs/spec.md`). Flag them explicitly in PR descriptions.

## Polyglot hosts

These need stable Rust, Go 1.23, or Python 3.11, plus a current `pnpm run build`, because the hosts run tests against the built CLI. Besides the tests, CI runs `cargo fmt --check` and `cargo clippy -D warnings`; `gofmt` and `go vet`; and, for Python, `pip install -e "./hosts/python[dev]"` followed by pytest.

## Docs

`docs/spec.md` (markup and security), `docs/interactive-protocol.md` (wire format), `docs/host-porting-playbook.md`, `docs/architecture.md` (includes the native-engine and SEA decisions: TypeScript stays canonical), and `docs/maintenance.md` (open backlog). Release artifacts are GitHub `teml.tgz` tarballs, not a package registry.
