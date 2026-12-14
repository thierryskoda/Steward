# Routines

Schema: routine-registry/v2
Registry ID: 73c7cac7-e5d5-4c87-aaac-78e82598f233
Project: Steward
Last registry review: 2026-09-17T09:05:00-04:00

Metadata maintenance (2026-11-20): goals and evaluation ownership were added from the existing project procedures. `pending` does not mean an evaluator is installed. Coverage, bindings, states, triggers, fingerprints, and verification dates below remain historical recorded observations; this edit does not refresh them or change a scheduler.

## Coverage

| Surface                      | Scope alias    | Status         | Method                                                        | Observed at               | Unmatched |
| ---------------------------- | -------------- | -------------- | ------------------------------------------------------------- | ------------------------- | --------- |
| Codex Desktop scheduler      | local project  | INSPECTED      | complete local scheduler listing; no pagination or truncation | 2026-09-17T05:25:18-04:00 | 0         |
| Google Antigravity scheduler | local sidecars | NOT_CONFIGURED | verified 0 matching sidecars in ~/.gemini/config/sidecars/    | 2026-09-17T09:05:00-04:00 | 0         |

## Active routines

| ID                  | Routine                    | Goal                                                                                                                                                                                                                                                                                                                   | Evaluator       | Platform / scope / task                         | Target  | Desired | Observed | Trigger                                  | Instruction                                                                        | Verified                                                                                                                                                                                                                   |
| ------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ----------------------------------------------- | ------- | ------- | -------- | ---------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| daily-small-feature | Build weekly small feature | **Why:** A small useful improvement can reduce effort maintaining AI-built software (agent's reading of the existing procedure). **Goal:** Deliver one bounded useful Steward improvement under its local-first and human-decision boundaries, with verification; make no change when benefit or direction is unclear. | routine-steward | Codex Desktop / local project / private-binding | Steward | enabled | enabled  | schedule: Thursday 14:00 America/Toronto | scheduler: sha256:1742ca21cec46f086f38afd10212ef6866b08e217cc6d0133d641bc6a13c80bf | 2026-11-24T22:08:34-05:00 / active Codex scheduler read-back confirmed the saved schedule, next start 2026-11-26 14:00:00 America/Toronto, and preserved project or chat binding, prompt, model, effort and notifications. |

## Retired routines

| ID  | Routine | Retired at | Reason | Last binding | Last observed |
| --- | ------- | ---------- | ------ | ------------ | ------------- |
