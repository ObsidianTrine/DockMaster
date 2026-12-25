# Changelog

**English** ｜ [简体中文](../../CHANGELOG.md)
<!-- i18n-slot: append new-language links on the line above (e.g. ｜ [日本語](../ja/CHANGELOG.md)); convention: .dockmaster/conventions/docs-writing.md -->

This file records the project's version history. The format follows [Keep a Changelog](https://keepachangelog.com/en-US/1.1.0/). Chinese is the source of truth — this mirror tracks the released sections; the Chinese edition may briefly carry newer entries in its Unreleased section (new entries land in both languages in the same delivery).

## [1.0.0] - 2026-12-25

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
- **Hosts that only have a `main`/`master` branch get the integration branch `develop` created automatically** (engine invariant: the active development/integration branch is always named `develop`; the production branch name is free — `main` or `master` — governed by `productionBranch`). `init`/`new` now default the generated config's base from "the current branch" to `develop` (previously a main-only new project landed feature branches straight on the release line); when `develop` is missing, `feature-branch` creates it from the production branch (`productionBranch` → `main` → `master` → current checkout) and switches the primary checkout over; in an empty repository the unborn HEAD is pointed at `develop`. Explicitly configured `baseBranch` values are respected as-is and never auto-created; `doctor` warns about a missing base branch and prints the fix command.
- **The portability ratchet is now two-directional**: stock dropping below the baseline is also red (previously it only hinted and let it pass — with the baseline above reality, new violations up to the old baseline slipped through silently and the ratchet quietly loosened). After fixing stock you must lower the baseline with `--update-baseline` for the gate to go green; `doctor` reports "over baseline / under baseline" in two columns.

### Fixed

- Policy-engine security hardening: a `git rebase` argument whitelist (interactive/`--exec`/two-branch forms are rejected), xargs-mediated git invocation rejection, and rejection of `--exec-path` pointing to an external git directory.
- A batch of Windows compatibility fixes: worktree misdetected as "no worktree" under 8.3 short paths, and CLI availability probes now honor the `shell` option (`.cmd` wrappers on PATH resolve correctly).
- Concurrency-overwrite protection for batch-integration verification: the verification site is serialized by a dedicated lock, the site is re-checked before replay, and replayed trees are compared one-by-one against the verified trees.
- Grandchild processes in the worker process tree are no longer orphaned (Unix: when the group leader exits first, the whole process group also gets a grace period and then SIGKILL; previously escalation happened only while the leader was alive, leaving SIGTERM-ignoring grandchildren running).
- Task-lock heartbeats no longer stall during dependency installs, and hung installs time out (installation is asynchronous with a 30-minute cap; the synchronous version froze the heartbeat, and past 60 seconds another process would judge the lock stale and take over, producing two workers writing the same worktree).
- Writing large prompts to a CLI no longer crashes the whole run process (a broken stdin pipe is only logged; the outcome still comes from the CLI's exit code and output, and retry logic proceeds as usual).
- Engine-inherited dead hooks in host configs are reclaimed (old commands pointing at `.dockmaster/hooks/` that are not in the current descriptor are removed during sync; to clear "dangling engine-shaped hooks" use the new `host-sync --prune`, run once after upgrading an existing repo).
- `; git tag …` inside commit messages is no longer falsely blocked (commands are split by quote state; separators inside quotes are data).

### Security

- **Scripts written and run within the same worker session can no longer bypass release red lines** (previously a script only had to be `git add`ed to the index to be executable, letting uncommitted scripts smuggle in push/tag; scripts must now be committed and match HEAD's blob exactly; directory script slots, code passed via stdin, and unnamed `node --test` invocations are likewise rejected; shell-executed scripts (`bash x.sh` / `source x.sh`) go through the same baseline, and the rule now applies to zcode / dsh workers too).
- **Autonomous sessions' git subcommands switch to a whitelist** (allowed: `add / commit / diff / status / log / show / rebase` plus read-only queries; previously only push / tag were blocked by name, so `git send-pack` could move the release branch away and `git difftool --extcmd` was arbitrary command execution; custom subcommands like `git lfs` require a human when needed).
- **Autonomous sessions block a batch of indirect execution and write-out forms** (quotes, ANSI-C quoting and backslash variants like `node -"e"`, `node $'-e'`; wrapper headers such as `sudo / nohup / timeout / find -exec` and PowerShell `iex`; variable expansion in command and git-argument positions; command substitution assembling flags like `-e$EMPTY`; bare shells taking code from stdin like `curl … | sh`, `sh < x.sh`, `source <(…)`; `git -c`; dangerous assignment prefixes like `GIT_EDITOR` / `NODE_OPTIONS` and PowerShell's `Set-Item env:`; output redirection outside the session checkout; npx's `--call / --package`, npm's `--prefix / --node-options`, and more).
- **Workers can no longer call the engine control plane directly** (`orchestrator.mjs`, merge-class subcommands of `feature-branch.mjs`, onboarding subcommands of `init.mjs`, and `host-sync --install-machine` are refused in autonomous sessions, including path and subcommand variants — approval and merging belong to the orchestrator closed loop and humans only).
- **Instruction files and the guards themselves no longer auto-merge** (`AGENTS.md` / `CLAUDE.md`, `.dockmaster/` workflows, conventions, project/memory, tests, hosts, project/gate, and engine lock files now require human approval; `corePaths` directory entries match by prefix).
- **The gate fast path checks the event ledger** (`finish --skip-test` skips verification only when the event ledger holds the matching gate record; previously, reporting a sha was enough to skip verification).
- **autoApprove is off by default** ("approving merges on timeout on behalf of a human" now requires explicit opt-in; it used to default on, so a host config generated by `init new` without the key got it silently).
- **Review verdicts can no longer be dragged down by buried summary lines** (when multiple `REVIEW_SUMMARY` lines coexist, each item takes the maximum; the first match used to win, so a diff could bury one `blockers=0` line and swallow the blockers).
- **Worker subprocesses no longer inherit the orchestrator's approval credentials or outbound channels** (Feishu approval tokens, webhooks, admin tokens, and scheduler-lock exemption flags are stripped; research and arbitration sessions are explicitly read-only on every backend).
- **The engine lock can no longer be whitewashed by `init`** (`init` / `new` only fill what's missing and never re-sign; re-signing belongs to `refresh-lock` alone; `upgrade` uses the engine source's lock as the baseline and refuses before writing any file if the source lock was modified or missing).
- **The push review gate handles `git -c` conservatively** (a push carrying temporary config is no longer passed through as "pushing the current branch only").
- **Policy hooks no longer fail open when the decision engine errors** (malformed input used to crash the hook into a non-zero exit, which hosts read as "allow"; it is now treated as "block").

> Note: `[1.0.0]` corresponds to engine-manifest `version=1.0.0`; the release actions (merging into `main`, tagging) always require human authorization. New notable changes start a fresh "未发布" (Unreleased) section in the Chinese edition from here on.
