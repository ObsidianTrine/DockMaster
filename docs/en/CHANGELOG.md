# Changelog

**English** ｜ [简体中文](../../CHANGELOG.md)
<!-- i18n-slot: append new-language links on the line above (e.g. ｜ [日本語](../ja/CHANGELOG.md)); convention: .dockmaster/conventions/docs-writing.md -->

This file records the project's version history. The format follows [Keep a Changelog](https://keepachangelog.com/en-US/1.1.0/). Chinese is the source of truth — this mirror tracks the released sections; the Chinese edition may briefly carry newer entries in its Unreleased section (new entries land in both languages in the same delivery).

## [1.0.0] - 2026-12-17

First public release: an autonomous coding-agent orchestration engine — task cards in, merges out, a multi-agent closed loop with a built-in memory plane and a documentation style system. Zero third-party dependencies.

### Added

- **Autonomous orchestration loop**: a submitted task card automatically runs "isolated implementation in a worktree → static gates → independent LLM review → human/tiered decision → merge"; debug and review-rework sub-loops are bounded with hard budget cutoffs (turns/tokens/wall time).
- **Multi-agent parallelism**: worktree isolation + partition-based mutual exclusion by touched paths + merge trains that batch integration (one gate run per batch) + a merge queue with conflict isolation.
- **Branch lanes**: task cards declare a lane (feature/hotfix/chore/spike) that decides branch prefix and merge order; hotfix goes trunk-first with automatic backport.
- **Memory system**: `memory status` renders a harbor status board (in-flight / awaiting-human / blocked / pending / recent merges) so a new session picks up the full picture in 30 seconds; `project/memory/` curates project decisions and decision preferences as tracked files synced with the repo and injected into every agent prompt; nightly jobs distill human gate decisions into memory candidates; `memory search` answers "why was X rejected last time" across tasks (commits 431ead5, e73ae1c, 444a120, f0ce92c).
- **Research & specs**: research produces cited investigation reports (three credibility defenses: dated citations, two-source cross-checks, verbatim re-verification) → spec trilogy (requirements/design/tasks with EARS acceptance) → human review before card extraction.
- **Docs style system**: five style templates (README / CHANGELOG / outline design / detailed design / research report, each section carrying content obligations and trim declarations) + a `docs-lint` structural checker + the external-facing writing convention (user-perspective five principles, translate entries from commits, counter-example table, self-check list) (commits 4076fc3, 0a9729c).
- **One-command host onboarding**: copy `.dockmaster/` then `init.mjs new` runs a four-step loop (project-plane reset / clear runtime / rebuild config / register + project skills), with a neutral project skeleton template (commit fc1a92b).
- **Engine self-tests & tooling**: a zero-dependency node:test suite plus `npm run gate/doctor/drill/coverage` tooling; the abandon-ship drill (drill) runs the closed loop on a mock backend at zero cost.

### Changed

- **Engine moved into its own `.dockmaster/` namespace (layout v4)**: hosts with an existing `.agents/` directory are unaffected — the engine has zero sovereignty over the host's `.agents/` (only skill projection); machine-level hook install location moved to `~/.dockmaster/hooks/` (commit fc1a92b).
- **`agent-init.mjs` renamed to `init.mjs`**: host onboarding is a high-frequency entry, so the short name wins; subcommands unchanged (`init / migrate / profile / doctor / refresh-lock / upgrade`).
- **Branch model**: `develop` is the active development/integration branch; `main` is tightened to a release branch (human-authorized release merges only); both are hook-protected.
- **Release process**: `develop` carries the version and CHANGELOG → human-authorized merge into `main` → gates re-run on `main` → push/tag always require human authorization.
- **Concurrency-integration optimization**: three-stage `finish` (verification no longer queues; only the hook step holds the lock), pre-gate pre-integration, bounded merge-conflict self-healing rework, precise partition judgment (commit 9b1f345).
- **License changed to MIT**, making the public-repository release form official; the Node baseline was raised to ≥ 22.

### Fixed

- Policy-engine security hardening: a `git rebase` argument whitelist (interactive/`--exec`/two-branch forms are rejected), xargs-mediated git invocation rejection, and rejection of `--exec-path` pointing to an external git directory.
- A batch of Windows compatibility fixes: worktree misdetected as "no worktree" under 8.3 short paths, and CLI availability probes now honor the `shell` option (`.cmd` wrappers on PATH resolve correctly).
- Concurrency-overwrite protection for batch-integration verification: the verification site is serialized by a dedicated lock, the site is re-checked before replay, and replayed trees are compared one-by-one against the verified trees.

> Note: `[1.0.0]` corresponds to engine-manifest `version=1.0.0`; the release actions (merging into `main`, tagging) always require human authorization. New notable changes start a fresh "未发布" (Unreleased) section in the Chinese edition from here on.
