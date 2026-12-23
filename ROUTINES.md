# Routines

Schema: routine-registry/v2
Registry ID: 73c7cac7-e5d5-4c87-aaac-78e82598f233
Project: Steward
Last registry review: 2026-09-17T09:05:00-04:00

Metadata maintenance (2026-11-20): goals and evaluation ownership were added from the existing project procedures. `pending` does not mean an evaluator is installed. Coverage, bindings, states, triggers, fingerprints, and verification dates below remain historical recorded observations; this edit does not refresh them or change a scheduler.

Metadata maintenance (2026-12-22): `daily-small-feature` moved to the retired table after its schedule was deleted on 2026-12-14. No other row or coverage date was refreshed.

## Coverage

| Surface                      | Scope alias    | Status         | Method                                                        | Observed at               | Unmatched |
| ---------------------------- | -------------- | -------------- | ------------------------------------------------------------- | ------------------------- | --------- |
| Codex Desktop scheduler      | local project  | INSPECTED      | complete local scheduler listing; no pagination or truncation | 2026-09-17T05:25:18-04:00 | 0         |
| Google Antigravity scheduler | local sidecars | NOT_CONFIGURED | verified 0 matching sidecars in ~/.gemini/config/sidecars/    | 2026-09-17T09:05:00-04:00 | 0         |

## Active routines

| ID  | Routine | Goal | Evaluator | Platform / scope / task | Target | Desired | Observed | Trigger | Instruction | Verified |
| --- | ------- | ---- | --------- | ----------------------- | ------ | ------- | -------- | ------- | ----------- | -------- |

## Retired routines

| ID                  | Routine                    | Retired at                | Reason                                        | Last binding                                    | Last observed                       |
| ------------------- | -------------------------- | ------------------------- | --------------------------------------------- | ----------------------------------------------- | ----------------------------------- |
| daily-small-feature | Build weekly small feature | 2026-12-14T07:50:36-05:00 | owner requested deletion; reason not recorded | Codex Desktop / local project / private-binding | missing / 2026-12-14T07:50:36-05:00 |
