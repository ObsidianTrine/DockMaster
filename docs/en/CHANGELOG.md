# Changelog

**English** ｜ [简体中文](../../CHANGELOG.md)
<!-- i18n-slot: append new-language links on the line above (e.g. ｜ [日本語](../ja/CHANGELOG.md)); convention: .dockmaster/conventions/docs-writing.md -->

This file records the project's version history. The format follows [Keep a Changelog](https://keepachangelog.com/en-US/1.1.0/). Chinese is the source of truth — this mirror currently covers the new entries below; earlier backlog entries in the Unreleased section are listed in the Chinese edition (translation in progress, no new debt accrues: new entries land in both languages in the same delivery).

## Unreleased

### Added

- **Memory system (T-8, four stages)**: a three-plane memory suite for the orchestrator — `memory status` renders a harbor status board (in-flight / awaiting-human / blocked / pending / recent merges) so a new session picks up the full picture in 30 seconds; `project/memory/` curates project decisions and批示 preferences as tracked files synced with the repo and injected into every agent prompt; nightly jobs distill human gate decisions into memory candidates; `memory search` answers "why was X rejected last time" across tasks (commits 431ead5, e73ae1c, 444a120, f0ce92c).
- **Memory-system field-test fixes**: the status board now refreshes immediately after a card is submitted (it used to lag until the next transition), and Chinese批示 text no longer breaks the candidate slug validation (commit eec1d4d).
- **Docs style V2**: five style templates (README / CHANGELOG / outline design / detailed design / research report, each section carrying content obligations and trim declarations), a zero-dependency `docs-lint` structural checker, and automatic style-reference injection into the research/spec prompts; the external-facing writing convention was adopted from ModelDock (commit 4076fc3, 0a9729c).

### Changed

- (Translation in progress — see the Chinese edition for the full list, which covers layout v4, the concurrency-integration rework, the branch-model lanes and the MIT relicense.)

### Fixed

- (Translation in progress — see the Chinese edition.)
