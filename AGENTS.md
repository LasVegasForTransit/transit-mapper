# Working in this repository

What this project is and how it is laid out lives in [`docs/`](docs/README.md).
The reasoning behind the domain model is in
[Design principles](docs/product/explanation/design-principles.md).

## Setup and production

`pnpm bootstrap` and `pnpm preflight` use the shared LVBT CLI. Local setup reads
`.lvbt/tooling.json`, preserves existing development overrides, and needs no
Cloudflare or GitHub administration. Keep product checks in Turbo `validate`.

`apps/worker/platform.json` declares production and preview resources. A maintainer
runs `pnpm preflight --production` to observe readiness and interactive
`pnpm bootstrap --production` to repair it. Never set production secrets from an
agent session. Preserve data, Worker binding names, and Durable Object storage.
D1 IDs change only through a reviewed configuration pull request.

## The bar

```bash
pnpm check
```

The command runs formatting, lint, typecheck, tests, and the repository's
own invariants, including required local browser acceptance. The shared
[developer workflow](https://github.com/LasVegasForTransit/repository-tooling/blob/main/docs/reference/developer-workflow.md)
defines common setup, audit and release commands; product checks remain in Turbo
`validate`.

```bash
pnpm check:fix
```

That repairs everything a machine can. A failing check names
the command that resolves it.

If new logic can only be checked by clicking through the app, move it down
into `packages/core` where the test suite can reach it.

Why it is shaped this way, and what the four enforcement layers are:
[the enforcement model](docs/development/explanation/enforcement-model.md).

## Invariants

Most of these are enforced. Where the right-hand column says a command, you
do not need to carry the rule — break it and the command tells you. Where it
says **nothing**, the rule holds only because you follow it.

| Invariant                                                                                                         | Why it exists                                                                                                            | Enforced by                              |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------- |
| `packages/core` uses no browser-only globals                                                                      | core is typechecked against the browser _and_ workerd; a browser global compiles and then throws in production           | `lint`                                   |
| A migration that exists is never edited, renamed, or deleted                                                      | Wrangler records applied migrations by name and never re-runs one it has seen, so an edit silently diverges environments | `check:migrations`                       |
| Every package declares `lint`, `check-types`, `test`                                                              | a package missing one is skipped by Turborepo without an error, and CI stays green while it goes unchecked               | `lvbt check contract`                    |
| Product dependency versions come from the catalog; `@lasvegasfortransit/*` resolves from the recorded vendor tree | two packages on different versions of one library is invisible until it breaks                                           | `lvbt check contract`, `standards:check` |
| Recognizable test material lives under the owning module's root `tests/` tree                                     | Production trees stay navigable, and runner globs cannot silently omit a colocated test                                  | `lvbt check contract`                    |
| Test-only support lives under the owning module's root `tests/support/` tree, named `<name>.<ext>`                | a helper named like a suite reads as one, and a suite hidden in `support/` is never run                                  | `lvbt check filenames`                   |
| Relative links and anchors in Markdown resolve                                                                    | three had been broken since the monorepo split, and nothing noticed                                                      | `markdownlint-cli2`                      |
| A tool is configured in `<tool>.config.<ext>`, TypeScript unless it cannot                                        | accepting each tool's default filename leaves a root nobody can predict, and two files had already drifted               | `check:config`                           |
| `worker-configuration.d.ts` matches `wrangler.toml`                                                               | it is generated and committed, so it can describe a deployment that no longer exists                                     | `check:types`                            |
| Commit subjects are conventional, ≤72 chars                                                                       | see [commit messages](docs/development/reference/commit-messages.md)                                                     | `commit-msg` hook                        |
| A `Co-Authored-By` footer is well-formed and in the footer block                                                  | a misplaced or address-less one looks like attribution and parses as nothing, so the credit is silently lost             | `commit-msg` hook                        |
| An agent-assisted commit carries a `Co-Authored-By` footer                                                        | a diff cannot say who wrote it; `prepare-commit-msg` adds it and `commit-msg` refuses the commit without it              | both commit hooks                        |
| No secret reaches a commit                                                                                        | see [secrets](docs/security/reference/secrets.md)                                                                        | pre-commit, CI, push protection          |
| Stored values are injected with `HTMLRewriter`, never string concatenation                                        | `system.name` is unauthenticated text with no sanitization at write time                                                 | **nothing** — see below                  |
| `/api` paths name a resource; the verb is the HTTP method                                                         | `DELETE /api/session`, not `POST /api/auth/signout`                                                                      | **nothing**                              |
| Parameter and prop types are named interfaces, even single-use ones                                               | `interface ShareDialogProps { onClose: () => void }`, not an inline object type                                          | **nothing**                              |
| New module and asset filenames use kebab-case unless tooling requires otherwise                                   | One predictable convention keeps imports and generated artifacts easy to find                                            | **nothing**                              |
| Selection-dependent controls go in the right-hand inspector                                                       | one dynamic surface, not several                                                                                         | **nothing**                              |
| The app shell renders before any load, fetch, or check resolves                                                   | see [waiting is something the app does](docs/product/explanation/design-principles.md)                                   | **nothing**                              |
| A map surface never shows an empty backdrop where a basemap belongs                                               | a blank map reads as a broken product, and the bootstrap grid is a loading state rather than a destination               | **nothing** — see below                  |

The basemap row is unenforced because no check can see it. The basemap is
`https://tiles.openfreemap.org/styles/positron`, which needs no key, so a
blank map is never a missing credential — it is the local bootstrap style
still on screen after the remote style should have replaced it.
`initialBaseStyleTiming` in `apps/web/src/map/basemapLoading.ts` already
encodes the rule: an empty document requests the basemap _before_ content,
precisely so a new user never sits looking at the grid. Treat a blank map as
a defect and find which stage stalled — style fetch, sprite, TileJSON, vector
tile, or paint. One stage worth ruling out first: MapLibre composites only on
an animation frame, so a map in a hidden or throttled tab paints nothing while
every network request still succeeds.

The `HTMLRewriter` row is unenforced by choice. The two places the Worker builds markup by
interpolation are both
correct, and telling a safe interpolation from an unsafe one needs value
provenance a linter does not have — so a rule there would report only false
positives, which teaches people to disable rules.

## Document the change as part of the change

Write for a maintainer who does not have the context that produced the
change. Contributors range from first-timers to transit advocates who write
some TypeScript.

**Architecture first.** When a change adds a subsystem, introduces a table,
adds a request path through the Worker, or changes how existing pieces
communicate, write down how it works and why, and record where it lives in
[Project structure](docs/development/reference/project-structure.md). Do this for the
pieces with no visible UI too — schema, sessions, routing, background jobs,
and the boundaries between `packages/core`, `apps/web`, and `apps/worker`.
Do not leave a subsystem whose design can only be recovered by reading every
file that touches it.

Then, in the same change:

- Update any `docs/` guide whose described behaviour the change alters.
- Comment _why_ the code is the way it is — the constraint, trade-off, or
  failure it avoids. The code already says what it does.
  `apps/worker/src/index.ts` shows the expected density.
- Explain every schema column, cookie attribute, cron trigger, environment
  variable, and security-relevant choice where it is defined.

## Add a test

Tests run on Vitest and on a `check()`-based suite that predates it.
`pnpm test` runs both.

- `apps/worker/tests/verify.test.ts` is a sequential script: one store is
  built at module scope and mutated in order, so each section depends on
  what the sections above it left behind. Add to it in that style, beside
  related cases. Do not split it up piecemeal.
- `apps/web/tests/verify.test.ts` no longer exists — its cases were split
  into independent Vitest files under `apps/web/tests/`, mirroring the area
  of `src/` (or, for logic in `@transitmapper/core`, the area of
  `packages/core/src/`) each case covers. Add new web-side cases as
  ordinary `describe`/`it` blocks in the relevant file, or a new file if
  none exists yet — never as an appended sequential check.
- New isolated Vitest files go under `<module>/tests/`, mirroring the area in
  `src/` they cover. `apps/worker/tests/shares.test.ts` runs in real workerd
  against a real D1 with the production migrations applied.
- Every file under `tests/` uses `.test.ts` or `.test.tsx`, including
  sequential verifiers and support modules. End-to-end files under
  `<module>/tests/e2e/` use `.spec.ts` or `.spec.tsx`.

Name a case as a sentence stating the rule it enforces — "deleting a way
removes its service" — because that name is what a failure reports.

## Add a migration

Write a new `.sql` file in `apps/worker/src/migrations/`; Wrangler applies
them in filename order. Never touch one that already exists.

Before giving a column new meaning, check what it already encodes. A null
`expires_at` on `systems` means "never expires" — a defined value, not
unset — reserved so account-owned shares can be permanent without a
migration.

For anonymous data during a schema change, follow `0002` and delete it
rather than writing a complicated backfill.

Deploying, rolling back, and restoring the database:
[operations](docs/operations/how-to/operations.md).

## Keep `packages/core` runnable in both runtimes

Core is typechecked standalone against the browser and the Workers runtime.
Its tsconfig includes the `DOM` lib only to pick up ambient `fetch`,
`crypto`, and `structuredClone`, which both runtimes provide. That
inclusion also admits the browser-only globals, and the lint rule rejects
those.

## Agent configuration

`.claude/` holds Claude-specific mechanism only: a hook that formats after an
edit, denied reads on secret-bearing paths, and the generated adapter for the
shared contribution plugin. Durable rules also live in repository checks or
this portable file; the harness layer only stops unsafe actions earlier.
See [`.claude/README.md`](.claude/README.md).

## Create GitHub issues and pull requests

Use the mandatory `github-contribution` skill from the pinned
`lvbt-contributions` plugin whenever a user authorizes creating an issue or
pull request. It carries the organization checklist, readable templates, and
the only approved creation helper:

```bash
node node_modules/@lasvegasfortransit/cli/plugins/lvbt-contributions/scripts/github-create.mjs issue \
  --type bug|feature --title <title> --body-file <file>
node node_modules/@lasvegasfortransit/cli/plugins/lvbt-contributions/scripts/github-create.mjs pr \
  --title <title> --body-file <file> --base main
```

Preview with `--dry-run --json`, remove every bracketed prompt, and inspect the
complete visible Markdown before creating anything. Do not call
`gh issue create`, `gh pr create`, equivalent `gh api` routes, or connector
creation tools directly. The helper creates through authenticated `gh`,
re-fetches what GitHub stored, and returns the verified URL.

Humans use the native organization issue forms and pull request template.
Agents use the same visible structure; there are no hidden markers or
GitHub-side prose checks. The plugin ships inside the vendored `@lasvegasfortransit/cli`.
`pnpm standards:check` verifies the recorded release, source commit, content
hash, and every file before any repository check runs.

## Shared resource policy

Follow the shared [resource policy](.lvbt/agent-resource-policy.md) before running work.

This shared policy supplements the project-specific instructions in this file.
