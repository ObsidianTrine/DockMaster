# Changelog

**English** ｜ [简体中文](../../CHANGELOG.md)
<!-- i18n-slot: append new-language links on the line above (e.g. ｜ [日本語](../ja/CHANGELOG.md)); convention: .dockmaster/conventions/docs-writing.md -->

This file records the project's version history. The format follows [Keep a Changelog](https://keepachangelog.com/en-US/1.1.0/). Chinese is the source of truth — this mirror tracks the released sections; the Chinese edition may briefly carry newer entries in its Unreleased section (new entries land in both languages in the same delivery).

## [1.0.0] - 2026-12-25

First public release: an autonomous coding-agent orchestration engine — task cards in, merges out, a multi-agent closed loop with a built-in memory plane, security fences, and a documentation style system. Zero third-party dependencies.

### Added

- **Autonomous orchestration loop**: a submitted task card automatically runs "isolated implementation in a worktree → machine gates → independent LLM review → human/tiered decision → merge"; debug and review-rework sub-loops are bounded with hard budget cutoffs (turns / tokens / wall time).
- **Multi-agent parallelism**: worktree isolation + partition-based mutual exclusion by touched paths + merge trains that batch integration (one gate run per batch) + a merge queue with conflict isolation; when a batch verification fails, it falls back to per-task triage to find the culprit.
- **Branch lanes**: task cards declare a type (feature / hotfix / chore / spike) that decides the branch prefix and merge order; hotfix goes trunk-first with an automatic merge-back reminder after release.
- **Integration branch auto-provisioned**: the active development/integration branch is always `develop`, while the production branch can be `main` or `master` (set by `productionBranch`); host repositories that only have main/master onboard directly — `develop` is created automatically when missing.
- **Memory system**: `memory status` renders a status board (in-flight / awaiting-human / blocked) at a glance; `project/memory/` curates project decisions and decision preferences (synced with the repo, injected into every agent prompt); nightly jobs distill human gate decisions into memory candidates; `memory search` finds past decisions and their reasons across tasks.
- **Research & specs**: research produces cited investigation reports (three credibility defenses: dated citations, two-source cross-checks, verbatim re-verification) → a spec trilogy (requirements / design / tasks with EARS acceptance) → human review before card extraction.
- **Docs style system**: five style templates (README / CHANGELOG / outline design / detailed design / research report) + a `docs-lint` structural checker + an external-facing writing convention.
- **One-command host onboarding**: copy the `.dockmaster/` directory, then `node .dockmaster/scripts/init.mjs new` runs a four-step loop (project-plane reset / clear runtime / rebuild config / register + project skills), with a neutral project skeleton.
- **Security fences**: autonomous sessions run on a git subcommand whitelist with indirect-execution and injection forms blocked; workers hold no release credentials — push / tag / release merges always require a human; changes to instruction files and the guards themselves require human approval; the engine lock is tamper-evident (drift turns the gate red); approval credentials and outbound channels are never passed down to workers.
- **Engine self-tests & tooling**: a node:test suite (400+ cases) plus `npm run gate / doctor / drill / coverage` tooling; the abandon-ship drill (drill) verifies the closed loop on a mock backend at zero cost.
- **Cross-platform**: Windows / macOS / Linux (process-tree cleanup, path handling, and CLI probing all account for platform differences).

> The version authority is the `version` field in `.dockmaster/engine-manifest.json`.
