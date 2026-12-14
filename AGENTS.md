# AGENTS.md

This file is for LLM context that is **not reliably inferable from code alone**.
Use it as a decision contract before proposing architecture, workflow, or product changes.

## Scope Of This Guide

- Prefer codebase truth for implementation details.
- Use this file for product boundaries, architecture invariants, and operational risk checks.
- If code and this file conflict, raise the conflict explicitly instead of guessing.

## Product Constraints (Non-Negotiable)

- Human approval is required before implementation of findings where the fix solution isn't obvious. For example, we require the human approval when we could do 2 very different fixes for a problem and the direction depends on where the business wants to go. Sometimes we might already have the answer in the project context but if not we must ask the human to know the answer. Exception: the continual-learning feature may auto-update only the section **Learned Project Context** in this file (no approval required for those edits).
- Data handling is local-first; workflow state persists in target repo `.steward/`.
- Temporary agent artifacts (scratchpads, logs, intermediate state) MUST be written only to the run-scoped directory provided by the runtime (`.steward/tmp/runs/<requestId>/`). The runtime creates it before each agent run, passes the path via prompt and env `CTO_AGENT_TMP_DIR`, and removes it when the run finishes. Stale run dirs (e.g. after crash) are removed at startup by TTL cleanup (24h). If running outside the runtime (e.g. ad-hoc chat), use `.steward/tmp/` and clean up manually or rely on TTL.
- Fully autonomous code changes are out of scope.
- Cloud-only storage/processing is out of scope by default.
- We want to avoid backward compatibility and legacy stuff as much as possible.
- We strongly prefer simple, directly useful implementations over speculative architecture. Do not add categories, states, options, columns, persisted fields, tables, indexes, abstractions, or workflows for hypothetical future use. If the current behavior does not read or act on a piece of data, do not persist it.
- Stale persisted shape is product debt. When a feature changes or a data field stops being used, remove the obsolete schema/data path in the same change instead of leaving legacy DB/.steward fields, compatibility readers, or unused migration branches behind.
- During early product build, prefer happy-path-first implementations: handle essential edge cases only, avoid exhaustive edge-case branching, and favor fail-fast plus clear restart/retry flows when state is invalid or partially configured.

## Architecture Invariants

- `apps/runtime/src/main.ts` is the only composition root; it delegates to `apps/runtime/src/lifecycle` (runtime-bootstrap, fatal-handler, http-lifecycle, event-sources-lifecycle, activation-lifecycle). No other module performs app-level wiring.
- Keep dependency direction one-way: orchestration imports features; features do not import orchestration internals.
- `apps/runtime/src/core` must not import `apps/runtime/src/features`; feature behavior is injected from `main.ts`.
- Import concrete files; do not reintroduce feature barrel `index.ts` files.

## Coding Standards

Before planning, changing, refactoring, or reviewing code, read [the engineering standards](docs/engineering-standards.md). They retain the existing architecture, type, state, error, UI, testing, tooling, dependency, and documentation requirements; loading them only for code work keeps unrelated project tasks from paying that context cost. Product constraints and architecture invariants above remain repo-wide.

## Runtime layout and workflow baseline

- **Module ownership (apps/runtime/src):**
  - **core:** shared infra—env, status-store, logger, SQLite DB helpers (`core/db/*`), llm harness, git, sources (SQLite-backed checkpoints plus transcript ingestion), paths, state, bootstrap, runtime-log-events, lifecycle-types, activity-helpers, json-schema-file, runtime-cleanup, runtime-registry, agent-failure-reason, log-paths, app-data-permissions, types, debug, agent-tmp-dir, test-helpers.
  - **lifecycle:** bootstrap, fatal handling, HTTP server, event sources, activation—runtime-bootstrap, fatal-handler, http-lifecycle, event-sources-lifecycle, activation-lifecycle. Called only from main.ts.
  - **features:** domain behavior—config (DB-backed project config), categories/findings (SQLite-backed finding store/service, detection/generation agents, stale-context scan/revalidation, implementation worker/processor, option hints), rules (SQLite-backed proposals, transcript subscriber, rule capture, rule apply worker, rejected-finding learning processor), continual-learning (DB-backed index, timer runner), documentation-refresh (bounded read-only Codex review plus SQLite run ledger), next-commitment (manual, bounded, same-project recommendation plus SQLite run ledger), goal-loop (manually started, verified code candidate for a current recommendation plus SQLite run ledger), context (DB-backed generated snapshots, repo-scope config, rules/project-context builders), workflow (allowed transitions and workflow log events).
  - **http:** route mounts and middleware—app, server, routes (health, runtime status/shutdown, inbox, items, rules, findings, config), middleware (cors, request-timeout, request-id, request-log, readiness-gate, error-handler, auth), auth-token, api-response, validation-helpers.
- **Workflow (generic category):** detect finding → generate options → human approval → `approved` → `claimed` → `agent-running` → `implemented`/`failed`; rejection is `rejected` or `learning-from-rejection` when rules learning is enabled. SQLite status is the source of truth.
- **Per-project .steward paths:** persistent project state is `.steward/state.db` only. Temporary agent artifacts live under `.steward/tmp/runs/<requestId>/` only.
- **Menubar UI (`apps/menubar/src/ui`):** shell and feature views (`app-layout.tsx`, `finding-detail-view.tsx`, `toast/`, etc.); shared controls are concrete modules under `ui/primitives/` (e.g. `button.tsx`, `modal.tsx`, `badge-input.tsx`, `cn.ts`)—no barrel `index.ts`.
- **Codex task handoff (`apps/menubar/electron`):** the Electron host owns the local app-server client and uses a dedicated project-scoped connection plus a fresh permission-profile id for each submission. Immediately before handoff, the runtime compares the recommendation's captured Git snapshot with the selected project and supersedes stale work. A current recommendation can create, name, run, and open one persisted Desktop-visible review task only after a `final_answer` agent message exists; renderer input is limited to the recommendation run id and never supplies a path, prompt, or URL. The handoff requires the exact selected project as the sole runtime workspace root and the signed-in Desktop ChatGPT account. It marks the selected root untrusted for executable Codex configuration, denies root filesystem access, disables automatic project-doc injection, blocks effective MCP servers and network access, disables host notifications and telemetry, and suppresses skills, subagents, web search, progress commentary, local environments, and both Codex shell implementations. The task reviews only the bounded evidence packet already produced and provenance-checked by the project-isolated recommendation agent; it does not independently reopen repository files or task history.

## Workflow Modeling Decisions

- SQLite rows are the source of truth for finding/rule status.
- Generic category items reuse one shared chat across finding -> plan -> implement via `workflowChatId`.
- Static built-in (`rule-capture`) and dynamic rule-based categories are intentionally different internally; this is expected.
- Categories listed under `rules/` today are a snapshot for this repo, but the deployed product regenerates them dynamically based on whatever rule set the target project ships.
- Rules/static guidance injection belongs to **plan** stage, not finding/implement stages.
- Documentation refresh consumes the shared stabilized Git change batch, uses a cross-project Codex lease, and publishes report-only findings; it never mutates target repositories.
- Next-commitment review is manual, project-isolated, read-only, and advisory. Codex has no shell or general filesystem access in this flow; a Steward-owned allowlisted MCP broker serves bounded immutable project/task evidence and records successful content reads. The reported file, repository-state, and task inspection lists must exactly match that audit and the captured scope before persistence. Recent-task listing is selection metadata rather than task-content inspection. The flow may persist one evidence-backed recommendation, an explicit no-recommendation result, or a blocker; it never starts implementation automatically.
- The menubar starts every known project runtime after app readiness; selection controls presentation, not runtime liveness.

## Operations: Drift Risks To Prioritize

- Contract/route drift between `packages/contracts/src/routes.ts` and runtime route mounts.
- SQLite payload/schema drift causing inbox/item parse failures.
- Stale implementing items when recovery thresholds are misconfigured.
- Documentation drift after workflow/state model changes.

## Schema evolution

- Persistent project state lives in SQLite migrations under `apps/runtime/src/core/db/sqlite-migrations.ts`.
- No JSON-to-SQL compatibility migration exists for old pre-launch `.steward` state.
- Schema changes must be demand-driven: add a persisted field only when current runtime/UI behavior consumes it.
- Validate JSON payload columns with adjacent Zod schemas before they enter domain code.

## Minimal Release Gate

- Verify gate (including check:unused) passes.
- Route constants and mounted handlers still align.
- SQLite schemas parse current persisted items.
- Stale-item recovery returns stuck work to a valid next state; items are skipped (and logged) when the status transition is not in the allowed set.
- CTO_HTTP_PORT and CTO_IMPLEMENTING_STALE_MS / CTO_AGENT_MAX_QUEUE_AGE_MS / CTO_AGENT_QUEUE_WARN_WAIT_MS control runtime port and recovery/queue thresholds.

## Running runtime tests

- To run a single test file, from `apps/runtime` pass the **path**: `pnpm test -- src/core/env.test.ts`. Substring args (e.g. `env.test`) are unreliable and may run the full suite.

## Refactor Policy

- Prefer direct call-path migration and cleanup over compatibility bridges.
- Do not preserve compatibility layers by default for internal architecture changes.

## Learned Project Context

- (Plain bullet points only. Updated automatically by continual-learning from transcript content. High-signal, durable facts about the project not inferable from code alone. No coding rules—those are captured by rule-capture.)

## Product Success Signals (Minimal)

- Inbox remains high-signal and actionable.
- Accepted changes reduce architecture/process drift over time.

<!-- skod-skills:routing:start -->

## Skill Discovery and Routing

Before acting, check the skill menu (this project's skills and the skod-skills pack). A matching project skill outranks a pack skill. Read the matching skill's SKILL.md completely and follow it; if it has a playbook table, run each playbook the table calls for. If nothing matches, answer directly. If the owner is unclear, check this project's AGENTS.md routing section.

If a needed skill seems missing, it may be stack-gated: list them with `node scripts/link-project.js --list` from the skod-skills pack.
<!-- skod-skills:routing:end -->
