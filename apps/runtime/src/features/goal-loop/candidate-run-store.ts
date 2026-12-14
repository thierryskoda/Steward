/** Durable history for one explicitly started, bounded candidate per attempt. */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  CandidateRunSchema,
  CandidateRunStatusSchema,
  GoalLoopResultSchema,
  type ICandidateRun,
  type IGoalLoopResult,
} from "@steward/contracts/schemas";
import { AppError } from "../../core/app-error.js";
import { getRuntimeDb } from "../../core/db/runtime-db.js";
import { parseJsonFromDb, stringifyJsonForDb } from "../../core/db/sqlite-json.js";
import { ERR_NEXT_COMMITMENT_STATE } from "../../core/error-codes.js";

const candidateRowSchema = z
  .object({
    id: z.string(),
    commitment_run_id: z.string(),
    commitment_title: z.string(),
    status: CandidateRunStatusSchema,
    result_json: z.string().nullable(),
    stop_reason: z.string().nullable(),
    codex_calls: z.number(),
    created_at: z.number(),
    started_at: z.number().nullable(),
    completed_at: z.number().nullable(),
  })
  .strict();

function parseRow(row: z.infer<typeof candidateRowSchema>): ICandidateRun {
  return CandidateRunSchema.parse({
    id: row.id,
    commitmentRunId: row.commitment_run_id,
    commitmentTitle: row.commitment_title,
    status: row.status,
    result:
      row.result_json === null
        ? null
        : parseJsonFromDb({
            raw: row.result_json,
            schema: GoalLoopResultSchema,
            context: { table: "candidate_runs", id: row.id, column: "result_json" },
          }),
    stopReason: row.stop_reason,
    codexCalls: row.codex_calls,
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  });
}

const selectCandidate = `SELECT id, commitment_run_id, commitment_title, status, result_json,
  stop_reason, codex_calls, created_at, started_at, completed_at FROM candidate_runs`;

function readCandidates(where: string, values: unknown[]): ICandidateRun[] {
  const rows: unknown = getRuntimeDb()
    .prepare(`${selectCandidate} ${where}`)
    .all(...values);
  return z.array(candidateRowSchema).parse(rows).map(parseRow);
}

export function listCandidateRuns(): ICandidateRun[] {
  return readCandidates("ORDER BY created_at DESC, id DESC LIMIT 20", []);
}

function requireCandidateRun(id: string): ICandidateRun {
  const run = readCandidates("WHERE id = ?", [id])[0];
  if (run !== undefined) return run;
  throw new AppError("Candidate run was not found", ERR_NEXT_COMMITMENT_STATE, { runId: id });
}

export function createOrGetActiveCandidateRun(args: {
  commitmentRunId: string;
  commitmentTitle: string;
  now: number;
}): { run: ICandidateRun; created: boolean } {
  const active = readCandidates("WHERE status IN ('queued', 'running') LIMIT 1", [])[0];
  if (active !== undefined) {
    if (active.commitmentRunId === args.commitmentRunId) return { run: active, created: false };
    throw new AppError(
      "Another candidate is already running for this project",
      ERR_NEXT_COMMITMENT_STATE,
      {
        activeRunId: active.id,
        activeCommitmentRunId: active.commitmentRunId,
      }
    );
  }
  const id = randomUUID();
  const inserted = getRuntimeDb()
    .prepare(
      `INSERT INTO candidate_runs
    (id, commitment_run_id, commitment_title, status, result_json, stop_reason,
     codex_calls, created_at, started_at, completed_at)
    VALUES (?, ?, ?, 'queued', NULL, NULL, 0, ?, NULL, NULL)
    ON CONFLICT DO NOTHING`
    )
    .run(id, args.commitmentRunId, args.commitmentTitle, args.now);
  if (inserted.changes === 1) return { run: requireCandidateRun(id), created: true };
  const concurrent = readCandidates("WHERE status IN ('queued', 'running') LIMIT 1", [])[0];
  if (concurrent !== undefined && concurrent.commitmentRunId === args.commitmentRunId) {
    return { run: concurrent, created: false };
  }
  throw new AppError("Candidate run could not be created", ERR_NEXT_COMMITMENT_STATE, {
    commitmentRunId: args.commitmentRunId,
  });
}

export function claimCandidateRun(id: string, now: number): ICandidateRun {
  const update = getRuntimeDb()
    .prepare(
      `UPDATE candidate_runs SET status = 'running', started_at = ?
    WHERE id = ? AND status = 'queued'`
    )
    .run(now, id);
  if (update.changes !== 1) {
    throw new AppError("Candidate run could not be claimed", ERR_NEXT_COMMITMENT_STATE, {
      runId: id,
    });
  }
  return requireCandidateRun(id);
}

export function finishCandidateRun(args: {
  id: string;
  result: IGoalLoopResult;
  codexCalls: number;
  now: number;
}): ICandidateRun {
  const result = GoalLoopResultSchema.parse(args.result);
  const update = getRuntimeDb()
    .prepare(
      `UPDATE candidate_runs
    SET status = ?, result_json = ?, stop_reason = NULL, codex_calls = ?, completed_at = ?
    WHERE id = ? AND status = 'running'`
    )
    .run(result.status, stringifyJsonForDb(result), args.codexCalls, args.now, args.id);
  if (update.changes !== 1) {
    throw new AppError("Candidate run could not be completed", ERR_NEXT_COMMITMENT_STATE, {
      runId: args.id,
    });
  }
  return requireCandidateRun(args.id);
}

export function failCandidateRun(args: {
  id: string;
  reason: string;
  codexCalls: number;
  now: number;
}): ICandidateRun {
  const update = getRuntimeDb()
    .prepare(
      `UPDATE candidate_runs
    SET status = 'failed', result_json = NULL, stop_reason = ?, codex_calls = ?, completed_at = ?
    WHERE id = ? AND status IN ('queued', 'running')`
    )
    .run(args.reason.slice(0, 1_000), args.codexCalls, args.now, args.id);
  if (update.changes !== 1) {
    throw new AppError("Candidate run could not be failed", ERR_NEXT_COMMITMENT_STATE, {
      runId: args.id,
    });
  }
  return requireCandidateRun(args.id);
}

export function recoverInterruptedCandidateRuns(now: number): number {
  const update = getRuntimeDb()
    .prepare(
      `UPDATE candidate_runs
    SET status = 'failed', result_json = NULL,
      stop_reason = 'Runtime restarted. Inspect the project checkout; a patch may have been applied.',
      completed_at = ? WHERE status IN ('queued', 'running')`
    )
    .run(now);
  return update.changes;
}
