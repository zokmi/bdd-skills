# BDD Skills

[English](README.md) · [繁體中文](README.zh-TW.md)

A Claude Code and Codex plugin for writing Traditional Chinese Gherkin scenarios, planning and running local acceptance tests, and reviewing or archiving their evidence.

## Install

**Claude Code 2.1.275+** · Run in an interactive session.

```text
/plugin install bdd-skills --marketplace zokmi/bdd-skills
```

**Codex** · Run in a terminal.

```sh
codex plugin marketplace add zokmi/bdd-skills
codex plugin add bdd-skills@zokmi-bdd-skills
```

Preview the [read-only run queries](skills/bdd-local-test/references/run-query.md) with `bdd run status` or `bdd run next`. These commands inspect a local batch without claiming work.
For coordinated batches, use [local reservations and recovery](skills/bdd-local-test/references/run-coordination.md).
Use [run timing, role summaries and Markdown reporting](skills/bdd-local-test/references/run-insights.md) to trace the first action and the longest wait.

## Prerequisites

- Install the CLI from the trusted plugin root with `npm install -g . --ignore-scripts` (Node.js 20+ and Git). Check `bdd --version` against the plugin version after each upgrade.
- Use only `bdd` for BDD commands, e.g. `bdd modules --lint`. Verify the installed path with `Get-Command bdd` or `command -v bdd`. If unavailable or mismatched, stop and repair the installation. The Windows performance pilot requires PowerShell 7.
- On Windows, the Node.js CLI also allocates worktree IPs, prepares isolated Playwright CLI sessions, and stops verified worktree processes. It compiles a small helper with the Windows .NET Framework C# compiler for native file locks and process inspection.
- Use `bdd mask-evidence` to register and check screenshot masks, `bdd archive` to create ZIPs, and `bdd extract` to restore them. The ZIP runtime ships with the plugin. Applying rectangle masks to existing images uses Windows System.Drawing.
- Use `bdd archive-index` to list, import, or mark archives, `bdd recompress` to convert archived screenshots, and `bdd prune` to preview evidence cleanup. Pass `--apply` to carry out a verified cleanup plan.
- Local UI tests use Microsoft’s Playwright CLI with Node.js 20 or newer and Chrome. Install the CLI with `npm install -g @playwright/cli@0.1.25` and check it with `playwright-cli --help`. Live BDD runs also require subagent support. [Playwright CLI installation](https://github.com/microsoft/playwright-cli#installation)
- Import the built-in routing and API tools as ES modules on Node.js 18.2+. For existing scripts that use `require()`, see the [test kit migration notes](skills/bdd-local-test/references/test-kit.md). Install `mssql` in the project under test when using the bundled SQL Server tool. Lossless WebP archive conversion requires Python with Pillow 13.0.0+ and WebP support.

## v6 local runs

Use [`bdd run plan` and `bdd run finish`](skills/bdd-local-test/references/run-closeout.md) to check selection and prepare the round for independent review. Preview checks evidence and resource release. Apply saves a new draft without overwriting an earlier report.

Use [bdd run prepare and bdd run execute](skills/bdd-local-test/references/workflow-cli.md) for an end-to-end workflow, or run [bdd env prepare](skills/bdd-environment-prepare/references/start-service.md), [bdd fixture batch](skills/bdd-local-test/references/fixture-cli-batch.md), [bdd api batch](skills/bdd-local-test/references/api-cli-batch.md) and [bdd ui batch](skills/bdd-local-test/references/ui-cli-batch.md) separately. Preview the JSON plan before applying it. Authorized POST batches require an exclusive claim and verify each write before continuing. Dynamic UI batches recheck the signed-in identity and allow only approved reads. Fixture creation requires separate authorization.

Use the installed `bdd` command. See `bdd run --help` for the available actions.

- [Schedule](skills/bdd-local-test/references/run-schedule.md) with `bdd run schedule --dir DIR --run-id R1 --slots 3 --preview`. A coordinator can replace `--preview` with `--apply TOKEN` to claim the selected groups. Each worker still verifies its assignment and runs start.
- [Batch](skills/bdd-local-test/references/run-batch.md) read-only queries against one snapshot with `bdd run batch --dir DIR --run-id R1 --file queries.json`.
- [Explain](skills/bdd-local-test/references/run-explain.md) elapsed intervals, handoff delays and missing measurements with `bdd run explain --dir DIR --run-id R1`.

## Features

- Document business rules (`@業務邏輯`) and user interactions (`@UI流程`) in Traditional Chinese Gherkin. Cover both when a feature includes both. External APIs, events, and scheduled jobs can have business scenarios alone. [Feature guide and examples](skills/bdd-local-test/references/feature-guide.md)
- For small single-module TARGETED changes, one planner selects scenarios and records how each assertion will be verified. An independent reviewer checks the plan before testing. [Scope selection](skills/bdd-local-test/references/scenario-planning.md) · [Review](skills/bdd-local-test/references/scenario-review.md)
- Verify real UI, API, and database behavior locally. Isolate worktrees and retain traceable reports and redacted evidence.
- Independently audit scenario scope, verifiability, requirements coverage, and format.

## Skills

- [`bdd-scenario-authoring`](skills/bdd-scenario-authoring/SKILL.md) — Write or revise Feature files and module specifications. For a documents-only request, deliver the reviewed scenarios with their execution status.
- [`bdd-test-plan`](skills/bdd-test-plan/SKILL.md) — Select scenarios and engineering checks for a change. Deliver the candidate, selection rationale, assertions and gaps for review.
- [`bdd-docker-config`](skills/bdd-docker-config/SKILL.md) — Create or repair Dockerfiles, Compose files and environment examples for the project under test. Report the static checks performed. Use `bdd-local-test` when the request also calls for live acceptance tests.
- [`bdd-environment-prepare`](skills/bdd-environment-prepare/SKILL.md) — Check existing services, validate Docker settings and hand off verified endpoints.
- [`bdd-fixture-prepare`](skills/bdd-fixture-prepare/SKILL.md) — Reuse fixtures and fill authorized gaps for the first scenario.
- [`bdd-local-test`](skills/bdd-local-test/SKILL.md) — [Select startup mode](skills/bdd-environment-prepare/references/start-service.md) automatically (reuse, native, Docker, Podman) or pin one with `--mode`. [Validate Compose settings](skills/bdd-docker-config/references/compose-bdd.md#啟動前檢查) before starting services. Automatically create missing shared fixtures in verified test environments. After the final run, ask once whether to keep newly created fixtures, if any. Use the evidence report to [diagnose preparation time](skills/bdd-local-test/references/preparation-diagnosis.md).
- [`bdd-verification-check`](skills/bdd-verification-check/SKILL.md) — Compare a previous verification round with the target checkout and identify what can be reused or needs a retest.
- [`bdd-result-audit`](skills/bdd-result-audit/SKILL.md) — Check each assertion against the tested revision. [Evidence categories](skills/bdd-local-test/references/reporting.md#證據分類) distinguish observed results from assumptions and exclusions. A failed test can still have valid evidence.
- [`bdd-evidence-archive`](skills/bdd-evidence-archive/SKILL.md) — Find, create or restore BDD archives, preview evidence cleanup and apply a verified cleanup when requested.
- [`bdd-ui-design-spec`](skills/bdd-ui-design-spec/SKILL.md) — Turn a supplied design into a UI specification. Once the UI is implemented, compare the rendered screens and interactions with that specification and report discrepancies.
- [`bdd-scenario-audit`](skills/bdd-scenario-audit/SKILL.md) — Check business rules and UI interactions against requirements. Use [counterexamples](skills/bdd-local-test/references/scenario-coverage.md#業務規則與反例) to find errors the scenarios could miss, then check that the test plan includes the necessary example rows and assertions.
- [`bdd-issue-reply-audit`](skills/bdd-issue-reply-audit/SKILL.md) — Review the complete draft before upload, then verify the published reply and its attachments against the changes and BDD results before stopping services or asking how to handle the branch.

## Prompt regression checks

After `npm ci`, run `npm run check:prompts` or the full `npm test`. Add `-- --files` for character and token counts per document or `-- --base e48db57` to compare with the pre-split Git tree.

The [reading lists and ceilings](tools/check-prompts.mjs) use `o200k_base` with LF line endings. Each role counts a file once. Discovery metadata is separate. The three-group example includes dispatch, three API workers and summary. Lists overlap, so avoid summing rows. These figures exclude runtime messages, evidence, tool calls and model output.
