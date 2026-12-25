# Dockmaster

**English** ｜ [简体中文](../../README.md)
<!-- i18n-slot: append new-language links on the line above (e.g. ｜ [日本語](../ja/README.md)); convention: .dockmaster/conventions/docs-writing.md -->

**A local autonomous coding-agent orchestration system** — it compiles a one-sentence task into a full closed loop of "split into cards → isolated implementation → machine gates → independent review → merge", with multiple agents working in the same repository without stepping on each other. The CLI entry point is still `.dockmaster/scripts/orchestrator.mjs`; Dockmaster is the name of the system (the harbor master), not a command name.

> English mirror of the Chinese edition (Chinese is the source of truth). This mirror covers the README and the Unreleased section of the CHANGELOG; deeper docs (design, runbooks) are Chinese-only and linked as "(Chinese)".

## What problem does it solve

- **"The agent says it's done" ≠ "it's actually done right"**: every task card is double-verified by machine gates plus an independent LLM review; when self-reports disagree with measured results, the measurement wins.
- **Parallel tasks step on each other**: worktree isolation + partition-based mutual exclusion by touched paths + merge trains that batch integration — multiple agents in one repo without collisions.
- **Every new session starts from amnesia**: an event ledger + a harbor status board + curated memory give a new session the full picture in 30 seconds — what the project is doing now and why the last decision was made.

In one sentence: all the machinery needed for "multiple AI agents doing reliable work in one repository", packaged as an engine directory you can copy into any project.

## How it works

```
task card ──► scheduler ──► worker (isolated in a worktree) ──► static gates ──► independent LLM review
              ▲                                         │ fail (bounded rework)   │ pass
              │                                         └─────────────────────────►│
              └─ memory plane (status board / curated memory / search) ◄─ event ledger   awaiting-human
                                                                                        │ human / tiered decision
                                                                                        ▼
                                                                                  merge --no-ff
```

- **Zero third-party dependencies**: pure Node standard library, Node ≥ 22.
- **Embeds into host projects**: the engine lives in a `.dockmaster/` directory that moves with the host repository; the host only provides `workflow.json` and `project/`.
- **Self-hosting mother repo**: this repository is both the engine source and the first host project — Dockmaster develops itself with itself.
- **Runtime state is never committed**: `.dockmaster/state/` and `.dockmaster/worktrees/` are runtime directories, never committed.

## Quick start & usage (as a host project)

Copy the directory + one command to onboard (a host that already has its own `.agents/` is fine — the engine lives in its own `.dockmaster/` namespace and only projects skills into the host's `.agents/`):

```bash
# at the target project root
cp -r <Dockmaster mother repo>/.dockmaster .
node .dockmaster/scripts/init.mjs new        # four-step loop: reset project plane to skeleton / clear runtime / rebuild config / register + project skills
node .dockmaster/scripts/init.mjs doctor     # follow doctor's hints to fill in testCmd, protectedPorts and other host data
node .dockmaster/scripts/run-tests.mjs       # engine self-tests should be green
```

> Why `new` instead of plain `init`: the directory copy brings the mother repo's `workflow.json` (project name / branch red lines / testCmd), `project/` and `state/` runtime residue, and `init` **keeps existing config as-is** — the mother repo's red lines would silently leak into the new project. `new` resets the project plane to the neutral skeleton (`templates/project-skeleton/`), clears runtime residue and rebuilds the config from the detection chain; interactive mode lists everything it will replace first.
> To upgrade the engine plane of an existing host, don't `cp -r`: `node .dockmaster/scripts/init.mjs upgrade --from <mother repo path>` only overwrites `engine.*`, never the project plane.

## Branch model

- `develop`: the active development/integration branch. Feature branches start from it and merge back into it; day-to-day changes and gates live here. Host repositories that only have `main`/`master` can onboard directly — the engine creates `develop` automatically when it is missing (the production branch name is set by `productionBranch` in `workflow.json`, default `main`).
- `main`: the release branch. It only accepts human-authorized release merges from `develop` plus version tags; no direct feature changes.
- Both are in the `baseBranches` protection list of `workflow.json`; the `guard-base` hook blocks direct edits to code files.

## Developing this repo (engine mother repo)

```bash
npm test                 # node .dockmaster/scripts/run-tests.mjs (400+ cases)
npm run gate             # engine self-tests + doctor + host drift + portability + skill + metrics
npm run doctor           # init doctor (requires a git repo)
npm run lint:portability # project-literal ratchet for engine code
npm run doctor:skills    # SKILL.md frontmatter/budget validation
npm run sync:hosts       # sync host registration from .dockmaster/hosts/*.json
npm run refresh-lock     # re-sign .dockmaster/engine.lock.json after changing engine files
npm run drill            # run the orchestration closed-loop drill on a mock backend
npm run coverage         # engine self-tests + native Node coverage report
```

**After changing the engine plane (`manifest.engine.*`) you must run `npm run refresh-lock`**; otherwise `doctor` reports lock drift as an error.

## Directory map

The authoritative map lives in [`.dockmaster/docs/repo-layout.md`](.dockmaster/docs/repo-layout.md) (Chinese). One-line rule:

> The repo root holds contracts only; top-level engine directories are read-only; writes happen in `project/` and `state/`; `state/` never enters git.

- `.dockmaster/engine-manifest.json`: the single engine / project boundary declaration;
- `.dockmaster/workflow.json`: this repo's host descriptor (project name, commands, red lines, layout);
- `.dockmaster/project/`: Dockmaster's own gates, goals, profiles, rules, eval sets;
- `.dockmaster/state/`, `.dockmaster/worktrees/`: runtime, gitignored.

## Versioning & releases

- Current version: **1.0.0**. Source of truth: the `version` in `.dockmaster/engine-manifest.json`; `package.json` and `.dockmaster/engine.lock.json` must match it (enforced by tests).
- Host upgrade: `node .dockmaster/scripts/init.mjs upgrade --from <this repo path> [--dry-run]` only overwrites `manifest.engine.*`, never the project plane.
- For the detailed process see [`.dockmaster/docs/releasing.md`](.dockmaster/docs/releasing.md) and [`.dockmaster/workflows/release.md`](.dockmaster/workflows/release.md) (Chinese).

## Documentation index

| Reader | Docs |
|---|---|
| First contact | This README |
| Using the orchestrator | `.dockmaster/workflows/orchestrator.md`, `reference/orch-commands.md` (Chinese) |
| Implementation / review continuity | `.dockmaster/docs/design-orchestrator.md` (Chinese) |
| Porting / upgrading the engine | `.dockmaster/docs/portability.md`, `.dockmaster/docs/repo-layout.md` (Chinese) |
| Changing the engine itself | `AGENTS.md`, `REVIEW.md`, `.dockmaster/workflows/release.md` (Chinese) |
| Contributing & security | `CONTRIBUTING.md`, `SECURITY.md` |

## License

MIT. See the root [`LICENSE`](../../LICENSE) (Copyright © 2026 Dockmaster project contributors).
